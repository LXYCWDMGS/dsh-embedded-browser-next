/**
 * The AI-facing gate for revoked sites.
 *
 * Revoking a domain must stop every tool route that could read or act on that
 * page, while leaving the human's own manual clicks untouched (those do not go
 * through this router). Explicit-URL calls are judged on their target; calls that
 * act on the current page are judged on the URL the active layer reports. With
 * no rules the check must be free (no extra round-trip).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

process.env.DSH_BROWSER_STREAM_LOG = 'off'
const { createBrowserRouter } = await import('../lib/router.js')

const PAGE_METHODS = [
  'snapshot', 'click', 'clickSelector', 'clickText', 'clickPoint', 'clickAt',
  'fill', 'type', 'typePoint', 'press', 'hover', 'hoverPoint', 'select', 'check',
  'scroll', 'drag', 'evaluate', 'evalJs', 'readElement', 'screenshot', 'upload',
  'waitFor', 'goBack', 'goForward', 'reload', 'dialog',
]

function makeManager() {
  const calls = []
  let currentUrl = 'https://discord.com/channels/1'
  const manager = {
    mode: 'headless',
    navSeq: 1,
    lastUrls: new Map(),
    session: () => undefined,
    set currentUrl(value) {
      currentUrl = value
    },
    async pageInfo(sessionId) {
      calls.push(['pageInfo', sessionId])
      return { url: currentUrl, title: 'Page', readyState: 'complete', viewport: { width: 800, height: 600 } }
    },
    async status() {
      calls.push(['status'])
      return { running: true, mode: 'headless', session: { open: true, url: currentUrl, title: 'Page' } }
    },
    async navigate(sessionId, url) {
      calls.push(['navigate', sessionId, url])
      return { session: { url } }
    },
    async httpFetch(sessionId, options) {
      calls.push(['httpFetch', sessionId, options])
      return { ok: true }
    },
    async download(sessionId, options) {
      calls.push(['download', sessionId, options])
      return { ok: true }
    },
    async setDownloadPath(dir) {
      calls.push(['setDownloadPath', dir])
      return { downloadPath: dir }
    },
  }
  for (const name of PAGE_METHODS) {
    manager[name] = async (...args) => {
      calls.push([name, ...args])
      if (name === 'snapshot') return { url: currentUrl, title: 'Page', elements: [], text: '' }
      return { ok: true }
    }
  }
  return { manager, calls }
}

function makeRouter(options = {}) {
  const { manager, calls } = makeManager()
  const guestCalls = []
  const hub = {
    residency: { mode: 'on-demand' },
    guestAvailable: () => options.guestAvailable === true,
    callGuest: async (sessionId, method, params, opts) => {
      guestCalls.push([sessionId, method, params, opts])
      return await (options.callGuest?.(method, params) ?? {})
    },
  }
  let rules = options.rules ?? ['discord.com']
  const router = createBrowserRouter({
    manager,
    hub,
    getBlockedDomains: () => rules,
  })
  return {
    router,
    manager,
    calls,
    guestCalls,
    setRules: (next) => {
      rules = next
    },
  }
}

function expectBlocked(promise, { action, rule = 'discord.com' } = {}) {
  return assert.rejects(promise, (error) => {
    assert.equal(error.code, 'site-blocked')
    assert.match(error.message, /该站点权限已被用户收回/)
    assert.match(error.message, /浏览器面板「设置 → 站点授权与清理」中重新勾选放行/)
    assert.match(error.message, new RegExp(rule.replace(/\./g, '\\.')))
    if (action !== undefined) assert.equal(error.action, action)
    return true
  })
}

test('explicit-URL calls are refused when the target is revoked, before touching the manager', async () => {
  const { router, calls } = makeRouter()
  await expectBlocked(router.navigate('s1', 'https://discord.com/channels/1'), { action: 'navigate' })
  await expectBlocked(router.httpFetch('s1', { url: 'https://api.discord.com/v1' }), { action: 'httpFetch' })
  await expectBlocked(router.download('s1', { url: 'https://cdn.discord.com/a.png' }), { action: 'download' })
  assert.deepEqual(calls, [], 'none of the blocked targets reached the browser')
})

test('download without a URL only chooses a directory and is not gated', async () => {
  const { router, calls } = makeRouter()
  await router.download('s1', {})
  assert.ok(calls.some((call) => call[0] === 'setDownloadPath'))
  assert.equal(calls.some((call) => call[0] === 'download'), false)
})

test('navigating away from a revoked page to an allowed site still works', async () => {
  const { router, manager, calls } = makeRouter()
  manager.currentUrl = 'https://discord.com/channels/1'
  await router.navigate('s1', 'https://example.com/')
  assert.ok(calls.some((call) => call[0] === 'navigate' && call[2] === 'https://example.com/'))
  assert.equal(calls.some((call) => call[0] === 'pageInfo'), false, 'target check does not need the current page')
})

test('httpFetch / download with a URL are also refused while the current page is revoked (they execute in its context)', async () => {
  const fetchCase = makeRouter()
  fetchCase.manager.currentUrl = 'https://discord.com/channels/1'
  await expectBlocked(fetchCase.router.httpFetch('s1', { url: 'https://example.com/api' }), { action: 'httpFetch' })
  assert.equal(fetchCase.calls.some((call) => call[0] === 'httpFetch'), false)

  const downloadCase = makeRouter()
  downloadCase.manager.currentUrl = 'https://discord.com/channels/1'
  await expectBlocked(downloadCase.router.download('s1', { url: 'https://example.com/file.zip' }), { action: 'download' })
  assert.equal(downloadCase.calls.some((call) => call[0] === 'download'), false)
})

test('every current-page read/write/interaction is refused on a revoked page', async () => {
  const cases = [
    ['snapshot', []],
    ['click', [0]],
    ['clickSelector', ['#go']],
    ['clickText', ['Go']],
    ['clickPoint', [{ x: 1, y: 2 }]],
    ['clickAt', [{ x: 1, y: 2 }]],
    ['fill', [0, 'text']],
    ['type', [0, 'text']],
    ['typePoint', [{ x: 1, y: 2 }, 'text']],
    ['press', ['Enter']],
    ['hover', [0]],
    ['hoverPoint', [{ x: 1, y: 2 }]],
    ['select', [0, 'value']],
    ['check', [0]],
    ['scroll', ['down']],
    ['drag', [0, 1]],
    ['evaluate', ['1+1']],
    ['evalJs', ['1+1']],
    ['readElement', ['#a']],
    ['screenshot', []],
    ['upload', [0, ['/tmp/a.txt']]],
    ['waitFor', [{ op: 'delay', ms: 1 }]],
    ['goBack', []],
    ['goForward', []],
    ['reload', []],
    ['dialog', [{ accept: true }]],
  ]
  for (const [name, args] of cases) {
    const { router, calls } = makeRouter()
    await expectBlocked(router[name]('s1', ...args), { action: name })
    const touched = calls.filter((call) => call[0] !== 'pageInfo')
    assert.deepEqual(touched, [], `${name} must not reach the browser on a revoked page`)
  }
})

test('subdomain pages are covered by a parent rule; lookalikes are allowed', async () => {
  const blocked = makeRouter()
  blocked.manager.currentUrl = 'https://api.discord.com/login'
  await expectBlocked(blocked.router.snapshot('s1'), { action: 'snapshot' })
  assert.equal(blocked.calls.some((call) => call[0] === 'snapshot'), false)

  const allowed = makeRouter()
  allowed.manager.currentUrl = 'https://notdiscord.com/'
  await allowed.router.snapshot('s1')
  assert.ok(allowed.calls.some((call) => call[0] === 'snapshot'), 'a lookalike domain is not covered by discord.com')
})

test('the page URL is read from the guest when a native panel answers', async () => {
  const { router, guestCalls, calls } = makeRouter({
    guestAvailable: true,
    callGuest: (method) => (method === 'info' ? { url: 'https://discord.com/x', w: 800, h: 600 } : { ok: true }),
  })
  await expectBlocked(router.snapshot('s1'), { action: 'snapshot' })
  assert.deepEqual(guestCalls.map((call) => call[1]), ['info'], 'only the URL probe ran; snapshot never reached the guest')
  assert.equal(calls.some((call) => call[0] === 'snapshot'), false)
})

test('no rules configured means no page probe and normal dispatch continues', async () => {
  const { router, calls, manager } = makeRouter({ rules: [] })
  manager.currentUrl = 'https://discord.com/x'
  await router.snapshot('s1')
  assert.equal(calls.some((call) => call[0] === 'pageInfo'), false)
  assert.equal(calls.filter((call) => call[0] === 'snapshot').length, 1)
})

test('re-allowing a site takes effect on the very next call (live rules closure)', async () => {
  const { router, calls, setRules } = makeRouter()
  await expectBlocked(router.click('s1', 0), { action: 'click' })
  setRules([])
  await router.click('s1', 0)
  assert.ok(calls.some((call) => call[0] === 'click'), 'after removing the rule the click reaches the page')
})

test('status and pageInfo remain available so the agent can inspect a revoked page', async () => {
  const { router } = makeRouter()
  const status = await router.status('s1')
  assert.equal(status.running, true)
  const info = await router.pageInfo('s1')
  assert.equal(typeof info.url, 'string')
})

test('the router exposes live mode so ask_human can tell a standalone window from a panel', () => {
  const { router, manager } = makeRouter()
  manager.mode = 'headed'
  assert.equal(router.mode, 'headed')
  manager.mode = 'headless'
  assert.equal(router.mode, 'headless')
})
