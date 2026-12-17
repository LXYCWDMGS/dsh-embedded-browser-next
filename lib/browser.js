/**
 * Browser lifecycle and per-session page operations.
 *
 * One Chrome instance per DSH host process, launched against a persistent
 * `--user-data-dir` so a human login survives restarts — with **one tab per DSH
 * session**. Every session drives its own page; sessions deliberately share the
 * profile, and therefore the login state, because logging in once and using it
 * everywhere is the point of the plugin.
 *
 * Two invariants are load-bearing (both measured on the production binary, see
 * `references/PITFALLS.md` #11/#12):
 *
 * - a target must be **activated once** after creation, or it silently discards
 *   every injected input event for the rest of its life;
 * - only the **active** tab emits screencast frames, so the hub, not this class,
 *   decides which tab stays in front once a session tab exists.
 *
 * @module dsh-embedded-browser/browser
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createServer } from 'node:net'
import { Cdp, fetchVersion } from './cdp.js'
import { appendUniqueArgs } from './chrome-args.js'
import { assertDownloadDir, assertUploadAllowed } from './paths.js'
import { SNAPSHOT_BUDGET_CHARS, SNAPSHOT_CAP, SNAPSHOT_FLOOR } from './snapshot-window.js'
import { occlusionNote, occluderNode } from './occlusion.js'
import {
  buildSiteInventory,
  hostOfUrl,
  normalizeBlockedDomains,
  normalizeDomain,
} from './site-policy.js'

/**
 * Web storage cleared by `Storage.clearDataForOrigin`. Deliberately does not
 * include `cookies`: those are deleted separately (per cookie for one domain,
 * `Network.clearBrowserCookies` for everything) so the cookie count reported
 * back is the real number removed.
 */
const SITE_STORAGE_TYPES = 'local_storage,indexeddb,cache_storage,service_workers,file_systems,websql,shader_cache'

/**
 * Folders searched for a Chromium-family binary, in order.
 *
 * Windows has no `chrome` on PATH worth relying on, so it gets the well-known
 * absolute locations instead; POSIX keeps the command names.
 */
const PATH_CANDIDATES = process.platform === 'win32'
  ? ['chrome.exe', 'msedge.exe', 'chromium.exe']
  : ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser', 'chrome']

/** Windows install roots, tried before any cache. Empty elsewhere. */
const WINDOWS_ROOTS = process.platform === 'win32'
  ? [
      join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ].filter((candidate) => candidate !== '' && !candidate.startsWith('\\'))
  : []

/** Cache roots of the Node browser drivers, searched when no system Chrome exists. */
const CACHE_ROOTS = [
  join(homedir(), '.cache', 'ms-playwright'),
  join(homedir(), '.cache', 'puppeteer'),
  join(homedir(), 'Library', 'Caches', 'ms-playwright'),
  ...(process.env.LOCALAPPDATA === undefined
    ? []
    : [join(process.env.LOCALAPPDATA, 'ms-playwright'), join(process.env.LOCALAPPDATA, 'puppeteer')]),
]

/** Executables inside a driver cache, newest layout first, per platform. */
const CACHE_INNER = [
  'chrome-win/chrome.exe',
  'chrome-linux64/chrome',
  'chrome-linux/chrome',
  'chrome-linux/headless_shell',
  'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
]

/** Keys understood by {@link BrowserManager#press}. */
const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  EscapeSequence: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
}

/** Sleep helper. */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * What counts as "something a person can operate".
 *
 * `lib/client.js` carries a byte-identical copy: the panel's guest is a plain
 * browser script with no build step, so the two cannot import one another. The
 * suite (`test/click-text.test.mjs`) asserts the copies stay equal — without
 * that, the same label resolves in the panel and vanishes headless.
 */
const INTERACTIVE_SELECTOR =
  'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[contenteditable=""],[contenteditable=true],[onclick]'

/**
 * Find the thing a person would click when they read a label.
 *
 * Runs unchanged in both worlds (the panel's guest and the headless tab) so the
 * two can never disagree about what "the element that says X" means. It returns
 * a JSON string because that is the one shape both evaluators hand back whole:
 * Electron's `executeJavaScript` and CDP's `Runtime.evaluate`.
 *
 * Two layers, in this order:
 *
 *  1. **semantic controls** — the same selector the snapshot uses. Every page
 *     that already worked keeps working, and a heading that repeats a button's
 *     label cannot hijack it.
 *  2. **any visible element whose text matches, innermost first** — this is the
 *     layer that catches `<span class="btn">`, which is how most sites build a
 *     button. Without it, click-by-label simply never sees them and reports
 *     "no clickable element matching" on a page where the button is right there.
 *
 * A fallback match is only clicked when it *looks* clickable (a pointer cursor,
 * or inside something that is). Pure display text — a heading, a paragraph — is
 * reported with its selector instead of being clicked blind: clicking the words
 * of a label does nothing, and "I clicked something" is a worse answer than
 * "here is what I saw, and here is how to name it".
 */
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

/** Ask the OS for a currently free TCP port. */
async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/** Resolve a Chromium-family executable: explicit config first, then PATH, then caches. */
export function resolveBrowserPath(configured) {
  if (configured !== undefined && configured !== '') {
    if (!existsSync(configured)) throw new Error(`browser executable not found: ${configured}`)
    return configured
  }
  // Windows first: its install root is deterministic, so a hit here beats a
  // PATH scan that would only ever find a launcher shim.
  for (const candidate of WINDOWS_ROOTS) {
    if (existsSync(candidate)) return candidate
  }
  for (const name of PATH_CANDIDATES) {
    for (const dir of (process.env.PATH ?? '').split(delimiter)) {
      if (dir === '') continue
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  for (const root of CACHE_ROOTS) {
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root).sort().reverse()) {
      if (!entry.startsWith('chromium') && !entry.startsWith('chrome')) continue
      for (const inner of CACHE_INNER) {
        const candidate = join(root, entry, inner)
        if (existsSync(candidate) && !candidate.endsWith('headless_shell')) return candidate
      }
    }
  }
  throw new Error(
    'no Chrome/Chromium binary found — install a Chromium-family browser, or set browserPath in the plugin config',
  )
}

/** Whether an XVFB display lock is free. */
function displayAvailable(display) {
  const number = display.replace(/^:/, '').split('.')[0]
  return !existsSync(`/tmp/.X${number}-lock`)
}

