/**
 * Commit 1 — performance guards for the native (Electron webview) panel.
 *
 * The native panel is the page the human is looking at. Before this round the
 * host also kept a hidden headless Chrome tab in lockstep with it: every human
 * navigation reloaded the same heavy page over there, every connection captured
 * a seed screenshot nobody painted, and every 2.5 s state push evaluated JS in
 * that hidden tab. On top of that the client observed the whole DOM tree, polled
 * downloads once per second and ran two independent /sessions pollers.
 *
 * These tests pin the new contracts so a later cleanup cannot quietly bring the
 * shadow rendering back.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

process.env.DSH_BROWSER_STREAM_LOG = 'off'

const { ScreencastHub } = await import('../lib/screencast.js')
const { BrowserManager } = await import('../lib/browser.js')

const read = (name) => readFileSync(new URL(`../lib/${name}`, import.meta.url), 'utf8')
const client = read('client.js')
const screencastSource = read('screencast.js')
const routesSource = read('routes.js')

function makeHub(managerOverrides = {}) {
  const calls = { navigate: 0, status: [], recordUrl: [] }
  const manager = {
    navSeq: 0,
    lastUrls: new Map(),
    setWatched() {},
    async activateSession() {},
    async restoreViewport() {},
    session: () => ({ id: 's1', url: 'https://a.test/', title: 'A', page: { url: () => 'https://a.test/' } }),
    recordUrl(sessionId, url, title) {
      calls.recordUrl.push([sessionId, url, title])
      return true
    },
    touch() {},
    listSessions: () => [],
    async status(sessionId, options) {
      calls.status.push([sessionId, options])
      return {
        running: true,
        mode: 'headless',
        session: { open: true, url: 'https://recorded.test/', title: 'Recorded', viewport: null },
      }
    },
    async navigate() {
      calls.navigate += 1
    },
    ...managerOverrides,
  }
  const hub = new ScreencastHub({
    manager,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    viewport: { width: 1440, height: 900 },
    renderScale: 1,
    maxWidth: 1151,
    maxHeight: 900,
    quality: 85,
    human: { snapshot: () => undefined, snapshotAll: () => [] },
  })
  return { hub, calls, manager }
}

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

test('view-nav from a native guest records the URL and never reloads the hidden tab', async () => {
  const { hub, calls } = makeHub()
  hub.guestGlue.set('s1', { closed: false })
  const connection = makeConnection('s1')
  hub.connections.add(connection)

  await hub.handleMessage(connection, { type: 'view-nav', url: 'https://human.test/page', title: 'Human page' })
  await new Promise((resolve) => setTimeout(resolve, 5))

  assert.equal(calls.navigate, 0, 'no background navigation is started for a native panel')
  assert.deepEqual(calls.recordUrl.at(-1), ['s1', 'https://human.test/page', 'Human page'])
  const state = connection.messages.filter((message) => message.type === 'state').at(-1)
  assert.equal(state?.url, 'https://recorded.test/', 'the push is served from the lightweight record')
  assert.equal(calls.status.at(-1)?.[1]?.light, true, 'and it does not ask the hidden page over CDP')
})

test('view-nav without a native guest still follows in the host browser', async () => {
  const { hub, calls } = makeHub()
  assert.equal(hub.guestAvailable('s1'), false)
  const connection = makeConnection('s1')
  hub.connections.add(connection)

  await hub.handleMessage(connection, { type: 'view-nav', url: 'https://human.test/x' })
  await new Promise((resolve) => setTimeout(resolve, 10))

  assert.equal(calls.navigate, 1, 'the headless path keeps following the human')
})

test('welcome skips the seed screenshot for a native connection', async () => {
  const { hub } = makeHub()
  let seeds = 0
  hub.seedFrame = async () => {
    seeds += 1
  }
  hub.sync = async () => {}

  const nativeConnection = makeConnection('s1')
  nativeConnection.native = true
  await hub.welcome(nativeConnection, 's1')
  assert.equal(seeds, 0, 'a native guest paints itself; no JPEG is captured for it')

  const plainConnection = makeConnection('s1')
  await hub.welcome(plainConnection, 's1')
  assert.equal(seeds, 1, 'a pixel viewer still gets its first frame')
})

test('pushState reads the lightweight record for a native guest, even when forced', async () => {
  const { hub, calls } = makeHub()
  hub.guestGlue.set('s1', { closed: false })
  const connection = makeConnection('s1')
  hub.connections.add(connection)

  await hub.pushState()
  assert.equal(calls.status.at(-1)?.[1]?.light, true)
  await hub.pushState({ force: true })
  assert.equal(calls.status.at(-1)?.[1]?.light, true, 'the host tab is stale, so force must not read it over CDP')
})

test('pushState still asks the page itself when there is no native guest', async () => {
  const { hub, calls } = makeHub()
  const connection = makeConnection('s1')
  hub.connections.add(connection)

  await hub.pushState()
  assert.equal(calls.status.at(-1)?.[1]?.light, false)
})

test('status({ light: true }) never calls page.evaluate', async () => {
  const manager = Object.create(BrowserManager.prototype)
  manager.cdp = {}
  manager.mode = 'headless'
  manager.executable = 'x'
  manager.profileDir = () => 'p'
  manager.port = 0
  manager.display = null
  manager.startedAt = 1
  manager.watchedSessionId = null
  manager.lastUrls = new Map()
  let evaluated = 0
  manager.sessions = new Map([
    [
      's1',
      {
        id: 's1',
        url: 'https://kept.test/',
        title: 'Kept',
        viewport: { width: 1440, height: 900 },
        createdAt: 1,
        lastUsedAt: 2,
        page: {
          evaluate: async () => {
            evaluated += 1
            return '{}'
          },
        },
      },
    ],
  ])

  const status = await manager.status('s1', { light: true })
  assert.equal(evaluated, 0, 'the hidden tab is not touched')
  assert.equal(status.session.url, 'https://kept.test/')
  assert.equal(status.session.title, 'Kept')
  assert.deepEqual(status.session.viewport, { width: 1440, height: 900 })

  await manager.status('s1')
  assert.equal(evaluated, 1, 'a full status still reads the live page')
})

test('recordUrl updates the record and lastUrls without touching the page', () => {
  const manager = Object.create(BrowserManager.prototype)
  manager.sessions = new Map([['s1', { id: 's1', url: 'https://old.test/', title: 'Old' }]])
  manager.lastUrls = new Map()

  assert.equal(manager.recordUrl('s1', 'https://new.test/', 'New'), true)
  assert.equal(manager.sessions.get('s1').url, 'https://new.test/')
  assert.equal(manager.sessions.get('s1').title, 'New')
  assert.equal(manager.lastUrls.get('s1'), 'https://new.test/')
  assert.equal(manager.recordUrl('s1', 'about:blank'), false, 'plumbing URLs are never recorded')
})

test('the native stream URL announces itself so the host can skip the seed frame', () => {
  assert.match(client, /native=1/)
  assert.match(routesSource, /queryParam\(req, 'native'\) === '1'/)
  assert.match(routesSource, /if \(native\) clientConnection\.native = true/)
  assert.match(screencastSource, /if \(connection\.native !== true\) await this\.seedFrame\(connection\)/)
})

test('the link guard listens on clicks instead of observing the whole DOM tree', () => {
  assert.equal(/new MutationObserver\(/.test(client), false, 'no full-tree observer is injected into the guest')
  assert.match(client, /document\.addEventListener\('click', \(event\) => \{/)
  assert.ok(client.includes('__debLinkGuard'))
  assert.ok(client.includes("link.target = '_self'"))
})

test('downloads signal readiness instead of being polled every second', () => {
  assert.ok(client.includes("console.info('__DEB_DL_READY__')"))
  assert.ok(client.includes("addEventListener('console-message', onConsole)"))
  assert.doesNotMatch(client, /setInterval\(async \(\) => \{/, 'the 1 s executeJavaScript poll is gone')
  assert.ok(client.includes('const drain = async () =>'), 'the panel drains on demand')
})

test('tab title and auto-open watcher share one sessions subscription', () => {
  assert.match(client, /function subscribeSessions\(listener\)/)
  assert.equal((client.match(/requestJson\(SESSIONS_PATH\)/g) ?? []).length, 1, 'only the shared source fetches /sessions')
  assert.match(client, /const off = subscribeSessions\(/)
  assert.match(client, /const unsubscribeSessions = subscribeSessions\(/)
  assert.match(client, /return hidden \? REVEAL_IDLE_POLL_MS : REVEAL_POLL_MS/)
})

test('native panels do not run the empty metrics timer', () => {
  assert.match(client, /if \(connection !== 'live' \|\| NATIVE_VIEW === true\) return undefined/)
})

test('request tracing goes through the buffered writer, not appendFileSync', () => {
  assert.match(routesSource, /createLogWriter\(TRACE_FILE/)
  assert.doesNotMatch(routesSource, /appendFileSync|statSync|writeFileSync/)
})
