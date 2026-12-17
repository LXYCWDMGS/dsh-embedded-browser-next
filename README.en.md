# dsh-embedded-browser-next

[简体中文](README.md) | **English**

> **Transparency note: this fork is AI-maintained.**
>
> Upstream [`imroc/dsh-embedded-browser`](https://github.com/imroc/dsh-embedded-browser) stopped at `0.3.0` (published 2026-09-21, last commit 2026-09-23), leaving five open issues and pull requests unanswered. **`dsh-embedded-browser-next`** picks up where it left off and evolves the plugin for modern DeepSeek Harness (DSH) builds. It ships under its own package name, **`dsh-embedded-browser-next`**, installable from npm and China npm mirrors; the browser data directory keeps the old path (`$DSH_HOME/embedded-browser/profile`), so existing logins survive. **If you previously installed the original `dsh-embedded-browser` 0.3.0, uninstall it first**, otherwise both plugin rows would coexist.
>
> **Every change since the fork has been produced by AI models under human direction (`LXYCWDMGS`)** — code and engineering by **DeepSeek V4.1 Flash**, documentation and audit review by **Gemini 4 Neon**. The human sets direction, reviews results, and makes every release call. You have the right to know that before installing.
>
> Original author: **roc &lt;i@roc.im&gt;** (MIT; original copyright preserved in [`LICENSE`](LICENSE)). Full history since the fork is recorded in [`CHANGELOG.md`](CHANGELOG.md). This fork is neither endorsed by nor affiliated with the original author.

A browser that lives inside your DSH host: **every DSH session gets its own tab**, the AI drives it with 27 `browser_embedded_*` tools, and you watch — or take over — that same page from an **on-demand right-Sidebar tab**, a **floating panel**, or a **real browser window**.

> **Important note on logins:** Sidebar and floating-panel modes run in a temporary native `<webview>` partition managed by DSH Desktop — **logins are cleared when you fully quit DSH and are not shared with the standalone window**. For sites that need persistent, shared logins across restarts (e.g., Discord, GitHub, Google), click **Open in window** in the toolbar (backed by a persistent local profile; the AI can still drive it).

---

## Quick Install

**Requirements:** DSH Desktop `^0.2.2-rc.5 || ^0.3.0-rc.1` (verified through `0.3.0-rc.2`, declared as `engines.dsh`), Node.js `>= 22.19`, and a Chromium-based browser (Chrome / Edge / Chromium, auto-detected, no build step).

### Option 1: DSH Desktop UI (Recommended)

1. Open DSH Desktop → **Plugins** → **Add Plugin**;
2. Make sure the install source is the **China mainland mirror** (fastest locally, no proxy needed);
3. Enter the package name and confirm:
   ```text
   dsh-embedded-browser-next
   ```
4. **Fully quit DSH Desktop (including the system tray icon) and relaunch** so the plugin loads.

### Option 2: DSH CLI

> The `desktop` profile is managed exclusively by the desktop app and the CLI refuses it outright, so desktop users should use Option 1. The command below applies to other profiles such as `web`.

```sh
# A non-desktop profile (replace `web` with the profile you actually use)
dsh plugin --profile web add dsh-embedded-browser-next
```

### Option 3: GitHub direct / offline tarball (fallback)

> The GitHub link does **not** go through the China mirror and needs a proxy; without one, download the `.tgz` and install from a local path.

```sh
# With a proxy: install straight from the GitHub repository
dsh plugin --profile web add github:LXYCWDMGS/dsh-embedded-browser-next

# Without one: download dsh-embedded-browser-next-1.2.1.tgz from Releases first, then:
dsh plugin --profile web add ./dsh-embedded-browser-next-1.2.1.tgz
```

> Release tarballs: [Releases](https://github.com/LXYCWDMGS/dsh-embedded-browser-next/releases) (`v1.2.1`). Fully restart DSH Desktop after installing.
> **Upgrading from `<= 0.2.0` (`dsh-browser-panel`)?** Point `profileDir` at `$DSH_HOME/browser-panel/profile` to keep existing logins.

---

## Why This Exists

- **No GUI on agent hosts:** Containers, VMs, and CI machines have no display to show a login screen.
- **Headless automation hits human walls:** SSO redirects, QR-code logins, SMS/TOTP codes, CAPTCHAs, and WebAuthn cannot be scripted away.
- **Cookie exports are brittle:** Copying cookies or `storageState` breaks on device-bound credentials, fingerprints, and session rotation.

With `dsh-embedded-browser-next`, you complete the human step right inside the DSH Web UI (or a real window managed by the plugin) on the exact page the AI is working on, then hand control back with one click.

---

## Three Surfaces, One Page

The same page can live on three visible surfaces (plus `headless` in the background). The AI always knows where the page is: `browser_embedded_status` reports `layer`, and whenever the surface changes, the next tool result includes `layerChanged` (e.g. `sidebar → float`) and a short explanation.

| Layer | Where it lives | Visibility & reclaim | Best for |
|---|---|---|---|
| `sidebar` | Right-Sidebar tab (default) | Hidden when switching conversations; idle real browsers reclaim after `reclaimIdleMinutes` | Day-to-day browsing alongside chat |
| `float` | Floating panel inside the DSH window (**Float / 浮窗**) | Hidden when switching conversations (lives in the same per-session subtree) | Resizing, moving aside, or freeing the sidebar |
| `window` | Real, separate browser window (**Window / 独立窗口**, `mode: headed`) | Survives conversation switches; governed by whole-browser `idleShutdownMinutes` | Multi-monitor use, cross-origin iframes, persistent logins |
| `headless` | Background host Chrome (no visible panel) | Governed by `idleShutdownMinutes` | Unattended automation when nobody is watching |

### Login durability across surfaces

- **Host Chrome (`window` and `headless`):** Uses a persistent profile on disk (`$DSH_HOME/embedded-browser/profile`). **All sessions share the same logins, and they survive DSH restarts.**
- **Native Sidebar panel (`sidebar` and `float`):** Runs in a DSH-issued **process-lifetime temporary partition** (`dsh-sidebar-browser-*`). Logins only last for the current DSH run, **are cleared when you fully quit DSH, and are not shared with the standalone window**. For sites that need persistent, shared logins across restarts, use **Open in window** in the toolbar (or `browser_embedded_present({ mode: "window" })`).

### Moving between surfaces

- The AI can move the page via `browser_embedded_present({ mode: "sidebar" | "float" | "window" })` without reloading the tab (subject to your `aiPresent*` settings).
- **Returning from `window` to the panel:** Because the panel and the standalone window are separate browser processes, clicking **Float / 浮窗** or **Back to panel / 回到面板** (or calling `present({ mode: "sidebar" | "float" })`) reads the window's current URL, closes the window back to headless (keeping the profile and logins intact), hands routing back to the panel, and reopens that URL in the panel (`restored: true`). Manually closing the real window also preserves URLs and falls back to headless (up to 8 sessions).
- **Switching to the standalone window:** Clicking **Window** or calling `present({ mode: "window" })` shows a **Switching to standalone window…** waiting mask in the panel, so the 1–2 s browser restart no longer flashes the empty state; success lands on the normal window notice, failure shows the real reason with **Retry standalone window** / **Back to sidebar**, and 25 s without a result becomes a retryable failure.
- **Why there is no in-app cross-conversation watch window:** Everything rendered inside the DSH UI belongs to a per-session subtree that hides on conversation switch. A pixel-stream watch window was tested earlier and removed because native-panel mode emits no pixel stream; `window` is the clean cross-conversation surface.

---

## Architecture

```text
AI Turn (27 browser_embedded_* tools)
  └── Router (lib/router.js)
        ├── Native Panel active ──► Right-Sidebar Tab / Float (lib/client.js) ◄── Human (mouse / keyboard / IME)
        └── Headless / Window   ──► Host Chrome via CDP (lib/browser.js)
                                      ├── Persistent profile ($DSH_HOME/embedded-browser/profile)
                                      └── Fallback stream hub (lib/screencast.js ◄──► Panel WebSocket / MJPEG)
```

- **Per-session isolation, shared identity:** Every session gets its own tab (created lazily on first tool call or manual panel open). Tools never take a `sessionId` parameter — each handler reads `exec.agent.id` from the execution context, so one session can never steer another session's tab.
- **Same-origin authentication:** All HTTP routes (`/api/dsh-embedded-browser/state`, `/open`, `/close`, `/open-window`, `/restore-panel`, `/open-external`, `/settings`, `/reclaim-now`, `/sites`, `/sites/policy`, `/sites/clear`, `/mjpeg`, `/sessions`, `/health`, `/debug`, `/human-done`) and `/stream` WebSocket upgrades sit behind DSH's own Web UI session auth (supporting both DSH 0.2.x `connection.requestRejection` and DSH 0.3.0+ `auth: 'required'` / `PeerScope`). No extra port, token, or tunnel.
- **Native panel + headless/window fallback:** On desktop/web UI with native guest support (`realBrowser: on-demand` by default), the AI routes tool calls directly to the visible panel you are looking at so both of you operate the exact same DOM. When the panel is closed, off, or promoted to `window`, routing seamlessly targets the host Chrome over CDP.

---

## Tools (27 Total)

By default (`lazyTools: false`), all 27 `browser_embedded_*` tools register at plugin load. Set `lazyTools: true` if you want to keep their schemas off the prompt until the `browser-use` skill is invoked (or `/browser-use` is typed); `compactTools: true` publishes only the 15 most-used tools.

| Category | Tool | What it does |
|---|---|---|
| **Observe** | `browser_embedded_status` | Running state, current tab URL/title, active `layer` (`sidebar`/`float`/`window`/`headless`), `surfaceCapabilities`, `layerChanged`, pending human action |
| | `browser_embedded_page_info` | Lightweight state: URL, title, `readyState`, viewport, scroll offsets, coarse CAPTCHA signal |
| | `browser_embedded_snapshot` | Title, URL, adaptive numbered inventory of interactive elements (with stable `loc` & `offset` paging), iframe list, visible text |
| | `browser_embedded_read_element` | Read one element by CSS selector (`text`, `html`, `value`, `attribute`, `visible`, `enabled`, `count`) |
| | `browser_embedded_js` | Evaluate a JS expression in the page (JSON-serializable result; awaits promises by default) |
| | `browser_embedded_screenshot` | Capture viewport, `fullPage`, or a `selector` clip as a PNG image attachment (falls back to OS temp dir if attachments are unavailable) |
| | `browser_embedded_wait` | Wait for `selector`, `url`, `function`, `load`, or `delay` instead of fixed sleeps |
| **Batch** | `browser_embedded_batch` | Chain 1–12 steps in one call (navigate / click / fill / press / scroll / select …); `stopOnError` stops at the first failure, `stepDelayMs` paces steps, optional `withSnapshot` returns the final snapshot plus `current` and `failedStep` |
| **Navigate & Frames** | `browser_embedded_navigate` | Open an `http(s)` URL (starts browser on first use; `newTab` replaces the session's tab) |
| | `browser_embedded_tab` | `list` all page targets, `switch` this session to another tab, or `close` a tab |
| | `browser_embedded_frame` | `op=open` opens a cross-origin iframe's URL as the top document to read/interact (destructive to parent page state); `op=back` reloads the original URL |
| **Act** | `browser_embedded_click` | Click by snapshot `index`, CSS `selector`, visible `text` (semantic controls first, then clickable non-semantic elements like `<span>`/`<div>`; refuses to blind-click plain text and returns its selector), or `x`/`y` viewport coordinates (for cross-origin iframes); supports `double` |
| | `browser_embedded_type` | Click-focus and type text (React/Vue compatible; `submit: true` presses Enter); supports `index`, `selector`, or `x`/`y` |
| | `browser_embedded_fill` | Replace an input's value outright via the native setter (React/Vue compatible) |
| | `browser_embedded_press` | Press a single key (`Enter`, `Tab`, `Escape`, `Backspace`, `Delete`, arrows, `Home`, `End`, `PageUp`/`Down`, `Space`) |
| | `browser_embedded_hover` | Move pointer over an element (or `x`/`y`) — required for CSS `:hover` menus |
| | `browser_embedded_select` | Select an option in a native `<select>` by value or visible label |
| | `browser_embedded_check` | Idempotently check or uncheck a checkbox/radio |
| | `browser_embedded_scroll` | Scroll `down`, `up`, `left`, `right`, `top`, or `bottom` (optional `pixels`) |
| | `browser_embedded_drag` | Drag one element onto another (real pointer path, or synthesized drag events for `draggable` elements in the panel) |
| **Files & Network** | `browser_embedded_upload` | Attach local file(s) to `<input type="file">` without a picker (blocks sensitive credential & OS system directories) |
| | `browser_embedded_download` | Set download directory or fetch a URL with page cookies into `~/Downloads/dsh-embedded-browser` (paths outside are refused) |
| | `browser_embedded_http` | `fetch` from inside the page carrying the profile's cookies (bound by page CORS; capped by `maxBytes`) |
| | `browser_embedded_dialog` | Accept or dismiss blocking `alert` / `confirm` / `prompt` dialogs |
| **Surface & Human** | `browser_embedded_present` | Move the page between `sidebar`, `float`, and `window` (governed by `aiPresent*` settings) |
| | `browser_embedded_ask_human` | Bring up this session's browser tab with an instruction banner and wait until the human clicks **Done / 我已完成** |
| | `browser_embedded_close` | Close this session's tab and free memory (keeps the shared profile and logins) |

---

## Sidebar Panel Controls

- **On-demand tab:** The **Browser / 浏览器** tab opens automatically when a session starts using the browser; conversations that never touch the browser show no extra tab. You can also open it manually from the right-Sidebar guide page.
- **Toolbar:** Back / Forward / Reload / Repaint, keyboard helpers (`Tab` / `⇧Tab` / `Enter`), **Zoom** (`−` / `Auto` / `+`, manual 50%–150%, **Auto** hands control back to aspect-fit), **Window / 独立窗口** (promote to the plugin's real Chromium window with persistent profile), **Float / 浮窗** (pop out inside DSH; toggles to **Dock / 收回** while floating), **Settings / 设置** (live status summary, three presets, one-click **Reclaim idle memory**, live AI surface-move switches, the **Hand-over sound** switch, `compactTools`, and **Site access & cleanup** for per-domain AI revoke/allow toggles, per-site login clear, and one-click clear all cache & logins), and **Close tab / 结束并清理**.
- **Hand-over banner:** Shown inside the requesting session's sidebar/float tab; when running in a **standalone window**, an isolated Shadow DOM floating banner is also injected directly inside the page via CDP (survives SSO/QR redirects, replies over a CDP binding unaffected by CSP). Clicking **Done / 我已完成** on either side clears both banners and resumes the AI immediately (optional note supported). A small dot on the tab chip signals a pending human request. A cue sounds once when the request arrives — on Windows the host plays a self-contained, high-amplitude ~0.41 s two-tone WAV, on macOS the OS notification sound, and a remote Web UI synthesises a soft two-tone cue with Web Audio (automatic web fallback if the host player fails); it is deduplicated per request and can be turned off in Settings.

---

## Browser Detection & Optional Lazy Tools

- **Auto-detection order:** `browserPath` config → `google-chrome-stable` / `google-chrome` / `chromium` / `chromium-browser` / `chrome` on `PATH` → Playwright cache → Puppeteer cache.
- **Headed mode:** On **Windows and macOS**, `mode: headed` opens a real browser window directly (no Xvfb needed). On **Linux**, `Xvfb` on `PATH` is optional (falls back to `--headless=new` when absent).
- **Optional `lazyTools: true`:** By default (`false`), all 27 tools are ready immediately with no skill required. Set `lazyTools: true` to save prompt tokens on non-browser turns, then invoke the `browser-use` skill (or type `/browser-use`) to unlock them (`SKILL_NAME` in `lib/lazy.js`).

---

## Quick Verification

1. Ask the AI to open a page:
   ```text
   Use browser_embedded_navigate to open https://example.com, then call browser_embedded_snapshot.
   ```
   (If you enabled `lazyTools: true`, invoke the `browser-use` skill or type `/browser-use` first.)
2. The **Browser / 浏览器** tab appears in the right sidebar automatically.
3. Test human hand-over:
   ```text
   Call browser_embedded_ask_human with "Please complete login in the panel, then click Done."
   ```
   Click **Done / 我已完成** — the tool call returns immediately and the AI continues on the authenticated page.
4. Open a second session and navigate — in host Chrome (`headless` / `window`), it shares the same persistent profile so logins carry over.

---

## Configuration

Override fields in your `cordis.patch.yml` (the `config` object is replaced as a whole, so include every key you customize):

```yaml
- id: embedded-browser
  config:
    mode: auto                 # auto | headed | headless
    viewport: 1440x900
    idleShutdownMinutes: 10
    realBrowser: on-demand     # on-demand | always | off
```

<details>
<summary>Full configuration reference (33 keys)</summary>

| Key | Default | Description |
|---|---|---|
| `browserPath` | `''` | Explicit Chrome/Chromium binary path; empty = auto-detect. |
| `profileDir` | `''` | Persistent profile directory; empty = `$DSH_HOME/embedded-browser/profile`. |
| `mode` | `'auto'` | `auto` = Xvfb headed on Linux when available, else headless. On Windows/macOS, `headed` opens a real browser window; `auto` runs headless. |
| `screen` | `'1440x900x24'` | Virtual display geometry (`WxHxD`) for private Xvfb on Linux. |
| `windowSize` | `'1440x900'` | Chrome window size in `headed` mode. |
| `viewport` | `'1440x900'` | Emulated page viewport and panel canvas coordinate space. |
| `xvfbDisplay` | `':99'` | Preferred X display for private Xvfb (auto-increments if taken). |
| `port` | `0` | Fixed CDP DevTools port; `0` picks a free port. |
| `startUrl` | `'about:blank'` | Initial URL of a fresh session tab. |
| `extraArgs` | `[]` | Extra Chromium command-line flags. |
| `snapshotMaxChars` | `4000` | Default visible text budget per `browser_embedded_snapshot`. |
| `maxElements` | `0` | Elements per snapshot; `0` = adaptive (80 floor, 240 cap, character budget, `offset` paging). Set a positive number for a fixed count. |
| `realBrowser` | `'on-demand'` | Native panel browser policy: `on-demand` (reclaimed when idle), `always` (kept per conversation), or `off` (headless only). |
| `reclaimIdleMinutes` | `15` | Minutes before an unpinned idle panel browser is reclaimed. |
| `maxLiveBrowsers` | `3` | Maximum concurrently live panel browsers (`0` = unlimited; LRU evicted first). |
| `idleShutdownMinutes` | `10` | Minutes before idle host Chrome shuts down (`0` = never). Lossless: tabs reopen at last URL and profile stays intact. Editable live in panel Settings. |
| `autoStart` | `false` | Launch host Chrome at DSH startup instead of on first tool call. |
| `lazyTools` | `false` | `false` = register all 27 tools at load; `true` = gate behind the `browser-use` skill. |
| `compactTools` | `false` | `false` = keep all 27 tools; `true` = publish only the 15 most-used ones (the rest stay defined but unregistered), a name-based whitelist that needs no skill activation. |
| `aiPresent` | `'allow'` | Allow (`allow`) or refuse (`off`) agent-initiated surface moves (`browser_embedded_present`). |
| `aiPresentFloat` | `true` | Allow agent to pop the page into a floating panel. |
| `aiPresentWindow` | `true` | Allow agent to move the page into a real browser window. |
| `askHumanTimeoutSeconds` | `600` | Default timeout for `browser_embedded_ask_human`. |
| `askHumanSound` | `true` | Play a cue when an `ask_human` request arrives (a louder self-contained WAV on Windows, the OS sound on macOS, Web Audio fallback elsewhere/on failure); hot-toggleable and persisted from Settings. |
| `startTimeoutMs` | `20000` | DevTools readiness timeout after launching Chrome. |
| `streamTransport` | `'mjpeg'` | Fallback panel frame transport: `mjpeg` (`<img>` pipeline) or `ws` (canvas rollback). |
| `screencastQuality` | `'balanced'` | JPEG quality preset: `smooth` (70), `balanced` (85), `sharp` (95). |
| `screencastMaxWidth` | `0` | Max streamed frame width; `0` derives from `viewport × renderScale`. |
| `adaptiveStream` | `true` | Lower frame resolution/quality briefly during motion for responsiveness, restore sharpness when still. |
| `streamFastScale` | `0.55` | Resolution multiplier during motion when `adaptiveStream: true`. |
| `streamFastQuality` | `50` | JPEG quality during motion when `adaptiveStream: true`. |
| `renderScale` | `1.5` | Viewport rasterization multiplier (`1` / `1.5` / `2`) for crisp HiDPI rendering (model screenshots remain CSS-sized). |
| `fitPanelAspect` | `true` | Match viewport aspect ratio to the sidebar panel while keeping configured width. |
| `maxViewportHeight` | `1000` | Height cap when `fitPanelAspect: true` (prevents infinite-scroll feeds from stalling). |
| `pollFrameMs` | `140` | Poll interval (ms, min `60`) for background sessions not holding the active screencast. |

</details>

---

## Security Notes

- **Shared Web UI authentication:** Panel HTTP/WS endpoints use DSH's own session auth. Anyone with Web UI access can drive the host browser.
- **Shared profile scope:** Sessions are isolated in page state, not identity — every session using host Chrome shares the same cookies and logins. Keep `$DSH_HOME/embedded-browser/profile` private and never commit it.
- **Path fences:**
  - `browser_embedded_upload` blocks sensitive credential directories (`~/.ssh`, `~/.dsh`, `~/.gemini`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/.docker`) and OS system roots.
  - `browser_embedded_download` restricts `downloadPath` to `~/Downloads/dsh-embedded-browser` (anything outside is refused).
  - External URL opening on Windows uses `rundll32.exe url.dll,FileProtocolHandler` with direct argv (no `cmd.exe` shell interpolation).
- **Non-root Chrome:** Run as a non-root user to keep Chromium's sandbox enabled; `--no-sandbox` is only added automatically when running as root.

---

## Troubleshooting

- **Browser not found:** Set `browserPath` in `cordis.patch.yml` to your local Chrome / Edge / Chromium executable.
- **Corrupted profile or reset logins:** Stop DSH, delete `$DSH_HOME/embedded-browser/profile`, and restart DSH (a clean profile is recreated on next use).
- **Check logs:** Diagnostic logs are written under `$DSH_HOME/logs/` (`browser-boot.log`, `browser-import.log`, `browser-stream.log`, `panel-trace.log`).

---

## Rollback

```sh
dsh plugin --profile desktop remove dsh-embedded-browser-next
# or uninstall directly from DSH Desktop → Plugins, then fully restart DSH Desktop
```

Your profile directory (`$DSH_HOME/embedded-browser/profile`) is preserved across uninstall; delete it manually if you want to wipe saved logins.

---

## Development & Testing

```sh
npm test   # runs all 55 unit test files (501 tests)
```

Logs are written under `$DSH_HOME/logs/` (`browser-boot.log`, `browser-import.log`, `browser-stream.log`, `panel-trace.log`). Set `DSH_BROWSER_TRACE=off` to silence panel traces.

---

## License

MIT