/** Find Xvfb on PATH (any directory). */
function resolveXvfb() {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue
    const candidate = join(dir, 'Xvfb')
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Owns the Chrome process, its virtual display, and one attached tab per session.
 */
/**
 * Normalize the two ways a tool may name an element: a snapshot index, or a CSS
 * selector that survives renumbering.
 *
 * Snapshot indices are positional, so any DOM change between the read and the
 * action invalidates them. A selector is resolved fresh at action time, which is
 * why the tools accept both.
 *
 * @param target - a number (snapshot index), or `{ index }` / `{ selector }`.
 * @returns `{ index }` or `{ selector }`.
 */
export function normalizeTarget(target) {
  if (typeof target === 'number' && Number.isInteger(target) && target >= 0) return { index: target }
  if (target !== null && typeof target === 'object') {
    if (typeof target.selector === 'string' && target.selector.trim() !== '') return { selector: target.selector.trim() }
    if (typeof target.index === 'number' && Number.isInteger(target.index) && target.index >= 0) return { index: target.index }
  }
  throw new Error('name the element with an index from browser_embedded_snapshot, or with a CSS selector')
}

/** The DOM lookup for a target: the selector itself, or the snapshot attribute. */
export function elementKey(target) {
  const { index, selector } = normalizeTarget(target)
  return selector !== undefined ? selector : `[data-dsh-bp-index="${index}"]`
}

/** What to call the target in an error message. */
function describeTarget(target) {
  const { index, selector } = normalizeTarget(target)
  return selector !== undefined ? JSON.stringify(selector) : `#${index}`
}

/**
 * A snapshot `loc` value as a CSS selector, or undefined when it is not one.
 *
 * `loc` is the durable handle the snapshot prints next to each entry, in one of
 * three shapes: `href:<url>`, `css:#<id>`, `css:<path>`. Only the last two (and
 * the href form, as an attribute selector) can be queried; anything else stays
 * undefined so a caller falls back to asking for a fresh snapshot.
 */
export function selectorOfLoc(loc) {
  if (loc.startsWith('css:')) return loc.slice(4)
  if (loc.startsWith('href:')) {
    const escaped = loc.slice(5).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    return `a[href="${escaped}"]`
  }
  return undefined
}

export class BrowserManager {
  /**
   * @param options - resolved plugin config plus a logger and a change notifier.
   */
  constructor({ config, logger, onEvent }) {
    this.config = config
    this.logger = logger
    this.onEvent = onEvent ?? (() => {})
    this.cdp = undefined
    /** sessionId -> { id, label, page, targetId, createdAt, lastUsedAt, url, title } */
    this.sessions = new Map()
    this.chrome = undefined
    this.xvfb = undefined
    this.display = undefined
    this.port = undefined
    this.executable = undefined
    this.mode = undefined
    /** One-off mode override from `restart({ mode })`; wins over the config. */
    this.forceMode = undefined
    this.startedAt = undefined
    this.lastUsedAt = Date.now()
    this.starting = undefined
    this.stopping = false
    /**
     * Serializes process start/stop.
     *
     * Two callers can ask for a restart at the same time — the panel's
     * 「独立窗口」 button and an agent tool, a window close and an idle reclaim —
     * and interleaved `stop()`/`start()` pairs leave a half-started browser, an
     * orphan process or a `restart` that reports success over the other one's
     * shutdown. `lifecycleDepth` makes the lock re-entrant for the internal
     * calls (`ensureBrowser` restarting a closed wire, `restart` calling
     * `stopNow`), which must not queue behind their own caller.
     */
    this.lifecycle = Promise.resolve()
    this.lifecycleDepth = 0
    this.idleTimer = undefined
    /**
     * Asked before the idle timer stops the browser. Wired by the plugin to "is a
     * panel socket attached right now", because a human watching the native panel is
     * the one thing this process must not shut down behind their back.
     */
    this.watchGuard = undefined
    /** Last page of every session seen in this process, so a browser restart can
     * reopen it instead of dropping the session back to about:blank. */
    this.lastUrls = new Map()
    /** Guards the "the window was closed, come back headless" recovery. */
    this.restoring = false
    /**
     * sessionId -> Map(index -> { loc, tag, label }), recorded by the last
     * snapshot. A page that re-renders (React and friends) drops the marker
     * attribute the index lives on, and a caller acting on `#14` then hits
     * "is gone" even though the element itself is still there. These let a
     * vanished index be re-found through its selector and verified by tag and
     * label before the click goes anywhere.
     */
    this.refLocs = new Map()
    /** Chromium stderr patterns already logged, so per-frame noise cannot flood the log. */
    this.stderrSeen = new Map()
    /** Session whose tab the hub currently keeps in front, for `/state`. */
    this.watchedSessionId = undefined
  }

  /**
   * Everything the panel needs to render a status line.
   *
   * @param sessionId - optional session whose own page state is included.
   * @param options - `{ light: true }` reads the in-memory record instead of asking the
   *   page over CDP. The native panel is the one on screen; a periodic state push has
   *   no reason to evaluate JS in the hidden host tab every 2.5 seconds.
   * @returns browser-level state, plus `session` when an id was given.
   */
  async status(sessionId, options = {}) {
    const base = {
      running: this.cdp !== undefined,
      mode: this.mode ?? null,
      executable: this.executable ?? null,
      profileDir: this.profileDir(),
      port: this.port ?? null,
      display: this.display ?? null,
      startedAt: this.startedAt ?? null,
      sessions: this.sessions.size,
      watched: this.watchedSessionId ?? null,
    }
    if (sessionId === undefined) return base
    const record = this.sessions.get(sessionId)
    if (record === undefined) {
      return {
        ...base,
        session: { id: sessionId, open: false, url: null, title: null, viewport: null, watched: false, createdAt: null },
      }
    }
    if (options?.light === true) {
      return {
        ...base,
        session: {
          id: sessionId,
          open: true,
          label: record.label ?? null,
          url: record.url ?? null,
          title: record.title ?? null,
          viewport: record.viewport ?? null,
          createdAt: record.createdAt,
          lastUsedAt: record.lastUsedAt,
          watched: this.watchedSessionId === sessionId,
        },
      }
    }
    let url
    let title
    let viewport
    try {
      const info = await record.page.evaluate(
        'JSON.stringify({url: location.href, title: document.title, w: innerWidth, h: innerHeight})',
      )
      const parsed = JSON.parse(info)
      url = parsed.url
      title = parsed.title
      viewport = { width: parsed.w, height: parsed.h }
      record.url = url
      record.title = title
      record.viewport = viewport
      if (typeof url === 'string' && url !== '' && url !== 'about:blank') this.lastUrls.set(sessionId, url)
    } catch {
      /* the page may be navigating; report what we last saw */
      url = record.url
      title = record.title
    }
    return {
      ...base,
      session: {
        id: sessionId,
        open: true,
        label: record.label ?? null,
        url: url ?? null,
        title: title ?? null,
        viewport: viewport ?? null,
        createdAt: record.createdAt,
        lastUsedAt: record.lastUsedAt,
        watched: this.watchedSessionId === sessionId,
      },
    }
  }

  /**
   * Record a URL observed on the native panel without navigating the host tab.
   *
   * The native guest is the page the human sees, so when they navigate there the
   * host's memory must catch up — but reloading the same heavy page in a hidden
   * headless Chrome just to keep a record in sync doubles memory and CPU for a
   * picture nobody paints. This updates the record and the durable `lastUrls` copy
   * only.
   *
   * @param sessionId - the session whose URL changed.
   * @param url - the URL the guest is on; `about:blank` and empty values are ignored.
   * @param title - optional page title the guest reported alongside the URL.
   * @returns true when the record actually changed (a repeat URL + title returns
   *   false, so callers can skip a redundant state push).
   */
  recordUrl(sessionId, url, title) {
    if (typeof url !== 'string' || url === '' || url === 'about:blank') return false
    const record = this.sessions.get(sessionId)
    const nextTitle = typeof title === 'string' && title !== '' ? title : undefined
    let changed = false
    if (record !== undefined) {
      if (record.url !== url) {
        record.url = url
        changed = true
      }
      if (nextTitle !== undefined && record.title !== nextTitle) {
        record.title = nextTitle
        changed = true
      }
    }
    if (this.lastUrls.get(sessionId) !== url) {
      this.lastUrls.set(sessionId, url)
      changed = true
    }
    return changed
  }

  /** Every open session tab, newest first — the sidebar overview's data. */
  listSessions() {
    const entries = [...this.sessions.values()].map((record) => ({
      id: record.id,
      label: record.label ?? null,
      url: record.url ?? null,
      title: record.title ?? null,
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt,
      watched: this.watchedSessionId === record.id,
    }))
    entries.sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    return entries
  }

  /** Absolute path of the persistent Chrome profile. */
  profileDir() {
    const configured = this.config.profileDir
    if (configured !== undefined && configured !== '') return configured.replace(/^~(?=\/)/, homedir())
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
    return join(home, 'embedded-browser', 'profile')
  }

  /** The live record for one session, or undefined when it has no tab. */
  session(sessionId) {
    return this.sessions.get(sessionId)
  }

  /** Start (or reuse) the browser process. */
  async ensureBrowser() {
    this.lastUsedAt = Date.now()
    if (this.cdp !== undefined) {
      if (this.cdp.closed !== true) return
      // A closed wire with a live process is the worst state to be in: every
      // command rejects with `cdp: connection is closed` forever, because
      // nothing else notices — Chrome is healthy and therefore never fires
      // `exit`. The panel just says「连不上」 with no reason and no recovery.
      // Edge drops this socket on its own (endpoint restart, renderer crash),
      // so the only way out is a clean restart of the pair.
      this.logger?.warn?.('cdp wire is closed while the browser process is alive — restarting it')
      await this.stop().catch(() => {})
    }
    if (this.starting !== undefined) return this.starting
    this.starting = this.start().finally(() => {
      this.starting = undefined
    })
    return this.starting
  }

  /**
   * The tab belonging to one session, created on first use.
   *
   * Creation activates the tab once — without it the target never receives
   * injected input (see the module header) — and records it so the hub can put
   * the foreground back where a watching human expects it.
   *
   * @param sessionId - the calling DSH session.
   * @param options - optional display label and first URL.
   * @returns the session record.
   */
  async ensureSession(sessionId, { label, url } = {}) {
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) {
      existing.lastUsedAt = Date.now()
      this.touch()
      return existing
    }
    await this.ensureBrowser()
    const target = url ?? this.lastUrls.get(sessionId) ?? this.config.startUrl ?? 'about:blank'
    const page = await this.cdp.newPage(target)
    try {
      await page.enable()
      await this.applyViewport(page)
      // A link that opens its own tab would take the foreground and freeze the
      // panel's picture; see `installLinkGuard`.
      await this.installLinkGuard(page)
      // The one activation that matters: a target that was never activated drops
      // every Input.* call for the rest of its life.
      await this.cdp.activate(page.targetId).catch(() => {})
    } catch (error) {
      await page.close().catch(() => {})
      throw error
    }
    const record = {
      id: sessionId,
      label: label ?? undefined,
      page,
      targetId: page.targetId,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      url: target,
      title: undefined,
      // The last viewport this tab was shaped to; `fitViewport` overwrites it and
      // `restoreViewport` replays it after a navigation clears the override.
      viewport: this.viewportSize(),
    }
    this.sessions.set(sessionId, record)
    // A page-level dialog blocks every later CDP call on this target, so keep
    // the last one it raised; `dialog()` resolves it on the human's behalf.
    page.on('Page.javascriptDialogOpening', (params) => {
      record.pendingDialog = {
        type: params.type,
        message: params.message,
        defaultPrompt: params.defaultPrompt ?? null,
        openedAt: Date.now(),
      }
    })
    this.touch()
    this.logger?.info?.(`session tab opened (${sessionId}${label !== undefined ? `, ${label}` : ''})`)
    this.onEvent({ type: 'session-created', sessionId })
    // A real window would otherwise show the blank tab Chromium was launched
    // with, sitting in front of the page the session actually opened.
    await this.dropLaunchTab()
    return record
  }

  /**
   * Remove the blank tab Chromium is launched with.
   *
   * Chromium refuses to start with zero page targets, so `start()` appends
   * `about:blank` as scaffolding. Nobody sees it headless; a real window shows
   * it as a second, useless tab beside the session's own page — and every
   * headed restart brings it back, so it reappeared each time the panel
   * promoted a page into a window. Sessions create their own tabs, so once a
   * real one exists the scaffolding has no job left.
   *
   * Two pages are the floor: closing Chromium's last tab terminates the process
   * and takes every session's page with it, so a lone page is never touched.
   * A tab that belongs to a session is left alone even when it shows
   * `about:blank`, because that is a page the session asked for.
   *
   * Headless is deliberately untouched: the tab is invisible there, and the
   * request it would cost buys nothing.
   *
   * @returns how many tabs were actually closed.
   */
  async dropLaunchTab() {
    if (this.mode !== 'headed' || this.cdp === undefined) return 0
    const entries = await this.cdp.pages().catch(() => [])
    if (entries.length < 2) return 0
    const own = new Set()
    for (const record of this.sessions.values()) own.add(record.targetId)
    const strays = entries.filter((entry) => {
      if (own.has(entry.id)) return false
      const url = typeof entry.url === 'string' ? entry.url : ''
      return url === 'about:blank' || url === 'chrome://newtab/'
    })
    if (strays.length === 0 || entries.length - strays.length < 1) return 0
    let closed = 0
    for (const stray of strays) {
      try {
        await this.cdp.closeTarget(stray.id)
        closed += 1
      } catch {
        /* the tab may already be gone */
      }
    }
    if (closed > 0) this.logger?.debug?.(`dropped ${closed} launch tab(s)`)
    return closed
  }

  /**
   * Keep a link that wants its own tab inside this one.
   *
   * The panel renders exactly one tab, and Chrome streams only the *front* tab.
   * A new tab therefore takes the foreground, the screencast of the tab the panel
   * is showing stops, and the picture freezes on its last frame — while the new
   * tab has no way to be seen or closed from the panel. That is a dead end, and it
   * is one click away on most sites: Bilibili's video cards, GitHub's file links,
   * every search result and every "open in new window" button.
   *
   * Measured before the guard existed: clicking a Bilibili card left a frozen home
   * page plus an orphan video tab whose CDP answered `Page.enable failed: timeout`
   * (the playing video had the renderer busy), and the panel offered no way back.
   *
   * So `window.open` and `target="_blank"` links navigate **in place**. That is a
   * deliberate behaviour change: a second tab has nowhere to be shown, and
   * navigating in place is the only outcome the viewer can actually see. It also
   * survives same-document and cross-document navigations, because the guard is
   * registered with `addScriptToEvaluateOnNewDocument` (and applied once to the
   * page that is already open).
   *
   * @param page - the session's attached page.
   */
  async installLinkGuard(page) {
    const source = `(() => {
  if (window.__dshSameTabGuard === true) return
  window.__dshSameTabGuard = true
  const go = (url) => {
    try { window.location.assign(String(url)) } catch (error) { /* bad URL: leave it alone */ }
  }
  const nativeOpen = window.open
  window.open = function (url, ...rest) {
    // No URL means a blank popup the page intends to fill in itself; that one is
    // rare and cannot be shown either way, so let it behave as it did.
    if (url === undefined || url === null || url === '') return nativeOpen.call(this, url, ...rest)
    go(url)
    return null
  }
  document.addEventListener('click', (event) => {
    const node = event.target
    const anchor = node && typeof node.closest === 'function' ? node.closest('a[href]') : null
    if (anchor === null) return
    if (anchor.target !== '_blank' && anchor.target !== '_new') return
    const href = anchor.href
    if (typeof href !== 'string' || !/^(https?|file):/i.test(href)) return
    // Rewrite the attribute **before** the default action runs, so the browser
    // never enters the "open a new tab" path at all. Cancelling the click with
    // preventDefault() was tried first and was not enough: on the CDP-injected
    // input path the target was created anyway (measured tab count 2 → 3 while
    // the page also navigated in place).
    anchor.target = '_self'
  }, true)
})()`
    // Register first so the guard survives every later navigation, then apply it
    // to the document that is already open.
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source }).catch(() => {})
    await page.send('Runtime.evaluate', { expression: source }).catch(() => {})
  }

  /** Apply the emulated viewport so the panel's canvas space matches the page. */
  async applyViewport(page, viewport = this.viewportSize()) {
    /**
     * A visible window is resized by the person using it.
     *
     * Pinning the page to 1440×900 inside a window they then drag wider would fill
     * the extra space with nothing and ignore every resize — the exact opposite of
     * "a real browser window". So in headed mode the window decides the shape and
     * the emulation override is cleared; the tools read the real viewport instead
     * of assuming one.
     */
    if (this.mode === 'headed') {
      await page.send('Emulation.clearDeviceMetricsOverride').catch(() => {})
      return
    }
    await page
      .send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        // Rasterizing above CSS size is what keeps text sharp on a HiDPI
        // display: the frame arrives larger and the panel downscales it. CDP
        // input coordinates stay in CSS pixels either way, so hit-testing is
        // unaffected — but the panel must divide bitmap coordinates by this.
        deviceScaleFactor: this.renderScale(),
        mobile: false,
      })
      .catch(() => {})
  }

  /**
   * Render multiplier of the emulated viewport (the `renderScale` setting).
   *
   * @returns A multiplier between 1 and 2.
   */
  renderScale() {
    const numeric = Number(this.config.renderScale)
    if (!Number.isFinite(numeric)) return 1.5
    return Math.min(2, Math.max(1, numeric))
  }

  /**
   * Reshape the emulated viewport to the panel's aspect ratio, keeping the
   * configured width.
   *
   * The Sidebar is tall and narrow, so a fixed 1440×900 viewport is letter-boxed
   * into it — the frame fills the width and wastes the rest of the height. Making
   * the *width* follow the panel would fix the waste but collapse desktop pages
   * into a single narrow column. Stretching only the height keeps the page's
   * desktop layout and still fills the panel: the page simply thinks it is a
   * very tall window.
   *
   * @param sessionId - the calling session.
   * @param aspect - panel width ÷ height, as a positive number.
   * @returns The applied viewport, or undefined when the request is unusable.
   */
  async fitViewport(sessionId, aspect) {
    const record = this.sessions.get(sessionId)
    if (record === undefined) return undefined
    const numeric = Number(aspect)
    if (!Number.isFinite(numeric) || numeric <= 0.05 || numeric > 20) return undefined
    const width = this.viewportSize().width
    // Clamp so a dragged-to-extremes panel cannot ask for a 20000px page.
    //
    // The **upper** clamp is not cosmetic. Shaping the viewport to a tall panel
    // means telling the page it is 1700 px tall; a site that loads more content on
    // scroll then decides one screen is plenty, its document height ends up equal
    // to the viewport, and the wheel has nothing to scroll — so the scroll handler
    // that would have loaded the next batch never fires. Measured on Bilibili:
    // innerHeight 1726, scrollHeight 1726, maxScroll 0, feed stuck on skeletons.
    // A ceiling just above every common desktop viewport keeps the panel filled
    // without ever telling a page it is looking at a wall-sized screen.
    const ceiling = this.maxFitHeight()
    const wanted = Math.round(width / numeric)
    const height = Math.min(ceiling, Math.max(400, wanted))
    if (record.viewport?.width === width && record.viewport?.height === height) {
      return { width, height, changed: false }
    }
    await this.applyViewport(record.page, { width, height })
    record.viewport = { width, height }
    return { width, height, changed: true }
  }

  /**
   * The tallest viewport `fitViewport` will ask for.
   *
   * Configured by `maxViewportHeight`; 1000 by default — taller than any ordinary
   * desktop window, shorter than the point where a feed stops overflowing.
   *
   * @returns a positive pixel height.
   */
  maxFitHeight() {
    const configured = Number(this.config?.maxViewportHeight)
    if (Number.isFinite(configured) && configured >= 400) return Math.min(4000, configured)
    return 1000
  }

  /** Configured emulated viewport, falling back to the window size. */
  viewportSize() {
    const raw = String(this.config.viewport ?? this.config.windowSize ?? '1440x900')
    const match = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(raw.trim())
    if (match === null) return { width: 1440, height: 900 }
    return { width: Number(match[1]), height: Number(match[2]) }
  }

  /** Bring one session's tab to the front (the hub does this for watched panels). */
  async activateSession(sessionId) {
    const record = this.sessions.get(sessionId)
    if (record === undefined || this.cdp === undefined) return false
    await this.cdp.activate(record.targetId).catch(() => {})
    return true
  }

  /** Remember which session the hub is streaming, so `/state` can report it. */
  setWatched(sessionId) {
    this.watchedSessionId = sessionId
  }

  /**
   * Close one session's tab and forget it.
   *
   * @param sessionId - the session to tear down.
   * @param options - reason recorded in the log and returned to callers.
   * @returns whether a tab was actually closed.
   */
  async closeSession(sessionId, { reason = 'closed' } = {}) {
    const record = this.sessions.get(sessionId)
    if (record === undefined) return false
    this.sessions.delete(sessionId)
    if (this.watchedSessionId === sessionId) this.watchedSessionId = undefined
    await record.page.close().catch(() => {})
    await this.cdp?.closeTarget(record.targetId).catch(() => {})
    this.lastUrls.delete(sessionId)
    this.refLocs.delete(sessionId)
    this.logger?.info?.(`session tab closed (${sessionId}, ${reason})`)
    this.onEvent({ type: 'session-closed', sessionId, reason })
    return true
  }

  /** Close every session tab, keeping the browser process alive. */
  async closeAllSessions(reason = 'closed') {
    for (const sessionId of [...this.sessions.keys()]) {
      await this.closeSession(sessionId, { reason }).catch(() => {})
    }
  }

  async start() {
    this.executable = resolveBrowserPath(this.config.browserPath)
    const profileDir = this.profileDir()
    mkdirSync(profileDir, { recursive: true })

    const wanted = this.forceMode ?? this.config.mode ?? 'auto'
    const xvfb = resolveXvfb()
    let mode = 'headless'
    let display = process.env.DISPLAY
    /**
     * X11 is a Linux story.
     *
     * On Windows and macOS a headed browser is just the same launch **without**
     * `--headless`: there is no display to allocate, so requiring `$DISPLAY` or
     * Xvfb there made `mode: headed` throw on every desktop host — the one place a
     * person actually wants to see the window. `auto` keeps its old meaning
     * everywhere (headless unless a display exists), because silently opening
     * windows for callers who never asked would be a worse surprise than the throw
     * it replaces.
     */
    const windowedHost = process.platform === 'win32' || process.platform === 'darwin'
    if (wanted === 'headed' && windowedHost) {
      mode = 'headed'
    } else if (wanted === 'auto' || wanted === 'headed') {
      if (display !== undefined && display !== '') {
        mode = 'headed'
      } else if (xvfb !== undefined) {
        const base = Number((this.config.xvfbDisplay ?? ':99').replace(/^:/, '')) || 99
        for (let offset = 0; offset < 12; offset += 1) {
          const candidate = `:${base + offset}`
          if (!displayAvailable(candidate)) continue
          await this.startXvfb(xvfb, candidate)
          display = candidate
          mode = 'headed'
          break
        }
        if (mode !== 'headed' && wanted === 'headed') throw new Error('no free X display for the headed browser')
      } else if (wanted === 'headed') {
        throw new Error('headed mode requested but neither $DISPLAY nor Xvfb is available')
      }
    }

    const port = this.config.port !== undefined && this.config.port > 0 ? this.config.port : await freePort()
    const args = [
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${port}`,
      '--remote-allow-origins=*',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-dev-shm-usage',
      '--disable-features=Translate,OptimizationHints,MediaRouter',
      '--password-store=basic',
      '--use-mock-keychain',
      '--hide-crash-restore-bubble',
    ]
    // Pure overhead for a browser nobody browses with: background sync, component
    // updates and the default app stubs. Added only when absent, so an `extraArgs`
    // entry cannot produce the duplicate Chrome refuses to start with.
    for (const flag of ['--disable-background-networking', '--disable-component-update', '--disable-default-apps']) {
      if (args.includes(flag) !== true) args.push(flag)
    }
    // Only pin window geometry in headless mode: a real (headed) window is sized
    // and placed by the human, and forcing `--window-position=0,0` + a fixed
    // `--window-size` on every launch overwrites their saved `window_placement`
    // and triggers Windows snap-restore bounce when dragging right after open.
    if (mode === 'headless') {
      args.push(
        `--window-size=${(this.config.windowSize ?? '1440x900').replace('x', ',')}`,
        '--window-position=0,0',
        '--headless=new',
      )
    }
    // A hidden window has no business making noise: the host follows the human's
    // clicks, so a video page loads back here too — and without these two flags it
    // plays its audio out loud, in a window nobody can see, lagging behind the page
    // the human is actually watching. A **visible** window is the opposite case:
    // the person asked to see the browser, so muting it would be the surprise.
    if (mode === 'headless') args.push('--mute-audio')
    args.push('--autoplay-policy=document-user-activation-required')
    /**
     * This profile is the agent's, and it must never act as a member of the
     * human's browser account.
     *
     * Measured, not theorised: this profile carried a signed-in Edge account
     * (`account_info` in its `Local State`) with Sync on, and Edge Sync moved
     * browsing history in **both** directions — the agent's visit to the same URL
     * showed up in the human's `History` with the very same timestamp, to the
     * second. A page an agent opened must not become part of a person's browsing
     * history; the reverse is just as wrong.
     *
     * The site logins this profile holds are the whole point of it and stay — a
     * cookie is not an account link. `--disable-sync` only stops the sync engine
     * from joining the account's data set; it does not touch cookies.
     *
     * One caveat worth knowing: this flag stops the agent's side from pushing.
     * Anything already pushed lives in the account's data and has to be removed
     * from the account itself — no local switch can retract it.
     */
    args.push('--disable-sync')
    // No background service registration either: an agent's throwaway browser
    // should not install anything that starts itself later.
    args.push('--no-service-autorun')
    args.push('--disable-background-mode')
    /**
     * Keep cross-origin frames in their parent's renderer process.
     *
     * Measured, not guessed: with site isolation on, about one browser instance in
     * six drops **every** input event aimed at a cross-origin frame. The top
     * document honestly reports the point as the frame element, `inFrame: true`
     * says so, and the frame's own document never receives a single mousedown — a
     * coordinate click that silently does nothing and returns success. With
     * isolation off the frame shares its parent's renderer and the dispatch is a
     * plain in-process hit test (measured: stable across runs).
     *
     * The security boundary that matters here does not move: a cross-origin
     * frame's DOM stays unreadable from the top document either way, which is the
     * whole reason coordinate clicks exist. What is given up is process isolation
     * of untrusted frames — in the agent's own throwaway browser, on pages it was
     * told to visit.
     */
    args.push('--disable-site-isolation-trials')
    args.push('--disable-features=IsolateOrigins,site-per-process')
    if (typeof process.getuid === 'function' && process.getuid() === 0) args.push('--no-sandbox')
    // Extra switches are appended only when the base list does not already carry
    // them. Two copies of the same `--disable-*` switch make Chrome exit at
    // startup, and the config is written by hand.
    appendUniqueArgs(args, this.config.extraArgs)
    // Chrome always needs at least one page target; sessions open their own.
    args.push('about:blank')

    const env = { ...process.env }
    if (mode === 'headed' && display !== undefined) env.DISPLAY = display
    this.chrome = spawn(this.executable, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    // Chromium emits a page-load metric line per frame while a page paints
    // (`Invalid first_paint ...`), and every line used to reach the boot log
    // through a synchronous append — thousands of writes per page load. Pattern,
    // not message, is what repeats: strip the numbers, keep one line per pattern
    // per window, and fold the rest into a count.
    const stderrLine = (text) => {
      if (text === '') return
      const now = Date.now()
      const key = text.replace(/\d+(\.\d+)?/g, '#').slice(0, 140)
      const seen = this.stderrSeen.get(key)
      if (seen !== undefined && now - seen.at < 15_000) {
        seen.muted += 1
        return
      }
      const muted = seen?.muted ?? 0
      this.stderrSeen.set(key, { at: now, muted: 0 })
      this.logger?.debug?.(`chrome: ${text}${muted > 0 ? ` (muted ${muted} similar lines)` : ''}`)
      // One entry per distinct message would itself become a leak.
      if (this.stderrSeen.size > 200) this.stderrSeen.clear()
    }
    const pipeChrome = (chunk) => {
      for (const line of String(chunk).split('\n')) stderrLine(line.trim())
    }
    this.chrome.stdout.on('data', pipeChrome)
    this.chrome.stderr.on('data', pipeChrome)
    this.chrome.on('exit', (code, signal) => {
      this.logger?.info?.(`chrome exited (code=${code} signal=${signal})`)
      // Closing the last window of a headed browser ends the process, and every
      // session page goes with it. The URLs are the only thing that survives, and
      // keeping them is what lets a page come *back* instead of starting over on
      // about:blank. `lastUrls` is the source of truth here: by the time this event
      // runs, the CDP socket has already closed and cleared the session records.
      for (const record of this.sessions.values()) {
        if (typeof record.url === 'string' && record.url !== '' && record.url !== 'about:blank') {
          this.lastUrls.set(record.id, record.url)
        }
      }
      const entries = [...this.lastUrls.entries()]
      for (const [id, url] of entries) this.lastUrls.set(id, url)
      const wasHeaded = this.mode === 'headed'
      // `stopping` is set by `stop()` while it waits for this very event; that is a
      // deliberate shutdown (restart, idle reclaim), not somebody closing a window.
      const deliberate = this.stopping === true
      void this.settleExit({ wasHeaded, entries, deliberate })
    })

    this.port = port
    this.handedOver = false
    this.mode = mode
    this.display = mode === 'headed' ? display : undefined

    const version = await fetchVersion(port, this.config.startTimeoutMs ?? 20_000)
    this.cdp = await Cdp.connect(port, { version })
    this.cdp.onClose(() => {
      // Closing the window breaks the CDP socket **before** the process exit
      // event arrives, and clearing the sessions here would leave the exit handler
      // with no page to reopen (measured in the live probe 2026-11-29: the fallback
      // started headless and then had nothing to restore). Record the addresses
      // first; `lastUrls` is the durable copy.
      for (const record of this.sessions.values()) {
        if (typeof record.url === 'string' && record.url !== '' && record.url !== 'about:blank') {
          this.lastUrls.set(record.id, record.url)
        }
      }
      const entries = [...this.lastUrls.entries()]
      // A handover left `chrome` unset while the browser lived on under another
      // pid; this close is then the real death, and nothing else is looking for it.
      const afterHandover = this.handedOver === true
      this.sessions.clear()
      // `stopping` is the second guard: a deliberate stop closes this socket
      // itself, and that close is not the browser dying.
      if (!afterHandover || this.stopping === true) return
      this.handedOver = false
      const wasHeaded = this.mode === 'headed'
      this.cdp = undefined
      this.watchedSessionId = undefined
      this.onEvent({ type: 'browser-stopped', windowClosed: wasHeaded })
      if (wasHeaded) void this.recoverHeadless(entries)
    })
    this.startedAt = Date.now()
    this.logger?.info?.(`browser ready (mode=${mode} port=${port} profile=${profileDir})`)
    this.scheduleIdleShutdown()
    this.onEvent({ type: 'browser-started' })
  }

  /**
   * Decide whether an exit event means the browser died or merely handed over.
   *
   * On Windows, Edge hands the launch to a second process: the one we spawned
   * reports `exit` while the browser keeps answering DevTools under a different
   * pid. Believing the exit used to tear down a live browser — sessions cleared,
   * `recoverHeadless` started a second copy, and the first one kept the profile
   * locked so the next launch died with `code=21`.
   *
   * @param options - what the exit handler already worked out.
   */
  async settleExit({ wasHeaded, entries, deliberate }) {
    if (deliberate !== true && (await this.devToolsAlive()) === true) {
      this.handedOver = true
      this.logger?.info?.('chrome exited but its DevTools endpoint still answers — process handover, keeping the session')
      this.chrome = undefined
      return
    }
    this.cdp?.close()
    this.cdp = undefined
    this.sessions.clear()
    this.watchedSessionId = undefined
    this.chrome = undefined
    this.onEvent({ type: 'browser-stopped', windowClosed: wasHeaded && !deliberate })
    // A closed window must not mean "every page is gone". Falling back to the
    // invisible browser keeps the conversation's pages alive and the panel usable
    // — the human only closed the *visible* copy of it.
    if (wasHeaded && !deliberate) void this.recoverHeadless(entries)
  }

  /**
   * Is the DevTools endpoint of the port we launched still answering?
   *
   * Short timeout on purpose: this runs inside an exit handler, and a hung probe
   * would hold the state machine instead of resolving it.
   *
   * @returns true when the endpoint answered.
   */
  async devToolsAlive() {
    if (typeof this.port !== 'number' || this.port <= 0) return false
    try {
      const response = await fetch(`http://127.0.0.1:${this.port}/json/version`, {
        signal: AbortSignal.timeout(1_500),
      })
      return response.ok
    } catch {
      return false
    }
  }

  async startXvfb(xvfb, display) {
    const screen = this.config.screen ?? '1440x900x24'
    this.xvfb = spawn(xvfb, [display, '-screen', '0', screen, '-nolisten', 'tcp', '-noreset'], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    this.xvfb.stderr.on('data', (chunk) => this.logger?.debug?.(`xvfb: ${String(chunk).trim()}`))
    this.xvfb.on('exit', () => {
      this.xvfb = undefined
    })
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (existsSync(`/tmp/.X${display.replace(/^:/, '')}-lock`)) {
        await sleep(150)
        return
      }
      await sleep(100)
    }
    this.logger?.warn?.(`xvfb ${display} did not report a lock file; continuing`)
  }

  /**
   * Run one process operation at a time.
   *
   * Re-entrant by depth rather than by identity: the body may call `stop()` or
   * `restart()` again (`ensureBrowser` does when the CDP wire died), and those
   * internal calls must run inline instead of deadlocking behind the caller that
   * already holds the lock.
   *
   * @param body - the operation to serialize.
   */
  async exclusive(body) {
    if (this.lifecycleDepth > 0) return body()
    const run = this.lifecycle.then(async () => {
      this.lifecycleDepth += 1
      try {
        return await body()
      } finally {
        this.lifecycleDepth -= 1
      }
    })
    // The chain must survive a rejection, or one failed restart poisons every
    // later stop.
    this.lifecycle = run.then(() => {}, () => {})
    return run
  }

  /** Stop Chrome (and the private Xvfb) and drop every session tab. */
  stop(options = {}) {
    return this.exclusive(() => this.stopNow(options))
  }

  /** The stop itself. Callers that already hold {@link exclusive} use this. */
  async stopNow({ keepProfile = true } = {}) {
    this.stopping = true
    // A deliberate stop is not a handover. Leaving this set would let our own
    // socket close look like the browser dying and send a bogus
    // `browser-stopped` + `recoverHeadless` on top of the stop that is already
    // running.
    this.handedOver = false
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
    const records = [...this.sessions.values()]
    for (const record of records) {
      if (typeof record.url === 'string' && record.url !== '' && record.url !== 'about:blank') this.lastUrls.set(record.id, record.url)
    }
    this.sessions.clear()
    this.watchedSessionId = undefined
    for (const record of records) await record.page.close().catch(() => {})
    if (this.cdp !== undefined) {
      // Ask Chrome to exit gracefully: cookies and storage only flush on a clean
      // shutdown, and a lost flush would log the human out.
      const wire = this.cdp
      // Register the wait **before** asking. `Browser.close` answers as soon as
      // the browser accepts the command, long before the process has flushed and
      // released the profile; a deliberate stop after a handover has no child to
      // wait on, so the socket going away is the only signal there is.
      let waitTimer
      const closed = new Promise((resolve) => {
        waitTimer = setTimeout(resolve, 3000)
        wire.onClose(() => {
          clearTimeout(waitTimer)
          resolve()
        })
      })
      await wire.send('Browser.close', undefined, 3000).catch(() => {})
      // Wait for the browser to hang up. Closing the socket ourselves at this point
      // would resolve in a millisecond and hand the next launch a profile the old
      // process still holds — that is exactly the `code=21` race.
      await closed
      // Only a socket that never closed on its own is forced shut.
      wire.close()
      this.cdp = undefined
    }
    if (this.chrome !== undefined) {
      const chrome = this.chrome
      const exited = new Promise((resolve) => chrome.once('exit', resolve))
      const timer = setTimeout(() => this.killTree(chrome), 4000)
      await exited.catch(() => {})
      clearTimeout(timer)
      this.chrome = undefined
    }
    if (this.xvfb !== undefined) {
      this.xvfb.kill('SIGTERM')
      this.xvfb = undefined
    }
    if (!keepProfile) {
      const dir = this.profileDir()
      rmSync(dir, { recursive: true, force: true })
    }
    this.stopping = false
    this.startedAt = undefined
    this.onEvent({ type: 'browser-stopped' })
  }

  /**
   * Last resort when Chrome ignores `Browser.close`.
   *
   * On Windows a `SIGKILL` terminates the browser process while its renderer and
   * GPU children keep the profile locked, so the next start fails with "the
   * profile appears to be in use" until they die on their own. `taskkill /T`
   * takes the whole tree down. Measured 2026-11-30 while hammering restart.
   *
   * @param child - the Chrome process handle.
   */
  killTree(child) {
    const pid = child?.pid
    if (process.platform === 'win32' && typeof pid === 'number') {
      try {
        const killer = spawn('taskkill', ['/F', '/T', '/PID', String(pid)], {
          windowsHide: true,
          stdio: 'ignore',
        })
        killer.on('error', () => {
          try {
            child.kill('SIGKILL')
          } catch {
            /* already gone */
          }
        })
        killer.unref?.()
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {
          /* already gone */
        }
      }
      return
    }
    try {
      child?.kill('SIGKILL')
    } catch {
      /* already gone */
    }
  }

  /** Restart the browser process, keeping the profile (and every login in it). */
  restart({ mode } = {}) {
    return this.exclusive(async () => {
      await this.stopNow()
      // A one-off override is how the panel's 「独立窗口」 button turns a headless
      // deployment into a windowed one without rewriting the deployment's config.
      if (mode !== undefined) this.forceMode = mode
      return this.ensureBrowser()
    })
  }

  /**
   * Bring the browser back after its window was closed by a person.
   *
   * Closing a headed browser's last window terminates the process: the pages are
   * gone even though nothing in this plugin failed. Restarting headless and
   * reopening the recorded URLs turns "I closed the window and lost everything"
   * into "the window went away, the pages are still there" — the panel reattaches
   * to them the same way it does after any browser restart.
   *
   * The list is bounded on purpose: coming back from a stray window close is not
   * the moment to spawn dozens of tabs.
   */
  async recoverHeadless(entries = []) {
    if (this.restoring === true) return
    this.restoring = true
    try {
      this.forceMode = 'headless'
      await this.ensureBrowser()
      for (const [sessionId, url] of entries.slice(0, 8)) {
        await this.ensureSession(sessionId, { url }).catch((error) => {
          this.logger?.debug?.(`restore ${sessionId} failed: ${error?.message ?? error}`)
        })
      }
      this.onEvent({ type: 'browser-restored', sessions: Math.min(entries.length, 8) })
    } catch (error) {
      this.logger?.warn?.(`could not fall back to the headless browser: ${error?.message ?? error}`)
    } finally {
      this.restoring = false
    }
  }

  /**
   * Put the browser back on the invisible layer, keeping every page address.
   *
   * This is the way back from a real window: the page moves into the panel (a
   * different browser), so this one has to stop being visible and become a
   * headless tab again — otherwise the panel and the window would show the same
   * page twice and tool routing would have to pick one.
   *
   * @returns the pages that were open, so the caller can reopen them.
   */
  async closeWindow() {
    const entries = [...this.sessions.values()]
      .filter((record) => typeof record.url === 'string' && record.url !== '' && record.url !== 'about:blank')
      .map((record) => [record.id, record.url])
    for (const [id, url] of entries) this.lastUrls.set(id, url)
    if (this.mode !== 'headed') return { restarted: false, entries }
    await this.restart({ mode: 'headless' })
    return { restarted: true, entries }
  }

  /**
   * Show one session's page in a real browser window.
   *
   * A window is a property of the **process**, not of a tab: a headless Chromium
   * has none, so the first call restarts it with `--headless` gone. The profile
   * survives (logins included), the page URL is carried across, and every session
   * tab is reopened on that URL.
   *
   * @param sessionId - which session's page should be in front.
   * @param options - `url` to open instead of the session's current page.
   * @returns the layer now in force, the URL, and whether a restart happened.
   */
  async openWindow(sessionId, { url } = {}) {
    let target = typeof url === 'string' && url !== '' ? url : undefined
    if (target === undefined) {
      const info = await this.pageInfo(sessionId).catch(() => undefined)
      if (typeof info?.url === 'string' && info.url !== '') target = info.url
    }
    let restarted = false
    if (this.mode !== 'headed') {
      await this.restart({ mode: 'headed' })
      restarted = true
    }
    await this.ensureSession(sessionId, { url: target })
    await this.activateSession(sessionId)
    const page = await this.pageFor(sessionId)
    await page.send('Page.bringToFront').catch(() => {})
    return { ok: true, layer: 'window', url: target ?? null, restarted }
  }

  scheduleIdleShutdown() {
    const minutes = this.config.idleShutdownMinutes ?? 0
    clearTimeout(this.idleTimer)
    if (!(minutes > 0)) return
    this.idleTimer = setTimeout(() => {
      // A person looking at the panel is *using* this browser even when no tool has
      // been called for a while. Stopping here drops every session, and the panel
      // reads "this session has no tab" as "the browser is gone" — which tears the
      // guest down and blanks the page the human was watching.
      const watched = typeof this.watchGuard === 'function' && this.watchGuard() === true
      if (watched) {
        this.lastUsedAt = Date.now()
        this.scheduleIdleShutdown()
        return
      }
      const idleFor = Date.now() - this.lastUsedAt
      if (idleFor >= minutes * 60_000) {
        // Clear any one-off `headed` override so a later automatic wake does not
        // pop up an unexpected standalone window on its own.
        this.forceMode = undefined
        void this.stop()
      } else this.scheduleIdleShutdown()
    }, Math.min(minutes * 60_000, 5 * 60_000))
    this.idleTimer.unref?.()
  }

  /** Record activity so the idle timer does not fire mid-use. */
  touch() {
    this.lastUsedAt = Date.now()
    this.scheduleIdleShutdown()
  }

  // ---------------------------------------------------------------- page ops

  /** Resolve a session's page, creating its tab when needed. */
  async pageFor(sessionId, { label, url } = {}) {
    const record = await this.ensureSession(sessionId, { label, url })
    this.touch()
    this.assertNoPendingDialog(sessionId)
    return record.page
  }

  /**
   * Fail fast when a page-level dialog is holding the renderer.
   *
   * While a dialog is open Chromium stops answering `Input.*`, so every input
   * tool used to sit there until CDP timed out and then report the meaningless
   * `Input.dispatchMouseEvent failed: timeout`. Naming the dialog turns that
   * dead end into an instruction.
   */
  assertNoPendingDialog(sessionId) {
    const open = this.sessions.get(sessionId)?.pendingDialog
    if (open === undefined) return
    const what = open.message ? `${open.type} ${JSON.stringify(open.message)}` : open.type
    throw new Error(
      `the page is blocked by an open ${what}; answer it with browser_embedded_dialog (accept or dismiss) and retry`,
    )
  }

  /** Evaluate an expression in one session's page. */
  async evaluate(sessionId, expression) {
    const page = await this.pageFor(sessionId)
    return page.evaluate(expression)
  }

  /**
   * Navigate one session's page, tolerating a swallowed load event.
   *
   * Some pages never fire `Page.loadEventFired` (streaming documents, a
   * same-document navigation, a redirect chain whose last hop is a download).
   * Before declaring failure, check whether the page actually arrived.
   *
   * @param sessionId - the calling session.
   * @param url - absolute http(s) URL.
   * @param options - `waitMs` bounds the load wait.
   */
  async navigate(sessionId, url, options = {}) {
    const page = await this.pageFor(sessionId)
    // A panel that shows a native guest must not follow this browser blindly: when
    // the human clicks a link in the guest, this browser follows *them*, and its
    // own URL can then bounce (a site redirecting a headless tab back to its home
    // page). Pushing that URL at the panel would drag the human back. So only a
    // navigation the AI asked for is announced as a new "AI navigation"; a follow
    // is silent.
    if (options.intent !== 'follow') this.navSeq = (this.navSeq ?? 0) + 1
    try {
      await page.navigate(url, options)
    } catch (error) {
      if (!/timeout/i.test(String(error?.message ?? ''))) throw error
      const current = await page.evaluate('location.href').catch(() => '')
      const wanted = String(url).split('#')[0]
      const landed = typeof current === 'string'
        && current !== ''
        && (current === wanted || current.startsWith(wanted) || current.startsWith('http'))
      if (!landed) throw error
      this.logger?.debug?.(`navigate recovered after a swallowed load event: ${current}`)
    }
    // `Emulation.setDeviceMetricsOverride` does not survive a cross-document
    // navigation: the tab falls back to the window size, which is exactly the
    // letter-boxed 16:10 shape a tall panel had already paid to get rid of.
    await this.restoreViewport(sessionId)
    const status = await this.status(sessionId)
    // Some failures do not raise at all: the command resolves and the tab simply
    // lands on the browser's error screen. Reporting that as a successful
    // navigation is worse than failing, because the caller then reads an empty
    // page and blames the reader.
    const landedUrl = String(status?.session?.url ?? '')
    if (landedUrl.startsWith('chrome-error://')) {
      throw new Error(
        `navigation failed: the browser could not reach ${url} — it ended on a network error page `
        + '(DNS, proxy, firewall, or the site is unreachable from this machine)',
      )
    }
    return status
  }

  /** Replace a session's tab with a fresh one (the old page is discarded). */
  async replaceTab(sessionId, url) {
    await this.closeSession(sessionId, { reason: 'replaced' })
    const record = await this.ensureSession(sessionId, { url })
    return this.status(record.id)
  }

  /**
   * Re-apply the session's own viewport after a navigation cleared the override.
   *
   * A session that never had its shape fitted has no recorded viewport, and one
   * whose tab is gone cannot be reached; both are silent no-ops.
   *
   * @param sessionId - the calling session.
   */
  async restoreViewport(sessionId) {
    const record = this.sessions.get(sessionId)
    if (record?.viewport === undefined) return
    const page = await this.pageFor(sessionId).catch(() => undefined)
    if (page === undefined) return
    await this.applyViewport(page, record.viewport)
  }

  async goBack(sessionId) {
    const page = await this.pageFor(sessionId)
    await page.evaluate('history.back()')
    await sleep(600)
    await this.restoreViewport(sessionId)
    return this.status(sessionId)
  }

  async goForward(sessionId) {
    const page = await this.pageFor(sessionId)
    await page.evaluate('history.forward()')
    await sleep(600)
    await this.restoreViewport(sessionId)
    return this.status(sessionId)
  }

  async reload(sessionId) {
    const page = await this.pageFor(sessionId)
    await page.send('Page.reload')
    await sleep(600)
    return this.status(sessionId)
  }

  /** Structured page read: text plus a numbered inventory of actionable elements. */
  async snapshot(sessionId, { maxChars, maxElements, offset = 0, floor: floorHint, cap: capHint, budget: budgetHint } = {}) {
    const page = await this.pageFor(sessionId)
    const textLimit = maxChars ?? this.config.snapshotMaxChars ?? 4000
    // An explicit count is honoured exactly (a script needs predictable numbers);
    // otherwise the size of the page decides, within the floor and the cap.
    const asked = Number(maxElements ?? this.config.maxElements ?? 0)
    const limitAsked = Number.isFinite(asked) && asked > 0 ? Math.floor(asked) : 0
    const floor = Math.max(1, Math.floor(Number(floorHint) || SNAPSHOT_FLOOR))
    const cap = Math.max(floor, Math.floor(Number(capHint) || SNAPSHOT_CAP))
    const budget = Math.max(500, Math.floor(Number(budgetHint) || SNAPSHOT_BUDGET_CHARS))
    const startAt = Math.max(0, Math.floor(Number(offset) || 0))
    const raw = await page.evaluate(`(() => {
      const requested = ${limitAsked};
      const floor = ${floor};
      const cap = ${cap};
      const budget = ${budget};
      const offset = ${startAt};
      const selector = ${JSON.stringify(INTERACTIVE_SELECTOR)};
      for (const stale of document.querySelectorAll('[data-dsh-bp-index]')) stale.removeAttribute('data-dsh-bp-index');
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width < 1 && rect.height < 1) return false;
        const style = getComputedStyle(el);
        return style.visibility !== 'hidden' && style.display !== 'none';
      };
      const label = (el) => {
        const raw = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.value || el.getAttribute('title') || el.getAttribute('name') || '';
        return String(raw).replace(/\\s+/g, ' ').trim().slice(0, 100);
      };
      // A stable way back to this element across calls: index numbers are
      // renumbered by every snapshot, so callers that need to act on element N
      // in a *later* turn must use this instead. Prefer an id, else a short
      // :nth-child() path (bounded depth keeps it readable).
      const cssPath = (el) => {
        if (el.id) return '#' + CSS.escape(el.id);
        const parts = [];
        let node = el;
        while (node && node.nodeType === 1 && parts.length < 8) {
          if (node.id) { parts.unshift('#' + CSS.escape(node.id)); break; }
          let part = node.tagName.toLowerCase();
          const parent = node.parentElement;
          if (parent) part += ':nth-child(' + ([...parent.children].indexOf(node) + 1) + ')';
          parts.unshift(part);
          node = parent;
        }
        return parts.join(' > ');
      };
      const loc = (el) => {
        const href = el.getAttribute('href');
        if (href && el.tagName === 'A') return 'href:' + href;
        if (el.id) return 'css:#' + CSS.escape(el.id);
        return 'css:' + cssPath(el);
      };
      // A short handle the caller can reuse verbatim in a later call, after this
      // snapshot's index has been renumbered. Only authored attributes qualify;
      // anything positional dies on the next re-render. Same rule as
      // lib/snapshot-hints.js, applied here where the element is still in hand.
      const stableSelector = (el) => {
        const candidates = [];
        if (el.id) candidates.push('#' + CSS.escape(el.id));
        const testId = el.getAttribute('data-testid');
        if (testId) candidates.push('[data-testid="' + String(testId).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"') + '"]');
        const name = el.getAttribute('name');
        if (name) candidates.push('[name="' + String(name).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"') + '"]');
        for (const candidate of candidates) if (candidate.length <= 40) return candidate;
        return undefined;
      };
      const all = [...document.querySelectorAll(selector)].filter(visible);
      const total = all.length;
      const limit = requested > 0 ? requested : Math.min(cap, Math.max(floor, total));
      // On-screen first, but only when the list is going to be cut: reordering a
      // page that fits would move every number for nothing.
      const view = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
      const onScreen = (el) => {
        const rect = el.getBoundingClientRect();
        return rect.bottom > view.top && rect.top < view.bottom && rect.right > view.left && rect.left < view.right;
      };
      const start = Math.min(Math.max(0, offset), total);
      // Document order, always. Paging is a contract — "these, and no others, once" —
      // and promoting what is on screen breaks it: the next page starts at a
      // document index, so the promoted run gets listed twice and the entries it
      // skipped are never listed at all. Being on screen is reported per entry.
      const ordered = all;
      const screenSet = new Set();
      const elements = [];
      let used = 0;
      for (let cursor = start; cursor < ordered.length && elements.length < limit; cursor += 1) {
        const candidate = ordered[cursor];
        const text = label(candidate);
        const handle = loc(candidate);
        const cost = text.length + handle.length + 40;
        // The budget is the ceiling that matters: an inventory is prose, and a
        // dense page must not turn one read into a context dump. One entry always
        // goes out, so a single enormous label cannot return an empty list.
        if (elements.length > 0 && used + cost > budget) break;
        used += cost;
        if (onScreen(candidate)) screenSet.add(candidate);
        elements.push(candidate);
      }
      elements.forEach((el, index) => el.setAttribute('data-dsh-bp-index', String(index)));
      // Frames are reported even though their contents are not, because "there is a
      // dialog here and you cannot see into it" is the difference between an agent
      // clicking the right spot and an agent reporting that clicking is impossible.
      // A cross-origin frame is a hard wall for the top document: no selector, no
      // snapshot, no JavaScript reaches inside. Real input at these coordinates does.
      const frames = [];
      for (const node of document.querySelectorAll('iframe,frame')) {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        if (rect.width === 0 && rect.height === 0) continue;
        if (frames.length >= 12) break;
        let src = '';
        try { src = String(node.src || node.getAttribute('src') || '').slice(0, 200); } catch (error) { src = ''; }
        let origin = '';
        try { origin = src === '' ? '' : new URL(src, location.href).origin; } catch (error) { origin = ''; }
        let readable = false;
        try {
          // A frame whose src has been set but whose navigation has not committed
          // still holds the initial about:blank document — same-origin, readable,
          // and completely useless to describe. Requiring a real document keeps the
          // flag from saying "you can read this" during the load window.
          const doc = node.contentDocument;
          readable = Boolean(doc && doc.body && !/^about:/.test(String((doc.location && doc.location.href) || '')));
        } catch (error) { readable = false; }
        frames.push({
          x: Math.round(rect.x), y: Math.round(rect.y),
          w: Math.round(rect.width), h: Math.round(rect.height),
          origin: origin === '' ? undefined : origin === location.origin ? 'same' : origin,
          readable,
          src: src === '' ? undefined : src,
        });
      }
      return JSON.stringify({
        title: document.title,
        url: location.href,
        // A collapsed (0x0) page still answers every DOM question, so a snapshot
        // looks healthy while every click is refused. The caller has to be told
        // which kind of page it is reading.
        collapsed: innerWidth <= 0 || innerHeight <= 0,
        text: String(document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').slice(0, ${textLimit}),
        // total counts everything that matched, not just what fits under the
        // limit — the same contract the panel's guest returns. Without it a caller
        // cannot tell "this page has 25 interactive elements" from "this page has
        // 114 and you are looking at the first 25", which is exactly the state a
        // model has to be warned about before it indexes into a truncated list.
        total: all.length,
        // Where this slice starts and whether the list continues, so a caller can
        // page through a page with more interactive elements than one answer holds
        // instead of concluding that the missing ones do not exist.
        offset: start,
        more: start + elements.length < total,
        frames: frames.length === 0 ? undefined : frames,
        elements: elements.map((el, index) => ({
          index,
          loc: loc(el),
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type') || undefined,
          label: label(el),
          selector: stableSelector(el),
          value: el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? String(el.value || '').slice(0, 100) : undefined,
          disabled: el.disabled === true ? true : undefined,
          onScreen: screenSet.has(el) ? true : undefined,
        })),
      });
    })()`)
    const parsed = JSON.parse(raw)
    // The index markers live on the page and die with the next re-render; these
    // entries are what lets a caller keep using `#14` across one. Recorded here,
    // where the snapshot that numbered them still knows every selector.
    const memo = new Map()
    for (const element of parsed.elements ?? []) {
      if (typeof element?.index === 'number') {
        memo.set(element.index, { loc: element.loc, tag: element.tag, label: element.label ?? '' })
      }
    }
    if (memo.size > 0) this.refLocs.set(sessionId, memo)
    return parsed
  }

  /**
   * Re-find a snapshot index whose marker attribute disappeared.
   *
   * The page re-rendered (a framework replaced the node) or a newer snapshot
   * renumbered the markers; the element itself is usually still there, and the
   * last snapshot that numbered it recorded its selector, tag and label. Only a
   * match on the selector plus the tag — and the label, when both sides have
   * one — is accepted: pointing at a neighbour is worse than asking the caller
   * to read the page again.
   *
   * @returns the located element, or undefined when no honest match exists.
   */
  async recoverIndex(sessionId, index) {
    const memo = this.refLocs.get(sessionId)?.get(index)
    if (memo === undefined || typeof memo.loc !== 'string' || memo.loc === '') return undefined
    const selector = selectorOfLoc(memo.loc)
    if (selector === undefined) return undefined
    let located
    try {
      located = await this.locateSelector(sessionId, selector)
    } catch {
      return undefined
    }
    if (located.tag !== memo.tag) return undefined
    if (memo.label !== '' && located.label !== '') {
      // Snapshot labels are capped; compare the readable head rather than all of it.
      const head = memo.label.slice(0, 24)
      if (!located.label.startsWith(head) && !memo.label.startsWith(located.label.slice(0, 24))) return undefined
    }
    // Restore the marker so the next target on this index resolves directly.
    await this.evaluate(
      sessionId,
      `(() => { const el = document.querySelectorAll(${JSON.stringify(selector)})[0]; if (el) el.setAttribute('data-dsh-bp-index', ${JSON.stringify(String(index))}); })()`,
    ).catch(() => {})
    return { ...located, recovered: true }
  }

  /** Screen-space centre of an indexed element, scrolled into view. */
  async locate(sessionId, index) {
    const page = await this.pageFor(sessionId)
    const raw = await page.evaluate(`(() => {
      const el = document.querySelector('[data-dsh-bp-index="${index}"]');
      if (!el) return JSON.stringify({ found: false });
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return JSON.stringify({ found: false, hidden: true });
      return JSON.stringify({
        found: true,
        x: Math.round(rect.x + rect.width / 2),
        y: Math.round(rect.y + rect.height / 2),
        tag: el.tagName.toLowerCase(),
        label: String(el.getAttribute('aria-label') || el.innerText || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
      });
    })()`)
    const located = JSON.parse(raw)
    if (located.found !== true) {
      if (located.hidden === true) throw new Error(`element #${index} has zero size — it is hidden (display:none or collapsed), so a click would land on whatever is behind it`)
      const recovered = await this.recoverIndex(sessionId, index)
      if (recovered !== undefined) return recovered
      throw new Error(`element #${index} is gone — the page changed after the snapshot that numbered it (a navigation, a re-render, or a newer snapshot renumbered them); call browser_embedded_snapshot again`)
    }
    return located
  }

  /** Screen-space centre of a CSS-selected element, scrolled into view. */
  async locateSelector(sessionId, selector) {
    const page = await this.pageFor(sessionId)
    // `matches` is carried out on purpose. A selector that names several elements
    // used to resolve to the first one and report success, which reads to a model
    // as "I clicked the thing" when it may have clicked a neighbour. Returning to
    // the first match is still the behaviour (it is what a browser does), but the
    // count travels back so the caller can be told.
    const raw = await page.evaluate(`(() => {
      const needle = ${JSON.stringify(String(selector))};
      const all = document.querySelectorAll(needle);
      const el = all[0];
      if (!el) return JSON.stringify({ found: false, matches: 0 });
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return JSON.stringify({ found: false, hidden: true, matches: all.length });
      return JSON.stringify({
        found: true,
        matches: all.length,
        x: Math.round(rect.x + rect.width / 2),
        y: Math.round(rect.y + rect.height / 2),
        tag: el.tagName.toLowerCase(),
        label: String(el.getAttribute('aria-label') || el.innerText || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
      });
    })()`)
    const located = JSON.parse(raw)
    if (located.found !== true) {
      if (located.hidden === true) throw new Error(`element ${JSON.stringify(selector)} has zero size — it is hidden (display:none or collapsed), so a click would land on whatever is behind it`)
      throw new Error(`no element matches ${JSON.stringify(selector)}`)
    }
    return located
  }

  /** Screen-space centre of whatever a target names, index or selector alike. */
  async locateTarget(sessionId, target) {
    const { index, selector } = normalizeTarget(target)
    return selector !== undefined ? this.locateSelector(sessionId, selector) : this.locate(sessionId, index)
  }

  /**
   * Does the measured point still land on the target?
   *
   * Measuring and dispatching are separate round-trips. A page that inserts or
   * reflows content between them moves the element out from under the
   * coordinates, and the click lands on whatever slid into that spot — on a
   * busy page that is a neighbouring button, not a failure. `elementFromPoint`
   * is the cheap way to notice before the click goes somewhere unintended.
   */
  async pointHitsTarget(sessionId, x, y, target) {
    const key = elementKey(target)
    return this.evaluate(
      sessionId,
      `(() => {
        const want = document.querySelector(${JSON.stringify(key)});
        if (want === null) return false;
        const hit = document.elementFromPoint(${x}, ${y});
        if (hit === null) return false;
        return hit === want || want.contains(hit) || hit.contains(want);
      })()`,
    )
  }

  /**
   * What is covering the target, if anything.
   *
   * `pointHitsTarget` answers yes/no. When the answer is no, the caller otherwise
   * only learns "the click may have missed" and retries blindly. Naming the thing
   * in the way — a cookie banner, a modal, an ad overlay — is what turns that into
   * "close it first".
   *
   * @returns `{ tag, label, selector? }` for the covering node, or undefined when
   *   the point really does land on the target (or nothing changed there).
   */
  async occlusionAt(sessionId, x, y, target) {
    const key = elementKey(target)
    const raw = await this.evaluate(
      sessionId,
      `(() => {
        const want = document.querySelector(${JSON.stringify(key)});
        if (want === null) return null;
        const hit = document.elementFromPoint(${x}, ${y});
        if (hit === null) return null;
        if (hit === want || want.contains(hit) || hit.contains(want)) return null;
        const tag = hit.tagName.toLowerCase();
        const label = String(hit.getAttribute('aria-label') || hit.getAttribute('title') || hit.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
        const id = hit.getAttribute('id');
        return { tag, label, ...(id === null ? {} : { selector: '#' + CSS.escape(id) }) };
      })()`,
    )
    return raw ?? undefined
  }

  /**
   * Locate a target, re-measuring while the point no longer lands on it.
   *
   * @param sessionId - the calling session.
   * @param target - index or CSS selector.
   * @param attempts - how many measurements to spend before trusting the last.
   * @returns the located point.
   */
  async locateStable(sessionId, target, attempts = 3) {
    let located = await this.locateTarget(sessionId, target)
    for (let attempt = 1; attempt < attempts; attempt += 1) {
      if (await this.pointHitsTarget(sessionId, located.x, located.y, target)) return located
      await sleep(30)
      located = await this.locateTarget(sessionId, target)
    }
    return located
  }

  /** Click one targeted element with real input events. */
  async click(sessionId, target, { double = false } = {}) {
    const located = await this.locateStable(sessionId, target)
    const result = await this.clickAt(sessionId, located, { double })
    // Confirming where the click landed is worth one extra round-trip: on a page
    // that reflows between measure and dispatch the click can still land on a
    // neighbour, and the caller deserves to know rather than assume.
    let verified = true
    try {
      verified = await this.pointHitsTarget(sessionId, located.x, located.y, target)
    } catch {
      verified = false
    }
    // `verified: false` says the click may have missed; naming what was in the way
    // says what to close. Diagnosing must never fail the click itself.
    let occlusion
    try {
      occlusion = await this.occlusionAt(sessionId, located.x, located.y, target)
    } catch {
      occlusion = undefined
    }
    const diagnostic =
      occlusion === undefined
        ? {}
        : (() => {
            const node = occluderNode(occlusion)
            return { occludedBy: node, note: occlusionNote(node) }
          })()
    // A selector that names several elements is not an error — it is an ambiguity
    // the caller has to be able to see. Reporting the count is what turns "it
    // clicked something" into "it clicked the first of five". The count always
    // travels back; `ambiguous` only when there is more than one.
    const matches = Number(located.matches)
    if (Number.isFinite(matches) && matches > 1) {
      return {
        ...result,
        verified,
        ...diagnostic,
        matches,
        ambiguous: true,
        hint: `the selector matched ${matches} elements; the first one was clicked — pass a more specific selector (or an index) to choose another`,
      }
    }
    return { ...result, verified, ...diagnostic }
  }

  /** Click a CSS-selected element — the stable path across snapshot renumbering. */
  async clickSelector(sessionId, selector, { double = false } = {}) {
    // Routed through `click` on purpose: that is where the stale-point guard and
    // the post-click `verified` report live. Re-implementing the dispatch here
    // silently skipped both.
    return this.click(sessionId, { selector }, { double })
  }

  /** Dispatch a real pointer click at an already-resolved screen point. */
  async clickAt(sessionId, located, { double = false } = {}) {
    const page = await this.pageFor(sessionId)
    const point = { x: located.x, y: located.y, button: 'left' }
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: located.x, y: located.y, buttons: 0 })
    // No pause between move and press: every millisecond here is a window in
    // which a live page can reflow the element out from under the coordinates.
    // `locateStable` already confirmed the point lands on the target.
    // `clickCount` drives how the renderer interprets the gesture: a real double
    // click is press/release at 1 followed by press/release at 2. Sending two
    // count=2 pairs instead makes Chromium fire `dblclick` twice.
    const counts = double ? [1, 2] : [1]
    for (const [i, clickCount] of counts.entries()) {
      if (i > 0) await sleep(40)
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, clickCount, buttons: 1 })
      await sleep(8)
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, clickCount, buttons: 0 })
    }
    await sleep(120)
    return located
  }

  /**
   * What sits under a viewport point.
   *
   * `elementFromPoint` answers for the top document only, so a point inside a
   * cross-origin frame reports the frame element itself. That is not a failure of
   * this probe: it is the fact the caller needs — the click went somewhere the
   * page is not allowed to let anyone read.
   */
  async hitTest(sessionId, x, y) {
    const raw = await this.evaluate(
      sessionId,
      `(() => {
        const hit = document.elementFromPoint(${Number(x)}, ${Number(y)});
        if (hit === null) return null;
        const tag = hit.tagName.toLowerCase();
        return {
          hit: tag,
          label: String(hit.getAttribute('aria-label') || hit.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60),
          inFrame: tag === 'iframe' || tag === 'frame' ? true : undefined,
        };
      })()`,
    )
    return raw ?? undefined
  }

  /**
   * Validate a hand-supplied viewport point.
   *
   * Coordinates are CSS pixels of the page viewport, which is not the screenshot
   * when the panel is narrow: a 1440-wide page inside a 700 px panel has a 700 px
   * viewport. Saying so beats silently clicking the wrong place.
   */
  async checkPoint(sessionId, x, y) {
    const px = Math.round(Number(x))
    const py = Math.round(Number(y))
    if (!Number.isFinite(px) || !Number.isFinite(py)) {
      throw new Error('x and y must be finite numbers: pass viewport CSS pixels')
    }
    const size = await this.evaluate(sessionId, '({ w: innerWidth, h: innerHeight })')
    const w = Number(size?.w)
    const h = Number(size?.h)
    if (px < 0 || py < 0 || px >= w || py >= h) {
      throw new Error(`${px},${py} is outside the ${w}x${h} viewport — x and y are viewport CSS pixels, not screenshot pixels`)
    }
    return { x: px, y: py }
  }

  /**
   * Click a raw viewport point with real input.
   *
   * This is the only way into a cross-origin frame: its document cannot be
   * queried, but input is dispatched by the browser at a point, so it reaches
   * whatever renderer owns that point — including an out-of-process frame.
   */
  async clickPoint(sessionId, { x, y, double = false } = {}) {
    const point = await this.checkPoint(sessionId, x, y)
    // Measured before the click: afterwards the page may have navigated away from
    // under the pointer and the answer would describe the new page.
    const spot = await this.hitTest(sessionId, point.x, point.y).catch(() => undefined)
    await this.clickAt(sessionId, point, { double })
    return {
      x: point.x,
      y: point.y,
      ...(double === true ? { double: true } : {}),
      ...(spot === undefined
        ? {}
        : { hit: spot.hit, ...(spot.label === '' ? {} : { label: spot.label }), ...(spot.inFrame === true ? { inFrame: true } : {}) }),
    }
  }

  /** Move the pointer to a raw viewport point (see clickPoint for why). */
  async hoverPoint(sessionId, { x, y } = {}) {
    const point = await this.checkPoint(sessionId, x, y)
    const page = await this.pageFor(sessionId)
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, buttons: 0 })
    const spot = await this.hitTest(sessionId, point.x, point.y).catch(() => undefined)
    return {
      x: point.x,
      y: point.y,
      hovered: true,
      ...(spot === undefined ? {} : { hit: spot.hit, ...(spot.inFrame === true ? { inFrame: true } : {}) }),
    }
  }

  /** Click a raw viewport point and insert text — the frame-capable typing path. */
  async typePoint(sessionId, { x, y } = {}, text, { submit = false } = {}) {
    const point = await this.checkPoint(sessionId, x, y)
    const page = await this.pageFor(sessionId)
    const base = { x: point.x, y: point.y, button: 'left', clickCount: 1 }
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base, buttons: 1 })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, buttons: 0 })
    await sleep(60)
    if (text !== undefined && text !== '') await page.send('Input.insertText', { text })
    await sleep(60)
    if (submit) await this.press(sessionId, 'Enter')
    return { ...point, typed: text ?? '', submitted: submit === true }
  }

  /**
   * Click by the text a person can see.
   *
   * The search runs *in the page* (see {@link CLICK_TEXT_PROBE}) instead of over a
   * snapshot, because a snapshot is a reading view: it lists semantic controls
   * only, and the button a site built out of a `<span>` is not one. Reading is
   * capped on purpose — a page is not a prompt dump — and finding must not be, or
   * the answer would depend on how big the page happens to be.
   */
  async clickText(sessionId, text) {
    const want = String(text ?? '').trim()
    if (want === '') throw new Error('clickText needs some text to look for')
    const page = await this.pageFor(sessionId)
    // Function replacements: the needle is caller text, and `$&`/`$1` in it would
    // otherwise be read as a substitution pattern.
    const raw = await page.evaluate(
      CLICK_TEXT_PROBE.replace('__INTERACTIVE__', () => JSON.stringify(INTERACTIVE_SELECTOR))
        .replace('__WANT__', () => JSON.stringify(want))
        .replace('__NEEDLE__', () => JSON.stringify(want.toLowerCase())),
    )
    const found = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (found?.ok !== true) throw new Error(found?.reason ?? `no clickable element matching ${JSON.stringify(want)}`)
    // Measured before the click: afterwards the page may have navigated away from
    // under the pointer and the answer would describe the new page.
    const spot = await this.hitTest(sessionId, found.x, found.y).catch(() => undefined)
    await this.clickAt(sessionId, { x: found.x, y: found.y }, {})
    return {
      found: true,
      label: found.label,
      tag: found.tag,
      match: found.match,
      x: found.x,
      y: found.y,
      matches: found.matches,
      ...(found.ambiguous === true ? { ambiguous: true, candidates: found.candidates } : {}),
      verified: true,
      ...(spot === undefined ? {} : { hit: spot.hit }),
    }
  }

  /**
   * Focus an indexed field and insert text.
   *
   * The click is not decoration: `Input.insertText` is a silent no-op unless the
   * renderer has a focused text-accepting element (references/PITFALLS.md #12).
   */
  async type(sessionId, target, text, { submit = false } = {}) {
    const page = await this.pageFor(sessionId)
    const located = await this.locateStable(sessionId, target)
    const base = { x: located.x, y: located.y, button: 'left', clickCount: 1 }
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base, buttons: 1 })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, buttons: 0 })
    await sleep(60)
    if (text !== undefined && text !== '') await page.send('Input.insertText', { text })
    await sleep(60)
    if (submit) await this.press(sessionId, 'Enter')
    return { ...located, submitted: submit === true }
  }

  /**
   * Replace a field's value outright, React/Vue controlled inputs included.
   *
   * Goes through the native value setter so the framework's synthetic event
   * system observes the change; `insertText` appends and would leave the old
   * value behind.
   *
   * @param sessionId - the calling session.
   * @param target - field index from the latest snapshot, or a CSS selector.
   * @param text - the value to end up with (empty string clears the field).
   * @returns the value now in the field.
   */
  async fill(sessionId, target, text) {
    const page = await this.pageFor(sessionId)
    const key = elementKey(target)
    const raw = await page.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(key)});
      if (!el) return JSON.stringify({ ok: false, reason: ${JSON.stringify(`no element matches ${key}`)} });
      if (el.isContentEditable) {
        el.focus();
        el.textContent = ${JSON.stringify(String(text))};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return JSON.stringify({ ok: true, value: el.textContent, mode: 'contenteditable' });
      }
      if (!('value' in el)) return JSON.stringify({ ok: false, reason: 'element has no value property: ' + el.tagName.toLowerCase() });
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      el.focus();
      if (setter) setter.call(el, ${JSON.stringify(String(text))});
      else el.value = ${JSON.stringify(String(text))};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return JSON.stringify({ ok: true, value: el.value, mode: 'value' });
    })()`)
    const parsed = JSON.parse(raw)
    if (parsed.ok !== true) throw new Error(parsed.reason)
    await sleep(60)
    return parsed
  }

  /** Dispatch one named key press. */
  async press(sessionId, key) {
    const page = await this.pageFor(sessionId)
    const spec = KEYS[key]
    if (spec === undefined) throw new Error(`unsupported key ${JSON.stringify(key)}; use one of ${Object.keys(KEYS).join(', ')}`)
    const common = {
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
      nativeVirtualKeyCode: spec.windowsVirtualKeyCode,
    }
    await page.send('Input.dispatchKeyEvent', { type: spec.text === undefined ? 'rawKeyDown' : 'keyDown', ...common, text: spec.text })
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common })
    await sleep(80)
    return { key }
  }

  /** Scroll the viewport, either in whole pages or by an explicit delta. */
  async scroll(sessionId, direction, { pixels } = {}) {
    const page = await this.pageFor(sessionId)
    const viewport = await page.viewport()
    const step = pixels ?? Math.round(viewport.height * 0.85)
    const deltas = {
      down: { deltaX: 0, deltaY: step },
      up: { deltaX: 0, deltaY: -step },
      left: { deltaX: -step, deltaY: 0 },
      right: { deltaX: step, deltaY: 0 },
      top: { deltaX: 0, deltaY: -1_000_000 },
      bottom: { deltaX: 0, deltaY: 1_000_000 },
    }
    const delta = deltas[direction]
    if (delta === undefined) throw new Error(`unsupported direction ${JSON.stringify(direction)}`)
    await page.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: Math.round(viewport.width / 2),
      y: Math.round(viewport.height / 2),
      ...delta,
    })
    await sleep(350)
    return this.status(sessionId)
  }

  /**
   * Pixels per CSS pixel on the live page.
   *
   * Headless pins this through emulation (`renderScale`), so the configured value
   * is the truth. Headed clears the override — the page then follows the real
   * window and reports the operating system's scaling, which on a 135% display is
   * 1.35. A capture is multiplied by this ratio, so without dividing it back out
   * the model's screenshot pixels and the page's CSS pixels disagree, and every
   * coordinate read off the picture lands 1.35× off target.
   */
  async deviceScaleFactor(page) {
    if (this.mode !== 'headed') return this.renderScale()
    try {
      const raw = await page.evaluate('window.devicePixelRatio || 1')
      const ratio = Number(raw)
      return Number.isFinite(ratio) && ratio > 0 ? ratio : 1
    } catch {
      return 1
    }
  }

  /**
   * The page's live CSS viewport.
   *
   * Headless keeps an emulated viewport that the plugin itself sets, so the stored
   * size is authoritative. Headed clears the override — the page follows the real
   * window — and the stored size is then just the configured one. Clipping a
   * capture to it silently cuts the window's actual page down to 1280×800.
   */
  async liveViewport(page) {
    try {
      const raw = await page.evaluate('JSON.stringify({ width: window.innerWidth, height: window.innerHeight })')
      const size = JSON.parse(raw)
      if (Number(size?.width) > 0 && Number(size?.height) > 0) {
        return { width: Number(size.width), height: Number(size.height) }
      }
    } catch {
      /* fall through to the configured size */
    }
    return this.viewportSize()
  }

  /** PNG screenshot as raw bytes; `selector` clips to one element. */
  async screenshot(sessionId, { format = 'png', fullPage = false, selector } = {}) {
    const page = await this.pageFor(sessionId)
    const scaleFactor = await this.deviceScaleFactor(page)
    let clip
    if (typeof selector === 'string' && selector !== '') {
      const raw = await page.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return 'null';
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const rect = el.getBoundingClientRect();
        return JSON.stringify({ x: rect.x, y: rect.y, width: rect.width, height: rect.height });
      })()`)
      if (raw === 'null') throw new Error(`no element matches ${JSON.stringify(selector)}`)
      const rect = JSON.parse(raw)
      clip = {
        x: Math.max(0, Math.round(rect.x)),
        y: Math.max(0, Math.round(rect.y)),
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
        scale: 1 / scaleFactor,
      }
    }
    // The panel may have reshaped this session's viewport (see `fitViewport`), so
    // the ceiling of an unclipped capture is the *live* viewport, not the
    // configured one — otherwise a tall panel would silently lose the bottom of
    // every model-facing screenshot. In headed mode "live" is the real window.
    const viewport =
      this.mode === 'headed' ? await this.liveViewport(page) : this.sessions.get(sessionId)?.viewport ?? this.viewportSize()
    // Chrome multiplies a clip's output by the live device scale factor, so a
    // `scale` of 1 yields `width × dpr` pixels. Divide it back out: the model has
    // no use for a frame larger than the page's CSS size, it only costs tokens and
    // (in headed mode) breaks its coordinate arithmetic. The panel, which must look
    // sharp on screen, takes the multiplier straight from the stream.
    const modelScale = 1 / scaleFactor
    const modelClip =
      clip !== undefined
        ? clip
        : fullPage
          ? undefined
          : { x: 0, y: 0, width: viewport.width, height: viewport.height, scale: modelScale }
    const result = await page.send('Page.captureScreenshot', {
      format,
      captureBeyondViewport: fullPage,
      ...(modelClip === undefined ? {} : { clip: modelClip }),
    })
    return { data: Buffer.from(result.data, 'base64'), mediaType: format === 'jpeg' ? 'image/jpeg' : 'image/png' }
  }

  // ------------------------------------------------------ dialogs, network, tabs

  /**
   * Answer the page-level dialog this session most recently raised.
   *
   * @param sessionId - the calling session.
   * @param options - `accept` maps to OK/Cancel, `text` fills a prompt.
   * @returns what was answered, plus the dialog that was open.
   */
  async dialog(sessionId, { accept = true, text } = {}) {
    const record = this.sessions.get(sessionId)
    if (record === undefined) throw new Error('this session has no open browser tab')
    const open = record.pendingDialog
    const params = { accept: accept === true }
    if (typeof text === 'string' && text !== '') params.promptText = text
    await record.page.send('Page.handleJavaScriptDialog', params)
    record.pendingDialog = undefined
    return { accepted: accept === true, promptText: params.promptText ?? null, saw: open ?? null }
  }

  /** The dialog currently blocking this session's page, if any. */
  pendingDialog(sessionId) {
    return this.sessions.get(sessionId)?.pendingDialog
  }

  /**
   * Fetch from inside the page, so the request carries the profile's cookies.
   *
   * Bound by the page's CORS rules: a cross-origin request the page itself could
   * not make fails here too. Same-origin is always safe.
   *
   * @param sessionId - the calling session.
   * @param options - URL, method, headers, body and a response size cap.
   * @returns the response, with the body truncated rather than refused.
   */
  async httpFetch(sessionId, { url, method = 'GET', headers, body, maxBytes = 200_000 } = {}) {
    const page = await this.pageFor(sessionId)
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error('url must start with http:// or https://')
    const cap = Math.max(1000, Number(maxBytes) || 200_000)
    const raw = await page.evaluate(`(async () => {
      try {
        const response = await fetch(${JSON.stringify(url)}, {
          method: ${JSON.stringify(String(method))},
          headers: ${JSON.stringify(headers ?? {})},
          ${body === undefined ? '' : `body: ${JSON.stringify(typeof body === 'string' ? body : JSON.stringify(body))},`}
          credentials: 'include',
        });
        const text = await response.text();
        return JSON.stringify({
          ok: true,
          status: response.status,
          statusText: response.statusText,
          url: response.url,
          contentType: response.headers.get('content-type'),
          truncated: text.length > ${cap},
          body: text.slice(0, ${cap}),
        });
      } catch (error) {
        return JSON.stringify({ ok: false, reason: String((error && error.message) || error) });
      }
    })()`, { awaitPromise: true })
    const parsed = JSON.parse(raw)
    if (parsed.ok !== true) throw new Error(`fetch failed: ${parsed.reason}`)
    return parsed
  }

  /** Every page target in this browser, annotated with the owning session. */
  async listTabs() {
    if (this.cdp === undefined) return []
    const result = await this.cdp.send('Target.getTargets').catch(() => ({ targetInfos: [] }))
    const owner = new Map([...this.sessions.values()].map((record) => [record.targetId, record.id]))
    return (result.targetInfos ?? [])
      .filter((target) => target.type === 'page')
      .map((target) => ({
        targetId: target.targetId,
        url: target.url,
        title: target.title,
        attached: target.attached === true,
        session: owner.get(target.targetId) ?? null,
      }))
  }

  /**
   * Point this session's tab at a different existing target.
   *
   * The previous tab stays open — it may belong to another session — so this is
   * a rebind, not a close.
   *
   * @param sessionId - the calling session.
   * @param targetId - a `targetId` reported by {@link listTabs}.
   */
  async bindTab(sessionId, targetId) {
    const record = this.sessions.get(sessionId)
    if (record === undefined) throw new Error('this session has no open browser tab')
    if (this.cdp === undefined) throw new Error('the browser is not running')
    const page = await this.cdp.attach(targetId)
    try {
      await page.enable()
      await this.applyViewport(page)
      await this.cdp.activate(targetId).catch(() => {})
    } catch (error) {
      await page.close().catch(() => {})
      throw error
    }
    await record.page.close().catch(() => {})
    record.page = page
    record.targetId = targetId
    record.pendingDialog = undefined
    this.touch()
    return this.status(sessionId)
  }

  /** Close one page target by id; a session-owned tab is torn down through it. */
  async closeTab(targetId) {
    if (this.cdp === undefined) return false
    const owner = [...this.sessions.values()].find((record) => record.targetId === targetId)
    if (owner !== undefined) return this.closeSession(owner.id, { reason: 'tab closed by agent' })
    await this.cdp.closeTarget(targetId).catch(() => {})
    return true
  }

  /**
   * Attach files to a file input, bypassing the native picker entirely.
   *
   * @param sessionId - the calling session.
   * @param index - element number of the file input.
   * @param files - absolute paths to attach.
   */
  async upload(sessionId, target, files) {
    const page = await this.pageFor(sessionId)
    // A page is untrusted input: it can name any path, and a prompt injection
    // would love `~/.ssh/id_rsa`. Refuse protected locations before CDP sees
    // the path, so nothing is attached even for a moment.
    const paths = (Array.isArray(files) ? files : [files]).map((file) => assertUploadAllowed(file))
    if (paths.length === 0) throw new Error('upload needs at least one file path')
    const key = elementKey(target)
    const { root } = await page.send('DOM.getDocument', { depth: 0 })
    const { nodeId } = await page.send('DOM.querySelector', { nodeId: root.nodeId, selector: key })
    if (nodeId === undefined || nodeId === 0) throw new Error(`no element matches ${describeTarget(target)} — call browser_embedded_snapshot again`)
    await page.send('DOM.setFileInputFiles', { files: paths, nodeId })
    await sleep(120)
    return { files: paths, target: describeTarget(target) }
  }

  /**
   * Choose where downloads land, creating the directory if needed.
   *
   * `Browser.setDownloadBehavior` is browser-scoped, so one call covers every
   * session tab.
   *
   * @param downloadPath - absolute directory, defaulting to ~/Downloads/dsh-embedded-browser.
   */
  /**
   * Point downloads somewhere, and optionally start one.
   *
   * On the headless tab a download is a real download: `Browser.setDownloadBehavior`
   * names the directory and the navigation triggers it. The panel cannot do this — the
   * host cancels `will-download` for that session — which is why the router intercepts
   * this call and fetches the bytes in the page instead.
   *
   * @param sessionId - the calling session.
   * @param options - `downloadPath`, and `url` to start one immediately.
   * @returns the directory, plus what was started when a URL was given.
   */
  async download(sessionId, { url, downloadPath } = {}) {
    const configured = await this.setDownloadPath(downloadPath)
    if (typeof url !== 'string' || url.trim() === '') return configured
    const page = await this.pageFor(sessionId)
    await page.send('Page.navigate', { url: url.trim() })
    return { url: url.trim(), downloadPath: configured.downloadPath, via: 'headless' }
  }

  async setDownloadPath(downloadPath) {
    if (this.cdp === undefined) throw new Error('the browser is not running')
    // Confined on purpose: a tool call must not be able to overwrite an arbitrary
    // file just because a page talked the agent into it.
    const dir = assertDownloadDir(downloadPath)
    mkdirSync(dir, { recursive: true })
    await this.cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: dir,
      eventsEnabled: true,
    })
    this.downloadPath = dir
    return { downloadPath: dir }
  }

  /** Current cookies (names and domains only — values are truncated). */
  async cookies(sessionId) {
    const page = await this.pageFor(sessionId)
    const result = await page.send('Network.getAllCookies')
    return (result.cookies ?? []).map((cookie) => ({
      name: cookie.name,
      domain: cookie.domain,
      path: cookie.path,
      expires: cookie.expires,
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
      session: cookie.session,
    }))
  }

  // ---------------------------------------------------- site authorization

  /**
   * Every cookie currently held by the persistent profile, straight from the
   * browser target. Does not start Chrome: a stopped browser has no cookies to
   * show, and opening a window just to answer a settings read would be a
   * surprise.
   */
  async allCookies() {
    if (this.cdp === undefined || this.cdp.closed === true) return undefined
    const result = await this.cdp.send('Storage.getCookies')
    return Array.isArray(result?.cookies) ? result.cookies : []
  }

  /**
   * Site list for the Settings drawer: running state, the rules in force, and
   * one row per root domain with its cookie count and blocked flag. Blocked
   * domains with no cookies are merged in by `buildSiteInventory`, so a rule
   * can be seen and switched off before anyone logs in.
   *
   * @param blockedDomains - current rules (normalized defensively here).
   * @returns `{ running, blockedDomains, sites }`.
   */
  async listSites(blockedDomains = []) {
    const rules = normalizeBlockedDomains(blockedDomains)
    const cookies = await this.allCookies()
    if (cookies === undefined) {
      // Do not start Chrome for this read. Revoked rules still need to appear so
      // the human can switch one off before the browser ever starts.
      return { running: false, blockedDomains: rules, sites: buildSiteInventory([], rules) }
    }
    return { running: true, blockedDomains: rules, sites: buildSiteInventory(cookies, rules) }
  }

  /**
   * Delete cookies and site storage, either for one domain subtree or for the
   * whole persistent profile.
   *
   * - `all`: `Network.clearBrowserCookies` + `Network.clearBrowserCache`, then
   *   `Storage.clearDataForOrigin` for every site already present (cookie
   *   domains and open session hosts).
   * - `domain`: delete only cookies whose domain is the target or a subdomain,
   *   then clear local storage / IndexedDB / Cache Storage etc. for the
   *   `https://` origins of the target and any matched subdomains.
   *
   * A stopped browser is not an error: there is nothing to clear, and the answer
   * says so instead of launching a window to clean an empty profile.
   *
   * @param options - `{ scope: 'all' | 'domain', domain? }`.
   * @returns counts and the display message for the panel.
   */
  async clearSiteData({ scope = 'all', domain } = {}) {
    if (scope !== 'all' && scope !== 'domain') {
      const error = new Error('scope must be "all" or "domain"')
      error.status = 400
      throw error
    }
    const target = normalizeDomain(domain)
    if (scope === 'domain' && target === '') {
      const error = new Error('domain is required for scope "domain"')
      error.status = 400
      throw error
    }
    if (this.cdp === undefined || this.cdp.closed === true) {
      return {
        ok: true,
        scope,
        running: false,
        clearedCookies: 0,
        clearedDomains: [],
        clearedOrigins: [],
        message: '后台浏览器未启动，没有需要清理的缓存或登录态。',
      }
    }
    const cookies = (await this.allCookies()) ?? []
    // Existing storage origins: each cookie's host (`.example.com` → example.com,
    // host-only `api.example.com` stays distinct so its origin storage is
    // cleared too) plus any host an open tab is on. A site can hold local
    // storage without ever setting a cookie, so cookies alone would miss it.
    const known = new Set()
    for (const cookie of cookies) {
      const holder = normalizeDomain(cookie.domain)
      if (holder !== '') known.add(holder)
    }
    for (const record of this.sessions.values()) {
      const host = hostOfUrl(record.url)
      if (host !== '') known.add(host)
    }

    const clearOrigins = async (domains) => {
      const clearedOrigins = []
      for (const item of domains) {
        const origin = `https://${item}`
        await this.cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: SITE_STORAGE_TYPES })
        clearedOrigins.push(origin)
      }
      return clearedOrigins
    }

    if (scope === 'all') {
      await this.cdp.send('Network.clearBrowserCookies')
      await this.cdp.send('Network.clearBrowserCache')
      const domains = [...known].sort()
      const clearedOrigins = await clearOrigins(domains)
      return {
        ok: true,
        scope,
        running: true,
        clearedCookies: cookies.length,
        clearedDomains: domains,
        clearedOrigins,
        message: `已清空全部缓存与登录态（${cookies.length} 个 Cookie，${domains.length} 个站点存储）。`,
      }
    }

    const matched = cookies.filter((cookie) => {
      const holder = normalizeDomain(cookie.domain)
      return holder === target || holder.endsWith(`.${target}`)
    })
    for (const cookie of matched) {
      const params = { name: cookie.name, domain: cookie.domain, path: cookie.path }
      if (cookie.partitionKey !== undefined) params.partitionKey = cookie.partitionKey
      await this.cdp.send('Network.deleteCookies', params)
    }
    const domains = new Set([target])
    for (const cookie of matched) {
      const holder = normalizeDomain(cookie.domain)
      if (holder !== '') domains.add(holder)
    }
    for (const existing of known) {
      if (existing === target || existing.endsWith(`.${target}`)) domains.add(existing)
    }
    const sorted = [...domains].sort()
    const clearedOrigins = await clearOrigins(sorted)
    return {
      ok: true,
      scope,
      running: true,
      clearedCookies: matched.length,
      clearedDomains: sorted,
      clearedOrigins,
      message: `已清除 ${target} 的 ${matched.length} 个 Cookie 及站点存储（不影响其他站点）。`,
    }
  }

  // ------------------------------------------------------- extended page ops

  /**
   * Evaluate an arbitrary expression in one session's page.
   *
   * `returnByValue` means only JSON-serializable values survive — a DOM node
   * comes back as `undefined`, so callers extract what they need in-page.
   *
   * @param sessionId - the calling session.
   * @param expression - the expression to evaluate.
   * @param options - whether to await a returned promise.
   * @returns the value the expression produced.
   */
  async evalJs(sessionId, expression, { awaitPromise = true } = {}) {
    const page = await this.pageFor(sessionId)
    const value = await page.evaluate(String(expression), { awaitPromise })
    return { ok: true, value: value === undefined ? null : value }
  }

  /**
   * Cheap page state: URL, title, readiness, viewport and scroll offsets.
   *
   * Also reports a coarse CAPTCHA signal (iframe/host fingerprints) so a caller
   * can decide to hand over to the human *before* typing into a bot-check page.
   *
   * @param sessionId - the calling session.
   * @returns page metadata.
   */
  async pageInfo(sessionId) {
    const page = await this.pageFor(sessionId)
    const raw = await page.evaluate(`(() => {
      const frames = [...document.querySelectorAll('iframe')].map((f) => String(f.src || ''));
      const captcha = frames.some((src) => /recaptcha|hcaptcha|turnstile|geetest|captcha/i.test(src))
        || document.querySelector('[class*=captcha],[id*=captcha],[class*=verify]') !== null;
      return JSON.stringify({
        url: location.href,
        title: document.title,
        readyState: document.readyState,
        viewport: { width: innerWidth, height: innerHeight },
        scroll: { x: Math.round(scrollX), y: Math.round(scrollY), height: Math.round(document.documentElement.scrollHeight) },
        humanCheck: { detected: captcha, kind: captcha ? 'captcha-fingerprint' : null },
      });
    })()`)
    return JSON.parse(raw)
  }

  /**
   * Read one element by CSS selector without taking a whole snapshot.
   *
   * @param sessionId - the calling session.
   * @param selector - CSS selector (first match wins).
   * @param what - one of text, html, value, attribute, visible, enabled, count.
   * @param attribute - attribute name when `what` is `attribute`.
   * @returns a small object carrying the requested field.
   */
  async readElement(sessionId, selector, what = 'text', attribute) {
    const page = await this.pageFor(sessionId)
    const raw = await page.evaluate(`(() => {
      const all = document.querySelectorAll(${JSON.stringify(String(selector))});
      const el = all[0];
      if (!el) return JSON.stringify({ ok: false, what: ${JSON.stringify(String(what))}, reason: 'no match' });
      const style = getComputedStyle(el);
      const value = (${JSON.stringify(String(what))});
      const pick = (name) => {
        if (name === 'html') return String(el.innerHTML || '').slice(0, 20000);
        if (name === 'value') return el.value !== undefined ? String(el.value) : '';
        if (name === 'attribute') return el.getAttribute(${JSON.stringify(attribute ?? '')}) ?? null;
        if (name === 'visible') return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length) && style.visibility !== 'hidden';
        if (name === 'enabled') return el.disabled !== true;
        if (name === 'count') return all.length;
        return String(el.innerText ?? el.textContent ?? '').replace(/\\s+/g, ' ').trim().slice(0, 20000);
      };
      return JSON.stringify({ ok: true, what: value, count: all.length, tag: el.tagName.toLowerCase(), result: pick(value) });
    })()`)
    const parsed = JSON.parse(raw)
    if (parsed.ok !== true) throw new Error(`no element matches ${JSON.stringify(selector)}`)
    return parsed
  }

  /**
   * Move the pointer over an indexed element without clicking it.
   *
   * A bare `mouseMoved` is what opens CSS `:hover` menus; Chrome drops later
   * `mousePressed` events on a menu that was never hovered first.
   *
   * @param sessionId - the calling session.
   * @param index - element number from the latest snapshot.
   * @returns where the pointer landed.
   */
  async hover(sessionId, target) {
    const page = await this.pageFor(sessionId)
    const located = await this.locateStable(sessionId, target)
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: located.x, y: located.y, buttons: 0 })
    await sleep(120)
    return located
  }

  /**
   * Poll the page until a condition holds, or throw on timeout.
   *
   * @param sessionId - the calling session.
   * @param options - `op` selects the condition; `timeoutMs` bounds the wait.
   * @returns the observation that satisfied the condition.
   */
  async waitFor(sessionId, { op = 'delay', selector, pattern, expression, timeoutMs = 10_000, ms } = {}) {
    const page = await this.pageFor(sessionId)
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 10_000)
    const budget = () => Math.max(50, deadline - Date.now())
    if (op === 'delay') {
      const delay = Math.max(0, Number(ms ?? timeoutMs) || 0)
      await sleep(delay)
      return { op, waited: true, waitedMs: delay }
    }
    if (op === 'selector') {
      if (typeof selector !== 'string' || selector === '') throw new Error('op=selector needs a selector')
      for (;;) {
        const state = await page.evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return JSON.stringify({ found: false });
          const style = getComputedStyle(el);
          const visible = !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length) && style.visibility !== 'hidden';
          return JSON.stringify({ found: true, visible });
        })()`)
        const parsed = JSON.parse(state)
        if (parsed.found === true && parsed.visible === true) return { op, selector, waited: true, state: 'visible' }
        if (Date.now() >= deadline) throw new Error(`wait for ${JSON.stringify(selector)} timed out after ${timeoutMs}ms`)
        await sleep(Math.min(budget(), 200))
      }
    }
    if (op === 'url') {
      const matcher = pattern === undefined ? '' : String(pattern)
      if (matcher === '') throw new Error('op=url needs a pattern')
      const regex = matcher.startsWith('/') && matcher.endsWith('/') ? new RegExp(matcher.slice(1, -1)) : undefined
      for (;;) {
        const current = await page.evaluate('location.href')
        const hit = regex !== undefined ? regex.test(current) : current.includes(matcher)
        if (hit) return { op, pattern: matcher, waited: true, url: current }
        if (Date.now() >= deadline) throw new Error(`wait for url ${matcher} timed out after ${timeoutMs}ms`)
        await sleep(Math.min(budget(), 200))
      }
    }
    if (op === 'function') {
      if (typeof expression !== 'string' || expression === '') throw new Error('op=function needs an expression')
      for (;;) {
        const value = await page.evaluate(`(() => { try { return !!(${expression}); } catch { return false; } })()`)
        if (value === true) return { op, expression, waited: true }
        if (Date.now() >= deadline) throw new Error(`wait for expression ${expression} timed out after ${timeoutMs}ms`)
        await sleep(Math.min(budget(), 200))
      }
    }
    if (op === 'load') {
      for (;;) {
        const state = await page.evaluate('document.readyState')
        if (state === 'complete') return { op, waited: true, readyState: state }
        if (Date.now() >= deadline) throw new Error(`wait for load timed out after ${timeoutMs}ms (readyState=${state})`)
        await sleep(Math.min(budget(), 200))
      }
    }
    throw new Error(`unsupported wait op ${JSON.stringify(op)}; use delay, selector, url, function or load`)
  }

  /**
   * Choose an option in a native `<select>`, firing input/change like a human.
   *
   * @param sessionId - the calling session.
   * @param target - the select's index, or a CSS selector.
   * @param value - option value or visible label.
   * @returns the selected value.
   */
  async select(sessionId, target, value) {
    const page = await this.pageFor(sessionId)
    const key = elementKey(target)
    const raw = await page.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(key)});
      if (!el) return JSON.stringify({ ok: false, reason: ${JSON.stringify(`no element matches ${key}`)} });
      if (el.tagName !== 'SELECT') return JSON.stringify({ ok: false, reason: 'not a <select> element: ' + el.tagName.toLowerCase() });
      if (el.disabled) return JSON.stringify({ ok: false, reason: 'select is disabled' });
      const wanted = ${JSON.stringify(String(value))};
      const options = [...el.options];
      const hit = options.find((option) => option.value === wanted)
        ?? options.find((option) => String(option.text).trim() === wanted)
        ?? options.find((option) => String(option.text).includes(wanted));
      if (!hit) return JSON.stringify({ ok: false, reason: 'no such option', options: options.slice(0, 40).map((o) => ({ value: o.value, text: String(o.text).trim().slice(0, 60) })) });
      el.value = hit.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return JSON.stringify({ ok: true, value: hit.value, text: String(hit.text).trim() });
    })()`)
    const parsed = JSON.parse(raw)
    if (parsed.ok !== true) throw new Error(parsed.options === undefined ? parsed.reason : `${parsed.reason}: ${JSON.stringify(parsed.options)}`)
    return parsed
  }

  /**
   * Set a checkbox/radio to a wanted state, doing nothing when already there.
   *
   * @param sessionId - the calling session.
   * @param target - the box's index, or a CSS selector.
   * @param checked - the state to end up in.
   * @returns whether a click was needed.
   */
  async check(sessionId, target, checked = true) {
    const page = await this.pageFor(sessionId)
    const key = elementKey(target)
    const name = describeTarget(target)
    const raw = await page.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(key)});
      if (!el) return JSON.stringify({ found: false });
      return JSON.stringify({
        found: true,
        tag: el.tagName.toLowerCase(),
        type: el.type ?? null,
        checked: el.checked === true || el.getAttribute('aria-checked') === 'true',
        disabled: el.disabled === true,
      });
    })()`)
    const state = JSON.parse(raw)
    if (state.found !== true) throw new Error(`no element matches ${name} — call browser_embedded_snapshot again`)
    if (state.disabled === true) throw new Error(`element ${name} is disabled`)
    if (state.checked === (checked === true)) return { changed: false, checked: state.checked, target: name }
    const located = await this.click(sessionId, target)
    return { changed: true, checked: checked === true, target: name, ...located }
  }

  /**
   * Drag from one indexed element to another with a real pointer path.
   *
   * @param sessionId - the calling session.
   * @param from - element to pick up: index or CSS selector.
   * @param to - element to drop on: index or CSS selector.
   * @returns both endpoints.
   */
  async drag(sessionId, from, to) {
    const page = await this.pageFor(sessionId)
    const start = await this.locateStable(sessionId, from)
    const end = await this.locateStable(sessionId, to)
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x, y: start.y, buttons: 0 })
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: start.x, y: start.y, button: 'left', buttons: 1, clickCount: 1 })
    const steps = 12
    for (let step = 1; step <= steps; step += 1) {
      const x = Math.round(start.x + ((end.x - start.x) * step) / steps)
      const y = Math.round(start.y + ((end.y - start.y) * step) / steps)
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 })
      await sleep(20)
    }
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: end.x, y: end.y, button: 'left', buttons: 0, clickCount: 1 })
    await sleep(120)
    return { from: start, to: end }
  }
}
