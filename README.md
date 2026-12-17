# dsh-embedded-browser-next

**简体中文** | [English](README.en.md)

> **先读这一段：这个接续维护版由 AI 协作维护。**
>
> 上游 [`imroc/dsh-embedded-browser`](https://github.com/imroc/dsh-embedded-browser) 停更在 `0.3.0`（2026-09-21 发布，最后一次提交 2026-09-23），遗留的 5 个 issue 与 PR 均无回复。**`dsh-embedded-browser-next`** 是它的持续进化版，面向最新 DeepSeek Harness（DSH）长期迭代。包名独立为 **`dsh-embedded-browser-next`**，可直接从 npm 与国内镜像源安装；浏览器数据目录沿用旧路径（`$DSH_HOME/embedded-browser/profile`），登录态不受影响。**若此前装过原作者旧版 `dsh-embedded-browser` 0.3.0，请先卸载再安装本包**，避免两个插件同时占位。
>
> **自 fork 以来的每一处改动均由 AI 模型在人类（`LXYCWDMGS`）指导下完成**——代码与工程由 **DeepSeek V4.1 Flash** 编写，文档与审计复核由 **Gemini 4 Neon** 负责；人类负责拍板方向、审阅与最终发布决策。你有权在安装前清楚了解这一点。
>
> 原作者：**roc &lt;i@roc.im&gt;**（MIT 许可，原始版权声明保留于 [`LICENSE`](LICENSE)）。接续之后的完整变更记录见 [`CHANGELOG.md`](CHANGELOG.md)。本仓库不代表原作者立场，也未获其背书。

一个住在 DSH 宿主里的浏览器：**每个 DSH 会话拥有独立标签页**，AI 通过 27 个 `browser_embedded_*` 工具驱动页面，而你可以通过**按需弹出的右侧栏 tab**、**窗口内浮窗**或**独立真实浏览器窗口**随时观看和接管同一页。

> **关于登录态的重要说明**：侧栏与浮窗模式使用 DSH 桌面端分配的临时原生 `<webview>` 分区，**完整退出 DSH 后登录态会清空，且不与独立窗口共享**。如需跨重启长期保留并共享登录态（如 Discord、GitHub、Google 等），请点击工具栏 **「独立窗口」**（使用本地持久化 profile，AI 仍可继续操作）。

---

## 快速安装

**环境要求：** DSH 桌面端 `^0.2.2-rc.5 || ^0.3.0-rc.1`（已实测至 `0.3.0-rc.2`，声明见 `package.json` 的 `engines.dsh`）、Node.js `>= 22.19`、本机任意 Chromium 系浏览器（Chrome / Edge / Chromium，自动探测，纯 JS 免编译）。

### 方式一：DSH 桌面端界面安装（推荐）

1. 打开 DSH 桌面端 → 进入 **插件** → 点击 **添加插件**；
2. 确认安装源为 **「中国大陆镜像源」**（国内直连，无需代理）；
3. 在输入框中直接填包名并确认安装：
   ```text
   dsh-embedded-browser-next
   ```
4. 安装完成后，**完整退出 DSH 桌面端（含系统托盘图标）再重新启动**即可生效。

### 方式二：CLI 命令行安装

> `desktop` profile 由桌面端应用独占管理，CLI 会直接拒绝操作；桌面端用户请走方式一。下面的命令适用于 `web` 等其它 profile。

```sh
# 非桌面端 profile（把 `web` 换成你的实际 profile 名）
dsh plugin --profile web add dsh-embedded-browser-next
```

### 方式三：GitHub 直链 / 离线包（备选）

> GitHub 直链**不走**国内镜像源，需要自备代理；没有代理时建议下载 `.tgz` 后用本地路径安装。

```sh
# 有代理：直接从 GitHub 仓库安装
dsh plugin --profile web add github:LXYCWDMGS/dsh-embedded-browser-next

# 无代理：先从 Releases 下载 dsh-embedded-browser-next-1.2.1.tgz，再用本地路径安装
dsh plugin --profile web add ./dsh-embedded-browser-next-1.2.1.tgz
```

> 发布包见 [Releases](https://github.com/LXYCWDMGS/dsh-embedded-browser-next/releases)（`v1.2.1`）。安装后同样需**完整重启 DSH 桌面端**。
> **从 `<= 0.2.0`（旧名 `dsh-browser-panel`）升级？** 将 `profileDir` 指向 `$DSH_HOME/browser-panel/profile` 即可保留旧版登录态。

---

## 为什么需要它

- **agent 宿主无图形界面**：容器、虚拟机、CI 机器没有显示器，无法向人展示登录页。
- **纯无头自动化卡在“必须真人介入”的环节**：SSO 跳转、扫码登录、短信/动态验证码、图形验证码、WebAuthn 硬件密钥都无法靠脚本绕过。
- **导出 cookie 很脆弱**：设备绑定凭据（DBSC）、浏览器指纹、会话轮换都会让搬运 cookie / `storageState` 失效。

有了 `dsh-embedded-browser-next`，你可以直接在 DSH Web UI（或插件托管的独立窗口）里帮 AI 完成登录/验证，点一下按钮把已登录的页面无缝交回 AI 继续跑。

---

## 三个表面，一个页面

同一个页面可以在三种可见形态之间切换（另加后台 `headless` 形态）。AI 随时能感知当前所在层：`browser_embedded_status` 返回 `layer`，一旦发生换层，下一次工具结果还会带上 `layerChanged`（如 `sidebar → float`）与一句说明。

| 层 | 所在位置 | 可见性与回收规则 | 适用场景 |
|---|---|---|---|
| `sidebar` | 右侧栏 tab（默认） | 切换会话即隐藏；未固定的面板浏览器空闲超 `reclaimIdleMinutes` 自动回收 | 日常边聊边看 |
| `float` | DSH 窗口内的浮动面板（工具栏 **浮窗**） | 切换会话即隐藏（仍属于该会话子树） | 拉大画面、挪开遮挡、腾出右侧栏 |
| `window` | 独立真实浏览器窗口（工具栏 **独立窗口**，`mode: headed`） | 不受切会话影响；受整机 `idleShutdownMinutes` 闲置钟管理 | 副屏查看、跨域 iframe、需要持久登录态 |
| `headless` | 后台宿主 Chrome（无界面） | 受整机 `idleShutdownMinutes` 闲置钟管理 | 无人值守的后台自动化 |

### 不同表面的登录态持久性

- **宿主 Chrome（`window` 独立窗口与 `headless` 后台）**：使用磁盘上的持久化 profile（`$DSH_HOME/embedded-browser/profile`），**所有会话共享同一份登录态，重启 DSH 后依然保留**。
- **原生侧栏面板（`sidebar` 与 `float`）**：运行在 DSH 分配的**进程级临时分区**（`dsh-sidebar-browser-*`）中，仅在本次 DSH 运行期间有效，**完整退出 DSH 后登录态会清空，且不与独立窗口互通**。需要跨重启保留并共享登录态的网站，请通过工具栏 **「独立窗口」**（或 `browser_embedded_present({ mode: "window" })`）登录和使用。

### 换层与收回

- AI 可通过 `browser_embedded_present({ mode: "sidebar" | "float" | "window" })` 搬移当前页而不刷新页面（受 `aiPresent*` 配置约束）。
- **从独立窗口回到面板**：由于面板与独立窗口属于两个不同的浏览器进程，在 `window` 模式下点工具栏「浮窗」或面板提示上的「回到面板」（或 AI 调用 `present({ mode: "sidebar" | "float" })`），宿主会记录窗口当前 URL → 关闭独立窗口并切回无头（profile 与登录态保留）→ 将路由交回面板并按原 URL 重开（返回 `restored: true`）。手动直接关闭独立窗口也会先记录各会话 URL 再回落无头重开（最多 8 个会话）。
- **切换独立窗口的过渡提示**：点「独立窗口」或 AI 调用 `present({ mode: "window" })` 时，侧栏显示「正在切换到独立窗口…」等待遮罩（浏览器重启的 1–2 秒空档不再误闪「还没有打开浏览器」）；成功自动切到窗口提示，失败时显示具体原因并提供 **重试独立窗口** / **回到侧栏**，25 秒无结果自动转为可重试的失败态。
- **为什么没有窗口内“跨会话监视窗”**：DSH 窗口内绘制的一切元素都属于单个会话子树，切会话即隐藏。早期曾试验过像素流监视窗，但原生面板模式无像素流可推，最终撤回；跨会话观看统一走 `window` 独立窗口层。

---

## 工作原理

```text
AI 回合（27 个 browser_embedded_* 工具）
  └── 路由层（lib/router.js）
        ├── 原生面板在线  ──► 右侧栏 tab / 浮窗（lib/client.js）◄── 人类（鼠标 / 键盘 / 输入法）
        └── 无头 / 独立窗 ──► 宿主 Chrome · CDP（lib/browser.js）
                                ├── 持久 profile（$DSH_HOME/embedded-browser/profile）
                                └── 回退推流 Hub（lib/screencast.js ◄──► 面板 WebSocket / MJPEG）
```

- **按会话隔离页面、共享身份**：标签页在会话首次调用工具或手动打开面板时懒创建。所有工具均不暴露 `sessionId` 参数，统一从执行上下文 `exec.agent.id` 读取，杜绝跨会话误操作。
- **同源会话鉴权**：所有 HTTP 路由（`/api/dsh-embedded-browser/state`、`/open`、`/close`、`/open-window`、`/restore-panel`、`/open-external`、`/settings`、`/reclaim-now`、`/sites`、`/sites/policy`、`/sites/clear`、`/mjpeg`、`/sessions`、`/health`、`/debug`、`/human-done`）与 `/stream` WebSocket 升级均复用 DSH Web UI 原生鉴权（同时兼容 DSH 0.2.x `connection.requestRejection` 与 DSH 0.3.0+ `auth: 'required'` / `PeerScope`），无需额外端口、token 或隧道。
- **原生面板 + 宿主 Chrome 双路路由**：默认开启原生面板浏览器（`realBrowser: on-demand`），当你看着面板时，AI 的工具调用直接路由到你眼前的同一份 DOM；面板关闭、禁用或切到 `window` 层时，自动经 CDP 路由到宿主 Chrome。

---

## 工具一览（共 27 个）

默认配置下（`lazyTools: false`），全部 27 个 `browser_embedded_*` 工具随插件加载即注册。如需节省非浏览器对话的 prompt token，可设为 `lazyTools: true`，在调用 `browser-use` 技能（或发送 `/browser-use`）后再开闸注册；也可以设 `compactTools: true`，只发布 15 个高频主力工具。

| 分类 | 工具 | 说明 |
|---|---|---|
| **观察** | `browser_embedded_status` | 运行状态、本会话标签页 URL/标题、当前 `layer`（`sidebar`/`float`/`window`/`headless`）、`surfaceCapabilities`、`layerChanged`、是否有待处理的人工请求 |
| | `browser_embedded_page_info` | 轻量状态检查：URL、标题、`readyState`、视口、滚动位置、粗粒度验证码信号 |
| | `browser_embedded_snapshot` | 标题、URL、自适应编号的可交互元素清单（带稳定 `loc` 与 `offset` 翻页）、iframe 列表、可见正文 |
| | `browser_embedded_read_element` | 按 CSS 选择器读单个元素（`text`/`html`/`value`/`attribute`/`visible`/`enabled`/`count`） |
| | `browser_embedded_js` | 在页面中执行单条 JS 表达式（返回可 JSON 序列化结果，默认 await Promise） |
| | `browser_embedded_screenshot` | 截取视口、`fullPage` 或指定 `selector` 元素，以 PNG 图片附件返回（无附件服务时落盘至系统临时目录） |
| | `browser_embedded_wait` | 等待 `selector`、`url`、`function`、`load` 或 `delay`，替代盲目 sleep |
| **批量** | `browser_embedded_batch` | 一次调用串联 1–12 步操作（导航 / 点击 / 填写 / 按键 / 滚动 / 选择等），`stopOnError` 默认遇错即停、`stepDelayMs` 控制步间隔、可选 `withSnapshot` 返回末态快照并带上 `current` 与 `failedStep` |
| **导航与框架** | `browser_embedded_navigate` | 打开 `http(s)` 网址（首次调用自动启动浏览器；`newTab` 用新标签页替换当前页） |
| | `browser_embedded_tab` | `list` 列出所有页面 target、`switch` 切换本会话绑定、`close` 关闭指定标签页 |
| | `browser_embedded_frame` | `op=open` 将跨域 iframe 的地址单独作为顶层页面打开以读取/操作（会丢失原页表单与滚动状态）；`op=back` 重载原 URL |
| **操作** | `browser_embedded_click` | 支持快照 `index`、CSS `selector`、可见 `text`（先查语义控件，再兜底 `<span>`/`<div>` 等可点非语义元素；纯展示文字拒绝盲点并给出选择器）或视口坐标 `x`/`y`（用于跨域 iframe）；支持 `double` 双击 |
| | `browser_embedded_type` | 点击聚焦并键入文本（兼容 React/Vue 受控输入；`submit: true` 附带回车）；支持 `index`/`selector`/`x,y` |
| | `browser_embedded_fill` | 通过原生 setter 整体替换输入框值（兼容 React/Vue） |
| | `browser_embedded_press` | 派发单个按键（`Enter`、`Tab`、`Escape`、`Backspace`、`Delete`、方向键、`Home`/`End`、`PageUp`/`Down`、`Space`） |
| | `browser_embedded_hover` | 悬停到元素或 `x`/`y` 坐标（触发 CSS `:hover` 下拉菜单前必用） |
| | `browser_embedded_select` | 选择原生 `<select>` 下拉项（支持 value 或可见文本） |
| | `browser_embedded_check` | 幂等勾选或取消勾选复选框/单选框 |
| | `browser_embedded_scroll` | 滚动 `down`/`up`/`left`/`right`/`top`/`bottom`（可指定 `pixels`） |
| | `browser_embedded_drag` | 拖拽元素到目标（真实指针轨迹；面板内 `draggable` 元素走合成拖拽事件） |
| **文件与网络** | `browser_embedded_upload` | 向 `<input type="file">` 附加本地文件，不弹选择框（拦截敏感凭据与系统目录） |
| | `browser_embedded_download` | 设置下载目录或带页面 cookie 下载指定 URL，路径收敛在 `~/Downloads/dsh-embedded-browser` 内（越界拒绝） |
| | `browser_embedded_http` | 在页面上下文内 `fetch`，自动携带当前 profile 的 cookie（受同源/CORS 约束，`maxBytes` 截断） |
| | `browser_embedded_dialog` | 应答阻塞标签页的 `alert` / `confirm` / `prompt` 对话框 |
| **换层与人机交接** | `browser_embedded_present` | 在 `sidebar` / `float` / `window` 之间切换页面（受 `aiPresent*` 配置控制） |
| | `browser_embedded_ask_human` | 调出本会话的浏览器面板并显示操作提示横幅，等待人类点击 **我已完成** |
| | `browser_embedded_close` | 关闭本会话标签页并释放内存（保留共享 profile 与登录态） |

---

## 右侧栏面板操作

- **按需弹出**：会话开始使用浏览器时自动打开 **浏览器 / Browser** tab，不用浏览器的会话界面保持清爽；也可在右侧栏引导页手动打开。
- **工具栏**：后退 / 前进 / 刷新 / 重绘、表单按键（`Tab` / `⇧Tab` / `Enter`）、**缩放**（`−` / `自动` / `+`，手动 50%–150%，点「自动」交回按面板宽高比自适应）、**独立窗口**（切到插件托管的真实 Chromium 窗口，登录态持久保留）、**浮窗**（在 DSH 窗口内弹出浮动面板，浮动时变为 **收回**）、**设置**（实时运行状态、三档预设「省内存 / 均衡 / 多任务常驻」、一键 **释放闲置内存**、AI 换层权限开关、**人工接管提示音** 开关、`compactTools` 精简模式，以及 **站点授权与清理**——按域名随时收回/重新放出 AI 访问权限、单站清登录与一键清空全部缓存与登录态）以及 **结束并清理**。
- **人工接管横幅**：在侧栏/浮窗中显示于发起请求的会话 tab 内；处于 **独立窗口** 时，插件还会直接通过 CDP 在独立窗口页面右上角注入隔离的 Shadow DOM 悬浮条（跨 SSO/扫码跳转不丢失，不走网页 `fetch`、不受 CSP 限制），两边任一处点 **我已完成** 即可同步消隐并让 AI 继续执行（可选附言）；tab 标签上的小圆点用于提示某会话正在等人。默认在请求到达时响一次提示音（Windows 播放自带的约 0.41 秒高响度双音提醒，macOS 播系统提示音，远程 Web UI 用 Web Audio 合成柔和双音，宿主播放失败时自动回退 Web 音；按请求去重，可在设置中关闭）。

---

## 浏览器探测与可选懒加载

- **自动探测顺序**：`browserPath` 配置 → `PATH` 上的 `google-chrome-stable` / `google-chrome` / `chromium` / `chromium-browser` / `chrome` → Playwright 缓存 → Puppeteer 缓存。
- **headed 模式**：**Windows / macOS** 上 `mode: headed` 直接打开真实浏览器窗口，无需 Xvfb；**Linux** 上 `Xvfb` 为可选项（缺失时自动回退 `--headless=new`）。
- **可选 `lazyTools: true`**：默认 `false` 下 27 个工具立即可用，不依赖任何技能。若设为 `true` 以节省非浏览器对话的 prompt token，则需调用 `browser-use` 技能（或发 `/browser-use`）解锁（技能名见 `lib/lazy.js` 的 `SKILL_NAME`）。

---

## 快速验证

1. 让 AI 打开一个网页：
   ```text
   用 browser_embedded_navigate 打开 https://example.com，然后调用 browser_embedded_snapshot。
   ```
   （如开启了 `lazyTools: true`，先调用 `browser-use` 技能或输入 `/browser-use`。）
2. 右侧栏会自动弹出 **浏览器 / Browser** tab。
3. 测试人工接管：
   ```text
   调用 browser_embedded_ask_human，说明写「请在面板里完成登录，然后点我已完成」。
   ```
   点击 **我已完成** 后，工具立即返回，AI 带着已登录状态继续执行。
4. 新开一个会话访问同一站点：在宿主 Chrome（`headless` / `window`）下共享同一份持久 profile，无需重复登录。

---

## 配置项

在 `cordis.patch.yml` 中按需覆盖（`config` 为整键替换，请写全需要自定义的字段）：

```yaml
- id: embedded-browser
  config:
    mode: auto                 # auto | headed | headless
    viewport: 1440x900
    idleShutdownMinutes: 10
    realBrowser: on-demand     # on-demand | always | off
```

<details>
<summary>全部 33 个配置项一览</summary>

| 字段 | 默认值 | 说明 |
|---|---|---|
| `browserPath` | `''` | 显式指定 Chrome/Chromium 路径；空 = 自动探测。 |
| `profileDir` | `''` | 持久 profile 目录；空 = `$DSH_HOME/embedded-browser/profile`。 |
| `mode` | `'auto'` | `auto` = Linux 有 Xvfb 时走 headed，否则 headless；Windows/macOS 下 `headed` 打开真实浏览器窗口，`auto` 为 headless。 |
| `screen` | `'1440x900x24'` | Linux 私有 Xvfb 的虚拟屏分辨率（`WxHxD`）。 |
| `windowSize` | `'1440x900'` | `headed` 模式下的浏览器窗口尺寸。 |
| `viewport` | `'1440x900'` | 仿真页面视口与面板画布坐标空间。 |
| `xvfbDisplay` | `':99'` | 私有 Xvfb 首选 display 号（被占用自动顺延）。 |
| `port` | `0` | 固定 CDP DevTools 端口；`0` 自动选空闲端口。 |
| `startUrl` | `'about:blank'` | 新会话标签页的初始地址。 |
| `extraArgs` | `[]` | 额外的 Chromium 启动参数。 |
| `snapshotMaxChars` | `4000` | `browser_embedded_snapshot` 默认正文字符预算。 |
| `maxElements` | `0` | 每次快照列出的元素数；`0` = 自适应（80 下限、240 上限、字符预算，支持 `offset` 翻页）。填正整数则固定数量。 |
| `realBrowser` | `'on-demand'` | 原生面板浏览器策略：`on-demand`（空闲自动回收）、`always`（每会话常驻）、`off`（仅无头）。 |
| `reclaimIdleMinutes` | `15` | 未固定的原生面板浏览器空闲多久后自动回收（分钟）。 |
| `maxLiveBrowsers` | `3` | 同时存活的原生面板浏览器上限（`0` = 不限；超限时按 LRU 回收）。 |
| `idleShutdownMinutes` | `10` | 宿主 Chrome 空闲多久后关闭（`0` = 永不关闭）。无损回收：下次按原 URL 重开且保留 profile。可在面板「设置」里实时修改。 |
| `autoStart` | `false` | 随 DSH 启动时立即拉起宿主 Chrome，而非首次调用时启动。 |
| `lazyTools` | `false` | `false` = 加载即注册 27 个工具；`true` = 经 `browser-use` 技能触发后再注册。 |
| `compactTools` | `false` | `false` = 保持全部 27 个工具；`true` = 只发布 15 个高频主力工具（其余仍定义但不注册），按名字白名单精简，不依赖技能激活。 |
| `aiPresent` | `'allow'` | 是否允许 AI 主动换层（`browser_embedded_present`）：`allow` / `off`。 |
| `aiPresentFloat` | `true` | 是否允许 AI 将页面弹成浮窗。 |
| `aiPresentWindow` | `true` | 是否允许 AI 将页面送入独立浏览器窗口。 |
| `askHumanTimeoutSeconds` | `600` | `browser_embedded_ask_human` 默认等待超时（秒）。 |
| `askHumanSound` | `true` | `ask_human` 请求到达时播放提示音（Windows 播自定义高响度双音 WAV，macOS 播系统提示音，其他/失败回退面板 Web Audio）；可在设置面板热开关并持久化。 |
| `startTimeoutMs` | `20000` | Chrome 启动后等待 DevTools 就绪的超时（毫秒）。 |
| `streamTransport` | `'mjpeg'` | 回退画面的传输方式：`mjpeg`（`<img>` 管线）或 `ws`（canvas 回退）。 |
| `screencastQuality` | `'balanced'` | 推流 JPEG 画质：`smooth`（70）、`balanced`（85）、`sharp`（95）。 |
| `screencastMaxWidth` | `0` | 推流画面最大宽度；`0` 按 `viewport × renderScale` 推导。 |
| `adaptiveStream` | `true` | 页面滚动/运动时临时降清晰度换流畅，静止后恢复锐利。 |
| `streamFastScale` | `0.55` | `adaptiveStream: true` 时运动帧的分辨率倍率。 |
| `streamFastQuality` | `50` | `adaptiveStream: true` 时运动帧的 JPEG 质量。 |
| `renderScale` | `1.5` | 视口光栅化倍率（`1` / `1.5` / `2`），保证高 DPI 屏文字锐利（不影响给模型的截图尺寸）。 |
| `fitPanelAspect` | `true` | 按右侧栏宽高比自适应视口高度，保持配置宽度不变。 |
| `maxViewportHeight` | `1000` | `fitPanelAspect: true` 时的视口高度上限（防止瀑布流页面停止加载）。 |
| `pollFrameMs` | `140` | 非前台会话轮询截帧的间隔（毫秒，最小 `60`）。 |

</details>

---

## 安全须知

- **复用 Web UI 鉴权**：面板 HTTP 与 WebSocket 端点均受 DSH 会话认证保护，能访问 Web UI 的人即可操作宿主浏览器。
- **共享 profile 边界**：会话隔离页面状态、不隔离身份——所有使用宿主 Chrome 的会话共享 cookie 与登录态。请妥善保管 `$DSH_HOME/embedded-browser/profile`，切勿提交至 Git。
- **路径与命令围栏**：
  - `browser_embedded_upload` 拒绝上传敏感凭据目录（`~/.ssh`、`~/.dsh`、`~/.gemini`、`~/.gnupg`、`~/.aws`、`~/.kube`、`~/.docker`）及操作系统核心目录。
  - `browser_embedded_download` 强制将 `downloadPath` 收敛在 `~/Downloads/dsh-embedded-browser` 内，越界路径直接拒绝。
  - Windows 外部链接打开改用 `rundll32.exe url.dll,FileProtocolHandler` 直传参数，杜绝 `cmd.exe` 命令注入。
- **非 root 运行**：尽量使用非 root 用户运行以保留 Chromium 沙箱；仅当宿主进程为 root 时插件才会自动追加 `--no-sandbox`。

---

## 常见问题排查

- **找不到浏览器**：在 `cordis.patch.yml` 中配置 `browserPath`，显式指向本机 Chrome / Edge / Chromium 可执行文件。
- **profile 异常或想重置登录态**：关闭 DSH 后删除 `$DSH_HOME/embedded-browser/profile`，重启 DSH 即可在下次使用时自动重建干净目录。
- **查看运行日志**：诊断日志位于 `$DSH_HOME/logs/`（`browser-boot.log`、`browser-import.log`、`browser-stream.log`、`panel-trace.log`）。

---

## 卸载与回退

```sh
dsh plugin --profile desktop remove dsh-embedded-browser-next
# 或在桌面端「插件」页直接点卸载，然后完整重启 DSH 桌面端
```

卸载不会删除 `$DSH_HOME/embedded-browser/profile`，重装后登录态仍在；如需彻底清除，手动删除该目录即可。

---

## 开发与测试

```sh
npm test   # 运行全部 55 个单元测试文件（501 项）
```

插件日志写入 `$DSH_HOME/logs/`（`browser-boot.log`、`browser-import.log`、`browser-stream.log`、`panel-trace.log`）；设置 `DSH_BROWSER_TRACE=off` 可关闭面板追踪日志。

---

## License

MIT
