/**
 * Commit 2 — one vocabulary for what each layer (surface) can and cannot do.
 *
 * The system prompt used to tell every model to "load the browser-use skill
 * first" even when the tools were already published, and the layer notes claimed
 * the background browser had "no human logins" when it actually shares the
 * on-disk persistent profile with the standalone window. These tests pin the
 * corrected story across LAYER_NOTE, the status tool and the tool descriptions.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

process.env.DSH_BROWSER_STREAM_LOG = 'off'

const { LAYER_NOTE } = await import('../lib/surface-state.js')
const { createBrowserRouter } = await import('../lib/router.js')

const read = (name) => readFileSync(new URL(`../lib/${name}`, import.meta.url), 'utf8')
const toolsSource = read('tools.js')
const indexSource = read('index.js')

function makeRouter({ guest = false, surface = 'sidebar', mode = 'headless' } = {}) {
  const manager = {
    navSeq: 0,
    mode,
    status: async () => ({
      running: true,
      mode,
      session: { open: true, url: 'http://tab/page', title: 'tab', viewport: { width: 1440, height: 900 } },
    }),
  }
  const hub = {
    guestAvailable: (sessionId) => guest && sessionId === 'native',
    surfaceOf: () => surface,
    callGuest: async (sessionId, method) => (method === 'info' ? { url: 'http://panel/page', title: 'panel', w: 701, h: 921 } : {}),
  }
  return createBrowserRouter({ manager, hub })
}

test('every layer note states its login persistence and reach truthfully', () => {
  assert.match(LAYER_NOTE.sidebar, /临时分区/, 'sidebar is DSH temporary partition')
  assert.match(LAYER_NOTE.sidebar, /退出 DSH 后登录态清空/)
  assert.match(LAYER_NOTE.sidebar, /跨域 iframe/)
  assert.match(LAYER_NOTE.sidebar, /window/, 'and points to the window when those matter')

  assert.match(LAYER_NOTE.float, /临时分区/)
  assert.match(LAYER_NOTE.float, /退出 DSH 后登录态清空/)
  assert.match(LAYER_NOTE.float, /跨域 iframe/)

  assert.match(LAYER_NOTE.window, /持久化 profile/)
  assert.match(LAYER_NOTE.window, /跨重启保留/)
  assert.match(LAYER_NOTE.window, /跨域 iframe/)

  assert.match(LAYER_NOTE.headless, /持久化 profile/, 'headless shares the persistent profile, not "no logins"')
  assert.match(LAYER_NOTE.headless, /跨重启保留/)
  assert.match(LAYER_NOTE.headless, /看不见/)
  assert.equal(LAYER_NOTE.headless.includes('没有人的登录态'), false, 'the old misleading claim is gone')
})

test('status carries surfaceCapabilities for sidebar and float (temporary partition)', async () => {
  const sidebar = await makeRouter({ guest: true, surface: 'sidebar' }).status('native')
  assert.equal(sidebar.layer, 'sidebar')
  assert.deepEqual(sidebar.surfaceCapabilities, { persistentProfile: false, crossOriginFrameClick: false })

  const float = await makeRouter({ guest: true, surface: 'float' }).status('native')
  assert.equal(float.layer, 'float')
  assert.deepEqual(float.surfaceCapabilities, { persistentProfile: false, crossOriginFrameClick: false })
})

test('status carries surfaceCapabilities for window and headless (persistent profile + CDP)', async () => {
  const headless = await makeRouter({ guest: false, mode: 'headless' }).status('plain')
  assert.equal(headless.layer, 'headless')
  assert.deepEqual(headless.surfaceCapabilities, { persistentProfile: true, crossOriginFrameClick: true })

  const window = await makeRouter({ guest: false, mode: 'headed' }).status('plain')
  assert.equal(window.layer, 'window')
  assert.deepEqual(window.surfaceCapabilities, { persistentProfile: true, crossOriginFrameClick: true })
})

test('tool descriptions tell the same layer story', () => {
  assert.equal(toolsSource.includes('All sessions share one login profile'), false, 'the blanket login claim is gone')
  assert.match(toolsSource, /surfaceCapabilities/, 'status advertises the capability flags')
  assert.match(toolsSource, /crossOriginFrameClick/)
  assert.match(toolsSource, /sidebar\/float use DSH's temporary partition/, 'navigate explains the layer-dependent login store')
  assert.match(toolsSource, /Prefer `window` when logins must survive restarts/, 'present explains when to switch to window')
  assert.match(toolsSource, /cross-origin iframe/, 'present names the cross-origin iframe case')
  assert.match(toolsSource, /native downloads/, 'present names native downloads')
})

test('the system prompt only asks for the skill when lazyTools gates the suite', () => {
  assert.match(indexSource, /settings\.lazyTools === true/)
  assert.match(indexSource, /const lazyHint\s*=/)
  assert.match(indexSource, /sidebar and float are native panels in DSH/)
  assert.match(indexSource, /temporary partition/)
  assert.match(indexSource, /window \(a standalone real browser window\) and headless \(background\) share the plugin/)
  assert.match(indexSource, /on-disk persistent profile/)
  assert.match(indexSource, /logins are cleared when DSH exits/)
  assert.match(indexSource, /click into cross-origin iframes and download natively/)
})
