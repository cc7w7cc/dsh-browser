# dsh-browser-tab

在 DeepSeek Harness 的**右侧栏**里开一个**真实浏览器**标签页：画面来自 headless Chromium 的
CDP screencast，鼠标键盘转发回去，**登录会话保留在 Chromium 的 profile 里**（刷新 DSH 不掉登录）。

## 架构

```
DSH 页面（右侧栏「浏览器」标签页）
  <canvas>            ← {op:'frame', jpeg}（JPEG 帧，createImageBitmap 解码，只画最新一帧）
  地址栏 / 前进后退 / 刷新 / 缩放 / ⚙设置
      │ WS /dsh-browser/cdp   （JSON 上行：connect/nav/mouse/key/wheel/size/zoom/quality/scale/ping）
      │                        （JSON 下行：ready/meta/title/frame/zoom/error/pong）
      ▼
Host（dsh-browser-tab/lib/index.js）
  CdpSession：一条 CDP WebSocket，flatten sessionId
  Target.createTarget → attachToTarget → Page.enable → startScreencast
      │ CDP ws://127.0.0.1:9222
      ▼
headless Chromium（插件自己启动 / 下载，profile 在 ~/.dsh/browser-tab-profile）
```

Host 只是中转：不解析页面内容，帧率/清晰度由 CDP screencast 决定。页面 cookie 在 Chromium
里，所以刷新 DSH 不会掉登录。

## 浏览器查找 / 下载

`browserCandidates()` 返回按优先级排序的候选二进制，`findBrowser()` 取第一个：

1. 插件自己下载过的快照：递归扫 `~/.dsh/browser-tab-profile/chromium`（解压多套了一层也能找到），
   **按 `--version` 版本号从新到旧排序**——profile 是由最新那个版本写的，
   老版本打开新 profile 会 `web_app_database` CHECK 崩溃；
2. `DSH_BROWSER_PATH` / `CHROME_PATH` 环境变量；
3. 系统路径：`/usr/bin/chromium(-browser)`、`/usr/bin/google-chrome(-stable)`、`/snap/bin/chromium`、
   `/opt/google/chrome/chrome`、macOS 的 `/Applications/*.app`、Windows 的 `chrome.exe`；
4. PATH 里的 `chromium` / `google-chrome` / `chrome`。

都没有时 `downloadBrowser()` 从 `registry.npmmirror.com`（国内优先）→
`storage.googleapis.com` 的 `chromium-browser-snapshots` 下载最新快照 zip（约 200MB）解压到
`~/.dsh/browser-tab-profile/chromium`。插件卸载时 `browser.stop()` 杀掉自己启动的进程。

`start()` **逐个尝试候选**：某个二进制启动后崩溃（stderr 出现 `FATAL`/`Check failed` 或进程提前退出），
就换下一个，全部失败才报错；每个候选的 stderr 摘要写进日志。`ensure()` 在每次 CDP 使用前调用，
浏览器被杀/崩溃后下次点击会自动重启。CDP 端口取 `settings.cdpUrl` 的端口（默认 9222），
所以改 `cdpUrl` 指向另一个端口时，插件也把浏览器起在那个端口上。

启动参数：`--headless=new --no-sandbox --disable-dev-shm-usage --disable-gpu
--remote-debugging-port=<cdpUrl 端口> --remote-debugging-address=127.0.0.1
--user-data-dir=~/.dsh/browser-tab-profile --window-size=1280,800`。

## 路由

| 路由 | 方法 | 说明 |
|---|---|---|
| `WS /dsh-browser/cdp` | upgrade | 面板 ↔ Host 的 JSON 帧通道 |
| `/dsh-browser/status` | GET | `{running, reachable, binary, browser, cdpUrl, quality, zoom, stats:{fps,frameKb,frames}, error}` |
| `/dsh-browser/settings` | GET | 返回 `{cdpUrl, quality, width, height, zoom}` |
| `/dsh-browser/settings` | POST | 改上述字段（做范围裁剪后写入 `~/.dsh/browser-tab.json`） |

所有 HTTP 路由都用 `connection.requestRejection(req)` 做 cookie 鉴权，WS 用
`auth: 'required'`；请求跨域/无 cookie 直接 401/403。

### 设置（`~/.dsh/browser-tab.json`）

```json
{ "cdpUrl": "http://127.0.0.1:9222", "quality": 85, "width": 1280, "height": 800, "zoom": 1 }
```

`quality` 30–95，`width` 320–3840，`height` 200–2160，`zoom` 0.5–2。面板右上角 ⚙ 打开设置面板：
CDP 地址、JPEG 质量（60–95）、页面缩放（50%–200%）、默认尺寸。改完点保存立刻生效
（`quality` 重开 screencast，`zoom` 重设页面缩放，`cdpUrl` 下次重连生效）。

## 缩放与清晰度

- 视口始终等于面板尺寸（`op:'size'`），screencast 的 `maxWidth/maxHeight` 也用面板尺寸，
  帧不会被 CDP 二次缩小。
- 缩放用**根元素 CSS `zoom`**（`document.documentElement.style.zoom`），并通过
  `Page.addScriptToEvaluateOnNewDocument` 在每次导航后重放。不用
  `Emulation.setDeviceMetricsOverride({scale})`（实测该 Chromium 上对画面无效），也不用
  `setPageScaleFactor`（headless 下只改 visualViewport，鼠标坐标对不上）。
  缩放后鼠标坐标按 `zoom` 反算，点击落在正确位置。
- HiDPI（`devicePixelRatio > 1`）时按 `scale` 超采样：设备像素宽高 = 面板 CSS 尺寸 × 2，
  再用 CSS zoom 除以 2 补偿布局，画面按 2x 像素渲染不再糊。
- 键盘：`Ctrl + +` / `Ctrl + -` / `Ctrl + 0`（仅在浏览器面板有焦点时生效），地址栏旁边的
  `− / 100% / +` 按钮。

## 帧与延迟

- `Page.startScreencast` 推帧，面板用 `createImageBitmap(blob)` 解码（不回退到 `new Image`），
  同一时刻只有一帧在解码，期间到达的帧只保留**最新一帧**（不排队、不积压）。
- `mousemove` 节流到 60ms，只发最新坐标；`mousedown/up`、滚轮不节流。
- 状态栏显示最近 10 秒：**帧率 fps、平均帧大小 KB、平均往返延迟 ms**（每秒一个
  `{op:'ping', t}` → `{op:'pong', t}`，只测面板 ↔ Host 这一段）。

## 依赖

`dependencies: { ws }`（host 的 CDP 和中继 WebSocket）。

## 已知限制

- 帧率取决于 CDP screencast：画面变化才推帧，视频约 30fps 上限，不是 60fps 视频流；
- 无音频（headless 不输出声音）；
- 中文输入法：走 `Input.insertText`，**候选框不显示**（直接输入拼音/文本能插入）；
- Chromium 只监听 `127.0.0.1`，CDP 无鉴权，不要暴露到局域网；
- 首次没有本地 Chrome 时可能需下载 ~200MB Chromium 快照（npmmirror 优先）；
- 缩放用 CSS zoom，页面里 `position: fixed` 的元素在部分站点可能定位偏移（已知 edge case）。
