/**
 * Route tool calls to the browser the human is actually looking at.
 *
 * There are two browsers in a session and only one of them is honest:
 *
 *  - the **native guest** inside the panel, which is a real Chromium window: sites
 *    treat it as a person, its logins are the human's logins, and every pixel the
 *    human sees is proof the agent is on the same page;
 *  - the **headless tab**, which is fast and always available, but is invisible,
 *    keeps its own (empty) login state, and gets stopped by bot checks — Baidu
 *    answers a plain search with a slider CAPTCHA.
 *
 * The native one wins whenever it is mounted. Everything the guest cannot do (file
 * pickers, downloads, tab management, dialog inspection) still falls through to the
 * headless tab, because those paths are not about *seeing* a page.
 *
 * The shapes returned here are deliberately identical in both branches: the tool
 * layer must not be able to tell which browser answered.
 *
 * @module dsh-embedded-browser/router
 */

import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { downloadDir, saveDownload } from './downloads.js'
import { createSurfaceState } from './surface-state.js'
import { hostOfUrl, matchBlockedRule } from './site-policy.js'

/** The panel's way of saying "I don't implement that", which is safe to retry. */
const UNSUPPORTED = /^guest cannot do /i

/**
 * How long a guest call may take, per method.
 *
 * One 30 s ceiling for every method made a dead panel feel like a dead browser:
 * the model sat through half a minute to learn that a `pageInfo` — which answers
 * in milliseconds — was never going to. Each method now gets a budget matched to
 * what it actually does, so a stuck panel fails in seconds and the caller can
 * decide what to do about it.
 */
const GUEST_TIMEOUTS = {
  // Light reads: one round trip, no rendering.
  info: 4_000,
  pageInfo: 4_000,
  read: 4_000,
  eval: 4_000,
  // Rendering work: snapshot walks the DOM, screenshot composes an image.
  snapshot: 6_000,
  screenshot: 6_000,
  // One-shot input events.
  click: 6_000,
  clickText: 6_000,
  fill: 6_000,
  type: 6_000,
  press: 6_000,
  hover: 6_000,
  scroll: 6_000,
  select: 6_000,
  check: 6_000,
  drag: 6_000,
  // Navigation and transit: page loads and file movement are allowed to be slow.
  navigate: 15_000,
  waitFor: 15_000,
  download: 15_000,
  upload: 15_000,
  http: 15_000,
}

/** Budget for a method with no entry — the slowest tier, since unknown means heavy. */
const GUEST_TIMEOUT_FALLBACK = 15_000

/**
 * Pick the guest budget for one call.
 *
 * `waitFor` is the one method whose caller states its own budget, and a legitimate
 * long wait must not be killed by the ceiling: the RPC only has to outlive it.
 */
function guestTimeoutFor(method, params) {
  if (method === 'waitFor') {
    const wanted = Number(params?.timeoutMs)
    return Number.isFinite(wanted) && wanted > 0
      ? Math.max(GUEST_TIMEOUT_FALLBACK, wanted + 2_000)
      : GUEST_TIMEOUT_FALLBACK
  }
  return GUEST_TIMEOUTS[method] ?? GUEST_TIMEOUT_FALLBACK
}

/** The panel's own timeout wording, which arrives as a plain `Error`. */
const isGuestTimeout = (error) => /^guest timeout:/i.test(String(error?.message ?? ''))

/** Uploads travel over the WebSocket as base64, so they get a ceiling. */
const MAX_UPLOAD_BYTES = 16 * 1024 * 1024

/** Just enough MIME guessing for a file input to see a believable type. */
const UPLOAD_TYPES = {
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.md': 'text/markdown',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
}

/**
 * Build the manager-shaped router handed to the tool layer.
 *
 * @param options - `manager` (CDP backend), `hub` (guest RPC), `logger`.
 * @returns an object with the same method surface as {@link BrowserManager}.
 */
