/**
 * HTTP and WebSocket routes the DSH Web UI talks to.
 *
 * Everything mounts on the DSH host webserver's own origin, and every route runs
 * the same guard the Web UI itself uses (`connection.requestRejection`): the
 * browser panel is exactly as reachable — and exactly as protected — as the GUI
 * it lives in. No extra port, no separate token, no tunnel.
 *
 * Every route carries a **session id**: the HTTP layer cannot infer which
 * conversation a request belongs to, so the panel sends its own. `GET /state`,
 * `GET /sessions` and the `/stream` upgrade take it as a query parameter; the
 * small POST endpoints accept it in the body.
 *
 * @module dsh-embedded-browser/routes
 */

import { createLogWriter, logFile } from './diagnostics.js'
import { systemOpen } from './external.js'
import { normalizeBlockedDomains, normalizeDomain } from './site-policy.js'

/** Base path of every route this plugin owns. */
export const BASE_PATH = '/api/dsh-embedded-browser'

/** Maximum accepted JSON body for the small control endpoints. */
const MAX_BODY_BYTES = 64 * 1024

/** Write a JSON response. */
export function writeJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

/**
 * Read a small JSON request body.
 *
 * A body that is too large or not JSON is the **caller's** mistake, so it carries
 * its own status and must not surface as a 500: a 500 means the host broke, gets
 * logged as a fault, and hides the real reason from the panel.
 */
async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      const error = new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`)
      error.status = 413
      throw error
    }
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    const error = new Error('request body is not valid JSON')
    error.status = 400
    throw error
  }
}

/** Answer a failed handler with the status the error asked for (500 by default). */
function writeError(res, error) {
  writeJson(res, error?.status ?? 500, { error: error?.message ?? String(error) })
}

/** Read one query parameter from a route path. */
function queryParam(req, name) {
  const raw = req.url ?? ''
  const index = raw.indexOf('?')
  if (index < 0) return undefined
  const params = new URLSearchParams(raw.slice(index + 1))
  const value = params.get(name)
  return value === null || value === '' ? undefined : value
}

/**
 * Reject an unauthenticated request with the same codes the GUI uses.
 *
 * The `connection` service object is passed in rather than read from `ctx`:
 * Cordis forbids reaching a service through the context proxy unless the plugin
 * declared it in `inject`, and this plugin keeps web services optional.
 */
/**
 * [diagnostics] Append one line to the panel trace file.
 *
 * The panel speaks to this host on the GUI's own origin, so its failures are
 * invisible from outside: a rejected upgrade and a client that never dialled look
 * identical (no panel attached). This records what actually arrived so it can be
 * read from the filesystem. `DSH_BROWSER_TRACE` relocates the file; `off` disables.
 */
const TRACE_FILE = logFile('panel-trace.log', 'DSH_BROWSER_TRACE')
const TRACE_MAX_BYTES = 512 * 1024
// Requests arrive in bursts (state poll + stream upgrade + a handful of closes).
// The old synchronous stat + append per line ran on the request path itself; the
// buffered writer moves both off it and keeps the same single-file contract.
const traceWriter = createLogWriter(TRACE_FILE, { rotateBytes: TRACE_MAX_BYTES })
function trace(line) {
  if (TRACE_FILE === '') return
  // Kept enabled on purpose so a future failure can be diagnosed without a
  // rebuild; the writer swallows every failure, so a diagnostic can never affect
  // a request.
  traceWriter.write(`${new Date().toISOString()} ${line}\n`)
}

/**
 * [dsh-rc5 fix] The Host's own HTTP origin, proved by the request that just arrived.
 *
 * The panel cannot trust `location` for this: the desktop shell serves the page from
 * `dsh-app://app/`, so `location.host` is the literal string `app`, and a `ws://app/...`
 * dial closes with code 1006 and never appears in any host log. Hard-coding a single
 * source is what made this flip with every shell change, so every state response now
 * advertises the origin the caller already reached, and the client dials there.
 */
