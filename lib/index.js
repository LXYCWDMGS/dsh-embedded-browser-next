/**
 * dsh-embedded-browser — host half.
 *
 * Owns one Chrome instance for the whole DSH host and gives **every session its
 * own tab** in it. The AI drives its own tab through `browser_embedded_*` tools,
 * the human watches and takes over that same tab from the DSH Web UI, and the
 * whole host shares one persistent profile — so a login performed once works
 * for every session. Because the browser lives in the host, it works on a
 * machine with no display at all.
 *
 * @module dsh-embedded-browser
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createLogWriter, logFile } from './diagnostics.js'
import z from '@deepseek-ai/schemastery'
import { BrowserManager } from './browser.js'
import { HumanBroker } from './human.js'
import { WindowOverlay } from './window-overlay.js'
import { humanSoundMode, playHostSound } from './sound.js'
import { normalizeBlockedDomains } from './site-policy.js'
import { ScreencastHub } from './screencast.js'
import { BASE_PATH, makeRoutes, makeUpgradeRoute } from './routes.js'
import { defineTools } from './tools.js'
import { createBrowserRouter } from './router.js'
import { Residency } from './residency.js'
import { SKILL_NAME, armLazyTools } from './lazy.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'embedded-browser'

/** Hard dependency: the tool registry. Web services are resolved optionally. */
export const inject = ['tools']

/** Version reported by the panel header and the health route. */
export const VERSION = '1.2.1'

/** Map the quality preset onto a JPEG quality number. */
function resolveQuality(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.min(100, Math.max(10, Math.round(value)))
  if (value === 'smooth') return 70
  if (value === 'sharp') return 95
  return 85
}

/** Clamp the render multiplier into the range the viewport code supports. */
function resolveRenderScale(value) {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? Math.min(2, Math.max(1, numeric)) : 1.5
}