export function createBrowserRouter({ manager, hub, logger, getBlockedDomains = () => [] }) {
  const guestReady = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    // `off` is the deployment saying "nothing here is ever looked at": honour it
    // even when a panel happens to be mounted, or the setting would only be
    // advisory.
    if (hub?.residency?.mode === 'off') return false
    return hub?.guestAvailable?.(sessionId) === true
  }

  /**
   * Normalize a target.
   *
   * The tool layer passes either `{ index }`/`{ selector }` (via `targetOf`) or a
   * bare index. Spreading a number yields `{}` — which silently produced "name the
   * element with index" for a call that *did* name an index.
   */
  const asTarget = (target) => {
    if (typeof target === 'number') return { index: target }
    if (target !== null && typeof target === 'object') return { ...target }
    return {}
  }

  /**
   * Which surface the tools are answering from, in one word.
   *
   * - `sidebar` / `float` — a panel is connected and reported where it sits.
   * - `window` — no panel, but the browser itself is a visible OS window (headed).
   * - `headless` — nothing on screen; the page lives in an invisible tab.
   *
   * This is a fact about *where the human can see the page*, which is what the
   * model needs before deciding to hand over, to keep working, or to ask for the
   * page to be brought somewhere visible.
   */
  const layerOf = (sessionId) => {
    if (guestReady(sessionId) === true) return hub?.surfaceOf?.(sessionId) === 'float' ? 'float' : 'sidebar'
    return manager.mode === 'headed' ? 'window' : 'headless'
  }

  /**
   * What the layer in force can actually do, so the model never has to remember
   * the table. The native panels (sidebar/float) live in DSH's temporary
   * partition and are subject to Electron site isolation; window and headless
   * share the persistent on-disk profile and drive the page through CDP.
   *
   * @param layer - the layer the answer came from.
   * @returns capability flags for that layer.
   */
  const capabilitiesOf = (layer) => {
    const persistent = layer === 'window' || layer === 'headless'
    return { persistentProfile: persistent, crossOriginFrameClick: persistent }
  }

  /**
   * Track the surface per session and say so once when it moves.
   *
   * The notes and the transition rules live in `./surface-state.js` so they are
   * tested directly rather than only through a routed call with a fake manager.
   */
  const surface = createSurfaceState()

  /**
   * Attach the current layer to a tool answer — and say so loudly the first time it
   * differs from the previous answer, because "the page moved" changes the meaning
   * of every coordinate and every login the model is about to rely on.
   */
  const withLayer = (sessionId, result) => surface.decorate(sessionId, layerOf(sessionId), result)

  /**
   * Re-say a guest timeout in terms the model can act on.
   *
   * The raw `guest timeout: …` wording names neither the surface nor what the
   * caller should do next, and surface is exactly the fact that decides between
   * "ask the human to look at the panel" and "switch to the window".
   */
  const guestTimeoutError = (sessionId, method, timeoutMs) => {
    const layer = layerOf(sessionId)
    const error = new Error(
      `面板没有响应：${method} 在 ${timeoutMs} ms 内没有返回（当前 layer=${layer}）。`
      + '面板可能没挂上、被折叠隐藏，或页面卡在对话框/弹窗里。'
      + '可以先用 browser_embedded_status 看一眼，再决定重试、切「独立窗口」'
      + '（browser_embedded_present mode=window），还是告诉用户手动处理。',
    )
    error.code = 'guest-timeout'
    error.method = method
    error.timeoutMs = timeoutMs
    error.layer = layer
    return error
  }

  /**
   * Try the guest first.
   *
   * Only "not implemented" falls back. A real failure — "no element matches
   * #submit" — must surface as-is, or the agent would get a confident answer from a
   * browser showing a different page.
   */
  const viaGuestCore = async (sessionId, method, params, fallback) => {
    if (guestReady(sessionId) !== true) {
      const result = await fallback()
      // A panel that went away and did not come back is worth one sentence. The
      // failure mode this prevents is not an exception — it is *silence*: the
      // answer arrives, looks like success, and describes the other browser (empty
      // login store, freshly loaded page). Whether to stop, retry, or tell the human
      // is the agent's call, so this is a notice rather than an error.
      const lost = hub?.takeLostPanel?.(sessionId)
      if (lost === undefined) return result
      if (result === null || typeof result !== 'object' || Array.isArray(result)) return result
      return {
        ...result,
        via: 'headless',
        notice:
          `这个对话的真实浏览器已关闭（${lost.reason === 'reclaimed' ? '闲置回收' : '页签被关闭，或你切到了别的对话'}）。`
          + '你现在操作的是后台那台：它没有你的登录态，页面也是重新加载的。'
          + '要不要继续、停下、还是告诉用户，由你决定。',
      }
    }
    const timeoutMs = guestTimeoutFor(method, params)
    try {
      return await hub.callGuest(sessionId, method, params, { timeoutMs })
    } catch (error) {
      // A timeout is a fact about the panel, not about the page: silently retrying
      // on the headless tab would answer from a different browser and hide it.
      if (isGuestTimeout(error) === true) throw guestTimeoutError(sessionId, method, timeoutMs)
      if (UNSUPPORTED.test(String(error?.message ?? '')) !== true) throw error
      logger?.debug?.(`guest cannot ${method}, falling back to cdp: ${error.message}`)
      return await fallback()
    }
  }

  const viaGuest = async (sessionId, method, params, fallback) =>
    withLayer(sessionId, await viaGuestCore(sessionId, method, params, fallback))

  const router = {}
  for (const name of ['start', 'stop', 'restart', 'ensureBrowser', 'ensureSession', 'closeSession', 'closeAllSessions', 'status', 'listSessions', 'session', 'setWatched', 'activateSession', 'restoreViewport', 'fitViewport', 'maxFitHeight', 'viewportSize', 'renderScale', 'touch', 'pageFor', 'dialog', 'pendingDialog', 'listTabs', 'bindTab', 'closeTab', 'setDownloadPath', 'cookies', 'clickAt', 'replaceTab', 'profileDir']) {
    router[name] = (...args) => manager[name](...args)
  }

  // `navSeq` is read by `pushState`; it must keep reading the manager's own counter.
  Object.defineProperty(router, 'navSeq', {
    get: () => manager.navSeq ?? 0,
    enumerable: true,
  })

  // The tool layer needs the live process mode to tell a person looking at the
  // real OS window (`headed`) from one looking at a mounted Sidebar guest. It is
  // a getter because the browser can be restarted into headed mode long after
  // this router was built.
  Object.defineProperty(router, 'mode', {
    get: () => manager.mode,
    enumerable: true,
  })

  router.pageInfo = async (sessionId) => {
    const info = await viaGuest(sessionId, 'pageInfo', {}, () => manager.pageInfo(sessionId))
    // Which browser answered is a fact about the answer, not a separate question. It
    // used to be inferable only from the viewport width, which nobody thinks to do.
    const answer = { ...info, via: guestReady(sessionId) === true ? 'panel' : 'headless', layer: layerOf(sessionId) }
    // A collapsed panel reports 0x0 while every DOM question still answers, so the
    // model has to be told what that number means or it will keep clicking.
    if (info?.viewport !== undefined && (Number(info.viewport.width) <= 0 || Number(info.viewport.height) <= 0)) {
      answer.notice = '面板是 0×0（被折叠或隐藏）：点击、输入、拖动都到不了页面。把右侧栏展开或让面板可见后再操作。'
    }
    return answer
  }

  /**
   * Move the human's view of this page onto another surface.
   *
   * `sidebar` and `float` are Sidebar layout operations, and only the panel can
   * perform them — the host does not draw that column. `window` is not an
   * operation at all: a headed deployment already *is* a window, and a headless
   * one has nothing to show, so pretending would be worse than refusing.
   */
  /**
   * Bring a page back from the real window into the panel.
   *
   * The window and the panel are two different browsers: the panel's guest is a
   * DSH webview with its own partition, the window is this plugin's own profile.
   * So "move the page back" is three steps in order — remember where the page is,
   * stop the window (the browser becomes headless, profile kept), and let the
   * panel mount its guest again on that URL.
   *
   * Skipping the middle step leaves a window showing a page nobody drives; skipping
   * the last one leaves the panel as an overlay over an empty box. Measured
   * 2026-11-29: after switching to the window, 「浮窗」 moved an empty panel and
   * there was no control that could bring the page back at all.
   */
  router.restorePanel = async (sessionId) => {
    // The window handler is already restarting the browser when its window is
    // closed; racing it would start two browsers. Let that one finish first.
    const waited = Date.now() + 5_000
    while (manager.restoring === true && Date.now() < waited) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const wasWindowed = hub?.windowed?.has?.(sessionId) === true || manager.mode === 'headed'
    // Where the page is, before the browser that knows it is gone.
    let url
    try {
      const info = await manager.pageInfo(sessionId)
      if (typeof info?.url === 'string' && info.url !== '' && info.url.startsWith('about:') !== true) url = info.url
    } catch {
      /* the window may already be closed; lastUrls is the fallback */
    }
    if (url === undefined) url = manager.lastUrls?.get?.(sessionId)
    let restarted = false
    if (manager.mode === 'headed') {
      const closed = await manager.closeWindow()
      restarted = closed.restarted === true
    }
    // From this moment the panel may answer for the page again — for *every*
    // session, not just this one. A real window is one process for all
    // conversations, so this restart took the window away from all of them; the
    // `windowClosed` event that normally clears the set cannot fire here, because
    // `stop()` marks the shutdown as deliberate and `browser.js` reports
    // `windowClosed: false` for it. Clearing one id left the other conversations
    // stuck on `windowed: true` with no window to answer for them (2026-11-30).
    hub?.clearWindowedAll?.()
    // The restart closed every tab; reopen this session on the URL the window was
    // showing, so the panel's guest loads that page rather than the one from before
    // the window existed.
    await manager.ensureSession(sessionId, url !== undefined ? { url } : undefined).catch((error) => {
      logger?.debug?.(`restorePanel: could not reopen the tab: ${error?.message ?? error}`)
    })
    await hub?.pushState?.({ force: true })
    return { ok: true, requested: 'panel', restarted, wasWindowed, url: url ?? null }
  }

  router.present = async (sessionId, mode) => {
    const wanted = String(mode ?? '')
    if (wanted === 'window') {
      // A window is a property of the **process**: a headless browser has none,
      // and no panel operation can turn this page into an OS window. So asking
      // for the window layer is a request to run the browser with a window —
      // the host restarts it once if needed (profile kept, pages carry over).
      const result = await router.openWindow(sessionId)
      return {
        ok: true,
        requested: 'window',
        layer: 'window',
        moved: result.restarted !== true,
        restarted: result.restarted === true,
        panelDetached: result.panelDetached,
        url: result.url,
        note:
          result.restarted === true
            ? 'browser restarted into windowed mode: the profile (and every login) is kept, and each conversation’s page reopens on its own URL. The window is now in front.'
            : 'the real browser window is now in front.',
      }
    }
    /**
     * The page is in the real window; a panel operation has nothing to move yet.
     *
     * The window owns the page (that is what `windowed` records), so asking for a
     * panel layer is really a request to *come back* from the window: stop it, hand
     * routing back, remount the guest, and only then dock or float it.
     */
    if ((wanted === 'sidebar' || wanted === 'float') && hub?.windowed?.has?.(sessionId) === true) {
      const restored = await router.restorePanel(sessionId)
      const ready =
        typeof hub?.waitForGuest === 'function'
          ? await hub.waitForGuest(sessionId, 6_000)
          : guestReady(sessionId) === true
      if (ready !== true) {
        return {
          ok: true,
          requested: wanted,
          layer: layerOf(sessionId),
          restored: true,
          restarted: restored.restarted,
          moved: true,
          url: restored.url,
          note:
            'the page was brought back from the real window, but no panel is open for this session to dock it into. Open the browser tab to see it.',
        }
      }
      const result = await hub.callGuest(sessionId, 'present', { mode: wanted }, { timeoutMs: 5_000 })
      await new Promise((resolve) => setTimeout(resolve, 300))
      const answer = {
        ok: true,
        requested: wanted,
        restored: true,
        restarted: restored.restarted,
        ...(result ?? {}),
        layer: layerOf(sessionId),
      }
      if (typeof answer.note !== 'string') {
        answer.note =
          restored.restarted === true
            ? 'brought back from the real browser window into the panel (the window was closed; the plugin profile and its logins are kept).'
            : 'brought back from the real browser window into the panel.'
      }
      if (answer.moved === false) {
        // The guest says "I was already here", which is true of the panel pane but
        // not of the page: it just came back from a different browser.
        answer.moved = true
      }
      return answer
    }
    if (guestReady(sessionId) !== true) {
      throw new Error(
        'present: the Sidebar panel is not open for this session, so there is no panel to move. Open the browser tab first (ask_human does that), or use mode: "window" for a real browser window.',
      )
    }
    const result = await hub.callGuest(sessionId, 'present', { mode: wanted }, { timeoutMs: 5_000 })
    // Moving the page onto a panel layer hands routing back to the guest.
    hub?.clearWindowed?.(sessionId)
    // The Sidebar commits the layout and re-renders; give it a beat so the layer
    // reported back describes where the page *is*, not where it was asked to go.
    await new Promise((resolve) => setTimeout(resolve, 300))
    const answer = { ok: true, requested: wanted, ...(result ?? {}), layer: layerOf(sessionId) }
    // "moved: false" means the page was already there. Left unsaid, a model that
    // asked to "switch surfaces" reads it as done while the human sees no change
    // (measured 2026-11-29: present sidebar returned moved:false and the answer
    // was taken as a successful switch).
    if (result?.moved === false && typeof answer.note !== 'string') {
      answer.note = `the page was already on the ${answer.layer} layer — nothing moved. Use mode: "window" to put it into a real browser window.`
    }
    return answer
  }

  /**
   * Hand the page to a real browser window (the panel's 「独立窗口」 button and
   * `present mode=window`).
   *
   * Unlike `present` on the panel layers, this may restart the browser into
   * headed mode — that is exactly what the ask is for. It then has to do one
   * more thing the panel normally does for us: **detach the panel's guest**.
   * The panel and the window are two different browsers, and `viaGuestCore`
   * prefers the guest whenever one is mounted — so leaving it attached means
   * every later tool call keeps driving the panel page while the human looks at
   * the window. Measured 2026-11-29: that is how "the agent describes something
   * different from what I see on screen" happens.
   */
  router.openWindow = async (sessionId, options = {}) => {
    /** Tell this session's panels that the browser is changing shape. */
    const emitTransition = (state, error) => {
      try {
        const message = { type: 'window-transition', sessionId, state }
        if (error !== undefined) message.error = String(error)
        hub?.broadcast?.(message, sessionId)
      } catch {
        /* a panel that already went away must not abort the switch */
      }
    }
    emitTransition('opening')
    let result
    try {
      // A native panel is the page the human is looking at; the background tab's
      // lastUrls may lag behind it. When no explicit url was passed, ask the guest
      // for its live URL first (short budget) so the standalone window opens on
      // what is actually on screen, falling back to lastUrls if the panel does not
      // answer in time.
      let resolved = options
      const hasExplicitUrl = typeof options?.url === 'string' && options.url !== ''
      if (hasExplicitUrl !== true && guestReady(sessionId) === true) {
        let candidate = ''
        if (typeof hub?.callGuest === 'function') {
          const info = await hub.callGuest(sessionId, 'info', {}, { timeoutMs: 2_000 }).catch(() => undefined)
          if (typeof info?.url === 'string') candidate = info.url
        }
        if (/^https?:\/\//i.test(candidate) !== true) {
          const fallback = manager.lastUrls?.get?.(sessionId)
          candidate = typeof fallback === 'string' && /^https?:\/\//i.test(fallback) ? fallback : ''
        }
        if (candidate !== '') resolved = { ...options, url: candidate }
      }
      result = await manager.openWindow(sessionId, resolved)
    } catch (error) {
      // The panel's waiting mask has to learn that waiting is over, with a
      // reason it can show next to the retry button. Success ends the mask by
      // itself: markWindowed + pushState below send `open: true, windowed: true`.
      emitTransition('failed', String(error?.message ?? error))
      throw error
    }
    // Ask before marking: `markWindowed` itself makes `guestAvailable` false, so a
    // check after it can never see the guest that is being displaced.
    const hadGuest = guestReady(sessionId) === true
    // From here on the window owns the page: even if the panel re-mounts a guest,
    // routing must not flip back to it (that is how the agent ended up driving a
    // different page from the one on screen).
    hub?.markWindowed?.(sessionId)
    /**
     * The panel learns "window" **only from this push**, and it has to go out
     * before anything waits on the guest.
     *
     * The restart inside `manager.openWindow` emits its own state changes, and
     * they fire *before* this mark — so a panel that reconnects while the window is
     * coming up receives `windowed: false` and mounts its guest anyway. Measured
     * 2026-11-29: after switching to the window the panel kept showing (and
     * floating) the page, the real window stayed visible, and 「浮窗」 moved the
     * panel copy instead of closing the window.
     */
    await hub?.pushState?.({ force: true })
    if (hadGuest) {
      // A panel that missed the state push (or an older panel build) still has a
      // live guest; ask it to let go and wait, so the detached answer is a fact.
      try {
        hub?.broadcast?.({ type: 'reclaim', sessionId, reason: 'window' }, sessionId)
      } catch {
        /* the panel may already be gone */
      }
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline && guestReady(sessionId) === true) {
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
    // This is not "your browser went away": the page was moved on purpose.
    hub?.takeLostPanel?.(sessionId)
    if (hadGuest) {
      result.panelDetached = guestReady(sessionId) !== true
      if (result.panelDetached !== true) {
        result.note =
          'the panel still holds a stale guest, but routing now follows the window; reload the panel to clear it'
      }
    }
    return result
  }

  /**
   * Report the page the tools actually answer from.
   *
   * `manager.status` describes the headless tab, so once the panel is mounted it
   * reports a 1440×900 viewport for a session whose tools are hitting a 700 px
   * panel — which reads as "the AI is driving the invisible browser after all".
   * The panel is the truth whenever it is there.
   */
  router.status = async (sessionId) => {
    const status = await manager.status(sessionId)
    if (guestReady(sessionId) !== true) {
      // The panel being closed is the single most confusing state this plugin has:
      // everything still "works", on a browser nobody can see, with its own empty
      // login store. Say so out loud instead of leaving the caller to infer it from
      // a viewport number.
      status.via = 'headless'
      status.layer = layerOf(sessionId)
      status.surfaceCapabilities = capabilitiesOf(status.layer)
      status.hint = 'the side panel browser is not open for this session, so these calls ran on the headless tab — not the page the human is looking at'
      if (status.session !== undefined && status.session !== null) status.session.via = 'headless'
      return status
    }
    // Bounded hard: this is a two-field read from a UI that may have just gone away.
    // The default 30 s ceiling turns "the panel is gone" into half a minute of silence.
    const info = await hub.callGuest(sessionId, 'info', {}, { timeoutMs: guestTimeoutFor('info') }).catch(() => undefined)
    const session = status?.session
    status.via = 'panel'
    status.layer = layerOf(sessionId)
    status.surfaceCapabilities = capabilitiesOf(status.layer)
    if (session === undefined || session === null) return status
    if (typeof info?.w === 'number' && typeof info?.h === 'number') session.viewport = { width: info.w, height: info.h }
    if (typeof info?.url === 'string') session.url = info.url
    if (typeof info?.title === 'string' && info.title !== '') session.title = info.title
    session.via = 'panel'
    status.mode = 'panel'
    return status
  }

  router.navigate = (sessionId, url, options = {}) =>
    viaGuest(sessionId, 'navigate', { url }, () => manager.navigate(sessionId, url, options))

  /**
   * Open a cross-origin frame as a page of its own.
   *
   * The DOM inside a cross-origin iframe is a security wall: the parent page's
   * JavaScript cannot read it, so snapshot and selector clicks cannot either. The
   * page *can* be shown as a top document, and that is what this does — at the
   * cost of the parent page's live state. Form fields, scroll position, open
   * dropdowns and anything not yet submitted are gone, and `op: back` only
   * reloads the URL; it does not restore the state. Both facts travel back in
   * `warning`, because a lost form is a real cost the caller has to weigh.
   */
  const frameReturn = new Map()

  router.frameOpen = async (sessionId, { index, url } = {}) => {
    const explicit = typeof url === 'string' ? url.trim() : ''
    let target = explicit
    let frameIndex
    if (target === '') {
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
        throw new Error('browser_embedded_frame op=open needs index (from a snapshot frames list) or url')
      }
      const snap = await router.snapshot(sessionId, { maxElements: 1, maxChars: 1 })
      const frames = Array.isArray(snap?.frames) ? snap.frames : []
      const frame = frames[index]
      if (frame === undefined) {
        throw new Error(`no frame [${index}] on this page — call browser_embedded_snapshot and read its 内嵌框架 list (there are ${frames.length})`)
      }
      if (typeof frame.src !== 'string' || frame.src === '') throw new Error(`frame [${index}] has no src to open`)
      target = frame.src
      frameIndex = index
    }
    const before = await router.pageInfo(sessionId)
    const returnTo = typeof before?.url === 'string' && before.url !== '' ? before.url : undefined
    // Record before navigating: a failed navigation still leaves the tab on the
    // browser's error page, and without this the caller has no way back either.
    if (returnTo !== undefined) frameReturn.set(sessionId, { url: returnTo, at: Date.now() })
    try {
      await router.navigate(sessionId, target)
    } catch (error) {
      throw new Error(
        `${error.message} — the tab is now on the browser's error page; call browser_embedded_frame op=back to return to ${returnTo ?? 'the previous page'}`,
      )
    }
    return {
      frame: frameIndex,
      url: target,
      returnTo,
      warning:
        'The original page was navigated away from: form fields, scroll position, open dropdowns and any state not yet submitted are LOST, and op=back only reloads the original URL — it does not restore that state. Read and act inside the frame, then go back.',
    }
  }

  router.frameBack = async (sessionId) => {
    const pending = frameReturn.get(sessionId)
    if (pending === undefined) {
      throw new Error('nothing to go back to: op=back only undoes the last browser_embedded_frame op=open in this session (use navigate with the URL you want)')
    }
    frameReturn.delete(sessionId)
    await router.navigate(sessionId, pending.url)
    return {
      url: pending.url,
      note: 'the original URL is reloaded; its previous form and scroll state is not restored',
    }
  }

  router.snapshot = (sessionId, options = {}) =>
    viaGuest(sessionId, 'snapshot', options, () => manager.snapshot(sessionId, options))

  router.click = (sessionId, target, options = {}) =>
    viaGuest(sessionId, 'click', { ...asTarget(target), double: options.double }, () => manager.click(sessionId, target, options))

  router.clickSelector = (sessionId, selector, options = {}) =>
    viaGuest(sessionId, 'click', { selector, double: options.double }, () => manager.clickSelector(sessionId, selector, options))

  router.clickText = (sessionId, text) => viaGuest(sessionId, 'clickText', { text }, () => manager.clickText(sessionId, text))

  /**
   * Coordinate paths.
   *
   * A cross-origin frame is opaque to every selector — the top document cannot
   * see into it — but input is dispatched *at a point*, so the browser hands it to
   * whichever renderer owns that point, frames included. That is the entire
   * reason these three exist; everything reachable by a selector should keep
   * using index or selector.
   */
  /**
   * Say out loud when the panel cannot deliver a coordinate click into a frame.
   *
   * Measured: inside the panel a **same-origin** frame receives the click (its own
   * document logs the mousedown, `downs: ["180,82"]`), while a **cross-origin**
   * frame receives nothing at all — the host's Electron keeps it in a separate
   * process and the webview input path does not forward into it. The headless tab
   * is fine (it launches with site isolation off, which is the 0.10.6 fix), but the
   * panel is the page the human is looking at, so a silent "verified: true" there
   * is the worst possible answer: the caller concludes the dialog was handled.
   */
  const panelFrameMiss = (sessionId, result) => {
    if (guestReady(sessionId) !== true) return result
    if (result === null || typeof result !== 'object' || Array.isArray(result)) return result
    if (result.inFrame !== true || result.frameReadable !== false) return result
    return {
      ...result,
      note:
        '这次的点落在跨域 iframe 上，而这一下打的是面板（人在看的那台）：宿主的站点隔离让跨域 frame 收不到输入，'
        + '这是 Electron 的进程模型，插件改不了。四条出路：'
        + '① browser_embedded_screenshot 看清弹窗，把坐标交给人点；'
        + '② browser_embedded_frame op=open 把 frame 当页面读（会丢原页面状态）；'
        + '③ browser_embedded_present mode=window 切到独立窗口——那里输入走 CDP，跨域 frame 能收到'
        + '（会重启一次浏览器，登录态保留，其他对话的页面按各自网址重开）；'
        + '④ 或者改用无头那台（会换成另一台浏览器：没有你的登录态，页面会重新加载）。',
    }
  }

  router.clickPoint = async (sessionId, point, options = {}) =>
    panelFrameMiss(
      sessionId,
      await viaGuest(sessionId, 'click', { x: point?.x, y: point?.y, double: options.double }, () =>
        manager.clickPoint(sessionId, point, options),
      ),
    )

  router.hoverPoint = async (sessionId, point) =>
    panelFrameMiss(
      sessionId,
      await viaGuest(sessionId, 'hover', { x: point?.x, y: point?.y }, () => manager.hoverPoint(sessionId, point)),
    )

  router.typePoint = async (sessionId, point, text, options = {}) =>
    panelFrameMiss(
      sessionId,
      await viaGuest(sessionId, 'type', { x: point?.x, y: point?.y, text, submit: options.submit }, () =>
        manager.typePoint(sessionId, point, text, options),
      ),
    )

  router.drag = (sessionId, from, to) =>
    viaGuest(sessionId, 'drag', { from: asTarget(from), to: asTarget(to) }, () => manager.drag(sessionId, from, to))

  /**
   * Upload, in the panel.
   *
   * A page cannot read a local path, and the panel's renderer has no filesystem, so
   * the node half reads the bytes and posts them over the guest channel; the page
   * rebuilds real `File` objects and attaches them the way a picker would. The
   * headless tab does the same thing natively through `DOM.setFileInputFiles`.
   */
  router.upload = async (sessionId, target, files) => {
    if (guestReady(sessionId) !== true) return await manager.upload(sessionId, target, files)
    const paths = (Array.isArray(files) ? files : [files]).map((file) => String(file))
    if (paths.length === 0) throw new Error('upload needs at least one file path')
    const packed = []
    let total = 0
    for (const path of paths) {
      const data = await readFile(path)
      total += data.length
      if (total > MAX_UPLOAD_BYTES) {
        throw new Error(`upload is capped at ${MAX_UPLOAD_BYTES} bytes across all files; ${path} pushed it over`)
      }
      packed.push({
        name: basename(path),
        type: UPLOAD_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
        base64: data.toString('base64'),
      })
    }
    return await hub.callGuest(sessionId, 'upload', { target: asTarget(target), files: packed }, { timeoutMs: guestTimeoutFor('upload') })
  }

  // Fetch from inside the panel's page: same cookies, same origin policy, same
  // login as the tab the human is looking at. The headless tab would fetch with
  // an empty jar and get the logged-out answer.
  router.httpFetch = (sessionId, options = {}) =>
    viaGuest(sessionId, 'http', options, () => manager.httpFetch(sessionId, options))

  /**
   * Download a URL through whichever browser is live.
   *
   * With the panel mounted the host has cancelled real downloads for that session, so
   * "download" here means: the page fetches the bytes with its own cookies, and the
   * node half writes them to disk. Without the panel the CDP tab still has a real
   * download directory, which is all this call has ever meant.
   */
  router.download = async (sessionId, options = {}) => {
    const url = typeof options.url === 'string' ? options.url.trim() : ''
    const dir = downloadDir(options.downloadPath)
    if (url === '') return await manager.setDownloadPath(dir)
    if (guestReady(sessionId) !== true) return await manager.download(sessionId, { url, downloadPath: dir })
    const fetched = await hub.callGuest(sessionId, 'download', { url, maxBytes: options.maxBytes }, { timeoutMs: guestTimeoutFor('download') })
    const saved = await saveDownload({ name: fetched?.name, base64: fetched?.base64, dir, url })
    return { ...saved, url, via: 'panel' }
  }

  router.type = (sessionId, target, text, options = {}) =>
    viaGuest(sessionId, 'type', { ...asTarget(target), text, submit: options.submit }, () => manager.type(sessionId, target, text, options))

  router.fill = (sessionId, target, text) =>
    viaGuest(sessionId, 'fill', { ...asTarget(target), text }, () => manager.fill(sessionId, target, text))

  router.press = (sessionId, key) => viaGuest(sessionId, 'press', { key }, () => manager.press(sessionId, key))

  router.scroll = (sessionId, direction, options = {}) =>
    viaGuest(sessionId, 'scroll', { direction, pixels: options.pixels }, () => manager.scroll(sessionId, direction, options))

  router.hover = (sessionId, target) => viaGuest(sessionId, 'hover', { ...asTarget(target) }, () => manager.hover(sessionId, target))

  router.waitFor = (sessionId, options = {}) =>
    viaGuest(sessionId, 'waitFor', options, () => manager.waitFor(sessionId, options))

  router.readElement = (sessionId, selector, what = 'text', attribute) =>
    viaGuest(sessionId, 'read', { selector, what, attribute }, () => manager.readElement(sessionId, selector, what, attribute))

  router.select = (sessionId, target, value) =>
    viaGuest(sessionId, 'select', { ...asTarget(target), value }, () => manager.select(sessionId, target, value))

  router.check = (sessionId, target, checked = true) =>
    viaGuest(sessionId, 'check', { ...asTarget(target), checked }, () => manager.check(sessionId, target, checked))

  router.evaluate = (sessionId, expression) =>
    viaGuest(sessionId, 'eval', { expression }, () => manager.evaluate(sessionId, expression))

  router.evalJs = (sessionId, expression, options = {}) =>
    viaGuest(sessionId, 'eval', { expression, userGesture: options.awaitPromise !== false }, () => manager.evalJs(sessionId, expression, options))

  router.goBack = (sessionId) => viaGuest(sessionId, 'back', {}, () => manager.goBack(sessionId))
  router.goForward = (sessionId) => viaGuest(sessionId, 'forward', {}, () => manager.goForward(sessionId))
  router.reload = (sessionId) => viaGuest(sessionId, 'reload', {}, () => manager.reload(sessionId))

  /**
   * Screenshots need a shape translation: the panel hands back a data URL, the tool
   * layer expects bytes plus a media type.
   */
  router.screenshot = async (sessionId, options = {}) => {
    if (guestReady(sessionId) !== true) return await manager.screenshot(sessionId, options)
    if (options.selector !== undefined || options.fullPage === true) {
      // The panel captures its whole viewport; a clip is a headless-only trick.
      logger?.debug?.('screenshot selector/fullPage asked for, using the cdp tab')
      return await manager.screenshot(sessionId, options)
    }
    const shot = await hub.callGuest(sessionId, 'screenshot', { format: options.format ?? 'png' }, { timeoutMs: guestTimeoutFor('screenshot') })
    const dataUrl = String(shot?.dataUrl ?? '')
    const comma = dataUrl.indexOf(',')
    if (comma < 0) throw new Error('the panel returned no image data for the screenshot')
    return {
      data: Buffer.from(dataUrl.slice(comma + 1), 'base64'),
      mediaType: dataUrl.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png',
    }
  }

  // ------------------------------------------------------ site authorization
  //
  // The gate lives here, not in the tools, so every call path (single tools,
  // batch steps) passes the same check. It is also deliberately **not** on the
  // raw manager: the human's own clicks in the panel or standalone window must
  // keep working on a revoked site. Revoking removes the AI's permission, not
  // the person's.
  //
  // Two shapes of call:
  //  - explicit URL (`navigate`, `httpFetch`, `download`): judge the target URL;
  //    leaving a revoked page for an allowed site is permitted (navigating away
  //    must not trap the agent on the revoked site);
  //  - reading/interacting with the current page: judge the page the call will
  //    actually hit. The URL comes from what the layer reports (guest `info` via
  //    router.pageInfo, or the CDP tab), never from a cache that could lag a
  //    redirect. With no rules configured this costs nothing.
  const blockedRules = () => {
    const value = typeof getBlockedDomains === 'function' ? getBlockedDomains() : []
    return Array.isArray(value) ? value : []
  }
  const revokedError = (url, rule, action) => {
    const host = hostOfUrl(url) || String(url ?? '')
    const error = new Error(
      `该站点权限已被用户收回：${host} 命中屏蔽规则 ${rule}，AI 不能执行 ${action}。`
        + '请提示用户在浏览器面板「设置 → 站点授权与清理」中重新勾选放行。',
    )
    error.code = 'site-blocked'
    error.site = host
    error.rule = rule
    error.action = action
    return error
  }
  const guardTargetUrl = (url, action) => {
    const rules = blockedRules()
    if (rules.length === 0) return
    if (typeof url !== 'string' || url === '') return
    const rule = matchBlockedRule(url, rules)
    if (rule !== undefined) throw revokedError(url, rule, action)
  }
  const guardCurrentPage = async (sessionId, action) => {
    const rules = blockedRules()
    if (rules.length === 0) return
    let url
    try {
      // Read the URL from the layer that will actually answer the call. Do not
      // go through `router.pageInfo` here: that decorates the surface state, and
      // a discarded internal read must not consume the next `layerChanged` note
      // the real tool answer owes the model.
      const info = guestReady(sessionId) === true
        ? await hub.callGuest(sessionId, 'info', {}, { timeoutMs: guestTimeoutFor('info') })
        : await manager.pageInfo(sessionId)
      if (typeof info?.url === 'string') url = info.url
    } catch {
      /* no page yet or the panel is gone: let the real operation report why */
    }
    if (typeof url !== 'string' || url === '') {
      url = manager.session?.(sessionId)?.url ?? manager.lastUrls?.get?.(sessionId)
    }
    if (typeof url !== 'string' || url === '') return
    const rule = matchBlockedRule(url, rules)
    if (rule !== undefined) throw revokedError(url, rule, action)
  }

  // Explicit-URL calls. `download` without a URL only chooses a directory, so
  // there is nothing to judge and it is left alone. `httpFetch` and `download`
  // execute inside the current page's context (credentials/CORS), so when they
  // do name a URL they are checked against both that target and the current
  // page; `navigate` is checked on its target only, so the agent can always
  // leave a revoked page for an allowed one.
  const urlCall = {
    navigate: (args) => args[1],
    httpFetch: (args) => args[1]?.url,
    download: (args) => args[1]?.url,
  }
  for (const [name, pickUrl] of Object.entries(urlCall)) {
    const original = router[name]
    router[name] = async (...args) => {
      const target = pickUrl(args)
      guardTargetUrl(target, name)
      if (name !== 'navigate' && typeof target === 'string' && target.trim() !== '') {
        await guardCurrentPage(args[0], name)
      }
      return await original(...args)
    }
  }

  // Current-page reads and actions. `click*`/`type*`/`hover*` aliases are all
  // covered (`evaluate` is `evalJs`'s twin), and back/forward/reload count as
  // acting on the current page. `status`, `pageInfo`, `present` and session
  // lifecycle calls stay available so the agent can inspect and leave a revoked
  // page instead of being blind.
  const currentPageCalls = [
    'snapshot', 'click', 'clickSelector', 'clickText', 'clickPoint', 'clickAt',
    'fill', 'type', 'typePoint', 'press', 'hover', 'hoverPoint', 'select', 'check',
    'scroll', 'drag', 'evaluate', 'evalJs', 'readElement', 'screenshot', 'upload',
    'waitFor', 'goBack', 'goForward', 'reload', 'dialog',
  ]
  for (const name of currentPageCalls) {
    if (typeof router[name] !== 'function') continue
    const original = router[name]
    router[name] = async (...args) => {
      await guardCurrentPage(args[0], name)
      return await original(...args)
    }
  }

  return router
}
