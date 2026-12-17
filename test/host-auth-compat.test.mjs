/**
 * Host route-auth compatibility between DSH 0.2.x and 0.3.0-rc.x.
 *
 * DSH 0.2.x let a plugin guard its own routes with
 * `connection.requestRejection(req)`. DSH 0.3.0 removed that method: the web
 * server now authorizes every route itself (routes default to `auth: 'required'`)
 * and passes the admitted Peer as the handler's trailing argument —
 * `(req, res, peer?)` for HTTP and `(req, socket, head, peer?)` for upgrades.
 *
 * Calling the removed method unconditionally threw on every request, which is
 * what left the sidebar stuck on 「正在检查这个会话的浏览器…」 in 0.3.0-rc.2.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { test } from 'node:test'

process.env.DSH_BROWSER_STREAM_LOG = 'off'

const { BASE_PATH, makeRoutes, makeUpgradeRoute, rejectionFor } = await import('../lib/routes.js')

const indexSource = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')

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
  }
  return { connection: undefined, manager, human, hub, version: '1.1.0', ...overrides }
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

async function hit(routes, path, options = {}, peer) {
  const route = routes.find((entry) => entry.path === path)
  assert.ok(route, `route ${path} must exist`)
  const { res, out } = makeRes()
  await route.handler(makeReq(options), res, peer)
  const isJson = String(out.headers['content-type'] ?? '').startsWith('application/json')
  return { status: out.status, json: isJson && out.body !== '' ? JSON.parse(out.body) : undefined }
}

const LIVE_PEER = { signal: { aborted: false } }

test('every HTTP route declares auth: required', () => {
  const routes = makeRoutes(makeDeps())
  assert.equal(routes.length, 16)
  for (const route of routes) {
    assert.equal(route.auth, 'required', `${route.path} must declare auth: required`)
  }
  const upgrade = makeUpgradeRoute(makeDeps())
  assert.equal(upgrade.auth, 'required', 'the upgrade route must declare auth: required')
})

test('0.2.x: legacy connection.requestRejection still decides, even without a peer', async () => {
  const routes = makeRoutes(makeDeps({ connection: { requestRejection: () => 401 } }))
  const denied = await hit(routes, `${BASE_PATH}/debug`)
  assert.equal(denied.status, 401)

  const allowed = makeRoutes(makeDeps({ connection: { requestRejection: () => undefined } }))
  const ok = await hit(allowed, `${BASE_PATH}/debug`)
  assert.equal(ok.status, 200)
  assert.equal(ok.json.ok, true)

  assert.equal(rejectionFor({ requestRejection: () => 403 }, {}), 403)
  assert.equal(rejectionFor({ requestRejection: () => undefined }, {}), undefined)
})

test('0.3.0: a route without requestRejection works when the web server passes a live peer', async () => {
  // 0.3.0-rc.2 no longer has connection.requestRejection at all.
  const routes = makeRoutes(makeDeps({ connection: {} }))
  const debug = await hit(routes, `${BASE_PATH}/debug`, {}, LIVE_PEER)
  assert.equal(debug.status, 200)
  assert.equal(debug.json.ok, true, 'the handler must not throw on the removed method')

  const state = await hit(routes, `${BASE_PATH}/state`, { url: `${BASE_PATH}/state?session=s1` }, LIVE_PEER)
  assert.equal(state.status, 200)
  assert.equal(state.json.running, true, '/state answers the panel so open is no longer undefined')
})

test('0.3.0: no peer or an aborted peer is refused with 403', async () => {
  const routes = makeRoutes(makeDeps({ connection: {} }))
  const noPeer = await hit(routes, `${BASE_PATH}/debug`)
  assert.equal(noPeer.status, 403)
  const aborted = await hit(routes, `${BASE_PATH}/debug`, {}, { signal: { aborted: true } })
  assert.equal(aborted.status, 403)
  assert.equal(rejectionFor(undefined, {}, undefined), 403)
  assert.equal(rejectionFor(undefined, {}, LIVE_PEER), undefined)
})

test('a legacy connection still wins over the peer argument (0.2.x shape)', () => {
  // If both exist, old host semantics are preserved: requestRejection decides.
  assert.equal(rejectionFor({ requestRejection: () => 401 }, {}, LIVE_PEER), 401)
})

function fakeSocket() {
  return {
    writes: [],
    destroyed: false,
    write(chunk) {
      this.writes.push(String(chunk))
    },
    destroy() {
      this.destroyed = true
    },
  }
}

test('0.3.0 upgrade: handler accepts (req, socket, head, peer) and passes auth with a live peer', () => {
  const upgrade = makeUpgradeRoute(makeDeps({ connection: {} }))
  assert.equal(upgrade.handler.length, 4, 'the upgrade handler declares head and peer')
  const socket = fakeSocket()
  // No ?session= → the auth gate was passed and the input check answered 400.
  upgrade.handler(makeReq({ url: `${BASE_PATH}/stream` }), socket, Buffer.alloc(0), LIVE_PEER)
  assert.equal(socket.writes.length, 1)
  assert.match(socket.writes[0], /^HTTP\/1\.1 400 Bad Request/)
  assert.equal(socket.destroyed, true)
})

test('0.3.0 upgrade: no peer or an aborted peer is refused with 403', () => {
  const upgrade = makeUpgradeRoute(makeDeps({ connection: {} }))
  const socket = fakeSocket()
  upgrade.handler(makeReq({ url: `${BASE_PATH}/stream` }), socket, Buffer.alloc(0), undefined)
  assert.match(socket.writes[0], /^HTTP\/1\.1 403 Forbidden/)
  assert.equal(socket.destroyed, true)

  const aborted = fakeSocket()
  upgrade.handler(makeReq({ url: `${BASE_PATH}/stream` }), aborted, Buffer.alloc(0), { signal: { aborted: true } })
  assert.match(aborted.writes[0], /^HTTP\/1\.1 403 Forbidden/)
})

test('0.2.x upgrade: the legacy connection check still rejects with its own status', () => {
  const upgrade = makeUpgradeRoute(makeDeps({ connection: { requestRejection: () => 401 } }))
  const socket = fakeSocket()
  upgrade.handler(makeReq({ url: `${BASE_PATH}/stream` }), socket, undefined, undefined)
  assert.match(socket.writes[0], /^HTTP\/1\.1 401 Unauthorized/)
  assert.equal(socket.destroyed, true)

  const allowed = makeUpgradeRoute(makeDeps({ connection: { requestRejection: () => undefined } }))
  const socket2 = fakeSocket()
  allowed.handler(makeReq({ url: `${BASE_PATH}/stream` }), socket2, undefined, undefined)
  assert.match(socket2.writes[0], /^HTTP\/1\.1 400 Bad Request/, 'allowed past auth, stopped at the missing session')
})

test('the host plugin waits for webServer only and resolves connection per request', () => {
  assert.ok(indexSource.includes("ctx.inject(['webServer'], (webCtx) => {"))
  assert.equal(indexSource.includes("ctx.inject(['webServer', 'connection']"), false, 'must not depend on the removed connection service')
  assert.ok(indexSource.includes("const getConnection = () => {"))
  assert.ok(indexSource.includes("webCtx.get?.('connection') ?? ctx.get?.('connection')"))
  assert.ok(indexSource.includes('makeRoutes({\n      getConnection,'))
  assert.ok(indexSource.includes('makeUpgradeRoute({ getConnection, hub })'))
})