/** Plugin configuration, overridable per row in `cordis.patch.yml`. */
export const Config = z.object({
  /** Explicit Chrome/Chromium path; empty means auto-detect. */
  browserPath: z.string().default(''),
  /** Persistent Chrome profile directory; empty means `$DSH_HOME/embedded-browser/profile`. */
  profileDir: z.string().default(''),
  /** auto = headed on a private Xvfb when available, otherwise headless. */
  mode: z.union([z.const('auto'), z.const('headed'), z.const('headless')]).default('auto'),
  /** Virtual display geometry for the private Xvfb (WxHxD). */
  screen: z.string().default('1440x900x24'),
  /** Chrome window size, used in headed mode. */
  windowSize: z.string().default('1440x900'),
  /** Emulated page viewport, also the panel canvas coordinate space. */
  viewport: z.string().default('1440x900'),
  /** Preferred X display number for the private Xvfb. */
  xvfbDisplay: z.string().default(':99'),
  /** Fixed DevTools port; 0 picks a free one. */
  port: z.number().default(0),
  /** First URL of a session's fresh tab. */
  startUrl: z.string().default('about:blank'),
  /** Extra Chrome command-line switches. */
  extraArgs: z.array(z.string()).default([]),
  /** Characters of page text returned by browser_embedded_snapshot. */
  snapshotMaxChars: z.number().default(4000),
  /**
   * Explicit count of interactive elements per snapshot; `0` means "decide".
   *
   * `0` is the normal case: the snapshot sizes itself from the page (80 minimum,
   * 240 maximum, character budget) and says how to page on. Set a positive number
   * only when a caller needs predictable counts. (A separate "unset" value is not
   * possible here — this schema's `.number()` has no `.optional()`.)
   */
  maxElements: z.number().default(0),
  /** JPEG quality preset for the panel picture. */
  screencastQuality: z
    .union([z.const('smooth'), z.const('balanced'), z.const('sharp')])
    .default('balanced'),
  /** Frame ceiling width; 0 lets the panel's own size decide. */
  screencastMaxWidth: z.number().default(0),
  /**
   * Trade sharpness for hand-following while the picture is moving.
   *
   * Moving and reading want opposite things: while a page scrolls, what matters is
   * that the next frame arrives and decodes *now*, and at 60 fps nobody can read
   * the detail that costs the bytes. Once the hand stops, sharpness wins again.
   * `false` pins every frame to `screencastQuality` and the full ceiling, which is
   * the pre-0.6 behaviour.
   */
  adaptiveStream: z.boolean().default(true),
  /** Edge multiplier of the fast profile, relative to the sharp ceiling. */
  streamFastScale: z.number().default(0.55),
  /** JPEG quality of the fast profile. */
  streamFastQuality: z.number().default(50),
  /**
   * Raster multiplier for the panel picture: the page is rendered at
   * `viewport × renderScale` so text stays sharp on a high-DPI panel. The model's
   * screenshots are unaffected — the clip scale divides it back out.
   */
  renderScale: z.union([z.const(1), z.const(1.5), z.const(2)]).default(1.5),
  /**
   * Shape the page's viewport to the panel's aspect ratio. `false` is the escape
   * hatch for a site whose `100vh` layout looks wrong when the page is made
   * taller.
   */
  fitPanelAspect: z.boolean().default(true),
  /**
   * Ceiling for the height `fitPanelAspect` will shape the page to.
   *
   * Not cosmetic: a tall panel asks for a tall viewport, and a feed that loads
   * more on scroll then concludes one screen is enough — document height ends up
   * equal to the viewport, `maxScroll` is 0, the wheel does nothing and the next
   * batch never loads. Measured on Bilibili at 1726 px. 1000 keeps the panel
   * filled without ever telling a page it has a wall-sized screen; raise it only
   * for a site you have checked still scrolls.
   */
  maxViewportHeight: z.number().default(1000),
  /**
   * How the panel receives the picture: `mjpeg` streams into an `<img>` so the
   * browser's own image pipeline composites it and no JavaScript touches a pixel,
   * while `ws` keeps the original canvas path as a one-flag rollback.
   */
  streamTransport: z.union([z.const('mjpeg'), z.const('ws')]).default('mjpeg'),
  /**
   * Poll interval for panels that cannot own the foreground screencast, in
   * milliseconds. Chrome streams only the active tab, so every other session is
   * served by polled screenshots.
   */
  pollFrameMs: z.number().default(140),
  /** Default budget of browser_embedded_ask_human, in seconds. */
  askHumanTimeoutSeconds: z.number().default(600),
  /**
   * Play a short sound when an ask_human request needs a person. The host uses
   * the OS notification sound on Windows/macOS; remote Web UI panels synthesise
   * the cue with Web Audio instead. Purely an attention cue — muting it never
   * changes the hand-over itself.
   */
  askHumanSound: z.boolean().default(true),
  /**
   * Stop the browser (and every session tab) after this many idle minutes; 0
   * keeps it running. Reaping is not destructive: each session's tab is reopened
   * at its last URL on the next call, and the profile keeps every login.
   */
  idleShutdownMinutes: z.number().default(10),
  /** Start the browser together with the host, without waiting for a first call. */
  autoStart: z.boolean().default(false),
  /**
   * Publish the `browser_embedded_*` tools only after the `browser-use`
   * skill has been invoked, instead of registering them at load. The schemas are
   * billed on every request, so `true` trades one extra skill read for a much
   * smaller tool list on requests that never touch a browser.
   *
   * Default is `false` since 0.3.4: the gate can only ever open from a
   * `browser-use` skill that a deployment may not have installed, and a gate
   * that can never open is indistinguishable from a removed plugin — the tools
   * silently vanish from the registry (dsh-ops reports them as gone) and the
   * model only ever learns "those tools do not exist". A deployment without the
   * skill layer, or one that wants the tools visible no matter what, sets this
   * to `false`; that is what this package now defaults to.
   */
  lazyTools: z.boolean().default(false),
  /**
   * Publish only the high-frequency core tools.
   *
   * The full surface exists because every capability is worth having, but the tool
   * schemas are billed on every request and a routine browse uses a dozen of them.
   * `true` keeps the long tail defined but unregistered, so it can never drift out
   * of sync with the tools that are published. Default `false`: nothing disappears
   * unless a deployment asks for it.
   */
  compactTools: z.boolean().default(false),
  /** How long to wait for the DevTools endpoint after launching Chrome. */
  startTimeoutMs: z.number().default(20_000),
  /**
   * How much real browser this deployment hands out.
   *
   * The panel's native guest is the only browser a site treats as a person: the
   * headless tab has an empty login store and gets stopped by bot checks. Keeping
   * one alive per conversation is what makes logins, QR codes and CAPTCHAs
   * survivable — and it is also a Chromium renderer each, so how much of it a host
   * wants to pay for is a genuine choice, not a constant.
   *
   * - `on-demand` — a real browser appears when a conversation uses one and is
   *   closed again once it has been idle for {@link reclaimIdleMinutes}.
   * - `always` — every conversation that touches the browser keeps its own.
   * - `off` — never; the invisible headless tab answers everything (unattended
   *   batch work where no page is ever looked at).
   *
   * Login durability differs per surface, and the settings copy has to say so:
   * the headless tab's profile is a real directory on disk, so its logins survive
   * a restart; the panel's guest lives in a DSH-issued **process-lifetime**
   * partition (`dsh-sidebar-browser-<uuid>`, no `persist:` prefix), so its
   * cookies and web storage are gone when the desktop app quits. Sites someone
   * needs to stay logged in to belong in the system browser (the panel's
   * “open in browser” button), not in the panel.
   */
  realBrowser: z
    .union([z.const('always'), z.const('on-demand'), z.const('off')])
    .default('on-demand'),
  /**
   * Whether the agent may move the human's view of the page onto another surface.
   *
   * `browser_embedded_present` rearranges someone else's screen, so the switch
   * belongs to the human: `off` refuses every layer, and the two per-layer flags
   * let a deployment allow the small move (a floating panel) while forbidding the
   * big one (a separate window), or the other way round.
   */
  aiPresent: z.union([z.const('allow'), z.const('off')]).default('allow'),
  /** Let the agent pop the page out into a floating panel. */
  aiPresentFloat: z.boolean().default(true),
  /** Let the agent move the page into the headed browser's window. */
  aiPresentWindow: z.boolean().default(true),
  /**
   * Minutes an **unpinned** real browser may sit idle before it is closed.
   *
   * Closing is not a downgrade: the page is gone, but the workspace's storage
   * survives, so reopening restores every login and only the page reloads. A
   * browser that is pinned from the panel, mid-call, waiting on a person, or on
   * screen is never reclaimed by the clock.
   */
  reclaimIdleMinutes: z.number().default(15),
  /**
   * Ceiling on concurrently kept real browsers; 0 means no ceiling.
   *
   * Each one is a renderer process of roughly 150–300 MB. The ceiling is what keeps
   * a host with a dozen conversations from turning `always` into an out-of-memory
   * button; the least recently used browser goes first.
   */
  maxLiveBrowsers: z.number().default(3),
})