function originOf(req) {
  const host = req.headers?.host
  if (typeof host !== 'string' || host === '') return undefined
  const forwarded = req.headers?.['x-forwarded-proto']
  const secure = typeof forwarded === 'string' && forwarded.split(',')[0].trim() === 'https'
  return `${secure ? 'https' : 'http'}://${host}`
}

/**
 * Why a request is refused, or `undefined` when it may proceed.
 *
 * Two host contracts are supported:
 *  - DSH <= 0.2.x: the injected `connection` service owns the check through
 *    `connection.requestRejection(req)`.
 *  - DSH >= 0.3.0: the web server authorizes the route before calling the handler
 *    (the route declares `auth: 'required'`) and passes the admitted Peer as the
 *    trailing argument; `connection.requestRejection` no longer exists. A live,
 *    non-aborted Peer means the request is authenticated.
 */
export function rejectionFor(connection, req, peer) {
  if (typeof connection?.requestRejection === 'function') return connection.requestRejection(req)
  return peer !== undefined && peer !== null && peer.signal?.aborted !== true ? undefined : 403
}

function rejected(connection, req, res, peer) {
  const rejection = rejectionFor(connection, req, peer)
  if (rejection === undefined) return false
  trace(
    `REJECT ${rejection} ${req.method ?? 'GET'} ${req.url ?? ''} host=${req.headers?.host ?? '-'} ` +
      `origin=${req.headers?.origin ?? '-'} cookie=${req.headers?.cookie ? 'yes' : 'no'}`,
  )
  res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8' })
  res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
  return true
}

/**
 * Build the plugin's plain HTTP routes.
 *
 * @param deps - context, browser manager, human broker, screencast hub.
 * @returns webserver route objects (registered by the caller inside an effect).
 */
