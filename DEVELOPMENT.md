# 开发说明

## 结构

```
lib/index.js        Host：CDP 连接、内置无头浏览器管理、帧抓取/去重/背压、设置与状态
client/client.js    Client：右侧栏「网页浏览器」面板（canvas + 地址栏 + 设置）
headless/           自带的 chrome-headless-shell（不入 git，约 280MB；tools/fetch-headless.mjs 可重新下载）
tools/fetch-headless.mjs  从 npm 镜像下载 chrome-headless-shell 到 headless/
```

## 架构

```
面板 <canvas + 输入>  ──WS /dsh-browser/cdp──  Host
                                                │ CDP WebSocket（flatten sessionId）
                                                ▼
                              chrome-headless-shell（127.0.0.1:9222，或远程 CDP）
```

- 默认 `cdpUrl = http://127.0.0.1:9222`；**浏览器默认关闭**（`browserClosed=true`），用户点「打开」/「重启」才启动。打开后地址是本地回环且 CDP 没响应时，
  Host 启动内置无头浏览器（`--remote-debugging-address=127.0.0.1`，只监听本机）。
- 离开面板 60 秒且无连接时自动停掉无头浏览器（`closed` 标记不变，下次连接仍会按需拉起）；插件卸载时也会 kill。
- `closed=true` 时 WS 升级不再 `ensure()`；`/dsh-browser/control` 的 `close` 会断开所有面板连接，前端自动连接前先查 `/status` 的 `closed`。
- 新页面默认背景用 `Emulation.setDefaultBackgroundColorOverride` 设成 `#0b0b0c`，重连后空白页不再闪白。
- 状态灯（客户端）：绿=运行中；红=卡顿/资源紧张（`stats.dropped` 增长或 rtt>150ms）、已关闭、未启动/崩溃。
- 远程 CDP 地址（非 127.0.0.1/localhost）不会启动本地浏览器，只做连接器。

## Host 路由

| 路由 | 方法 | 鉴权 | 说明 |
|---|---|---|---|
| `WS /dsh-browser/cdp` | upgrade | required | 面板 ↔ Host 的 JSON 帧通道 |
| `GET /dsh-browser/status` | GET | required | `cdpUrl / quality / zoom / hiDpi / concurrency / fps / reachable / running / browser / stats` |
| `/dsh-browser/settings` | GET/POST | required | 读写 `~/.dsh/browser.json` |
| `/dsh-browser/restart` | POST | required | 只重启内置无头浏览器（不清缓存） |
| `/dsh-browser/control` | POST | required | `{action:'open'|'close'|'restart'|'clear'|'wipe'}`（wipe 删整个 profile）：打开 / 关闭 / 重启内置无头；`clear` 只清磁盘缓存（不碰 cookie/localStorage/IndexedDB/SW） |

设置项（`~/.dsh/browser.json`）：

| 字段 | 范围 | 默认 | 说明 |
|---|---|---|---|
| `cdpUrl` | URL | `http://127.0.0.1:9222` | 本地或远程 CDP 地址 |
| `codec` | webp / jpeg / png | webp | 帧编码：webp（同画质比 JPEG 小约一半）、jpeg（兼容）、png（无损，体积大） |
| `quality` | 1–100 | 80 | 有损画质（png 时忽略） |
| `concurrency` | 1–255 | 1 | 截图回退时的并发抓帧数（连续丢帧时自动减半） |
| `fps` | 0–120 | 0 | 帧率上限；0 = 不限；screencast 用 `everyNthFrame = round(60/fps)`，超出速率的帧直接丢 |
| `hiDpi` | bool | false | 按 devicePixelRatio 超采样（帧体积约 ×4） |
| `width` / `height` | 320–3840 / 200–2160 | 1920 / 1080 | 默认视口 |
| `zoom` | 0.5–2 | 1 | 页面缩放（根元素 CSS zoom，跨导航保持） |
| `audioOutput` | virtual / none / hw:X,Y | virtual | 声音输出：virtual=虚拟声卡传到面板；none=静音（`--mute-audio`）；hw:X,Y=服务端 ALSA 声卡（`/proc/asound/pcm` 扫描播放设备，无设备则静音） |

## 帧获取

