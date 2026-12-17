/**
 * dsh-embedded-browser — browser half.
 *
 * One Chrome lives on the DSH host and **every DSH session owns one tab in it**.
 * This half puts that tab in the Web UI as an **on-demand right-Sidebar tab**:
 *
 * - `ctx.sidebarRightTabs` declares the page type (`kind` {@link TAB_KIND}, id
 *   {@link TAB_ID}), and the keyed `sidebar.right.pane.tab` /
 *   `sidebar.right.pane.tab.title` seats draw its body and chip. Registering a
 *   type is not opening one — no session shows a 浏览器 tab until it actually
 *   has a browser, which is what keeps the surface out of everybody else's way.
 * - The body is the live picture of *this* session's tab, with the human's
 *   mouse, wheel, keyboard and IME replayed into the very CDP target the AI
 *   drives, plus the hand-over banner `browser_embedded_ask_human` waits on. The
 *   slot entry is session-scoped, so the component always knows which tab it
 *   shows, and its mount/unmount lifetime *is* the focus protocol (mount asks
 *   the host to put this tab in front and stream it at full rate, unmount gives
 *   it back — unmount never closes the tab).
 * - {@link watchSessions} opens that tab by itself the moment the session has a
 *   browser, or a human request lands in a session whose tab is closed. It is
 *   the only reason a tab ever appears: nothing is pinned per session any more.
 *
 * Plain JavaScript on purpose: the module loader factory must not depend on a
 * build step or on npm packages beyond React, which the host provides.
 */

