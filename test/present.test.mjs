/**
 * `browser_embedded_present` — the agent moving the human's view.
 *
 * The layers are not equally available: `sidebar`/`float` are Sidebar layout
 * operations that only a mounted panel can perform, while `window` is a property
 * of the deployment (a headed browser already is one). A refusal has to say which
 * of those it is, because the agent's next move differs: open the panel, change
 * the deployment, or stop asking.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

process.env.DSH_BROWSER_STREAM_LOG = 'off'

const { createBrowserRouter } = await import('../lib/router.js')

function makeManager({ mode = 'headless' } = {}) {
  const calls = []
  return {
    calls,
    mode,
    navSeq: 1,
    pageInfo: async () => ({ url: 'cdp://tab' }),
    status: async () => ({ running: true, mode }),
    activateSession: async (sessionId) => calls.push(['activate', sessionId]),
    openWindow: async (sessionId, options = {}) => {
      calls.push(['openWindow', sessionId, options])
      const restarted = mode !== 'headed'
      return { ok: true, layer: 'window', url: 'cdp://tab', restarted }
    },
    pageFor: async (sessionId) => ({
      send: async (method) => {
        calls.push([method])
        return {}
      },
    }),
  }
}

function makeHub({ panel = false, surface = 'sidebar' } = {}) {
  const calls = []
  return {
    calls,
    guestAvailable: () => panel,
    surfaceOf: () => (panel ? surface : undefined),
    callGuest: async (sessionId, method, params) => {
      calls.push([method, params])
      return { moved: true, layer: params.mode }
    },
  }
}

test('window on a headless deployment restarts into one and says so', async () => {
  // A window is a process property, so a headless browser has to be restarted
  // with --headless gone. The answer must admit the restart: every conversation
  // shares that process. No panel here: a mounted guest would be detached after
  // the switch (that path is covered in router tests), and this one stays fast.
  const manager = makeManager({ mode: 'headless' })
  const router = createBrowserRouter({ manager, hub: makeHub({ panel: false }) })
  const result = await router.present('s', 'window')
  assert.equal(result.layer, 'window')
  assert.equal(result.restarted, true)
  assert.equal(result.moved, false, 'a restart is not a surface move')
  assert.match(result.note, /restarted into windowed mode/)
  assert.ok(manager.calls.some(([name]) => name === 'openWindow'), 'the window layer is opened through the process')
})

test('window on a headed deployment just brings the window forward', async () => {
  const manager = makeManager({ mode: 'headed' })
  const router = createBrowserRouter({ manager, hub: makeHub({ panel: false }) })
  const result = await router.present('s', 'window')
  assert.equal(result.layer, 'window')
  assert.equal(result.restarted, false)
  assert.equal(result.moved, true)
  assert.match(result.note, /in front/)
})

test('float refuses when no panel is mounted, and names the way out', async () => {
  const router = createBrowserRouter({ manager: makeManager(), hub: makeHub({ panel: false }) })
  await assert.rejects(() => router.present('s', 'float'), /panel is not open/)
})

test('float asks the panel to move the tab and reports the layer it landed in', async () => {
  const hub = makeHub({ panel: true, surface: 'float' })
  const router = createBrowserRouter({ manager: makeManager(), hub })
  const result = await router.present('s', 'float')
  assert.deepEqual(hub.calls[0], ['present', { mode: 'float' }], 'the panel performs the layout move')
  assert.equal(result.layer, 'float', 'the answer describes where the page is now')
  assert.equal(result.moved, true)
})

test('openWindow detaches the panel guest so tools stop answering from it', async () => {
  // Two browsers: the panel and the window. While the guest is mounted,
  // viaGuestCore prefers it — the agent then drives the page the human is no
  // longer looking at. The switch has to hand routing over.
  let available = true
  const broadcasts = []
  const order = []
  const windowed = new Set()
  const hub = {
    guestAvailable: () => available && windowed.has('s') !== true,
    broadcast: (message, sessionId) => {
      broadcasts.push([message, sessionId])
      order.push('broadcast')
      // Only the reclaim asks the panel's guest to let go; the opening
      // transition broadcast that precedes it must not detach anything.
      if (message.type === 'reclaim') available = false
    },
    markWindowed: (sessionId) => {
      windowed.add(sessionId)
      order.push('mark')
    },
    takeLostPanel: () => undefined,
    // The panel learns "window" only from this push: the restart's own state
    // events fire before the mark and say windowed:false, so a panel that
    // reconnects during the restart mounts a guest (measured 2026-11-29: the
    // window and a panel copy then both existed).
    pushState: async () => order.push(`push:${windowed.has('s')}`),
  }
  const router = createBrowserRouter({ manager: makeManager({ mode: 'headless' }), hub })
  const result = await router.openWindow('s')
  assert.equal(result.panelDetached, true)
  assert.deepEqual(
    broadcasts.find(([message]) => message.type === 'reclaim'),
    [{ type: 'reclaim', sessionId: 's', reason: 'window' }, 's'],
  )
  assert.ok(order.includes('push:true'), 'the panel is told about the window after the mark')
  assert.ok(order.indexOf('mark') < order.indexOf('push:true'), 'the state that reaches the panel already says windowed')
})

test('a request that moves nothing says so instead of reading as done', async () => {
  // Measured 2026-11-29: present sidebar returned moved:false, the model treated
  // "switch surfaces" as done, and the human saw no change at all.
  const hub = {
    guestAvailable: () => true,
    surfaceOf: () => 'sidebar',
    callGuest: async () => ({ moved: false, layer: 'sidebar' }),
  }
  const router = createBrowserRouter({ manager: makeManager(), hub })
  const result = await router.present('s', 'sidebar')
  assert.equal(result.moved, false)
  assert.match(result.note, /nothing moved/)
  assert.match(result.note, /mode: "window"/, 'and points at the layer that would actually change something')
})