- 优先 `Page.startScreencast`（只在画面变化时推帧；后台 tab 不出帧）。
- 400ms 没新帧时回退到 `Page.captureScreenshot`（`clip.scale = 0.7` 降体积，并发可调）。
- 帧去重（`长度:前 64 字节`指纹），内容没变不发。
- 背压：`bufferedAmount > 256KB` 丢帧并把并发自动减半。
- `Page.bringToFront` 保证新 target 不是后台页（否则 screencast 0 帧）。

## 声音（Linux）

- Host 启动无头时用 `ALSA_CONFIG_PATH=<tmp>/dsh-browser-asound-<pid>.conf` 把默认 ALSA 设备指到 FIFO
  `<tmp>/dsh-browser-audio-<pid>.fifo`，并传 `--alsa-output-device=default --autoplay-policy=no-user-gesture-required`；
- Chrome 混音输出固定 **48kHz 立体声 s16le**（约 192KB/s）写进 FIFO；Host 每 20ms 读 3840 字节（落后时最多补 2 块），
  以**二进制 WS 帧**广播给面板（`ws.__audio !== false` 且 `bufferedAmount < 64KB`）；
- 面板用 `AudioWorklet`（内联 `dsh-pcm-player`）把 Int16 转 Float32 播放，队列上限约 0.67 秒；工具栏 🔊/🔇 通过 `{op:'audio', enabled}` 开关；
- `audioOutput=hw:X,Y` 时不用虚拟声卡，Chrome 直接 `--alsa-output-device=hw:X,Y` 输出到服务端声卡（只在服务器本机出声）；设备不存在则静音。
- 不支持 ALSA 的机器（非 Linux）自动没有声音，其余功能不受影响。


查找顺序：`DSH_BROWSER_PATH` / `CHROME_PATH` → `<plugin>/headless/chrome-headless-shell-linux64/chrome-headless-shell`
→ `<plugin>/headless/chrome-linux64/chrome` → 系统 chromium / google-chrome → `~/.cache/ms-playwright/chromium_headless_shell-*/`。

启动参数（headless-shell 不加 `--headless=new`）：

```
--no-sandbox --disable-dev-shm-usage --disable-gpu
--remote-debugging-port=<cdpUrl 的端口> --remote-debugging-address=127.0.0.1
--user-data-dir=~/.dsh/browser-profile --window-size=1280,800
--no-first-run --no-default-browser-check
--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows
```

`~/.dsh/browser-profile` 里存的是登录 cookie 等会话数据，删它等于退出所有登录。

## 二进制分发

`chrome-headless-shell` 单个二进制 216MB，超过 GitHub 单文件 100MB 上限，**不能进 git**。
所以分成两条路：

1. **GitHub Release 附件**：仓库 `dsh-browser` 的 `headless-<版本>` Release 里放各平台 zip
   （Linux x64 已有：`headless-159.0.8154.6`）；
2. **`tools/fetch-headless.mjs`**：Release 附件 → npmmirror → Google 逐一尝试，支持 `DSH_BROWSER_ZIP` 手动指定。

新增平台只要用 `gh release upload <tag> chrome-headless-shell-<平台>.zip` 传上去即可，脚本无需改动。

## 平台能力

| 能力 | Linux | macOS | Windows |
|---|---|---|---|
| 自带 `chrome-headless-shell` | ✅ linux64 随仓库脚本下载 | ⚠️ `node tools/fetch-headless.mjs` 取 mac-arm64/mac-x64 | ⚠️ 同上取 win64 |
| 自动探测系统 Chrome/Edge | ✅ | ✅ `/Applications/*.app` | ✅ `Program Files` / `LOCALAPPDATA` |
| 声音（ALSA FIFO → 面板） | ✅ 需 `python3` + `mkfifo` | ❌ 未实现（无 ALSA） | ❌ 未实现（无 ALSA） |

`findHeadless()` 顺序：`DSH_BROWSER_PATH` / `CHROME_PATH` → 插件 `headless/<平台>/chrome(-headless-shell)`
→ 系统 Chrome/Chromium/Edge → Playwright 缓存（按平台取目录名，Windows 补 `.exe`）。
`--alsa-output-device` 只在 Linux 传；Windows 上不调用 `pkill`。

## 移植提示

`chrome-headless-shell` 二进制是 Linux x64；其他平台用系统 Chrome/Chromium，或运行
`node tools/fetch-headless.mjs` 拉对应平台的包（脚本目前只处理 linux64 的 zip 名）。