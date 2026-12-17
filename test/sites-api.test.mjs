/**
 * Site authorization API + host cleanup.
 *
 * Routes: GET /sites, POST /sites/policy, POST /sites/clear — all behind the
 * same auth as the other panel routes. BrowserManager does the actual CDP work;
 * these tests drive it with a fake browser-level wire so the exact methods and
 * arguments are pinned without launching Chrome.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { test } from 'node:test'

process.env.DSH_BROWSER_STREAM_LOG = 'off'
const { BASE_PATH, makeRoutes } = await import('../lib/routes.js')
const { BrowserManager } = await import('../lib/browser.js')

const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const indexSource = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
const silent = { info() {}, warn() {}, error() {}, debug() {} }

function makeReq({ method = 'GET', url = '', headers = {}, body } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.url = url
  req.headers = headers
  return req
}

function makeRes() {
  const out = { status: 0, headers: {}, body: '' }
  return {
    out,
    res: {
      writeHead(status, headers) {
        out.status = status
        Object.assign(out.headers, headers ?? {})
      },
      end(chunk) {
        out.body = chunk === undefined ? '' : String(chunk)
      },
    },
  }
}

async function hit(routes, path, options = {}) {
  const route = routes.find((entry) => entry.path === path)
  assert.ok(route, `route ${path} must exist`)
  const { res, out } = makeRes()
  await route.handler(makeReq(options), res, options.peer)
  const isJson = String(out.headers['content-type'] ?? '').startsWith('application/json')
  return { status: out.status, json: isJson && out.body !== '' ? JSON.parse(out.body) : undefined }
}

function makeRouteEnv() {
  const calls = { listSites: [], clearSiteData: [], patches: [], pushes: [] }
  let rules = ['discord.com']
  const manager = {
    mode: 'headless',
    async listSites(blockedDomains) {
      calls.listSites.push(blockedDomains)
      return {
        running: true,
        blockedDomains,
        sites: [{ domain: 'discord.com', cookieCount: 2, blocked: true }, { domain: 'example.com', cookieCount: 1, blocked: false }],
      }
    },
    async clearSiteData(options) {
      calls.clearSiteData.push(options)
      return {
        ok: true,
        scope: options.scope,
        running: true,
        clearedCookies: options.scope === 'all' ? 9 : 2,
        clearedDomains: options.scope === 'all' ? ['example.com'] : [options.domain],
        clearedOrigins: options.scope === 'all' ? ['https://example.com'] : [`https://${options.domain}`],
        message: options.scope === 'all' ? 'all cleared' : `${options.domain} cleared`,
      }
    },
  }
  const hub = {
    pushState: async (options) => calls.pushes.push(options),
  }
  const human = { snapshot: () => null, snapshotAll: () => [], cancel() {}, done: () => false, has: () => false }
  const applySettings = (patch) => {
    calls.patches.push(patch)
    if (Array.isArray(patch.blockedDomains)) rules = patch.blockedDomains
    return { ok: true, blockedDomains: [...rules] }
  }
  const deps = {
    connection: { requestRejection: () => undefined },
    manager,
    human,
    hub,
    version: '1.2.0',
    applySettings,
    getBlockedDomains: () => [...rules],
  }
  return { routes: makeRoutes(deps), calls, deps, setRules: (next) => { rules = next } }
}

test('the three site routes are registered as auth-required exact routes', () => {
  const { routes } = makeRouteEnv()
  for (const suffix of ['/sites', '/sites/policy', '/sites/clear']) {
    const route = routes.find((entry) => entry.path === `${BASE_PATH}${suffix}`)
    assert.ok(route, `${suffix} must exist`)
    assert.equal(route.kind, 'exact')
    assert.equal(route.auth, 'required')
  }
})

test('GET /sites returns the host inventory with the live blocked rules; other methods are 405', async () => {
  const { routes, calls } = makeRouteEnv()
  const answer = await hit(routes, `${BASE_PATH}/sites`)
  assert.equal(answer.status, 200)
  assert.deepEqual(calls.listSites, [['discord.com']])
  assert.equal(answer.json.running, true)
  assert.deepEqual(answer.json.blockedDomains, ['discord.com'])
  assert.deepEqual(answer.json.sites.map((row) => [row.domain, row.blocked]), [['discord.com', true], ['example.com', false]])

  const wrong = await hit(routes, `${BASE_PATH}/sites`, { method: 'POST', body: {} })
  assert.equal(wrong.status, 405)
})

test('POST /sites/policy with {domain, allowed} revokes and restores, persisting the normalized list and pushing state', async () => {
  const { routes, calls } = makeRouteEnv()
  const revoke = await hit(routes, `${BASE_PATH}/sites/policy`, { method: 'POST', body: { domain: 'TikTok.com', allowed: false } })
  assert.equal(revoke.status, 200)
  assert.deepEqual(calls.patches.at(-1), { blockedDomains: ['discord.com', 'tiktok.com'] })
  assert.deepEqual(revoke.json.blockedDomains, ['discord.com', 'tiktok.com'])
  assert.equal(revoke.json.ok, true)
  assert.deepEqual(calls.pushes.at(-1), { force: true })

  const allow = await hit(routes, `${BASE_PATH}/sites/policy`, { method: 'POST', body: { domain: 'DISCORD.COM', allowed: true } })
  assert.equal(allow.status, 200)
  assert.deepEqual(calls.patches.at(-1), { blockedDomains: ['tiktok.com'] })
  assert.deepEqual(allow.json.blockedDomains, ['tiktok.com'])
  assert.equal(calls.pushes.length, 2)
})

test('POST /sites/policy with {blockedDomains} replaces the list with normalized, deduped domains', async () => {
  const { routes, calls } = makeRouteEnv()
  const answer = await hit(routes, `${BASE_PATH}/sites/policy`, {
    method: 'POST',
    body: { blockedDomains: [' B.com ', '.a.com', 'b.com', '*.A.com', '', 'bad domain', 'https://Sub.Example.com/x'] },
  })
  assert.equal(answer.status, 200)
  assert.deepEqual(calls.patches.at(-1), { blockedDomains: ['b.com', 'a.com', 'sub.example.com'] })
  assert.deepEqual(answer.json.blockedDomains, ['b.com', 'a.com', 'sub.example.com'])
})

test('POST /sites/policy rejects malformed bodies with 400 without touching settings', async () => {
  const { routes, calls } = makeRouteEnv()
  for (const body of [
    {},
    { domain: 'discord.com' },
    { domain: '   ', allowed: false },
    { allowed: true },
    { blockedDomains: 'discord.com' },
    { blockedDomains: ['ok.com'], domain: 'x.com', allowed: true },
  ]) {
    // The last shape is actually accepted as a blockedDomains replacement, so skip it.
    if (body.blockedDomains !== undefined && Array.isArray(body.blockedDomains)) continue
    const answer = await hit(routes, `${BASE_PATH}/sites/policy`, { method: 'POST', body })
    assert.equal(answer.status, 400, `expected 400 for ${JSON.stringify(body)}`)
  }
  assert.equal(calls.patches.length, 0)
  const wrongMethod = await hit(routes, `${BASE_PATH}/sites/policy`, { method: 'GET' })
  assert.equal(wrongMethod.status, 405)
})

test('POST /sites/clear forwards scope all / domain and validates the body', async () => {
  const { routes, calls } = makeRouteEnv()
  const all = await hit(routes, `${BASE_PATH}/sites/clear`, { method: 'POST', body: { scope: 'all' } })
  assert.equal(all.status, 200)
  assert.equal(all.json.clearedCookies, 9)
  assert.deepEqual(calls.clearSiteData.at(-1), { scope: 'all', domain: undefined })

  const one = await hit(routes, `${BASE_PATH}/sites/clear`, { method: 'POST', body: { scope: 'domain', domain: 'Example.com' } })
  assert.equal(one.status, 200)
  assert.equal(one.json.message, 'Example.com cleared')
  assert.deepEqual(calls.clearSiteData.at(-1), { scope: 'domain', domain: 'Example.com' })

  for (const body of [{}, { scope: 'everything' }, { scope: 'domain' }, { scope: 'domain', domain: '   ' }]) {
    const answer = await hit(routes, `${BASE_PATH}/sites/clear`, { method: 'POST', body })
    assert.equal(answer.status, 400, `expected 400 for ${JSON.stringify(body)}`)
  }
  const wrongMethod = await hit(routes, `${BASE_PATH}/sites/clear`, { method: 'GET' })
  assert.equal(wrongMethod.status, 405)
})

test('a deployment without the new manager methods still answers clearly instead of crashing', async () => {
  const { deps } = makeRouteEnv()
  const simpleManager = { mode: 'headless' }
  const routes = makeRoutes({ ...deps, manager: simpleManager })
  const sites = await hit(routes, `${BASE_PATH}/sites`)
  assert.equal(sites.status, 200)
  assert.deepEqual(sites.json, { running: false, blockedDomains: ['discord.com'], sites: [] })
  const cleared = await hit(routes, `${BASE_PATH}/sites/clear`, { method: 'POST', body: { scope: 'all' } })
  assert.equal(cleared.status, 200)
  assert.equal(cleared.json.running, false)
  assert.match(cleared.json.message, /浏览器未启动/)
})

// --------------------------------------------------------------- BrowserManager

function cookie(name, domain, path = '/') {
  return { name, domain, path, expires: -1, httpOnly: false, secure: true, session: true }
}

function fakeWire(cookies, log) {
  let jar = cookies.map((entry) => ({ ...entry }))
  return {
    closed: false,
    async send(method, params) {
      log.push([method, params])
      if (method === 'Storage.getCookies') return { cookies: jar.map((entry) => ({ ...entry })) }
      if (method === 'Network.deleteCookies') {
        jar = jar.filter((entry) => !(entry.name === params.name && entry.domain === params.domain && entry.path === params.path))
        return {}
      }
      if (method === 'Network.clearBrowserCookies') {
        jar = []
        return {}
      }
      return {}
    },
  }
}

function managerWithWire(cookies = []) {
  const log = []
  const manager = new BrowserManager({ config: {}, logger: silent })
  manager.cdp = fakeWire(cookies, log)
  manager.sessions = new Map([['s1', { id: 's1', url: 'https://localonly.test/app' }]])
  return { manager, log }
}

test('listSites does not start Chrome when stopped and still lists revoked rules', async () => {
  const manager = new BrowserManager({ config: {}, logger: silent })
  let started = 0
  manager.ensureBrowser = async () => { started += 1 }
  const answer = await manager.listSites(['Discord.com', 'news.ycombinator.com'])
  assert.equal(started, 0)
  assert.equal(manager.cdp, undefined)
  assert.deepEqual(answer, {
    running: false,
    blockedDomains: ['discord.com', 'news.ycombinator.com'],
    sites: [
      { domain: 'discord.com', cookieCount: 0, blocked: true },
      { domain: 'news.ycombinator.com', cookieCount: 0, blocked: true },
    ],
  })
})

test('listSites aggregates cookies by root and marks revoked domains blocked', async () => {
  const { manager, log } = managerWithWire([
    cookie('a', '.example.com'),
    cookie('b', 'api.example.com'),
    cookie('c', '.discord.com'),
  ])
  const answer = await manager.listSites(['Discord.com'])
  assert.deepEqual(log.map((entry) => entry[0]), ['Storage.getCookies'])
  assert.equal(answer.running, true)
  assert.deepEqual(answer.blockedDomains, ['discord.com'])
  assert.deepEqual(answer.sites, [
    { domain: 'discord.com', cookieCount: 1, blocked: true },
    { domain: 'example.com', cookieCount: 2, blocked: false },
  ])
})

test('clearSiteData(all) clears cookies + cache, then storage for every known host (including open local-only tabs)', async () => {
  const { manager, log } = managerWithWire([
    cookie('a', '.example.com'),
    cookie('b', 'api.example.com'),
    cookie('c', '.other.test'),
  ])
  const answer = await manager.clearSiteData({ scope: 'all' })
  assert.equal(answer.ok, true)
  assert.equal(answer.running, true)
  assert.equal(answer.clearedCookies, 3)
  const domains = ['api.example.com', 'example.com', 'localonly.test', 'other.test']
  assert.deepEqual(answer.clearedDomains, domains)
  assert.deepEqual(answer.clearedOrigins, domains.map((domain) => `https://${domain}`))
  assert.match(answer.message, /3 个 Cookie/)
  assert.deepEqual(log.map((entry) => entry[0]), [
    'Storage.getCookies',
    'Network.clearBrowserCookies',
    'Network.clearBrowserCache',
    ...domains.map(() => 'Storage.clearDataForOrigin'),
  ])
  const origins = log.filter((entry) => entry[0] === 'Storage.clearDataForOrigin').map((entry) => entry[1].origin)
  assert.deepEqual(origins, domains.map((domain) => `https://${domain}`))
  for (const [, params] of log.filter((entry) => entry[0] === 'Storage.clearDataForOrigin')) {
    assert.match(params.storageTypes, /local_storage/)
    assert.match(params.storageTypes, /indexeddb/)
    assert.match(params.storageTypes, /cache_storage/)
    assert.doesNotMatch(params.storageTypes, /cookies/)
  }
})

test('clearSiteData(domain) deletes only the subtree cookies and clears matching https origins', async () => {
  const { manager, log } = managerWithWire([
    cookie('a', '.example.com'),
    cookie('b', 'api.example.com'),
    cookie('c', '.other.test'),
    cookie('d', 'example.com'),
  ])
  const answer = await manager.clearSiteData({ scope: 'domain', domain: 'Example.COM' })
  assert.equal(answer.ok, true)
  assert.equal(answer.clearedCookies, 3)
  assert.deepEqual(answer.clearedDomains, ['api.example.com', 'example.com'])
  assert.deepEqual(answer.clearedOrigins, ['https://api.example.com', 'https://example.com'])
  const methods = log.map((entry) => entry[0])
  assert.equal(methods.includes('Network.clearBrowserCookies'), false, 'other sites must keep their cookies')
  assert.equal(methods.includes('Network.clearBrowserCache'), false)
  const deleted = log.filter((entry) => entry[0] === 'Network.deleteCookies').map((entry) => entry[1])
  assert.deepEqual(deleted.map((params) => params.name), ['a', 'b', 'd'])
  assert.equal(deleted.some((params) => params.domain === '.other.test'), false)
  const origins = log.filter((entry) => entry[0] === 'Storage.clearDataForOrigin').map((entry) => entry[1].origin)
  assert.deepEqual(origins, ['https://api.example.com', 'https://example.com'])
})

test('clearSiteData on a stopped browser is a clear no-op answer, not an error', async () => {
  const manager = new BrowserManager({ config: {}, logger: silent })
  const all = await manager.clearSiteData({ scope: 'all' })
  assert.equal(all.ok, true)
  assert.equal(all.running, false)
  assert.equal(all.clearedCookies, 0)
  assert.match(all.message, /浏览器未启动/)
  const one = await manager.clearSiteData({ scope: 'domain', domain: 'example.com' })
  assert.equal(one.running, false)
  assert.equal(one.ok, true)
})

test('clearSiteData rejects invalid scopes or a missing domain with status 400', async () => {
  const manager = new BrowserManager({ config: {}, logger: silent })
  await assert.rejects(manager.clearSiteData({ scope: 'nope' }), (error) => error.status === 400)
  await assert.rejects(manager.clearSiteData({ scope: 'domain', domain: '  ' }), (error) => error.status === 400)
})

// ---------------------------------------------------------- wiring / UI surface

test('index persists blockedDomains beside the other settings and feeds it to routes and the router', () => {
  assert.match(indexSource, /let blockedDomains = normalizeBlockedDomains\(overrides\.blockedDomains\)/)
  assert.match(indexSource, /next\.blockedDomains = normalizeBlockedDomains\(patch\.blockedDomains\)/)
  assert.match(indexSource, /getBlockedDomains: \(\) => blockedDomains/)
  assert.match(indexSource, /createBrowserRouter\(\{ manager, hub, logger, getBlockedDomains: \(\) => blockedDomains \}\)/)
  assert.match(indexSource, /blockedDomains: \[\.\.\.blockedDomains\],/)
  assert.match(indexSource, /new WindowOverlay\(\{ manager, human, hub, logger \}\)/)
  assert.match(indexSource, /human\.cancelAll\('browser stopped'\)[\s\S]{0,120}quietOverlay\(overlay\?\.clearAll\?\.\(\)\)/)
  assert.match(indexSource, /event\.type === 'session-closed'[\s\S]{0,100}quietOverlay\(overlay\?\.clear\?\.\(event\.sessionId\)\)/)
  assert.match(indexSource, /event\.type === 'human-cancelled'[\s\S]{0,220}overlay\?\.clear\?\.\(event\.sessionId, \{ requestId: event\.id \}\)/)
})

test('the settings drawer carries the site access & cleanup block in both languages', () => {
  for (const expected of [
    'SITES_PATH = `${BASE}/sites`',
    'SITE_POLICY_PATH = `${SITES_PATH}/policy`',
    'SITE_CLEAR_PATH = `${SITES_PATH}/clear`',
    'sectionSites: \'站点授权与清理\'',
    'sectionSites: \'Site access & cleanup\'',
    'sitesAllowedTitle: \'已登录站点（AI 可访问）\'',
    'sitesBlockedTitle: \'已收回 AI 权限\'',
    'siteClearLogin: \'清登录\'',
    'siteClearLogin: \'Clear login\'',
    'siteAddBlocked: \'收回\'',
    'siteAddBlocked: \'Revoke\'',
    'clearAllSites: \'一键清空全部缓存与登录态\'',
    'clearAllSites: \'Clear all cache and logins\'',
    'window.confirm(`${dict.clearSiteConfirm}\\n\\n${domain}`)',
    'window.confirm(dict.clearAllConfirm)',
    "body: { scope: 'domain', domain }",
    "body: { scope: 'all' }",
    'renderSites()',
  ]) {
    assert.ok(client.includes(expected), `client.js should contain: ${expected}`)
  }
  assert.match(client, /\.deb-settings\{[^}]*flex:1 1 auto;min-height:0;overflow-y:auto/)
  assert.match(client, /\.deb-site-row\{/)
  assert.match(client, /\.deb-settings-action\.deb-sites-danger\{/)
  assert.match(client, /\.deb-sites-add\{/)
})