/** Parse `1440x900` into a viewport pair. */
function parseViewport(value) {
  const match = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(String(value ?? '').trim())
  if (match === null) return { width: 1440, height: 900 }
  return { width: Number(match[1]), height: Number(match[2]) }
}

/**
 * Mount the host half: browser lifecycle, panel routes, tools, prompt hint.
 *
 * @param ctx - host context carrying webserver, connection and tool services.
 * @param config - validated plugin configuration.
 */
/** 启动日志落盘位置：宿主日志面板看不到插件内部的分支与异常，出问题只能靠文件。 */
const TRACE_FILE = logFile('browser-boot.log', 'DSH_BROWSER_BOOT_LOG')
const IMPORT_FILE = logFile('browser-import.log', 'DSH_BROWSER_IMPORT_LOG')
/** 启动日志走异步缓冲：每行一次 statSync + appendFileSync 会拖慢事件循环。 */
const bootTrace = createLogWriter(TRACE_FILE)
/** 模块被 import 的瞬间落盘一次：用来区分"宿主压根没加载"和"加载了、却在 apply 之前出错"。 */
try {
  appendFileSync(IMPORT_FILE, `${new Date().toISOString()} imported ${VERSION}\n`)
} catch {
  /* 诊断写盘失败绝不影响插件加载 */
}

/**
 * Queue one line for the on-disk boot log.
 *
 * The writer rotates the file at its ceiling and flushes on a timer; a write that
 * fails is dropped. 诊断永远不能影响插件本身。
 */
function traceLine(line) {
  bootTrace.write(line)
}

