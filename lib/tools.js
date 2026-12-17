/**
 * The model-facing tool set.
 *
 * Every tool works on **the calling session's own tab**: the handler reads the
 * session id off its execution context, so the model never has to know that
 * sessions exist, and two sessions can never steer each other's page. They do
 * share the Chrome profile — and therefore the login state — on purpose.
 *
 * Names are prefixed `browser_embedded_` on purpose: the BrowserSkill plugin
 * owns `browser_*` for the user's real browser, this suite drives the Chrome
 * that lives inside the container, and a duplicate tool name aborts plugin load.
 * The prefix is what the `browser-use` skill routes on, so keep the two in step.
 *
 * Registration is lazy (see `./lazy.js`): nothing here is published until the
 * `browser-use` skill has been invoked, so this module *builds* the suite and
 * the caller decides when it goes live.
 *
 * @module dsh-embedded-browser/tools
 */

import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { SNAPSHOT_BUDGET_CHARS, SNAPSHOT_CAP, SNAPSHOT_FLOOR } from './snapshot-window.js'
import { diffIdentity, identityOf, pause, settleDelay } from './settle.js'
import { pruneTempScreenshots } from './temp-shots.js'
import { handoverVia } from './human.js'

/**
 * The tools `compactTools: true` publishes.
 *
 * Everything else stays defined and tested, so turning the switch on never changes
 * behaviour — only which schemas are on the wire. The set is the path a routine
 * browse actually walks: see the page, open it, act on it, read it back.
 */
export const COMPACT_CORE = new Set([
  'browser_embedded_status',
  'browser_embedded_page_info',
  'browser_embedded_navigate',
  'browser_embedded_snapshot',
  'browser_embedded_screenshot',
  'browser_embedded_batch',
  'browser_embedded_click',
  'browser_embedded_fill',
  'browser_embedded_type',
  'browser_embedded_scroll',
  'browser_embedded_wait',
  'browser_embedded_js',
  'browser_embedded_present',
  'browser_embedded_ask_human',
  'browser_embedded_close',
])

/** Canonical values must be lossless JSON: drop `undefined` and functions. */
const clean = (value) => JSON.parse(JSON.stringify(value ?? null))

/** Render one canonical value as a single text block. */
const asText = (value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, undefined, 1) }]

/** Unconstrained JSON output plus the plugin's own text projection. */
const jsonOutput = () => ({ schema: { type: 'json' }, render: (_args, value) => asText(value) })

/**
 * The session a tool call belongs to.
 *
 * `exec.agent` is absent on agentless dispatches (service-internal, UI, command
 * paths), and a browser without an owner would be shared state again — so that
 * case is an error rather than a silent fallback.
 */
function sessionOf(exec) {
  const sessionId = exec?.agent?.id
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new Error('browser_embedded_* tools require a calling agent session; this call has no owning session')
  }
  return sessionId
}

/**
 * Name one element the way the manager expects: a snapshot index, or a CSS
 * selector.
 *
 * Snapshot indices are positional — any DOM change between the read and the
 * action invalidates them, which is what "element #14 is gone" means. A selector
 * is resolved fresh at action time, so prefer it for anything but a one-shot.
 */
function targetOf(args, label = 'element') {
  if (typeof args.index === 'number') return { index: args.index }
  if (typeof args.selector === 'string' && args.selector.trim() !== '') return { selector: args.selector.trim() }
  throw new Error(`name the ${label} with index (from browser_embedded_snapshot) or selector (a CSS selector)`)
}

/** Human-readable snapshot: header, numbered inventory, then page text. */
function formatSnapshot(value) {
  const lines = []
  if (value.collapsed === true) {
    lines.push('⚠ 面板现在是 0×0（被折叠或隐藏）：页面能读，但点击、输入、拖动都到不了页面。先让面板可见或展开右侧栏。', '')
  }
  if (value.title !== undefined || value.url !== undefined) lines.push(`${value.title ?? ''}`.trim(), `${value.url ?? ''}`.trim(), '')
  if (Array.isArray(value.elements) && value.elements.length > 0) {
    // Say which slice this is and what follows. A bare count reads as "the page
    // is nearly empty"; worse, the agent stops looking for the element it needs
    // instead of paging to it.
    const total = typeof value.total === 'number' ? value.total : value.elements.length
    const start = typeof value.offset === 'number' ? value.offset : 0
    const last = start + value.elements.length
    const more = value.more === true || last < total
    const span = total > value.elements.length ? `第 ${start + 1}–${last} 个 / 共 ${total}` : `${total} 个`
    lines.push(`可交互元素 (${span}${more ? `，继续用 offset=${last}` : ''}):`)
    for (const element of value.elements) {
      const bits = [`[${element.index}]`, `<${element.tag}>`]
      if (element.type !== undefined) bits.push(`type=${element.type}`)
      if (element.label !== undefined && element.label !== '') bits.push(`"${element.label}"`)
      // A handle that survives the next re-render: an index number does not.
      if (typeof element.selector === 'string' && element.selector !== '') bits.push(`sel=${element.selector}`)
      if (element.value !== undefined && element.value !== '') bits.push(`值="${element.value}"`)
      // What is on screen, without reordering the list: the caller can prefer these
      // without paging losing entries behind them.
      if (element.onScreen === true) bits.push('屏内')
      if (element.disabled === true) bits.push('(disabled)')
      lines.push(`  ${bits.join(' ')}`)
    }
    lines.push('')
  } else if (typeof value.total === 'number' && value.total > 0) {
    // Paged past the end. Saying so beats printing nothing and leaving the caller
    // to conclude the page changed under it.
    lines.push(`可交互元素：共 ${value.total} 个，offset=${value.offset ?? 0} 已经超过末尾`, '')
  }
  if (Array.isArray(value.frames) && value.frames.length > 0) {
    // Say plainly which frames are opaque. An agent that is not told "this is a
    // cross-origin frame, use coordinates" concludes that clicking is impossible
    // and hands the job back to the human — which is what used to happen.
    lines.push(`内嵌框架 (${value.frames.length}):`)
    for (const [index, frame] of value.frames.entries()) {
      const bits = [`[${index}]`, `@${frame.x},${frame.y} ${frame.w}x${frame.h}`]
      if (frame.origin === 'same') bits.push('同源')
      else if (typeof frame.origin === 'string' && frame.origin !== '') bits.push(`来自 ${frame.origin}`)
      if (frame.readable === true) bits.push('顶层可读')
      else bits.push('跨域：DOM 读不到；坐标点，或用 browser_embedded_frame op=open index=' + index + ' 单独打开读（会丢原页面状态）')
      if (typeof frame.src === 'string' && frame.src !== '') bits.push(frame.src)
      lines.push(`  ${bits.join(' ')}`)
    }
    lines.push('')
  }
  if (typeof value.text === 'string' && value.text !== '') lines.push('页面正文:', value.text)
  return lines.join('\n')
}

