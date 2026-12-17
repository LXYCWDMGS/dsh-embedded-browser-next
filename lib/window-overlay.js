/**
 * In-page "ask the human" banner for a page that lives in the standalone,
 * headed browser window.
 *
 * The Sidebar panel already draws a banner above its guest. When the page was
 * promoted to a real OS window the panel is detached and the person is looking
 * at a window that may show any website — so the reminder to log in, scan a QR
 * code or finish a CAPTCHA has to live *inside that page*. This module drives
 * it over CDP:
 *
 *  - a Shadow DOM host isolates the banner from the site's CSS and scripts;
 *  - `Page.addScriptToEvaluateOnNewDocument` re-installs it after SSO/QR
 *    redirects, and a `Runtime.evaluate` renders it in the current document;
 *  - clicks return through a `Runtime.addBinding` function, never `fetch`, so
 *    the site's CSP/CORS cannot silence the answer;
 *  - every way a request can end (done, timeout, cancel, session close, browser
 *    stop) removes the persistent script, the binding, and the current node.
 *
 * Only the headed, non-panel layer is eligible. A session driven by a mounted
 * Sidebar guest already has the panel's own banner and must not get a second
 * copy in its hidden host tab.
 *
 * @module dsh-embedded-browser/window-overlay
 */

/** CDP binding name exposed to the page as `window.__dshEmbeddedHumanDone`. */
export const OVERLAY_BINDING = '__dshEmbeddedHumanDone'

/** DOM id of the fixed host element; the only node this module adds to a page. */
export const OVERLAY_HOST_ID = '__dsh_embedded_human_overlay'

/**
 * Runs inside the inspected page (via `Function#toString`), so it must not
 * reference anything from this module's closure. Kept as a plain function so
 * the exact same installer can be registered for new documents and evaluated
 * in the current one.
 *
 * @param request - `{ id, instruction }` for the outstanding hand-over.
 */