export function makeRoutes({ connection, getConnection, manager, human, hub, version, applySettings, restorePanel, openWindow, openExternal = systemOpen, getBlockedDomains = () => [] }) {
  // The legacy connection service exists in DSH <= 0.2.x; from 0.3.0 the web server
  // admits every route itself. Resolve it per request so the 0.2 path keeps working
  // without making the 0.3 path depend on a service that may be gone.
  const resolveLegacy = () => (typeof getConnection === 'function' ? getConnection() : connection)
  const policyDomains = () => normalizeBlockedDomains(typeof getBlockedDomains === 'function' ? getBlockedDomains() : [])
  /** Browser-level state, plus one session's own page when a session is given. */
  const stateFor = async (sessionId) => {
    const status = await manager.status(sessionId)
    const stream = sessionId === undefined
      ? undefined
      : hub.watched === sessionId ? 'screencast' : hub.pollers.has(sessionId) ? 'poll' : 'idle'
    return {
      ...status,
      version,
      sessionId: sessionId ?? null,
      stream: stream ?? null,
      human: human.snapshot(sessionId) ?? null,
      panels: sessionId === undefined ? hub.connections.size : hub.connectionsFor(sessionId).length,
      framesDropped: hub.framesDropped,
    }
  }

  return [
    {
      kind: 'exact',
      auth: 'required',
      path: `${BASE_PATH}/debug`,
      handler: (req, res, peer) => {
        if (rejected(resolveLegacy(), req, res, peer)) return
        trace(`CLIENT ${req.url ?? ''}`)
        writeJson(res, 200, { ok: true })
      },
    },
    {
      kind: 'exact',
      auth: 'required',
      path: `${BASE_PATH}/state`,
      handler: async (req, res, peer) => {
        if (rejected(resolveLegacy(), req, res, peer)) return
        if ((req.method ?? 'GET') !== 'GET') return writeJson(res, 405, { error: 'method not allowed' })
        try {
          writeJson(res, 200, { ...(await stateFor(queryParam(req, 'session'))), streamBaseUrl: originOf(req) })
        } catch (error) {
          writeError(res, error)
        }
      },
    },
    {
      kind: 'exact',
      auth: 'required',
      path: `${BASE_PATH}/mjpeg`,
      handler: async (req, res, peer) => {
        if (rejected(resolveLegacy(), req, res, peer)) return
        if ((req.method ?? 'GET') !== 'GET') return writeJson(res, 405, { error: 'method not allowed' })
        const sessionId = queryParam(req, 'session')
        if (sessionId === undefined) return writeJson(res, 400, { error: 'session is required' })
        // This response stays open for the life of the panel, so nothing here may
        // write a JSON body or wait for it: a replacement stream owns the socket
        // until the viewer goes away.
        trace(`MJPEG open sid=${sessionId} sid4=${sessionId.slice(-4)} ua=${(req.headers?.['user-agent'] ?? '-').slice(0, 40)}`)
        try {
          await hub.attachMjpeg(sessionId, res)
        } catch (error) {
          trace(`MJPEG attach failed: ${error.message}`)
          try {
            res.destroy()
          } catch {
            /* already gone */
          }
        }
      },
    },
    {
      kind: 'exact',
      auth: 'required',
      path: `${BASE_PATH}/sessions`,
      handler: async (req, res, peer) => {
        if (rejected(resolveLegacy(), req, res, peer)) return
        if ((req.method ?? 'GET') !== 'GET') return writeJson(res, 405, { error: 'method not allowed' })
        try {
          const browser = await manager.status()
          writeJson(res, 200, {
            version,
            running: browser.running,
            mode: browser.mode,
            streamBaseUrl: originOf(req),
            sessions: manager.listSessions(),
            pending: human.snapshotAll(),
            watched: hub.watched ?? null,
          })
        } catch (error) {
          writeError(res, error)
        }
      },
    },
    {
      kind: 'exact',
      auth: 'required',
      path: `${BASE_PATH}/open`,
      handler: async (req, res, peer) => {
        if (rejected(resolveLegacy(), req, res, peer)) return
        if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
        try {
          const body = await readJson(req)
          const sessionId = body.sessionId ?? queryParam(req, 'session')
          if (typeof sessionId !== 'string' || sessionId === '') return writeJson(res, 400, { error: 'sessionId is required' })
          await manager.ensureSession(sessionId, { label: body.label })
          await hub.pushState({ force: true })
          writeJson(res, 200, await stateFor(sessionId))
        } catch (error) {
          writeError(res, error)
        }
      },
    },
    {
      kind: 'exact',
      auth: 'required',
      path: `${BASE_PATH}/close`,
      handler: async (req, res, peer) => {
        if (rejected(resolveLegacy(), req, res, peer)) return
        if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
        try {
          const body = await readJson(req)
          const sessionId = body.sessionId ?? queryParam(req, 'session')
          if (typeof sessionId !== 'string' || sessionId === '') return writeJson(res, 400, { error: 'sessionId is required' })
          human.cancel(sessionId, 'session closed from the panel')
          const closed = await manager.closeSession(sessionId, { reason: 'closed from the panel' })
          await hub.sync()
          await hub.pushState({ force: true })
          writeJson(res, 200, { ok: closed, sessionId })
        } catch (error) {
          writeError(res, error)
        }
      },
    },
    {
      kind: 'exact',
      auth: 'required',
      path: `${BASE_PATH}/human-done`,
      handler: async (req, res, peer) => {
        if (rejected(resolveLegacy(), req, res, peer)) return
        if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
        try {
          const body = await readJson(req)
          const settled = human.done(body.id, body.text !== undefined ? { reply: String(body.text) } : {})
          await hub.pushState({ force: true })
          writeJson(res, settled ? 200 : 409, { ok: settled })
        } catch (error) {
          writeJson(res, 400, { error: error.message })
        }
      },
    },
    {
      kind: 'exact',
      auth: 'required',
      path: `${BASE_PATH}/settings`,
      handler: async (req, res, peer) => {
        if (rejected(resolveLegacy(), req, res, peer)) return
        const method = req.method ?? 'GET'
        try {
          if (method === 'GET') {
            // One description, built by the same function that applies changes:
            // an empty patch reads the settings in force without writing anything.
            writeJson(res, 200, typeof applySettings === 'function' ? applySettings({}) : hub.residency.describe())
            return
          }
          if (method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
          const body = await readJson(req)
          // Validate here rather than trusting the panel: a mode this build does
          // not know would otherwise be persisted and silently ignored forever.
          const patch = {}
          if (body.mode !== undefined) {
            if (!['always', 'on-demand', 'off'].includes(body.mode)) return writeJson(res, 400, { error: 'unknown mode' })
            patch.realBrowser = body.mode
          }
          if (body.idleMinutes !== undefined) {
            const minutes = Number(body.idleMinutes)
            if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1440) return writeJson(res, 400, { error: 'idleMinutes out of range' })
            patch.reclaimIdleMinutes = minutes
          }
          if (body.maxLive !== undefined) {
            const max = Number(body.maxLive)
            if (!Number.isFinite(max) || max < 0 || max > 64) return writeJson(res, 400, { error: 'maxLive out of range' })
            patch.maxLiveBrowsers = max
          }
          if (body.idleShutdownMinutes !== undefined) {
            const minutes = Number(body.idleShutdownMinutes)
            if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1440) {
              return writeJson(res, 400, { error: 'idleShutdownMinutes out of range' })
            }
            patch.idleShutdownMinutes = minutes
          }
          if (body.aiPresent !== undefined) {
            if (body.aiPresent !== 'allow' && body.aiPresent !== 'off') {
              return writeJson(res, 400, { error: 'aiPresent must be allow or off' })
            }
            patch.aiPresent = body.aiPresent
          }
          if (body.aiPresentFloat !== undefined) {
            if (typeof body.aiPresentFloat !== 'boolean') return writeJson(res, 400, { error: 'aiPresentFloat must be a boolean' })
            patch.aiPresentFloat = body.aiPresentFloat
          }
          if (body.aiPresentWindow !== undefined) {
            if (typeof body.aiPresentWindow !== 'boolean') return writeJson(res, 400, { error: 'aiPresentWindow must be a boolean' })
            patch.aiPresentWindow = body.aiPresentWindow
          }
          if (body.askHumanSound !== undefined) {
            if (typeof body.askHumanSound !== 'boolean') return writeJson(res, 400, { error: 'askHumanSound must be a boolean' })
            patch.askHumanSound = body.askHumanSound
          }
          if (body.compactTools !== undefined) {
            if (typeof body.compactTools !== 'boolean') return writeJson(res, 400, { error: 'compactTools must be a boolean' })
            patch.compactTools = body.compactTools
          }
          const applied = typeof applySettings === 'function' ? applySettings(patch) : hub.residency.describe()
          await hub.pushState({ force: true })
          writeJson(res, 200, applied)
        } catch (error) {
          writeError(res, error)
        }
      },
    },
    {
      kind: 'exact',
      auth: 'required',
      path: `${BASE_PATH}/reclaim-now`,
      handler: async (req, res, peer) => {
        if (rejected(resolveLegacy(), req, res, peer)) return
        if ((req.method ?? 'GET') !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
        try {
          // The host owns the policy: the panel only asks, and gets back how
          // many idle native panels were asked to let go.
          const reclaimed = typeof hub?.reclaimNow === 'function' ? await hub.reclaimNow() : []
          writeJson(res, 200, {
            ok: true,
            reclaimed: Array.isArray(reclaimed) ? reclaimed.length : 0,
            sessions: Array.isArray(reclaimed) ? reclaimed.map((sessionId) => String(sessionId).slice(-6)) : [],
          })
        } catch (error) {
          writeError(res, error)
        }
      },
    },
    {
      kind: 'exact',
      auth: 'required',
      path: `${BASE_PATH}/sites`,
      handler: async (req, res, peer) => {
        if (rejected(resolveLegacy(), req, res, peer)) return
        if ((req.method ?? 'GET') !== 'GET') return writeJson(res, 405, { error: 'method not allowed' })
        try {
          const blockedDomains = policyDomains()
          if (typeof manager.listSites === 'function') {
            writeJson(res, 200, await manager.listSites(blockedDomains))
          } else {
            writeJson(res, 200, { running: false, blockedDomains, sites: [] })
          }
        } catch (error) {
          writeError(res, error)
        }
      },
    },
    {
      kind: 'exact',
      auth: 'required',
      path: `${BASE_PATH}/sites/policy`,
      handler: async (req, res, peer) => {
        if (rejected(resolveLegacy(), req, res, peer)) return
        if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
        try {
          const body = await readJson(req)
          const before = policyDomains()
          let next
          if (body.blockedDomains !== undefined) {
            if (!Array.isArray(body.blockedDomains)) return writeJson(res, 400, { error: 'blockedDomains must be an array' })
            next = normalizeBlockedDomains(body.blockedDomains)
          } else if (typeof body.domain === 'string' && typeof body.allowed === 'boolean') {
            const domain = normalizeDomain(body.domain)
            if (domain === '') return writeJson(res, 400, { error: 'domain is required' })
            const set = new Set(before)
            if (body.allowed === true) set.delete(domain)
            else set.add(domain)
            next = normalizeBlockedDomains([...set])
          } else {
            return writeJson(res, 400, { error: 'body must be { domain, allowed } or { blockedDomains }' })
          }
          const applied = typeof applySettings === 'function' ? applySettings({ blockedDomains: next }) : undefined
          await hub?.pushState?.({ force: true })
          writeJson(res, 200, {
            ok: true,
            ...(applied !== null && typeof applied === 'object' ? applied : {}),
            blockedDomains: next,
          })
        } catch (error) {
          writeError(res, error)
        }
      },
    },
    {
      kind: 'exact',
      auth: 'required',
      path: `${BASE_PATH}/sites/clear`,
      handler: async (req, res, peer) => {
        if (rejected(resolveLegacy(), req, res, peer)) return
        if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
        try {
          const body = await readJson(req)
          if (body.scope !== 'all' && body.scope !== 'domain') {
            return writeJson(res, 400, { error: 'scope must be "all" or "domain"' })
          }
          if (body.scope === 'domain' && normalizeDomain(body.domain) === '') {
            return writeJson(res, 400, { error: 'domain is required for scope "domain"' })
          }
          const cleared = typeof manager.clearSiteData === 'function'
            ? await manager.clearSiteData({ scope: body.scope, domain: body.domain })
            : {
                ok: true,
                scope: body.scope,
                running: false,
                clearedCookies: 0,
                clearedDomains: [],
                clearedOrigins: [],
                message: '后台浏览器未启动，没有需要清理的缓存或登录态。',
              }
          writeJson(res, 200, cleared)
        } catch (error) {
          writeError(res, error)
        }
      },
    },
    {
      kind: 'exact',
      auth: 'required',
      path: `${BASE_PATH}/open-external`,
      handler: async (req, res, peer) => {
        if (rejected(resolveLegacy(), req, res, peer)) return
        if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
        try {
          const body = await readJson(req)
          const opened = await openExternal(body.url ?? queryParam(req, 'url'))
          writeJson(res, 200, { ok: true, url: String(opened) })
        } catch (error) {
          writeError(res, error)
        }
      },
    },
    {
      kind: 'exact',
      auth: 'required',
      path: `${BASE_PATH}/open-window`,
      handler: async (req, res, peer) => {
        if (rejected(resolveLegacy(), req, res, peer)) return
        if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
        try {
          const body = await readJson(req)
          const sessionId = String(body.sessionId ?? queryParam(req, 'sessionId') ?? '')
          if (sessionId === '') throw new Error('open-window needs a sessionId')
          // The router — not the bare manager — owns the window: it marks the
          // session windowed, pushes that state to the panel *before* anything
          // waits on the guest, and asks the panel to let go of its copy. Calling
          // `manager.openWindow` straight from here was how the panel's own
          // 「独立窗口」 button ended up with a real window it did not know about:
          // `windowed` stayed empty, the panel kept its guest and kept winning
          // routing, and 「浮窗」 then floated the panel copy while the window
          // stayed on screen (measured 2026-11-29).
          if (typeof openWindow !== 'function') throw new Error('open-window is not wired in this deployment')
          writeJson(res, 200, await openWindow(sessionId, { url: body.url }))
        } catch (error) {
          writeError(res, error)
        }
      },
    },
    {
      kind: 'exact',
      auth: 'required',
      path: `${BASE_PATH}/restore-panel`,
      handler: async (req, res, peer) => {
        if (rejected(resolveLegacy(), req, res, peer)) return
        if (req.method !== 'POST') return writeJson(res, 405, { error: 'method not allowed' })
        try {
          const body = await readJson(req)
          const sessionId = String(body.sessionId ?? queryParam(req, 'sessionId') ?? '')
          if (sessionId === '') throw new Error('restore-panel needs a sessionId')
          if (typeof restorePanel !== 'function') throw new Error('restore-panel is not wired in this deployment')
          writeJson(res, 200, await restorePanel(sessionId))
        } catch (error) {
          writeError(res, error)
        }
      },
    },
    {
      kind: 'exact',
      auth: 'required',
      path: `${BASE_PATH}/health`,
      handler: async (req, res, peer) => {
        if (rejected(resolveLegacy(), req, res, peer)) return
        const status = await manager.status()
        writeJson(res, 200, {
          ok: true,
          version,
          executable: manager.executable,
          mode: manager.mode,
          running: status.running,
          sessions: status.sessions,
          profileDir: manager.profileDir(),
        })
      },
    },
  ]
}

