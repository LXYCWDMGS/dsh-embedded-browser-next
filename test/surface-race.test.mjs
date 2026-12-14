/**
 * Commit 3 — races when moving between sidebar/float and the real window.
 *
 * Three failures bought these guards:
 *  - `present({ mode: "window" })` opened the window on the background tab's
 *    stale lastUrls while the native panel was showing a different page, because
 *    nobody asked the panel where it actually was.
 *  - 「浮窗」 from the window layer slept a blind 600 ms and then floated before
 *    the restored guest had mounted, leaving an empty floating pane on slow
 *    machines, and the first guest load raced the stale URL ref.
 *  - Closing the real window printed "press Back to panel", pointing at a button
 *    that had already disappeared as the panel restored itself.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

process.env.DSH_BROWSER_STREAM_LOG = 'off'

const { createBrowserRouter } = await import('../lib/router.js')
const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function makeRouter({ guest = true, info, liveUrl } = {}) {
  const calls = []
  const manager = {
    mode: 'headless',
    lastUrls: new Map([['s', liveUrl ?? 'https://remembered.test/']]),
    openWindow: async (sessionId, options) => {
      calls.push(['manager.openWindow', sessionId, options])
      return { ok: true, layer: 'window' }
    },
  }
  const hub = {
    guestAvailable: () => guest,
    callGuest: async (sessionId, method, params, options) => {
      calls.push(['callGuest', method, options])
      if (method !== 'info') return {}
      if (typeof info === 'function') return info()
      if (info instanceof Error) throw info
      return info ?? {}
    },
    markWindowed() {},
    broadcast() {},
    pushState: async () => {},
    windowed: new Set(),
  }
  return { router: createBrowserRouter({ manager, hub }), calls }
}

test('openWindow asks the native guest for its live URL before opening the window', async () => {
  const { router, calls } = makeRouter({ info: { url: 'https://live.test/page', title: 'Live', w: 800, h: 600 } })
  await router.openWindow('s')

  const info = calls.find((call) => call[0] === 'callGuest' && call[1] === 'info')
  assert.ok(info, 'the guest was asked for info')
  assert.equal(info[2]?.timeoutMs, 2000, 'with a short budget')
  const opened = calls.find((call) => call[0] === 'manager.openWindow')
  assert.equal(opened[2].url, 'https://live.test/page', 'the window opens on what the human actually sees')
})

test('an explicit url is passed through without asking the guest', async () => {
  const { router, calls } = makeRouter({ info: { url: 'https://live.test/page' } })
  await router.openWindow('s', { url: 'https://given.test/' })

  assert.equal(calls.some((call) => call[0] === 'callGuest'), false)
  const opened = calls.find((call) => call[0] === 'manager.openWindow')
  assert.equal(opened[2].url, 'https://given.test/')
})

test('when the guest does not answer, lastUrls is the fallback', async () => {
  const { router, calls } = makeRouter({ info: () => ({}) , liveUrl: 'https://remembered.test/' })
  await router.openWindow('s')

  const opened = calls.find((call) => call[0] === 'manager.openWindow')
  assert.equal(opened[2].url, 'https://remembered.test/')
})

test('a failing guest info still falls back instead of aborting the switch', async () => {
  const { router, calls } = makeRouter({ info: new Error('guest-timeout'), liveUrl: 'https://remembered.test/' })
  await router.openWindow('s')

  const opened = calls.find((call) => call[0] === 'manager.openWindow')
  assert.equal(opened[2].url, 'https://remembered.test/')
})

test('without a native guest openWindow keeps its old options', async () => {
  const { router, calls } = makeRouter({ guest: false, info: { url: 'https://live.test/' } })
  await router.openWindow('s')

  assert.equal(calls.some((call) => call[0] === 'callGuest'), false)
  const opened = calls.find((call) => call[0] === 'manager.openWindow')
  assert.equal(opened[2].url, undefined)
})

test('restoreFromWindow seeds the URL ref and clears the panel-layer state', () => {
  assert.match(client, /if \(typeof answer\.url === 'string' && \/\^https\?:\\\/\\\/\/i\.test\(answer\.url\)\)/)
  assert.match(client, /statusUrlRef\.current = answer\.url/)
  const body = client.slice(client.indexOf('const restoreFromWindow = async () => {'), client.indexOf('const tryPendingFloat = useCallback'))
  for (const line of ['ourFloatRef.current = false', 'ourFloatPaneRef.current = undefined', 'manualZoomRef.current = null']) {
    assert.ok(body.includes(line), `restoreFromWindow must reset: ${line}`)
  }
})

test('floating from the window waits for the restored guest instead of a blind 600 ms sleep', () => {
  assert.equal(client.includes('setTimeout(resolve, 600)'), false, 'the blind wait is gone')
  assert.match(client, /pendingFloatRef\.current = true/)
  assert.match(client, /const tryPendingFloat = useCallback\(\(\) => \{/)
  assert.match(client, /if \(nativeReady === true\) tryPendingFloat\(\)/)
  assert.match(client, /pendingFloatTimerRef\.current = setTimeout\(\(\) => tryPendingFloatRef\.current\?\.\(\), 3_000\)/, 'bounded fallback exists and goes through the latest-ref')
  assert.match(client, /const tryPendingFloatRef = useRef\(null\)/)
  assert.match(client, /tryPendingFloatRef\.current = tryPendingFloat/)
})

test('window-closed clears panel-layer state and tells the truth in both languages', () => {
  assert.ok(client.includes('独立窗口已关闭，正在自动恢复到侧栏面板（已保留页面地址与独立窗口登录态）'))
  assert.ok(client.includes('automatically restoring to the Sidebar panel'))
  assert.equal(client.includes('点「回到面板」在侧栏继续'), false, 'the contradictory copy is gone')
  const handler = client.slice(client.indexOf("if (message.type === 'window-closed') {"), client.indexOf("if (message.type === 'browser-restored') {"))
  for (const line of ['ourFloatRef.current = false', 'ourFloatPaneRef.current = undefined', 'manualZoomRef.current = null']) {
    assert.ok(handler.includes(line), `window-closed must reset: ${line}`)
  }
})
