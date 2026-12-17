# Changelog

All notable public releases of **`dsh-embedded-browser-next`** are documented here.

> Upstream [`imroc/dsh-embedded-browser`](https://github.com/imroc/dsh-embedded-browser) stopped at `0.3.0` (2026-09-21). This fork continues maintenance under [`LXYCWDMGS/dsh-embedded-browser-next`](https://github.com/LXYCWDMGS/dsh-embedded-browser-next). The published package name is now **`dsh-embedded-browser-next`**, so it can be installed straight from npm and China npm mirrors; the browser data directory keeps the old path (`$DSH_HOME/embedded-browser/profile`), so existing logins survive.

---

## 1.2.1 — 2026-12-17

In-page human hand-over banner inside the standalone window, per-site AI authorization toggles, and one-click / per-site cache and login cleanup.

### Standalone window `ask_human` overlay & `via: "window"` fix

- **In-page Shadow DOM banner inside standalone windows (`lib/window-overlay.js`).** When `browser_embedded_ask_human` fires on a session running in a standalone headed window, the host injects a closed Shadow DOM floating banner directly into the top document (`position: fixed; top: 12px; right: 16px; z-index: 2147483647`) with the AI's instruction, optional reply note, collapsible toggle, and **Done / 我已完成** button.
- **Survives SSO/QR redirects & bypasses CSP.** Registered via `Page.addScriptToEvaluateOnNewDocument` (guarded with `window.top !== window` to avoid iframe duplicates) and answered through a CDP `Runtime.addBinding` callback with strict `requestId` matching (no `fetch`, unaffected by site CSP/CORS). Cleans up cleanly on done, timeout, cancel, session close, or browser stop, staying synchronized with the Sidebar banner.
- **Accurate `via: "window"` reporting.** `browser_embedded_ask_human` now reports `via: "window"` when completed in a standalone headed window (no longer misreporting `via: "headless"` with misleading hints) and skips the 4 s sidebar guest wait when already in standalone window mode.

### Per-site AI authorization & cache/login cleanup

- **Domain authorization gate (`lib/site-policy.js` & `lib/router.js`).** Revoke or restore AI access per domain (matching root and subdomains, e.g. `discord.com` covers `*.discord.com`) persisted in `$DSH_HOME/embedded-browser/settings.json` (`blockedDomains`). Only blocks AI tool calls (`navigate`, `httpFetch`, `download`, and all current-page read/interaction tools) while leaving manual human browsing untouched and allowing the AI to navigate away to an allowed site.
- **Site inventory & cleanup API (`lib/browser.js` & `lib/routes.js`).** Added 3 DSH 0.3.0+-compatible authenticated routes (`GET /sites`, `POST /sites/policy`, `POST /sites/clear`, bringing the total to 16 HTTP routes): lists persistent-profile logged-in root domains merged with revoked rules without launching Chrome on demand, hot-applies domain policy toggles, and clears either a single domain's cookies + origin storage (`localStorage`/`IndexedDB`/`cache_storage`/etc.) or all browser cookies, cache, and site storage.
- **Settings drawer upgrade (`lib/client.js`).** Added a **站点授权与清理 / Site access & cleanup** section in the Settings drawer with per-site allow/revoke checkboxes, manual domain blocking, per-site **Clear login / 清登录** (with confirmation), and one-click **Clear all cache & logins / 一键清空全部缓存与登录态** (with confirmation and feedback). While the drawer is open it now fills the panel and scrolls internally with an always-visible 10 px scrollbar (stable gutter, theme-neutral thumb and track), and the web page underneath is hidden until Settings is closed (no more half-height drawer above a white stage strip that looked unloaded).

### Human hand-over sound & standalone-window switch polish

- **`ask_human` audible cue (`lib/sound.js`, `lib/index.js`).** New `askHumanSound` setting (default `true`, persisted in `settings.json` and hot-applied by `applySettings`; `GET/POST /settings` exposes it and rejects non-boolean values with 400). On `human-request` the host computes `soundMode` as `off` when muted, `host` on Windows/macOS, otherwise `web`, and broadcasts it with the request. On Windows the host synthesises a deliberately loud, self-contained 16-bit mono WAV (two tones 880 Hz → 1174.66 Hz, ~410 ms, 0.85 peak, short fades) in the user temp directory and plays it synchronously via `(New-Object System.Media.SoundPlayer '<wav>').PlaySync()` in hidden `powershell.exe` (falling back to `[System.Media.SystemSounds]::Asterisk.Play()` if the temp file cannot be written) — the built-in Asterisk sound proved too quiet during live acceptance. macOS plays `Glass.aiff` via `afplay`; all are asynchronous `execFile` calls with a 10 s timeout (a hidden PowerShell cold launch measured ~3.4 s, so the original 3 s budget killed the cue before it could play) that never throw or reject (spawn errors, thrown loggers and hung launchers all resolve `false`). A remote Web UI or a failed host player gets `soundMode: 'web'`: the panel synthesises a soft two-tone ~250 ms cue (660 Hz → 880 Hz, sine, fade in/out) with native `AudioContext` + `OscillatorNode` and dedupes by `request.id`. The Settings drawer has a **人工接管提示音 / Hand-over sound** switch with matching zh/en copy.
- **Standalone-window switch transition (`lib/router.js`, `lib/client.js`).** `openWindow` (used by both the toolbar button and `present({ mode: 'window' })`) broadcasts `window-transition` `{ state: 'opening' }` before starting the browser and `{ state: 'failed', error }` on failure; success ends the transition with the existing `open: true, windowed: true` state push. The panel adds a `windowTransition` state machine: spinner + hint **正在切换到独立窗口… / Switching to standalone window…**, a 25 s timeout that turns into a failure, suppression of the empty/checking state while `open` briefly drops to `false`, a dedicated `failed` mask showing the real reason with **重试独立窗口 / Retry standalone window** and **回到侧栏 / Back to sidebar**, and retry using the last known page URL. While the switch is in flight or failed, the panel's WebSocket is kept alive through the restart gap so the success/failure state is never lost; dismissing the failure closes it quietly again. The HTTP client also surfaces the host's error text instead of a bare status code.

### Verification

- 501 automated tests across 55 test files (481 from the first v1.2.1 slice plus 20 new tests covering `lib/sound.js` including the loud Windows cue WAV, the `askHumanSound` setting/UI wiring, Web Audio fallback, `window-transition` broadcasts and the client switch state machine), green on Node 24.

---

## 1.2.0 — 2026-12-15

Smoother DSH UI performance, clearer AI surface guidance, race-free surface switching, a rebuilt Settings drawer, and DSH 0.3.0-rc.2 auth compatibility.

### Performance & DSH UI smoothness

- **No hidden shadow loading while browsing natively.** Guest navigation (`view-nav`) now calls `manager.recordUrl()` instead of shadow-navigating headless Chrome in the background; native panel WebSocket connections pass `native=1` so `welcome()` skips `seedFrame()`, and `pushState()` uses light status queries for native guests.
- **Zero-observer link interception & event-driven downloads.** Replaced the full-DOM `MutationObserver` in `lib/client.js` with a single capture-phase click listener for `a[target="_blank"]`, and replaced 1 s `executeJavaScript` download polling with an event-driven `__DEB_DL_READY__` message hook.
- **Reduced background polling & async trace logs.** Merged `/sessions` polling between `BrowserTabTitle` and `watchSessions` into a shared subscriber (slowing to 20 s when hidden), disabled the 3 s metrics timer in native view mode, and switched `lib/routes.js` `trace()` to the async log writer.

### AI surface guidance

- **Unified layer & login vocabulary across prompts and tools.** Updated `systemPrompt`, `LAYER_NOTE`, and `navigate` / `status` / `present` tool copy so the AI knows when to proactively switch to `window` mode (persistent logins across restarts, shared profile, cross-origin iframes).
- **`surfaceCapabilities` in `browser_embedded_status`.** Status responses now include `surfaceCapabilities: { persistentProfile, crossOriginFrameClick }` so models can decide based on live layer capabilities.

### Surface switching & race fixes

- **Live URL sync into `window` and back.** `openWindow` now queries the live native guest URL (with `lastUrls` fallback) before opening the standalone window, and `restoreFromWindow()` updates the panel URL before unmounting windowed state while resetting float refs and manual zoom (`setManualZoom(null)`).
- **Deterministic `window → float` transition.** Replaced the fixed 600 ms sleep in `toggleFloat` with a `pendingFloatRef` + `nativeReady` handshake (plus a 3 s fallback and unmount cleanup), cleared stale titles on navigation, and fixed `window-closed` zh/en copy.

### Rebuilt Settings panel

- **Live switches, presets, and one-click reclaim.** Added live-applied AI surface permissions (`aiPresent`, `aiPresentFloat`, `aiPresentWindow`, with sub-toggles disabled when `aiPresent === 'off'`), restart-noted `compactTools`, a live runtime summary (`liveGuests`, `browserRunning`, `browserMode`), a scrollable drawer (`max-height: 55%`), save feedback (`已保存 ✓`), three one-click presets (**省内存 / Memory Saver**, **均衡 / Balanced**, **多任务常驻 / Multi-task**), and **释放闲置内存 / Reclaim idle memory** (`POST /reclaim-now`).

### DSH 0.3.0-rc.2 compatibility

- **Dual 0.2.x / 0.3.0+ webServer auth contract.** Added `auth: 'required'` to all 13 HTTP routes and the `/stream` upgrade route, introduced `rejectionFor(connection, req, peer)` (supporting both 0.2.x `connection.requestRejection` and 0.3.0+ `PeerScope`), updated the upgrade handler to `(req, socket, head, peer)` forwarding `head`, and made `connection` lazily resolved via `ctx.inject(['webServer'], ...)`. Fixed the sidebar panel hanging on "checking browser..." in DSH `0.3.0-rc.2`.

### Verification

- 434 automated tests across 49 test files, green on Node 24; verified live on DSH Desktop `0.3.0-rc.2`.

---

## 1.1.0 — 2026-12-13

Faster tool turns, a batch tool, and DSH 0.3 compatibility.

### AI turn speed (P0)

- **Per-method timeouts replace the single 30-second ceiling.** Guest calls now fail fast (4 s for reads, 6 s for interactions and snapshots, 15 s for navigation, waits, downloads and HTTP) instead of blocking for half a minute. A guest timeout no longer falls back to the headless browser — that would answer from a different browser than the one the human is looking at.
- **New `browser_embedded_batch`.** Chains 1–12 steps in one call (navigate / click / fill / press / scroll / select …) with `stopOnError`, `stepDelayMs`, and optional `withSnapshot`. A failure reports `failedStep` plus the page state in `current`.
- **Action settle and change digest.** Mutating actions wait for the page to settle and report what changed (url / title / scroll / element count), so a model stops re-reading the page just to find out.

### Tool ergonomics and self-healing (P1)

- All 27 tool descriptions rewritten as single decision lines (40–700 characters) instead of prose.
- **New `compactTools` config** (default `false`): `true` publishes only the 15 highest-traffic tools. Unlike `lazyTools` this is a name whitelist and needs no skill activation.
- **Stable snapshot hints.** Snapshot entries carry `sel=`, preferring `#id` > `[data-testid]` > `[name]` (max 40 characters) and never a positional path.
- **Click occlusion detection.** A click landing on a covering element reports `occludedBy` and a note instead of silently doing nothing.

### Rendering, resources and architecture (P2/P3)

- **Manual zoom in the sidebar.** New `−` / `自动` / `+` controls (50 %–150 %); `自动` hands control back to aspect-fit. Bounded to the native view, where it actually moves the page.
- **Async log writer.** Boot and stream logs buffer through a 250 ms `appendFile` writer with 1 MB rotation and a synchronous flush on exit, replacing per-line `statSync`.
- **Resource flags and `extraArgs` dedup.** Chrome gains `--disable-background-networking`, `--disable-component-update` and `--disable-default-apps`; duplicate switches are folded, including ones coming from user config (two copies of the same `--disable-*` makes Chrome exit at startup).
- **Temp screenshot cleanup.** Fallback screenshots in the system temp directory keep only the newest ten within an hour.
- **Surface state extracted** into `lib/surface-state.js`; the router answer shape is unchanged.

### DSH 0.3.0 compatibility

- `engines.dsh` corrected to the top level and set to `^0.2.2-rc.5 || ^0.3.0-rc.1`. The previous nested `dsh.engines.dsh` was never read by the host, so 0.3.0-rc.1 was accepted with no declaration at all.
- Verified against DSH `0.3.0-rc.1`: tool registration, batch, snapshot, screenshot (0.3 `attachments/v1/objects`), windowed mode, and the React 19 client runtime.

### Verification

- 384 automated tests, green on Node 24.

---

## 1.0.1 — 2026-12-09

Window-mode fixes and clearer login-persistence documentation. No API changes.

### Window fixes

- **Window geometry is no longer overwritten on launch.** Headed window mode stopped forcing `--window-size` and `--window-position=0,0` on every start, so resizing or dragging the standalone window no longer snaps back immediately after it opens.
- **Idle reclaim skips windowed sessions.** `reapOnce` now ignores sessions that live in a real window, so a window you are actually using is not closed after the 15-minute idle budget.
- **Idle shutdown clears `forceMode`.** A whole-browser idle shutdown no longer leaves a forced mode behind, which could make a later passive wake-up pop a standalone window nobody asked for.
- **No background screencast while a page is native.** In native-panel and windowed modes the plugin stops the `Page.startScreencast` stream, which the native guest never consumes — measurable CPU and memory savings.

### Docs & UI copy

- The native Sidebar and floating panel run in a **process-lifetime** webview partition (`dsh-sidebar-browser-*`, no `persist:` prefix). `README.md`, `README.en.md`, and the sidebar / float hints now say this plainly: **logins there are cleared when DSH quits and are not shared with the standalone window**. Users who need persistent, shared logins are pointed at **「独立窗口」 / Open in window**, which uses the on-disk profile.
- Fixed the close-tab confirmation, which wrongly claimed logins "live in the shared profile and stay" — true for the window and the background browser, not for the native sidebar.

### Verification

- 322 automated tests across 37 files, green on Node 22 (GitHub Actions CI) and Node 24.

---

## 1.0.0 — 2026-12-02

First public release of **`dsh-embedded-browser-next`**, consolidating all improvements since forking from upstream `0.3.0` (internal milestones `0.3.1`–`0.11.35`).

### Highlights

- **Three visible surfaces, one page (`sidebar`, `float`, `window`)**
  - Native right-Sidebar panel with on-demand mounting, floating panel mode (**Float / Dock**), and real standalone Chromium window mode (**Window**, `mode: headed` on Windows/macOS without Xvfb).
  - Seamless lossless return from standalone window back to panel/headless, plus automatic URL recovery (up to 8 sessions) if the window is closed manually.
  - Agent-initiated surface switching via `browser_embedded_present` (controlled by `aiPresent*` settings), with `layer` / `layerChanged` reporting.
- **Expanded 26-tool suite (`browser_embedded_*`)**
  - Registered at plugin load by default (`lazyTools: false`; opt-in gating behind `browser-use` skill via `lazyTools: true`).
  - Adaptive `browser_embedded_snapshot` sizing (80–240 elements with character budget and `offset` paging) and stable element `loc` handles.
  - Cross-origin iframe support via viewport coordinates (`x`/`y`) and `browser_embedded_frame` (`op=open` / `op=back`).
  - Tiered text clicking in `browser_embedded_click({ text })`: matches semantic controls first, then falls back to clickable non-semantic elements (`<span>`/`<div>` with `cursor:pointer`), while refusing to blind-click plain text and returning candidate selectors.
- **Reliability & process lifecycle**
  - Serialized Chrome start/stop/restart mutex and Windows process-tree cleanup (`taskkill /F /T /PID`).
  - Windows Edge process-handover detection via `/json/version` probe and graceful CDP `Browser.close` disconnect wait to prevent `code=21` profile-lock errors.
  - Automatic cleanup of stray `about:blank` launch tabs in headed window mode.
  - Idle browser residency & reclaim controls (`realBrowser`, `reclaimIdleMinutes`, `maxLiveBrowsers`, `idleShutdownMinutes`), editable live from the panel Settings popover.
- **Security hardening**
  - `browser_embedded_upload` blocks sensitive credential folders (`~/.ssh`, `~/.dsh`, `~/.gemini`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/.docker`) and OS system roots.
  - `browser_embedded_download` restricts `downloadPath` under `~/Downloads/dsh-embedded-browser`.
  - Windows external URL opening uses `rundll32.exe url.dll,FileProtocolHandler` with direct argv (eliminating `cmd.exe` shell injection).
- **Verification**
  - 320 automated unit tests across 37 test files, verified green on Node 22 (GitHub Actions CI) and Node 24.

### Maintenance & Authorship

- Code & engineering: **DeepSeek V4.1 Flash**
- Documentation & audit review: **Gemini 4 Neon**
- Human direction & release sign-off: **LXYCWDMGS**
- Original upstream author: **roc &lt;i@roc.im&gt;** (MIT)
