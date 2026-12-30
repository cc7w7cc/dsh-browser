# dsh-browser

在 DeepSeek Harness 右侧栏开一个**浏览器**：网页在后台的无头浏览器里真实渲染，画面直接显示在 DSH 里，可以点、可以滚、可以登录、可以看视频。

## 能干什么

- 打开任意网页、视频、GitHub，画面 30–60fps 实时回传
- 鼠标点击、拖动、滚轮、键盘输入全部转发到页面
- 登录会话保存在浏览器 profile 里，刷新 DSH 不掉登录
- 地址栏、后退 / 前进 / 刷新、缩放（`−` / `+` / `Ctrl±`）
- **声音**：Host 用虚拟声卡（ALSA FIFO）捕获无头浏览器的 48kHz 立体声 PCM，经二进制 WS 帧实时送到面板播放（需 Host 是 Linux 且装了 python3；没有单独的开关/音量按钮）
- 设置面板（⚙）：CDP 地址、帧格式（JPEG / PNG 无损）、画质、**帧率上限**、**抓帧并发**、高分屏清晰、页面缩放、默认尺寸；**打开 / 关闭 / 重启浏览器**，以及单独的**清理缓存**按钮（缓存清了不影响登录；重启不动缓存）、**重置**（回默认）
- **默认关闭，不占资源**：想用就点工具栏/设置里的「打开」，插件才启动自带的 `chrome-headless-shell`（只监听 127.0.0.1）；点「关闭」后不会再自动拉起
- 也可以把 CDP 地址改成别的机器（远程 Chrome / 云端浏览器）：插件只当连接器，不启动本地进程

## 平台支持（重要）

| 平台 | 画面 | 声音 | 说明 |
|---|---|---|---|
| **Linux x64** | ✅ 开箱即用 | ✅ | 自带 `chrome-headless-shell`；声音走 ALSA + python3 |
| Linux arm64 | ⚠️ 需自备 | ❌ | 把系统 Chromium 路径填 `DSH_BROWSER_PATH`，或用 `node tools/fetch-headless.mjs` 拉对应包 |
| macOS | ⚠️ 需自备 | ❌ | 自动找 `/Applications/*.app`；无声音（ALSA 链路仅 Linux） |
| Windows | ⚠️ 需自备 | ❌ | 自动找 `Program Files` 下的 Chrome/Edge；无声音 |

自带的无头浏览器是 **Linux x64 二进制**，其他系统请装 Chrome/Chromium（或 Edge），插件会自动探测；
也可以用环境变量 `DSH_BROWSER_PATH=/path/to/chrome` 指定。

## 安装

DSH 插件市场里搜 **dsh-browser**，或命令行：

```sh
dsh plugin --profile web add github:cc7w7cc/dsh-browser
```

**无头浏览器**：插件自带 Linux x64 的 `chrome-headless-shell`（放在 `headless/` 目录，不入 git，约 280MB）。
没带的话可以自己跑 `node tools/fetch-headless.mjs` 从 npm 镜像下载，或者用系统里的 Chrome/Chromium（会按顺序找）。

## 用法

1. 点右侧栏 `＋` → 选「网页浏览器」
2. 浏览器默认是关闭的，点 ⚙ 设置里的「打开」启动本地无头浏览器（工具栏的「重连」只负责重新连接）
3. 地址栏输入网址回车，就能用了

底部状态栏有个**状态灯**：绿色「运行中」= 正常；红色「卡顿 · 资源紧张」= 丢帧或延迟高；红色「已关闭 / 未启动 / 崩溃」= 没启动或掉线。设置面板的「状态」行显示 fps、带宽（KB/s）、延迟（ms）。

## 常见问题

- **画面卡 / 帧率低**：先看状态栏 `xx fps · xx KB · xx ms`。默认画质 30 / 并发 1；帧太大或并发太高会把链路打满，按需调。
- **点不动**：确认页面里没有别的弹窗盖住，且状态栏不是「已冻结」。网页标签在后台时画面对比会停。
- **连不上**：设置里点 ⚙ 看「状态」行，有具体原因；远程 CDP 需要那台 Chrome 加 `--remote-debugging-address=0.0.0.0`（或走 SSH 隧道）。
- **无头起不来**：`headless/` 目录里要有 `chrome-headless-shell-linux64/chrome-headless-shell`；或者设 `DSH_BROWSER_PATH` 指向可用的 Chrome。

## 限制

- 无音频（headless 不出声）
- 输入法候选框不显示，走 `Input.insertText`
- 一次只接管一个页面
- CDP 本身无鉴权，远程连接务必走内网 / 隧道

## 开发者

路由、CDP 协议、启动参数与调试见 [DEVELOPMENT.md](./DEVELOPMENT.md)。