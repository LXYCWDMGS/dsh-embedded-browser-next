/**
 * Commit 4 — settings v2: hot AI-surface switches, compactTools override,
 * runtime summary, and the one-click "free idle memory" reclaim.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { test } from 'node:test'

process.env.DSH_BROWSER_STREAM_LOG = 'off'

const { BASE_PATH, makeRoutes } = await import('../lib/routes.js')
const { ScreencastHub } = await import('../lib/screencast.js')

const read = (name) => readFileSync(new URL(`../lib/${name}`, import.meta.url), 'utf8')
const client = read('client.js')
const indexSource = read('index.js')
const routesSource = read('routes.js')

function makeDeps(overrides = {}) {
  const manager = {
    status: async () => ({ running: true, mode: 'headless', sessions: 0 }),
    listSessions: () => [],
    executable: '/usr/bin/chrome',
    mode: 'headless',
    profileDir: () => '/tmp/profile',
  }
  const human = {
    snapshot: () => null,
    snapshotAll: () => [],
    cancel() {},
    done: () => false,
    has: () => false,
  }
  const hub = {
    connections: new Map(),
    connectionsFor: () => [],
    framesDropped: 0,
    watched: null,
    pollers: new Set(),
    pushState: async () => {},
    sync: async () => {},
    residency: { describe: () => ({ mode: 'on-demand', idleMinutes: 15, maxLive: 3 }) },
  }
  const connection = { requestRejection: () => undefined }
  return { deps: { connection, manager, human, hub, version: '1.1.0', ...overrides } }
}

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
  await route.handler(makeReq(options), res)
  const isJson = String(out.headers['content-type'] ?? '').startsWith('application/json')
  return { status: out.status, json: isJson && out.body !== '' ? JSON.parse(out.body) : undefined }
}

test('POST /settings forwards the new switches and validation errors are 400', async () => {
  const patches = []
  const { deps } = makeDeps({
    applySettings: (patch) => {
      patches.push(patch)
      return { ok: true }
    },
  })
  const routes = makeRoutes(deps)
  const good = await hit(routes, `${BASE_PATH}/settings`, {
    method: 'POST',
    body: { aiPresent: 'off', aiPresentFloat: false, aiPresentWindow: false, compactTools: true },
  })
  assert.equal(good.status, 200)
  assert.deepEqual(patches.at(-1), { aiPresent: 'off', aiPresentFloat: false, aiPresentWindow: false, compactTools: true })

  const badMaster = await hit(routes, `${BASE_PATH}/settings`, { method: 'POST', body: { aiPresent: 'maybe' } })
  assert.equal(badMaster.status, 400)
  const badFloat = await hit(routes, `${BASE_PATH}/settings`, { method: 'POST', body: { aiPresentFloat: 'yes' } })
  assert.equal(badFloat.status, 400)
  const badCompact = await hit(routes, `${BASE_PATH}/settings`, { method: 'POST', body: { compactTools: 1 } })
  assert.equal(badCompact.status, 400)
  assert.equal(patches.length, 1, 'invalid patches never reach applySettings')
})

test('GET /settings returns the runtime summary while POST keeps policy fields', async () => {
  const { deps } = makeDeps({
    applySettings: (patch) => {
      if (Object.keys(patch).length === 0) {
        return {
          mode: 'on-demand',
          idleMinutes: 15,
          maxLive: 3,
          idleShutdownMinutes: 10,
          liveGuests: 2,
          browserRunning: true,
          browserMode: 'headless',
          aiPresent: 'allow',
          aiPresentFloat: true,
          aiPresentWindow: true,
          compactTools: false,
        }
      }
      return { ...patch, liveGuests: 0 }
    },
  })
  const routes = makeRoutes(deps)
  const read = await hit(routes, `${BASE_PATH}/settings`, { method: 'GET' })
  assert.equal(read.status, 200)
  for (const key of ['liveGuests', 'browserRunning', 'browserMode', 'aiPresent', 'aiPresentFloat', 'aiPresentWindow', 'compactTools']) {
    assert.ok(key in read.json, `GET /settings must carry ${key}`)
  }
  const write = await hit(routes, `${BASE_PATH}/settings`, { method: 'POST', body: { aiPresentFloat: false } })
  assert.equal(write.status, 200)
})

test('POST /reclaim-now frees idle panels and reports the count; GET is 405', async () => {
  let called = 0
  const { deps } = makeDeps({
    hub: {
      connections: new Map(),
      connectionsFor: () => [],
      framesDropped: 0,
      watched: null,
      pollers: new Set(),
      pushState: async () => {},
      sync: async () => {},
      residency: { describe: () => ({}) },
      reclaimNow: async () => {
        called += 1
        return ['session-aaaa1111', 'session-bbbb2222']
      },
    },
  })
  const routes = makeRoutes(deps)
  const answer = await hit(routes, `${BASE_PATH}/reclaim-now`, { method: 'POST', body: {} })
  assert.equal(answer.status, 200)
  assert.equal(answer.json.ok, true)
  assert.equal(answer.json.reclaimed, 2)
  assert.equal(called, 1)

  const rejected = await hit(routes, `${BASE_PATH}/reclaim-now`, { method: 'GET' })
  assert.equal(rejected.status, 405)
})

async function makeReclaimHub() {
  const manager = {
    navSeq: 0,
    lastUrls: new Map(),
    setWatched() {},
    async activateSession() {},
    async restoreViewport() {},
    session: () => undefined,
    touch() {},
    listSessions: () => [],
    async status() {
      return { running: true, mode: 'headless', session: { open: true, url: 'https://x.test/', title: 'x' } }
    },
  }
  const broadcast = []
  const hub = new ScreencastHub({
    manager,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    viewport: { width: 1440, height: 900 },
    renderScale: 1,
    maxWidth: 1151,
    maxHeight: 900,
    quality: 85,
    human: { snapshot: () => undefined, snapshotAll: () => [], has: (id) => id === 'pending' },
  })
  hub.pushState = async () => {}
  hub.broadcast = (message, sessionId) => broadcast.push([message, sessionId])
  hub.residency = {
    isPinned: (id) => id === 'pinned',
    busy: () => false,
    lastUsed: new Map([['idle', Date.now()], ['watched', Date.now()]]),
    describe: () => ({}),
  }
  for (const id of ['idle', 'watched', 'pinned', 'pending', 'windowed']) hub.guestGlue.set(id, { closed: false })
  hub.windowed.add('windowed')
  const connection = (sessionId, watching) => ({
    sessionId,
    watching,
    focusedAt: 0,
    bufferedAmount: 0,
    sendJson() {},
    sendBinary() {},
    on() {},
    close() {},
  })
  hub.connections.add(connection('idle', false))
  hub.connections.add(connection('watched', true))
  hub.connections.add(connection('pinned', false))
  hub.connections.add(connection('pending', false))
  hub.connections.add(connection('windowed', false))
  return { hub, broadcast }
}

test('reclaimNow skips watched, pinned, pending-human and windowed sessions', async () => {
  const { hub, broadcast } = await makeReclaimHub()
  const reclaimed = await hub.reclaimNow()
  assert.deepEqual(reclaimed, ['idle'], 'only the idle, unwatched native guest is asked to go')
  assert.deepEqual(broadcast, [[{ type: 'reclaim', sessionId: 'idle' }, 'idle']])
  assert.equal(hub.reclaiming.has('idle'), true)
  for (const timer of hub.reclaimWatch.values()) clearTimeout(timer)
})

test('reclaimNow returns nothing when every guest is protected', async () => {
  const { hub, broadcast } = await makeReclaimHub()
  for (const connection of hub.connections) connection.watching = true
  const reclaimed = await hub.reclaimNow()
  assert.deepEqual(reclaimed, [])
  assert.equal(broadcast.length, 0)
})

test('the backend persists the live switches and reads compactTools at startup', () => {
  assert.match(indexSource, /if \(overrides\.aiPresent === 'allow' \|\| overrides\.aiPresent === 'off'\) settings\.aiPresent = overrides\.aiPresent/)
  assert.match(indexSource, /if \(typeof overrides\.aiPresentFloat === 'boolean'\) settings\.aiPresentFloat = overrides\.aiPresentFloat/)
  assert.match(indexSource, /if \(typeof overrides\.aiPresentWindow === 'boolean'\) settings\.aiPresentWindow = overrides\.aiPresentWindow/)
  assert.match(indexSource, /if \(typeof overrides\.compactTools === 'boolean'\) settings\.compactTools = overrides\.compactTools/)
  assert.match(indexSource, /liveGuests: hub\?\.guestGlue\?\.size \?\? 0/)
  assert.match(indexSource, /browserRunning: manager\.cdp !== undefined/)
  assert.match(indexSource, /browserMode: manager\.mode \?\? null/)
  assert.match(indexSource, /next\.compactTools = patch\.compactTools/)
  assert.match(indexSource, /settings\.aiPresent = next\.aiPresent/)
  assert.match(routesSource, /reclaim-now/)
})

test('the settings panel fills the panel while open, has presets, AI switches, compact toggle and the reclaim button', () => {
  assert.match(client, /\.deb-settings\{[^}]*flex:1 1 auto;min-height:0;overflow-y:auto/)
  assert.match(client, /\.deb-settings\{[^}]*scrollbar-gutter:stable/)
  assert.match(client, /\.deb-settings::-webkit-scrollbar\{width:10px\}/)
  assert.match(client, /\.deb-settings::-webkit-scrollbar-track\{background:rgba\(127,127,127,\.14\);border-radius:999px\}/)
  assert.match(client, /\.deb-settings::-webkit-scrollbar-thumb\{background:rgba\(127,127,127,\.6\);border-radius:999px;min-height:36px\}/)
  assert.equal(client.includes('max-height:55%'), false, 'the old half-height drawer leaves a white stage strip that reads as unloaded')
  assert.match(client, /\[data-dsh-embedded-browser\]\[data-settings-open\] \.deb-stage\{display:none\}/)
  assert.ok(client.includes("'data-settings-open': settingsOpen === true ? 'true' : undefined"))
  assert.match(client, /RECLAIM_NOW_PATH = `\$\{BASE\}\/reclaim-now`/)
  assert.match(client, /id: 'low',[^\n]*patch: \{ mode: 'on-demand', idleMinutes: 5, maxLive: 1, idleShutdownMinutes: 5 \}/)
  assert.match(client, /id: 'balanced',[^\n]*patch: \{ mode: 'on-demand', idleMinutes: 15, maxLive: 3, idleShutdownMinutes: 10 \}/)
  assert.match(client, /id: 'multi',[^\n]*patch: \{ mode: 'always', idleMinutes: 30, maxLive: 5, idleShutdownMinutes: 30 \}/)
  assert.ok(client.includes('省内存（低配推荐）'))
  assert.ok(client.includes('均衡（默认）'))
  assert.ok(client.includes('多任务常驻'))
  assert.ok(client.includes('允许 AI 自动切浮窗'))
  assert.ok(client.includes('允许 AI 自动开独立窗口'))
  assert.ok(client.includes('工具精简模式（15 个主力工具省 Token · 重启生效）'))
  assert.ok(client.includes('已保存 ✓'))
  assert.ok(client.includes('释放闲置内存'))
  assert.ok(client.includes('Idle exit for standalone/background Chrome'))
  assert.ok(client.includes('Compact tools (15 core tools save tokens · restart required)'))
  assert.ok(client.includes('Saved ✓'))
  assert.ok(client.includes('Free idle memory'))
})
