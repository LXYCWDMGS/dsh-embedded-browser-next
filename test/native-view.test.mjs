/**
 * Guards for the native-view architecture — the panel showing a real Chromium
 * guest instead of a JPEG of one.
 *
 * Every rule here was bought with a live bug, and each one is the kind that a
 * later "cleanup" would silently undo:
 *
 *  - the host's URL may only move the guest when the AI navigated. When it was
 *    obeyed unconditionally, clicking one video opened it two or three times and
 *    then dropped the human back on the home page (the host's own tab was being
 *    bounced by the site and the panel followed the bounce).
 *  - `about:blank` must never be reported as a navigation: the guest starts there
 *    to carry its lease, and reporting it sent the host's browser to a blank tab.
 *  - the link guard must stay. Removing it as "redundant" made every
 *    `target="_blank"` click do nothing at all: this guest's host does not surface
 *    new-window requests, so rewriting the target is the only working route.
 *  - the guest is created by hand. React rendering `<webview>` blanked the entire
 *    panel, toolbar included.
 *  - a native panel is not a viewer: starting a screencast or a poller for it
 *    encodes a full viewport of frames per second that nothing displays.
 *  - the host browser is muted. It follows the human's clicks, so it loads the
 *    same video page — and without these flags it played that page's audio out
 *    loud, from a window nobody can see, lagging behind what the human watched.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

// Keep the tests from appending to the real diagnostic log.
process.env.DSH_BROWSER_STREAM_LOG = 'off'

const { ScreencastHub } = await import('../lib/screencast.js')

const read = (name) => readFileSync(new URL(`../lib/${name}`, import.meta.url), 'utf8')
const client = read('client.js')
const screencastSource = read('screencast.js')
const browserSource = read('browser.js')

/** A hub whose manager answers just enough for `sync`/`pushState`. */
function makeHub(overrides = {}) {
  const manager = {
    navSeq: 0,
    setWatched() {},
    async activateSession() {},
    async restoreViewport() {},
    session: () => undefined,
    touch() {},
    listSessions: () => [],
    async status() {
      return { running: true, mode: 'headless', session: { open: true, url: 'https://example.com/', title: 'x' } }
    },
    ...overrides.manager,
  }
  return new ScreencastHub({
    manager,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    viewport: { width: 1440, height: 900 },
    renderScale: 1,
    maxWidth: 1151,
    maxHeight: 900,
    quality: 85,
    human: { snapshot: () => undefined, snapshotAll: () => [] },
    ...overrides,
  })
}

/** A panel connection that records whatever the hub sends it. */
function makeConnection(sessionId = 's1') {
  const messages = []
  return {
    sessionId,
    watching: false,
    focusedAt: 0,
    bufferedAmount: 0,
    messages,
    sendJson: (message) => messages.push(message),
    sendBinary() {},
    on() {},
    close() {},
  }
}

test('a native panel is never treated as a viewer', async () => {
  const hub = makeHub()
  const connection = makeConnection()
  hub.connections.add(connection)

  await hub.handleMessage(connection, { type: 'native' })

  assert.equal(connection.native, true, 'the panel is marked as self-painting')
  assert.equal(connection.watching, false, 'and it is not asking for frames')
  assert.equal(hub.pollers.has('s1'), false, 'no poller is started to feed a picture nobody shows')
  assert.equal(hub.watched, undefined, 'and no screencast is focused on it')

  // Focus keeps residency alive, yet still must not start a pixel screencast.
  await hub.handleMessage(connection, { type: 'focus' })
  assert.equal(connection.watching, true, 'focus still marks the panel as watched for residency')
  assert.equal(hub.watched, undefined, 'native panel focus does not start a background screencast')
  assert.equal(hub.pollers.has('s1'), false, 'native panel focus does not start a poller')
})

test('only an AI navigation moves a panel, a follow of the human does not', async () => {
  // The signal is the sequence number: following the human must not bump it, or
  // the panel would reload onto whatever URL the host happened to land on.
  assert.match(
    browserSource,
    /if \(options\.intent !== 'follow'\) this\.navSeq/,
    'the manager bumps its sequence only for an AI-initiated navigation',
  )
  assert.match(
    screencastSource,
    /intent: 'follow'/,
    'a view-nav follow is marked as a follow',
  )
  assert.match(
    screencastSource,
    /navSeq: this\.manager\.navSeq/,
    'the state push carries the sequence so panels can compare it',
  )
  assert.match(
    client,
    /if \(seq === appliedNavSeqRef\.current\) return/,
    'the panel obeys the host URL only when the sequence advanced',
  )
})