function installOverlay(request) {
  // `Page.addScriptToEvaluateOnNewDocument` runs in every frame of the target.
  // Only the top document should grow a banner; an iframe copy would be clipped
  // to the frame and multiply the buttons for the person.
  try {
    if (window.top !== window) return
  } catch (error) {
    return
  }
  var HOST_ID = '__dsh_embedded_human_overlay'
  var payload = request || {}
  var requestId = String(payload.id === undefined ? '' : payload.id)
  var instructionText = String(payload.instruction === undefined ? '' : payload.instruction)

  function mount() {
    var old = document.getElementById(HOST_ID)
    if (old && old.parentNode) old.parentNode.removeChild(old)
    var root = document.documentElement
    if (!root) {
      if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
        document.addEventListener('DOMContentLoaded', mount, { once: true })
      } else if (typeof setTimeout === 'function') {
        setTimeout(mount, 0)
      }
      return
    }

    var host = document.createElement('div')
    host.id = HOST_ID
    host.setAttribute('data-dsh-human-overlay', '')
    host.setAttribute('data-request-id', requestId)
    host.style.cssText = [
      'all: initial !important',
      'position: fixed !important',
      'top: 12px !important',
      'right: 16px !important',
      'left: auto !important',
      'bottom: auto !important',
      'z-index: 2147483647 !important',
      'display: block !important',
      'width: auto !important',
      'height: auto !important',
      'margin: 0 !important',
      'padding: 0 !important',
      'pointer-events: auto !important',
      'box-sizing: border-box !important',
    ].join(';') + ';'

    // Closed shadow root: site CSS cannot restyle the banner and site scripts
    // cannot reach in to read the human's optional note.
    var shadow
    try {
      shadow = host.attachShadow({ mode: 'closed' })
    } catch (error) {
      shadow = host
    }

    function make(tag, style, text) {
      var el = document.createElement(tag)
      if (style) el.style.cssText = style
      if (text !== undefined && text !== null) el.textContent = String(text)
      return el
    }

    var card = make(
      'div',
      'box-sizing:border-box;width:340px;max-width:calc(100vw - 32px);max-height:calc(100vh - 24px);overflow:auto;'
        + 'padding:12px 14px;border-radius:12px;border:1px solid rgba(255,255,255,.18);background:#111827;color:#f8fafc;'
        + 'box-shadow:0 12px 32px rgba(0,0,0,.45);font:13px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;'
        + 'text-align:left;letter-spacing:normal;',
    )
    card.setAttribute('role', 'dialog')
    card.setAttribute('aria-label', 'AI 请求人工操作')

    var header = make('div', 'display:flex;align-items:center;justify-content:space-between;gap:8px;')
    var title = make('div', 'font:700 13px/1.3 system-ui,-apple-system,"Segoe UI",sans-serif;color:#fbbf24;', 'AI 请求人工操作')
    var toggle = make(
      'button',
      'flex:0 0 auto;width:24px;height:24px;padding:0;border-radius:6px;border:1px solid rgba(255,255,255,.25);'
        + 'background:rgba(255,255,255,.08);color:#f8fafc;cursor:pointer;font:600 15px/1 system-ui,sans-serif;',
      '–',
    )
    toggle.type = 'button'
    toggle.title = '折叠/展开（避免遮挡登录框）'
    toggle.setAttribute('aria-label', '折叠或展开提示条')
    toggle.setAttribute('aria-expanded', 'true')
    header.appendChild(title)
    header.appendChild(toggle)

    var body = make('div', 'display:flex;flex-direction:column;gap:8px;margin-top:8px;')
    var instruction = make(
      'div',
      'white-space:pre-wrap;word-break:break-word;max-height:180px;overflow:auto;color:#f8fafc;'
        + 'font:13px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;',
      instructionText,
    )
    instruction.setAttribute('data-dsh-human-instruction', '')

    var input = make(
      'input',
      'box-sizing:border-box;width:100%;margin:0;border:1px solid #334155;border-radius:6px;background:#0b1220;color:#f8fafc;'
        + 'padding:6px 8px;font:12px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;outline:none;',
    )
    input.type = 'text'
    input.placeholder = '可选附言（告诉 AI 已完成什么）'
    input.setAttribute('aria-label', '可选附言')

    var row = make('div', 'display:flex;align-items:center;gap:8px;')
    var done = make(
      'button',
      'flex:1 1 auto;margin:0;border:none;border-radius:8px;padding:8px 12px;background:#2563eb;color:#ffffff;'
        + 'cursor:pointer;font:600 13px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;',
      '我已完成',
    )
    done.type = 'button'
    row.appendChild(done)

    var status = make('div', 'min-height:14px;color:#94a3b8;font:11px/1.4 system-ui,sans-serif;', '')
    body.appendChild(instruction)
    body.appendChild(input)
    body.appendChild(row)
    body.appendChild(status)
    card.appendChild(header)
    card.appendChild(body)
    shadow.appendChild(card)
    root.appendChild(host)

    var collapsed = false
    var submitted = false
    toggle.addEventListener('click', function () {
      collapsed = !collapsed
      body.style.display = collapsed ? 'none' : 'flex'
      card.style.width = collapsed ? 'auto' : '340px'
      toggle.textContent = collapsed ? '+' : '–'
      toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true')
    })

    function submit() {
      if (submitted) return
      var note = typeof input.value === 'string' ? input.value.trim() : ''
      var message = { requestId: requestId }
      if (note !== '') message.note = note
      var send = window.__dshEmbeddedHumanDone
      if (typeof send !== 'function') {
        status.textContent = '回传通道尚未就绪，请稍后重试'
        status.style.color = '#fca5a5'
        return
      }
      try {
        // A string is what `Runtime.bindingCalled.payload` delivers; the host
        // parses it as JSON. No fetch means no CSP/CORS involvement.
        send(JSON.stringify(message))
        submitted = true
        done.disabled = true
        done.style.opacity = '0.65'
        done.style.cursor = 'default'
        done.textContent = '已提交…'
        status.textContent = '已收到，等待 AI 继续'
        status.style.color = '#86efac'
      } catch (error) {
        status.textContent = '提交失败，请再点一次'
        status.style.color = '#fca5a5'
      }
    }
    done.addEventListener('click', submit)
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault()
        submit()
      }
    })
  }

  mount()
}

