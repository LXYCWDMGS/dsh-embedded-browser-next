/**
 * Standalone-window switch transition: backend opening/failed broadcasts and
 * the panel's waiting / failed mask state machine.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

process.env.DSH_BROWSER_STREAM_LOG = 'off'

const { createBrowserRouter } = await import('../lib/router.js')
const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const routerSource = readFileSync(new URL('../lib/router.js', import.meta.url), 'utf8')

function makeManager({ mode = 'headless', failure } = {}) {
  const order = []
  return {
    order,
    mode,
    navSeq: 1,
    lastUrls: new Map([['s', 'https://example.test/']]),
    pageInfo: async () => ({ url: 'cdp://tab' }),
    status: async () => ({ running: true, mode }),
    activateSession: async () => {},
    openWindow: async (sessionId, options = {}) => {
      order.push(['openWindow', sessionId, options])
      if (failure !== undefined) throw new Error(failure)
      return { ok: true, layer: 'window', url: options.url ?? 'https://example.test/', restarted: mode !== 'headed' }
    },
    pageFor: async () => ({ send: async () => ({}) }),
  }
}

function makeHub(order, sessionId = 's') {
  const messages = []
  return {
    messages,
    guestAvailable: () => false,
    surfaceOf: () => undefined,
    broadcast: (message, target) => {
      messages.push([message, target])
      order?.push(['broadcast', message.type, message.state ?? ''])
    },
    markWindowed: () => order?.push(['markWindowed', sessionId]),
    takeLostPanel: () => order?.push(['takeLostPanel', sessionId]),
    pushState: async ({ force } = {}) => order?.push(['pushState', force === true]),
    callGuest: async () => ({ moved: true, layer: 'window' }),
  }
}

test('openWindow broadcasts window-transition opening before starting the browser, then succeeds without a failed event', async () => {
  const manager = makeManager()
  const order = manager.order
  const hub = makeHub(order)
  const router = createBrowserRouter({ manager, hub })
  const result = await router.openWindow('s', { url: 'https://example.test/' })

  assert.equal(result.layer, 'window')
  const first = hub.messages[0]
  assert.deepEqual(first, [{ type: 'window-transition', sessionId: 's', state: 'opening' }, 's'])
  const openingAt = order.findIndex(([kind, type]) => kind === 'broadcast' && type === 'window-transition')
  const startAt = order.findIndex(([kind]) => kind === 'openWindow')
  assert.ok(openingAt >= 0 && startAt >= 0 && openingAt < startAt, 'the panels enter the waiting state before the restart begins')
  assert.equal(
    hub.messages.some(([message]) => message.type === 'window-transition' && message.state === 'failed'),
    false,
    'success is signalled by the normal open:true/windowed:true push, not a failed event',
  )
  assert.ok(hub.messages.some(([message]) => message.type === 'window-transition' && message.state === 'opening'))
  assert.ok(order.some(([kind]) => kind === 'markWindowed'))
  assert.ok(order.some(([kind]) => kind === 'pushState'))
})

test('present({mode:"window"}) goes through the same opening transition', async () => {
  const manager = makeManager({ mode: 'headless' })
  const hub = makeHub(manager.order)
  const router = createBrowserRouter({ manager, hub })
  const result = await router.present('s', 'window')
  assert.equal(result.layer, 'window')
  assert.deepEqual(hub.messages[0], [{ type: 'window-transition', sessionId: 's', state: 'opening' }, 's'])
  assert.equal(hub.messages.some(([message]) => message.state === 'failed'), false)
})

test('a failed openWindow broadcasts window-transition failed with the reason, rethrows and never marks windowed', async () => {
  const manager = makeManager({ failure: 'Chrome failed to start (boom)' })
  const order = manager.order
  const hub = makeHub(order)
  const router = createBrowserRouter({ manager, hub })
  await assert.rejects(() => router.openWindow('s'), /Chrome failed to start \(boom\)/)

  assert.deepEqual(
    hub.messages.map(([message]) => message),
    [
      { type: 'window-transition', sessionId: 's', state: 'opening' },
      { type: 'window-transition', sessionId: 's', state: 'failed', error: 'Chrome failed to start (boom)' },
    ],
  )
  assert.ok(hub.messages.every(([, target]) => target === 's'), 'the transition stays on this session')
  assert.equal(order.some(([kind]) => kind === 'markWindowed'), false, 'a failed switch never claims the window owns the page')
  assert.equal(order.some(([kind]) => kind === 'pushState'), false)
})

test('present({mode:"window"}) failure also broadcasts the failed transition with the error text', async () => {
  const manager = makeManager({ failure: 'spawn EACCES' })
  const hub = makeHub(manager.order)
  const router = createBrowserRouter({ manager, hub })
  await assert.rejects(() => router.present('s', 'window'), /spawn EACCES/)
  assert.deepEqual(hub.messages.at(-1), [
    { type: 'window-transition', sessionId: 's', state: 'failed', error: 'spawn EACCES' },
    's',
  ])
})

test('the router emits the opening state defensively even when a panel broadcast throws', async () => {
  const manager = makeManager()
  const hub = makeHub(manager.order)
  const original = hub.broadcast
  hub.broadcast = (message, target) => {
    original(message, target)
    throw new Error('panel went away')
  }
  const router = createBrowserRouter({ manager, hub })
  const result = await router.openWindow('s', { url: 'https://example.test/' })
  assert.equal(result.layer, 'window', 'listener errors must not break the switch')
  assert.match(routerSource, /const emitTransition = \(state, error\) => \{[\s\S]{0,260}catch \{[\s\S]{0,80}\/\* a panel that already went away must not abort the switch \*\//)
  assert.match(routerSource, /emitTransition\('opening'\)/)
  assert.match(routerSource, /catch \(error\) \{[\s\S]{0,260}emitTransition\('failed', String\(error\?\.message \?\? error\)\)[\s\S]{0,80}throw error/)
})

test('client state machine keeps a waiting mask through open:false, times out at 25s and clears only on open:true + windowed:true', () => {
  assert.ok(client.includes('const [windowTransition, setWindowTransition] = useState(null)'))
  assert.match(client, /const beginWindowTransition = \(\) => \{[\s\S]{0,900}setWindowTransition\(\{ status: 'opening' \}\)[\s\S]{0,500}\}, 25_000\)/)
  assert.match(client, /const failWindowTransition = \(error\) => \{[\s\S]{0,220}setWindowTransition\(\{ status: 'failed', error: reason === '' \? dict\.windowSwitchUnknown : reason \}\)/)
  assert.match(client, /const finishWindowTransition = \(\) => \{[\s\S]{0,180}setWindowTransition\(null\)/)
  assert.match(client, /const dismissWindowTransition = \(\) => \{[\s\S]{0,200}setWindowTransition\(null\)/)

  // WS handlers: opening enters the state, failed carries the reason, success
  // is inferred from the real window state (never from the HTTP request alone).
  assert.match(client, /if \(message\.type === 'window-transition'\) \{[\s\S]{0,180}if \(message\.state === 'opening'\) beginWindowTransition\(\)[\s\S]{0,120}else if \(message\.state === 'failed'\) failWindowTransition\(message\.error \?\? dict\.windowSwitchUnknown\)/)
  assert.match(client, /if \(message\.open === true && nextWindowed === true\) finishWindowTransition\(\)/)
  assert.match(client, /if \(snapshot\.open === true && helloWindowed === true\) finishWindowTransition\(\)/)

  // Empty / checking states and the older overlays are suppressed while the mask exists.
  assert.match(client, /windowTransition === null && open === undefined/)
  assert.match(client, /windowTransition === null && open === false/)
  assert.match(client, /windowTransition === null && open === true && windowed === true/)
  assert.match(client, /const hint = windowTransition === null && open === true/)

  // The socket survives the brief open:false restart gap to hear failed/success,
  // without reconnecting when the opening state is first entered (that could
  // lose an immediate failed broadcast). A ref keeps the existing socket alive.
  assert.ok(client.includes('const windowTransitionHoldRef = useRef(false)'))
  assert.match(client, /windowTransitionHoldRef\.current = true/)
  assert.match(client, /if \(sessionId === '' \|\| \(open !== true && windowTransitionHoldRef\.current !== true\)\)/)
  assert.match(client, /const connect = \(\) => \{[\s\S]{0,420}?if \(open !== true && windowTransitionHoldRef\.current !== true\) \{[\s\S]{0,120}?setConnection\('idle'\)/)
  assert.match(client, /\}, \[sessionId, open, streamBase, applySnapshot, paint\]\)/)
})

test('client openInWindow enters opening immediately, keeps a retry URL and maps failures to the failed mask', () => {
  const start = client.indexOf('const openInWindow = async () => {')
  const end = client.indexOf('const title =', start)
  assert.ok(start > 0 && end > start)
  const block = client.slice(start, end)
  assert.match(block, /const targetUrl = httpUrl !== '' \? httpUrl : lastHttpUrlRef\.current/)
  assert.match(block, /if \(targetUrl === ''\) return/)
  assert.match(block, /beginWindowTransition\(\)\s*\n\s*setBusy\(true\)/)
  assert.match(block, /body: \{ sessionId, url: targetUrl \}/)
  assert.match(block, /catch \(error\) \{\s*\n\s*failWindowTransition\(String\(error\?\.message \?\? error\)\)/)
  assert.doesNotMatch(
    block,
    /finishWindowTransition\(\)/,
    'only the pushed open:true/windowed:true state may end the waiting mask',
  )
})

test('client renders the opening spinner/hint, the failed reason plus retry and back-to-sidebar controls', () => {
  assert.ok(client.includes(".deb-window-transition{position:absolute;inset:0;z-index:4;"))
  assert.ok(client.includes('.deb-window-spinner{'))
  assert.ok(client.includes('@keyframes deb-window-spin{to{transform:rotate(360deg)}}'))
  assert.match(client, /role: windowTransition\.status === 'failed' \? 'alert' : 'status'/)
  assert.match(client, /`\$\{dict\.windowSwitchFailed\}\$\{windowTransition\.error\}`/)
  assert.match(client, /className: 'deb-primary',[\s\S]{0,160}onClick: \(\) => void openInWindow\(\)/)
  assert.match(client, /dict\.windowSwitchRetry/)
  assert.match(client, /onClick: dismissWindowTransition/)
  assert.match(client, /dict\.windowSwitchBack/)
  assert.match(client, /dict\.windowSwitchOpeningHint/)
  assert.ok(client.includes("windowSwitchOpening: '正在切换到独立窗口…'"))
  assert.ok(client.includes("windowSwitchOpeningHint: '正在启动独立浏览器并同步当前页面，请稍候…'"))
  assert.ok(client.includes("windowSwitchFailed: '切换到独立窗口失败：'"))
  assert.ok(client.includes("windowSwitchTimeout: '等待超时（25 秒）'"))
  assert.ok(client.includes("windowSwitchRetry: '重试独立窗口'"))
  assert.ok(client.includes("windowSwitchBack: '回到侧栏'"))
  assert.ok(client.includes("windowSwitchOpening: 'Switching to standalone window…'"))
  assert.ok(client.includes("windowSwitchOpeningHint: 'Starting the standalone browser and syncing the current page — one moment…'"))
  assert.ok(client.includes("windowSwitchFailed: 'Could not switch to the standalone window: '"))
  assert.ok(client.includes("windowSwitchTimeout: 'timed out after 25 seconds'"))
  assert.ok(client.includes("windowSwitchRetry: 'Retry standalone window'"))
  assert.ok(client.includes("windowSwitchBack: 'Back to sidebar'"))
})