test('the panel never reports its own blank plumbing as a navigation', () => {
  assert.ok(
    client.includes("url.startsWith('about:')"),
    'the lease carrier URL is plumbing, not a page',
  )
})

test('the link guard stays: it is the only route that makes a click work', () => {
  assert.ok(client.includes('__debLinkGuard'), 'the guard script is injected into the guest')
  assert.ok(
    client.includes("link.target = '_self'"),
    'and it rewrites new-window links to same-tab navigation',
  )
})

test('the guest is created by hand, never rendered by React', () => {
  assert.ok(
    client.includes("document.createElement('webview')"),
    'the element is built directly on the DOM',
  )
  assert.equal(
    /h\(\s*'webview'/.test(client),
    false,
    'React rendering a <webview> blanked the whole panel once already',
  )
})

test('a native panel forwards neither wheel nor keyboard to the host', () => {
  assert.match(
    client,
    /if \(NATIVE_VIEW\) return undefined/,
    'the wheel listener short-circuits so the guest scrolls itself',
  )
  assert.ok(
    client.includes('open === true && NATIVE_VIEW !== true'),
    'the hidden keyboard sink is not rendered while a native guest holds focus',
  )
})

test('the host browser is muted: it is a tool, not something you listen to', () => {
  assert.ok(browserSource.includes("'--mute-audio'"), 'the headless browser must not play audio')
  assert.ok(
    browserSource.includes("'--autoplay-policy=document-user-activation-required'"),
    'and it must not start playback on its own behind the panel',
  )
})

/**
 * 「我已完成」 must settle the waiting tool call *now*.
 *
 * The reported symptom was the opposite: the human clicked and the agent sat there for
 * minutes. That can only be one of two things — the click never reached the broker, or
 * the broker settled it and nothing woke the tool call. This walks the whole node-side
 * path: broker.ask → panel message → hub.handleMessage → outcome.
 */
test('a click on 我已完成 settles the waiting ask immediately', async () => {
  const { HumanBroker } = await import('../lib/human.js')
  const human = new HumanBroker({})
  const hub = makeHub({ human })
  const connection = makeConnection('s1')

  const waiting = human.ask('s1', '请登录', { timeoutMs: 60_000 })
  const request = human.snapshot('s1')
  assert.equal(typeof request?.id, 'string', 'the panel is told which request it is showing')

  const startedAt = Date.now()
  await hub.handleMessage(connection, { type: 'human-done', requestId: request.id })
  const outcome = await waiting

  assert.equal(outcome.status, 'done', 'the click must produce a "done", not a "timeout"')
  assert.ok(Date.now() - startedAt < 500, `the click must not wait for anything (waited ${Date.now() - startedAt}ms)`)
  assert.equal(human.has('s1'), false, 'and the request is gone')
})

test('a stale requestId leaves the live request alone, and says so', async () => {
  const { HumanBroker } = await import('../lib/human.js')
  const human = new HumanBroker({})
  const hub = makeHub({ human })
  const connection = makeConnection('s1')

  const waiting = human.ask('s1', '请登录', { timeoutMs: 60_000 })
  const settled = await hub.handleMessage(connection, { type: 'human-done', requestId: 'human-nope' })

  assert.equal(settled, false, 'a mismatched id must not settle somebody else’s request')
  assert.equal(human.has('s1'), true, 'the real request is still waiting')
  human.cancel('s1', 'test cleanup')
  const outcome = await waiting
  assert.equal(outcome.status, 'test cleanup')
})

test('a state push carries the navigation sequence', async () => {  const hub = makeHub()
  const connection = makeConnection()
  hub.connections.add(connection)

  await hub.pushState({ force: true })

  const state = connection.messages.find((message) => message.type === 'state')
  assert.ok(state !== undefined, 'a state message was pushed')
  assert.equal(state.navSeq, 0, 'the sequence travels with the state')
})