window.__ModuleLoader__.load({
  id: 'dsh-embedded-browser-next',
  factory: (require) => {
    const React = require('react')
    const { useCallback, useEffect, useRef, useState } = React
    const h = React.createElement

    /** Tab type identity: the `id` both keyed seats (body, title) register under. */
    const TAB_ID = 'dsh-embedded-browser/panel'
    /** Page kind the type opens; `sidebarRight.openTabIn(session, TAB_KIND)` names it. */
    const TAB_KIND = 'embedded-browser'
    /**
     * The DSH conversation currently on screen, as last seen by the tab watcher.
     *
     * A panel needs this because "am I visible" cannot answer "is somebody looking
     * at me": collapsing the Sidebar and switching to another conversation both
     * report `tab.visible === false`, yet they mean opposite things for residency.
     * Collapsing keeps the person in this conversation (the browser should stay
     * warm); switching takes them away (the idle clock should start).
     *
     * The watcher already resolves this question once per tick for its own reasons,
     * so it publishes the answer here instead of every panel asking separately.
     */
    let currentDshSession = ''
    /** Every route this plugin owns; all same-origin, all cookie-authenticated. */
    const BASE = '/api/dsh-embedded-browser'

    /**
     * [dsh-rc5 fix] Resolve the live channel against the host's real HTTP origin.
     *
     * The desktop shell serves this page from its own custom scheme: `location`
     * there is `dsh-app://app/`, so `window.location.host` is the literal string
     * `app` and a hand-built `ws://app/...` dials a host that does not exist —
     * close code 1006, and **nothing at all in the host log**. HTTP still works
     * because the custom protocol forwards it; WebSocket cannot.
     *
     * The shell therefore publishes the owning Host's HTTP origin as
     * `globalThis.__DSH_TRANSPORT__.streamBaseUrl`, which is exactly what the
     * official `@deepseek-ai/dsh-client-connection` carrier uses. Fall back to
     * `document.baseURI` (plain web host) and finally to `location.href`.
     */
    /**
     * [dsh-rc5 fix] Every origin that could own this host's live channel, best first.
     *
     * The order is not cosmetic. The desktop shell serves this page from a custom
     * scheme (`dsh-app://app/`), so anything derived from `location` is dead on
     * arrival — and hard-coding one source is exactly what made this break again on
     * the next shell change. The origin the host itself answered on wins; the
     * transport hint, the document base and the page origin follow as fallbacks, and
     * the dialer rotates through them, so a future carrier change self-heals.
     */
    function streamCandidates(advertised) {
      const values = []
      const add = (value) => {
        if (typeof value !== 'string' || value === '') return
        let parsed
        try {
          parsed = new URL(value)
        } catch {
          return
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return
        if (values.some((entry) => entry.origin === parsed.origin)) return
        values.push(parsed)
      }
      add(advertised)
      add(typeof globalThis === 'undefined' ? undefined : globalThis.__DSH_TRANSPORT__?.streamBaseUrl)
      add(typeof document === 'undefined' ? undefined : document.baseURI)
      add(typeof window === 'undefined' ? undefined : window.location.href)
      return values
    }

    /** The live channel URL for one session, resolved against `base`. */
    function streamUrl(sessionId, base) {
      // `native=1` tells the host up front that this panel paints itself, so the
      // welcome handshake skips the headless seed screenshot instead of capturing
      // one for a canvas that never exists.
      const url = new URL(
        `${STREAM_PATH}?session=${encodeURIComponent(sessionId)}${NATIVE_VIEW === true ? '&native=1' : ''}`,
        base,
      )
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      return url.toString()
    }

    /**
     * [diagnostics] Report one panel step to the host so it lands in the trace file.
     * Never throws: a diagnostic must not be able to break the panel.
     */
    function trace(stage, extra) {
      try {
        const query = new URLSearchParams({ stage, ...extra }).toString()
        void fetch(`${BASE}/debug?${query}`, { cache: 'no-store' }).catch(() => {})
      } catch {
        /* diagnostics only */
      }
    }
    const STREAM_PATH = `${BASE}/stream`
    const MJPEG_PATH = `${BASE}/mjpeg`
    const STATE_PATH = `${BASE}/state`
    const SESSIONS_PATH = `${BASE}/sessions`
    const OPEN_PATH = `${BASE}/open`
    const CLOSE_PATH = `${BASE}/close`
    const DONE_PATH = `${BASE}/human-done`
    const SETTINGS_PATH = `${BASE}/settings`
    /** Ask the host to free idle native panels right now. */
    const RECLAIM_NOW_PATH = `${BASE}/reclaim-now`
    /** Site authorization + cookie/storage cleanup endpoints. */
    const SITES_PATH = `${BASE}/sites`
    const SITE_POLICY_PATH = `${SITES_PATH}/policy`
    const SITE_CLEAR_PATH = `${SITES_PATH}/clear`
    const OPEN_EXTERNAL_PATH = `${BASE}/open-external`
    const OPEN_WINDOW_PATH = `${BASE}/open-window`
    const RESTORE_PANEL_PATH = `${BASE}/restore-panel`
    /** Session state poll, used only while the websocket is not live. */
    const STATE_POLL_MS = 2000
    /**
     * 主画面走 Electron 的 `<webview>`（原生渲染），而不是 MJPEG 像素流。
     *
     * 一条硬约束决定了这里必须用 `document.createElement` 手工建元素：**不能让
     * React 渲染 `<webview>`**。第一版那样做过，结果是整个面板空白、连工具栏都
     * 没了——渲染阶段就抛了。手工建的元素最坏只是自己消失。
     *
     * `<webview>` 也不是随便就能挂的：宿主窗口虽然开了 `webviewTag`，但主进程的
     * `will-attach-webview` 只放行「持有租约、`src=about:blank#<lease>`、partition
     * 等于租约给出的那个」的附加请求。所以必须先从 `dshDesktop.browser.acquire`
     * 拿到租约，再用那个 partition 和那个 src 造元素。
     */
    const NATIVE_VIEW = true
    /**
     * Scale the guest down so a desktop-width site fits the panel.
     *
     * Measured behaviour of the sites people actually use here: GitHub reflows to
     * any width (its content is a fixed-width column, centred), but Bilibili, Taobao
     * and Bing ship a *desktop* layout with a minimum width around 1000–1200 px and
     * do not fall back to their mobile layout just because the viewport got narrow.
     * In a ~780 px panel that means the right-hand side is simply cut off.
     *
     * Setting a zoom factor renders the same CSS viewport into fewer physical
     * pixels, so the whole layout fits — text gets smaller, nothing is lost, and
     * because the guest is native, input keeps landing where it looks like it lands.
     */
    const FIT_WIDTH = true
    /**
     * What counts as "something a person can operate". Shared by the inventory and
     * by click-by-label, so the two can never disagree about what is clickable.
     *
     * `lib/browser.js` carries the same string for the headless tab. This file is a
     * plain browser script (no build step), so the two cannot import one another;
     * `test/click-text.test.mjs` compares them, and changing one side alone turns
     * the suite red. That guard exists because the copies had already drifted:
     * `[onclick]` and `[role=menuitem]` were missing here, so the same label
     * resolved headless and vanished in the panel.
     */
    const GUEST_INTERACTIVE =
      'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[contenteditable=""],[contenteditable=true],[onclick]'
    // #region click-text-probe
    const CLICK_TEXT_PROBE = `(() => {
      const INTERACTIVE = __INTERACTIVE__;
      const want = __WANT__;
      const needle = __NEEDLE__;
      const norm = (value) => String(value == null ? '' : value).replace(/\\s+/g, ' ').trim();
      const labelOf = (el) => norm(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.innerText || el.textContent || '');
      const shown = (el) => {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return !(rect.width === 0 && rect.height === 0);
      };
      const cssOf = (el) => {
        if (el.id) return '#' + CSS.escape(el.id);
        const parts = [];
        let at = el;
        while (at && at.nodeType === 1 && parts.length < 6) {
          if (at.id) { parts.unshift('#' + CSS.escape(at.id)); break; }
          let part = at.tagName.toLowerCase();
          const parent = at.parentElement;
          if (parent) part += ':nth-child(' + ([].indexOf.call(parent.children, at) + 1) + ')';
          parts.unshift(part);
          at = parent;
        }
        return parts.join(' > ');
      };
      const describe = (el) => ({ tag: el.tagName.toLowerCase(), label: labelOf(el).slice(0, 60), selector: cssOf(el) });
      // A wrapper's innerText is the same string as the button's, so without this
      // every button inside a div would come back "ambiguous" — wrapper and button
      // both counted. Keep the innermost, drop every ancestor of a kept one.
      const innermost = (list) => list.filter((el) => !list.some((other) => other !== el && el.contains(other)));
      const narrow = (list) => {
        const labelled = list.map((el) => ({ el: el, label: labelOf(el).toLowerCase() }));
        const exact = labelled.filter((one) => one.label === needle);
        const pool = exact.length > 0 ? exact : labelled.filter((one) => one.label.indexOf(needle) !== -1);
        return pool.map((one) => one.el);
      };
      const looksClickable = (el) => {
        if (el.closest('a[href],button,label,summary,[role=button],[role=link],[role=tab],[role=menuitem],[onclick],[tabindex]') !== null) return true;
        return getComputedStyle(el).cursor === 'pointer';
      };
      const answer = (match, el, pool) => {
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const rect = el.getBoundingClientRect();
        const out = {
          ok: true,
          match: match,
          tag: el.tagName.toLowerCase(),
          label: labelOf(el).slice(0, 80),
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          matches: pool.length,
        };
        if (pool.length > 1) {
          out.ambiguous = true;
          out.candidates = pool.slice(0, 5).map(describe);
        }
        return JSON.stringify(out);
      };
      const semantic = [];
      for (const node of document.querySelectorAll(INTERACTIVE)) if (shown(node)) semantic.push(node);
      let pool = narrow(innermost(semantic));
      if (pool.length > 0) return answer('semantic', pool[0], pool);
      // textContent is cheap; only the survivors pay for a layout read.
      const loose = [];
      for (const node of document.querySelectorAll('body *')) {
        const tag = node.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') continue;
        if (String(node.textContent || '').toLowerCase().indexOf(needle) === -1) continue;
        if (labelOf(node) === '') continue;
        if (!shown(node)) continue;
        // Past this many candidates the page is not answering a text search; a
        // selector is. Capping keeps the scan bounded instead of quadratic.
        if (loose.length >= 800) break;
        loose.push(node);
      }
      pool = narrow(innermost(loose));
      const clickable = pool.filter(looksClickable);
      if (clickable.length > 0) return answer('fallback', clickable[0], clickable);
      if (pool.length > 0) {
        const where = pool.slice(0, 3).map((el) => { const one = describe(el); return one.tag + ' ' + one.selector; }).join(', ');
        return JSON.stringify({
          ok: false,
          match: 'fallback',
          reason: 'no clickable element matching ' + JSON.stringify(want) + ' — the page shows ' + pool.length + ' matching text(s) (' + where + ') but none of them looks clickable; pass selector or x/y instead',
          candidates: pool.slice(0, 5).map(describe),
        });
      }
      return JSON.stringify({
        ok: false,
        match: 'none',
        reason: 'no clickable element matching ' + JSON.stringify(want) + ' — nothing visible on this page contains that text; call browser_embedded_snapshot to see what is there',
      });
    })()`
    // #endregion click-text-probe
    /**
     * Build a page inventory inside the guest, for the agent.
     *
     * Every listed node is stamped with `data-deb-index` so a later action can find it
     * again by position; `loc` is the handle that survives a renumbering. `__LIMIT__`
     * and `__TEXT__` are substituted per call — an unbounded inventory of a heavy
     * page is an unbounded prompt.
     *
     * `total` counts everything visible, not just what fits under `__LIMIT__`, so the
     * tool layer can say "15 of 200" instead of quietly looking at a truncated page.
     */
    const GUEST_SNAPSHOT_JS = `(() => {
      const interactive = ${JSON.stringify(GUEST_INTERACTIVE)}
      for (const node of document.querySelectorAll('[data-deb-index]')) node.removeAttribute('data-deb-index')
      // Collect first, decide later. An index is only stamped on a node that is
      // actually going out, or clicking index N could land on an element the
      // caller never saw.
      const candidates = []
      for (const node of document.querySelectorAll(interactive)) {
        const rect = node.getBoundingClientRect()
        const style = getComputedStyle(node)
        if (style.display === 'none' || style.visibility === 'hidden') continue
        if (rect.width === 0 && rect.height === 0) continue
        candidates.push({ node, rect })
      }
      const total = candidates.length
      /**
       * What is on screen goes first, but only when the list will be cut: a page
       * that fits reads better in document order, and reordering it would move
       * every number for nothing.
       */
      const view = { left: 0, top: 0, right: innerWidth, bottom: innerHeight }
      const onScreen = (rect) =>
        rect.bottom > view.top && rect.top < view.bottom && rect.right > view.left && rect.left < view.right
      const requested = __LIMIT__
      const limit = requested > 0 ? requested : Math.min(__CAP__, Math.max(__FLOOR__, total))
      const start = Math.min(Math.max(0, __OFFSET__), total)
      // Document order, always. Paging is a contract — "these, and no others, once" —
      // and promoting the on-screen run breaks it: page 1 ended at below-1 while
      // page 2 began at below-4, so below-2 and below-3 were never listed at all
      // (measured on this panel). Being on screen is reported per entry instead,
      // which guides the caller without moving anything.
      const ordered = candidates
      const picked = []
      let used = 0
      for (let order = start; order < ordered.length && picked.length < limit; order += 1) {
        const node = ordered[order].node
        const label = String(
          node.getAttribute('aria-label') ||
            node.getAttribute('placeholder') ||
            node.getAttribute('title') ||
            node.innerText ||
            node.textContent ||
            '',
        ).replace(/\\s+/g, ' ').trim().slice(0, 80)
        const href = node.getAttribute('href')
        const id = node.getAttribute('id')
        /**
         * A bounded selector for the node, used only when a click's index marker
         * has died with the DOM node (a framework re-render). id and href are the
         * stable cases; everything else falls back to a short :nth-child path,
         * which still finds the same node in a structurally unchanged page.
         */
        const cssPath = (el) => {
          if (el.id) return '#' + CSS.escape(el.id)
          const parts = []
          let at = el
          while (at && at.nodeType === 1 && parts.length < 8) {
            if (at.id) { parts.unshift('#' + CSS.escape(at.id)); break }
            let part = at.tagName.toLowerCase()
            const parent = at.parentElement
            if (parent) part += ':nth-child(' + ([...parent.children].indexOf(at) + 1) + ')'
            parts.unshift(part)
            at = parent
          }
          return parts.join(' > ')
        }
        const loc = href !== null && node.tagName === 'A' ? 'href:' + href : id !== null ? 'css:#' + CSS.escape(id) : 'css:' + cssPath(node)
        /**
         * A short handle a later call can reuse once this snapshot's index has been
         * renumbered. Only authored attributes qualify; anything positional dies on
         * the next re-render. Same rule as lib/snapshot-hints.js.
         */
        const stableSelector = (el) => {
          const candidates = []
          if (el.id) candidates.push('#' + CSS.escape(el.id))
          const testId = el.getAttribute('data-testid')
          if (testId) candidates.push('[data-testid="' + String(testId).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"') + '"]')
          const name = el.getAttribute('name')
          if (name) candidates.push('[name="' + String(name).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"') + '"]')
          for (const candidate of candidates) if (candidate.length <= 40) return candidate
          return undefined
        }
        // The character budget is the real ceiling: 240 elements of prose is a
        // context dump, not a page read. loc is a handle the renderer never
        // shows, so it must not eat into the visible budget.
        const cost = label.length + 40
        // The character budget is the real ceiling: 240 elements of prose is a
        // context dump, not a page read. One element always goes out, so a single
        // enormous label cannot produce an empty list.
        if (picked.length > 0 && used + cost > __BUDGET__) break
        used += cost
        picked.push({
          node,
          loc,
          tag: node.tagName.toLowerCase(),
          type: node.getAttribute('type') || undefined,
          label,
          selector: stableSelector(node),
          value: node.value === undefined ? '' : String(node.value).slice(0, 60),
          disabled: node.disabled === true,
          onScreen: onScreen(ordered[order].rect) === true ? true : undefined,
        })
      }
      const elements = picked.map((entry, index) => {
        entry.node.setAttribute('data-deb-index', String(index))
        return {
          index,
          loc: entry.loc,
          tag: entry.tag,
          type: entry.type,
          label: entry.label,
          selector: entry.selector,
          value: entry.value,
          disabled: entry.disabled,
          onScreen: entry.onScreen,
        }
      })
      // What a later click needs to re-find an entry whose marker died with the
      // DOM node. Kept on the page because that is where the lookup happens.
      globalThis.__debRefs = elements.map((entry) => ({ loc: entry.loc, tag: entry.tag, label: entry.label }))
      const body = document.body
      const text = body ? String(body.innerText || '').replace(/\\n{3,}/g, '\\n\\n').slice(0, __TEXT__) : ''
      // Frames are reported even though their contents are not. "There is a dialog
      // here and you cannot see into it" is the difference between an agent that
      // clicks the right spot and one that reports clicking is impossible: a
      // cross-origin frame is a hard wall for this document, but real input at
      // these coordinates goes through to whatever renderer owns the point.
      const frames = []
      for (const node of document.querySelectorAll('iframe,frame')) {
        const rect = node.getBoundingClientRect()
        const style = getComputedStyle(node)
        if (style.display === 'none' || style.visibility === 'hidden') continue
        if (rect.width === 0 && rect.height === 0) continue
        if (frames.length >= 12) break
        let src = ''
        try { src = String(node.src || node.getAttribute('src') || '').slice(0, 200) } catch { src = '' }
        let origin = ''
        try { origin = src === '' ? '' : new URL(src, location.href).origin } catch { origin = '' }
        let readable = false
        try {
          // 已设 src 但导航还没提交时，frame 里仍是初始的 about:blank：同源、可读、
          // 但什么都没装。要求「真文档」才不会在加载窗口里说「可读」。
          const doc = node.contentDocument
          readable = Boolean(doc && doc.body && !/^about:/.test(String((doc.location && doc.location.href) || '')))
        } catch { readable = false }
        frames.push({
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          w: Math.round(rect.width),
          h: Math.round(rect.height),
          origin: origin === '' ? undefined : origin === location.origin ? 'same' : origin,
          readable,
          src: src === '' ? undefined : src,
        })
      }
      return { url: location.href, title: document.title, collapsed: innerWidth <= 0 || innerHeight <= 0, elements, text, total, offset: start, more: start + elements.length < total, frames }
    })()`
    /**
     * Make download links work inside the guest.
     *
     * The host calls `event.preventDefault()` on every `will-download` for this
     * partition, so a download link is silently inert — measured, not guessed. The
     * page is the only side that can fetch with the site's cookies, so it fetches the
     * bytes itself and parks them in a queue the panel drains. `dom-ready` fires for
     * every document, which is what re-arms this after each navigation.
     */
    const DOWNLOAD_HOOK_JS = `(() => {
      if (window.__debDownloadHooked === true) return 'already'
      window.__debDownloadHooked = true
      window.__debDownloadQueue = []
      const ceiling = 32 * 1024 * 1024
      const toBase64 = (bytes) => {
        let binary = ''
        for (let index = 0; index < bytes.length; index += 32768) {
          binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 32768))
        }
        return btoa(binary)
      }
      // One signal per queued item; the panel listens on the guest's console
      // instead of calling executeJavaScript once a second forever.
      const notify = () => {
        try {
          if (typeof console !== 'undefined' && typeof console.info === 'function') console.info('__DEB_DL_READY__')
        } catch {}
      }
      const enqueue = (item) => {
        window.__debDownloadQueue.push(item)
        notify()
      }
      document.addEventListener('click', (event) => {
        const origin = event.target
        const link = origin !== null && typeof origin.closest === 'function' ? origin.closest('a[download]') : null
        if (link === null) return
        event.preventDefault()
        event.stopPropagation()
        const url = link.href
        const label = link.getAttribute('download') || ''
        ;(async () => {
          try {
            const response = await fetch(url, { credentials: 'include' })
            if (response.ok !== true) {
              enqueue({ state: 'error', reason: 'HTTP ' + response.status })
              return
            }
            const blob = await response.blob()
            if (blob.size > ceiling) {
              enqueue({ state: 'error', reason: '文件超过 32MB 上限' })
              return
            }
            const bytes = new Uint8Array(await blob.arrayBuffer())
            enqueue({
              state: 'ready',
              name: label,
              type: blob.type || '',
              size: bytes.length,
              base64: toBase64(bytes),
            })
          } catch (error) {
            enqueue({ state: 'error', reason: String((error && error.message) || error) })
          }
        })()
      }, true)
      return 'fresh'
    })()`
    /** Page metadata plus a coarse bot-check signal, in the shape the tool layer expects. */
    const GUEST_PAGE_INFO_JS = `(() => {
      const frames = [...document.querySelectorAll('iframe')].map((f) => String(f.src || ''))
      const captcha =
        frames.some((src) => /recaptcha|hcaptcha|turnstile|geetest|captcha/i.test(src)) ||
        document.querySelector('[class*=captcha],[id*=captcha],[class*=verify]') !== null
      return {
        url: location.href,
        title: document.title,
        readyState: document.readyState,
        viewport: { width: innerWidth, height: innerHeight },
        scroll: { x: Math.round(scrollX), y: Math.round(scrollY), height: Math.round(document.documentElement.scrollHeight) },
        humanCheck: { detected: captcha, kind: captcha ? 'captcha-fingerprint' : null },
      }
    })()`
    /**
     * Key names, in the vocabulary `sendInputEvent` actually accepts.
     *
     * The tool description tells the agent "ArrowUp/Down/Left/Right", but Electron's
     * accelerator table spells those `Up`/`Down`/`Left`/`Right`; handing it
     * `ArrowDown` produced an event with an unknown key code and the page never moved.
     */
    const GUEST_KEYS = {
      arrowup: 'Up',
      arrowdown: 'Down',
      arrowleft: 'Left',
      arrowright: 'Right',
      up: 'Up',
      down: 'Down',
      left: 'Left',
      right: 'Right',
      enter: 'Enter',
      return: 'Return',
      esc: 'Escape',
      escape: 'Escape',
      space: 'Space',
      spacebar: 'Space',
      tab: 'Tab',
      backspace: 'Backspace',
      back: 'Backspace',
      delete: 'Delete',
      del: 'Delete',
      home: 'Home',
      end: 'End',
      pageup: 'PageUp',
      pagedown: 'PageDown',
      insert: 'Insert',
    }
    /** Reconnect backoff, so a host restart does not become a request storm. */
    const RECONNECT_BASE_MS = 800
    const RECONNECT_MAX_MS = 15000
    /**
     * Auto-open poll. Deliberately unhurried: the only thing it is waiting for
     * is "this session just got a browser", and nobody is staring at the Sidebar
     * waiting for it. Every tick is one more request on an origin whose
     * connections are already scarce — the live tab holds a WebSocket, and on
     * HTTP/1.1 a browser allows about six per origin shared by every tab, which
     * streaming plugins each sit on (see references/PITFALLS.md #18).
     */
    const REVEAL_POLL_MS = 5000
    /** Auto-open poll while the document is hidden: nothing is being watched. */
    const REVEAL_IDLE_POLL_MS = 20000
    /** The chip's hand-over dot is decoration: a slow poll is enough. */
    const TITLE_POLL_MS = 5000

    /**
     * One shared `/sessions` subscription for the whole panel.
     *
     * The tab chip and the auto-open watcher used to poll the same endpoint on
     * their own timers; every mounted chip added another request per tick. They
     * now share one timer, one in-flight request and the last payload, and the
     * timer slows to REVEAL_IDLE_POLL_MS while the document is hidden.
     */
    const SESSION_SUBSCRIBERS = new Set()
    let sessionPayload
    let sessionTimer
    let sessionInFlight = false
    let sessionRequestedAgain = false

    function sessionPollDelay() {
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
      return hidden ? REVEAL_IDLE_POLL_MS : REVEAL_POLL_MS
    }

    function scheduleSessionPoll() {
      if (sessionTimer !== undefined || SESSION_SUBSCRIBERS.size === 0) return
      sessionTimer = setTimeout(() => {
        sessionTimer = undefined
        void pollSessions()
      }, sessionPollDelay())
    }

    async function pollSessions() {
      if (SESSION_SUBSCRIBERS.size === 0) return
      if (sessionInFlight === true) {
        sessionRequestedAgain = true
        return
      }
      sessionInFlight = true
      let payload
      try {
        payload = await requestJson(SESSIONS_PATH)
        sessionPayload = payload
      } catch {
        /* the GUI may be reloading; the next tick recovers */
      } finally {
        sessionInFlight = false
      }
      if (payload !== undefined) {
        for (const listener of [...SESSION_SUBSCRIBERS]) {
          try {
            listener(payload)
          } catch (error) {
            console.warn('[dsh-embedded-browser] session subscriber failed:', error)
          }
        }
      }
      if (sessionRequestedAgain === true) {
        sessionRequestedAgain = false
        void pollSessions()
        return
      }
      scheduleSessionPoll()
    }

    function subscribeSessions(listener) {
      SESSION_SUBSCRIBERS.add(listener)
      if (sessionPayload !== undefined) {
        try {
          listener(sessionPayload)
        } catch {
          /* a cosmetic badge must not break the shared source */
        }
      }
      if (SESSION_SUBSCRIBERS.size === 1) void pollSessions()
      return () => {
        SESSION_SUBSCRIBERS.delete(listener)
        if (SESSION_SUBSCRIBERS.size === 0 && sessionTimer !== undefined) {
          clearTimeout(sessionTimer)
          sessionTimer = undefined
        }
      }
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (SESSION_SUBSCRIBERS.size === 0) return
        if (typeof document.visibilityState === 'string' && document.visibilityState === 'hidden') return
        // Back on screen: ask now instead of waiting out the idle interval.
        if (sessionTimer !== undefined) {
          clearTimeout(sessionTimer)
          sessionTimer = undefined
        }
        void pollSessions()
      })
    }

    /** `m:ss` for the hand-over timer. */
    function formatWaited(ms) {
      const total = Math.max(0, Math.round(Number(ms) / 1000))
      return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
    }

    /** Copy for both shipped locales. */
    const DICT = {
      zh: {
        title: '浏览器',
        guideTitle: '内嵌浏览器',
        zoomGroup: '页面缩放',
        zoomOut: '缩小页面',
        zoomIn: '放大页面',
        zoomAuto: '自动',
        zoomAutoHint: '当前按面板宽度自动适配，点一下恢复',
        zoomResetHint: '恢复自动适配宽度',
        guideDescription: '在侧栏内嵌浏览器里打开页面，可随时查看并接管（登录、扫码、验证码）。注意：侧栏与浮窗的登录态在退出 DSH 后会清空；需要跨重启保留并共享登录态，请点工具栏「独立窗口」。',
        back: '后退',
        forward: '前进',
        reload: '刷新',
        refresh: '重绘',
        closeTab: '结束并清理',
        closeTabTitle: '关闭这个会话的浏览器标签页（未提交的页面状态会丢失）',
        closeTabConfirm: '关闭这个会话的浏览器标签页？未提交的表单与页面状态会丢失。注：侧栏与浮窗的登录态本身不跨 DSH 重启保存；独立窗口（共享 profile）里的登录态不受此操作影响。',
        connecting: '连接中…',
        mountWaitSocket: '等宿主连线',
        mountNoSocket: '连不上宿主，重载插件',
        mountAcquire: '申请浏览器…',
        mountStuck: '挂载超时，重载插件',
        panelCollapsed: '面板现在是 0×0（被折叠或隐藏），点击/输入不会到达页面：把右侧栏展开、让面板可见后再操作',
        connected: '已连接',
        still: '静止',
        offline: '连接断开，正在重连…',
        stopped: '浏览器未启动',
        failed: '浏览器启动失败',
        checking: '正在检查这个会话的浏览器…',
        empty: '这个会话还没有打开浏览器',
        emptyHint: '打开后这里就是 AI 正在操作的页面，登录、扫码、验证码都可以直接完成。侧栏与浮窗的登录态不会跨重启保存；需要长期保留并共享登录态，请点工具栏「独立窗口」。',
        open: '在此会话打开浏览器',
        starting: '正在打开…',
        openFailed: '打开失败',
        waitingFrame: '正在获取画面…',
        humanTitle: '需要你操作',
        humanDone: '我已完成',
        humanHint: '完成上方操作后点此按钮，AI 会接着往下做；也可以留一句话再回复。若希望登录态在重启 DSH 后保留并共享，请先点工具栏「独立窗口」再登录。',
        humanWaited: '已等待',
        humanBlankPage: '当前页面还是空白的（AI 还没打开页面）',
        replyOpen: '留言',
        reply: '回复',
        replyPlaceholder: '留一句话给 AI（可选）',
        pollHint: '降帧快照 ~7fps（标签页不在前台）',
        noSession: '这里拿不到会话 id，无法确定这个标签页对应哪个浏览器标签页。',
        pending: '需要你',
        tab: '把焦点移到下一个可输入元素（免鼠标定位）',
        shiftTab: '焦点移到上一个元素',
        enter: '回车（提交 / 确认）',
        instructions: '点画面任意处即可聚焦，然后用键盘/输入法打字（登录页常用）；表单还可以用工具栏的 Tab / Enter 逐项跳转提交。AI 看到的是同一个页面。',
        nativeNote: '原生渲染',
        address: '输入网址，回车打开',
        addressHint: '回车打开；Esc 取消编辑',
        pinOff: '固定',
        pinOn: '已固定',
        pinOffHint: '固定这个对话的浏览器，闲置时不回收。不突破「同时保留上限」。',
        pinOnHint: '已固定，闲置不回收。上限满时，最久未用的固定台仍会被关闭。',
        floatLabel: '浮窗',
        floatHint: '弹成浮动面板，可拖动、放大；当前页面不刷新，本次运行内的状态保留。注意：侧栏与浮窗的登录态在退出 DSH 后都会清空，长期保存请用「独立窗口」。',
        dockLabel: '收回',
        dockHint: '把浮动面板收回右侧边栏。',
        floatFailed: '浮窗没切成',
        openWindowLabel: '独立窗口',
        openWindowHint: '在独立的浏览器窗口里打开当前页面：登录态存在本地，退出客户端也不丢；AI 仍能继续操作。第一次会重启一次浏览器（登录态保留），面板会自动重连。',
        openWindowDone: '已在独立窗口打开',
        openWindowRestarted: '已切到独立窗口（浏览器重启过一次，登录态保留）',
        openWindowFailed: '没能打开独立窗口',
        movedToWindow: '页面已移到独立窗口，接下来工具操作的是那个窗口',
        windowedNotice: '页面在独立窗口里：工具操作的是那个窗口。点下面的「回到面板」，或者工具栏的「浮窗」，把它收回来。',
        restoreLabel: '回到面板',
        restoreHint: '把这个页面从独立浏览器窗口收回侧栏面板（窗口会关掉，插件那台浏览器转回后台，登录态不丢）。',
        restoreDone: '已收回面板（独立窗口已关闭，插件浏览器的登录态保留）',
        restoreNotWindowed: '页面本来就在面板里',
        restoreFailed: '收回面板失败',
        windowClosed: '独立窗口已关闭，正在自动恢复到侧栏面板（已保留页面地址与独立窗口登录态）',
        windowRestored: '独立窗口关掉后，后台浏览器已恢复，页面还在',
        windowSwitchOpening: '正在切换到独立窗口…',
        windowSwitchOpeningHint: '正在启动独立浏览器并同步当前页面，请稍候…',
        windowSwitchFailed: '切换到独立窗口失败：',
        windowSwitchTimeout: '等待超时（25 秒）',
        windowSwitchUnknown: '未知错误',
        windowSwitchRetry: '重试独立窗口',
        windowSwitchBack: '回到侧栏',
        settingsTitle: '浏览器设置',
        settingsLabel: '设置',
        settingsClose: '收起设置',
        settingsHint: '打开浏览器设置：浏览器保留方式、闲置回收时间、同时保留上限',
        settingMode: '浏览器保留方式',
        modeOnDemand: '按需开（推荐）',
        modeAlways: '每个对话各留一台',
        modeOff: '只在后台跑',
        settingIdle: '闲置侧栏自动回收',
        neverReclaim: '从不关掉',
        unitMin: '分钟',
        settingCap: '同时保留上限',
        unlimited: '不限',
        settingShutdown: '独立/后台 Chrome 闲置退出',
        noteShutdown: '整台浏览器闲置多久后关闭。面板打开或有人在看算作使用。与上面的每对话回收相互独立。',
        settingsNote: '以上为全局设置；单个对话可点工具栏「固定」，闲置时不回收。注意：侧栏面板里的登录态在退出客户端后会清空；需要跨重启保留登录的网站，请点工具栏「独立窗口」登录（AI 仍可继续操作）。',
        noteMode: '按需开：打开面板才启动，闲置后自动关闭。每个对话各留一台：用过的对话各保留一份，内存占用最高。只在后台跑：不显示画面，但登录态仍存在那台浏览器里——你看不到它在做什么。',
        noteIdle: '切换对话或关闭页签后开始计时。收起侧边栏不计时。固定的对话不受影响。',
        noteCap: '同时存在的最多台数。超出时先关未固定的，再按最久未用关。每台约占 150–300 MB。',
        settingsFailed: '设置没保存成功',
        settingsStatusGuests: '存活侧栏',
        settingsStatusGuestsUnit: '台',
        settingsStatusBrowserOn: '后台浏览器 运行中',
        settingsStatusBrowserOff: '后台浏览器 未启动',
        releaseIdle: '释放闲置内存',
        releasingIdle: '释放中…',
        savedBadge: '已保存 ✓',
        presetTitle: '性能预设',
        presetLow: '省内存（低配推荐）',
        presetBalanced: '均衡（默认）',
        presetMulti: '多任务常驻',
        sectionAi: 'AI 换层权限',
        aiAllow: '允许 AI 主动换层',
        aiFloat: '允许 AI 自动切浮窗',
        aiWindow: '允许 AI 自动开独立窗口',
        sectionSound: '提示音',
        askHumanSound: '人工接管提示音',
        askHumanSoundNote: 'AI 请求人工接管时响一次提示音；桌面端使用系统提示音，远程 Web 用浏览器合成音。',
        sectionTools: '工具精简模式',
        compactLabel: '工具精简模式（15 个主力工具省 Token · 重启生效）',
        compactNote: '勾选后只发布 15 个高频工具；改动在下次启动 DSH 时生效。',
        reclaimDone: '已请求释放闲置侧栏',
        reclaimNone: '没有可释放的闲置侧栏（被固定、正在看或有人工待办的不动）',
        reclaimFailed: '释放失败',
        sectionSites: '站点授权与清理',
        sitesNote: '取消勾选即收回 AI 对该域名及子域的访问权限，立即生效且不会清除登录态；你仍可手动操作页面。已登录站点来自后台 Chrome 的持久化 Cookie。',
        sitesNoteOff: '后台浏览器未启动，下面只列出已收回的规则；启动后这里会显示已登录站点。收回后 AI 立即无法访问该域名及子域，你仍可手动操作。',
        sitesLoading: '正在读取站点…',
        sitesLoadFailed: '读取站点失败',
        sitesAllowedTitle: '已登录站点（AI 可访问）',
        sitesBlockedTitle: '已收回 AI 权限',
        sitesNone: '暂无已登录站点',
        sitesNoBlocked: '没有已收回的站点',
        siteCookieUnit: '个 Cookie',
        siteClearLogin: '清登录',
        siteAddPlaceholder: '输入域名快速收回，如 discord.com',
        siteAddBlocked: '收回',
        sitePolicyFailed: '更新站点授权失败',
        sitePolicyUpdated: '站点授权已更新',
        clearSiteConfirm: '确定清除这个站点的登录态与站点缓存吗？该域名及子域的 Cookie、localStorage、IndexedDB、Cache Storage 等会被删除，需要重新登录。',
        clearSiteFailed: '清除站点失败',
        clearAllSites: '一键清空全部缓存与登录态',
        clearingAll: '清理中…',
        clearAllConfirm: '确定清空全部缓存与登录态吗？将删除后台 Chrome 的所有 Cookie、浏览器缓存和站点存储，所有网站都需要重新登录。',
        clearAllDone: '已清空全部缓存与登录态',
        siteBusy: '处理中…',
      },
      en: {
        title: 'Browser',
        guideTitle: 'Embedded browser',
        zoomGroup: 'Page zoom',
        zoomOut: 'Zoom out',
        zoomIn: 'Zoom in',
        zoomAuto: 'Auto',
        zoomAutoHint: 'Fitting the page to the panel width; press to restore',
        zoomResetHint: 'Restore the automatic fit',
        guideDescription: 'Open pages in an embedded sidebar browser to watch or take over (logins, QR codes, CAPTCHAs). Note: logins in the sidebar and floating panel are cleared when you quit DSH — use “Open in window” in the toolbar to keep and share logins across restarts.',
        back: 'Back',
        forward: 'Forward',
        reload: 'Reload',
        refresh: 'Repaint',
        closeTab: 'Close tab',
        closeTabTitle: 'Close this session’s browser tab (its page state is discarded)',
        closeTabConfirm: 'Close this session’s browser tab? Unsaved form and page state will be lost. Note: sidebar and floating panel logins do not persist across DSH restarts; logins saved in the standalone window (shared profile) are unaffected.',
        connecting: 'Connecting…',
        mountWaitSocket: 'Waiting for the host',
        mountNoSocket: 'No host link — reload the plugin',
        mountAcquire: 'Requesting a browser…',
        mountStuck: 'Attach timed out — reload the plugin',
        panelCollapsed: 'The panel is 0x0 (collapsed or hidden): clicks and typing cannot reach the page. Expand the sidebar or make the panel visible first.',
        connected: 'Connected',
        still: 'idle',
        offline: 'Disconnected — reconnecting…',
        stopped: 'Browser not running',
        failed: 'Browser failed to start',
        checking: 'Checking this session’s browser…',
        empty: 'This session has no browser open yet',
        emptyHint: 'Once opened, this is the page the AI is working on — logins, QR codes, and CAPTCHAs can be done right here. Sidebar and floating panel logins do not survive restarting DSH; use “Open in window” in the toolbar to persist and share logins.',
        open: 'Open a browser in this session',
        starting: 'Opening…',
        openFailed: 'Could not open',
        waitingFrame: 'Fetching the first frame…',
        humanTitle: 'Your turn',
        humanDone: 'Done',
        humanHint: 'Finish the step above, then press this — the AI continues from there (you can also leave a note). To keep and share your login across DSH restarts, click “Open in window” in the toolbar before signing in.',
        humanWaited: 'Waiting',
        humanBlankPage: 'The page is still blank (the AI has not opened one)',
        replyOpen: 'Note',
        reply: 'Reply',
        replyPlaceholder: 'Leave the AI a note (optional)',
        pollHint: 'Low-rate stills ~7fps (tab not in front)',
        noSession: 'No session id here, so this tab cannot tell which browser tab it shows.',
        pending: 'Needs you',
        tab: 'Move focus to the next field (no mouse aiming needed)',
        shiftTab: 'Move focus to the previous element',
        enter: 'Enter (submit / confirm)',
        instructions: 'Click anywhere in the picture to focus it, then type with your keyboard or IME (handy for logins); use the Tab / Enter buttons to walk a form without aiming the mouse. The AI sees the same page.',
        nativeNote: 'native',
        address: 'Type a URL and press Enter',
        addressHint: 'Enter to open, Esc to cancel',
        pinOff: 'Pin',
        pinOn: 'Pinned',
        pinOffHint: 'Keep this conversation’s browser open while idle. It does not raise the limit on live browsers.',
        pinOnHint: 'Pinned: idle does not close it. At the limit, the least recently used pinned browser can still be closed.',
        floatLabel: 'Float',
        floatHint: 'Pop the page into a draggable, resizable floating panel without reloading (state stays while DSH is running). Note: sidebar and floating panel logins are cleared when DSH quits — use “Open in window” for persistent logins.',
        dockLabel: 'Dock',
        dockHint: 'Return the floating panel to the right Sidebar.',
        floatFailed: 'Could not change the float state',
        openWindowLabel: 'Open in window',
        openWindowHint: 'Open this page in a real browser window: its logins live on disk, so they survive quitting the app, and the agent can keep operating it. The first time restarts the browser once (logins are kept) and the panel reconnects.',
        openWindowDone: 'Opened in a real window',
        openWindowRestarted: 'Switched to a real window (the browser restarted once; logins kept)',
        openWindowFailed: 'Could not open a window',
        movedToWindow: 'Moved to the real window — tool calls now drive that window, not this panel',
        windowedNotice: 'The page is in a real browser window; tool calls drive that window. Use 「Back to panel」 below — or the toolbar’s 「Float」 — to bring it back.',
        restoreLabel: 'Back to panel',
        restoreHint: 'Bring this page back from the real browser window into the Sidebar: the window closes, the plugin browser goes back to the background, and its logins are kept.',
        restoreDone: 'Back in the panel (the real window closed; the plugin browser kept its logins)',
        restoreNotWindowed: 'The page is in the panel already',
        restoreFailed: 'Could not bring the page back',
        windowClosed: 'The real window has closed — automatically restoring to the Sidebar panel (page addresses and the window login state are kept).',
        windowRestored: 'The background browser is back after the window was closed; the pages are still there',
        windowSwitchOpening: 'Switching to standalone window…',
        windowSwitchOpeningHint: 'Starting the standalone browser and syncing the current page — one moment…',
        windowSwitchFailed: 'Could not switch to the standalone window: ',
        windowSwitchTimeout: 'timed out after 25 seconds',
        windowSwitchUnknown: 'unknown error',
        windowSwitchRetry: 'Retry standalone window',
        windowSwitchBack: 'Back to sidebar',
        settingsTitle: 'Browser settings',
        settingsLabel: 'Settings',
        settingsClose: 'Hide settings',
        settingsHint: 'Browser settings: how browsers are kept, the idle window, and the cap on live ones',
        settingMode: 'How browsers are kept',
        modeOnDemand: 'On demand (recommended)',
        modeAlways: 'One per conversation',
        modeOff: 'Background only',
        settingIdle: 'Auto-reclaim idle sidebars',
        neverReclaim: 'Never',
        unitMin: 'min',
        settingCap: 'Max kept at once',
        unlimited: 'No limit',
        settingShutdown: 'Idle exit for standalone/background Chrome',
        noteShutdown: 'How long the whole browser may sit idle before it closes. An open panel or someone watching counts as use. Independent of the per-conversation reclaim above.',
        settingsNote: 'These settings apply globally; use “Pin” in the toolbar to keep one conversation from being reclaimed while idle. Note: logins inside the sidebar panel are cleared when you quit the app — for sites that must stay signed in across restarts, use “Open in window” in the toolbar (the AI can still drive them).',
        noteMode: 'On demand: starts with the panel and closes once idle. One per conversation: every conversation that used one keeps its browser — the most memory. Background only: no picture, but logins still live in that browser — you cannot see what it is doing.',
        noteIdle: 'Counted from when you switch conversation or close the tab. Collapsing the sidebar does not count. Pinned conversations are exempt.',
        noteCap: 'How many may exist at once. Over the limit, unpinned ones close first, then the least recently used. Each costs about 150–300 MB.',
        settingsFailed: 'Could not save settings',
        settingsStatusGuests: 'Live sidebars',
        settingsStatusGuestsUnit: '',
        settingsStatusBrowserOn: 'Background browser running',
        settingsStatusBrowserOff: 'Background browser not started',
        releaseIdle: 'Free idle memory',
        releasingIdle: 'Freeing…',
        savedBadge: 'Saved ✓',
        presetTitle: 'Performance presets',
        presetLow: 'Low memory (recommended on small machines)',
        presetBalanced: 'Balanced (default)',
        presetMulti: 'Keep many alive',
        sectionAi: 'AI surface permissions',
        aiAllow: 'Let the AI switch surfaces',
        aiFloat: 'Let the AI open the floating panel',
        aiWindow: 'Let the AI open the standalone window',
        sectionSound: 'Sounds',
        askHumanSound: 'Hand-over sound',
        askHumanSoundNote: 'Play a short cue once when the AI asks for a human; the desktop app uses its system sound and a remote Web UI synthesises it in the browser.',
        sectionTools: 'Compact tools',
        compactLabel: 'Compact tools (15 core tools save tokens · restart required)',
        compactNote: 'When ticked only the 15 highest-traffic tools are published; the change applies the next time DSH starts.',
        reclaimDone: 'Asked to free idle sidebars',
        reclaimNone: 'No idle sidebar to free (pinned, watched or waiting-on-human ones stay)',
        reclaimFailed: 'Could not free memory',
        sectionSites: 'Site access & cleanup',
        sitesNote: 'Unticking revokes the AI’s access to this domain and its subdomains immediately, without clearing logins; you can still operate the page yourself. Signed-in sites come from the background Chrome persistent cookies.',
        sitesNoteOff: 'The background browser is not running, so only revoked rules are listed; signed-in sites appear here once it starts. Revoking blocks the AI immediately for the domain and its subdomains — you can still operate the page yourself.',
        sitesLoading: 'Loading sites…',
        sitesLoadFailed: 'Could not load sites',
        sitesAllowedTitle: 'Signed-in sites (AI allowed)',
        sitesBlockedTitle: 'AI access revoked',
        sitesNone: 'No signed-in sites yet',
        sitesNoBlocked: 'No revoked sites',
        siteCookieUnit: 'cookies',
        siteClearLogin: 'Clear login',
        siteAddPlaceholder: 'Enter a domain to revoke, e.g. discord.com',
        siteAddBlocked: 'Revoke',
        sitePolicyFailed: 'Could not update site access',
        sitePolicyUpdated: 'Site access updated',
        clearSiteConfirm: 'Clear the login state and site storage for this site? Cookies for the domain and its subdomains, localStorage, IndexedDB, Cache Storage and more will be deleted — you will need to sign in again.',
        clearSiteFailed: 'Could not clear this site',
        clearAllSites: 'Clear all cache and logins',
        clearingAll: 'Clearing…',
        clearAllConfirm: 'Clear all cache and login state? Every cookie, browser cache and site storage in the background Chrome will be deleted, and every site will require a new sign-in.',
        clearAllDone: 'Cleared all cache and login state',
        siteBusy: 'Working…',
      },
    }

    /** Pick the dictionary that matches the GUI language. */
    function pickDict(locale) {
      const code = String(locale ?? '').toLowerCase()
      return code.startsWith('zh') ? DICT.zh : DICT.en
    }

    /**
     * A short, soft two-tone cue for a remote Web UI.
     *
     * The desktop host plays its OS notification sound; a browser tab that may
     * live on another machine has no such host speaker, so synthesise two sine
     * tones (~250 ms total, quick fade in/out) with Web Audio. Never throws:
     * autoplay policy, a missing AudioContext or a closed context simply means
     * the visual banner remains the only cue.
     */
    function playWebAudioCue() {
      try {
        const Ctor = typeof window === 'undefined' ? undefined : window.AudioContext || window.webkitAudioContext
        if (typeof Ctor !== 'function') return false
        const ctx = new Ctor()
        try {
          if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
            void Promise.resolve(ctx.resume()).catch(() => {})
          }
        } catch {
          /* a suspended context that refuses to resume must not throw here */
        }
        const now = Number(ctx.currentTime) + 0.01
        /** One oscillator (OscillatorNode) with its own fade-in and fade-out. */
        const tone = (frequency, start, duration, peak) => {
          const oscillator = ctx.createOscillator()
          const gain = ctx.createGain()
          oscillator.type = 'sine'
          oscillator.frequency.setValueAtTime(frequency, start)
          gain.gain.setValueAtTime(0.0001, start)
          gain.gain.exponentialRampToValueAtTime(peak, start + 0.02)
          gain.gain.exponentialRampToValueAtTime(0.0001, start + duration)
          oscillator.connect(gain)
          gain.connect(ctx.destination)
          oscillator.start(start)
          oscillator.stop(start + duration + 0.02)
        }
        tone(660, now, 0.12, 0.12)
        tone(880, now + 0.11, 0.15, 0.09)
        setTimeout(() => {
          try {
            void ctx.close?.()
          } catch {
            /* already closed by the browser */
          }
        }, 500)
        return true
      } catch {
        return false
      }
    }

    /**
     * Stylesheet, scoped by data attribute; colours follow the host theme.
     *
     * `.deb-overlay` is an *informational* layer over a live canvas and must stay
     * click-through (a full-canvas overlay without `pointer-events:none` silently
     * eats every click on the page below — see references/PITFALLS.md #10). The
     * interactive empty state is a separate class without that rule.
     */
    const CSS = `
      [data-dsh-embedded-browser]{display:flex;flex-direction:column;flex:1 1 auto;height:100%;min-height:0;background:var(--dsw-alias-bg-base,#111);color:var(--dsw-alias-label-primary,#eee)}
      [data-dsh-embedded-browser] .deb-bar{display:flex;align-items:center;gap:8px;padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.25));background:var(--dsw-alias-bg-layer-1,transparent);font-size:12.5px}
      [data-dsh-embedded-browser] .deb-dot{width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-state-warn-primary,#e0a020);flex:none}
      [data-dsh-embedded-browser] .deb-dot[data-state="online"]{background:var(--dsw-alias-state-success-primary,#3ecf8e)}
      [data-dsh-embedded-browser] .deb-dot[data-state="offline"]{background:var(--dsw-alias-state-error-primary,#e5484d)}
      [data-dsh-embedded-browser] .deb-title{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:34%}
      [data-dsh-embedded-browser] .deb-url{color:var(--dsw-alias-label-secondary,#999);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0;font-variant-numeric:tabular-nums}
      [data-dsh-embedded-browser] .deb-note{flex:none;font-size:11.5px;color:var(--dsw-alias-label-secondary,#999);white-space:nowrap}
      [data-dsh-embedded-browser] .deb-tools{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.25));background:var(--dsw-alias-bg-layer-1,transparent)}
      [data-dsh-embedded-browser] button.deb-btn{border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.3));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));color:inherit;border-radius:6px;padding:3px 9px;font-size:12.5px;font-family:inherit;cursor:pointer;flex:none}
      [data-dsh-embedded-browser] button.deb-btn:hover:not(:disabled){background:var(--dsw-alias-bg-overlay,rgba(127,127,127,.18))}
      [data-dsh-embedded-browser] button.deb-btn:disabled{opacity:.45;cursor:default}
      [data-dsh-embedded-browser] button.deb-danger{border-color:var(--dsw-alias-state-error-primary,#e5484d);color:var(--dsw-alias-state-error-primary,#e5484d)}
      [data-dsh-embedded-browser] button.deb-primary{border:0;border-radius:6px;padding:5px 14px;font-size:13px;font-weight:600;font-family:inherit;cursor:pointer;background:var(--dsw-alias-brand-primary,#3b82f6);color:#fff;flex:none}
      [data-dsh-embedded-browser] button.deb-primary:disabled{opacity:.5;cursor:default}
      [data-dsh-embedded-browser] .deb-spacer{flex:1;min-width:8px}
      [data-dsh-embedded-browser] .deb-zoom{display:inline-flex;align-items:center;gap:2px;flex:none}
      [data-dsh-embedded-browser] .deb-zoom-value{min-width:48px;font-variant-numeric:tabular-nums}
      [data-dsh-embedded-browser] button.deb-zoom-value[data-on="true"]{border-color:var(--dsw-alias-brand-primary,#3b82f6);color:var(--dsw-alias-brand-primary,#3b82f6)}
      [data-dsh-embedded-browser] button.deb-pin[data-on="true"]{border-color:var(--dsw-alias-brand-primary,#3b82f6);color:var(--dsw-alias-brand-primary,#3b82f6);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 12%,transparent)}
      [data-dsh-embedded-browser] .deb-settings{display:flex;flex-direction:column;gap:8px;padding:10px 12px;background:var(--dsw-alias-bg-layer-1,transparent);font-size:12.5px;flex:1 1 auto;min-height:0;overflow-y:auto;scrollbar-gutter:stable}
      [data-dsh-embedded-browser] .deb-settings::-webkit-scrollbar{width:10px}
      [data-dsh-embedded-browser] .deb-settings::-webkit-scrollbar-track{background:rgba(127,127,127,.14);border-radius:999px}
      [data-dsh-embedded-browser] .deb-settings::-webkit-scrollbar-thumb{background:rgba(127,127,127,.6);border-radius:999px;min-height:36px}
      [data-dsh-embedded-browser] .deb-settings::-webkit-scrollbar-thumb:hover{background:rgba(127,127,127,.85)}
      [data-dsh-embedded-browser] .deb-settings-head{font-weight:600}
      [data-dsh-embedded-browser] .deb-settings-row{display:flex;align-items:center;gap:10px}
      [data-dsh-embedded-browser] .deb-settings-label{flex:0 0 auto;min-width:96px;color:var(--dsw-alias-label-secondary,#999)}
      [data-dsh-embedded-browser] .deb-settings-select{flex:1;min-width:0;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.35));border-radius:6px;background:var(--dsw-alias-bg-base,#111);color:inherit;padding:3px 6px;font-size:12.5px;font-family:inherit}
      [data-dsh-embedded-browser] .deb-settings-note{color:var(--dsw-alias-label-secondary,#999);font-size:11.5px;line-height:1.5}
      [data-dsh-embedded-browser] .deb-settings-item{display:flex;flex-direction:column;gap:3px}
      [data-dsh-embedded-browser] .deb-settings-foot{margin-top:2px;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18))}
      [data-dsh-embedded-browser] .deb-settings-status{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-secondary,#999)}
      [data-dsh-embedded-browser] .deb-settings-status strong{color:var(--dsw-alias-label-primary,#eee);font-weight:600}
      [data-dsh-embedded-browser] .deb-settings-action{border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.35));border-radius:6px;background:transparent;color:inherit;padding:3px 8px;font-size:12px;font-family:inherit;cursor:pointer}
      [data-dsh-embedded-browser] .deb-settings-action:hover{border-color:var(--dsw-alias-brand-primary,#3b82f6)}
      [data-dsh-embedded-browser] .deb-settings-action:disabled{opacity:.5;cursor:default}
      [data-dsh-embedded-browser] .deb-saved{color:var(--dsw-alias-state-success-primary,#3ecf8e);font-size:12px}
      [data-dsh-embedded-browser] .deb-settings-presets{display:flex;gap:6px;flex-wrap:wrap}
      [data-dsh-embedded-browser] .deb-settings-preset[data-on="true"]{border-color:var(--dsw-alias-brand-primary,#3b82f6);color:var(--dsw-alias-brand-primary,#3b82f6)}
      [data-dsh-embedded-browser] .deb-settings-section{font-weight:600;font-size:12px;margin-top:4px;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18))}
      [data-dsh-embedded-browser] .deb-settings-check{display:flex;align-items:center;gap:6px;cursor:pointer}
      [data-dsh-embedded-browser] .deb-settings-check input{margin:0}
      [data-dsh-embedded-browser] .deb-settings-check[data-disabled="true"]{opacity:.5;cursor:default}
      [data-dsh-embedded-browser] .deb-sites-group{display:flex;flex-direction:column;gap:4px}
      [data-dsh-embedded-browser] .deb-sites-group-title{font-size:11.5px;color:var(--dsw-alias-label-secondary,#999);font-weight:600;margin-top:2px}
      [data-dsh-embedded-browser] .deb-site-row{display:flex;align-items:center;gap:8px;padding:4px 6px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.25));border-radius:6px;min-width:0}
      [data-dsh-embedded-browser] .deb-site-check{display:flex;align-items:center;gap:6px;min-width:0;flex:1;cursor:pointer}
      [data-dsh-embedded-browser] .deb-site-check input{margin:0;flex:none}
      [data-dsh-embedded-browser] .deb-site-domain{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
      [data-dsh-embedded-browser] .deb-site-count{color:var(--dsw-alias-label-secondary,#999);font-size:11px;flex:none;white-space:nowrap}
      [data-dsh-embedded-browser] .deb-site-actions{display:flex;gap:4px;flex:none}
      [data-dsh-embedded-browser] .deb-sites-add{display:flex;gap:6px;align-items:center}
      [data-dsh-embedded-browser] .deb-site-input{flex:1;min-width:0;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.35));border-radius:6px;background:var(--dsw-alias-bg-base,#111);color:inherit;padding:4px 6px;font-size:12px;font-family:inherit}
      [data-dsh-embedded-browser] .deb-settings-action.deb-sites-danger{border-color:var(--dsw-alias-state-error-primary,#e5484d);color:var(--dsw-alias-state-error-primary,#e5484d)}
      [data-dsh-embedded-browser] .deb-sites-clear-all{align-self:flex-start}
      [data-dsh-embedded-browser] .deb-site-notice{font-size:11.5px;color:var(--dsw-alias-label-secondary,#999);line-height:1.5;word-break:break-word}
      [data-dsh-embedded-browser] .deb-banner{display:flex;flex-direction:column;gap:6px;padding:8px 12px;background:var(--dsw-alias-bg-overlay,rgba(224,160,32,.16));border-bottom:1px solid var(--dsw-alias-state-warn-primary,#e0a020);font-size:13px}
      [data-dsh-embedded-browser] .deb-banner-row{display:flex;align-items:center;gap:8px;min-width:0}
      [data-dsh-embedded-browser] .deb-banner-tag{color:var(--dsw-alias-state-warn-primary,#e0a020);flex:none}
      [data-dsh-embedded-browser] .deb-banner-text{flex:1;min-width:0;line-height:1.45;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
      [data-dsh-embedded-browser] .deb-banner-blank{flex:none;opacity:.75;font-size:12px;border:1px dashed var(--dsw-alias-state-warn-primary,#e0a020);border-radius:999px;padding:1px 8px}
      [data-dsh-embedded-browser] .deb-banner-actions{justify-content:flex-end}
      [data-dsh-embedded-browser] .deb-waited{font-variant-numeric:tabular-nums;font-size:12px;opacity:.7;flex:none}
      [data-dsh-embedded-browser] .deb-waited-late{opacity:1;color:var(--dsw-alias-state-danger-primary,#e5534b);font-weight:600}
      [data-dsh-embedded-browser] button.deb-ghost{border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.35));border-radius:6px;background:transparent;color:inherit;padding:4px 12px;font-size:12.5px;font-family:inherit;cursor:pointer;flex:none}
      [data-dsh-embedded-browser] button.deb-ghost:disabled{opacity:.45;cursor:default}
      [data-dsh-embedded-browser] .deb-banner strong{color:var(--dsw-alias-state-warn-primary,#e0a020);flex:none}
      [data-dsh-embedded-browser] .deb-banner .deb-grow{flex:1;min-width:140px}
      [data-dsh-embedded-browser] .deb-banner input.deb-reply{flex:0 1 240px;min-width:140px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.35));border-radius:6px;background:var(--dsw-alias-bg-base,#111);color:inherit;padding:4px 8px;font-size:12.5px;font-family:inherit}
      [data-dsh-embedded-browser] .deb-stage{position:relative;flex:1;min-height:0;display:flex;align-items:center;justify-content:center;overflow:hidden;background:var(--dsw-alias-bg-base,#0b0b0b)}
      [data-dsh-embedded-browser][data-settings-open] .deb-stage{display:none}
      [data-dsh-embedded-browser] canvas.deb-canvas{display:block;max-width:100%;max-height:100%;outline:none;cursor:default;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.35)}
      [data-dsh-embedded-browser] img.deb-live{display:block;max-width:100%;max-height:100%;outline:none;cursor:default;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.35);-webkit-user-drag:none;user-select:none;image-rendering:auto}
      [data-dsh-embedded-browser] webview.deb-native{position:absolute;inset:0;width:100%;height:100%;border:0;background:#fff;display:flex}
      [data-dsh-embedded-browser] input.deb-address{flex:1 1 auto;min-width:0;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.35));border-radius:6px;background:var(--dsw-alias-bg-base,#111);color:inherit;padding:3px 8px;font-size:12px;font-family:inherit}
      [data-dsh-embedded-browser] input.deb-address:focus{outline:1px solid var(--dsw-alias-brand-primary,#4c8dff);outline-offset:-1px}
      [data-dsh-embedded-browser] .deb-hint{position:absolute;left:12px;right:12px;bottom:10px;font-size:12px;text-align:center;color:var(--dsw-alias-label-secondary,#999);pointer-events:none}
      [data-dsh-embedded-browser] .deb-toast{position:absolute;top:10px;right:12px;max-width:72%;padding:6px 10px;border-radius:8px;font-size:12px;line-height:1.5;background:rgba(20,24,32,.92);color:#fff;box-shadow:0 4px 16px rgba(0,0,0,.35);pointer-events:none;word-break:break-all;z-index:3}
      [data-dsh-embedded-browser] .deb-overlay{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:10px;color:var(--dsw-alias-label-secondary,#999);font-size:13px;text-align:center;padding:24px;pointer-events:none}
      [data-dsh-embedded-browser] .deb-window-transition{position:absolute;inset:0;z-index:4;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:10px;padding:24px;text-align:center;background:var(--dsw-alias-bg-base,#111);color:var(--dsw-alias-label-primary,#eee);pointer-events:auto}
      [data-dsh-embedded-browser] .deb-window-transition-title{font-size:13.5px;font-weight:600;line-height:1.5;max-width:32em;word-break:break-word}
      [data-dsh-embedded-browser] .deb-window-transition-hint{font-size:12.5px;line-height:1.6;max-width:32em;color:var(--dsw-alias-label-secondary,#999)}
      [data-dsh-embedded-browser] .deb-window-transition-actions{display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-top:2px}
      [data-dsh-embedded-browser] .deb-window-spinner{width:22px;height:22px;border-radius:50%;border:2px solid var(--dsw-alias-border-l1,rgba(127,127,127,.3));border-top-color:var(--dsw-alias-brand-primary,#3b82f6);animation:deb-window-spin .8s linear infinite}
      @keyframes deb-window-spin{to{transform:rotate(360deg)}}
      [data-dsh-embedded-browser] .deb-overlay-note{max-width:34em;line-height:1.6}
      [data-dsh-embedded-browser] .deb-sink{position:absolute;opacity:0;width:1px;height:1px;border:0;padding:0;resize:none;left:0;top:0}
      [data-dsh-embedded-browser] .deb-empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:10px;padding:24px;text-align:center;font-size:13px;color:var(--dsw-alias-label-secondary,#999)}
      [data-dsh-embedded-browser] .deb-empty-title{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary,#eee)}
      [data-dsh-embedded-browser] .deb-empty-note{max-width:420px;line-height:1.6}
      [data-dsh-embedded-browser] .deb-empty-error{max-width:420px;color:var(--dsw-alias-state-error-primary,#e5484d);word-break:break-word}
      [data-dsh-embedded-browser] .deb-notice{display:flex;align-items:center;justify-content:center;flex:1;min-height:0;padding:24px;text-align:center;font-size:13px;color:var(--dsw-alias-label-secondary,#999)}
      .deb-tab-title{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:100%}
      .deb-tab-title .deb-tab-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .deb-tab-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-warn-primary,#e0a020)}
    `

    /** Modifier list for the host's key dispatch. */
    const modifiersOf = (event) => {
      const list = []
      if (event.altKey) list.push('alt')
      if (event.ctrlKey) list.push('ctrl')
      if (event.metaKey) list.push('meta')
      if (event.shiftKey) list.push('shift')
      return list
    }

    /** Keys forwarded explicitly; everything else is typed through the sink. */
    const SPECIAL_KEYS = {
      Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
      Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
      Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
      Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
      Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
      ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
      ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
      ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
      ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
      Home: { key: 'Home', code: 'Home', keyCode: 36 },
      End: { key: 'End', code: 'End', keyCode: 35 },
      PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
      PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
    }

    /**
     * Fetch one JSON document on the GUI's own origin.
     *
     * Every route is protected by the Web UI's session cookie, so the request
     * must stay same-origin and credentialed; a non-2xx answer is an error the
     * caller renders instead of a silently empty panel.
     */
    async function requestJson(url, options) {
      const { method = 'GET', body } = options ?? {}
      const init = { method, credentials: 'same-origin', headers: { accept: 'application/json' } }
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(body)
      }
      const response = await fetch(url, init)
      if (!response.ok) {
        // Prefer the host's reason (e.g. why the standalone window failed to
        // start) over a bare status code; the failed mask shows this text.
        let detail = ''
        try {
          const payload = await response.json()
          if (typeof payload?.error === 'string') detail = payload.error
        } catch {
          /* not JSON / empty body */
        }
        throw new Error(detail === '' ? `HTTP ${response.status}` : `${detail} (HTTP ${response.status})`)
      }
      return await response.json()
    }

    /**
     * Normalize the `/state` payload (`GET /state`, the body of `POST /open`, and
     * the `status` field of a `hello` message) into the few fields the panel uses.
     */
    function snapshotFromState(payload) {
      const session = payload?.session ?? {}
      return {
        open: session.open === true,
        running: payload?.running === true,
        url: typeof session.url === 'string' ? session.url : null,
        title: typeof session.title === 'string' ? session.title : null,
        human: payload?.human ?? null,
        stream: payload?.stream === 'poll' || payload?.stream === 'screencast' ? payload.stream : null,
        pinned: payload?.pinned === true,
        // [dsh-rc5 fix] The origin the host answered on: the only address the live
        // channel may dial, because `location` is a custom scheme in the shell.
        streamBaseUrl: typeof payload?.streamBaseUrl === 'string' ? payload.streamBaseUrl : null,
      }
    }

    /** Normalize a pushed `{ type: 'state' }` message (a flatter shape). */
    function snapshotFromMessage(message) {
      return {
        open: message.open === true,
        running: message.running === true,
        url: typeof message.url === 'string' ? message.url : null,
        title: typeof message.title === 'string' ? message.title : null,
        // Bumped only when the AI navigates; a follow of the human's own click keeps
        // the number, which is what stops the host from dragging the guest back.
        navSeq: typeof message.navSeq === 'number' ? message.navSeq : undefined,
        human: message.human ?? null,
        stream: message.stream === 'poll' || message.stream === 'screencast' ? message.stream : null,
        pinned: message.pinned === true,
      }
    }

    /** Whether two pending-request snapshots describe the same request. */
    function sameHuman(left, right) {
      if (left === right) return true
      if (left === undefined || left === null || right === undefined || right === null) return false
      return left.id === right.id && left.instruction === right.instruction
    }

    /** The sidebar entry glyph: a small window with a cursor. */
    function BrowserIcon(props) {
      const { size = 16, active = false } = props ?? {}
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true', style: { display: 'block' } },
        h('rect', { x: 1.5, y: 2.5, width: 13, height: 11, rx: 2, fill: 'none', stroke: 'currentColor', strokeWidth: active ? 1.6 : 1.3 }),
        h('path', { d: 'M1.5 5.5h13', stroke: 'currentColor', strokeWidth: 1.2 }),
        h('circle', { cx: 3.6, cy: 4, r: 0.6, fill: 'currentColor' }),
        h('circle', { cx: 5.6, cy: 4, r: 0.6, fill: 'currentColor' }),
        h('path', { d: 'M7 8.5l4.6 1.9-1.8.8-.8 1.8z', fill: 'currentColor' }),
      )
    }

    /**
     * One session's browser tab, drawn as the right-Sidebar tab body.
     *
     * The slot entry is session-scoped, so `sessionId` already identifies the
     * very browser tab this component must show. Its **visibility** is the focus
     * protocol: a docked body is mounted while its tab is the visible one, which
     * is the moment to ask the host to put this browser tab in front and stream
     * it at full rate; hiding hands the foreground back. **It never closes the
     * browser tab** — that belongs to the session, not to the surface.
     */
    /**
     * [dsh-rc5 fix] rc.5 stopped passing `sessionId` as a prop of a right-Sidebar
     * tab body: the body learns its identity from the slot-owned `useTabInfo()`
     * hook instead (`{ tab }`, holding `tab.sessionId`). Reading `props.sessionId`
     * alone left it undefined, so the panel never dialled its WebSocket and sat on
     * "连接中…" forever with zero panels attached to the host.
     */
    function useSessionId(props) {
      let fromTab = ''
      if (typeof props.useTabInfo === 'function') {
        const info = props.useTabInfo()
        if (typeof info?.tab?.sessionId === 'string') fromTab = info.tab.sessionId
      }
      return typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : fromTab
    }

    function SessionPanel(props) {
      const { dict } = props
      const sessionId = useSessionId(props)
      /**
       * Where this body sits, and whether it already floats.
       *
       * Read here (render time — `useTabInfo` is a hook, so it cannot be called
       * from a click handler) and consulted at click time: `tab.id` survives the
       * move, `panel.isFloating` is the Sidebar's own answer, so the button needs
       * no local state to stay truthful.
       */
      const tabInfo = typeof props.useTabInfo === 'function' ? props.useTabInfo() : undefined
      const floatTabId = tabInfo?.tab?.id
      const floatPaneId = tabInfo?.panel?.id
      const floated = tabInfo?.panel?.isFloating === true
      /** Read by the socket's open handler, which runs outside this render. */
      const floatedRef = useRef(false)
      floatedRef.current = floated
      /**
       * What *this panel* did, because `panel.isFloating` does not follow it.
       *
       * Measured 2026-11-27 on this DSH build: after `sidebarRight.float(tabId)`
       * the tab really moves, but `useTabInfo().panel.isFloating` keeps reporting
       * false on later renders. Docking is gated on that flag, so a page the agent
       * floated could never be docked again — `present(sidebar)` returned
       * `moved: false` and the layer stayed `float`. Belief is kept here and
       * reported over the socket, so the host and the tool agree with reality
       * instead of with a flag the Sidebar stopped updating.
       */
      const ourFloatRef = useRef(false)
      /** The pane `float()` handed back, if it hands one back at all. */
      const ourFloatPaneRef = useRef(undefined)
      /**
       * Set when the human asks for 「浮窗」 while the page is in the real window.
       * The restore tears the guest down and mounts a fresh one; a blind 600 ms
       * sleep floated an empty panel on a slow machine, so the intent is held
       * here and carried out by the `nativeReady` effect (with a bounded fallback).
       */
      const pendingFloatRef = useRef(false)
      const pendingFloatTimerRef = useRef(undefined)
      /** Always the latest `tryPendingFloat`; the fallback timer must not call a stale closure. */
      const tryPendingFloatRef = useRef(null)
      useEffect(
        () => () => {
          clearTimeout(pendingFloatTimerRef.current)
          clearTimeout(savedTimerRef.current)
          pendingFloatRef.current = false
        },
        [],
      )
      useEffect(() => {
        trace('MOUNT', { sid: sessionId, props: Object.keys(props).join('|') })
      }, [sessionId])
      // A docked body stays mounted while its tab is inactive or the column is
      // collapsed, so "am I on screen" is not "am I mounted": the stream must be
      // driven by visibility, or a hidden tab would keep stealing the browser's
      // foreground and spend bandwidth nobody is looking at.
      const visible = props.visible !== false
      const canvasRef = useRef(null)
      /**
       * Whatever is currently showing pixels — a `<canvas>` or an `<img>`.
       * Pointer coordinates are measured against this, so switching transports
       * does not need a second mapping path.
       */
      const surfaceRef = useRef(null)
      const stageRef = useRef(null)
      /**
       * The live `<webview>` element. Held in a ref rather than React state on
       * purpose: it is created and appended by hand (see `NATIVE_VIEW`), and a
       * re-render must never touch it.
       */
      const viewRef = useRef(null)
      /** URL the guest is actually showing, kept in sync with `did-navigate`. */
      const viewUrlRef = useRef('')
      /** Title the guest reported, sent alongside the URL so the host record stays fresh. */
      const viewTitleRef = useRef('')
      /**
       * URL the *host* asked this guest to load. It is the loop breaker: a
       * `did-navigate` whose URL equals this one came from the host, so it must
       * not be reported back, or host and guest would push each other forever.
       */
      const hostUrlRef = useRef('')
      /** Last `navSeq` this panel obeyed; a repeat means "not an AI navigation". */
      const appliedNavSeqRef = useRef(0)
      const [viewUrl, setViewUrl] = useState('')
      const [viewTitle, setViewTitle] = useState('')
      const [nativeReady, setNativeReady] = useState(false)
      /**
       * True while the host says this page lives in a real browser window.
       *
       * The panel must not mount a guest then: a mounted guest wins tool routing,
       * and the agent would keep driving the panel copy while the human looks at
       * the window (measured 2026-11-29).
       */
      const [windowed, setWindowed] = useState(false)
      /**
       * The standalone-window switch is a browser restart, not an instant move.
       * `null` is normal; `opening` covers the gap (whilst `open` may briefly
       * be false, which used to flash the empty state); `failed` keeps the
       * reason and offers retry / back. Success clears it via the pushed
       * `open: true, windowed: true` state.
       */
      const [windowTransition, setWindowTransition] = useState(null)
      const windowTransitionTimerRef = useRef(undefined)
      /** Set when the human chose 「回到侧栏」: late results must not re-open the mask. */
      const windowTransitionDismissedRef = useRef(false)
      /** True while a switch is in flight or failed: keeps the live channel through `open:false`. */
      const windowTransitionHoldRef = useRef(false)
      /** Last known http(s) page URL, so retry still works after `open` became false. */
      const lastHttpUrlRef = useRef('')
      /**
       * What the native surface is waiting for, in words a person can act on.
       *
       * Every possible cause used to render the same 「连接中…」: no socket, no
       * lease, a refused attach, a guest that never finished loading. On
       * 2026-11-27 that cost an hour of guessing, because the panel was painting
       * normally while nothing at all was happening behind it. An empty stage now
       * means "the mount effect is running"; a populated one says what it waits on.
       */
      const [mountStage, setMountStage] = useState('')
      /** Bumped to force the mount effect to start over when it gets stuck. */
      const [mountNonce, setMountNonce] = useState(0)
      /** `status.url` mirrored, for one-shot reads inside non-reactive effects. */
      const statusUrlRef = useRef('')
      /** Last URL this panel itself pushed into the guest, for click de-duplication. */
      const guestNavRef = useRef({ url: '', at: 0 })
      const lastAspectRef = useRef(0)
      /** Last time this panel asked the host to reshape the viewport. */
      const lastAspectSentAtRef = useRef(0)
      const sinkRef = useRef(null)
      const socketRef = useRef(null)
      const decodingRef = useRef(false)
      // Newest frame waiting for the decoder; older ones are dropped rather than
      // queued, so a slow decode costs frames but never adds lag.
      const pendingFrameRef = useRef(undefined)
      /** Rolling per-window tally reported to the host for the stream log. */
      const metricsRef = useRef({ frames: 0, bytes: 0, decodeMs: 0, paintMs: 0 })
      /**
       * The page's CSS viewport, from the host. Pointer coordinates are mapped
       * through this — never through the canvas, whose pixel size is decided by
       * the host's frame ceiling and says nothing about the page.
       */
      const viewportRef = useRef({ width: 1440, height: 900 })
      // The newest pointer position that has not been sent yet, flushed once per
      // animation frame (coalescing beats dropping: the cursor never teleports).
      const pendingMoveRef = useRef(undefined)
      const moveFrameRef = useRef(0)
      // Whether a button is held while the pointer moves. A drag repaints the page
      // (text selection, a slider, a canvas), so the host must treat those moves as
      // activity — hovering must not, or the picture would go coarse on nothing.
      const draggingRef = useRef(false)
      const [open, setOpen] = useState(undefined)
      const [connection, setConnection] = useState('idle')
      const [status, setStatus] = useState({})
      const [streamMode, setStreamMode] = useState(undefined)
      const [fps, setFps] = useState(undefined)
      /** `mjpeg` renders into an <img>; `ws` decodes into the canvas fallback. */
      const [transport, setTransport] = useState('ws')
      /** Current MJPEG URL, bumped to force a reconnect after a broken stream. */
      const [liveUrl, setLiveUrl] = useState('')
      const [liveGeneration, setLiveGeneration] = useState(0)
      const [human, setHuman] = useState(undefined)
      /** Pending human request id, read by async sound fallbacks. */
      const humanIdRef = useRef('')
      /** Request ids that already produced a Web Audio cue (each request rings once). */
      const soundedHumanRef = useRef(new Set())
      /** How long the human has been the blocker: a silent banner is easy to ignore. */
      const [waited, setWaited] = useState(0)
      const humanSinceRef = useRef(0)
      /** The note field stays folded away until asked for: it must not take the width prose needs. */
      const [replyOpen, setReplyOpen] = useState(false)
      /**
       * Whether this conversation's real browser is pinned.
       *
       * Pinning is the human's promise that this page stays alive no matter how
       * long the conversation sits idle; everything unpinned is closed once it has
       * been unused for the configured window. The host owns the state (it is the
       * side that reclaims), so this is a read-back, never a local toggle that could
       * drift from reality.
       */
      const [pinned, setPinned] = useState(false)
      const [settings, setSettings] = useState(undefined)
      const [settingsOpen, setSettingsOpen] = useState(false)
      /** Flashes "已保存 ✓" for a moment after a successful POST /settings. */
      const [settingsSaved, setSettingsSaved] = useState(false)
      const savedTimerRef = useRef(undefined)
      const [reclaimingIdle, setReclaimingIdle] = useState(false)
      /** `{ running, blockedDomains, sites }` from GET /sites, or undefined before first load. */
      const [sites, setSites] = useState(undefined)
      /** Empty, `policy`, `all`, or `clear:<domain>` — disables site controls while a request runs. */
      const [siteBusy, setSiteBusy] = useState('')
      const [siteNotice, setSiteNotice] = useState('')
      const [siteInput, setSiteInput] = useState('')
      /**
       * Manual page zoom, or `null` for the automatic fit.
       *
       * Re-fitting a wide page to the sidebar's width is right most of the time and
       * wrong for a page whose content sits in a narrow column: fitted it is
       * readable, zoomed in it is usable. A manual step suspends the fit until the
       * percentage control puts it back.
       */
      const [manualZoom, setManualZoom] = useState(null)
      const manualZoomRef = useRef(null)
      const currentZoomRef = useRef(1)
      const fitPageRef = useRef(null)

      /**
       * Tell the host whether a person is still in this conversation.
       *
       * `visible` cannot answer that. Collapsing the Sidebar and switching to
       * another conversation both report `tab.visible === false`, but they mean
       * opposite things for residency: collapsing keeps the person here (the
       * browser should stay warm), switching takes them away (the idle clock should
       * start). The tab watcher already resolves "which conversation is on screen"
       * once per tick, so this reads that answer and reports the *change*.
       *
       * Before this, only the pixel-stream panel ever said `focus`, so a native
       * panel reported "nobody is watching" forever and an idle browser was
       * reclaimed even while a person was staring at it.
       */
      useEffect(() => {
        if (NATIVE_VIEW !== true || open !== true) return undefined
        let last
        const report = () => {
          const socket = socketRef.current
          if (socket === null || socket.readyState !== 1) return
          // The watcher has not resolved it yet: saying anything now would be a
          // guess, and a wrong `blur` starts the idle clock on a page being watched.
          if (currentDshSession === '') return
          const onScreen = currentDshSession === sessionId
          if (onScreen === last) return
          last = onScreen
          try {
            socket.send(JSON.stringify({ type: onScreen ? 'focus' : 'blur' }))
          } catch {
            /* the reconnect re-announces */
          }
        }
        const timer = setInterval(report, 3_000)
        return () => clearInterval(timer)
      }, [open, sessionId])
      /**
       * Tick while a hand-over is open, and fold the note field away when it ends.
       */
      useEffect(() => {
        if (human === undefined) {
          humanSinceRef.current = 0
          setWaited(0)
          setReplyOpen(false)
          return undefined
        }
        if (humanSinceRef.current === 0) humanSinceRef.current = Date.now()
        const tick = () => setWaited(Date.now() - humanSinceRef.current)
        tick()
        const timer = setInterval(tick, 1_000)
        return () => clearInterval(timer)
      }, [human])
      /**
       * A hand-over must be visible.
       *
       * The Sidebar keeps this body mounted while the column is collapsed, so a
       * request can arrive at a panel nobody can see. Expanding here is what turns
       * "waiting for a person" into something a person can actually answer — the
       * old behaviour waited out the whole timeout in silence.
       */
      useEffect(() => {
        if (human === undefined) return
        const side = props.sidebarRef?.current
        try {
          if (typeof side?.isExpanded === 'function' && side.isExpanded() !== true && typeof side.toggleExpanded === 'function') {
            side.toggleExpanded()
          }
        } catch {
          /* the Sidebar catches up on its own */
        }
      }, [human])
      /**
       * Tell the host which surface this body is drawn on.
       *
       * The Sidebar moves a tab between a docked pane and a floating panel without
       * telling anyone — same tab id, same body, same `<webview>`. The host needs
       * the difference: it is what the model is told when it asks where the page
       * is, and it is how "float this so I can watch it" becomes verifiable rather
       * than assumed.
       */
      useEffect(() => {
        const socket = socketRef.current
        if (socket === null || socket.readyState !== 1) return
        try {
          socket.send(JSON.stringify({ type: 'surface', floating: floated === true }))
        } catch {
          /* the reconnect re-announces */
        }
      }, [floated, open])
      const [failure, setFailure] = useState(undefined)
      const [hasFrame, setHasFrame] = useState(false)
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState('')
      /**
       * The host cancels every `will-download` on this partition, so a download link
       * inside the guest does *nothing at all* — silently. The guest fetches the bytes
       * itself (it is the only side holding the site's cookies) and hands them over;
       * the node half writes the file. This is the only feedback the human gets, so it
       * has to be visible but not in the way.
       */
      const noticeTimer = useRef(undefined)
      const flash = useCallback((text) => {
        setNotice(text)
        clearTimeout(noticeTimer.current)
        noticeTimer.current = setTimeout(() => setNotice(''), 9000)
      }, [])
      /**
       * 「浮窗」/「收回」: move this page between the column and a floating panel.
       *
       * `sidebarRight.float(tabId)` and `dock(paneId)` are two recorded layout
       * operations of the Sidebar's controller — the tab keeps its id, its body
       * and this live `<webview>`, so the page is not reloaded and the agent's
       * browser stays the same one. The controller arrives through `inject`
       * after the first render, which is why it is read from the ref here rather
       * than captured during render.
       */
      /**
       * Bring the page back from the real browser window.
       *
       * The window is a different browser, so the panel cannot simply re-dock its
       * tab: the host has to stop the window, hand routing back and let this panel
       * mount its guest again. Until that finishes there is nothing on a panel
       * layer to float or dock — measured 2026-11-29: 「切到独立窗口后再点浮窗」
       * floated an empty panel and there was no control that could bring the page
       * back at all.
       */
      const restoreFromWindow = async () => {
        const answer = await requestJson(RESTORE_PANEL_PATH, { method: 'POST', body: { sessionId } })
        if (answer?.ok !== true) throw new Error(String(answer?.error ?? 'refused'))
        // The freshly mounted guest reads this ref for its first load. Write the
        // restored URL before flipping `windowed` so it cannot race the next
        // state push and come up on a stale or blank address.
        if (typeof answer.url === 'string' && /^https?:\/\//i.test(answer.url)) {
          statusUrlRef.current = answer.url
        }
        // Back on a panel layer: leftover float / manual-zoom state from the
        // previous panel lifetime would make the reported layer and the zoom
        // buttons disagree with what is actually on screen.
        ourFloatRef.current = false
        ourFloatPaneRef.current = undefined
        manualZoomRef.current = null
        setManualZoom(null)
        setWindowed(false)
        // The window closed and the background browser came back; let the state
        // push catch up so the guest can mount on the URL it was showing.
        flash(answer.wasWindowed === true ? dict.restoreDone : dict.restoreNotWindowed)
        return answer
      }

      /**
       * Finish a 「浮窗」 request that was made while the page lived in the real
       * window. Runs once the restored guest reports nativeReady, or from the
       * bounded fallback timer if that signal never arrives.
       */
      const tryPendingFloat = useCallback(() => {
        if (pendingFloatRef.current !== true) return
        pendingFloatRef.current = false
        clearTimeout(pendingFloatTimerRef.current)
        const controller = props.sidebarRef?.current
        if (floated !== true && floatTabId !== undefined && typeof controller?.float === 'function') {
          try {
            controller.float(floatTabId)
          } catch (error) {
            flash(`${dict.floatFailed}：${error?.message ?? error}`)
          }
        }
      }, [floated, floatTabId, props.sidebarRef, dict.floatFailed, flash])

      useEffect(() => {
        if (nativeReady === true) tryPendingFloat()
      }, [nativeReady, tryPendingFloat])

      useEffect(() => {
        tryPendingFloatRef.current = tryPendingFloat
      }, [tryPendingFloat])

      const toggleFloat = () => {
        if (windowed === true) {
          setBusy(true)
          void (async () => {
            try {
              await restoreFromWindow()
              if (floated !== true) {
                // No blind sleep: remember the intent and let the nativeReady
                // effect float as soon as the restored guest is actually up.
                pendingFloatRef.current = true
                clearTimeout(pendingFloatTimerRef.current)
                pendingFloatTimerRef.current = setTimeout(() => tryPendingFloatRef.current?.(), 3_000)
              }
            } catch (error) {
              flash(`${dict.restoreFailed}：${error?.message ?? error}`)
            } finally {
              setBusy(false)
            }
          })()
          return
        }
        const side = props.sidebarRef?.current
        try {
          if (floated) {
            if (floatPaneId !== undefined && typeof side?.dock === 'function') side.dock(floatPaneId)
            else flash(dict.floatFailed)
          } else if (floatTabId !== undefined && typeof side?.float === 'function') {
            side.float(floatTabId)
          } else {
            flash(dict.floatFailed)
          }
        } catch (error) {
          flash(`${dict.floatFailed}：${error?.message ?? error}`)
        }
      }
      const [reply, setReply] = useState('')
      /**
       * Address bar. The panel used to be read-only — a person could watch the AI's
       * page but could not open one of their own — which is not a browser, it is a
       * picture of one. The draft is held separately from the live URL so typing is
       * not fought by `did-navigate` updates from the guest.
       */
      const [addressDraft, setAddressDraft] = useState('')
      const [addressEditing, setAddressEditing] = useState(false)
      // [dsh-rc5 fix] Origin advertised by the host on the last state response.
      const [streamBase, setStreamBase] = useState('')

      /**
       * Fold one normalized snapshot into render state.
       *
       * The functional setters keep object identities stable when nothing
       * changed, so the 2s poll cannot re-render the canvas away or fight a
       * half-typed reply.
       */
      const applySnapshot = useCallback((snapshot) => {
        if (snapshot === undefined || snapshot === null) return
        setOpen(snapshot.open === true)
        // Mirrored into a ref so the one-shot "load the first page" step can read
        // it without taking `status` as a dependency (which would rebuild the
        // guest on every navigation).
        statusUrlRef.current = typeof snapshot.url === 'string' ? snapshot.url : ''
        if (typeof snapshot.streamBaseUrl === 'string' && snapshot.streamBaseUrl !== '') {
          setStreamBase((current) => (current === snapshot.streamBaseUrl ? current : snapshot.streamBaseUrl))
        }
        setStatus((current) =>
          current.running === snapshot.running &&
          current.url === snapshot.url &&
          current.title === snapshot.title &&
          current.navSeq === snapshot.navSeq
            ? current
            : { running: snapshot.running, url: snapshot.url, title: snapshot.title, navSeq: snapshot.navSeq },
        )
        setHuman((current) => (sameHuman(current, snapshot.human) ? current : snapshot.human ?? undefined))
        setPinned((current) => (current === (snapshot.pinned === true) ? current : snapshot.pinned === true))
        setStreamMode((current) => {
          const next = snapshot.stream === 'screencast' || snapshot.stream === 'poll' ? snapshot.stream : undefined
          return current === next ? current : next
        })
      }, [])

      /** Paint one JPEG frame onto the canvas. */
      const paint = useCallback(async (buffer) => {
        const canvas = canvasRef.current
        if (canvas === null) return
        const startedAt = performance.now()
        let bitmap
        try {
          // `event.data` is already a Blob; wrapping it in another Blob copied the
          // whole frame (a few hundred KB) before every decode.
          const source = buffer instanceof Blob ? buffer : new Blob([buffer], { type: 'image/jpeg' })
          bitmap = await createImageBitmap(source)
        } catch {
          /* a torn frame is not worth surfacing */
          return
        }
        const decodedAt = performance.now()
        try {
          // Reshaping the backing store is expensive — a 2160×1350 canvas is
          // ~11 MB — and assigning width/height reallocates it even when the
          // value did not change. Only do it when the frame really resized.
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width
            canvas.height = bitmap.height
          }
          canvas.getContext('2d').drawImage(bitmap, 0, 0)
          setHasFrame(true)
          // A frame that paints is the proof that whatever failed has recovered:
          // a genuinely broken browser stops sending them, and the note stays.
          setFailure(undefined)
        } finally {
          // ImageBitmap is an explicit resource: leaving it to the GC ties up a
          // decoded full-viewport surface for every frame in flight.
          bitmap.close()
        }
        const metrics = metricsRef.current
        metrics.frames += 1
        metrics.bytes += buffer instanceof Blob ? buffer.size : 0
        metrics.decodeMs += decodedAt - startedAt
        metrics.paintMs += performance.now() - decodedAt
      }, [])

      /** Send one panel message when the socket is open; otherwise do nothing. */
      const send = useCallback((message) => {
        const socket = socketRef.current
        if (socket !== null && socket.readyState === 1) socket.send(JSON.stringify(message))
      }, [])

      /**
       * Map a pointer event to page viewport coordinates — CSS pixels, which is
       * the space CDP's Input domain speaks.
       *
       * The basis is the **page viewport**, never the canvas. Frames are sized by
       * the host's frame ceiling (`renderScale`, capped by the panel's physical
       * width), so `canvas.width` is neither the viewport nor `viewport × scale`.
       * Deriving the mapping from it was off by roughly half, which is exactly how
       * "I point at the bottom and it clicks near the top" happened.
       */
      const toPageCoords = (event) => {
        const surface = surfaceRef.current
        if (surface === null) return { x: 0, y: 0 }
        const rect = surface.getBoundingClientRect()
        const viewport = viewportRef.current
        const scaleX = viewport.width / Math.max(1, rect.width)
        const scaleY = viewport.height / Math.max(1, rect.height)
        return {
          x: (event.clientX - rect.left) * scaleX,
          y: (event.clientY - rect.top) * scaleY,
        }
      }

      /** Send one key and keep the keyboard sink focused for follow-up typing. */
      const pressKey = (spec, modifiers = []) => {
        send({ type: 'input', kind: 'key', event: 'down', ...spec, modifiers })
        send({ type: 'input', kind: 'key', event: 'up', ...spec, modifiers })
        sinkRef.current?.focus?.()
      }

      /** Drop the 25 s guard of an in-flight window switch. */
      const clearWindowTransitionTimer = () => {
        if (windowTransitionTimerRef.current !== undefined) {
          clearTimeout(windowTransitionTimerRef.current)
          windowTransitionTimerRef.current = undefined
        }
      }
      /** The window is really open: remove the mask without marking it dismissed. */
      const finishWindowTransition = () => {
        clearWindowTransitionTimer()
        windowTransitionDismissedRef.current = false
        windowTransitionHoldRef.current = false
        setWindowTransition(null)
      }
      /** Enter (or restart) the waiting state; 25 s later turn into a retryable failure. */
      const beginWindowTransition = () => {
        clearWindowTransitionTimer()
        windowTransitionDismissedRef.current = false
        windowTransitionHoldRef.current = true
        setWindowTransition({ status: 'opening' })
        windowTransitionTimerRef.current = setTimeout(() => {
          setWindowTransition((current) =>
            current !== null && current.status === 'opening'
              ? { status: 'failed', error: dict.windowSwitchTimeout }
              : current,
          )
        }, 25_000)
      }
      /** A switch attempt failed. Ignored when the human already chose 「回到侧栏」. */
      const failWindowTransition = (error) => {
        if (windowTransitionDismissedRef.current === true) return
        clearWindowTransitionTimer()
        const reason = String(error ?? '').trim()
        setWindowTransition({ status: 'failed', error: reason === '' ? dict.windowSwitchUnknown : reason })
      }
      /** 「回到侧栏」: dismiss the failure and go back to the current page / empty state. */
      const dismissWindowTransition = () => {
        windowTransitionDismissedRef.current = true
        windowTransitionHoldRef.current = false
        clearWindowTransitionTimer()
        setWindowTransition(null)
        // The socket was kept alive only for the switch. If the page is not open
        // any more, close it now; the reconnect guard below also re-checks the
        // hold ref, so the scheduled retry becomes a quiet no-op.
        if (open !== true) {
          try {
            socketRef.current?.close?.()
          } catch {
            /* already closed */
          }
        }
      }
      /** Ring the synthesized cue once per request id, only when the host asked for it. */
      const ringHumanSound = (id, mode) => {
        if (mode !== 'web' || typeof id !== 'string' || id === '') return
        if (soundedHumanRef.current.has(id)) return
        soundedHumanRef.current.add(id)
        playWebAudioCue()
      }

      useEffect(() => () => clearWindowTransitionTimer(), [])
      useEffect(() => {
        humanIdRef.current = typeof human?.id === 'string' ? human.id : ''
      }, [human])
      useEffect(() => {
        const latest =
          /^https?:\/\//i.test(viewUrl) === true
            ? viewUrl
            : /^https?:\/\//i.test(String(status.url ?? '')) === true
              ? String(status.url)
              : ''
        if (latest !== '') lastHttpUrlRef.current = latest
      }, [status.url, viewUrl])

      /**
       * The live channel of *this* session's tab.
       *
       * Reconnects with backoff while this tab is on screen, asks for `focus` on
       * (re)connect — the host then activates this browser tab and upgrades it to
       * a full-rate screencast — and seeds one frame with `play`, because a static
       * page produces no frames of its own. A session without a tab, or a tab the
       * human is not looking at, never holds a socket at all.
       */
      useEffect(() => {
        // `visible` deliberately does **not** gate this connection any more. The
        // host keeps a desktop browser tab mounted across tab switches, Session
        // switches, collapse and docking (`keepMounted`), so the guest behind this
        // socket is still a live page while the tab is in the background — and
        // dropping the socket used to mean dropping the guest, which silently sent
        // every tool call back to the invisible headless tab. A background tab now
        // keeps its browser; only a closed tab (`open !== true`) lets it go.
        if (sessionId === '' || (open !== true && windowTransitionHoldRef.current !== true)) {
          trace('GATE-BLOCK', { sid: sessionId, open: String(open), visible: String(visible) })
          setConnection('idle')
          return undefined
        }
        trace('GATE-PASS', { sid: sessionId })
        const candidates = streamCandidates(streamBase)
        trace('WS-CANDIDATES', { list: candidates.map((entry) => entry.origin).join('|') })
        let disposed = false
        let attempt = 0
        let timer
        const clearTimer = () => {
          if (timer !== undefined) {
            clearTimeout(timer)
            timer = undefined
          }
        }
        const schedule = () => {
          if (disposed) return
          const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** attempt) + Math.round(Math.random() * 250)
          attempt += 1
          clearTimer()
          timer = setTimeout(connect, delay)
        }
        const connect = () => {
          if (disposed) return
          // A transition keeps this channel open across `open:false` so the
          // failure / success push is not lost; once it is dismissed, retries
          // scheduled by a close become a quiet idle instead of reconnecting.
          if (open !== true && windowTransitionHoldRef.current !== true) {
            setConnection('idle')
            return
          }
          setConnection('connecting')
          const candidate = candidates.length === 0 ? undefined : candidates[attempt % candidates.length]
          const url = candidate === undefined ? '' : streamUrl(sessionId, candidate)
          trace('WS-DIAL', {
            url,
            base: candidate === undefined ? '-' : candidate.origin,
            host: String(window.location.host ?? ''),
            transport: String(globalThis.__DSH_TRANSPORT__?.streamBaseUrl ?? '-'),
          })
          if (url === '') {
            trace('WS-NOBASE', { sid: sessionId })
            setConnection('idle')
            return
          }
          let socket
          try {
            socket = new WebSocket(url)
          } catch (error) {
            trace('WS-THROW', { msg: String(error?.message ?? error) })
            schedule()
            return
          }
          socket.binaryType = 'arraybuffer'
          socketRef.current = socket
          socket.onopen = () => {
            if (disposed) {
              try {
                socket.close()
              } catch {
                /* already closing */
              }
              return
            }
            attempt = 0
            setConnection('live')
            setFailure(undefined)
            trace('WS-OPEN', { sid: sessionId })
            if (NATIVE_VIEW) {
              // A native guest paints itself. Telling the host "this panel is not a
              // viewer" is stronger than `blur`: it keeps a poller from being started
              // for a picture nothing displays.
              socket.send(JSON.stringify({ type: 'native' }))
              // Announce the guest on *every* connect, not just the first mount. The
              // host routes tool calls by connection, so a reconnect that forgets this
              // silently sends every call back to the invisible headless tab.
              if (viewRef.current !== null && viewRef.current !== undefined) {
                socket.send(JSON.stringify({ type: 'guest-ready' }))
              }
              // "Somebody is looking at this browser" — separate from "this panel is
              // a viewer". Residency must not reclaim a page while a person has it on
              // screen, and before this the native path never said so.
              socket.send(JSON.stringify({ type: 'focus' }))
              socket.send(JSON.stringify({ type: 'surface', floating: floatedRef.current === true }))
            } else {
              if (document.visibilityState !== 'hidden') socket.send(JSON.stringify({ type: 'focus' }))
              // A static page emits nothing by itself: ask for one frame.
              socket.send(JSON.stringify({ type: 'play' }))
            }
          }
          socket.onclose = () => {
            if (socketRef.current === socket) socketRef.current = null
            if (disposed) return
            trace('WS-CLOSE', { sid: sessionId, attempt: String(attempt) })
            setConnection('offline')
            schedule()
          }
          socket.onerror = () => {
            /* `onclose` always follows and owns the reconnect */
          }
          socket.onmessage = (event) => {
            if (typeof event.data !== 'string') {
              // Coalesce instead of drop. The old code refused every frame that
              // arrived while one was decoding, then waited for the *next* one, so
              // the ceiling became "one frame per decode interval, plus a gap" —
              // which is how a 56 fps stream reached the panel as ~25.
              pendingFrameRef.current = event.data
              if (decodingRef.current) return
              decodingRef.current = true
              void (async () => {
                try {
                  while (pendingFrameRef.current !== undefined) {
                    const frame = pendingFrameRef.current
                    pendingFrameRef.current = undefined
                    await paint(frame)
                  }
                } finally {
                  decodingRef.current = false
                }
              })()
              return
            }
            let message
            try {
              message = JSON.parse(event.data)
            } catch {
              return
            }
            if (message.type === 'hello') {
              const snapshot = snapshotFromState(message.status ?? {})
              if (message.human !== undefined && message.human !== null) snapshot.human = message.human
              snapshot.stream = message.mode === 'screencast' || message.mode === 'poll' ? message.mode : null
              // `hello` is the first word a (re)connecting panel hears, and the
              // host already knows whether this page lives in a real window. Take
              // it as authoritative: the mount effect keys on `windowed`, and
              // waiting for a later state push lets a 300ms timer mount a guest
              // that would then steal routing from the window.
              const helloWindowed = message.windowed === true
              setWindowed(helloWindowed)
              if (snapshot.open === true && helloWindowed === true) finishWindowTransition()
              // A (re)connect may follow a recreated tab whose viewport went back
              // to the configured shape: drop the dead band so the current aspect
              // is offered again instead of being suppressed as "unchanged".
              lastAspectRef.current = 0
              if (message.viewport !== null && message.viewport !== undefined) {
                const width = Number(message.viewport.width)
                const height = Number(message.viewport.height)
                if (width > 0 && height > 0) viewportRef.current = { width, height }
              }
              setTransport(message.transport === 'mjpeg' ? 'mjpeg' : 'ws')
              applySnapshot(snapshot)
              return
            }
            if (message.type === 'state') {
              applySnapshot(snapshotFromMessage(message))
              const nextWindowed = message.windowed === true
              setWindowed(nextWindowed)
              if (message.open === true && nextWindowed === true) finishWindowTransition()
              setFps(typeof message.fps === 'number' ? message.fps : undefined)
              // A navigation or a reshaped session changes the viewport; the
              // pointer mapping has to follow it or clicks drift by the old ratio.
              if (message.viewport !== null && message.viewport !== undefined) {
                const vw = Number(message.viewport.width)
                const vh = Number(message.viewport.height)
                if (vw > 0 && vh > 0) viewportRef.current = { width: vw, height: vh }
              }
              // A navigation resets the emulated viewport to the configured shape.
              // The panel container did not resize, so `ResizeObserver` stays
              // quiet and nothing would ever re-offer this panel's aspect — the
              // letterbox would quietly come back and the fix would look flaky.
              const shaped = message.viewport
              const stage = NATIVE_VIEW ? null : stageRef.current
              if (shaped !== null && shaped !== undefined && stage !== null && socket.readyState === 1) {
                const rect = stage.getBoundingClientRect()
                const got = shaped.width / shaped.height
                if (rect.width >= 80 && rect.height >= 80 && Number.isFinite(got) && got > 0) {
                  const want = rect.width / rect.height
                  // Two guards, because this message is what used to close the
                  // start/stop loop: only act on a real mismatch, and at most once
                  // every few seconds, so a host that cannot honour the shape is
                  // retried calmly instead of hammered.
                  const at = Date.now()
                  if (Math.abs(want - got) / got >= 0.05 && at - lastAspectSentAtRef.current > 2000) {
                    lastAspectSentAtRef.current = at
                    lastAspectRef.current = want
                    const pixelWidth = rect.width * (window.devicePixelRatio || 1)
                    socket.send(JSON.stringify({ type: 'viewport', aspect: want, pixelWidth: Math.round(pixelWidth) }))
                  }
                }
              }
              return
            }
            if (message.type === 'guest-call') {
              // The agent is asking this panel to operate its own page. Always answer,
              // even on failure: a silent drop leaves the tool call waiting for its
              // whole timeout with no idea why.
              const callId = message.id
              void (async () => {
                try {
                  const result = await runGuestCall(String(message.method ?? ''), message.params ?? {})
                  socket.send(JSON.stringify({ type: 'guest-result', id: callId, ok: true, result: result === undefined ? null : result }))
                } catch (error) {
                  socket.send(JSON.stringify({ type: 'guest-result', id: callId, ok: false, error: String(error?.message ?? error) }))
                }
              })()
              return
            }
            if (message.type === 'reclaim') {
              // The host is reclaiming memory: nobody is looking at this page, no
              // call is in flight, and the idle window has passed. Tear the guest
              // down and *say so* — the host keeps routing to this browser until it
              // hears that the page is really gone, because routing a call into a
              // torn-down page would be worse than keeping an idle one alive.
              //
              // `reason: 'window'` is the other case: the page was moved into a real
              // browser window on purpose. Same teardown, different message to the
              // human — nothing was lost, the controls moved.
              const element = viewRef.current
              viewRef.current = null
              if (element !== null && element !== undefined) {
                try {
                  element.remove()
                } catch {
                  /* already detached */
                }
              }
              setNativeReady(false)
              if (message.reason === 'window') {
                // Record it locally at once: the state push that carries
                // `windowed: true` may arrive a beat later, and until it does the
                // watchdog would remount a guest — the panel would show a second
                // copy of the page that is already in the real window.
                setWindowed(true)
                flash(dict.movedToWindow)
              }
              try {
                socket.send(JSON.stringify({ type: 'guest-gone' }))
              } catch {
                /* the reconnect will re-announce if the host still wants one */
              }
              return
            }
            if (message.type === 'stream') {
              setStreamMode(message.mode === 'screencast' || message.mode === 'poll' ? message.mode : undefined)
              return
            }
            if (message.type === 'human-request') {
              const request = message.request ?? undefined
              setHuman(request)
              humanIdRef.current = typeof request?.id === 'string' ? request.id : ''
              // Desktop hosts ring their own system sound; remote panels, or a
              // host whose player failed, get `soundMode: 'web'` and ring here.
              ringHumanSound(request?.id, message.soundMode)
              return
            }
            if (message.type === 'human-sound') {
              // A late fallback from a desktop host whose OS player failed. Only
              // ring while that exact request is still the one waiting.
              if (message.soundMode === 'web' && humanIdRef.current === message.id) ringHumanSound(message.id, 'web')
              return
            }
            if (message.type === 'window-transition') {
              if (message.state === 'opening') beginWindowTransition()
              else if (message.state === 'failed') failWindowTransition(message.error ?? dict.windowSwitchUnknown)
              return
            }
            if (message.type === 'human-done' || message.type === 'human-timeout') {
              setHuman((current) => (current !== undefined && current.id === message.id ? undefined : current))
              return
            }
            if (message.type === 'download-saved') {
              flash(`已下载 ${message.name ?? ''} → ${message.path ?? ''}`.trim())
              return
            }
            if (message.type === 'download-failed') {
              flash(`下载失败：${message.reason ?? '未知原因'}`)
              return
            }
            if (message.type === 'error') {
              setFailure(String(message.message ?? 'failed'))
              return
            }
            if (message.type === 'window-closed') {
              // Somebody closed the real window (or the fallback is running).
              // Nothing about this panel's page depends on that window any more:
              // the host has already cleared `windowed`, so this panel is about
              // to remount its guest. Drop the leftover panel-layer state so the
              // reported layer and the zoom buttons agree with the restored page.
              setWindowed(false)
              ourFloatRef.current = false
              ourFloatPaneRef.current = undefined
              manualZoomRef.current = null
              setManualZoom(null)
              pendingFloatRef.current = false
              clearTimeout(pendingFloatTimerRef.current)
              flash(dict.windowClosed)
              return
            }
            if (message.type === 'browser-restored') {
              flash(dict.windowRestored)
              return
            }
            if (message.type === 'browser-stopped') {
              setFailure(undefined)
              setHasFrame(false)
            }
            // `sessions` overview messages belong to the sidebar panel, not here.
          }
        }
        connect()
        return () => {
          disposed = true
          clearTimer()
          const socket = socketRef.current
          socketRef.current = null
          if (socket !== null) {
            try {
              if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'blur' }))
            } catch {
              /* the socket may already be gone */
            }
            try {
              socket.close()
            } catch {
              /* already closed */
            }
          }
          setConnection('idle')
          if (moveFrameRef.current !== 0) {
            cancelAnimationFrame(moveFrameRef.current)
            moveFrameRef.current = 0
          }
          pendingMoveRef.current = undefined
          pendingFrameRef.current = undefined
        }
      }, [sessionId, open, streamBase, applySnapshot, paint])

      /**
       * Tell the host how tall this panel is, so the page viewport can match the
       * Sidebar's shape instead of being letter-boxed into it.
       *
       * Only the aspect ratio travels. The host keeps the configured width — so
       * the page stays a desktop layout and stays readable — and derives the
       * height from this panel, which is what turns the empty bands above and
       * below the frame into page. A 2% dead band keeps a Sidebar drag from
       * re-setting the viewport once per pixel.
       */
      useEffect(() => {
        // Reshaping the host's viewport only exists to fit the pixel stream into the
        // panel. A native guest is laid out by the panel itself, so there is nothing
        // to negotiate — and doing it anyway would resize the page under the human.
        if (NATIVE_VIEW) return undefined
        if (open !== true || connection !== 'live') return undefined
        const stage = stageRef.current
        if (stage === null || typeof ResizeObserver !== 'function') return undefined
        const push = () => {
          const rect = stage.getBoundingClientRect()
          if (rect.width < 80 || rect.height < 80) return
          const aspect = rect.width / rect.height
          const previous = lastAspectRef.current
          if (previous > 0 && Math.abs(aspect - previous) / previous < 0.02) return
          // Same rate limit as the state-driven retry: a resize storm must not turn
          // into a restart storm on the host.
          const at = Date.now()
          if (at - lastAspectSentAtRef.current < 500) return
          lastAspectSentAtRef.current = at
          lastAspectRef.current = aspect
          // The frame ceiling comes from this panel's *physical* width: pushing
          // 2160 px into a 1700 px panel bought no visible sharpness and spent
          // ~40% of the bandwidth the decoder was already waiting on.
          const pixelWidth = rect.width * (window.devicePixelRatio || 1)
          send({ type: 'viewport', aspect, pixelWidth: Math.round(pixelWidth) })
        }
        push()
        const observer = new ResizeObserver(push)
        observer.observe(stage)
        return () => observer.disconnect()
      }, [open, connection, send])

      /**
       * Report this panel's own decode and paint cost every few seconds.
       *
       * The status bar says how many frames arrived; it cannot say where the time
       * went. These numbers land in `browser-stream.log` beside the host's own,
       * which is what turns "it feels slow" into "the decoder needs 34 ms" or
       * "the socket is 1 MB behind".
       */
      useEffect(() => {
        // A native guest paints itself; there are no decoded frames to report, so
        // the three-second timer would only wake up to find zeroes forever.
        if (connection !== 'live' || NATIVE_VIEW === true) return undefined
        const timer = setInterval(() => {
          const metrics = metricsRef.current
          if (metrics.frames === 0) return
          send({
            type: 'metrics',
            frames: metrics.frames,
            bytes: metrics.bytes,
            decodeAvg: Number((metrics.decodeMs / metrics.frames).toFixed(1)),
            paintAvg: Number((metrics.paintMs / metrics.frames).toFixed(1)),
          })
          metricsRef.current = { frames: 0, bytes: 0, decodeMs: 0, paintMs: 0 }
        }, 3000)
        return () => clearInterval(timer)
      }, [connection, send])

      /**
       * Build (and rebuild) the MJPEG URL.
       *
       * The stream is a `multipart/x-mixed-replace` response, so the browser's own
       * image pipeline decodes and composites every part while the panel thread
       * never touches a pixel — that is the entire reason this transport exists.
       * A generation counter rides in the query so a reconnect is a genuinely new
       * request rather than a cached or half-dead one.
       *
       * The URL stays **relative on purpose**. The desktop shell serves this page
       * from `dsh-app://app` and forwards every other `/api/*` path to the Host
       * while injecting the authenticated cookie — that is how every JSON call
       * here already works. An absolute `http://127.0.0.1:<port>/…` image request
       * leaves that path, arrives at the Host directly, and the Host's trust fence
       * sees `Sec-Fetch-Site: cross-site` and answers 403 before authentication is
       * even consulted. Relative also means the identical code works in a plain
       * browser, where the page origin *is* the Host, and where the forwarded
       * response body stays a stream instead of being buffered.
       */
      useEffect(() => {
        // `visible` must be part of this gate. The socket already stops when the
        // panel is hidden, but an `<img>` left mounted keeps pulling the whole
        // stream down the wire — the host keeps encoding and the browser keeps
        // decoding for a picture nobody can see. Dropping the URL unmounts the
        // element, which closes the HTTP response, which tells the hub that this
        // session no longer has a viewer.
        if (transport !== 'mjpeg' || open !== true || visible !== true || sessionId === '') {
          setLiveUrl('')
          return
        }
        setLiveUrl(`${MJPEG_PATH}?session=${encodeURIComponent(sessionId)}&g=${liveGeneration}`)
      }, [transport, open, visible, sessionId, liveGeneration])

      /**
       * Retry a broken stream with exponential backoff.
       *
       * A rejected request fires `error` at once, so a flat retry turns one
       * misconfiguration into a request per second for as long as the panel stays
       * open — that is exactly what filled the trace file. The counter resets on
       * the first decoded frame, so a genuine drop still reconnects promptly.
       */
      const liveFailures = useRef(0)
      const reconnectLive = useCallback(() => {
        liveFailures.current += 1
        const delay = Math.min(700 * 2 ** (liveFailures.current - 1), 8000)
        window.setTimeout(() => setLiveGeneration((generation) => generation + 1), delay)
      }, [])

      /**
       * Prove that a frame actually arrived.
       *
       * A `multipart/x-mixed-replace` image is *still loading* while the stream is
       * open, so `load` may never fire at all — waiting for it would leave the
       * panel stuck on「等待画面」forever. `naturalWidth` becomes non-zero as soon
       * as the first part has been decoded, so poll it briefly instead.
       */
      useEffect(() => {
        if (transport !== 'mjpeg' || liveUrl === '') return undefined
        setHasFrame(false)
        const timer = window.setInterval(() => {
          const image = surfaceRef.current
          if (!image || image.naturalWidth === 0) return
          window.clearInterval(timer)
          liveFailures.current = 0
          setHasFrame(true)
          setFailure(undefined)
        }, 250)
        return () => window.clearInterval(timer)
      }, [transport, liveUrl])

      /**
       * State poll for everything the socket cannot tell us yet: whether this
       * session has a tab at all, and what it shows while the socket is down
       * (reconnecting, or the host restarted). It stays out of the way while the
       * socket is live, which pushes state itself.
       */
      useEffect(() => {
        if (sessionId === '') return undefined
        let cancelled = false
        const tick = async () => {
          const socket = socketRef.current
          if (socket !== null && socket.readyState === 1) return
          try {
            const payload = await requestJson(`${STATE_PATH}?session=${encodeURIComponent(sessionId)}`)
            if (cancelled) return
            applySnapshot(snapshotFromState(payload))
          } catch {
            /* the GUI may be reloading; the next tick recovers */
          }
        }
        void tick()
        const timer = setInterval(() => void tick(), STATE_POLL_MS)
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [sessionId, applySnapshot])

      /**
       * Drain the bytes the guest parked after a download link was clicked.
       *
       * The page's hook logs `__DEB_DL_READY__` to its console the moment an item is
       * queued; the panel listens on the guest's `console-message` event and only
       * then asks for the queue. This replaced an `executeJavaScript` round-trip
       * every second that answered `null` for the entire lifetime of the page.
       * The host has already cancelled the real download, so this is the only path.
       */
      useEffect(() => {
        if (NATIVE_VIEW !== true || open !== true || nativeReady !== true) return undefined
        const element = viewRef.current
        if (element === null || element === undefined) return undefined
        const drain = async () => {
          let batch
          try {
            batch = await element.executeJavaScript(
              '(() => { const q = window.__debDownloadQueue; if (!Array.isArray(q) || q.length === 0) return []; return q.splice(0) })()',
            )
          } catch {
            return
          }
          if (!Array.isArray(batch)) return
          for (const item of batch) {
            if (item === null || item === undefined) continue
            if (item.state !== 'ready') {
              flash(`下载失败：${item.reason ?? '未知原因'}`)
              continue
            }
            send({ type: 'download', name: item.name ?? '', base64: item.base64, size: item.size })
          }
        }
        const onConsole = (event) => {
          const text = String(event?.message ?? '')
          if (text.includes('__DEB_DL_READY__')) void drain()
        }
        element.addEventListener('console-message', onConsole)
        // The hook is injected on the same dom-ready that flips nativeReady; drain
        // once on attach so an item queued a tick earlier is not stranded.
        void drain()
        return () => element.removeEventListener('console-message', onConsole)
      }, [open, nativeReady, send, flash])

      /**
       * Mount the native surface.
       *
       * This is the architecture change in one effect: the panel shows a real
       * Chromium guest instead of a JPEG of one. The element is created by hand
       * (React rendering `<webview>` took the entire panel down), and the host only
       * lets it attach because it carries a lease from the browser bridge.
       */
      useEffect(() => {
        if (NATIVE_VIEW !== true || open !== true) return undefined
        // A page the host put into a real window is not this panel's to mount:
        // a guest here wins tool routing and the agent would drive the panel copy.
        if (windowed === true) return undefined
        const stage = stageRef.current
        if (stage === null || stage === undefined) return undefined
        let cancelled = false
        let element
        let loaded = false
        let grantedLease
        let grantedBridge
        let unsubscribeOpen
        let fitTimer
        let fitObserver
        const report = (name, extra) => send({ type: 'probe', data: { stage: name, ...extra } })
        /**
         * Report a page size once per real change.
         *
         * One sidebar resize fires the fit four times — element resize, observer,
         * dom-ready, did-finish-load — each carrying identical numbers, and the
         * trace file was where you noticed. 300 ms of debounce collapses the burst;
         * an identical payload is dropped outright.
         */
        const SIZE_DEBOUNCE_MS = 300
        let lastSizeKey = ''
        let sizeTimer
        const reportSize = (size) => {
          const key = `${size.elementW}x${size.elementH}/${size.innerW}/${size.scrollW}`
          if (key === lastSizeKey) return
          if (sizeTimer !== undefined) clearTimeout(sizeTimer)
          sizeTimer = setTimeout(() => {
            sizeTimer = undefined
            // The panel may be unmounted by now: a probe about a page nobody is
            // looking at is noise in the trace file.
            if (cancelled) return
            if (key === lastSizeKey) return
            lastSizeKey = key
            report('size', size)
          }, SIZE_DEBOUNCE_MS)
        }
        let attempts = 0
        let gaveUp = false
        const start = () => {
          if (cancelled || gaveUp) return
          // `send()` drops messages until the socket is up, and the socket is the
          // only channel to the host's log; retry instead of reporting into the void.
          const socket = socketRef.current
          if (socket === null || socket.readyState !== 1) {
            attempts += 1
            // This loop used to be silent and endless: the panel said 「连接中」
            // while no dial, no acquire and no log line were happening at all. It
            // now says what it waits for, and gives up loudly instead of politely.
            setMountStage(`${dict.mountWaitSocket}（${attempts}）`)
            if (attempts > 60) {
              gaveUp = true
              report('mount-no-socket', { attempts })
              setMountStage(dict.mountNoSocket)
              return
            }
            setTimeout(start, 250)
            return
          }
          attempts = 0
          setMountStage(dict.mountAcquire)
          const desktop = globalThis.dshDesktop
          const bridge = desktop?.browser
          if (bridge === undefined || typeof bridge.acquire !== 'function') {
            report('no-browser-bridge', { hasDshDesktop: typeof desktop })
            return
          }
          // A fixed workspace key is exactly right: it is only the storage identity,
          // and every session sharing one login store is the point.
          bridge
            .acquire('dsh-embedded-browser')
            .then((grant) => {
              const leaseId = grant?.lease
              if (cancelled) {
                // The lease arrived after this effect was torn down. Nothing else
                // will ever free it: cleanup ran before `grantedLease` existed, and
                // a leaked lease leaves the *next* mount waiting for a browser that
                // never arrives — which is exactly the silent 「连接中」 measured on
                // 2026-11-27, one switch-away per leak.
                try {
                  bridge.release?.(leaseId)?.catch?.(() => {})
                } catch {
                  /* the host may already be gone */
                }
                return
              }
              const partition = grant?.partition
              if (typeof leaseId !== 'string' || typeof partition !== 'string') {
                report('bad-grant', { leaseId: String(leaseId), partition: String(partition) })
                return
              }
              grantedLease = leaseId
              grantedBridge = bridge
              try {
                element = document.createElement('webview')
                element.className = 'deb-native'
                element.setAttribute('partition', partition)
                // Without this a page can enter "web fullscreen" (a CSS trick that only
                // fills its own box) but never real fullscreen, because the request is
                // refused at the guest boundary. The panel is still the ceiling — the
                // host decides whether to honour it — but the attribute is what makes
                // the request arrive at all.
                element.setAttribute('allowfullscreen', '')
                element.setAttribute('src', `about:blank#${leaseId}`)
                stage.appendChild(element)
                viewRef.current = element
              } catch (error) {
                report('attach-threw', { message: String(error?.message ?? error) })
                return
              }
              // The human's own navigation must reach the host, or the AI would keep
              // operating the page it opened while the human looks at another one.
              const publish = (url) => {
                if (typeof url !== 'string' || url === '') return
                // The guest starts on `about:blank#<lease>`; that is plumbing, not a
                // page, and reporting it would send the host's browser to a blank tab.
                if (url.startsWith('about:')) return
                // Diagnostic: one click that opens "two or three videos" means the
                // guest really navigated that many times. The only way to tell is to
                // read the sequence, so every guest navigation is logged.
                report('guest-nav', { url: url.slice(0, 160) })
                viewUrlRef.current = url
                // A new document's title arrives via `page-title-updated`, which
                // Chromium fires *after* did-navigate. Keeping the previous page's
                // title here would report the old title for the new URL and
                // overwrite the host record with it.
                viewTitleRef.current = ''
                setViewUrl(url)
                // A navigation this panel caused itself must not be reported back as
                // the human's: the echo would make the host follow its own command.
                if (hostUrlRef.current === url) return
                send({ type: 'view-nav', url })
              }
              element.addEventListener('dom-ready', () => {
                setNativeReady(true)
                setMountStage('')
                // A new document has no click hook; re-arm it on every page. This only
                // injects script — it never calls `loadURL`, so it cannot cause the
                // reload loop that the first-load guard below exists for.
                void element.executeJavaScript(DOWNLOAD_HOOK_JS).catch(() => {})
                // `dom-ready` fires after **every** navigation, so loading here
                // unconditionally made the guest reload itself in a loop.
                if (loaded === true) return
                loaded = true
                const initial = statusUrlRef.current
                if (initial === '') return
                hostUrlRef.current = initial
                element
                  .loadURL(initial)
                  .catch((error) => report('first-load-failed', { message: String(error?.message ?? error) }))
              })
              element.addEventListener('did-navigate', (event) => publish(event?.url))
              element.addEventListener('did-navigate-in-page', (event) => {
                if (typeof event?.url !== 'string' || event.url === '') return
                viewUrlRef.current = event.url
                setViewUrl(event.url)
              })
              element.addEventListener('page-title-updated', (event) => {
                if (typeof event?.title !== 'string') return
                viewTitleRef.current = event.title
                setViewTitle(event.title)
                // Sync the title of the page this guest is on. The host ignores a
                // repeat of the same URL + title, and this also covers host-initiated
                // navigations whose publish above stays silent.
                const currentUrl = viewUrlRef.current
                if (/^https?:\/\//i.test(currentUrl)) send({ type: 'view-nav', url: currentUrl, title: event.title })
              })
              element.addEventListener('did-fail-load', (event) =>
                report('did-fail-load', { code: event?.errorCode, desc: event?.errorDescription }),
              )
              /**
               * Make a desktop-width page fit, and report the two numbers that decide
               * whether that is even the right diagnosis.
               *
               * `elementW` is the box the panel gives the guest; `innerW` is the CSS
               * viewport the page sees; `scrollW` is how wide the page insists on
               * being. If they disagree the panel is being lied to about its own size;
               * if `scrollW` is simply larger, the site just is that wide.
               */
              const fitGuest = async () => {
                if (cancelled) return
                const current = viewRef.current
                if (current === null || current === undefined) return
                const rect = current.getBoundingClientRect()
                if (rect.width < 120) return
                let info
                try {
                  info = await current.executeJavaScript(
                    '({ w: window.innerWidth || 0, '
                      + 'sw: (document.documentElement && document.documentElement.scrollWidth) || 0, '
                      + 'dpr: window.devicePixelRatio || 1 })',
                  )
                } catch {
                  return
                }
                const innerWidth = Number(info?.w ?? 0)
                if (innerWidth <= 0) return
                const scrollWidth = Number(info?.sw ?? 0)
                reportSize({
                  elementW: Math.round(rect.width),
                  elementH: Math.round(rect.height),
                  innerW: innerWidth,
                  scrollW: scrollWidth,
                })
                // A manual zoom owns the page until the percentage control hands it
                // back: re-fitting underneath a deliberate zoom would undo it.
                if (FIT_WIDTH !== true || manualZoomRef.current !== null) return
                // The page needs `needed` CSS pixels; the panel offers `rect.width`.
                const needed = Math.max(innerWidth, scrollWidth)
                const zoom = Math.max(0.4, Math.min(1.25, rect.width / needed))
                if (Math.abs(zoom - 1) < 0.02) {
                  applyZoom(1)
                  return
                }
                applyZoom(zoom)
              }
              // The zoom controls live in the toolbar and have to be able to hand
              // the page back to this fit, which is defined inside this effect.
              fitPageRef.current = () => void fitGuest()
              element.addEventListener('did-finish-load', () => void fitGuest())
              element.addEventListener('dom-ready', () => void fitGuest())
              // A panel that is resized (the Sidebar is draggable) must re-fit; the
              // guest itself never sees that resize.
              if (typeof ResizeObserver === 'function') {
                fitObserver = new ResizeObserver(() => {
                  if (fitTimer !== undefined) clearTimeout(fitTimer)
                  fitTimer = setTimeout(() => void fitGuest(), 250)
                })
                fitObserver.observe(stage)
              }
              // Links that ask for a new window (`target="_blank"`, `window.open`)
              // are routed to the lease holder by the host, because a plugin cannot
              // open a real second window. Dropping them is exactly the "clicking a
              // video does nothing" report — the page scrolls, the click lands, and
              // the navigation goes nowhere. So follow the request in place.
              // One click must produce exactly one navigation. It can arrive twice —
              // once as the link's own same-tab navigation and once as the host's
              // new-window request — and loading both looks like "it opened two or
              // three videos". A short window keyed on the URL collapses them.
              if (typeof bridge.onOpenRequested === 'function') {
                try {
                  unsubscribeOpen = bridge.onOpenRequested(leaseId, (url) => {
                    if (cancelled || typeof url !== 'string' || url === '') return
                    const now = Date.now()
                    const last = guestNavRef.current
                    if (last.url === url && now - last.at < 1500) return
                    guestNavRef.current = { url, at: now }
                    try {
                      element.loadURL(url).catch(() => {})
                    } catch {
                      /* the guest is gone */
                    }
                  })
                } catch {
                  /* older host without the callback */
                }
              }
              // A plugin cannot open a real second window, and this guest's host does
              // not surface new-window requests either (measured: removing this made
              // every `target="_blank"` click do nothing at all). So the only working
              // route is to rewrite the target before the click lands.
              const guard = () => {
                const script = `(() => {
                  if (window.__debLinkGuard === true) return
                  window.__debLinkGuard = true
                  const fix = (root) => {
                    const links = root.querySelectorAll ? root.querySelectorAll('a[target="_blank"]') : []
                    for (const link of links) link.target = '_self'
                  }
                  fix(document)
                  // Rewrite only at click time, in the capture phase. The old
                  // full-tree MutationObserver ran on every DOM insertion on busy
                  // pages (AI Studio, Discord) and showed up as main-thread jank.
                  document.addEventListener('click', (event) => {
                    const origin = event.target
                    if (origin === null || typeof origin.closest !== 'function') return
                    const link = origin.closest('a[target="_blank"]')
                    if (link !== null) link.target = '_self'
                  }, true)
                })()`
                try {
                  element.executeJavaScript?.(script)?.catch?.(() => {})
                } catch {
                  /* the guest cannot execute scripts (yet) */
                }
              }
              element.addEventListener('did-finish-load', guard)
              element.addEventListener('did-navigate', guard)
              report('native-attached', { partition })
              // This panel can now serve the agent's tool calls: it owns the page the
              // human is looking at, and it is a browser sites do not treat as a bot.
              send({ type: 'guest-ready' })
            })
            .catch((error) => report('acquire-failed', { message: String(error?.message ?? error) }))
        }
        const timer = setTimeout(start, 300)
        return () => {
          cancelled = true
          clearTimeout(timer)
          viewRef.current = null
          fitPageRef.current = null
          setNativeReady(false)
          setMountStage('')
          if (fitTimer !== undefined) clearTimeout(fitTimer)
          if (sizeTimer !== undefined) {
            clearTimeout(sizeTimer)
            sizeTimer = undefined
          }
          try {
            fitObserver?.disconnect()
          } catch {
            /* already gone */
          }
          if (typeof unsubscribeOpen === 'function') {
            try {
              unsubscribeOpen()
            } catch {
              /* the host may already be gone */
            }
          }
          try {
            element?.remove()
          } catch {
            /* already detached */
          }
          // A lease is an entry in the host's guest table; leaving it behind leaks
          // one per mount, and the partition only goes away with the last lease.
          if (grantedLease !== undefined) {
            try {
              grantedBridge?.release?.(grantedLease)?.catch?.(() => {})
            } catch {
              /* the host may already be gone */
            }
          }
        }
      }, [open, send, mountNonce, windowed])

      /**
       * Watchdog for a mount that never finishes.
       *
       * The measured failure (2026-11-27) is a panel that is up, whose socket is
       * up, and whose guest either never arrives or never reports ready — after
       * which every tool call silently goes to the invisible browser. One forced
       * remount costs nothing; sitting there forever costs the human's trust in
       * what is on their screen, which is the whole point of the panel.
       */
      useEffect(() => {
        if (NATIVE_VIEW !== true || open !== true) return undefined
        if (windowed === true) return undefined
        const startedAt = Date.now()
        const probe = setTimeout(() => {
          if (nativeReady === true) return
          if (Date.now() - startedAt < 10_000) return
          if (mountNonce >= 3) {
            // Three honest attempts is enough; after that the reason has to be
            // visible rather than retried into a loop.
            send({ type: 'probe', data: { stage: 'mount-watchdog-giveup', nonce: mountNonce } })
            setMountStage(dict.mountStuck)
            return
          }
          send({ type: 'probe', data: { stage: 'mount-watchdog', nonce: mountNonce } })
          setMountNonce((value) => value + 1)
        }, 12_000)
        return () => clearTimeout(probe)
      }, [open, nativeReady, mountNonce, send, dict.mountStuck, windowed])

      /**
       * Follow the host, but only when the AI itself navigated.
       *
       * The host's URL is not a trustworthy instruction on its own: when the human
       * clicks a link in the guest, the host follows *them*, and its own tab can
       * then bounce (a site redirecting a headless tab back to its home page).
       * Pushing that bounce at the panel is what made one click "open two or three
       * videos" and then land back on the home page. `navSeq` is bumped only by an
       * AI-initiated navigation, so it is the one signal safe to obey.
       */
      useEffect(() => {
        if (NATIVE_VIEW !== true || nativeReady !== true) return
        const element = viewRef.current
        if (element === null || element === undefined) return
        const url = typeof status.url === 'string' ? status.url : ''
        if (url === '' || url.startsWith('about:')) return
        // First paint. The panel can mount before the host has a page (a refresh
        // with the browser not opened yet), and in that case `dom-ready` saw no URL
        // and the sequence never moves — without this the guest would sit on
        // about:blank forever, and the panel would look broken.
        if (viewUrlRef.current === '') {
          hostUrlRef.current = url
          try {
            element.loadURL(url).catch(() => {})
          } catch {
            /* the guest may be mid-teardown */
          }
          return
        }
        const seq = status.navSeq
        if (typeof seq !== 'number') return
        if (seq === appliedNavSeqRef.current) return
        appliedNavSeqRef.current = seq
        // The guest may already be exactly here (the AI navigated to the page the
        // human is on); loading it again would only cost a reload.
        if (viewUrlRef.current === url) return
        hostUrlRef.current = url
        try {
          element.loadURL(url).catch(() => {})
        } catch {
          /* the guest may be mid-teardown */
        }
      }, [status, nativeReady])

      /**
       * The wheel must reach the page instead of scrolling the GUI behind the
       * picture. React registers `wheel` passively at its root, where
       * `preventDefault()` is a no-op, so this one listener is attached natively.
       *
       * It goes on the **stage**, not on the canvas. With the `mjpeg` transport
       * the pixels are an `<img>` and there is no canvas at all — `canvasRef` is
       * only assigned in the canvas branch — so a listener bound to the canvas
       * never ran, and the wheel silently did nothing. That was the "鼠标没法控制
       * 上下滑动" report: the page was scrollable the whole time. The stage is the
       * one element that exists in both transports and is never replaced.
       */
      useEffect(() => {
        if (open !== true) return undefined
        // A native guest handles its own wheel; forwarding it to the host as well
        // would scroll the page twice (and cancel the native one with preventDefault).
        if (NATIVE_VIEW) return undefined
        const stage = stageRef.current
        if (stage === null || typeof stage.addEventListener !== 'function') return undefined
        const onWheel = (event) => {
          event.preventDefault()
          const point = toPageCoords(event)
          send({ type: 'input', kind: 'wheel', x: point.x, y: point.y, deltaX: event.deltaX, deltaY: event.deltaY })
        }
        stage.addEventListener('wheel', onWheel, { passive: false })
        return () => stage.removeEventListener('wheel', onWheel)
      }, [open, send, sessionId])

      // Focus the keyboard sink as soon as a picture exists, so typing works
      // without an extra click (a click also focuses it — see onPointerDown).
      // A native guest takes the keyboard itself, so stealing focus from it here
      // would make typing go nowhere.
      useEffect(() => {
        if (open !== true || NATIVE_VIEW) return undefined
        const timer = setTimeout(() => sinkRef.current?.focus?.(), 120)
        return () => clearTimeout(timer)
      }, [open])

      /** A human arriving (or leaving) the page changes whether we want frames. */
      useEffect(() => {
        if (sessionId === '') return undefined
        const onVisibility = () => {
          const socket = socketRef.current
          if (socket === null || socket.readyState !== 1) return
          if (document.visibilityState === 'hidden') socket.send(JSON.stringify({ type: 'blur' }))
          else if (NATIVE_VIEW) {
            // Nothing to repaint: the guest is drawn by the host process.
          } else {
            socket.send(JSON.stringify({ type: 'focus' }))
            socket.send(JSON.stringify({ type: 'play' }))
          }
        }
        document.addEventListener('visibilitychange', onVisibility)
        return () => document.removeEventListener('visibilitychange', onVisibility)
      }, [sessionId])

      /**
       * Answer a takeover request: over the socket when it is open, otherwise over
       * the HTTP endpoint, so a request can still be settled while the picture is
       * reconnecting.
       */
      const sendOrPost = (message, body) => {
        const socket = socketRef.current
        if (socket !== null && socket.readyState === 1) {
          socket.send(JSON.stringify(message))
          return
        }
        void requestJson(DONE_PATH, { method: 'POST', body }).catch(() => {})
      }

      /** 「我已完成」: settle the pending request without a reply. */
      const finishHuman = () => {
        const requestId = human?.id
        if (requestId === undefined) return
        sendOrPost({ type: 'human-done', requestId }, { id: requestId })
        setHuman(undefined)
      }

      /** Reply: settles the request with a note the waiting tool call receives. */
      const submitReply = () => {
        const requestId = human?.id
        const text = reply.trim()
        if (requestId === undefined || text === '') return
        sendOrPost({ type: 'human-reply', requestId, text }, { id: requestId, text })
        setReply('')
        setHuman(undefined)
      }

      /** Empty state: open this session's tab, then let the socket take over. */
      const openBrowser = async () => {
        if (sessionId === '') return
        setBusy(true)
        try {
          const payload = await requestJson(OPEN_PATH, { method: 'POST', body: { sessionId } })
          applySnapshot(snapshotFromState(payload))
          setFailure(undefined)
        } catch (error) {
          setFailure(String(error?.message ?? error))
        } finally {
          setBusy(false)
        }
      }

      /** Toolbar close: discards the page, so it always asks first. */
      const closeTab = async () => {
        if (sessionId === '') return
        if (typeof window.confirm === 'function' && !window.confirm(dict.closeTabConfirm)) return
        setBusy(true)
        try {
          await requestJson(CLOSE_PATH, { method: 'POST', body: { sessionId } })
          setHasFrame(false)
          setFailure(undefined)
          applySnapshot({ open: false, running: status.running !== false, url: null, title: null, human: null, stream: null })
        } catch (error) {
          setFailure(String(error?.message ?? error))
        } finally {
          setBusy(false)
        }
      }

      /**
       * Toolbar navigation against the native guest.
       *
       * The guest has its own history stack, and it is the one the human sees, so
       * back/forward must move *it* — driving the host instead would move a page
       * nobody is looking at. When the guest cannot go that way, the host is asked,
       * which is also how a page that only exists in the host's tab is reached.
       */
      const viewNav = (action) => {
        const element = viewRef.current
        const fallback = () => send({ type: 'nav', action })
        if (element === null || element === undefined) {
          fallback()
          return
        }
        try {
          if (action === 'back') {
            if (element.canGoBack?.() === true) element.goBack()
            else fallback()
          } else if (action === 'forward') {
            if (element.canGoForward?.() === true) element.goForward()
            else fallback()
          } else {
            element.reload()
          }
        } catch {
          fallback()
        }
      }

      /**
       * Open whatever is in the address bar.
       *
       * Without this the panel is a picture of a browser: the AI can go somewhere
       * and the human can watch, but the human cannot open a page of their own.
       */
      const goToAddress = () => {
        const raw = addressDraft.trim()
        if (raw === '') return
        // A bare `example.com` is an address, not a search term. Only honour a scheme
        // when there really is one, or `localhost:3000` would be read as `localhost:`.
        const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
        // Something with a dot and a plausible TLD is treated as a host; anything else
        // ("bilibili", "今天天气") is a search, which is what a browser address bar does.
        const looksLikeHost = !/\s/.test(raw) && /^[^\s/]+\.[a-z]{2,}([/:?].*)?$/i.test(raw)
        const target = hasScheme
          ? raw
          : looksLikeHost
            ? `https://${raw}`
            : `https://cn.bing.com/search?q=${encodeURIComponent(raw)}`
        setAddressEditing(false)
        const element = viewRef.current
        if (element !== null && element !== undefined) {
          // The guest is the truth: load it there, and let `did-navigate` tell the
          // host to follow. Clearing `hostUrlRef` is what marks this as the human's
          // own navigation rather than an echo of a host command.
          hostUrlRef.current = ''
          try {
            element.loadURL(target).catch(() => {})
          } catch {
            /* the guest is gone */
          }
          return
        }
        // Nothing is open in this session yet; let the host create the tab.
        send({ type: 'open', url: target })
      }

      /**
       * Poll an in-guest condition until it holds or the budget runs out.
       *
       * Polling beats an observer here: the condition may be a selector, a URL or a
       * script result, and one 120 ms tick covers all three without leaving anything
       * behind on a page the agent may navigate away from.
       */
      const guestWait = async (run, params) => {
        const op = String(params?.op ?? 'delay')
        const timeoutMs = Math.max(0, Number(params?.timeoutMs ?? 10_000))
        const started = Date.now()
        if (op === 'delay') {
          const delay = Math.max(0, Number(params?.ms ?? params?.timeoutMs ?? 0))
          await new Promise((resolve) => setTimeout(resolve, delay))
          return { op: 'delay', waited: true, waitedMs: delay }
        }
        if (op === 'selector') {
          const selector = String(params?.selector ?? '')
          if (selector === '') throw new Error('op=selector needs a selector')
          for (;;) {
            const seen = await run(`(() => {
              const node = document.querySelector(${JSON.stringify(selector)})
              if (node === null) return false
              const style = getComputedStyle(node)
              return Boolean(node.offsetWidth || node.offsetHeight || node.getClientRects().length) && style.visibility !== 'hidden'
            })()`)
            if (seen === true) return { op, selector, waited: true, state: 'visible' }
            if (Date.now() - started > timeoutMs) throw new Error(`wait for ${JSON.stringify(selector)} timed out after ${timeoutMs}ms`)
            await new Promise((resolve) => setTimeout(resolve, 120))
          }
        }
        if (op === 'url') {
          const pattern = String(params?.pattern ?? '')
          if (pattern === '') throw new Error('op=url needs a pattern')
          const regex = pattern.startsWith('/') && pattern.endsWith('/') ? new RegExp(pattern.slice(1, -1)) : undefined
          for (;;) {
            const current = String(await run('location.href'))
            const hit = regex !== undefined ? regex.test(current) : current.includes(pattern)
            if (hit) return { op, pattern, waited: true, url: current }
            if (Date.now() - started > timeoutMs) throw new Error(`wait for url ${pattern} timed out after ${timeoutMs}ms`)
            await new Promise((resolve) => setTimeout(resolve, 120))
          }
        }
        if (op === 'function') {
          const expression = String(params?.expression ?? '')
          if (expression === '') throw new Error('op=function needs an expression')
          for (;;) {
            const hit = await run(`(() => { try { return Boolean(${expression}) } catch { return false } })()`)
            if (hit === true) return { op, expression, waited: true }
            if (Date.now() - started > timeoutMs) throw new Error(`wait for expression ${expression} timed out after ${timeoutMs}ms`)
            await new Promise((resolve) => setTimeout(resolve, 120))
          }
        }
        if (op === 'load') {
          for (;;) {
            const state = String(await run('document.readyState'))
            if (state === 'complete') return { op, waited: true, readyState: state }
            if (Date.now() - started > timeoutMs) throw new Error(`wait for load timed out after ${timeoutMs}ms (readyState=${state})`)
            await new Promise((resolve) => setTimeout(resolve, 120))
          }
        }
        throw new Error(`unsupported wait op ${JSON.stringify(op)}; use delay, selector, url, function or load`)
      }

      /**
       * Run one operation inside the guest on behalf of the agent.
       *
       * The panel owns the page, so every question about that page has to be answered
       * here. DOM reads go through `executeJavaScript`; anything that must look like a
       * real user action goes through `sendInputEvent`, because a synthetic event
       * carries `isTrusted === false` and plenty of pages ignore those.
       */
      /**
       * Move this page between surfaces on the agent's request.
       *
       * The element is untouched — the Sidebar re-homes the *tab*, which keeps its
       * id and its body, so the live `<webview>` (scroll position, typed text, the
       * page the agent is working on) survives the move. `window` is not a Sidebar
       * operation at all: it belongs to a deployment whose browser is a real window.
       */
      const presentSurface = (mode) => {
        const side = props.sidebarRef?.current
        const wanted = String(mode ?? '')
        if (wanted === 'float') {
          if (typeof side?.float !== 'function' || floatTabId === undefined) {
            throw new Error('present: this Sidebar build cannot float the tab')
          }
          const already = floated === true || ourFloatRef.current === true
          let returned
          if (floated !== true) returned = side.float(floatTabId)
          // A dock needs the *floating* pane's id, and `panel.id` in props is the
          // pane the tab came from — docking that is a silent no-op (measured: the
          // panel stayed 380x165 while the host was told "sidebar"). If the
          // Sidebar hands back the new pane, keep it; the probe records the shape
          // so the guess can be replaced by a fact.
          const paneId = returned?.paneId ?? returned?.pane?.id ?? returned?.id
          if (typeof paneId === 'string' && paneId !== '') ourFloatPaneRef.current = paneId
          send({
            type: 'probe',
            data: {
              stage: 'float-return',
              kind: typeof returned,
              paneId: typeof paneId === 'string' ? paneId : '-',
              keys: returned !== null && typeof returned === 'object' ? Object.keys(returned).join(',') : '-',
            },
          })
          ourFloatRef.current = true
          send({ type: 'surface', floating: true })
          return { layer: 'float', moved: already !== true }
        }
        if (wanted === 'sidebar') {
          if (typeof side?.dock !== 'function' || floatPaneId === undefined) {
            throw new Error('present: this Sidebar build cannot dock the floating panel')
          }
          const wasFloating = floated === true || ourFloatRef.current === true
          const pane = ourFloatPaneRef.current ?? floatPaneId
          if (wasFloating) side.dock(pane)
          ourFloatRef.current = false
          ourFloatPaneRef.current = undefined
          send({ type: 'surface', floating: false })
          return { layer: 'sidebar', moved: wasFloating, pane: pane === floatPaneId ? 'props' : 'returned' }
        }
        if (wanted === 'window') {
          throw new Error('present: window is not a panel operation — this deployment\'s browser is not headed, so it has no window to show; set mode: "headed" to give it one')
        }
        throw new Error(`present: unknown mode ${JSON.stringify(mode)} (sidebar | float | window)`)
      }

      const runGuestCall = async (method, params) => {
        const element = viewRef.current
        if (element === null || element === undefined) {
          throw new Error('guest-unavailable: the native panel is not mounted')
        }
        const run = async (expression, userGesture = false) => await element.executeJavaScript(expression, userGesture)
        /** A JS expression resolving to the target node, from index or selector. */
        /**
         * A JS expression resolving to the target node, from index or selector.
         *
         * An index whose marker is gone is retried through the loc the snapshot
         * recorded for it — a framework re-render replaces the node (dropping the
         * attribute) without moving the element. Tag and label must agree before
         * the retry is accepted: clicking a neighbour is worse than asking for a
         * fresh snapshot.
         */
        const pick = (args) => {
          if (typeof args?.index === 'number') {
            const index = Number(args.index)
            return `(() => {
              let node = document.querySelector('[data-deb-index="${index}"]')
              if (node !== null) return node
              const refs = globalThis.__debRefs
              const ref = Array.isArray(refs) ? refs[${index}] : undefined
              if (ref === undefined || typeof ref.loc !== 'string') return null
              let selector
              if (ref.loc.indexOf('css:') === 0) selector = ref.loc.slice(4)
              else if (ref.loc.indexOf('href:') === 0) {
                selector = 'a[href="' + String(ref.loc.slice(5)).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"') + '"]'
              } else return null
              try { node = document.querySelector(selector) } catch { return null }
              if (node === null || node.tagName.toLowerCase() !== ref.tag) return null
              const label = String(node.getAttribute('aria-label') || node.getAttribute('placeholder') || node.innerText || node.value || '').replace(/\\s+/g, ' ').trim()
              if (ref.label && label && label.indexOf(ref.label.slice(0, 24)) !== 0) return null
              node.setAttribute('data-deb-index', '${index}')
              return node
            })()`
          }
          const selector = typeof args?.selector === 'string' ? args.selector.trim() : ''
          if (selector === '') throw new Error('name the element with index (from a snapshot) or selector')
          return `document.querySelector(${JSON.stringify(selector)})`
        }
        /** Resolve the node, scroll it into view, and report where it really is. */
        const pointOf = async (args) => {
          const point = await run(`(() => {
            // A collapsed panel is 0x0: coordinates then mean nothing, but the DOM
            // still answers every question, so a click "succeeds" and does nothing.
            // Measured 2026-11-28: three clicks reported verified=true against a
            // 0x0 panel and not one event arrived at the page.
            if (innerWidth <= 0 || innerHeight <= 0) return { collapsed: true }
            const node = ${pick(args)}
            if (node === null) return null
            node.scrollIntoView({ block: 'center', inline: 'center' })
            const rect = node.getBoundingClientRect()
            const style = getComputedStyle(node)
            if (style.display === 'none' || style.visibility === 'hidden') return { hidden: true }
            if (rect.width === 0 && rect.height === 0) return { hidden: true }
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, w: rect.width, h: rect.height }
          })()`)
          if (point === null) {
            throw new Error(
              `no element matches ${args?.selector ?? `#${args?.index}`} — the page changed after the snapshot that numbered it (a navigation, a re-render, or a newer snapshot renumbered them); call browser_embedded_snapshot again`,
            )
          }
          if (point.collapsed === true) throw new Error(dict.panelCollapsed)
          if (point.hidden === true) throw new Error('element is hidden (display:none or zero size)')
          return point
        }
        /**
         * A hand-supplied viewport point, if the call named one.
         *
         * Coordinates are the only way into a cross-origin frame: this document
         * cannot query inside it, but the panel injects real input at a point and
         * the browser routes that input to whichever renderer owns the point.
         */
        const explicitPoint = async (args) => {
          const x = Number(args?.x)
          const y = Number(args?.y)
          if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined
          const size = await run('({ w: innerWidth, h: innerHeight })')
          if (size.w <= 0 || size.h <= 0) throw new Error(dict.panelCollapsed)
          const px = Math.round(x)
          const py = Math.round(y)
          if (px < 0 || py < 0 || px >= size.w || py >= size.h) {
            throw new Error(`(${px},${py}) is outside the ${size.w}x${size.h} viewport — x and y are viewport CSS pixels, not screenshot pixels`)
          }
          return { x: px, y: py, explicit: true }
        }
        const pointFor = async (args) => (await explicitPoint(args)) ?? (await pointOf(args))
        /** What sits under a point, measured before anything is dispatched. */
        const hitAt = async (point) => {
          const hit = await run(`(() => {
            const node = document.elementFromPoint(${point.x}, ${point.y})
            if (node === null) return null
            const tag = node.tagName.toLowerCase()
            const frame = tag === 'iframe' || tag === 'frame'
            let frameReadable
            if (frame) {
              // 面板里跨域 frame 是独立进程：这里的输入进不去（实测同源能中、
              // 跨域一下都不中）。把「读不到」报上去，免得调用方以为点空了。
              try {
                const doc = node.contentDocument
                frameReadable = Boolean(doc && doc.body && !/^about:/.test(String((doc.location && doc.location.href) || '')))
              } catch { frameReadable = false }
            }
            return {
              hit: tag,
              label: String(node.getAttribute('aria-label') || node.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60),
              inFrame: frame ? true : undefined,
              frameReadable,
            }
          })()`)
          return hit ?? undefined
        }
        const withHit = (spot) =>
          spot === undefined
            ? {}
            : {
                hit: spot.hit,
                ...(spot.label === '' ? {} : { label: spot.label }),
                ...(spot.inFrame === true ? { inFrame: true } : {}),
                ...(spot.inFrame === true && spot.frameReadable === false ? { frameReadable: false } : {}),
              }
        /**
         * What covers the target, when the point does not land on it.
         *
         * A popup, a consent overlay or a cookie banner swallows the click and the
         * caller only sees `verified: true`, so it retries the same dead click.
         * Naming the covering node is what turns that into "close it first".
         */
        const occlusionFor = async (args, point) => {
          const occlusion = await run(`(() => {
            const want = ${pick(args)}
            if (want === null) return null
            const hit = document.elementFromPoint(${point.x}, ${point.y})
            if (hit === null) return null
            if (hit === want || want.contains(hit) || hit.contains(want)) return null
            const tag = hit.tagName.toLowerCase()
            const label = String(hit.getAttribute('aria-label') || hit.getAttribute('title') || hit.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60)
            const id = hit.getAttribute('id')
            return { tag, label, ...(id === null ? {} : { selector: '#' + CSS.escape(id) }) }
          })()`)
          return occlusion ?? undefined
        }
        const withOcclusion = (spot) =>
          spot === undefined
            ? {}
            : {
                occludedBy: spot,
                note: `落点被 <${spot.tag}>${spot.label === '' ? '' : ` “${spot.label}”`} 挡住了，这一下实际点在它身上。多半是弹窗、遮罩或 cookie 横幅——先关掉它，再点目标。`,
              }
        /**
         * Page coordinates → input coordinates.
         *
         * `getBoundingClientRect` answers in CSS pixels, but `sendInputEvent` speaks
         * device-independent pixels *before* page zoom. With the fit-to-width zoom
         * active (a desktop-width site scaled into a narrow panel) the two differ by
         * the zoom factor — and ignoring it clicked a different element than the one
         * that was measured.
         */
        const zoomFactor = () => {
          try {
            const zoom = typeof element.getZoomFactor === 'function' ? element.getZoomFactor() : 1
            return typeof zoom === 'number' && Number.isFinite(zoom) && zoom > 0 ? zoom : 1
          } catch {
            return 1
          }
        }
        const toInput = (point) => {
          const zoom = zoomFactor()
          return { x: point.x * zoom, y: point.y * zoom }
        }

        switch (method) {
          case 'present':
            return presentSurface(params?.mode)
          case 'info':
            return await run('({ url: location.href, title: document.title, w: innerWidth, h: innerHeight })')
          case 'eval':
            return await run(String(params?.expression ?? ''), params?.userGesture === true)
          case 'navigate': {
            const url = String(params?.url ?? '')
            if (url === '') throw new Error('navigate needs a url')
            hostUrlRef.current = ''
            await element.loadURL(url)
            await new Promise((resolve) => setTimeout(resolve, params?.settleMs ?? 250))
            return await run('({ url: location.href, title: document.title })')
          }
          case 'back':
            if (element.canGoBack?.() === true) element.goBack()
            return { url: element.getURL?.() ?? '' }
          case 'forward':
            if (element.canGoForward?.() === true) element.goForward()
            return { url: element.getURL?.() ?? '' }
          case 'reload':
            element.reload()
            return { url: element.getURL?.() ?? '' }
          case 'snapshot': {
            // The host decides the policy and passes it down; these defaults only
            // exist so an older host cannot make the panel throw.
            const asked = Number(params?.maxElements)
            const offset = Math.max(0, Math.floor(Number(params?.offset ?? 0)) || 0)
            const floor = Math.max(1, Math.floor(Number(params?.floor ?? 80)) || 80)
            const cap = Math.max(floor, Math.floor(Number(params?.cap ?? 240)) || 240)
            const budget = Math.max(500, Math.floor(Number(params?.budget ?? 12000)) || 12000)
            return await run(
              GUEST_SNAPSHOT_JS
                .replace('__LIMIT__', String(Number.isFinite(asked) && asked > 0 ? Math.floor(asked) : 0))
                .replace('__OFFSET__', String(offset))
                .replace('__FLOOR__', String(floor))
                .replace('__CAP__', String(cap))
                .replace('__BUDGET__', String(budget))
                .replace('__TEXT__', String(Math.max(0, Number(params?.maxChars ?? 4000)))),
            )
          }
          case 'pageInfo':
            return await run(GUEST_PAGE_INFO_JS)
          case 'click': {
            const target = await pointFor(params)
            const spot = await hitAt(target).catch(() => undefined)
            // A hand-supplied point names no element to compare against.
            const occlusion =
              target?.explicit === true ? undefined : await occlusionFor(params, target).catch(() => undefined)
            const point = toInput(target)
            const base = { x: Math.round(point.x), y: Math.round(point.y), button: 'left', clickCount: params?.double === true ? 2 : 1 }
            element.sendInputEvent({ type: 'mouseDown', ...base })
            element.sendInputEvent({ type: 'mouseUp', ...base })
            return { x: base.x, y: base.y, verified: true, ...withHit(spot), ...withOcclusion(occlusion) }
          }
          case 'hover': {
            const target = await pointFor(params)
            const spot = await hitAt(target).catch(() => undefined)
            const point = toInput(target)
            element.sendInputEvent({ type: 'mouseMove', x: Math.round(point.x), y: Math.round(point.y) })
            return { hovered: true, ...withHit(spot) }
          }
          case 'type': {
            const text = String(params?.text ?? '')
            const target = await pointFor(params)
            const spot = await hitAt(target).catch(() => undefined)
            const point = toInput(target)
            const at = { x: Math.round(point.x), y: Math.round(point.y), button: 'left', clickCount: 1 }
            element.sendInputEvent({ type: 'mouseDown', ...at })
            element.sendInputEvent({ type: 'mouseUp', ...at })
            for (const character of text) element.sendInputEvent({ type: 'char', keyCode: character })
            if (params?.submit === true) {
              element.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
              element.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
            }
            return { x: at.x, y: at.y, submitted: params?.submit === true, ...withHit(spot) }
          }
          case 'fill': {
            // The native value setter, so React/Vue observe the change and non-Latin
            // text works (`sendInputEvent` carries one key per event).
            const text = String(params?.text ?? '')
            const filled = await run(`(() => {
              const node = ${pick(params)}
              if (node === null) return { ok: false, reason: 'no such element' }
              if (node.isContentEditable === true) {
                node.focus()
                node.textContent = ${JSON.stringify(text)}
                node.dispatchEvent(new Event('input', { bubbles: true }))
                return { ok: true, value: node.textContent, mode: 'contenteditable' }
              }
              if (!('value' in node)) return { ok: false, reason: 'element has no value property: ' + node.tagName.toLowerCase() }
              const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
              node.focus()
              if (setter) setter.call(node, ${JSON.stringify(text)})
              else node.value = ${JSON.stringify(text)}
              node.dispatchEvent(new Event('input', { bubbles: true }))
              node.dispatchEvent(new Event('change', { bubbles: true }))
              return { ok: true, value: node.value }
            })()`)
            if (filled?.ok !== true) throw new Error(`fill failed: ${filled?.reason ?? 'unknown reason'}`)
            return { value: filled.value }
          }
          case 'press': {
            const raw = String(params?.key ?? '').trim()
            if (raw === '') throw new Error('press needs a key')
            const alias = GUEST_KEYS[raw.toLowerCase()]
            const key = alias !== undefined ? alias : /^[a-z0-9]$/i.test(raw) ? raw.toUpperCase() : raw
            element.sendInputEvent({ type: 'keyDown', keyCode: key })
            element.sendInputEvent({ type: 'keyUp', keyCode: key })
            return { pressed: key }
          }
          case 'scroll': {
            const direction = String(params?.direction ?? 'down').toLowerCase()
            const rect = element.getBoundingClientRect()
            const pixels = Number(params?.pixels ?? 0)
            const delta = pixels > 0 ? pixels : Math.round(0.8 * (rect.height || 800))
            if (direction === 'top' || direction === 'bottom') {
              // `top` used to fall through to the signed branch and scroll *down* one
              // page — the opposite of what was asked, with a success shape returned.
              return await run(`(() => {
                const before = window.scrollY
                const max = Math.max(0, document.documentElement.scrollHeight - window.innerHeight)
                window.scrollTo(window.scrollX, ${direction === 'top' ? 0 : 'max'})
                return { before, after: window.scrollY, max: Math.round(max) }
              })()`)
            }
            const horizontal = direction === 'left' || direction === 'right'
            const sign = direction === 'up' || direction === 'left' ? -1 : 1
            return await run(`(() => {
              const before = ${horizontal ? 'window.scrollX' : 'window.scrollY'}
              window.scrollBy(${horizontal ? `${sign} * ${delta}` : 0}, ${horizontal ? 0 : `${sign} * ${delta}`})
              return { before, after: ${horizontal ? 'window.scrollX' : 'window.scrollY'} }
            })()`)
          }
          case 'clickText': {
            // Click-by-label has to happen in the guest too, or the tool clicks a
            // string in an invisible browser while the human watches a different page.
            // The resolver is the same script the headless tab runs, so the two
            // worlds cannot disagree about what "the element that says X" means.
            const want = String(params?.text ?? '').trim()
            if (want === '') throw new Error('clickText needs some text to look for')
            // Function replacements: the needle is caller text, and `$&`/`$1` in it
            // would otherwise be read as a substitution pattern.
            const raw = await run(
              CLICK_TEXT_PROBE.replace('__INTERACTIVE__', () => JSON.stringify(GUEST_INTERACTIVE))
                .replace('__WANT__', () => JSON.stringify(want))
                .replace('__NEEDLE__', () => JSON.stringify(want.toLowerCase())),
            )
            const found = typeof raw === 'string' ? JSON.parse(raw) : raw
            if (found?.ok !== true) throw new Error(found?.reason ?? `no clickable element matching ${JSON.stringify(want)}`)
            // Measured before the click: afterwards the page may have navigated
            // away from under the pointer.
            const spot = await hitAt({ x: found.x, y: found.y }).catch(() => undefined)
            const point = toInput({ x: found.x, y: found.y })
            const base = { x: Math.round(point.x), y: Math.round(point.y), button: 'left', clickCount: params?.double === true ? 2 : 1 }
            element.sendInputEvent({ type: 'mouseDown', ...base })
            element.sendInputEvent({ type: 'mouseUp', ...base })
            return {
              found: true,
              label: found.label,
              tag: found.tag,
              match: found.match,
              x: base.x,
              y: base.y,
              matches: found.matches,
              ...(found.ambiguous === true ? { ambiguous: true, candidates: found.candidates } : {}),
              verified: true,
              ...(spot === undefined ? {} : { hit: spot.hit }),
            }
          }
          case 'drag': {
            // Both endpoints are measured in one pass: `scrollIntoView` on the drop
            // target would move the source out from under a coordinate taken before it.
            const probe = await run(`(() => {
              const a = ${pick(params?.from)}
              const b = ${pick(params?.to)}
              if (a === null || b === null) return null
              a.scrollIntoView({ block: 'center', inline: 'center' })
              const ra = a.getBoundingClientRect()
              const rb = b.getBoundingClientRect()
              const label = (node) => String(node.getAttribute('aria-label') || node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40)
              return {
                ax: ra.left + ra.width / 2, ay: ra.top + ra.height / 2,
                bx: rb.left + rb.width / 2, by: rb.top + rb.height / 2,
                fromLabel: label(a), toLabel: label(b),
                fromTag: a.tagName.toLowerCase(), toTag: b.tagName.toLowerCase(),
                draggable: a.draggable === true || a.getAttribute('draggable') === 'true',
                payload: a.getAttribute('href') || (a.innerText || '').trim().slice(0, 200),
              }
            })()`)
            if (probe === null) throw new Error('drag could not resolve both endpoints')
            const fromTarget = { found: true, x: Math.round(probe.ax), y: Math.round(probe.ay), tag: probe.fromTag, label: probe.fromLabel }
            const toTarget = { found: true, x: Math.round(probe.bx), y: Math.round(probe.by), tag: probe.toTag, label: probe.toLabel }
            if (probe.draggable === true) {
              // A `<webview>` cannot start an OS drag: Chromium hands `dragstart` to the
              // browser process, the drag loop never begins, and mousedown plus moves
              // therefore produce no `drop` at all (measured on the fixture page). So the
              // event sequence is synthesized: the page's own handlers run, `isTrusted` is
              // false, and that is the price of dragging from inside the panel.
              const outcome = await run(`(() => {
                const a = ${pick(params?.from)}
                const b = ${pick(params?.to)}
                if (a === null || b === null) return { ok: false, reason: 'an endpoint disappeared' }
                const transfer = new DataTransfer()
                transfer.setData('text/plain', ${JSON.stringify(String(probe.payload ?? ''))})
                const href = a.getAttribute('href')
                if (href !== null) transfer.setData('text/uri-list', href)
                transfer.effectAllowed = 'all'
                const fire = (node, type) => node.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }))
                fire(a, 'dragstart')
                fire(b, 'dragenter')
                fire(b, 'dragover')
                // A drop handler that accepts the drag calls preventDefault, which makes
                // dispatchEvent return false. That is the only honest "it landed" signal.
                const notPrevented = fire(b, 'drop')
                fire(a, 'dragend')
                return { ok: true, accepted: notPrevented === false, targetClass: String(b.getAttribute('class') || '') }
              })()`)
              if (outcome?.ok !== true) throw new Error(`drag failed: ${outcome?.reason ?? 'unknown reason'}`)
              return { from: fromTarget, to: toTarget, mode: 'drag-events', accepted: outcome.accepted === true, targetClass: outcome.targetClass }
            }
            const a = toInput({ x: probe.ax, y: probe.ay })
            const b = toInput({ x: probe.bx, y: probe.by })
            const start = { x: Math.round(a.x), y: Math.round(a.y) }
            const end = { x: Math.round(b.x), y: Math.round(b.y) }
            // Hover first, then press: Chromium settles the pointer on the source before
            // the button goes down, which is what makes a pointer drag read as one.
            element.sendInputEvent({ type: 'mouseMove', x: start.x, y: start.y })
            element.sendInputEvent({ type: 'mouseDown', x: start.x, y: start.y, button: 'left', clickCount: 1 })
            const steps = 12
            let lastX = start.x
            let lastY = start.y
            for (let step = 1; step <= steps; step += 1) {
              const x = Math.round(start.x + ((end.x - start.x) * step) / steps)
              const y = Math.round(start.y + ((end.y - start.y) * step) / steps)
              element.sendInputEvent({ type: 'mouseMove', x, y, button: 'left', movementX: x - lastX, movementY: y - lastY })
              lastX = x
              lastY = y
            }
            element.sendInputEvent({ type: 'mouseUp', x: end.x, y: end.y, button: 'left', clickCount: 1 })
            return { from: fromTarget, to: toTarget, mode: 'pointer', steps }
          }
          case 'upload': {
            // A file input cannot be filled from the page (no filesystem), so the node
            // half reads the bytes and hands them over; the page rebuilds real `File`
            // objects and puts them on the input the way a picker would.
            const files = Array.isArray(params?.files) ? params.files : []
            if (files.length === 0) throw new Error('upload needs at least one file')
            const result = await run(`(() => {
              const node = ${pick(params?.target ?? params)}
              if (node === null) return { ok: false, reason: 'no such element' }
              if (node.tagName !== 'INPUT' || node.type !== 'file') {
                return { ok: false, reason: 'target is not an <input type=file>: ' + node.tagName.toLowerCase() }
              }
              const transfer = new DataTransfer()
              for (const file of ${JSON.stringify(files)}) {
                const binary = atob(file.base64)
                const bytes = new Uint8Array(binary.length)
                for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
                transfer.items.add(new File([bytes], file.name, { type: file.type || 'application/octet-stream' }))
              }
              node.files = transfer.files
              node.dispatchEvent(new Event('input', { bubbles: true }))
              node.dispatchEvent(new Event('change', { bubbles: true }))
              return { ok: true, names: [...node.files].map((file) => file.name + ' (' + file.size + 'B)') }
            })()`)
            if (result?.ok !== true) throw new Error(`upload failed: ${result?.reason ?? 'unknown reason'}`)
            return { files: result.names }
          }
          case 'download': {
            // The host cancels `will-download` on this partition, so a real download is
            // impossible; fetching in the page is not a workaround, it is the only side
            // that can carry the site's cookies. The bytes go back over the guest
            // channel and the node half writes them.
            const url = String(params?.url ?? '')
            if (url === '') throw new Error('download needs a url')
            const cap = Math.max(1024, Number(params?.maxBytes) || 32 * 1024 * 1024)
            const fetched = await run(`(async () => {
              try {
                const response = await fetch(${JSON.stringify(url)}, { credentials: 'include' })
                if (response.ok !== true) return { ok: false, reason: 'HTTP ' + response.status }
                const blob = await response.blob()
                if (blob.size > ${cap}) return { ok: false, reason: 'bigger than the ' + ${cap} + '-byte ceiling: ' + blob.size }
                const bytes = new Uint8Array(await blob.arrayBuffer())
                let binary = ''
                for (let index = 0; index < bytes.length; index += 32768) {
                  binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 32768))
                }
                const disposition = response.headers.get('content-disposition') || ''
                const match = /filename\\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)
                return {
                  ok: true,
                  base64: btoa(binary),
                  size: bytes.length,
                  type: blob.type || '',
                  name: match === null ? '' : decodeURIComponent(match[1]),
                }
              } catch (error) {
                return { ok: false, reason: String((error && error.message) || error) }
              }
            })()`, true)
            if (fetched?.ok !== true) throw new Error(`download failed: ${fetched?.reason ?? 'unknown reason'}`)
            return fetched
          }
          case 'http': {
            const url = String(params?.url ?? '')
            if (/^https?:\/\//i.test(url) !== true) throw new Error('url must start with http:// or https://')
            const cap = Math.max(1000, Number(params?.maxBytes) || 200_000)
            const method = String(params?.method ?? 'GET')
            const body = params?.body
            const raw = await run(`(async () => {
              try {
                const response = await fetch(${JSON.stringify(url)}, {
                  method: ${JSON.stringify(method)},
                  headers: ${JSON.stringify(params?.headers ?? {})},
                  ${body === undefined ? '' : `body: ${JSON.stringify(typeof body === 'string' ? body : JSON.stringify(body))},`}
                  credentials: 'include',
                })
                const text = await response.text()
                return JSON.stringify({
                  ok: true,
                  status: response.status,
                  statusText: response.statusText,
                  url: response.url,
                  contentType: response.headers.get('content-type'),
                  truncated: text.length > ${cap},
                  body: text.slice(0, ${cap}),
                })
              } catch (error) {
                return JSON.stringify({ ok: false, reason: String((error && error.message) || error) })
              }
            })()`, true)
            const parsed = JSON.parse(raw)
            if (parsed.ok !== true) throw new Error(`fetch failed: ${parsed.reason}`)
            return parsed
          }
          case 'read': {
            const selector = String(params?.selector ?? '')
            if (selector === '') throw new Error('read needs a selector')
            const what = String(params?.what ?? 'text')
            const attribute = params?.attribute === undefined ? '' : String(params.attribute)
            const value = await run(`(() => {
              const all = document.querySelectorAll(${JSON.stringify(selector)})
              const node = all[0]
              if (node === undefined) return { ok: false }
              const style = getComputedStyle(node)
              const name = ${JSON.stringify(what)}
              const pickValue = (kind) => {
                if (kind === 'html') return String(node.innerHTML || '').slice(0, 20000)
                if (kind === 'value') return node.value !== undefined ? String(node.value) : ''
                if (kind === 'attribute') return node.getAttribute(${JSON.stringify(attribute)}) ?? null
                if (kind === 'visible') return Boolean(node.offsetWidth || node.offsetHeight || node.getClientRects().length) && style.visibility !== 'hidden'
                if (kind === 'enabled') return node.disabled !== true
                if (kind === 'count') return all.length
                return String(node.innerText ?? node.textContent ?? '').replace(/\\s+/g, ' ').trim().slice(0, 20000)
              }
              return { ok: true, what: name, count: all.length, tag: node.tagName.toLowerCase(), result: pickValue(name) }
            })()`)
            if (value?.ok !== true) throw new Error(`no element matches ${JSON.stringify(selector)}`)
            return value
          }
          case 'select': {
            const value = String(params?.value ?? '')
            const chosen = await run(`(() => {
              const node = ${pick(params)}
              if (node === null) return { missing: true }
              const want = ${JSON.stringify(value)}
              for (const option of node.options ?? []) {
                if (option.value === want || option.text === want) {
                  node.value = option.value
                  node.dispatchEvent(new Event('input', { bubbles: true }))
                  node.dispatchEvent(new Event('change', { bubbles: true }))
                  return { value: node.value }
                }
              }
              return { missing: false, value: null, options: [...(node.options ?? [])].map((o) => o.text) }
            })()`)
            if (chosen?.missing === true) throw new Error('select target not found')
            if (chosen?.value === null && Array.isArray(chosen?.options)) {
              throw new Error(`no option matches ${JSON.stringify(value)}; options: ${chosen.options.join(' | ')}`)
            }
            return chosen
          }
          case 'check': {
            const wanted = params?.checked !== false
            const state = await run(`(() => {
              const node = ${pick(params)}
              if (node === null) return { missing: true }
              if (node.checked !== ${wanted}) node.click()
              return { checked: node.checked === true }
            })()`)
            if (state?.missing === true) throw new Error('check target not found')
            return state
          }
          case 'waitFor':
            return await guestWait(run, params)
          case 'screenshot': {
            const image = await element.capturePage()
            const size = image.getSize()
            return { dataUrl: image.toDataURL(), width: size.width, height: size.height }
          }
          default:
            throw new Error(`guest cannot do "${method}"`)
        }
      }

      const onPointerDown = (event) => {
        sinkRef.current?.focus?.()
        canvasRef.current?.setPointerCapture?.(event.pointerId)
        draggingRef.current = true
        const point = toPageCoords(event)
        send({ type: 'input', kind: 'mouse', event: 'down', x: point.x, y: point.y, button: 'left', clickCount: 1 })
      }
      const onPointerUp = (event) => {
        draggingRef.current = false
        const point = toPageCoords(event)
        send({ type: 'input', kind: 'mouse', event: 'up', x: point.x, y: point.y, button: 'left', clickCount: 1 })
      }
      /** Flush the newest coalesced pointer position into the page. */
      const flushMove = () => {
        moveFrameRef.current = 0
        const point = pendingMoveRef.current
        pendingMoveRef.current = undefined
        if (point === undefined) return
        send({ type: 'input', kind: 'mouse', event: 'move', x: point.x, y: point.y, buttons: draggingRef.current ? 1 : 0 })
      }
      const onPointerMove = (event) => {
        // Coalesce instead of dropping. The old 40 ms throttle discarded every
        // event inside its window, which made the cursor visibly jump at 25 Hz
        // and read as "not keeping up"; one send per animation frame is both
        // faster and cheaper on the CDP side.
        pendingMoveRef.current = toPageCoords(event)
        if (moveFrameRef.current === 0) moveFrameRef.current = requestAnimationFrame(flushMove)
      }
      const onKeyDown = (event) => {
        const special = SPECIAL_KEYS[event.key]
        if (special !== undefined) {
          event.preventDefault()
          send({
            type: 'input',
            kind: 'key',
            event: 'down',
            key: special.key,
            code: special.code,
            keyCode: special.keyCode,
            text: special.text,
            modifiers: modifiersOf(event),
          })
          return
        }
        // Everything else is typed: the sink's input event carries the glyph,
        // and IME composition arrives through compositionend.
      }
      const onKeyUp = (event) => {
        const special = SPECIAL_KEYS[event.key]
        if (special === undefined) return
        send({
          type: 'input',
          kind: 'key',
          event: 'up',
          key: special.key,
          code: special.code,
          keyCode: special.keyCode,
          modifiers: modifiersOf(event),
        })
      }
      const onInput = (event) => {
        const text = event.target.value
        event.target.value = ''
        if (text !== '') send({ type: 'input', kind: 'text', text })
      }
      const onCompositionEnd = (event) => {
        const text = event.data
        if (typeof text === 'string' && text !== '') send({ type: 'input', kind: 'text', text })
      }
      const onPaste = (event) => {
        const text = event.clipboardData?.getData?.('text') ?? ''
        if (text !== '') {
          event.preventDefault()
          send({ type: 'input', kind: 'text', text })
        }
      }

      if (sessionId === '') {
        return h('div', { 'data-dsh-embedded-browser': '' }, h('div', { className: 'deb-notice' }, dict.noSession))
      }

      const hostUrl = typeof status.url === 'string' ? status.url : ''
      // With a native guest the guest itself is the truth: it can be on a page the
      // host has not caught up with yet, and showing the host's stale URL would be
      // actively wrong.
      const url = NATIVE_VIEW && viewUrl !== '' ? viewUrl : hostUrl
      const httpUrl = /^https?:\/\//i.test(url) ? url : ''
      /**
       * 「独立窗口」: show this page in a real browser window.
       *
       * A headless Chromium has no window, so the host may restart it with
       * `--headless` off. The profile (and every login in it) survives, and the
       * page comes back on the same URL — the panel reconnects when it does.
       * Unlike 「浏览器打开」, the page stays in the plugin's browser, so the
       * agent can keep operating it.
       */
      const openInWindow = async () => {
        // A failed switch can leave `open` false and the status URL null; retry
        // with the last page the panel knew, so the button never becomes a no-op.
        const targetUrl = httpUrl !== '' ? httpUrl : lastHttpUrlRef.current
        if (targetUrl === '') return
        beginWindowTransition()
        setBusy(true)
        try {
          const answer = await requestJson(OPEN_WINDOW_PATH, { method: 'POST', body: { sessionId, url: targetUrl } })
          if (answer?.ok !== true) throw new Error(String(answer?.error ?? 'refused'))
          // Success is not declared here: the pushed `open: true, windowed: true`
          // state is the proof the window exists, and that is what ends the mask.
          flash(answer.restarted === true ? dict.openWindowRestarted : dict.openWindowDone)
        } catch (error) {
          failWindowTransition(String(error?.message ?? error))
        } finally {
          setBusy(false)
        }
      }
      const title =
        NATIVE_VIEW && viewTitle !== ''
          ? viewTitle
          : typeof status.title === 'string'
            ? status.title
            : ''
      const running = status.running !== false
      const live = connection === 'live'
      const canType = NATIVE_VIEW ? open === true && nativeReady : live && open === true
      const dotState = open === true && live ? (running ? 'online' : 'offline') : connection === 'offline' ? 'offline' : ''
      // Three states, because a blank rate used to be ambiguous: a still page
      // emits no frames at all, so "no number" read the same as "the stream
      // died". `null` means no measurement yet; `0` means measured and still.
      const rateNote = typeof fps !== 'number' ? '' : fps > 0 ? `${fps} fps` : dict.still
      const withRate = (label) => (rateNote === '' ? label : `${label} · ${rateNote}`)
      const barNote =
        open !== true
          ? ''
          : NATIVE_VIEW
            ? // Frame rate is meaningless here: nothing is being streamed. While the
              // guest is not ready, say what it waits for instead of a stage-neutral
              // 「连接中」 that covered four different failures.
              nativeReady
              ? dict.nativeNote
              : mountStage !== ''
                ? mountStage
                : dict.connecting
            : live
              ? streamMode === 'poll'
                ? withRate(dict.pollHint)
                : withRate(dict.connected)
              : connection === 'offline'
                ? dict.offline
                : dict.connecting
      // Typing/pointer help only makes sense while the panel is forwarding input.
      const hint = windowTransition === null && open === true && NATIVE_VIEW !== true ? (live ? dict.instructions : barNote) : ''

      /** Apply a zoom factor to the guest, when the host supports it. */
      const applyZoom = (factor) => {
        currentZoomRef.current = factor
        try {
          viewRef.current?.setZoomFactor?.(factor)
        } catch {
          /* older host without zoom control */
        }
      }

      /**
       * Step the page zoom by one notch.
       *
       * The first manual step starts from whatever the automatic fit settled on, so
       * pressing + never jumps the page somewhere unexpected.
       */
      const stepZoom = (delta) => {
        const next = Math.max(0.5, Math.min(1.5, Math.round((currentZoomRef.current + delta) * 10) / 10))
        manualZoomRef.current = next
        setManualZoom(next)
        applyZoom(next)
      }

      /** Hand the page back to the width-fitting zoom. */
      const resetZoom = () => {
        manualZoomRef.current = null
        setManualZoom(null)
        fitPageRef.current?.()
      }

      /**
       * Flip this conversation's pin.
       *
       * Optimistic on purpose: the tick is a promise about memory, not an
       * operation on the page, so it must feel instant. The host echoes the real
       * value back through the next state push, which overwrites a failed guess.
       */
      const togglePin = () => {
        const next = !pinned
        setPinned(next)
        send({ type: 'residency', pinned: next })
      }

      /** Re-read the site inventory and rules (after opening or changing them). */
      const refreshSites = async () => {
        try {
          setSites(await requestJson(SITES_PATH))
        } catch (error) {
          setSiteNotice(`${dict.sitesLoadFailed}：${error?.message ?? error}`)
        }
      }

      /** Open the settings row and read the live policy from the host. */
      const openSettings = async () => {
        const nextOpen = settingsOpen !== true
        setSettingsOpen(nextOpen)
        setSettingsSaved(false)
        setSiteNotice('')
        if (nextOpen !== true) return
        try {
          setSettings(await requestJson(SETTINGS_PATH))
        } catch (error) {
          flash(`${dict.settingsFailed}：${error?.message ?? error}`)
        }
        await refreshSites()
      }

      /** Apply one policy change; the host answers with the new live values. */
      const changeSettings = async (patch) => {
        try {
          setSettings(await requestJson(SETTINGS_PATH, { method: 'POST', body: patch }))
          setSettingsSaved(true)
          clearTimeout(savedTimerRef.current)
          savedTimerRef.current = setTimeout(() => setSettingsSaved(false), 2500)
        } catch (error) {
          flash(`${dict.settingsFailed}：${error?.message ?? error}`)
        }
      }

      /**
       * 「释放闲置内存」: ask the host to reclaim idle native panels right now.
       * The host decides what "idle" means (unpinned, not watched, no pending
       * hand-over, not in a real window) and answers how many it asked to go.
       */
      const reclaimIdleNow = async () => {
        if (reclaimingIdle === true) return
        setReclaimingIdle(true)
        try {
          const answer = await requestJson(RECLAIM_NOW_PATH, { method: 'POST', body: {} })
          const count = Number(answer?.reclaimed ?? 0)
          if (count > 0) flash(`${dict.reclaimDone}：${count} ${dict.settingsStatusGuestsUnit}`.trimEnd())
          else flash(dict.reclaimNone)
          setSettings(await requestJson(SETTINGS_PATH))
        } catch (error) {
          flash(`${dict.reclaimFailed}：${error?.message ?? error}`)
        } finally {
          setReclaimingIdle(false)
        }
      }

      /**
       * Tick = let the AI back in (drop the rule); untick = revoke it now. The
       * host persists the list and the very next tool call is gated; the
       * person's own clicks are never affected, so this does not touch logins.
       */
      const changeSitePolicy = async (domain, allowed) => {
        if (siteBusy !== '') return
        setSiteBusy('policy')
        setSiteNotice('')
        try {
          await requestJson(SITE_POLICY_PATH, { method: 'POST', body: { domain, allowed } })
          await refreshSites()
          setSiteNotice(dict.sitePolicyUpdated)
        } catch (error) {
          setSiteNotice(`${dict.sitePolicyFailed}：${error?.message ?? error}`)
        } finally {
          setSiteBusy('')
        }
      }

      /** Manual rule entry: type a host, revoke it immediately. */
      const addBlockedSite = async () => {
        const domain = siteInput.trim()
        if (domain === '' || siteBusy !== '') return
        setSiteBusy('policy')
        setSiteNotice('')
        try {
          await requestJson(SITE_POLICY_PATH, { method: 'POST', body: { domain, allowed: false } })
          setSiteInput('')
          await refreshSites()
          setSiteNotice(dict.sitePolicyUpdated)
        } catch (error) {
          setSiteNotice(`${dict.sitePolicyFailed}：${error?.message ?? error}`)
        } finally {
          setSiteBusy('')
        }
      }

      /** 「清登录」 for one site: cookies for the subtree + its web storage. */
      const clearSiteLogin = async (domain) => {
        if (siteBusy !== '') return
        if (typeof window.confirm === 'function' && !window.confirm(`${dict.clearSiteConfirm}\n\n${domain}`)) return
        setSiteBusy(`clear:${domain}`)
        setSiteNotice('')
        try {
          const answer = await requestJson(SITE_CLEAR_PATH, { method: 'POST', body: { scope: 'domain', domain } })
          setSiteNotice(String(answer?.message ?? ''))
          await refreshSites()
        } catch (error) {
          setSiteNotice(`${dict.clearSiteFailed}：${error?.message ?? error}`)
        } finally {
          setSiteBusy('')
        }
      }

      /** The big red button: all cookies + browser cache + site storage. */
      const clearAllSiteData = async () => {
        if (siteBusy !== '') return
        if (typeof window.confirm === 'function' && !window.confirm(dict.clearAllConfirm)) return
        setSiteBusy('all')
        setSiteNotice('')
        try {
          const answer = await requestJson(SITE_CLEAR_PATH, { method: 'POST', body: { scope: 'all' } })
          setSiteNotice(String(answer?.message ?? dict.clearAllDone))
          await refreshSites()
        } catch (error) {
          setSiteNotice(`${dict.clearSiteFailed}：${error?.message ?? error}`)
        } finally {
          setSiteBusy('')
        }
      }

      /** The 「站点授权与清理」 block of the settings drawer. */
      const renderSites = () => {
        if (sites === undefined) return h('div', { className: 'deb-settings-note' }, dict.sitesLoading)
        const raw = Array.isArray(sites.sites) ? sites.sites : []
        const merged = new Map(raw.map((row) => [String(row.domain), row]))
        for (const rule of Array.isArray(sites.blockedDomains) ? sites.blockedDomains : []) {
          if (merged.has(String(rule)) !== true) merged.set(String(rule), { domain: String(rule), cookieCount: 0, blocked: true })
        }
        const rows = [...merged.values()]
        const allowed = rows.filter((row) => row.blocked !== true)
        const blocked = rows.filter((row) => row.blocked === true)
        const row = (item) =>
          h(
            'div',
            { key: item.domain, className: 'deb-site-row' },
            h(
              'label',
              { className: 'deb-site-check' },
              h('input', {
                type: 'checkbox',
                checked: item.blocked !== true,
                disabled: siteBusy !== '',
                onChange: (event) => void changeSitePolicy(item.domain, event.target.checked),
              }),
              h('span', { className: 'deb-site-domain', title: item.domain }, item.domain),
            ),
            Number(item.cookieCount ?? 0) > 0
              ? h('span', { className: 'deb-site-count' }, `${Number(item.cookieCount)} ${dict.siteCookieUnit}`)
              : null,
            h(
              'div',
              { className: 'deb-site-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'deb-settings-action',
                  disabled: siteBusy !== '',
                  onClick: () => void clearSiteLogin(item.domain),
                },
                siteBusy === `clear:${item.domain}` ? dict.siteBusy : dict.siteClearLogin,
              ),
            ),
          )
        const group = (title, items, emptyText) =>
          h(
            'div',
            { className: 'deb-sites-group' },
            h('div', { className: 'deb-sites-group-title' }, title),
            items.length === 0 ? h('div', { className: 'deb-settings-note' }, emptyText) : null,
            items.map((item) => row(item)),
          )
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          group(dict.sitesAllowedTitle, allowed, dict.sitesNone),
          group(dict.sitesBlockedTitle, blocked, dict.sitesNoBlocked),
          h(
            'div',
            { className: 'deb-sites-add' },
            h('input', {
              className: 'deb-site-input',
              value: siteInput,
              placeholder: dict.siteAddPlaceholder,
              disabled: siteBusy !== '',
              onChange: (event) => setSiteInput(event.target.value),
              onKeyDown: (event) => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                void addBlockedSite()
              },
            }),
            h(
              'button',
              {
                type: 'button',
                className: 'deb-settings-action',
                disabled: siteBusy !== '' || siteInput.trim() === '',
                onClick: () => void addBlockedSite(),
              },
              siteBusy === 'policy' ? dict.siteBusy : dict.siteAddBlocked,
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'deb-settings-action deb-sites-danger deb-sites-clear-all',
              disabled: siteBusy !== '',
              onClick: () => void clearAllSiteData(),
            },
            siteBusy === 'all' ? dict.clearingAll : dict.clearAllSites,
          ),
          siteNotice !== '' ? h('div', { className: 'deb-site-notice' }, siteNotice) : null,
        )
      }

      /**
       * The policy editor.
       *
       * Three choices, all host-wide, all persisted beside the browser profile:
       * how much real browser this deployment hands out, how long an unpinned one
       * may sit idle, and how many may exist at once. Per-conversation pinning is
       * the tick box in the toolbar, not a row here — it belongs next to the page
       * it protects.
       */
      const renderSettings = () => {
        const current = settings ?? {}
        const mode = current.mode ?? 'on-demand'
        const idle = current.idleMinutes ?? 15
        const cap = current.maxLive ?? 3
        const shutdown = current.idleShutdownMinutes ?? 10
        const row = (label, control, note) =>
          h(
            'div',
            { className: 'deb-settings-item' },
            h('label', { className: 'deb-settings-row' }, h('span', { className: 'deb-settings-label' }, label), control),
            note === undefined || note === '' ? null : h('div', { className: 'deb-settings-note' }, note),
          )
        const select = (value, options, onPick) =>
          h(
            'select',
            {
              className: 'deb-settings-select',
              value: String(value),
              onChange: (event) => onPick(event.target.value),
            },
            options.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
          )
        const check = (label, checked, onChange, note, disabled) =>
          h(
            'div',
            { className: 'deb-settings-item' },
            h(
              'label',
              { className: 'deb-settings-check', 'data-disabled': disabled === true ? 'true' : undefined },
              h('input', {
                type: 'checkbox',
                checked: checked === true,
                disabled: disabled === true,
                onChange: (event) => onChange(event.target.checked),
              }),
              h('span', null, label),
            ),
            note === undefined || note === '' ? null : h('div', { className: 'deb-settings-note' }, note),
          )
        const presets = [
          { id: 'low', label: dict.presetLow, patch: { mode: 'on-demand', idleMinutes: 5, maxLive: 1, idleShutdownMinutes: 5 } },
          { id: 'balanced', label: dict.presetBalanced, patch: { mode: 'on-demand', idleMinutes: 15, maxLive: 3, idleShutdownMinutes: 10 } },
          { id: 'multi', label: dict.presetMulti, patch: { mode: 'always', idleMinutes: 30, maxLive: 5, idleShutdownMinutes: 30 } },
        ]
        const activePreset = presets.find(
          (preset) =>
            preset.patch.mode === mode &&
            preset.patch.idleMinutes === idle &&
            preset.patch.maxLive === cap &&
            preset.patch.idleShutdownMinutes === shutdown,
        )
        const liveGuests = Number(current.liveGuests ?? 0)
        const browserRunning = current.browserRunning === true
        const aiPresent = current.aiPresent ?? 'allow'
        return h(
          'div',
          { className: 'deb-settings' },
          h('div', { className: 'deb-settings-head' }, dict.settingsTitle),
          h(
            'div',
            { className: 'deb-settings-status' },
            h(
              'span',
              null,
              `${dict.settingsStatusGuests} `,
              h('strong', null, `${liveGuests}`),
              ` ${dict.settingsStatusGuestsUnit}`.trimEnd(),
            ),
            h('span', null, '·'),
            h('span', null, browserRunning ? dict.settingsStatusBrowserOn : dict.settingsStatusBrowserOff),
            h(
              'button',
              {
                type: 'button',
                className: 'deb-settings-action',
                disabled: reclaimingIdle === true,
                onClick: () => void reclaimIdleNow(),
              },
              reclaimingIdle === true ? dict.releasingIdle : dict.releaseIdle,
            ),
            settingsSaved === true ? h('span', { className: 'deb-saved' }, dict.savedBadge) : null,
          ),
          h(
            'div',
            { className: 'deb-settings-item' },
            h('div', { className: 'deb-settings-label' }, dict.presetTitle),
            h(
              'div',
              { className: 'deb-settings-presets' },
              presets.map((preset) =>
                h(
                  'button',
                  {
                    key: preset.id,
                    type: 'button',
                    className: 'deb-settings-action deb-settings-preset',
                    'data-on': activePreset?.id === preset.id ? 'true' : undefined,
                    onClick: () => void changeSettings(preset.patch),
                  },
                  preset.label,
                ),
              ),
            ),
          ),
          row(
            dict.settingMode,
            select(mode, [
              { value: 'on-demand', label: dict.modeOnDemand },
              { value: 'always', label: dict.modeAlways },
              { value: 'off', label: dict.modeOff },
            ], (next) => void changeSettings({ mode: next })),
            dict.noteMode,
          ),
          row(
            dict.settingIdle,
            select(idle, [
              { value: '0', label: dict.neverReclaim },
              { value: '5', label: `5 ${dict.unitMin}` },
              { value: '15', label: `15 ${dict.unitMin}` },
              { value: '30', label: `30 ${dict.unitMin}` },
              { value: '60', label: `60 ${dict.unitMin}` },
            ], (next) => void changeSettings({ idleMinutes: Number(next) })),
            dict.noteIdle,
          ),
          row(
            dict.settingCap,
            select(cap, [
              { value: '1', label: '1' },
              { value: '2', label: '2' },
              { value: '3', label: '3' },
              { value: '5', label: '5' },
              { value: '8', label: '8' },
              { value: '0', label: dict.unlimited },
            ], (next) => void changeSettings({ maxLive: Number(next) })),
            dict.noteCap,
          ),
          // The second clock. Residency reclaims one conversation's browser; this
          // one shuts the whole browser process down, window and all.
          row(
            dict.settingShutdown,
            select(shutdown, [
              { value: '0', label: dict.neverReclaim },
              { value: '5', label: `5 ${dict.unitMin}` },
              { value: '10', label: `10 ${dict.unitMin}` },
              { value: '30', label: `30 ${dict.unitMin}` },
              { value: '60', label: `60 ${dict.unitMin}` },
              { value: '120', label: `120 ${dict.unitMin}` },
            ], (next) => void changeSettings({ idleShutdownMinutes: Number(next) })),
            dict.noteShutdown,
          ),
          h('div', { className: 'deb-settings-section' }, dict.sectionAi),
          check(dict.aiAllow, aiPresent !== 'off', (next) => void changeSettings({ aiPresent: next ? 'allow' : 'off' })),
          check(dict.aiFloat, current.aiPresentFloat !== false, (next) => void changeSettings({ aiPresentFloat: next }), undefined, aiPresent === 'off'),
          check(dict.aiWindow, current.aiPresentWindow !== false, (next) => void changeSettings({ aiPresentWindow: next }), undefined, aiPresent === 'off'),
          h('div', { className: 'deb-settings-section' }, dict.sectionSound),
          check(dict.askHumanSound, current.askHumanSound !== false, (next) => void changeSettings({ askHumanSound: next }), dict.askHumanSoundNote),
          h('div', { className: 'deb-settings-section' }, dict.sectionTools),
          check(dict.compactLabel, current.compactTools === true, (next) => void changeSettings({ compactTools: next }), dict.compactNote),
          h('div', { className: 'deb-settings-section' }, dict.sectionSites),
          h('div', { className: 'deb-settings-note' }, sites?.running === false ? dict.sitesNoteOff : dict.sitesNote),
          renderSites(),
          h('div', { className: 'deb-settings-note deb-settings-foot' }, dict.settingsNote),
        )
      }

      return h(
        'div',
        { 'data-dsh-embedded-browser': '', 'data-settings-open': settingsOpen === true ? 'true' : undefined },
        h(
          'div',
          { className: 'deb-bar' },
          h('span', { className: 'deb-dot', 'data-state': dotState }),
          h('span', { className: 'deb-title', title: title !== '' ? title : dict.title }, title !== '' ? title : dict.title),
          h('span', { className: 'deb-url', title: url }, url),
          barNote !== '' ? h('span', { className: 'deb-note' }, barNote) : null,
        ),
        open === true
          ? h(
              'div',
              { className: 'deb-tools' },
              h('button', { type: 'button', className: 'deb-btn', disabled: !canType, title: dict.back, onClick: () => viewNav('back') }, '←'),
              h('button', { type: 'button', className: 'deb-btn', disabled: !canType, title: dict.forward, onClick: () => viewNav('forward') }, '→'),
              h('button', { type: 'button', className: 'deb-btn', disabled: !canType, title: dict.reload, onClick: () => viewNav('reload') }, '⟳'),
              // 「重画」resends a frame over the pixel transport; a native guest
              // repaints itself and has no use for it.
              NATIVE_VIEW !== true
                ? h('button', { type: 'button', className: 'deb-btn', disabled: !canType, title: dict.refresh, onClick: () => send({ type: 'play' }) }, '❐')
                : null,
              h('span', { className: 'deb-spacer' }),
              h('input', {
                className: 'deb-address',
                type: 'text',
                spellCheck: false,
                placeholder: dict.address,
                title: dict.addressHint,
                value: addressEditing ? addressDraft : url,
                onFocus: () => {
                  setAddressDraft(url)
                  setAddressEditing(true)
                },
                onChange: (event) => {
                  setAddressEditing(true)
                  setAddressDraft(event.target.value)
                },
                onBlur: () => setAddressEditing(false),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    goToAddress()
                    return
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    setAddressEditing(false)
                    event.target.blur()
                  }
                },
              }),
              h('span', { className: 'deb-spacer' }),
              // These three exist because the panel had to synthesise keys through
              // the host. A native guest receives real keystrokes, so they would
              // only ever act on the page the human is *not* looking at.
              NATIVE_VIEW !== true
                ? h('button', { type: 'button', className: 'deb-btn', disabled: !canType, title: dict.tab, onClick: () => pressKey({ key: 'Tab', code: 'Tab', keyCode: 9 }) }, '⇥ Tab')
                : null,
              NATIVE_VIEW !== true
                ? h('button', { type: 'button', className: 'deb-btn', disabled: !canType, title: dict.shiftTab, onClick: () => pressKey({ key: 'Tab', code: 'Tab', keyCode: 9 }, ['shift']) }, '⇤ ⇧Tab')
                : null,
              NATIVE_VIEW !== true
                ? h('button', { type: 'button', className: 'deb-btn', disabled: !canType, title: dict.enter, onClick: () => pressKey({ key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }) }, '⏎ Enter')
                : null,
              h('span', { className: 'deb-spacer' }),
              // Zoom: the sidebar fits a wide page to its column, which is usually
              // right and occasionally unreadable. A manual step suspends the fit;
              // the percentage button puts it back.
              //
              // Only a native guest has a zoom factor to set — on the pixel
              // transport `viewRef.current` is null, so the buttons would change
              // their own label while the picture stayed put.
              NATIVE_VIEW === true
                ? h(
                    'span',
                    { className: 'deb-zoom', role: 'group', 'aria-label': dict.zoomGroup },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'deb-btn',
                        // Bounds apply to a manual value only: the automatic fit may
                        // legitimately sit at 0.4, and disabling − there would strand
                        // the caller with no way out but the percentage button.
                        disabled: !canType || (manualZoom !== null && manualZoom <= 0.5),
                        title: dict.zoomOut,
                        onClick: () => stepZoom(-0.1),
                      },
                      '−',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'deb-btn deb-zoom-value',
                        title: manualZoom === null ? dict.zoomAutoHint : dict.zoomResetHint,
                        'data-on': manualZoom === null ? undefined : 'true',
                        onClick: resetZoom,
                      },
                      manualZoom === null ? dict.zoomAuto : `${Math.round(manualZoom * 100)}%`,
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'deb-btn',
                        disabled: !canType || (manualZoom !== null && manualZoom >= 1.5),
                        title: dict.zoomIn,
                        onClick: () => stepZoom(0.1),
                      },
                      '+',
                    ),
                  )
                : null,
              // 「独立窗口」sits beside 「浮窗」 because it is the same kind of
              // control — which surface the page lives on. Unlike the old
              // 「浏览器打开」 it keeps the page in **this** browser, so the agent
              // can keep operating it and the profile keeps the logins.
              h(
                'button',
                {
                  type: 'button',
                  className: 'deb-btn',
                  disabled: httpUrl === '' || busy,
                  title: dict.openWindowHint,
                  onClick: () => void openInWindow(),
                },
                dict.openWindowLabel,
              ),
              // 「浮窗」 sits beside the settings word rather than among the
              // navigation buttons: it changes which surface the page lives on,
              // not the page itself. Kept as a word for the same reason the
              // settings control is one.
              h(
                'button',
                {
                  type: 'button',
                  className: 'deb-btn',
                  title: floated ? dict.dockHint : dict.floatHint,
                  'data-on': floated ? 'true' : undefined,
                  onClick: toggleFloat,
                },
                floated ? dict.dockLabel : dict.floatLabel,
              ),
              // A word, not a glyph. `⚙` renders as a six-pointed star or a small
              // flower in several of the fonts this panel inherits, and a control
              // nobody recognises is a control nobody uses — the settings row was
              // reported as "doesn't look like a gear" the day it shipped.
              h(
                'button',
                {
                  type: 'button',
                  className: 'deb-btn deb-settings-btn',
                  title: dict.settingsHint,
                  'data-on': settingsOpen ? 'true' : undefined,
                  'aria-expanded': settingsOpen ? 'true' : 'false',
                  onClick: () => void openSettings(),
                },
                settingsOpen ? dict.settingsClose : dict.settingsLabel,
              ),
              // The tick box. Unpinned, this browser is closed once it has sat
              // unused for the idle window; pinned, it stays up for as long as the
              // conversation exists. It is never a "switch which browser" control:
              // closing one and using the other mid-job is the amnesia bug.
              h(
                'button',
                {
                  type: 'button',
                  className: pinned ? 'deb-btn deb-pin' : 'deb-btn',
                  'data-on': pinned ? 'true' : undefined,
                  title: pinned ? dict.pinOnHint : dict.pinOffHint,
                  onClick: togglePin,
                },
                pinned ? dict.pinOn : dict.pinOff,
              ),
              h('button', { type: 'button', className: 'deb-btn deb-danger', disabled: busy, title: dict.closeTabTitle, onClick: () => void closeTab() }, dict.closeTab),
            )
          : null,
        human !== undefined
          ? h(
              'div',
              { className: 'deb-banner', role: 'status', 'aria-live': 'assertive' },
              // Row one: what to do, and the whole width to say it in. The instruction
              // used to share its row with an input and two buttons, so prose was
              // squeezed into a 140 px column while controls got the room.
              h(
                'div',
                { className: 'deb-banner-row' },
                h('strong', { className: 'deb-banner-tag' }, dict.humanTitle),
                h('span', { className: 'deb-banner-text', title: String(human.instruction ?? '') }, human.instruction),
                url === '' || url === 'about:blank'
                  ? h('span', { className: 'deb-banner-blank' }, dict.humanBlankPage)
                  : null,
              ),
              // Row two: how long they have been waiting, then what to press.
              h(
                'div',
                { className: 'deb-banner-row deb-banner-actions' },
                h(
                  'span',
                  { className: waited >= 60_000 ? 'deb-waited deb-waited-late' : 'deb-waited' },
                  `${dict.humanWaited} ${formatWaited(waited)}`,
                ),
                h('span', { className: 'deb-grow' }),
                replyOpen
                  ? h('input', {
                      className: 'deb-reply',
                      value: reply,
                      placeholder: dict.replyPlaceholder,
                      onChange: (event) => setReply(event.target.value),
                      onKeyDown: (event) => {
                        if (event.key !== 'Enter') return
                        event.preventDefault()
                        submitReply()
                      },
                    })
                  : null,
                replyOpen
                  ? h('button', { type: 'button', className: 'deb-ghost', disabled: reply.trim() === '', onClick: submitReply }, dict.reply)
                  : h('button', { type: 'button', className: 'deb-ghost', onClick: () => setReplyOpen(true) }, dict.replyOpen),
                h('button', { type: 'button', className: 'deb-primary', title: dict.humanHint, onClick: finishHuman }, dict.humanDone),
              ),
            )
          : null,
        settingsOpen ? renderSettings() : null,
        h(
          'div',
          { className: 'deb-stage', ref: stageRef },
          // The native guest is appended to this stage by the mount effect; React
          // must not render it (that is what blanked the panel), so this branch
          // renders nothing at all and the effect owns the element.
          open === true && NATIVE_VIEW
            ? null
            : open === true && transport === 'mjpeg' && liveUrl !== ''
            ? h('img', {
                ref: surfaceRef,
                className: 'deb-live',
                src: liveUrl,
                alt: 'live',
                draggable: false,
                tabIndex: 0,
                onPointerDown,
                onPointerUp,
                onPointerMove,
                onFocus: () => sinkRef.current?.focus?.(),
                onLoad: () => {
                  liveFailures.current = 0
                  setHasFrame(true)
                  setFailure(undefined)
                },
                onError: reconnectLive,
              })
            : open === true
              ? h('canvas', {
                  ref: (node) => {
                    canvasRef.current = node
                    surfaceRef.current = node
                  },
                  className: 'deb-canvas',
                  tabIndex: 0,
                  onPointerDown,
                  onPointerUp,
                  onPointerMove,
                  onFocus: () => sinkRef.current?.focus?.(),
                })
              : null,
          // A native guest receives real keyboard events itself; an invisible
          // textarea competing for focus would swallow them.
          open === true && NATIVE_VIEW !== true
            ? h('textarea', {
                ref: sinkRef,
                className: 'deb-sink',
                'aria-label': 'browser panel keyboard sink',
                onInput,
                onKeyDown,
                onKeyUp,
                onCompositionEnd,
                onPaste,
              })
            : null,
          // The page lives in a real window; this panel has nothing to show and must
          // not mount a guest (a guest would take tool routing back). The button is
          // the way home: without it the only exit from a window was to close it,
          // which used to end every session at once.
          windowTransition === null && open === true && windowed === true
            ? h(
                'div',
                { className: 'deb-overlay', style: { pointerEvents: 'auto' } },
                h('div', { className: 'deb-overlay-note' }, dict.windowedNotice),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'deb-primary',
                    disabled: busy,
                    title: dict.restoreHint,
                    onClick: () => {
                      setBusy(true)
                      void restoreFromWindow()
                        .catch((error) => flash(`${dict.restoreFailed}：${error?.message ?? error}`))
                        .finally(() => setBusy(false))
                    },
                  },
                  dict.restoreLabel,
                ),
              )
            : null,
          windowTransition === null && open === true && failure !== undefined
            ? h('div', { className: 'deb-overlay' }, `${dict.failed}：${failure}`)
            : null,
          // The host's headless browser being down does not stop a native guest from
          // showing a page, so this notice would be a lie here.
          windowTransition === null && open === true && failure === undefined && running === false && NATIVE_VIEW !== true
            ? h('div', { className: 'deb-overlay' }, dict.stopped)
            : null,
          // "waiting for the first frame" is a pixel-stream concept; a native guest
          // paints itself as soon as it has a page.
          windowTransition === null && open === true && failure === undefined && running && !hasFrame && live && NATIVE_VIEW !== true
            ? h('div', { className: 'deb-overlay' }, dict.waitingFrame)
            : null,
          windowTransition === null && open === undefined
            ? h('div', { className: 'deb-empty' }, h('div', { className: 'deb-empty-note' }, dict.checking))
            : null,
          windowTransition === null && open === false
            ? h(
                'div',
                { className: 'deb-empty' },
                h('div', { className: 'deb-empty-title' }, dict.empty),
                h('div', { className: 'deb-empty-note' }, dict.emptyHint),
                h('button', { type: 'button', className: 'deb-primary', disabled: busy, onClick: () => void openBrowser() }, busy ? dict.starting : dict.open),
                failure !== undefined ? h('div', { className: 'deb-empty-error' }, `${dict.openFailed}：${failure}`) : null,
              )
            : null,
          // The switch is a browser restart: keep a waiting mask over the stage
          // so the brief `open: false` push never flashes the empty state. A
          // failure keeps the real reason plus retry / back-to-sidebar actions.
          windowTransition !== null
            ? h(
                'div',
                {
                  className: 'deb-window-transition',
                  role: windowTransition.status === 'failed' ? 'alert' : 'status',
                  'aria-live': windowTransition.status === 'failed' ? 'assertive' : 'polite',
                },
                windowTransition.status === 'failed'
                  ? [
                      h(
                        'div',
                        { key: 'title', className: 'deb-window-transition-title' },
                        `${dict.windowSwitchFailed}${windowTransition.error}`,
                      ),
                      h(
                        'div',
                        { key: 'actions', className: 'deb-window-transition-actions' },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'deb-primary',
                            disabled: busy,
                            onClick: () => void openInWindow(),
                          },
                          dict.windowSwitchRetry,
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'deb-ghost',
                            onClick: dismissWindowTransition,
                          },
                          dict.windowSwitchBack,
                        ),
                      ),
                    ]
                  : [
                      h('div', { key: 'spinner', className: 'deb-window-spinner', 'aria-hidden': 'true' }),
                      h('div', { key: 'title', className: 'deb-window-transition-title' }, dict.windowSwitchOpening),
                      h('div', { key: 'hint', className: 'deb-window-transition-hint' }, dict.windowSwitchOpeningHint),
                    ],
              )
            : null,
          hint !== '' ? h('div', { className: 'deb-hint' }, hint) : null,
          notice !== '' ? h('div', { className: 'deb-toast' }, notice) : null,
        ),
      )
    }

    /**
     * The tab chip: the glyph the type is recognised by, plus a dot while the
     * session it belongs to is waiting for a person.
     *
     * The chip is the discovery path for a request raised while the human is
     * looking at something else, so it polls on its own instead of reading the
     * body's state — a body is not even mounted while its tab is inactive.
     */
    function BrowserTabTitle(props) {
      const { dict } = props
      const sessionId = useSessionId(props)
      const [waiting, setWaiting] = useState(false)
      useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId === '') return undefined
        let cancelled = false
        const off = subscribeSessions((payload) => {
          if (cancelled) return
          const pending = Array.isArray(payload?.pending) ? payload.pending : []
          setWaiting(pending.some((request) => request?.sessionId === sessionId))
        })
        return () => {
          cancelled = true
          off()
        }
      }, [sessionId])
      return h(
        'span',
        { className: 'deb-tab-title' },
        h(BrowserIcon, { size: 14 }),
        h('span', { className: 'deb-tab-text' }, dict.title),
        waiting ? h('span', { className: 'deb-tab-dot', title: dict.pending }) : null,
      )
    }

    /** Guide-page glyph: the same mark, at the size that page asks for. */
    function GuideIcon(props) {
      return h(BrowserIcon, { size: props?.size ?? 16 })
    }

    /**
     * Open this plugin's tab by itself, the moment there is something to show.
     *
     * Nothing is pinned per session any more, so this watcher is the *only*
     * reason the tab appears. Two reasons count:
     *
     * - the session has a browser tab at all (the AI started driving one), once
     *   per stretch of "this session has a browser" — a human who closes the tab
     *   is obeyed until the browser itself comes back;
     * - a **new** hand-over request landed for this session, which reopens the
     *   tab even if the human closed it before: a request nobody can see is a
     *   request that hangs until it times out.
     *
     * It polls the **host-wide** state, because "does this session have a
     * browser" is exactly what a closed tab cannot tell us — but it only ever
     * acts on the session currently on screen. Opening into a session nobody is
     * looking at would move the Sidebar out from under whatever the human is
     * actually doing, and the chip's dot already covers discovery for the
     * sessions they switch to.
     *
     * @param ctx - client context; `sessions` and `sidebarRight` are optional.
     * @returns a disposer removing the poll and its subscription.
     */
    function watchSessions(ctx) {
      const sessions = ctx.get('sessions')
      const sidebar = ctx.get('sidebarRight')
      // `ctx.inject` already waited for both; these stay as the cheap guard for
      // a Sidebar build that provides the name without the Tab-domain method.
      if (sessions === undefined || sidebar === undefined) return () => {}
      if (typeof sidebar.openTabIn !== 'function') return () => {}
      const list = sessions.list
      if (list === undefined || typeof list.getSnapshot !== 'function' || typeof list.subscribe !== 'function') return () => {}

      /** Sessions we already opened for the browser being present. */
      const openedForBrowser = new Set()
      /** Session → the hand-over request id we already opened for. */
      const openedForRequest = new Map()
      let disposed = false

      const evaluate = (payload) => {
        if (disposed || payload === undefined) return
        // Which conversation the user is looking at. Older hosts exposed it as
        // `snapshot.current`; current builds only carry `{ids, byId, phase,
        // projectionsBySession}`, so fall back to the retain counts the host
        // itself uses to answer the same question. Never hard-code one source:
        // this is exactly the field that took the panel down for good.
        const snapshot = list.getSnapshot()
        let current = typeof snapshot?.current === 'string' ? snapshot.current : ''
        if (current === '') {
          const ids = Array.isArray(snapshot?.ids) ? snapshot.ids : []
          for (const id of ids) {
            let retainedBy
            try {
              retainedBy = sessions.retainInfo?.(id)?.getSnapshot?.()?.retainedBy
            } catch {
              retainedBy = undefined
            }
            if ((retainedBy?.mainView ?? 0) > 0) {
              current = id
              break
            }
          }
        }
        if (current === '') return
        // Publish the answer before any of this tick's early returns: panels use it
        // to decide whether a person is still with them, and a session that has no
        // browser row yet is still "the conversation on screen".
        currentDshSession = current
        const rows = Array.isArray(payload?.sessions) ? payload.sessions : []
        const pending = Array.isArray(payload?.pending) ? payload.pending : []
        if (!rows.some((row) => row?.id === current)) {
          // The browser for this session is gone: forget it, so opening one
          // again later brings the tab back on its own.
          openedForBrowser.delete(current)
          openedForRequest.delete(current)
          return
        }
        const request = pending.find((entry) => entry?.sessionId === current)
        if (request !== undefined && openedForRequest.get(current) !== request.id) {
          openedForRequest.set(current, request.id)
          openedForBrowser.add(current)
          reveal(sidebar, current)
          return
        }
        if (openedForBrowser.has(current)) return
        openedForBrowser.add(current)
        reveal(sidebar, current)
      }

      const reveal = (service, sessionId) => {
        try {
          service.openTabIn(sessionId, TAB_KIND, { revealIfOpened: true })
        } catch (error) {
          console.warn('[dsh-embedded-browser] could not open the sidebar tab:', error)
        }
      }

      const dispose = () => {
        if (disposed) return
        disposed = true
        unsubscribeSessions?.()
        unsubscribe?.()
      }

      const unsubscribeSessions = subscribeSessions((payload) => evaluate(payload))
      const unsubscribe = list.subscribe(() => {
        // A new current session must be evaluated at once, not seconds later:
        // that is exactly the moment its tab should appear.
        void pollSessions()
      })

      return () => {
        if (disposed) {
          unsubscribeSessions()
          unsubscribe()
          return
        }
        dispose()
      }
    }

    /**
     * Mount the surfaces: styles, the tab type, its two keyed seats, and the
     * watcher that opens the tab when there is something to show.
     *
     * @param ctx - the client context provided by the DSH web runtime.
     */
    function apply(ctx) {
      const dict = pickDict(typeof navigator !== 'undefined' ? navigator.language : 'en')

      // Styles: inserted once per plugin activation and removed with the fiber.
      const style = document.createElement('style')
      style.dataset.plugin = 'dsh-embedded-browser'
      style.textContent = CSS
      document.head.append(style)
      ctx.effect(() => () => style.remove())

      // The tab type is two halves that must agree: a static definition in the
      // registry (what the type IS, and what `openTab` names) and a keyed slot
      // body under the very same id (what it looks like). A kind whose type
      // registered no body renders the owner's "nothing can view this" notice,
      // so both halves are installed together or not at all.
      //
      // **`ctx.get` is the wrong tool for a service that mounts later**, and on
      // the client half this plugin really is loaded before the Sidebar's
      // `provide()` runs even though the boot graph lists us last: reading it at
      // apply time came back `undefined` and the tab type was silently never
      // registered (found in the browser console, 2026-09-21). `ctx.inject`
      // waits for the declaration instead — the same rule the host half follows
      // for `webServer`/`connection`. A client without the Sidebar at all just
      // never runs these callbacks, which is the desired outcome: a browser-only
      // plugin must not take the workbench down with it.
      ctx.inject(['sidebarRightTabs'], (tabsCtx) =>
        tabsCtx.effect(
          () =>
            tabsCtx.sidebarRightTabs.register({
              id: TAB_ID,
              kind: TAB_KIND,
              title: () => dict.title,
              /**
               * Keep this body mounted across tab switches, Session switches,
               * collapse and docking.
               *
               * The body owns a real `<webview>` — a live page, not a picture of
               * one. Without this flag the Sidebar treats it as an ordinary tab and
               * throws the DOM away the moment the human looks at another
               * conversation: the guest dies with it, every tool call falls back to
               * the invisible headless tab, and the agent silently changes browsers
               * mid-job. The shipped browser tab declares this for exactly the same
               * reason (`keepMounted: desktop !== undefined`).
               *
               * The cost is memory (a mounted guest is a renderer process), which is
               * why `residency` reclaims idle unpinned ones instead of keeping every
               * conversation alive forever.
               */
              keepMounted: true,
              guide: [
                {
                  order: 45,
                  title: () => dict.guideTitle,
                  description: () => dict.guideDescription,
                  icon: GuideIcon,
                },
              ],
            }),
          'embedded-browser: tab type',
        ),
      )

      // Slot declarations arrive with their owning plugin's fiber, which may
      // mount after this one: `slots.inject` waits for the declaration instead
      // of failing registration.
      const disposers = []
      const track = (dispose) => {
        if (typeof dispose === 'function') disposers.push(dispose)
      }
      /**
       * The Sidebar's navigation controller, for the panel's 「浮窗」 button.
       *
       * `ctx.get('sidebarRight')` would read it once at apply time, before the
       * Sidebar has provided it — the same trap that kept `sidebarRightTabs`
       * from registering at all (see the note below). `inject` waits for the
       * declaration instead. It lands in a ref because the slot body is
       * registered first and must not close over `undefined`; the body reads
       * `ref.current` at click time, not at render time.
       */
      const sidebarRef = { current: undefined }
      ctx.inject(['sidebarRight'], (sideCtx) => {
        sidebarRef.current = sideCtx.sidebarRight
        sideCtx.effect(() => () => {
          sidebarRef.current = undefined
        })
      })
      try {
        track(
          ctx.slots.inject('sidebar.right.pane.tab', () =>
            ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, function Body(props) {
              const info = props.useTabInfo?.()
              return h(SessionPanel, { ...props, dict, sidebarRef, visible: info?.tab?.visible !== false })
            }),
          ),
        )
        track(
          ctx.slots.inject('sidebar.right.pane.tab.title', () =>
            ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID }, (props) =>
              h(BrowserTabTitle, { ...props, dict }),
            ),
          ),
        )
      } catch (error) {
        console.warn('[dsh-embedded-browser] slot registration failed:', error)
      }
      ctx.effect(() => () => {
        for (const dispose of disposers.splice(0)) dispose()
      })

      // Same rule for the watcher: it drives `sidebarRight.openTabIn` and reads
      // the `sessions` list, so it waits for both rather than deciding from an
      // apply-time snapshot that they are missing.
      ctx.inject(['sessions', 'sidebarRight'], (watchCtx) =>
        watchCtx.effect(() => watchSessions(watchCtx), 'embedded-browser: tab reveal watcher'),
      )
    }

    const exports = { apply, inject: ['slots'] }
    return exports
  },
})
