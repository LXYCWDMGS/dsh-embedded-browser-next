import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BrowserManager } from '../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }

/** A manager whose process-level methods are recorded instead of run. */
function managerIn(mode) {
  const calls = []
  const manager = new BrowserManager({ config: {}, logger: silent })
  manager.mode = mode
  manager.pageInfo = async () => {
    calls.push(['pageInfo'])
    return { url: 'https://site.test/page' }
  }
  manager.restart = async ({ mode: next } = {}) => {
    calls.push(['restart', next])
    manager.mode = next
    return true
  }
  manager.ensureSession = async (sessionId, options) => {
    calls.push(['ensureSession', sessionId, options?.url])
    return { page: {} }
  }
  manager.activateSession = async (sessionId) => {
    calls.push(['activateSession', sessionId])
  }
  manager.pageFor = async () => ({
    send: async (name) => {
      calls.push([name])
    },
  })
  return { manager, calls }
}

test('a headless browser is restarted into a window once', async () => {
  const { manager, calls } = managerIn('headless')
  const result = await manager.openWindow('s')
  assert.equal(result.layer, 'window')
  assert.equal(result.restarted, true)
  assert.equal(result.url, 'https://site.test/page')
  // The URL has to be read before the restart: the page being carried over is
  // the one the human was looking at.
  assert.deepEqual(calls[0], ['pageInfo'])
  assert.deepEqual(calls[1], ['restart', 'headed'])
  assert.ok(
    calls.some((call) => call[0] === 'ensureSession' && call[1] === 's' && call[2] === 'https://site.test/page'),
    'the session is reopened on the page it was showing',
  )
  assert.ok(calls.some((call) => call[0] === 'activateSession' && call[1] === 's'))
  assert.ok(calls.some((call) => call[0] === 'Page.bringToFront'), 'the real window is brought to the front')
})

test('a headed browser is not restarted, and an explicit url wins', async () => {
  const { manager, calls } = managerIn('headed')
  const result = await manager.openWindow('s', { url: 'https://x.test/' })
  assert.equal(result.restarted, false)
  assert.equal(result.url, 'https://x.test/')
  assert.equal(calls.some((call) => call[0] === 'restart'), false)
  // No pageInfo either: an explicit URL means there is nothing to carry over.
  assert.equal(calls.some((call) => call[0] === 'pageInfo'), false)
})

test('a session with no page yet still opens a window', async () => {
  const { manager } = managerIn('headless')
  manager.pageInfo = async () => {
    throw new Error('no page')
  }
  const result = await manager.openWindow('s')
  assert.equal(result.url, null)
  assert.equal(result.layer, 'window')
})

test('headed mode leaves window geometry to the OS/browser instead of pinning 0,0', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../lib/browser.js', import.meta.url), 'utf8')
  const headlessBlock = source.match(/if \(mode === 'headless'\) \{[\s\S]*?\n    \}/)
  assert.ok(headlessBlock !== null, 'headless branch exists')
  assert.ok(headlessBlock[0].includes('--window-size='), '--window-size is scoped to headless mode')
  assert.ok(headlessBlock[0].includes("'--window-position=0,0'"), '--window-position=0,0 is scoped to headless mode')
})

test('windowed sessions are never reclaimed and do not run background screencasts', async () => {
  process.env.DSH_BROWSER_STREAM_LOG = 'off'
  const { ScreencastHub } = await import('../lib/screencast.js')
  const closed = []
  const manager = {
    navSeq: 0,
    setWatched() {},
    async activateSession() {},
    async restoreViewport() {},
    async closeSession(sessionId, opts) {
      closed.push([sessionId, opts?.reason])
    },
    session: () => undefined,
    touch() {},
    listSessions: () => [],
    async status() {
      return { running: true, mode: 'headed', session: { open: true, url: 'https://site.test/', title: 't' } }
    },
  }
  const hub = new ScreencastHub({
    manager,
    logger: silent,
    viewport: { width: 1440, height: 900 },
    renderScale: 1,
    maxWidth: 1151,
    maxHeight: 900,
    quality: 85,
    human: { has: () => false, snapshot: () => undefined, snapshotAll: () => [] },
  })
  const conn = {
    sessionId: 's1',
    watching: true,
    focusedAt: 1,
    bufferedAmount: 0,
    sendJson() {},
    sendBinary() {},
    on() {},
    close() {},
  }
  hub.connections.add(conn)
  await hub.handleMessage(conn, { type: 'guest-ready' })
  assert.equal(hub.guestGlue.has('s1'), true)

  hub.markWindowed('s1')
  assert.equal(hub.guestGlue.has('s1'), false, 'markWindowed clears leftover guestGlue entry')

  // Even if a stale guest-ready arrives while windowed, reapOnce must skip it.
  hub.guestGlue.set('s1', conn)
  hub.residency.lastUsed.set('s1', Date.now() - 60 * 60_000)
  const doomed = await hub.reapOnce({ now: Date.now() })
  assert.deepEqual(doomed, [], 'windowed session is exempt from idle reclaim')
  assert.deepEqual(closed, [], 'windowed session tab is never closed by reclaim')

  await hub.sync()
  assert.equal(hub.watched, undefined, 'no foreground screencast runs for a windowed session')
  assert.equal(hub.pollers.has('s1'), false, 'no poller runs for a windowed session')
})
