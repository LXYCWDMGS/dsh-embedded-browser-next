# Changelog

All notable public releases of **`dsh-embedded-browser-next`** are documented here.

> Upstream [`imroc/dsh-embedded-browser`](https://github.com/imroc/dsh-embedded-browser) stopped at `0.3.0` (2026-09-21). This fork continues maintenance under [`LXYCWDMGS/dsh-embedded-browser-next`](https://github.com/LXYCWDMGS/dsh-embedded-browser-next). The published package name is now **`dsh-embedded-browser-next`**, so it can be installed straight from npm and China npm mirrors; the browser data directory keeps the old path (`$DSH_HOME/embedded-browser/profile`), so existing logins survive.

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