/**
 * Build the screencast/input upgrade route.
 *
 * @param deps - context and screencast hub.
 * @returns an upgrade route object, or undefined when the optional `ws` acceptance fails.
 */
export function makeUpgradeRoute({ connection, getConnection, hub }) {
  const resolveLegacy = () => (typeof getConnection === 'function' ? getConnection() : connection)
  return {
    path: `${BASE_PATH}/stream`,
    auth: 'required',
    handler: (req, socket, head, peer) => {
      // 0.3.0+: already authorized by the web server; the peer is the trailing arg.
      // 0.2.x: the legacy connection check still runs.
      const rejection = rejectionFor(resolveLegacy(), req, peer)
      trace(
        `UPGRADE ${rejection === undefined ? 'allow' : `deny-${rejection}`} ${req.url ?? ''} ` +
          `origin=${req.headers?.origin ?? '-'} cookie=${req.headers?.cookie ? 'yes' : 'no'}`,
      )
      if (rejection !== undefined) {
        socket.write(
          `HTTP/1.1 ${rejection} ${rejection === 401 ? 'Unauthorized' : 'Forbidden'}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`,
        )
        socket.destroy()
        return
      }
      const sessionId = queryParam(req, 'session')
      if (sessionId === undefined) {
        socket.write('HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n')
        socket.destroy()
        return
      }
      // Imported lazily so a broken upgrade never affects plugin load.
      // A native panel declares itself in the URL so `welcome()` skips the useless
      // headless screenshot before the `native` message even arrives.
      const native = queryParam(req, 'native') === '1'
      import('./ws.js')
        .then(({ acceptUpgrade }) => {
          acceptUpgrade(req, socket, head, (clientConnection) => {
            if (native) clientConnection.native = true
            void hub.attach(clientConnection, sessionId)
          })
        })
        .catch(() => socket.destroy())
    },
  }
}