/**
 * Build every tool this plugin registers.
 *
 * @param deps - browser manager, human broker, screencast hub, config, and the
 *   optional attachment service used to hand screenshots back to the model.
 * @returns tool definitions to register inside one effect.
 */
export function defineTools({ manager, human, hub, config, getAttachments, logger, getPanelAvailable = () => true }) {
  const screenshotRefs = new Map()
  let screenshotSequence = 0
  const askHumanTimeoutMs = Math.max(10_000, (config.askHumanTimeoutSeconds ?? 600) * 1000)
  const settleMs = settleDelay(config)

  /** Shared by every tool that can move the page. */
  const withSnapshotParameter = {
    type: 'boolean',
    description:
      'Also return a short snapshot of the page after the action settles — one call instead of two when you need to see what it landed on.',
  }

  /**
   * Read the page identity without ever failing the action it surrounds.
   *
   * These are bookkeeping reads around somebody else's work: a panel that is gone,
   * a page mid-navigation, or a guest that times out must not turn a successful
   * click into an error.
   */
  const readIdentity = async (sessionId) => {
    try {
      return identityOf(await manager.pageInfo(sessionId))
    } catch {
      return undefined
    }
  }

  /** A short read for `withSnapshot`, or undefined when the page cannot be read. */
  const shortSnapshot = async (sessionId) => {
    try {
      return formatSnapshot(clean(await manager.snapshot(sessionId, { maxElements: 40, maxChars: 800 })))
    } catch {
      return undefined
    }
  }

  /**
   * Run one page-moving action, then add what the caller would otherwise ask next:
   * whether the page moved, and on request a short read of where it landed.
   *
   * Both extras are best-effort — an unreadable page subtracts an answer, never the
   * action's own result.
   */
  const withSettle = async (sessionId, action, { withSnapshot } = {}) => {
    const before = await readIdentity(sessionId)
    const result = clean(await action())
    const extra = {}
    if (before !== undefined) {
      await pause(settleMs)
      const changed = diffIdentity(before, await readIdentity(sessionId))
      if (changed !== undefined) extra.changed = changed
    }
    if (withSnapshot === true) {
      const snapshot = await shortSnapshot(sessionId)
      if (snapshot !== undefined) extra.snapshot = snapshot
    }
    if (Object.keys(extra).length === 0) return result
    return result !== null && typeof result === 'object' && Array.isArray(result) !== true
      ? { ...result, ...extra }
      : { result, ...extra }
  }

  const status = defineTool({
    name: 'browser_embedded_status',
    description:
      "Report this session's browser: running state, URL/title, profile directory, pending human request, `layer` (`sidebar`/`float`/`window`/`headless`) and `surfaceCapabilities` (`persistentProfile`, `crossOriginFrameClick`): sidebar and float run in DSH's temporary partition (logins cleared when DSH exits, no cross-origin iframe clicks); window and headless share the persistent disk profile and CDP. After a move it adds `layerChanged` and `layerNote`. Call it first when browser state is unclear.",
    parameters: {},
    output: jsonOutput(),
    execute: async (_args, exec) => clean(await manager.status(sessionOf(exec))),
  })

  const navigate = defineTool({
    name: 'browser_embedded_navigate',
    description:
      "Open a URL in this session's own tab, starting the browser if needed. The login store depends on the layer: sidebar/float use DSH's temporary partition (cleared when DSH exits, not shared with window), while window and headless share the persistent disk profile (kept across restarts, shared by all sessions). For a routine of several steps prefer browser_embedded_batch.",
    parameters: {
      url: { type: 'string', required: true, description: 'Absolute http(s) URL to open.' },
      newTab: { type: 'boolean', description: "Discard this session's current page and open the URL in a fresh tab." },
      withSnapshot: withSnapshotParameter,
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      const url = String(args.url)
      if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http:// or https://')
      return withSettle(
        sessionId,
        async () => (args.newTab === true ? await manager.replaceTab(sessionId, url) : await manager.navigate(sessionId, url)),
        { withSnapshot: args.withSnapshot === true },
      )
    },
  })

  const frame = defineTool({
    name: 'browser_embedded_frame',
    description:
      "Open a cross-origin iframe as the page itself: its DOM is unreadable from the parent, so snapshot cannot see inside, and loading the frame as the top document makes snapshot/click/type work there. DESTRUCTIVE for the parent page — form fields, scroll position and open dropdowns are lost, and op=back only reloads the original URL without restoring state. Use it only when snapshot flagged the frame cross-origin; for one click inside it, coordinates are cheaper.",
    parameters: {
      op: {
        type: 'string',
        required: true,
        description:
          'open: load the frame as the page (needs index from the snapshot frames list, or url). back: return to the page that was open when op=open ran (reloads its URL; state is NOT restored).',
      },
      index: { type: 'number', description: 'op=open: frame number from browser_embedded_snapshot’s 内嵌框架 list.' },
      url: { type: 'string', description: 'op=open: the frame src instead of an index.' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      const op = String(args.op ?? '')
      if (op === 'open') return clean(await manager.frameOpen(sessionId, { index: args.index, url: args.url }))
      if (op === 'back') return clean(await manager.frameBack(sessionId))
      throw new Error('op must be "open" or "back"')
    },
  })

  const snapshot = defineTool({
    name: 'browser_embedded_snapshot',
    description:
      "Read the page as structured text: title, URL, a numbered inventory of interactive elements (each with a stable `sel=` hint) and the visible text. The list is capped; the header says which slice this is and how to page with `offset`. A truncated list is not a dead end — click by selector or by visible text still finds unlisted elements.",
    parameters: {
      maxChars: { type: 'number', description: 'Truncate the page text at this many characters (default 4000).' },
      maxElements: { type: 'number', description: 'Exact number of interactive elements to list, instead of the automatic size.' },
      offset: { type: 'number', description: 'Skip this many entries before listing — page through a long inventory. Use the number in the header.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => asText(formatSnapshot(value)),
    },
    execute: async (args, exec) =>
      clean(
        await manager.snapshot(sessionOf(exec), {
          maxChars: args.maxChars,
          maxElements: args.maxElements,
          offset: args.offset,
          floor: SNAPSHOT_FLOOR,
          cap: SNAPSHOT_CAP,
          budget: SNAPSHOT_BUDGET_CHARS,
        }),
      ),
  })

  const click = defineTool({
    name: 'browser_embedded_click',
    description:
      "Click an element by snapshot index, selector, visible text, or raw x/y viewport coordinates. Real input is dispatched, so hover/focus behaves like a human click. `double=true` double-clicks. Use x/y only for a cross-origin frame, which no selector reaches into. If something covers the target the answer carries `occludedBy` — close that first, then click again.",
    parameters: {
      index: { type: 'number', description: 'Element number from the latest browser_embedded_snapshot.' },
      selector: { type: 'string', description: 'CSS selector — stable across snapshots, unlike element numbers.' },
      text: { type: 'string', description: 'Visible text of the element to click (exact match first, then substring). Semantic controls are tried first, then any visible element whose text matches, so a button built out of a span is found too. A match that does not look clickable is reported with its selector instead of being clicked blind.' },
      x: { type: 'number', description: 'Viewport CSS x for a coordinate click — the only way into a cross-origin iframe. Take it from the frame rect in snapshot, or from a screenshot.' },
      y: { type: 'number', description: 'Viewport CSS y, with x.' },
      double: { type: 'boolean', description: 'Double-click instead of a single click.' },
      withSnapshot: withSnapshotParameter,
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      const double = args.double === true
      return withSettle(
        sessionId,
        async () => {
          if (typeof args.index === 'number') return await manager.click(sessionId, args.index, { double })
          if (typeof args.selector === 'string' && args.selector !== '') {
            return await manager.clickSelector(sessionId, args.selector, { double })
          }
          if (typeof args.x === 'number' && typeof args.y === 'number') {
            return await manager.clickPoint(sessionId, { x: args.x, y: args.y }, { double })
          }
          if (typeof args.text === 'string' && args.text !== '') {
            if (double) throw new Error('text matching supports single clicks only; pass index or selector for a double-click')
            return await manager.clickText(sessionId, args.text)
          }
          throw new Error('provide index, selector, text, or x and y')
        },
        { withSnapshot: args.withSnapshot === true },
      )
    },
  })

  const type = defineTool({
    name: 'browser_embedded_type',
    description:
      "Focus a field and insert text, including React/Vue controlled inputs. `submit=true` presses Enter afterwards (a login form). Prefer fill to set a value; use type when real keystrokes or Enter-to-submit are the point. Name the field by index, selector, or x/y for a cross-origin frame.",
    parameters: {
      index: { type: 'number', description: 'Field element number from the latest snapshot.' },
      selector: { type: 'string', description: 'CSS selector for the field — stable across snapshots.' },
      x: { type: 'number', description: 'Viewport CSS x to click first, for a field inside a cross-origin iframe.' },
      y: { type: 'number', description: 'Viewport CSS y, with x.' },
      text: { type: 'string', required: true, description: 'Text to insert.' },
      submit: { type: 'boolean', description: 'Press Enter after typing.' },
      withSnapshot: withSnapshotParameter,
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      const submit = args.submit === true
      return withSettle(
        sessionId,
        async () => {
          if (typeof args.x === 'number' && typeof args.y === 'number') {
            return await manager.typePoint(sessionId, { x: args.x, y: args.y }, String(args.text), { submit })
          }
          return await manager.type(sessionId, targetOf(args, 'field'), String(args.text), { submit })
        },
        { withSnapshot: args.withSnapshot === true },
      )
    },
  })

  const press = defineTool({
    name: 'browser_embedded_press',
    description:
      "Press one key in the page: Enter, Tab, Escape, Backspace, Delete, arrows, Home, End, PageUp, PageDown, Space.",
    parameters: {
      key: { type: 'string', required: true, description: 'Key name, e.g. Enter.' },
      withSnapshot: withSnapshotParameter,
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      return withSettle(sessionId, async () => await manager.press(sessionId, String(args.key)), {
        withSnapshot: args.withSnapshot === true,
      })
    },
  })

  const scroll = defineTool({
    name: 'browser_embedded_scroll',
    description:
      "Scroll the page viewport: down, up, left, right, top, bottom, or an exact pixel distance.",
    parameters: {
      direction: { type: 'string', required: true, description: 'One of down, up, left, right, top, bottom.' },
      pixels: { type: 'number', description: 'Explicit scroll distance instead of one page.' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => clean(await manager.scroll(sessionOf(exec), String(args.direction), { pixels: args.pixels })),
  })

  const screenshot = defineTool({
    name: 'browser_embedded_screenshot',
    description:
      "Capture the page as an image to see the rendering — layout, CAPTCHAs, QR codes, charts. `selector` clips one element. Prefer snapshot for reading text.",
    parameters: {
      fullPage: { type: 'boolean', description: 'Capture the whole scrollable page instead of the viewport.' },
      selector: { type: 'string', description: 'CSS selector of one element to capture instead of the page.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => {
        try {
          const ref = value.attachmentId !== undefined ? screenshotRefs.get(value.attachmentId) : undefined
          if (ref !== undefined) {
            return [{ type: 'text', text: `屏幕截图 ${value.mediaType} ${value.bytes} 字节` }, { type: 'image', attachment: ref }]
          }
          return asText(value)
        } catch (error) {
          return asText({ error: `screenshot render failed: ${error.message}` })
        }
      },
    },
    execute: async (args, exec) => {
      const shot = await manager.screenshot(sessionOf(exec), {
        fullPage: args.fullPage === true,
        selector: typeof args.selector === 'string' && args.selector !== '' ? args.selector : undefined,
      })
      const attachments = getAttachments?.()
      if (attachments !== undefined) {
        try {
          const ref = await attachments.saveImage({ data: shot.data, mediaType: shot.mediaType })
          const attachmentId = `embedded-browser-shot-${++screenshotSequence}`
          screenshotRefs.set(attachmentId, ref)
          if (screenshotRefs.size > 8) screenshotRefs.delete(screenshotRefs.keys().next().value)
          return { attachmentId, bytes: shot.data.length, mediaType: shot.mediaType }
        } catch (error) {
          logger?.debug?.(`attachment save failed: ${error.message}`)
        }
      }
      const file = join(tmpdir(), `dsh-embedded-browser-${Date.now()}.png`)
      await writeFile(file, shot.data)
      // Fire and forget: the capture already succeeded, and a sweep that fails is
      // not the caller's problem.
      void pruneTempScreenshots(tmpdir())
      return { path: file, bytes: shot.data.length, mediaType: shot.mediaType }
    },
  })

  /**
   * Whether the human lets the agent move their view on its own.
   *
   * Moving the page is cheap and sometimes the only way to get a login done, but it
   * rearranges someone else's screen — so it is the human's switch, not ours, and a
   * refusal has to read like a setting rather than a bug.
   */
  const presentRefusal = (mode) => {
    if (config.aiPresent === 'off') return 'the human turned off agent-initiated surface changes (aiPresent: off)'
    if (mode === 'float' && config.aiPresentFloat === false) return 'the human turned off agent-initiated floating (aiPresentFloat: false)'
    if (mode === 'window' && config.aiPresentWindow === false) return 'the human turned off agent-initiated windows (aiPresentWindow: false)'
    return undefined
  }

  const present = defineTool({
    name: 'browser_embedded_present',
    description:
      "Move the page to a visible surface and report the layer now in force. Modes: `float` (floating panel), `sidebar` (docked right), `window` (a real separate browser window; may restart the browser once — logins kept, each conversation reopens its URL; the live page is moved, not reloaded). Prefer `window` when logins must survive restarts or be shared across sessions, when a click lands inside a cross-origin iframe, for native downloads, or when the panel hangs. `sidebar`/`float` use DSH's temporary partition: logins clear on DSH exit and do not reach the window. Asking for the current layer returns `moved: false` — not a switch. The human may refuse moves; report a refusal, do not retry.",
    parameters: {
      mode: { type: 'string', required: true, description: 'sidebar | float | window' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      const mode = String(args.mode ?? '').trim()
      if (mode !== 'sidebar' && mode !== 'float' && mode !== 'window') {
        throw new Error(`present needs mode: sidebar, float or window (got ${JSON.stringify(args.mode)})`)
      }
      const refused = presentRefusal(mode)
      if (refused !== undefined) throw new Error(`present refused: ${refused}`)
      return clean(await manager.present(sessionId, mode))
    },
  })

  const askHuman = defineTool({
    name: 'browser_embedded_ask_human',
    description:
      "Hand this tab to the person in front of the DSH Web UI and wait until they press 完成, or the timeout expires. Use it for anything only a human can do: credentials, QR codes, one-time codes, a CAPTCHA, an SSO step. A Sidebar panel shows the banner above its guest; a standalone window injects the same banner inside the page itself (it survives SSO/QR redirects). Only a truly invisible headless tab cannot reach a person — if the answer carries `via: \"headless\"`, do not retry; tell the human in chat, or present({ mode: \"window\" }) first and then ask in chat.",
    parameters: {
      instruction: { type: 'string', required: true, description: 'What the human should do, in their language, e.g. 请在浏览器面板里登录腾讯云控制台（账号密码或扫码），完成后点「我已完成」。' },
      timeoutSeconds: { type: 'number', description: 'How long to wait for the human (default from plugin config).' },
      url: { type: 'string', description: 'Optional URL to open before handing over.' },
    },
    output: jsonOutput(),
    timeoutMs: askHumanTimeoutMs + 60_000,
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      if (getPanelAvailable() !== true) {
        throw new Error('this deployment has no DSH Web UI, so the browser tab cannot be shown to a human; ask the human to supply the value directly')
      }
      const instruction = String(args.instruction ?? '请在浏览器面板里完成操作，然后点「我已完成」。')
      const timeoutMs = args.timeoutSeconds !== undefined ? Math.max(5_000, Number(args.timeoutSeconds) * 1000) : askHumanTimeoutMs
      // A conversation waiting on a person is the one thing that must not be
      // reclaimed while it waits: closing the page mid-hand-over would leave the
      // human looking at nothing after being told to look at something.
      hub.residency?.setPinned?.(sessionId, true)
      if (typeof args.url === 'string' && args.url !== '') await manager.navigate(sessionId, args.url)
      else await manager.ensureSession(sessionId)
      await hub.pushState({ force: true })
      // Give the sidebar tab a moment to mount and announce its guest. Without this
      // wait the branch above lands on the headless tab for the rest of the call,
      // and the human ends up operating a *different* browser — the exact failure
      // this tool exists to prevent.
      // In a standalone window there is no guest to wait for: the page is already
      // on screen and the window overlay renders the request inside it. Skipping
      // the 4 s wait here also means the banner appears promptly after the call.
      const standaloneWindow = manager.mode === 'headed' && hub?.guestAvailable?.(sessionId) !== true
      const watching = standaloneWindow ? false : await hub.waitForGuest(sessionId, 4_000)
      const onAbort = () => human.cancel(sessionId, 'cancelled')
      exec?.signal?.addEventListener?.('abort', onAbort, { once: true })
      try {
        const outcome = await human.ask(sessionId, instruction, { timeoutMs })
        // `watching` is a 4 s snapshot taken *before* the hand-over, and the panel
        // routinely finishes mounting after it — measured 2026-11-27: the human
        // pressed 我已完成 on a banner they could see, and the answer said
        // `via: "headless"`. Ask again now that the exchange actually happened; the
        // question "did a person see this page" has a better answer after it than
        // before it.
        const panelSeen = watching === true || (hub?.guestAvailable?.(sessionId) === true)
        // A headed process whose page is not answered by a Sidebar guest is the
        // standalone OS window: the human can see (and just clicked) the in-page
        // banner there, so calling that "headless" was both wrong and misleading.
        const via = handoverVia({ panelSeen, mode: manager.mode })
        // Nothing else happens here on purpose. This used to follow up with a status
        // read and a snapshot, and on the panel route those are guest round-trips with
        // a 30 s ceiling — so a click that settled the request instantly could still be
        // followed by half a minute of nothing before the agent said anything. The
        // human pressed a button; the tool answers now. The page is one call away.
        logger?.debug?.(`ask_human settled: ${outcome.status} after ${outcome.waitedMs}ms via=${via}`)
        return clean({
          ...outcome,
          sessionId,
          // Which browser the human was actually shown (`panel` = Sidebar/float
          // guest, `window` = the standalone headed window). `headless` is an
          // honest failure, not a silent one: nobody was looking at this page.
          via,
          hint: via !== 'headless'
            ? undefined
            : 'the sidebar browser did not open, so the human could not see the page; their confirmation may describe a different page — re-read it with browser_embedded_snapshot',
          /**
           * What to do next when the human saw nothing.
           *
           * A closed browser tab is the one case this tool cannot fix: the panel is
           * the only surface it can reach, and a tab nobody opened has no socket to
           * receive the request. Retrying would burn another timeout in silence, so
           * the answer says what the options are instead of leaving the model to
           * guess at an empty `via`.
           */
          advice: via !== 'headless'
            ? undefined
            : 'The human never saw this page: with the browser tab closed there is no surface to push it to. Ask them in chat to open it (right Sidebar → guide → 内嵌浏览器), or on a headed deployment call browser_embedded_present({ mode: "window" }) to show the page in a real window — then ask in chat rather than waiting on this tool again.',
        })
      } finally {
        exec?.signal?.removeEventListener?.('abort', onAbort)
      }
    },
  })

  const js = defineTool({
    name: 'browser_embedded_js',
    description:
      "Evaluate one JavaScript expression in the page and return its value — the escape hatch for data the snapshot misses, app state, or a quick computation. Only JSON-serializable results survive; a DOM node comes back as null.",
    parameters: {
      expression: { type: 'string', required: true, description: 'Expression to evaluate, e.g. "document.querySelectorAll(\'a\').length".' },
      awaitPromise: { type: 'boolean', description: 'Await a returned promise (default true).' },
    },
    output: jsonOutput(),
    execute: async (args, exec) =>
      clean(await manager.evalJs(sessionOf(exec), String(args.expression), { awaitPromise: args.awaitPromise !== false })),
  })

  const wait = defineTool({
    name: 'browser_embedded_wait',
    description:
      "Wait for a page condition instead of guessing with a fixed delay: a selector appears, the URL matches, an expression becomes truthy, or the document finishes loading. Use it after navigation and after anything that triggers async rendering.",
    parameters: {
      op: { type: 'string', required: true, description: 'One of selector, url, function, load, delay.' },
      selector: { type: 'string', description: 'op=selector: CSS selector that must become visible.' },
      pattern: { type: 'string', description: 'op=url: substring, or /regex/ form.' },
      expression: { type: 'string', description: 'op=function: JS expression that must become truthy.' },
      timeoutMs: { type: 'number', description: 'Budget in ms (default 10000).' },
      ms: { type: 'number', description: 'op=delay: fixed milliseconds to wait.' },
    },
    output: jsonOutput(),
    execute: async (args, exec) =>
      clean(
        await manager.waitFor(sessionOf(exec), {
          op: String(args.op ?? 'delay'),
          selector: args.selector,
          pattern: args.pattern,
          expression: args.expression,
          timeoutMs: args.timeoutMs,
          ms: args.ms,
        }),
      ),
  })

  const pageInfo = defineTool({
    name: 'browser_embedded_page_info',
    description:
      "Cheap page state without reading content: URL, title, readyState, viewport, scroll offsets, and a coarse CAPTCHA signal. Use it to check whether the page really changed.",
    parameters: {},
    output: jsonOutput(),
    execute: async (_args, exec) => clean(await manager.pageInfo(sessionOf(exec))),
  })

  const readElement = defineTool({
    name: 'browser_embedded_read_element',
    description:
      "Read one element by CSS selector without taking a whole snapshot: its text, HTML, current value, one attribute, or whether it is visible/enabled. Also reports how many elements matched.",
    parameters: {
      selector: { type: 'string', required: true, description: 'CSS selector (first match is read).' },
      what: { type: 'string', description: 'One of text (default), html, value, attribute, visible, enabled, count.' },
      attribute: { type: 'string', description: 'Attribute name when what=attribute.' },
    },
    output: jsonOutput(),
    execute: async (args, exec) =>
      clean(await manager.readElement(sessionOf(exec), String(args.selector), args.what ?? 'text', args.attribute)),
  })

  const hover = defineTool({
    name: 'browser_embedded_hover',
    description:
      "Move the pointer over an element without clicking. Required before clicking items inside a CSS :hover menu — those do not exist in the DOM until the pointer has been over the parent. Pass x/y to hover inside a cross-origin frame.",
    parameters: {
      index: { type: 'number', description: 'Element number from the latest snapshot.' },
      selector: { type: 'string', description: 'CSS selector — stable across snapshots, unlike element numbers.' },
      x: { type: 'number', description: 'Viewport CSS x to hover, for content inside a cross-origin iframe.' },
      y: { type: 'number', description: 'Viewport CSS y, with x.' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      if (typeof args.x === 'number' && typeof args.y === 'number') {
        return clean(await manager.hoverPoint(sessionId, { x: args.x, y: args.y }))
      }
      return clean(await manager.hover(sessionId, targetOf(args)))
    },
  })

  const tab = defineTool({
    name: 'browser_embedded_tab',
    description:
      "Inspect or rearrange this session's tabs: `list` reports every page target with its owning session, `switch` rebinds this session to another tab, `close` shuts one down. Stay on your own tab unless you deliberately need a different page.",
    parameters: {
      op: { type: 'string', required: true, description: 'One of list, switch, close.' },
      targetId: { type: 'string', description: 'op=switch/close: target id from op=list.' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      const op = String(args.op ?? 'list')
      if (op === 'list') return clean({ tabs: await manager.listTabs() })
      if (op === 'switch') {
        if (typeof args.targetId !== 'string' || args.targetId === '') throw new Error('op=switch needs targetId')
        return clean(await manager.bindTab(sessionId, args.targetId))
      }
      if (op === 'close') {
        if (typeof args.targetId !== 'string' || args.targetId === '') throw new Error('op=close needs targetId')
        return clean({ closed: await manager.closeTab(args.targetId) })
      }
      throw new Error(`unsupported tab op ${JSON.stringify(op)}; use list, switch or close`)
    },
  })

  const select = defineTool({
    name: 'browser_embedded_select',
    description:
      "Choose an option in a native <select>, firing the input/change events a human choice sends. Takes the option value or its visible label.",
    parameters: {
      index: { type: 'number', description: 'Element number of the <select>.' },
      selector: { type: 'string', description: 'CSS selector for the <select> — stable across snapshots.' },
      value: { type: 'string', required: true, description: 'Option value or visible label.' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => clean(await manager.select(sessionOf(exec), targetOf(args, 'select'), String(args.value))),
  })

  const check = defineTool({
    name: 'browser_embedded_check',
    description:
      "Set a checkbox or radio to a wanted state. Idempotent: already in that state does nothing, so it is safe to call without inspecting first.",
    parameters: {
      index: { type: 'number', description: 'Element number of the box.' },
      selector: { type: 'string', description: 'CSS selector for the box — stable across snapshots.' },
      checked: { type: 'boolean', description: 'Target state (default true).' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => clean(await manager.check(sessionOf(exec), targetOf(args, 'checkbox'), args.checked !== false)),
  })

  const dialog = defineTool({
    name: 'browser_embedded_dialog',
    description:
      "Answer the alert/confirm/prompt the page is blocking on. A page dialog freezes every later call on that tab, so call this first when a previous action seems to have hung. Accept or dismiss, optionally filling a prompt.",
    parameters: {
      accept: { type: 'boolean', description: 'true (default) accepts/OK, false cancels.' },
      text: { type: 'string', description: 'Text for a prompt dialog.' },
    },
    output: jsonOutput(),
    execute: async (args, exec) =>
      clean(await manager.dialog(sessionOf(exec), { accept: args.accept !== false, text: args.text })),
  })

  const http = defineTool({
    name: 'browser_embedded_http',
    description:
      "Fetch a URL from inside the page, so the request carries this profile's cookies and login state. Bounded by the page's CORS rules — same-origin always works. The body is truncated at maxBytes rather than refused. For public pages use a purpose-built HTTP tool instead.",
    parameters: {
      url: { type: 'string', required: true, description: 'Absolute http(s) URL.' },
      method: { type: 'string', description: 'HTTP method (default GET).' },
      headers: { type: 'object', additionalProperties: true, description: 'Request headers as a plain object.' },
      body: { type: 'string', description: 'Request body for POST/PUT.' },
      maxBytes: { type: 'number', description: 'Response body cap in bytes (default 200000).' },
    },
    output: jsonOutput(),
    execute: async (args, exec) =>
      clean(
        await manager.httpFetch(sessionOf(exec), {
          url: String(args.url),
          method: args.method,
          headers: args.headers,
          body: args.body,
          maxBytes: args.maxBytes,
        }),
      ),
  })

  const upload = defineTool({
    name: 'browser_embedded_upload',
    description:
      "Attach local files to an <input type=file> from the latest snapshot, bypassing the native file picker. Credentials folders (~/.ssh, ~/.dsh, ~/.gemini) and operating-system directories are refused.",
    parameters: {
      index: { type: 'number', description: 'Element number of the file input.' },
      selector: { type: 'string', description: 'CSS selector for the file input — stable across snapshots.' },
      files: { type: 'string', required: true, description: 'One absolute path, or several separated by newlines.' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const files = String(args.files)
        .split(/\r?\n/)
        .map((file) => file.trim())
        .filter((file) => file !== '')
      return clean(await manager.upload(sessionOf(exec), targetOf(args, 'file input'), files))
    },
  })

  const download = defineTool({
    name: 'browser_embedded_download',
    description:
      "Save a file: point downloads at a directory, or fetch one URL and write it there. In the side panel the host cancels real browser downloads, so the URL is fetched inside the page (with its cookies) and written by the node half — a download link the human clicks still produces a file.",
    parameters: {
      downloadPath: { type: 'string', description: 'Directory to save into; must be inside ~/Downloads/dsh-embedded-browser (omit for that default). Anything else is refused rather than clamped.' },
      url: { type: 'string', description: 'Optional: fetch this URL now and save it into that directory.' },
      maxBytes: { type: 'number', description: 'Refuse a body larger than this (default 32MB).' },
    },
    output: jsonOutput(),
    execute: async (args, exec) =>
      clean(
        await manager.download(sessionOf(exec), {
          downloadPath: args.downloadPath,
          url: args.url,
          maxBytes: args.maxBytes,
        }),
      ),
  })

  const drag = defineTool({
    name: 'browser_embedded_drag',
    description:
      "Drag one element onto another. A `draggable` source gets synthesized drag events (the panel cannot start an OS drag, so isTrusted=false); anything else gets a real pointer path. Both endpoints are snapshot indices or selectors.",
    parameters: {
      from: { type: 'number', description: 'Element number to pick up.' },
      fromSelector: { type: 'string', description: 'CSS selector for what to pick up (alternative to from).' },
      to: { type: 'number', description: 'Element number to drop on.' },
      toSelector: { type: 'string', description: 'CSS selector for where to drop (alternative to to).' },
    },
    output: jsonOutput(),
    execute: async (args, exec) =>
      clean(
        await manager.drag(
          sessionOf(exec),
          targetOf({ index: args.from, selector: args.fromSelector }, 'drag source'),
          targetOf({ index: args.to, selector: args.toSelector }, 'drop target'),
        ),
      ),
  })

  const fill = defineTool({
    name: 'browser_embedded_fill',
    description:
      "Set a field's value outright, including React/Vue controlled inputs — the framework sees the change. This is the default way to fill a form; use browser_embedded_type when you need real keystrokes or Enter-to-submit.",
    parameters: {
      index: { type: 'number', description: 'Field element number from the latest snapshot.' },
      selector: { type: 'string', description: 'CSS selector for the field — stable across snapshots.' },
      text: { type: 'string', required: true, description: 'The value to end up with (empty string clears the field).' },
      withSnapshot: withSnapshotParameter,
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      return withSettle(sessionId, async () => await manager.fill(sessionId, targetOf(args, 'field'), String(args.text)), {
        withSnapshot: args.withSnapshot === true,
      })
    },
  })

  /** Where the page ended up, including the surface, without ever failing. */
  const readCurrent = async (sessionId) => {
    try {
      const info = await manager.pageInfo(sessionId)
      if (info === null || typeof info !== 'object') return undefined
      const current = {}
      if (typeof info.url === 'string') current.url = info.url
      if (typeof info.title === 'string') current.title = info.title
      if (typeof info.layer === 'string') current.layer = info.layer
      return Object.keys(current).length > 0 ? current : undefined
    } catch {
      return undefined
    }
  }

  /**
   * One batch step → the manager call it means.
   *
   * Every op is exactly what its single-purpose tool calls, so a batch can never
   * grow behaviour the individual tools do not have.
   */
  const runBatchStep = async (sessionId, step) => {
    const op = String(step?.op ?? '')
    switch (op) {
      case 'navigate': {
        const url = String(step.url ?? '')
        if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http:// or https://')
        return await manager.navigate(sessionId, url)
      }
      case 'click': {
        const double = step.double === true
        if (typeof step.x === 'number' && typeof step.y === 'number') {
          return await manager.clickPoint(sessionId, { x: step.x, y: step.y }, { double })
        }
        if (typeof step.text === 'string' && step.text !== '') {
          if (double) throw new Error('text matching supports single clicks only; pass index or selector for a double-click')
          return await manager.clickText(sessionId, step.text)
        }
        // Same routing as the single-purpose tool: a selector takes the selector
        // path, or a headless fallback would look for a child selector instead.
        if (typeof step.selector === 'string' && step.selector !== '') {
          return await manager.clickSelector(sessionId, step.selector, { double })
        }
        return await manager.click(sessionId, targetOf(step, 'element'), { double })
      }
      case 'fill':
        return await manager.fill(sessionId, targetOf(step, 'field'), String(step.text ?? ''))
      case 'type':
        return await manager.type(sessionId, targetOf(step, 'field'), String(step.text ?? ''), { submit: step.submit === true })
      case 'press':
        return await manager.press(sessionId, String(step.key ?? ''))
      case 'hover':
        return await manager.hover(sessionId, targetOf(step, 'element'))
      case 'select':
        return await manager.select(sessionId, targetOf(step, 'element'), String(step.value ?? ''))
      case 'check':
        return await manager.check(sessionId, targetOf(step, 'element'), step.checked !== false)
      case 'scroll':
        return await manager.scroll(sessionId, String(step.direction ?? 'down'), { pixels: step.pixels })
      case 'wait':
        return await manager.waitFor(sessionId, {
          op: String(step.until ?? 'delay'),
          selector: step.selector,
          pattern: step.pattern,
          expression: step.expression,
          timeoutMs: step.timeoutMs,
          ms: step.ms,
        })
      case 'read_element':
        return await manager.readElement(sessionId, String(step.selector ?? ''), step.what, step.attribute)
      default:
        throw new Error(
          `unknown step op "${op}": use navigate, click, fill, type, press, hover, select, check, scroll, wait, or read_element`,
        )
    }
  }

  const batch = defineTool({
    name: 'browser_embedded_batch',
    description:
      "Run 1–12 steps in one call and get one combined answer — use it for a short routine (open, fill, press Enter, read) instead of a round trip per action. Each step is `{ op, ... }`, op being navigate, click, fill, type, press, hover, select, check, scroll, wait, read_element, with the same parameters as the matching tool (wait takes `until`). `stopOnError` (default true) stops at the first failure and names the step; `stepDelayMs` (0–2000) spaces them; `withSnapshot` adds a page read. The answer reports `current` — where the page ended up.",
    parameters: {
      steps: {
        type: 'array',
        required: true,
        description: 'Ordered steps, 1–12. Each step is an object with `op` plus that op’s parameters.',
        items: { type: 'object', additionalProperties: true, description: 'One step: op plus its arguments.' },
      },
      stopOnError: { type: 'boolean', description: 'Stop at the first failing step (default true).' },
      stepDelayMs: { type: 'number', description: 'Pause between steps in ms, 0–2000 (default 150).' },
      withSnapshot: { type: 'boolean', description: 'Also return a short snapshot of the page after the last step.' },
    },
    output: jsonOutput(),
    execute: async (args, exec) => {
      const sessionId = sessionOf(exec)
      const steps = Array.isArray(args.steps) ? args.steps : []
      if (steps.length === 0) throw new Error('steps must contain at least one step')
      if (steps.length > 12) throw new Error(`a batch runs at most 12 steps, got ${steps.length}`)
      const stopOnError = args.stopOnError !== false
      const gap = Math.min(2_000, Math.max(0, Number(args.stepDelayMs ?? 150) || 0))
      const results = []
      let failedStep
      for (const [index, step] of steps.entries()) {
        if (index > 0 && gap > 0) await pause(gap)
        const op = String(step?.op ?? '')
        try {
          const result = clean(await runBatchStep(sessionId, step))
          results.push({ index, op, ok: true, result })
        } catch (error) {
          const message = String(error?.message ?? error)
          results.push({ index, op, ok: false, error: message })
          if (failedStep === undefined) failedStep = { index, op, error: message }
          if (stopOnError) break
        }
      }
      const answer = {
        ok: failedStep === undefined,
        completed: results.filter((entry) => entry.ok).length,
        total: steps.length,
        results,
      }
      if (failedStep !== undefined) answer.failedStep = failedStep
      const current = await readCurrent(sessionId)
      if (current !== undefined) answer.current = current
      if (args.withSnapshot === true) {
        const snapshot = await shortSnapshot(sessionId)
        if (snapshot !== undefined) answer.snapshot = snapshot
      }
      return answer
    },
  })

  const close = defineTool({
    name: 'browser_embedded_close',
    description:
      "Close this session's tab and free its memory. The shared profile keeps every login, so the next call opens a fresh tab already authenticated. The human can close it from the sidebar too; the next tool call then simply opens a new one.",
    parameters: {},
    output: jsonOutput(),
    execute: async (_args, exec) => {
      const sessionId = sessionOf(exec)
      const closed = await manager.closeSession(sessionId, { reason: 'closed by the agent' })
      await hub.sync()
      await hub.pushState({ force: true })
      return { closed, sessionId }
    },
  })

  return [
    status,
    pageInfo,
    navigate,
    frame,
    snapshot,
    js,
    readElement,
    wait,
    click,
    type,
    fill,
    press,
    hover,
    select,
    check,
    scroll,
    drag,
    batch,
    screenshot,
    upload,
    download,
    http,
    dialog,
    tab,
    present,
    askHuman,
    close,
  ].filter((tool) => config.compactTools !== true || COMPACT_CORE.has(tool.name))
}