export function apply(ctx, config) {
  const settings = config ?? {}
  const log = (level, message) => {
    const line = `embedded-browser: ${message}`
    traceLine(`${new Date().toISOString()} [${level}] ${line}\n`)
    try {
      const logger = ctx.logger
      if (logger !== undefined && typeof logger[level] === 'function') {
        logger[level](line)
        return
      }
    } catch {
      /* an unavailable logger service falls through to the console */
    }
    console[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log'](line)
  }
  const logger = {
    info: (message) => log('info', message),
    warn: (message) => log('warn', message),
    error: (message) => log('error', message),
    debug: (message) => log('debug', message),
  }
  // 第一行留痕：后面任何构造步骤抛错，也能证明 apply 确实被执行过。
  logger.info(`apply() entered (inject: tools=${ctx.get('tools') !== undefined})`)


  const viewport = parseViewport(settings.viewport ?? settings.windowSize)

  /** Declared before the broker so request events can reach connected panels. */
  let hub
  /** In-page banner for ask_human requests that happen in a standalone window. */
  let overlay
  const quietOverlay = (task) => {
    if (task !== undefined && typeof task.catch === 'function') {
      void task.catch((error) => logger.debug(`window overlay: ${error?.message ?? error}`))
    }
  }
  const human = new HumanBroker({
    onEvent: (event) => {
      if (hub === undefined) return
      // Session-scoped events reach that session's panel; the overview update
      // reaches everyone, so a human in another conversation still sees a badge.
      if (event.type === 'human-request') {
        const soundMode = humanSoundMode({ enabled: settings.askHumanSound !== false, platform: process.platform })
        hub.broadcast({ type: 'human-request', sessionId: event.sessionId, request: event.request, soundMode }, event.sessionId)
        quietOverlay(overlay?.show?.(event.sessionId, event.request))
        if (soundMode === 'host') {
          void playHostSound({ logger })
            .then((played) => {
              // The OS player failed after the request was already broadcast:
              // tell the same session's panels to ring the Web Audio cue once.
              // A request that has already been answered (or superseded) must
              // not ring after the fact.
              if (played === true) return
              if (human.snapshot(event.sessionId)?.id !== event.request.id) return
              try {
                hub.broadcast(
                  { type: 'human-sound', sessionId: event.sessionId, id: event.request.id, soundMode: 'web' },
                  event.sessionId,
                )
              } catch (error) {
                logger.debug(`ask_human web sound fallback failed: ${error?.message ?? error}`)
              }
            })
            .catch((error) => logger.debug(`ask_human host sound failed: ${error?.message ?? error}`))
        }
      } else if (event.type === 'human-done') {
        hub.broadcast({ type: 'human-done', sessionId: event.sessionId, id: event.id }, event.sessionId)
        quietOverlay(overlay?.clear?.(event.sessionId, { requestId: event.id }))
      } else if (event.type === 'human-timeout') {
        hub.broadcast({ type: 'human-timeout', sessionId: event.sessionId, id: event.id }, event.sessionId)
        quietOverlay(overlay?.clear?.(event.sessionId, { requestId: event.id }))
      } else if (event.type === 'human-cancelled') {
        // Cancel has no panel click to listen to; the in-page banner would
        // otherwise stay behind as a dead button after a supersede or abort.
        quietOverlay(overlay?.clear?.(event.sessionId, { requestId: event.id }))
      }
      void hub.pushState({ force: true })
    },
  })

  const manager = new BrowserManager({
    config: settings,
    logger,
    onEvent: (event) => {
      if (hub === undefined) return
      if (event.type === 'session-closed') {
        quietOverlay(overlay?.clear?.(event.sessionId))
      }
      if (event.type === 'browser-stopped') {
        human.cancelAll('browser stopped')
        quietOverlay(overlay?.clearAll?.())
        // A real window is one process for every conversation. Once it closes,
        // `windowed` describes a window that no longer exists, and every panel for
        // those sessions would sit on an overlay waiting for it forever.
        if (event.windowClosed === true && hub.clearWindowedAll() === true) {
          hub.broadcast({ type: 'window-closed' })
        }
        hub.broadcast({ type: 'browser-stopped' })
      }
      if (event.type === 'browser-restored') {
        hub.broadcast({ type: 'browser-restored', sessions: event.sessions })
      }
      // A new session tab steals the foreground from a watching panel, and a
      // closed one may have been the stream source: let the hub re-decide.
      void hub.sync()
      void hub.pushState({ force: true })
    },
  })

  /** Who keeps a real browser, and who lets go — see `residency.js` for the rules. */
  const residencyFile = join(dirname(manager.profileDir()), 'settings.json')
  /**
   * Settings the human changed from the panel outlive a reload.
   *
   * They live beside the browser profile rather than in the plugin config on
   * purpose: `cordis.patch.yml` is the deployment's file, and a tick box in a
   * sidebar should not be rewriting it. A missing or unreadable file means
   * "nothing overridden" — the shipped config is the fallback, never an error.
   */
  const readOverrides = () => {
    try {
      const parsed = JSON.parse(readFileSync(residencyFile, 'utf8'))
      return parsed !== null && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }
  const writeOverrides = (next) => {
    try {
      mkdirSync(dirname(residencyFile), { recursive: true })
      writeFileSync(residencyFile, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
      return true
    } catch (error) {
      logger.warn(`could not save browser settings: ${error.message}`)
      return false
    }
  }
  const overrides = readOverrides()
  /**
   * Domains whose AI permission the user revoked. Persisted beside the browser
   * profile like the other panel settings and read live by the router on every
   * call; the human's own clicks are never gated.
   */
  let blockedDomains = normalizeBlockedDomains(overrides.blockedDomains)
  if (Object.keys(overrides).length > 0) logger.info(`settings overrides loaded: ${JSON.stringify(overrides)}`)
  if (overrides.idleShutdownMinutes !== undefined) {
    // A saved value has to beat the shipped config, or the panel's own setting
    // would be silently ignored on the next start.
    manager.config.idleShutdownMinutes = Number(overrides.idleShutdownMinutes)
    manager.scheduleIdleShutdown?.()
  }
  // Panel-edited AI surface switches and the compact tool set live in the same
  // overrides file. `aiPresent*` are read live from this config object by the
  // tool layer, so applying them here makes a saved change take effect at once.
  // `compactTools` is read when the tool suite is registered, so it applies on
  // the next host reload — the settings dialog labels it accordingly.
  if (overrides.aiPresent === 'allow' || overrides.aiPresent === 'off') settings.aiPresent = overrides.aiPresent
  if (typeof overrides.aiPresentFloat === 'boolean') settings.aiPresentFloat = overrides.aiPresentFloat
  if (typeof overrides.aiPresentWindow === 'boolean') settings.aiPresentWindow = overrides.aiPresentWindow
  if (typeof overrides.askHumanSound === 'boolean') settings.askHumanSound = overrides.askHumanSound
  if (typeof overrides.compactTools === 'boolean') settings.compactTools = overrides.compactTools
  const residency = new Residency({
    mode: overrides.realBrowser ?? settings.realBrowser,
    idleMinutes: overrides.reclaimIdleMinutes ?? settings.reclaimIdleMinutes,
    maxLive: overrides.maxLiveBrowsers ?? settings.maxLiveBrowsers,
    logger,
  })
  /**
   * Persist one settings change and apply it to the live policy.
   *
   * An empty patch is a *read*: it returns the settings in force without writing
   * anything, which is how the panel's GET gets one consistent view instead of two
   * descriptions that can disagree.
   */
  const applySettings = (patch) => {
    const next = { ...readOverrides() }
    let changed = false
    if (patch.realBrowser !== undefined) {
      next.realBrowser = patch.realBrowser
      changed = true
    }
    if (patch.reclaimIdleMinutes !== undefined) {
      next.reclaimIdleMinutes = Number(patch.reclaimIdleMinutes)
      changed = true
    }
    if (patch.maxLiveBrowsers !== undefined) {
      next.maxLiveBrowsers = Number(patch.maxLiveBrowsers)
      changed = true
    }
    if (patch.idleShutdownMinutes !== undefined) {
      next.idleShutdownMinutes = Number(patch.idleShutdownMinutes)
      changed = true
    }
    if (patch.aiPresent === 'allow' || patch.aiPresent === 'off') {
      next.aiPresent = patch.aiPresent
      changed = true
    }
    if (typeof patch.aiPresentFloat === 'boolean') {
      next.aiPresentFloat = patch.aiPresentFloat
      changed = true
    }
    if (typeof patch.aiPresentWindow === 'boolean') {
      next.aiPresentWindow = patch.aiPresentWindow
      changed = true
    }
    if (typeof patch.askHumanSound === 'boolean') {
      next.askHumanSound = patch.askHumanSound
      changed = true
    }
    if (typeof patch.compactTools === 'boolean') {
      next.compactTools = patch.compactTools
      changed = true
    }
    if (patch.blockedDomains !== undefined) {
      next.blockedDomains = normalizeBlockedDomains(patch.blockedDomains)
      changed = true
    }
    if (changed === true) {
      writeOverrides(next)
      residency.configure({
        mode: next.realBrowser,
        idleMinutes: next.reclaimIdleMinutes,
        maxLive: next.maxLiveBrowsers,
      })
      if (next.idleShutdownMinutes !== undefined) {
        // The whole-browser clock lives on the launcher, not on residency: one
        // browser process, one idle timer. Re-arm it so the new value is the one
        // that actually fires, instead of waiting out the old deadline.
        manager.config.idleShutdownMinutes = Number(next.idleShutdownMinutes)
        manager.scheduleIdleShutdown?.()
      }
      // The AI surface switches are read live from this shared config object by
      // the tool layer on every present() call, so the next call obeys them.
      if (next.aiPresent === 'allow' || next.aiPresent === 'off') settings.aiPresent = next.aiPresent
      if (typeof next.aiPresentFloat === 'boolean') settings.aiPresentFloat = next.aiPresentFloat
      if (typeof next.aiPresentWindow === 'boolean') settings.aiPresentWindow = next.aiPresentWindow
      if (typeof next.askHumanSound === 'boolean') settings.askHumanSound = next.askHumanSound
      if (next.blockedDomains !== undefined) blockedDomains = normalizeBlockedDomains(next.blockedDomains)
      logger.info(`browser settings applied: ${JSON.stringify(next)}`)
    }
    const current = readOverrides()
    return {
      ...residency.describe(),
      idleShutdownMinutes: manager.config.idleShutdownMinutes,
      liveGuests: hub?.guestGlue?.size ?? 0,
      browserRunning: manager.cdp !== undefined,
      browserMode: manager.mode ?? null,
      aiPresent: settings.aiPresent ?? 'allow',
      aiPresentFloat: settings.aiPresentFloat !== false,
      aiPresentWindow: settings.aiPresentWindow !== false,
      askHumanSound: settings.askHumanSound !== false,
      compactTools: typeof current.compactTools === 'boolean' ? current.compactTools : settings.compactTools === true,
      blockedDomains: [...blockedDomains],
    }
  }

  hub = new ScreencastHub({
    manager,
    logger,
    human,
    residency,
    viewport,
    renderScale: resolveRenderScale(settings.renderScale),
    fitPanelAspect: settings.fitPanelAspect !== false,
    transport: settings.streamTransport === 'ws' ? 'ws' : 'mjpeg',
    quality: resolveQuality(settings.screencastQuality),
    maxWidth: settings.screencastMaxWidth ?? 0,
    maxHeight: viewport.height,
    pollMs: settings.pollFrameMs ?? 140,
    adaptive: settings.adaptiveStream !== false,
    fastScale: settings.streamFastScale ?? 0.55,
    fastQuality: settings.streamFastQuality ?? 50,
  })
  overlay = new WindowOverlay({ manager, human, hub, logger })

  // The clock that frees memory. Slow on purpose: a real browser is expensive to
  // rebuild, so "idle" has to mean idle for minutes, not for one timer tick.
  const reclaimSweeper = setInterval(() => {
    void hub.reapOnce().catch((error) => logger.debug(`reclaim sweep failed: ${error.message}`))
  }, 60_000)
  reclaimSweeper.unref?.()
  ctx.effect(() => () => clearInterval(reclaimSweeper), 'embedded-browser: reclaim sweeper')

  // A session tab must not outlive the session that owns it. `agent/disposed`
  // fires after the driver quiesced, which is exactly the point where nothing
  // can call browser_embedded_* for that session any more.
  ctx.on(
    'agent/disposed',
    ({ agent }) => {
      const sessionId = agent?.id
      if (typeof sessionId !== 'string' || sessionId === '') return
      // Both of these outlive the tab, so they must not be skipped just because
      // there is no page to close: a pinned session with no open tab still has a
      // residency entry, and a session disposed while its page lived in the real
      // window stayed marked `windowed` forever with no window left to answer for
      // it. `residency.forget` exists for exactly this event and had no caller
      // (found by the 2026-11-30 audit).
      const wasWindowed = hub.clearWindowed?.(sessionId) === true
      residency.forget(sessionId)
      if (manager.session(sessionId) === undefined) {
        if (wasWindowed) void hub.pushState({ force: true })
        return
      }
      human.cancel(sessionId, 'session disposed')
      void manager
        .closeSession(sessionId, { reason: 'session disposed' })
        .then(() => hub.sync())
        .then(() => hub.pushState({ force: true }))
        .catch((error) => logger.warn(`session cleanup failed: ${error.message}`))
    },
    { global: true },
  )

  // Panel surfaces need the host webserver. Deployments without a Web UI (a
  // headless CLI profile, the TUI) still get the tools — they simply have no
  // panel to mirror into.
  // `ctx.get` can miss a service that has not mounted yet, and the panel must
  // survive composition order, so the web surfaces wait for `webServer` with
  // `ctx.inject` (the same pattern the shipped API gateway uses).
  let panelAvailable = false
  // `connection` is only needed by the legacy (<= 0.2.x) request guard; the 0.3.0
  // web server authorizes every route itself (`auth: 'required'` + trailing peer)
  // and no longer exposes requestRejection. Waiting on a `connection` service that
  // may be gone would leave the panel unmounted, so wait for webServer only and
  // resolve connection lazily per request for the old host.
  ctx.inject(['webServer'], (webCtx) => {
    panelAvailable = true
    const getConnection = () => {
      try {
        return webCtx.get?.('connection') ?? ctx.get?.('connection')
      } catch {
        return undefined
      }
    }
    for (const route of makeRoutes({
      getConnection,
      manager,
      human,
      hub,
      version: VERSION,
      applySettings,
      getBlockedDomains: () => blockedDomains,
      // Deferred: the router is built below, and this closure is only ever called
      // by a request, long after composition finished.
      restorePanel: (sessionId) => routed.restorePanel(sessionId),
      // The panel's 「独立窗口」 button goes through the router for the same reason
      // `browser_embedded_present({ mode: 'window' })` does: only the router marks
      // the session windowed, pushes that state before waiting on the guest, and
      // detaches the panel's copy. Wiring the route to the bare manager left the
      // window invisible to routing (measured 2026-11-29).
      openWindow: (sessionId, options) => routed.openWindow(sessionId, options),
    })) {
      webCtx.effect(() => webCtx.webServer.register(route), `embedded-browser: ${route.path}`)
    }
    const upgrade = makeUpgradeRoute({ getConnection, hub })
    webCtx.effect(() => webCtx.webServer.registerUpgrade(upgrade), `embedded-browser: ${upgrade.path}`)
    logger.info(`panel surfaces mounted on ${BASE_PATH}/* (stream: ${upgrade.path})`)
  })
  const mountWatchdog = setTimeout(() => {
    if (!panelAvailable) {
      logger.warn('webServer/connection never became available — tools run without the visual panel')
    }
  }, 8000)
  mountWatchdog.unref?.()
  ctx.effect(() => () => clearTimeout(mountWatchdog), 'embedded-browser: mount watchdog')

  // Tools: the model's control surface over this session's own tab.
  // Resolved per call: optional services may mount after this plugin.
  const getAttachments = () => ctx.get('attachments')
  // Tool calls go to the native panel when one is mounted: that is the page the
  // human is looking at, in a browser sites do not treat as a bot. The headless tab
  // stays as the backend for everything the panel cannot do.
  const routed = createBrowserRouter({ manager, hub, logger, getBlockedDomains: () => blockedDomains })
  // A panel with its socket open means somebody is watching this browser. The idle
  // timer must not stop the process underneath them: `stop()` clears the sessions,
  // the panel reads that as "no tab", and the page being watched disappears.
  manager.watchGuard = () => hub.connections.size > 0
  const registerSuite = () => {
    const tools = defineTools({
      manager: routed,
      human,
      hub,
      config: settings,
      getAttachments,
      logger,
      getPanelAvailable: () => panelAvailable,
    })
    const disposers = tools.map((tool) => ctx.tools.register(tool))
    // 注册了几个、叫什么，都要留痕：整批消失时这是唯一能对账的东西。
    log('info', `published ${disposers.length} tools: ${tools.map((tool) => tool.name).join(', ')}`)
    return () => {
      for (const dispose of disposers) dispose()
    }
  }
  // The suite is either published now or armed behind the `browser-use` skill;
  // either way one effect owns it, so unloading removes exactly what this
  // activation added and nothing else.
  ctx.effect(() => {
    // 只有**显式**写 `lazyTools: true` 才启用门闸。不能写成 `=== false` 再取反：
    // 宿主没传这个字段时 settings.lazyTools 是 undefined，那样两种判断都落空，
    // 结果是「配置里写了 false 也照样被门闸挡住」——本机就是栽在这里。
    const lazy = settings.lazyTools === true
    let dispose
    try {
      dispose = lazy ? armLazyTools(ctx, registerSuite, { logger }) : registerSuite()
    } catch (error) {
      // 重新抛出让宿主按失败处理，但先落盘——静默失败等于工具全没、还没人知道。
      log('error', `tool suite failed to mount: ${error?.stack ?? error}`)
      throw error
    }
    log('info', lazy
      ? `tools gated behind the ${SKILL_NAME} skill (lazyTools=true)`
      : 'tools registered at load (lazyTools is not true)')
    return dispose
  }, 'embedded-browser: tools')

  // Browser teardown belongs to this plugin's fiber: unloading must not leak Chrome.
  ctx.effect(
    () => () => {
      human.cancelAll('plugin unloading')
      quietOverlay(overlay?.clearAll?.())
      void hub.close()
      void manager.stop()
    },
    'embedded-browser: browser lifetime',
  )

  ctx.inject(['systemPrompt'], (promptCtx) => {
    // Only a gated suite needs the skill instruction. By default the tools are
    // published at load, and telling the model to "load the browser-use skill
    // first" sent it hunting for a skill it never needed.
    const lazyHint =
      settings.lazyTools === true
        ? 'load the browser-use skill first: it routes browser work and is what publishes the browser_embedded_* tools. '
        : ''
    promptCtx.effect(
      () =>
        promptCtx.systemPrompt.section({
          name: 'tool:embedded-browser',
          order: 109,
          text:
            'When a browser task needs a browser that lives inside this DSH host — no GUI, no human browser, works unattended — '
            + lazyHint
            + 'Every session gets its own tab in one shared Chrome. '
            + 'Layers differ in login persistence and reach: sidebar and float are native panels in DSH\'s temporary partition — good for watching and chatting side by side, but their logins are cleared when DSH exits, are not shared with the standalone window, and Electron site isolation stops clicks into cross-origin iframes. '
            + 'window (a standalone real browser window) and headless (background) share the plugin\'s on-disk persistent profile: logins survive restarts and are shared across sessions, and because they run through CDP they can click into cross-origin iframes and download natively. '
            + 'The human watches and takes over that tab in a right-sidebar tab that opens on demand, so when a step needs a person '
            + '(credentials, QR code, SMS/2FA code, CAPTCHA, SSO), call browser_embedded_ask_human with a clear instruction instead of guessing.',
        }),
      'embedded-browser: system prompt section',
    )
  })

  if (settings.autoStart === true) {
    void manager.ensureBrowser().catch((error) => logger.warn(`autoStart failed: ${error.message}`))
  }

  logger.info(`mounted (routes ${BASE_PATH}/*, viewport ${viewport.width}x${viewport.height}, assets from ${manager.profileDir()})`)
}

// The loader reads plugin metadata from the default-exported function, so the
// declarations above are attached to it explicitly: a bare `export default
// apply` would lose `inject` and every `ctx.tools` access would throw.
apply.inject = inject
apply.Config = Config

export default apply
