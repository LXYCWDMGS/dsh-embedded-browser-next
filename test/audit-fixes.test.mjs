/**
 * Audit follow-up fixes on the v1.2.0 commits:
 *  - zoom state must reset in React state, not only in the ref
 *  - did-navigate must not report the previous page's title
 *  - pending-float fallback timer must call the latest closure
 *  - AI child checkboxes are disabled while the master switch is off
 *  - settings-panel buttons no longer share the toolbar's .deb-settings-btn class
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

process.env.DSH_BROWSER_STREAM_LOG = 'off'

const { ScreencastHub } = await import('../lib/screencast.js')
const { BrowserManager } = await import('../lib/browser.js')

const read = (name) => readFileSync(new URL(`../lib/${name}`, import.meta.url), 'utf8')
const client = read('client.js')
const browserSource = read('browser.js')
const screencastSource = read('screencast.js')

test('both restore paths reset the zoom state, not just the ref', () => {
  const restore = client.slice(client.indexOf('const restoreFromWindow = async () => {'), client.indexOf('const tryPendingFloat = useCallback'))
  assert.ok(restore.includes('manualZoomRef.current = null'))
  assert.ok(restore.includes('setManualZoom(null)'), 'restoreFromWindow resets the visible zoom state')

  const closed = client.slice(client.indexOf("if (message.type === 'window-closed') {"), client.indexOf("if (message.type === 'browser-restored') {"))
  assert.ok(closed.includes('manualZoomRef.current = null'))
  assert.ok(closed.includes('setManualZoom(null)'), 'window-closed resets the visible zoom state')
})

test('did-navigate never carries the previous title, and title events sync separately', () => {
  const publish = client.slice(client.indexOf('const publish = (url) => {'), client.indexOf("element.addEventListener('dom-ready'"))
  assert.ok(publish.includes("viewTitleRef.current = ''"), 'the old title is cleared when a new document starts navigating')
  assert.ok(publish.includes("send({ type: 'view-nav', url })"), 'navigation reports URL only')
  assert.equal(publish.includes('title: viewTitleRef.current'), false, 'the stale title is not sent with did-navigate')

  const titleHandler = client.slice(client.indexOf("element.addEventListener('page-title-updated'"), client.indexOf("element.addEventListener('did-fail-load'"))
  assert.ok(titleHandler.includes('viewTitleRef.current = event.title'))
  assert.ok(titleHandler.includes("send({ type: 'view-nav', url: currentUrl, title: event.title })"))
  assert.ok(titleHandler.includes('/^https?:\\/\\//i.test(currentUrl)'))
})

test('recordUrl reports a change only when URL or title actually changed', () => {
  const manager = Object.create(BrowserManager.prototype)
  manager.sessions = new Map([['s1', { id: 's1', url: 'https://a.test/', title: 'A' }]])
  manager.lastUrls = new Map([['s1', 'https://a.test/']])

  assert.equal(manager.recordUrl('s1', 'https://a.test/', 'A'), false, 'same URL + title is not news')
  assert.equal(manager.recordUrl('s1', 'https://a.test/', 'A2'), true, 'a title change is news')
  assert.equal(manager.recordUrl('s1', 'https://a.test/', 'A2'), false, 'and then it repeats quietly')
  assert.equal(manager.recordUrl('s1', 'https://b.test/', 'B'), true, 'a new URL is news')
  assert.equal(manager.recordUrl('s1', 'https://b.test/'), false, 'URL without a title does not count as a change')
})

test('the hub skips the state push when view-nav repeats the recorded URL and title', async () => {
  let answer = true
  const manager = {
    navSeq: 0,
    lastUrls: new Map(),
    setWatched() {},
    async activateSession() {},
    async restoreViewport() {},
    session: () => ({ id: 's1', url: 'https://a.test/', title: 'A', page: { url: () => 'https://a.test/' } }),
    recordUrl() {
      const value = answer
      answer = false
      return value
    },
    touch() {},
    listSessions: () => [],
    async status() {
      return { running: true, mode: 'headless', session: { open: true, url: 'https://a.test/', title: 'A', viewport: null } }
    },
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
  hub.guestGlue.set('s1', { closed: false })
  const messages = []
  const connection = {
    sessionId: 's1',
    watching: false,
    focusedAt: 0,
    bufferedAmount: 0,
    sendJson: (message) => messages.push(message),
    sendBinary() {},
    on() {},
    close() {},
  }
  hub.connections.add(connection)

  await hub.handleMessage(connection, { type: 'view-nav', url: 'https://a.test/', title: 'A' })
  await new Promise((resolve) => setTimeout(resolve, 5))
  const afterFirst = messages.filter((message) => message.type === 'state').length
  assert.equal(afterFirst, 1, 'the first report pushes state')

  await hub.handleMessage(connection, { type: 'view-nav', url: 'https://a.test/', title: 'A' })
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(messages.filter((message) => message.type === 'state').length, afterFirst, 'a repeat does not push again')
})

test('the pending-float fallback timer calls the latest tryPendingFloat through a ref', () => {
  assert.match(client, /const tryPendingFloatRef = useRef\(null\)/)
  assert.match(client, /tryPendingFloatRef\.current = tryPendingFloat/)
  assert.match(client, /setTimeout\(\(\) => tryPendingFloatRef\.current\?\.\(\), 3_000\)/)
  assert.equal(client.includes('setTimeout(() => tryPendingFloat(), 3_000)'), false)
})

test('the unmount cleanup clears both new timers', () => {
  const effect = client.slice(client.indexOf('const tryPendingFloatRef = useRef(null)'), client.indexOf('/** URL the guest is actually showing'))
  assert.ok(effect.includes('clearTimeout(pendingFloatTimerRef.current)'), 'pending float timer is cleared')
  assert.ok(effect.includes('clearTimeout(savedTimerRef.current)'), 'saved badge timer is cleared')
})

test('AI child checkboxes are disabled while the master switch is off', () => {
  assert.ok(client.includes('disabled: disabled === true'))
  assert.match(client, /\.deb-settings-check\[data-disabled="true"\]\{opacity:\.5;cursor:default\}/)
  const aiFloat = client.slice(client.indexOf('check(dict.aiFloat'), client.indexOf('check(dict.aiWindow'))
  assert.ok(aiFloat.includes("aiPresent === 'off'"), 'aiFloat is disabled when the master switch is off')
  const aiWindowLine = client.slice(client.indexOf('check(dict.aiWindow'), client.indexOf("h('div', { className: 'deb-settings-section' }, dict.sectionTools)"))
  assert.ok(aiWindowLine.includes("aiPresent === 'off'"), 'aiWindow is disabled when the master switch is off')
})

test('settings-panel buttons use their own class, not the toolbar settings button class', () => {
  assert.ok(client.includes("[data-dsh-embedded-browser] .deb-settings-action{"))
  assert.equal(client.includes("[data-dsh-embedded-browser] .deb-settings-btn{"), false)
  assert.equal(client.includes("className: 'deb-settings-btn'"), false)
  assert.ok(client.includes("className: 'deb-btn deb-settings-btn'"), 'the toolbar settings button keeps its own class')
  assert.ok(client.includes("className: 'deb-settings-action'"))
  assert.ok(client.includes("className: 'deb-settings-action deb-settings-preset'"))
})