/** JSON that is also safe to drop inside a JavaScript expression. */
function safeLiteral(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

/**
 * Source registered with `Page.addScriptToEvaluateOnNewDocument` and evaluated
 * in the current document: installs the banner for this one request.
 *
 * @param request - `{ id, instruction }`.
 * @returns self-contained JavaScript expression.
 */
export function buildOverlayScript(request) {
  const payload = {
    id: String(request?.id ?? ''),
    instruction: String(request?.instruction ?? ''),
  }
  return `(${installOverlay.toString()})(${safeLiteral(payload)});`
}

/**
 * Source evaluated in the page when the request ends: removes the host node
 * (the shadow root and everything inside it) from whatever document is current.
 *
 * @returns self-contained JavaScript expression.
 */
export function buildOverlayTeardownScript() {
  return `(function () { try { var host = document.getElementById(${safeLiteral(OVERLAY_HOST_ID)}); if (host && host.parentNode) host.parentNode.removeChild(host); } catch (error) {} })();`
}

function messageOf(error) {
  return String(error?.message ?? error)
}

/**
 * Owns the in-page banner of every headed, non-panel session that has a pending
 * human request. All mutating operations run through one promise chain: a user
 * clicking a link (navigation, re-install) while a request is superseded or
 * cancelled must never leave an old script registered after a newer clear.
 */
export class WindowOverlay {
  /**
   * @param options - manager (BrowserManager), human (HumanBroker), hub
   *   (guestAvailability is the panel check), logger, timeout overrides.
   */
  constructor({ manager, human, hub, logger, timeoutMs = 3_000 } = {}) {
    this.manager = manager
    this.human = human
    this.hub = hub
    this.logger = logger
    this.timeoutMs = timeoutMs
    /** sessionId -> { requestId, page, identifier, offBinding, bindingAdded } */
    this.entries = new Map()
    this.tail = Promise.resolve()
  }

  /** Serialize every show/clear so stale injections cannot outlive a clear. */
  enqueue(task) {
    const run = this.tail.then(task, task)
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * Whether this session's page lives in the standalone headed window rather
   * than a mounted Sidebar guest.
   *
   * @param sessionId - the session to classify.
   */
  eligible(sessionId) {
    if (this.manager?.mode !== 'headed') return false
    if (typeof this.hub?.guestAvailable === 'function' && this.hub.guestAvailable(sessionId) === true) return false
    return true
  }

  /** Whether an overlay is currently installed for a session (diagnostics/tests). */
  has(sessionId) {
    return this.entries.has(sessionId)
  }

  /**
   * Show the banner for one human request. No-op (false) for a panel-driven or
   * headless session, a stale request id, or a session with no page.
   *
   * @param sessionId - the waiting session.
   * @param request - the broker's projected request (`{ id, instruction }`).
   * @returns whether the banner was installed.
   */
  show(sessionId, request) {
    return this.enqueue(() => this.showNow(sessionId, request))
  }

  async showNow(sessionId, request) {
    if (typeof sessionId !== 'string' || sessionId === '' || request?.id === undefined) return false
    if (this.eligible(sessionId) !== true) return false
    // A request can be answered or superseded before this task reaches the
    // front of the queue. Injecting it then would show a ghost button that
    // settles nothing, so re-check the broker at execution time.
    const current = this.human?.snapshot?.(sessionId)
    if (current === undefined || String(current.id) !== String(request.id)) return false
    if (this.entries.has(sessionId) === true) await this.clearNow(sessionId)

    let record = typeof this.manager.session === 'function' ? this.manager.session(sessionId) : undefined
    if ((record === undefined || record === null) && typeof this.manager.ensureSession === 'function') {
      try {
        record = await this.manager.ensureSession(sessionId)
      } catch (error) {
        this.logger?.debug?.(`window overlay: no page for ${sessionId}: ${messageOf(error)}`)
      }
    }
    const page = record?.page
    if (page === undefined || page === null) return false

    const entry = { sessionId, requestId: String(request.id), page, identifier: undefined, offBinding: undefined, bindingAdded: false }
    if (typeof page.on === 'function') {
      entry.offBinding = page.on('Runtime.bindingCalled', (params) => {
        void this.handleBinding(sessionId, entry, params)
      })
    }
    try {
      await page.send('Runtime.addBinding', { name: OVERLAY_BINDING }, this.timeoutMs)
      entry.bindingAdded = true
    } catch (error) {
      try {
        entry.offBinding?.()
      } catch {
        /* listener already gone */
      }
      this.logger?.debug?.(`window overlay: addBinding failed for ${sessionId}: ${messageOf(error)}`)
      return false
    }
    // The request may have been answered/cancelled while addBinding was in
    // flight; the queued clear will find no map entry yet, so release the binding
    // we just added ourselves rather than leave it on the target.
    const live = this.human?.snapshot?.(sessionId)
    if (live === undefined || String(live.id) !== String(request.id)) {
      try {
        entry.offBinding?.()
      } catch {
        /* already detached */
      }
      try {
        await page.send('Runtime.removeBinding', { name: OVERLAY_BINDING }, this.timeoutMs)
      } catch {
        /* target went away with the request */
      }
      return false
    }

    // Registered before the addScript await so the binding handler can tell
    // "this entry is live" from "this is a stale event for a replaced entry".
    this.entries.set(sessionId, entry)
    const script = buildOverlayScript({ id: request.id, instruction: request.instruction })
    try {
      const registered = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: script }, this.timeoutMs)
      if (typeof registered?.identifier === 'string') entry.identifier = registered.identifier
      await page.send(
        'Runtime.evaluate',
        { expression: script, returnByValue: true, awaitPromise: false },
        this.timeoutMs,
      )
      this.logger?.debug?.(`window overlay shown sid=${sessionId.slice(-6)} request=${request.id}`)
      return true
    } catch (error) {
      this.logger?.debug?.(`window overlay: injection failed for ${sessionId}: ${messageOf(error)}`)
      await this.clearNow(sessionId, { requestId: entry.requestId })
      return false
    }
  }

  /**
   * Handle a click inside the injected banner (or any page script calling the
   * binding). Only the live entry's id is accepted; everything else is ignored.
   */
  async handleBinding(sessionId, entry, params) {
    if (params?.name !== OVERLAY_BINDING) return
    if (this.entries.get(sessionId) !== entry) return
    let payload
    try {
      payload = JSON.parse(String(params.payload ?? '{}'))
    } catch {
      payload = {}
    }
    if (payload === null || typeof payload !== 'object') payload = {}
    // Only our own installer sends a request id, and it always sends one. A
    // missing/malformed payload must never fall back to the live id — that
    // would let any page script call the binding with junk and settle the
    // human's request without them touching the banner.
    if (payload.requestId === undefined || payload.requestId === null) return
    if (String(payload.requestId) !== entry.requestId) return
    const extra = {}
    if (typeof payload.note === 'string' && payload.note.trim() !== '') extra.reply = payload.note.trim()
    const settled = this.human?.done?.(entry.requestId, extra) === true
    if (settled !== true) return
    this.logger?.debug?.(`window overlay done sid=${sessionId.slice(-6)} request=${entry.requestId}`)
    // The index wiring also clears on the `human-done` event; this call covers
    // standalone use and is harmless when both run (the second sees no entry).
    await this.clear(sessionId, { requestId: entry.requestId })
  }

  /**
   * Remove the banner and its CDP registrations. Passing `requestId` protects a
   * newer request from a late done/timeout/cancel event belonging to an older one.
   *
   * @param sessionId - the session whose banner should go.
   * @param options - optional `requestId` to match.
   * @returns whether an entry was actually removed.
   */
  clear(sessionId, { requestId } = {}) {
    return this.enqueue(() => this.clearNow(sessionId, { requestId }))
  }

  async clearNow(sessionId, { requestId } = {}) {
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return false
    if (requestId !== undefined && String(entry.requestId) !== String(requestId)) return false
    this.entries.delete(sessionId)
    try {
      entry.offBinding?.()
    } catch {
      /* already detached */
    }
    const page = entry.page
    if (page === undefined || page === null) return true
    // Teardown first while the document is still alive, then stop re-installing
    // on future documents, then remove the binding from this target.
    try {
      await page.send(
        'Runtime.evaluate',
        { expression: buildOverlayTeardownScript(), returnByValue: true, awaitPromise: false },
        this.timeoutMs,
      )
    } catch {
      /* page/browser already gone: nothing left to paint over */
    }
    if (typeof entry.identifier === 'string' && entry.identifier !== '') {
      try {
        await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: entry.identifier }, this.timeoutMs)
      } catch {
        /* target closed with the browser */
      }
    }
    if (entry.bindingAdded === true) {
      try {
        await page.send('Runtime.removeBinding', { name: OVERLAY_BINDING }, this.timeoutMs)
      } catch {
        /* target closed with the browser */
      }
    }
    return true
  }

  /**
   * Remove every banner (browser stop, plugin unload). Runs as one queued task
   * so a show enqueued concurrently cannot slip in between two per-session clears.
   */
  clearAll() {
    return this.enqueue(async () => {
      let removed = false
      for (const sessionId of [...this.entries.keys()]) {
        try {
          if (await this.clearNow(sessionId)) removed = true
        } catch {
          /* one dead target must not keep the rest mounted */
        }
      }
      return removed
    })
  }
}

/**
 * Convenience constructor mirroring the other modules' factory naming.
 *
 * @param options - see {@link WindowOverlay}.
 * @returns a WindowOverlay instance.
 */
export function createWindowOverlay(options = {}) {
  return new WindowOverlay(options)
}
