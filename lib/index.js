/**
 * dsh-browser — host half.
 *
 * Embeds a browser in the right-sidebar panel over the Chrome DevTools Protocol:
 *
 *   WS  /dsh-browser/cdp    JSON frames: {op:'connect'|'nav'|'mouse'|'key'|'text'|'size'|'zoom'|'fps'|...}
 *                            ← {op:'frame', jpeg} {op:'meta', url,title} {op:'error'}
 *   GET /dsh-browser/status   whether the configured CDP endpoint answers
 *   GET/POST /dsh-browser/settings   cdpUrl, quality, fps, concurrency, hiDpi, zoom
 *   POST /dsh-browser/restart  重启内置无头浏览器（不清缓存）
 *   POST /dsh-browser/control  {action:'open'|'close'|'restart'|'clear'|'wipe'}；clear 只清缓存，wipe 删整个 profile
 *
 * By default cdpUrl is http://127.0.0.1:9222 and `autoLaunch` is on: when that
 * address is local and nothing listens on it, the plugin starts the bundled
 * chrome-headless-shell (127.0.0.1 only) and stops it again when idle. Pointing
 * cdpUrl at another machine keeps it a plain connector and launches nothing.
 */
import { WebSocketServer, WebSocket } from 'ws'
import { readFile, writeFile, mkdir, access, readdir, rm } from 'node:fs/promises'
import { writeFileSync, unlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, execFile, execFileSync } from 'node:child_process'

let sharpLib
/** 惰性加载 sharp（中转压缩用）；没装就退化成直传，不影响其它功能。 */
async function getSharp() {
  if (sharpLib !== undefined) return sharpLib
  try {
    const mod = await import('sharp')
    sharpLib = mod.default ?? mod
  } catch (error) {
    console.error(LOG, 'sharp 不可用，中转压缩关闭:', error?.message ?? error)
    sharpLib = null
  }
  return sharpLib
}

export const name = 'browser'
export const inject = ['webServer']

const LOG = '[browser]'
const WS_PATH = '/dsh-browser/cdp'
// Bytes of unsent frame data tolerated before dropping frames instead of queueing:
// roughly two ~50 KB JPEGs, so the panel stays ~1 frame behind at worst.
const FRAME_BACKLOG_LIMIT = 256 * 1024
// 音频二进制帧的发送积压上限（超过就跳过这 3KB 小块，不阻塞视频/输入）。
const AUDIO_BACKLOG = 64 * 1024

function settingsPath() {
  return join(homedir(), '.dsh', 'browser.json')
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

/**
 * Settings are small and flat: the CDP endpoint, the JPEG quality the panel asks
 * for, the default viewport size and the page zoom. Everything is clamped here so
 * a bad POST can never reach CDP with nonsense numbers.
 */
function normalizeSettings(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const cdp = typeof source.cdpUrl === 'string' ? source.cdpUrl.trim() : ''
  const cdpUrl = /^https?:\/\/\S+$/i.test(cdp) ? cdp.slice(0, 2048) : `http://127.0.0.1:${CDP_PORT}`
  return {
    cdpUrl,
    // CDP 抓图格式：webp（默认）/ jpeg / png（无损源）。
    codec: source.codec === 'webp' || source.codec === 'png' ? source.codec : 'jpeg',
    // 中转压缩：none = 直传；webp / jpeg = Host 用 sharp 重新编码后再发给面板。
    transcodeTo: source.transcodeTo === 'webp' || source.transcodeTo === 'jpeg' ? source.transcodeTo : 'none',
    // 中转成 WebP 时用无损模式（比 PNG 小，但要更多 CPU）。
    losslessWebp: source.losslessWebp === true,
    // 有损画质 1–100（png 无损时忽略）。
    quality: Math.round(clampNumber(source.quality, 1, 100, 80)),
    // 目标码率（KB/s）：0 = 不限；>0 时按实测带宽自动调画质贴近目标。
    bitrate: Math.round(clampNumber(source.bitrate, 0, 20000, 0)),
    // 面板解码方式：auto = 优先 WebCodecs；bitmap = 只走 createImageBitmap。
    decode: source.decode === 'bitmap' ? 'bitmap' : 'auto',
    // Screenshot fallback concurrency. Measured on a CDP-over-SSH link: 4 → 55 fps,
    // 8 → 93, 16 → 113, 30 → 100. 16 is the sweet spot.
    // 截图回退的并发抓图数：并行抓，按「开始顺序」去乱序，帧率高且不闪。
    // 0 = 关闭截图回退（只靠 screencast）；1–20 = 并行截图数量。
    concurrency: Math.round(clampNumber(source.concurrency, 0, 20, 4)),
    // Supersampling: a 2x devicePixelRatio viewport means 4x the pixels (frames
    // 4x bigger). Off by default so a remote CDP link stays responsive.
    hiDpi: source.hiDpi === true,
    // 帧率上限：0 = 不限；>0 时丢帧到该速率（screencast 的 everyNthFrame 也按它算）。
    fps: Math.round(clampNumber(source.fps, 0, 120, 0)),
    // 声音输出：panel=传到面板（默认），none=静音，server:<id>=服务端 ALSA 声卡（如 server:hw:0,0）。
    audioOutput: (() => {
      const raw = typeof source.audioOutput === 'string' ? source.audioOutput.trim().slice(0, 80) : ''
      if (raw === '') return 'none'
      if (raw === 'virtual' || raw === 'panel') return 'panel'
      if (raw === 'none') return 'none'
      if (raw.startsWith('server:')) return raw
      // 旧版本的裸设备名（如 hw:0,0）迁移成 server:hw:0,0。
      return `server:${raw}`
    })(),
    // 上次停留的页面：面板重开时回到这里。
    lastUrl: typeof source.lastUrl === 'string' && /^https?:/i.test(source.lastUrl) ? source.lastUrl.slice(0, 2048) : '',
    // 音频质量：high=48kHz 立体声（192KB/s），low=48kHz 单声道（96KB/s），省一半带宽。
    audioQuality: source.audioQuality === 'low' ? 'low' : 'high',
    // cdpUrl 是本地地址且 CDP 没在跑时，总是由插件启动内置的无头浏览器。
    width: Math.round(clampNumber(source.width, 320, 3840, 1920)),
    height: Math.round(clampNumber(source.height, 200, 2160, 1080)),
    zoom: Math.round(clampNumber(source.zoom, 0.5, 2, 1) * 100) / 100,
  }
}

/** 扫描服务端 ALSA 播放声卡（/proc/asound/pcm）；没有声卡时返回空数组。 */
async function listAudioDevices() {
  if (process.platform !== 'linux') return []
  try {
    const raw = await readFile('/proc/asound/pcm', 'utf8')
    const devices = []
    const seen = new Set()
    for (const line of raw.split('\n')) {
      const match = line.match(/^(\d+)-(\d+):\s*(.+?)\s*:\s*(.*)$/)
      if (match === null) continue
      if (!/\bplayback\s+\d+/.test(match[4])) continue
      const id = `hw:${Number(match[1])},${Number(match[2])}`
      if (seen.has(id)) continue
      seen.add(id)
      devices.push({ id, label: match[3].trim() || `声卡 ${match[1]}` })
    }
    return devices
  } catch (error) {
    return []
  }
}

async function loadSettings() {
  try {
    return normalizeSettings(JSON.parse(await readFile(settingsPath(), 'utf8')))
  } catch (error) {
    if (error?.code !== 'ENOENT') console.error(LOG, 'settings read failed:', error?.message ?? error)
    return normalizeSettings({})
  }
}

async function saveSettings(settings) {
  const path = settingsPath()
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 })
}

// ---------------------------------------------------------------------------
// Rolling numbers for the panel's status bar: frames per second, average JPEG
// size, average host <-> panel round-trip. Computed over the last 10 seconds so
// a burst does not hide a stall.
// ---------------------------------------------------------------------------

const STATS_WINDOW_MS = 10_000

function createStats() {
  // Per-second buckets over the last 5 seconds. The old formula
  // `(n-1)/(last-first)` measured the span of *arriving* frames, so a burst of 20
  // frames in 200ms read as 95 fps and a stall read as the old high number until
  // frames aged out — the number on screen had nothing to do with the picture.
  const BUCKETS = 5
  const counts = new Array(BUCKETS).fill(0)
  let lastBucket = Math.floor(Date.now() / 1000)
  let droppedTotal = 0
  let sizeSum = 0
  let sizeCount = 0
  let sizeResetAt = Date.now()

  const roll = () => {
    const nowBucket = Math.floor(Date.now() / 1000)
    if (nowBucket === lastBucket) return
    const advance = Math.min(BUCKETS, nowBucket - lastBucket)
    for (let i = 0; i < advance; i++) { counts.shift(); counts.push(0) }
    lastBucket = nowBucket
  }

  return {
    drop() { droppedTotal += 1 },
    frame(bytes) {
      roll()
      counts[BUCKETS - 1] += 1
      sizeSum += bytes
      sizeCount += 1
      if (Date.now() - sizeResetAt > 5000) { sizeSum = bytes; sizeCount = 1; sizeResetAt = Date.now() }
    },
    reset() {
      counts.fill(0)
      droppedTotal = 0
      sizeSum = 0
      sizeCount = 0
      sizeResetAt = Date.now()
      lastBucket = Math.floor(Date.now() / 1000)
    },
    snapshot() {
      roll()
      const total = counts.reduce((a, b) => a + b, 0)
      // The newest bucket is still filling, so it cannot be trusted yet: average
      // the four complete ones plus the partial as a fraction.
      const complete = counts.slice(0, BUCKETS - 1)
      const partial = counts[BUCKETS - 1]
      const partialFraction = (Date.now() % 1000) / 1000
      const fps = (complete.reduce((a, b) => a + b, 0) + partial / Math.max(partialFraction, 0.2)) / BUCKETS
      return {
        fps: Math.round(fps * 10) / 10,
        frameKb: sizeCount === 0 ? 0 : Math.round((sizeSum / sizeCount) / 1024 * 10) / 10,
        frames: total,
        dropped: droppedTotal,
      }
    },
  }
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    let raw = ''
    let over = false
    req.on('data', (chunk) => {
      if (over) return
      raw += chunk
      if (raw.length > limit) { over = true; raw = '' }
    })
    req.on('end', () => {
      if (over) return resolve(null)
      if (raw.length === 0) return resolve({})
      try { resolve(JSON.parse(raw)) } catch { resolve(null) }
    })
  })
}


// ---------------------------------------------------------------------------
// The plugin owns its browser: it looks for a Chromium on the machine, starts it
// headless with a throwaway profile, and stops it when the plugin unloads. A user
// installing this plugin needs nothing but DSH — no manual `chromium ...` command.
// ---------------------------------------------------------------------------

const CDP_PORT = 9222
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`


/**
 * Probe a CDP endpoint. The plugin launches nothing now: the user points it at
 * any CDP device (a Chrome with --remote-debugging-port, another host's browser,
 * a remote browser service), so "reachable" is all we can report.
 */
async function probeCdp(cdpUrl) {
  const raw = String(cdpUrl ?? '').replace(/\/+$/, '')
  if (raw.length === 0) return { reachable: false, browser: null, error: '未配置 CDP 地址' }
  const candidates = [`${raw}/json/version`]
  // Chromium only listens on loopback unless told otherwise: a LAN address that
  // is actually the local browser is still worth one extra probe.
  try {
    const parsed = new URL(raw)
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      candidates.push(`http://127.0.0.1:${parsed.port || 9222}/json/version`)
    }
  } catch (error) { /* keep the single candidate */ }
  for (const url of candidates) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2500) })
      if (!response.ok) continue
      const info = await response.json().catch(() => null)
      return {
        reachable: true,
        browser: info?.Browser ?? null,
        protocol: info?.['Protocol-Version'] ?? null,
        wsUrl: info?.webSocketDebuggerUrl ?? null,
        error: null,
      }
    } catch (error) { /* try the next form */ }
  }
  return { reachable: false, browser: null, error: 'CDP 不可达（检查地址、端口、防火墙；远程 Chrome 需 --remote-debugging-address=0.0.0.0）' }
}


// ---------------------------------------------------------------------------
// Bundled local headless browser. The plugin ships chrome-headless-shell in
// ./headless; when the configured CDP address is local and nothing listens on it,
// the plugin starts that browser itself (127.0.0.1 only). A remote CDP address is
// left alone: the plugin is also a plain connector.
// ---------------------------------------------------------------------------

const PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const HEADLESS_PROFILE = join(homedir(), '.dsh', 'browser-profile')
const HEADLESS_IDLE_MS = 60_000

function isLocalCdp(cdpUrl) {
  try {
    const host = new URL(cdpUrl).hostname
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  } catch (error) { return false }
}

function portOfCdp(cdpUrl) {
  try {
    const port = Number(new URL(cdpUrl).port)
    if (Number.isInteger(port) && port > 0 && port < 65536) return port
  } catch (error) { /* fall through */ }
  return CDP_PORT
}

/** Candidates in priority order: env override → bundled shell → system Chrome. */
async function findHeadless() {
  const candidates = [
    process.env.DSH_BROWSER_PATH,
    process.env.CHROME_PATH,
    join(PLUGIN_DIR, 'headless', 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
    join(PLUGIN_DIR, 'headless', 'chrome-linux64', 'chrome'),
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/snap/bin/chromium',
    // macOS
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    join(homedir(), 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
    // Windows
    process.env['PROGRAMFILES'] ? join(process.env['PROGRAMFILES'], 'Google', 'Chrome', 'Application', 'chrome.exe') : undefined,
    process.env['PROGRAMFILES(X86)'] ? join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe') : undefined,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : undefined,
    process.env['PROGRAMFILES'] ? join(process.env['PROGRAMFILES'], 'Microsoft', 'Edge', 'Application', 'msedge.exe') : undefined,
  ].filter((item) => typeof item === 'string' && item.length > 0)
  for (const candidate of candidates) {
    try { await access(candidate); return candidate } catch (error) { /* next */ }
  }
  // Playwright's cache (the shell the user pointed at).
  try {
    const root = join(homedir(), '.cache', 'ms-playwright')
    const entries = await readdir(root)
    for (const entry of entries.filter((name) => name.startsWith('chromium_headless_shell-'))) {
      const dirs = process.platform === 'darwin'
        ? ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell-mac-x64']
        : process.platform === 'win32'
          ? ['chrome-headless-shell-win64', 'chrome-headless-shell-win32']
          : ['chrome-headless-shell-linux64']
      for (const dir of dirs) for (const binary of ['chrome-headless-shell', 'chrome']) {
        const path = join(root, entry, dir, process.platform === 'win32' ? `${binary}.exe` : binary)
        try { await access(path); return path } catch (error) { /* next */ }
      }
    }
  } catch (error) { /* no playwright cache */ }
  return undefined
}

function createHeadlessManager(log, audio = {}) {
  let child
  let starting
  let idleTimer
  let watchers = 0

  const launch = async (cdpUrl) => {
    const binary = await findHeadless()
    if (binary === undefined) {
      throw new Error('找不到无头浏览器：插件目录 headless/ 里没有 chrome-headless-shell，系统也没装 Chrome/Chromium')
    }
    const port = portOfCdp(cdpUrl)
    const isShell = /headless-shell/i.test(binary)
    // 端口被残留进程占着时，新进程会绑到 [::1]，探测 127.0.0.1 就找不到。
    try {
      if (process.platform !== 'win32') execFile('pkill', ['-9', '-f', `chrome-headless-shell.*--user-data-dir=${HEADLESS_PROFILE}`], () => {})
    } catch (error) { /* pkill missing */ }
    await new Promise((resolve) => setTimeout(resolve, 300))
    await mkdir(HEADLESS_PROFILE, { recursive: true })
    const audioCfg = typeof audio.getConfig === 'function' ? audio.getConfig() : {}
    const output = typeof audioCfg.output === 'string' && audioCfg.output.length > 0 ? audioCfg.output : 'virtual'
    const audioArgs = []
    let env = process.env
    if (output === 'none') {
      audioArgs.push('--mute-audio')
    } else if (output === 'panel' || output === 'virtual') {
      // 虚拟声卡（FIFO）→ Host 转给面板；没有真实声卡也能用。只有 Linux 有这条链路。
      if (process.platform === 'linux') {
        if (audioCfg.alsaConfig !== undefined) env = { ...process.env, ALSA_CONFIG_PATH: audioCfg.alsaConfig }
        audioArgs.push('--alsa-output-device=default')
      }
    } else {
      // 服务端声卡（server:hw:0,0 / hw:0,0），声音只在服务端出声；设备不存在则静音，不影响其它功能。
      const device = output.startsWith('server:') ? output.slice('server:'.length) : output
      if (process.platform === 'linux') audioArgs.push(`--alsa-output-device=${device}`)
    }
    const args = [
      ...(isShell ? [] : ['--headless=new']),
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${HEADLESS_PROFILE}`,
      '--window-size=1280,800',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      // 页面无手势也允许出声；输出设备由 audio.getConfig() 按设置决定。
      '--autoplay-policy=no-user-gesture-required',
      ...audioArgs,
      'about:blank',
    ]
    log(`启动无头浏览器: ${binary} :${port}`)
    const proc = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'], env })
    child = proc
    let stderrTail = ''
    proc.stderr?.on('data', (chunk) => { stderrTail = (stderrTail + chunk.toString()).slice(-2000) })
    proc.on('exit', (code) => {
      log(`无头浏览器已退出 (${code ?? 'killed'})${stderrTail ? ': ' + stderrTail.trim().split('\n').pop() : ''}`)
      if (child === proc) child = undefined
    })
    proc.on('error', (error) => { log(`无头浏览器启动失败: ${error?.message ?? error}`) })
    for (let attempt = 0; attempt < 60; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 400))
      const probe = await probeCdp(cdpUrl)
      if (probe.reachable) return
      if (proc.exitCode !== null) break
    }
    throw new Error('无头浏览器启动超时，CDP 端口没有响应')
  }

  return {
    /** 本地 CDP 地址没响应时启动内置无头浏览器并等它就绪。 */
    async ensure(cdpUrl) {
      if (!isLocalCdp(cdpUrl)) return
      const probe = await probeCdp(cdpUrl)
      if (probe.reachable) return
      if (starting === undefined) {
        starting = launch(cdpUrl).finally(() => { starting = undefined })
      }
      await starting
    },
    watch() {
      watchers += 1
      if (idleTimer !== undefined) { clearTimeout(idleTimer); idleTimer = undefined }
    },
    unwatch() {
      watchers = Math.max(0, watchers - 1)
      if (watchers > 0 || idleTimer !== undefined) return
      idleTimer = setTimeout(() => {
        idleTimer = undefined
        if (watchers > 0) return
        log('空闲，停止无头浏览器')
        this.stop()
      }, HEADLESS_IDLE_MS)
    },
    stop() {
      if (child !== undefined) {
        try { child.kill('SIGKILL') } catch (error) { /* gone */ }
        child = undefined
      }
      // 上一次插件实例留下的无头进程（或 SIGTERM 没杀掉的）也要清掉，
      // 否则新进程会绑到 [::1] 上，127.0.0.1 的探测就看不到它。
      try {
        if (process.platform !== 'win32') execFile('pkill', ['-9', '-f', `chrome-headless-shell.*--user-data-dir=${HEADLESS_PROFILE}`], () => {})
      } catch (error) { /* pkill missing */ }
    },
    /** 删掉整个 profile 目录：登录态、localStorage、缓存全部清空，等于重装浏览器。 */
    async wipeProfile() {
      this.stop()
      await new Promise((resolve) => setTimeout(resolve, 400))
      let removed = false
      try { await rm(HEADLESS_PROFILE, { recursive: true, force: true }); removed = true } catch (error) { /* 不存在 */ }
      try { await mkdir(HEADLESS_PROFILE, { recursive: true }) } catch (error) { /* ignore */ }
      return removed
    },

    /** 清掉 Chromium 的磁盘缓存（绝不碰 cookie / 登录态 / localStorage / IndexedDB）。 */
    async clearCache() {
      // 只删纯缓存目录；cookie、localStorage、IndexedDB、Service Worker 注册/脚本都不动，
      // 避免清理缓存把网站登录态或离线数据一起清掉。
      const cacheDirs = [
        'Default/Cache', 'Default/Code Cache', 'Default/GPUCache', 'Default/DawnCache',
        'Default/ShaderCache', 'GPUCache', 'GrShaderCache', 'ShaderCache', 'component_crx_cache',
      ]
      let removed = 0
      for (const dir of cacheDirs) {
        try { await rm(join(HEADLESS_PROFILE, dir), { recursive: true, force: true }); removed += 1 } catch (error) { /* absent */ }
      }
      return removed
    },
    async restart(cdpUrl) {
      this.stop()
      // 等端口释放再重启，否则新进程会绑定失败。
      for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setTimeout(resolve, 200))
        const probe = await probeCdp(cdpUrl)
        if (!probe.reachable) break
      }
      if (isLocalCdp(cdpUrl)) await this.ensure(cdpUrl)
    },
    running() { return child !== undefined },
  }
}

/**
 * 关掉「CDP 地址上的那台浏览器」：本地由插件管；远程通过 CDP 的 Browser.close
 * 让那台浏览器自己退出（CDP 没有「启动浏览器」的能力，所以远程只能关不能开）。
 */
async function closeBrowserAt(cdpUrl) {
  const { wsUrl } = await resolveBrowserWs(cdpUrl)
  const ws = new WebSocket(wsUrl, { perMessageDeflate: false })
  try {
    await new Promise((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
      setTimeout(() => reject(new Error('连接 CDP 超时')), 5000)
    })
    ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }))
    // 正常情况浏览器直接退出，socket 随之断开；给一点时间让命令发出去。
    await new Promise((resolve) => setTimeout(resolve, 800))
    return true
  } finally {
    try { ws.close() } catch (error) { /* already gone */ }
  }
}

function requestRejection(ctx, req) {
  const connection = ctx.get('connection')
  if (connection !== undefined && typeof connection.requestRejection === 'function') {
    const rejection = connection.requestRejection(req)
    if (rejection !== undefined) return rejection
  }
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin.length === 0) return undefined
  if (origin === 'null') return 403
  try {
    return new URL(origin).host === req.headers.host ? undefined : 403
  } catch {
    return 403
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/** Ask the CDP endpoint for its browser websocket URL. */
async function resolveBrowserWs(cdpUrl) {
  const base = String(cdpUrl ?? '').replace(/\/+$/, '')
  if (base.length === 0) throw new Error('no cdp url configured')
  // Try the configured host first, then loopback on the same port: Chromium only
  // listens on 127.0.0.1, so a LAN address (or an SSH tunnel) is reachable there.
  // The probe already does this; without it the panel reported "reachable" and
  // then failed to connect.
  const candidates = [`${base}/json/version`]
  try {
    const parsed = new URL(base)
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      candidates.push(`http://127.0.0.1:${parsed.port || 9222}/json/version`)
    }
  } catch (error) { /* keep the single candidate */ }
  let response = null
  let versionUrl = candidates[0]
  for (const url of candidates) {
    try {
      const attempt = await fetch(url, { signal: AbortSignal.timeout(5000) })
      if (attempt.ok) { response = attempt; versionUrl = url; break }
    } catch (error) { /* try the next form */ }
  }
  if (response === null) throw new Error(`CDP ${base} 不可达`)
  if (!response.ok) throw new Error(`CDP ${versionUrl} → HTTP ${response.status}`)
  const info = await response.json()
  const ws = info.webSocketDebuggerUrl
  if (typeof ws !== 'string' || ws.length === 0) throw new Error('CDP version response has no webSocketDebuggerUrl')
  // A browser reached over the LAN reports 127.0.0.1 in its own URLs; keep the
  // configured host instead.
  const configured = new URL(base)
  const target = new URL(ws)
  target.host = configured.host
  return { wsUrl: target.toString(), browser: info.Browser ?? 'Chrome', protocolVersion: info['Protocol-Version'] ?? '' }
}

/**
 * One CDP session bound to one page target. Everything the panel sends is
 * translated into CDP calls here; frames come back as JPEG.
 */
class CdpSession {
  constructor(socket, cdpUrl, options = {}, stats) {
    this.socket = socket
    this.cdpUrl = cdpUrl
    this.options = options
    // 多面板时用于区分：p1/p2… + 当前地址 + 最近活跃时间。
    this.panelId = options.panelId
    this.currentUrl = typeof options.url === 'string' ? options.url : ''
    this.lastActiveAt = Date.now()
    // 导航回调（记录 lastUrl）；options 里的函数不会被自动挂到实例上。
    this.onNavigate = typeof options.onNavigate === 'function' ? options.onNavigate : undefined
    this.stats = stats
    this.nextId = 1
    this.pending = new Map()
    this.ws = null
    this.sessionId = undefined
    this.closed = false
    /** Zoom is emulated on top of the panel size via CSS zoom on the root. */
    this.zoom = Math.min(2, Math.max(0.5, Number(options.zoom) || 1))
    this.quality = Math.round(clampNumber(options.quality, 1, 100, 80))
    // 编码格式：webp / jpeg / png（png = 无损；WebP 的无损模式 CDP 不开放，只能有损）。
    this.codec = options.codec === 'webp' || options.codec === 'png' ? options.codec : 'jpeg'
    this.lossless = this.codec === 'png'
    this.transcodeTo = options.transcodeTo === 'webp' || options.transcodeTo === 'jpeg' ? options.transcodeTo : 'none'
    this.losslessWebp = options.losslessWebp === true
    this.transcoding = 0
    this.transcodeLimit = 2
    // 帧序号：面板据此丢弃迟到/乱序的旧帧（并发抓图会乱序返回，直接画就会闪回上一帧）。
    this.frameSeq = 0
    this.fps = Math.round(clampNumber(options.fps, 0, 120, 0))
    this.concurrency = Math.round(clampNumber(options.concurrency, 0, 20, 4))
    this.bitrateTarget = Math.round(clampNumber(options.bitrate, 0, 20000, 0))
    /**
     * Supersampling: on a HiDPI display the canvas is blown up to the panel's
     * device pixels, so a frame at CSS-pixel size looks soft. The panel sends
     * its `devicePixelRatio` and we render the page at `size * scale` device
     * pixels, compensating with CSS zoom so the layout is unchanged.
     */
    this.scale = Math.min(2, Math.max(1, Number(options.scale) || 1))
  }

  send(payload) {
    if (this.socket.readyState !== this.socket.OPEN) return
    // Backpressure: a slow link (CDP over an SSH tunnel, a busy LAN) queues frames
    // faster than they drain, so the picture lags seconds behind the input. Drop
    // frames while the socket is still busy — the next one is the fresh picture.
    if (payload.op === 'frame' && this.socket.bufferedAmount > FRAME_BACKLOG_LIMIT) {
      this.stats?.drop()
      // Sustained drops mean the concurrency is past what this link can carry.
      // Step down instead of hammering it (a user-set 32 would otherwise sit at
      // 1 fps forever).
      this.dropBurst = (this.dropBurst ?? 0) + 1
      if (this.dropBurst % 8 === 0) {
        this.concurrency = Math.max(2, Math.floor((this.concurrency ?? 16) / 2))
        console.log(LOG, `backpressure: concurrency → ${this.concurrency}`)
      }
      return
    }
    this.dropBurst = 0
    if (payload.op === 'frame' && this.fps > 0) {
      // 帧率上限：超过设定速率的帧直接丢掉，画面不积压。
      const now = Date.now()
      if (now - (this.lastFrameSentAt ?? 0) < 1000 / this.fps) return
      this.lastFrameSentAt = now
    }
    this.socket.send(JSON.stringify(payload))
  }

  async start() {
    // A bare "fetch failed" reads like a bug; say what to check instead.
    let wsUrl
    try {
      ({ wsUrl } = await resolveBrowserWs(this.cdpUrl))
    } catch (error) {
      throw new Error(`CDP 连接失败（${this.cdpUrl}）：${error?.message ?? error}`)
    }
    // ONE connection: the page session is addressed by `sessionId` (flatten mode),
    // which is how CDP multiplexes page domains over the browser socket.
    const ws = new WebSocket(wsUrl, { perMessageDeflate: false })
    this.ws = ws
    await new Promise((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    ws.on('message', (raw) => this.onMessage(raw))
    ws.on('close', () => this.close('cdp socket closed'))

    const created = await this.call('Target.createTarget', { url: 'about:blank' })
    const targetId = created.targetId
    this.targetId = targetId
    const attached = await this.call('Target.attachToTarget', { targetId, flatten: true })
    this.sessionId = attached.sessionId
    await this.call('Page.enable', {}, this.sessionId)
    await this.call('Runtime.enable', {}, this.sessionId)
    // 空白页（about:blank）默认是纯白，和面板的深色底/提示框反差太大；
    // 把默认背景设成和画布一致的深色，重连后不再闪一片白。
    await this.call('Emulation.setDefaultBackgroundColorOverride', { color: { r: 11, g: 11, b: 12, a: 1 } }, this.sessionId).catch(() => {})
    // A tab created in the background gets no screencast frames from Chromium
    // (they are only produced for visible tabs). Without this the panel showed a
    // frozen picture while the remote browser was busy elsewhere.
    await this.call('Page.bringToFront', {}, this.sessionId).catch(() => {})
    await this.applyViewport()

    this.started = true
    this.send({ op: 'ready', targetId })
    await this.startScreencast()
    this.startBitrateControl()
    const wanted = this.options.url ?? 'about:blank'
    const fallback = typeof this.options.lastUrl === 'string' ? this.options.lastUrl : ''
    const target = (wanted === 'about:blank' || wanted === '' || wanted === undefined) && fallback !== '' ? fallback : wanted
    await this.navigate(target)
  }

  /**
   * The remote viewport always equals the panel size. Zoom is NOT done by
   * shrinking the viewport (the screenshot got smaller and the picture blurrier)
   * nor by `setPageScaleFactor` (it only moves the visual viewport in a headless
   * page and leaves mouse coordinates unscaled). Instead a CSS `zoom` on the root
   * element scales the rendered page while the frame stays at full panel
   * resolution, and pointer events land correctly because CDP hit-tests in the
   * zoomed coordinate space.
   */
  async applyViewport() {
    const width = Math.round(clampNumber(this.options.width, 320, 3840, 1280) * this.scale)
    const height = Math.round(clampNumber(this.options.height, 200, 2160, 800) * this.scale)
    await this.call('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: false,
    }, this.sessionId)
    if (width !== this.viewportWidth || height !== this.viewportHeight) {
      this.viewportWidth = width
      this.viewportHeight = height
      // The screencast caps at the viewport so frames are never downscaled.
      await this.restartScreencast()
    }
    await this.applyZoom()
  }

  async applyZoom() {
    if (this.sessionId === undefined) return
    // CSS zoom carries both the user's zoom and the supersampling factor: the
    // page lays out as if it had the panel's CSS-pixel width.
    const effective = Math.round(this.zoom * this.scale * 1000) / 1000
    const expression = effective === 1
      ? 'document.documentElement.style.zoom = ""'
      : `document.documentElement.style.zoom = ${JSON.stringify(String(effective))}`
    await this.call('Runtime.evaluate', { expression }, this.sessionId).catch(() => {})
    await this.installZoomScript(effective)
  }

  /** Re-apply the zoom on every new document (navigation wipes inline styles). */
  async installZoomScript(effective = Math.round(this.zoom * this.scale * 1000) / 1000) {
    if (this.sessionId === undefined) return
    try {
      if (this.zoomScriptId !== undefined) {
        await this.call('Page.removeScriptToEvaluateOnNewDocument', { identifier: this.zoomScriptId }, this.sessionId).catch(() => {})
        this.zoomScriptId = undefined
      }
      const value = effective === 1 ? '' : String(effective)
      const source = `(function(){const z=document.documentElement;if(z)z.style.zoom=${JSON.stringify(value)};})()`
      const result = await this.call('Page.addScriptToEvaluateOnNewDocument', { source }, this.sessionId)
      this.zoomScriptId = result.identifier
    } catch (error) {
      /* zoom is best-effort: the page still works without it */
    }
  }

  async setZoom(zoom) {
    this.zoom = Math.round(clampNumber(zoom, 0.5, 2, 1) * 100) / 100
    await this.applyZoom()
    this.send({ op: 'zoom', zoom: this.zoom })
  }

  call(method, params = {}, sessionId) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }))
    }).catch((error) => {
      console.error(LOG, `cdp ${method} failed:`, error.message)
      throw error
    })
  }

  onMessage(raw) {
    let message
    try { message = JSON.parse(raw.toString()) } catch { return }
    if (message.id !== undefined) {
      const entry = this.pending.get(message.id)
      if (entry === undefined) return
      this.pending.delete(message.id)
      if (message.error !== undefined) entry.reject(new Error(message.error.message ?? 'CDP error'))
      else entry.resolve(message.result ?? {})
      return
    }
    if (message.method === 'Page.frameNavigated' && message.params?.frame?.parentId === undefined) {
      const url = message.params.frame.url
      this.currentUrl = url
      this.send({ op: 'meta', url })
      // 记住最后停留的页面，面板下次打开直接回到这里（而不是 about:blank）。
      if (typeof url === 'string' && /^https?:/i.test(url) && typeof this.onNavigate === 'function') {
        this.onNavigate(url)
      }
      return
    }
    if (message.method === 'Page.screencastFrame') {
      const { data, sessionId: frameSession } = message.params ?? {}
      this.lastFrameAt = Date.now()
      // Rate bookkeeping: a video page still yields the odd screencast frame, and
      // letting one frame suppress the fallback for 400ms was why a playing video
      // sat at 8 fps. Only a *fast* stream should stand the fallback down.
      this.scFrameTimes = this.scFrameTimes ?? []
      this.scFrameTimes.push(Date.now())
      while (this.scFrameTimes.length > 0 && this.scFrameTimes[0] < Date.now() - 1000) this.scFrameTimes.shift()
      if (typeof data === 'string' && data.length > 0) {
        const fingerprint = `${data.length}:${data.slice(0, 64)}`
        if (fingerprint !== this.lastFrameFingerprint) {
          this.lastFrameFingerprint = fingerprint
          this.stats?.frame(data.length * 3 / 4)
          void this.sendFrame(data, { width: this.viewportWidth ?? this.options.width, height: this.viewportHeight ?? this.options.height }, this.nextOrder())
        }
      }
      // The ack is what lets the browser send the next frame.
      if (frameSession !== undefined) {
        this.call('Page.screencastFrameAck', { sessionId: frameSession }, this.sessionId).catch(() => {})
      }
      return
    }
    if (message.method === 'Page.frameStoppedLoading' || message.method === 'Page.loadEventFired') {
      // Title refresh is cheap and only happens on navigation-ish events.
      this.call('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, this.sessionId)
        .then((result) => {
          const title = result?.result?.value
          if (typeof title === 'string' && title.length > 0) this.send({ op: 'title', title })
        })
        .catch(() => {})
    }
  }

  /**
   * Re-attach after a cross-origin navigation swapped the renderer process: the
   * flattened session id from before no longer addresses a live page.
   */
  async reattach() {
    if (this.targetId === undefined) return false
    try {
      const attached = await this.call('Target.attachToTarget', { targetId: this.targetId, flatten: true })
      this.sessionId = attached.sessionId
      await this.call('Page.enable', {}, this.sessionId).catch(() => {})
      await this.call('Runtime.enable', {}, this.sessionId).catch(() => {})
      await this.applyViewport().catch(() => {})
      await this.startScreencast()
      return true
    } catch (error) {
      return false
    }
  }

  /** 发一帧给面板，带单调递增序号（面板丢弃 seq 比已画的小的帧）。 */
  /**
   * 发一帧给面板。transcodeTo 非 none 时，先用 sharp 把（无损 PNG 等）源帧
   * 重新编码成目标格式再发；中转有并发上限，超出就丢帧保延迟。
   */
  async sendFrame(data, viewport, order) {
    // 并行抓图时，只有「开始得比已发出的帧更晚」的图才发；旧图完成得晚直接丢，
    // 这样既保留并发的高帧率，又不会闪回上一帧。
    if (order !== undefined && order < (this.lastSentOrder ?? 0)) return
    let payload = data
    let mime = `image/${this.codec === 'jpeg' ? 'jpeg' : this.codec}`
    if (this.transcodeTo !== 'none') {
      if (this.transcoding >= this.transcodeLimit) return
      const sharp = await getSharp()
      if (sharp !== null) {
        this.transcoding += 1
        try {
          const input = Buffer.from(data, 'base64')
          const image = sharp(input, { limitInputPixels: false })
          const output = this.transcodeTo === 'webp'
            ? await (this.losslessWebp
                ? image.webp({ lossless: true, effort: 3 })
                : image.webp({ quality: this.quality, effort: 2 })).toBuffer()
            : await image.jpeg({ quality: this.quality }).toBuffer()
          payload = output.toString('base64')
          mime = `image/${this.transcodeTo}`
        } catch (error) {
          console.error(LOG, 'transcode failed:', error?.message ?? error)
          return
        } finally {
          this.transcoding -= 1
        }
      }
    }
    if (order !== undefined) {
      if (order < (this.lastSentOrder ?? 0)) return
      this.lastSentOrder = order
    }
    this.frameSeq += 1
    this.send({ op: 'frame', seq: this.frameSeq, mime, jpeg: payload, viewport })
  }

  /** 下一个抓图序号（screencast 与截图共用一条时间线）。 */
  nextOrder() {
    this.orderClock = (this.orderClock ?? 0) + 1
    return this.orderClock
  }

  /**
   * Push frames from the browser instead of pulling screenshots: `Page.startScreencast`
   * only sends a frame when the picture changes, and the ack frees the next one.
   * Polling `captureScreenshot` re-encoded the whole page every tick, which is why
   * the panel felt slow even on a LAN.
   */
  async startScreencast() {
    if (this.closed) return
    try {
      await this.call('Page.startScreencast', {
        format: this.codec,
        ...(this.lossless ? {} : { quality: Math.min(100, Math.max(1, this.quality)) }),
        // Cap at the panel size: `0` follows the page, which is the same thing
        // here, but an explicit bound keeps a stray page from sending 4K frames.
        maxWidth: this.viewportWidth ?? 0,
        maxHeight: this.viewportHeight ?? 0,
        everyNthFrame: this.fps > 0 ? Math.max(1, Math.round(60 / this.fps)) : 1,
      }, this.sessionId)
      this.screencasting = true
      this.startFrameFallback()
    } catch (error) {
      console.error(LOG, 'startScreencast failed:', error?.message ?? error)
    }
  }

  /**
   * `Page.startScreencast` only produces frames for a *visible* tab: switch to
   * another tab in the remote browser (or minimise its window) and the stream
   * stops dead, leaving a frozen picture. `Page.captureScreenshot` works
   * regardless of visibility, so fall back to polling it whenever the stream has
   * been quiet for a while — and step aside the moment frames resume.
   */
  startFrameFallback() {
    if (this.frameTimer !== undefined) return
    // A screenshot is not bounded by `maxWidth` the way a screencast frame is, so
    // it arrives at ~3x the bytes; `clip.scale` downsizes it in the browser.
    // One capture at a time costs a full round trip per frame (measured ~90ms on
    // a LAN), so keep two in flight: the second starts while the first is still
    // encoding and travelling.
    const capture = async () => {
      const order = this.nextOrder()
      const width = Math.max(320, this.viewportWidth ?? this.options.width ?? 1280)
      const height = Math.max(200, this.viewportHeight ?? this.options.height ?? 800)
      try {
        // `scale: 1` on purpose: the frame must match the viewport pixel-for-pixel,
        // because pointer coordinates are resolved against the frame size. A
        // downscaled frame shifted every click. Quality carries the size instead.
        // Downscale the screenshot so the same link carries ~2x the frames: the
        // panel scales it back up to fill the canvas. `viewport` tells the panel
        // what the CDP input space is (pointer coords must not follow the
        // downscale).
        const shot = await this.call('Page.captureScreenshot', {
          format: this.codec,
          ...(this.lossless ? {} : { quality: this.quality }),
          // PNG 已经是无损大图，再缩就白搭，保持 1:1。
          clip: { x: 0, y: 0, width, height, scale: this.lossless ? 1 : 0.7 },
        }, this.sessionId)
        if (!this.closed && typeof shot?.data === 'string' && shot.data.length > 0) {
          // Identical picture: sending it again just eats the link. A static page
          // used to re-send the same 30 KB every 40ms, starving the frames that
          // actually changed.
          const fingerprint = `${shot.data.length}:${shot.data.slice(0, 64)}`
          if (fingerprint === this.lastFrameFingerprint) return
          this.lastFrameFingerprint = fingerprint
          this.stats?.frame(shot.data.length * 3 / 4)
          void this.sendFrame(shot.data, { width, height }, order)
        }
      } catch (error) { /* the tab may be gone */ }
    }
    this.frameTimer = setInterval(() => {
      // 定时器里任何异常都会变成未捕获异常把整个 DSH 进程带走，所以这里兜住。
      try {
        if (this.closed || this.sessionId === undefined) return
        // Screencast is flowing fast enough on its own: stay out of its way.
        const scRate = (this.scFrameTimes ?? []).length
        if (scRate >= 15) return
        // 并行抓图：抓帧、编码、传输在不同请求上重叠，帧率明显更高；
        // 乱序问题由 nextOrder()/lastSentOrder 在发送侧解决，不会闪回旧帧。
        // 0 = 关掉截图回退，只吃 screencast（省 CPU/带宽，静态页更明显）。
        if ((this.concurrency ?? 4) <= 0) return
        if ((this.shotInFlight ?? 0) >= (this.concurrency ?? 4)) return
        this.shotInFlight = (this.shotInFlight ?? 0) + 1
        void capture().finally(() => { this.shotInFlight = Math.max(0, (this.shotInFlight ?? 1) - 1) })
      } catch (error) {
        console.error(LOG, 'frame fallback tick failed:', error?.message ?? error)
      }
    }, 40)
  }

  /**
   * 码率目标：每秒看一次实测带宽（KB/s），明显超出目标就降画质、明显低于目标就升。
   * 画质只在重启 screencast 时生效，所以这里做滞后控制（±25% 死区、最多 2 秒调一次）。
   */
  startBitrateControl() {
    if (this.bitrateTimer !== undefined) return
    this.bitrateTimer = setInterval(() => {
      try {
        if (this.closed) return
        const target = this.bitrateTarget ?? 0
        if (target <= 0) return
        const snap = this.stats?.snapshot?.()
        if (snap === undefined) return
        const actual = Math.round((snap.fps ?? 0) * (snap.frameKb ?? 0))
        if (actual <= 0) return
        const now = Date.now()
        if (now - (this.lastAdjustAt ?? 0) < 2000) return
        let next = this.quality
        if (actual > target * 1.25) next = Math.max(15, this.quality - 8)
        else if (actual < target * 0.7) next = Math.min(100, this.quality + 5)
        if (next === this.quality) return
        this.quality = next
        this.lastAdjustAt = now
        console.log(LOG, `bitrate target ${target}KB/s, actual ${actual}KB/s → quality ${next}`)
        void this.restartScreencast()
      } catch (error) {
        console.error(LOG, 'bitrate control failed:', error?.message ?? error)
      }
    }, 1000)
    this.bitrateTimer.unref?.()
  }

  /** Re-arm the screencast after the viewport cap changed. */
  async restartScreencast() {
    if (!this.screencasting || this.sessionId === undefined) return
    try {
      await this.call('Page.stopScreencast', {}, this.sessionId)
      await this.call('Page.startScreencast', {
        format: this.codec,
        ...(this.lossless ? {} : { quality: Math.min(100, Math.max(1, this.quality)) }),
        maxWidth: this.viewportWidth ?? 0,
        maxHeight: this.viewportHeight ?? 0,
        everyNthFrame: this.fps > 0 ? Math.max(1, Math.round(60 / this.fps)) : 1,
      }, this.sessionId)
    } catch (error) {
      console.error(LOG, 'restartScreencast failed:', error?.message ?? error)
    }
  }

  async navigate(url) {
    if (!this.started) { this.options.url = url; return }
    await this.call('Page.navigate', { url }, this.sessionId)
  }

  /** 后端当前真实生效的配置：回显给面板，用来确认配置真的到了、没被忽略。 */
  appliedConfig() {
    return {
      codec: this.codec,
      quality: this.quality,
      concurrency: this.concurrency,
      transcodeTo: this.transcodeTo,
      zoom: this.zoom ?? this.options.zoom ?? 1,
      scale: this.scale ?? 1,
      hiDpi: (this.scale ?? 1) > 1,
      viewport: { width: this.viewportWidth ?? this.options.width, height: this.viewportHeight ?? this.options.height },
      screencasting: this.screencasting === true,
    }
  }

  async handle(payload) {
    if (this.ws === null) return
    const s = this.sessionId
    const echo = ['codec', 'quality', 'concurrency', 'transcode', 'size', 'scale'].includes(payload.op)
    switch (payload.op) {
      case 'nav': await this.navigate(String(payload.url ?? '')); break
      case 'back': await this.call('Runtime.evaluate', { expression: 'history.back()' }, s); break
      case 'forward': await this.call('Runtime.evaluate', { expression: 'history.forward()' }, s); break
      case 'reload': await this.call('Page.reload', {}, s); break
      case 'size':
        this.options.width = Math.max(320, Number(payload.width) || 1280)
        this.options.height = Math.max(200, Number(payload.height) || 800)
        await this.applyViewport()
        break
      case 'zoom': await this.setZoom(payload.zoom); break
      case 'transcode':
        if (payload.transcodeTo === 'none' || payload.transcodeTo === 'webp' || payload.transcodeTo === 'jpeg') {
          this.transcodeTo = payload.transcodeTo
        }
        if (typeof payload.losslessWebp === 'boolean') this.losslessWebp = payload.losslessWebp
        this.stats?.reset?.()
        await this.restartScreencast()
        break
      case 'bitrate':
        this.bitrateTarget = Math.round(clampNumber(payload.bitrate, 0, 20000, 0))
        break
      case 'concurrency':
        this.concurrency = Math.round(clampNumber(payload.concurrency, 0, 20, 4))
        break
      case 'codec':
        if (payload.codec === 'jpeg' || payload.codec === 'png' || payload.codec === 'webp') {
          this.codec = payload.codec
          this.lossless = this.codec === 'png'
          this.stats?.reset?.()
        }
        await this.restartScreencast()
        break
      case 'fps':
        this.fps = Math.round(clampNumber(payload.fps, 0, 120, 0))
        await this.restartScreencast()
        break
      case 'quality':
        this.quality = Math.round(clampNumber(payload.quality, 1, 100, 85))
        await this.restartScreencast()
        break
      case 'scale':
        // Supersampling follows the panel's devicePixelRatio (1 on a normal
        // screen, 2 on HiDPI), so a Retina canvas is not upscaled from 1x.
        this.scale = Math.min(2, Math.max(1, Number(payload.scale) || 1))
        await this.applyViewport()
        break
      case 'mouse':
        await this.call('Input.dispatchMouseEvent', {
          type: payload.type, x: payload.x, y: payload.y, button: payload.button ?? 'none',
          buttons: payload.buttons ?? 0, clickCount: payload.clickCount ?? 0,
        }, s)
        break
      case 'wheel':
        await this.call('Input.dispatchMouseEvent', {
          type: 'mouseWheel', x: payload.x, y: payload.y, deltaX: payload.deltaX ?? 0, deltaY: payload.deltaY ?? 0,
        }, s)
        break
      case 'key': await this.call('Input.dispatchKeyEvent', payload.event, s); break
      case 'text': await this.call('Input.insertText', { text: String(payload.text ?? '') }, s); break
      default: break
    }
    // 配置类操作回显后端真实生效值，面板据此判断有没有同步成功（不做任何猜测）。
    if (echo) this.send({ op: 'applied', config: this.appliedConfig() })
  }

  close(reason = 'closed') {
    if (this.closed) return
    this.closed = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    if (this.frameTimer !== undefined) { clearInterval(this.frameTimer); this.frameTimer = undefined }
    if (this.bitrateTimer !== undefined) { clearInterval(this.bitrateTimer); this.bitrateTimer = undefined }
    try { if (this.screencasting) this.call('Page.stopScreencast', {}, this.sessionId).catch(() => {}) } catch (error) { /* gone */ }
    // 关掉这个会话对应的浏览器标签页，否则每次重连/重新打开都在浏览器里留一个
    // 孤儿 tab（点十几次「打开」就堆十几个页面，内存越吃越多）。
    if (this.targetId !== undefined) {
      try {
        this.ws?.send(JSON.stringify({ id: this.nextId++, method: 'Target.closeTarget', params: { targetId: this.targetId } }))
      } catch (error) { /* socket already gone */ }
      this.targetId = undefined
    }
    for (const entry of this.pending.values()) entry.reject(new Error(`session closed: ${reason}`))
    this.pending.clear()
    try { this.ws?.close() } catch (error) { /* gone */ }
    console.log(LOG, `session closed (${reason})`)
  }
}


/**
 * 让 AI 能操作这个浏览器：一组工具直接驱动同一个 CDP 页面。
 * 面板开着时优先复用它的会话（用户能立刻看到结果）；没面板时临时建一个 target。
 */
function registerAgentTools(ctx, deps) {
  const tools = ctx.get('tools')
  if (tools === undefined) return
  const { ensureRunning, sessionNow, sessionList, withPage, probeNow } = deps

  const text = (value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]
  const targetParam = { type: 'string', description: '要操作哪个面板：面板编号（p1/p2…）或网址片段；不传就用最近活跃的那个' }

  ctx.effect(() => tools.register({
    name: 'browser_navigate',
    description: '在右侧栏当前打开的浏览器里打开一个网址（面板必须已经打开；不会在后台偷偷开浏览器）。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要打开的网址，可省略 https://' },
        target: targetParam,
      },
      required: ['url'],
    },
    output: {
      schema: { type: 'object' },
      render: (args, value) => text(value),
    },
    async execute(args) {
      const raw = String(args?.url ?? '').trim()
      if (raw.length === 0) throw new Error('url 不能为空')
      const url = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`
      // 只用「当前打开的面板」：没有面板就明确报错，不在后台偷偷开一个看不见的浏览器。
      const session = requireSession(args?.target)
      await session.navigate(url)
      session.currentUrl = url
      return { ok: true, panel: session.panelId, url }
    },
  }), 'browser: tool navigate')

  ctx.effect(() => tools.register({
    name: 'browser_page',
    description: '查看或控制内嵌浏览器当前页面：action=status 返回地址/标题/配置；back/forward/reload 执行导航操作。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'back', 'forward', 'reload'], description: '要做什么' },
      },
      required: ['action'],
    },
    output: { schema: { type: 'object' }, render: (args, value) => text(value) },
    async execute(args) {
      const action = String(args?.action ?? 'status')
      if (action === 'status') {
        const probe = await probeNow()
        const panels = await Promise.all(sessionList().map(async (item) => {
          let title = ''
          try {
            const value = await item.call('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, item.sessionId)
            title = String(value?.result?.value ?? '')
          } catch (error) { /* 页面可能正在导航 */ }
          return {
            id: item.panelId,
            url: item.currentUrl,
            title,
            viewport: { width: item.viewportWidth, height: item.viewportHeight },
            codec: item.codec,
            quality: item.quality,
            concurrency: item.concurrency,
            active: item.lastActiveAt,
          }
        }))
        return { reachable: probe.reachable, browser: probe.browser, cdpUrl: probe.url, panels }
      }
      const session = requireSession(args?.target)
      if (action === 'back') await session.handle({ op: 'back' })
      if (action === 'forward') await session.handle({ op: 'forward' })
      if (action === 'reload') await session.handle({ op: 'reload' })
      return { ok: true, action }
    },
  }), 'browser: tool page')

  // 真正在「你看得见的那个面板」里操作：点击、输入、读页面、截图。
  const describePanels = () => sessionList().map((item) => ({ id: item.panelId, url: item.currentUrl }))
  const requireSession = (target) => {
    const session = sessionNow(target)
    if (session === null) {
      const list = describePanels()
      const suffix = list.length === 0
        ? '右侧栏现在没有打开的「网页浏览器」标签，先让它打开再操作'
        : `找不到面板 ${String(target)}；现有面板：${list.map((item) => `${item.id}=${item.url}`).join('，')}`
      throw new Error(suffix)
    }
    session.lastActiveAt = Date.now()
    return session
  }
  const evaluate = async (session, expression) => {
    const result = await session.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session.sessionId)
    if (result?.exceptionDetails !== undefined) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? '页面脚本出错')
    }
    return result?.result?.value
  }

  ctx.effect(() => tools.register({
    name: 'browser_click',
    description: '在当前打开的浏览器页面里点击。优先传 selector（CSS 选择器，点元素中心）；没有选择器时传 x/y（页面像素坐标）。',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS 选择器，例如 #search-input、a[href*=video]' },
        x: { type: 'number', description: '没有 selector 时用的页面 X 坐标' },
        y: { type: 'number', description: '没有 selector 时用的页面 Y 坐标' },
target: targetParam,
      },
    },
    output: { schema: { type: 'object' }, render: (args, value) => text(value) },
    async execute(args) {
      const session = requireSession(args?.target)
      let point = null
      if (typeof args?.selector === 'string' && args.selector.length > 0) {
        point = await evaluate(session, `(() => {
          const el = document.querySelector(${JSON.stringify(args.selector)});
          if (el === null) return null;
          el.scrollIntoView({ block: 'center' });
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), tag: el.tagName, text: (el.textContent || '').trim().slice(0, 60) };
        })()`)
        if (point === null) throw new Error(`页面上找不到元素：${args.selector}`)
      } else if (Number.isFinite(args?.x) && Number.isFinite(args?.y)) {
        point = { x: Math.round(args.x), y: Math.round(args.y) }
      } else {
        throw new Error('需要 selector 或 x/y')
      }
      await session.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 }, session.sessionId)
      await session.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 }, session.sessionId)
      return { ok: true, clicked: point }
    },
  }), 'browser: tool click')

  ctx.effect(() => tools.register({
    name: 'browser_type',
    description: '在当前打开的浏览器页面里输入文字。先点中的输入框（可用 selector 指定），输入后可选按 Enter。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要输入的文字' },
        selector: { type: 'string', description: '先点击这个输入框（CSS 选择器）' },
        submit: { type: 'boolean', description: '输入后按回车' },
target: targetParam,
      },
      required: ['text'],
    },
    output: { schema: { type: 'object' }, render: (args, value) => text(value) },
    async execute(args) {
      const session = requireSession(args?.target)
      if (typeof args?.selector === 'string' && args.selector.length > 0) {
        const point = await evaluate(session, `(() => {
          const el = document.querySelector(${JSON.stringify(args.selector)});
          if (el === null) return null;
          el.focus();
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`)
        if (point === null) throw new Error(`页面上找不到元素：${args.selector}`)
        await session.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 }, session.sessionId)
        await session.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 }, session.sessionId)
      }
      await session.call('Input.insertText', { text: String(args.text ?? '') }, session.sessionId)
      if (args?.submit === true) {
        for (const type of ['keyDown', 'keyUp']) {
          await session.call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, session.sessionId)
        }
      }
      return { ok: true, typed: String(args.text ?? ''), submitted: args?.submit === true }
    },
  }), 'browser: tool type')

  ctx.effect(() => tools.register({
    name: 'browser_read',
    description: '读取当前页面：地址、标题、可见文本（可截取前 N 字），以及可选的元素属性/文本。',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: '只读这个元素（CSS 选择器）；不传则读整页可见文本' },
        limit: { type: 'number', description: '最多返回多少字符，默认 4000' },
target: targetParam,
      },
    },
    output: { schema: { type: 'object' }, render: (args, value) => text(value) },
    async execute(args) {
      const session = requireSession(args?.target)
      const limit = Number.isFinite(args?.limit) ? Math.max(200, Math.min(20000, Math.round(args.limit))) : 4000
      const value = await evaluate(session, `(() => {
        const sel = ${JSON.stringify(typeof args?.selector === 'string' ? args.selector : '')};
        const el = sel.length > 0 ? document.querySelector(sel) : document.body;
        if (el === null) return { missing: sel };
        const textValue = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : (el.innerText || el.textContent || '');
        return { url: location.href, title: document.title, found: true, text: textValue.replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, ${limit}) };
      })()`)
      if (value !== null && value !== undefined && value.missing !== undefined) throw new Error(`页面上找不到元素：${value.missing}`)
      return value
    },
  }), 'browser: tool read')

  ctx.effect(() => tools.register({
    name: 'browser_screenshot',
    description: '截取当前页面，保存成 PNG 文件并返回路径（配合 read_image 就能真正看到页面）。',
    parameters: {
      type: 'object',
      properties: {
        fullPage: { type: 'boolean', description: 'true = 整页长图（默认 false，只截可视区）' },
      },
    },
    output: { schema: { type: 'object' }, render: (args, value) => text(value) },
    async execute(args) {
      const session = requireSession(args?.target)
      const shot = await session.call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: args?.fullPage === true }, session.sessionId)
      const path = join(tmpdir(), `dsh-browser-shot-${Date.now()}.png`)
      writeFileSync(path, Buffer.from(shot.data, 'base64'))
      const url = await evaluate(session, 'location.href').catch(() => '')
      return { ok: true, path, url, hint: '用 read_image 打开这个路径即可看到页面' }
    },
  }), 'browser: tool screenshot')

}

export function apply(ctx) {
  let settings = normalizeSettings({})
  const loaded = loadSettings().then((value) => { settings = value; return value }).catch(() => {})
  const stats = createStats()
  // 声音只发给「当前可见且在收听」的那个面板（先声明，音频帮手回调里会用到）。
  let audioOwner

  // 虚拟声卡：Chrome 把混音后的 PCM（48kHz 立体声 s16le，192KB/s）写进 FIFO；
  // 一个很小的 python 帮手按实时速率读出（同时把 FIFO 缩到 8KB 降低延迟），
  // Host 再把二进制 PCM 帧广播给面板，面板 AudioWorklet 播放。仅 Linux 提供。
  const audioFifo = join(tmpdir(), `dsh-browser-audio-${process.pid}.fifo`)
  const audioConf = join(tmpdir(), `dsh-browser-asound-${process.pid}.conf`)
  const audioPy = join(tmpdir(), `dsh-browser-audio-${process.pid}.py`)
  let audioHelper
  /** 音频帮手可重启（改音频质量时用它，不必重启浏览器）。 */
  let restartAudioHelper
  if (process.platform === 'linux') {
    try { unlinkSync(audioFifo) } catch (error) { /* absent */ }
    try { execFileSync('mkfifo', [audioFifo], { stdio: 'ignore' }) } catch (error) { console.error(LOG, 'mkfifo failed:', error?.message ?? error) }
    const conf = `</usr/share/alsa/alsa.conf>\npcm.!default {\n  type file\n  slave.pcm "null"\n  file "${audioFifo}"\n  format "raw"\n}\n`
    try { writeFileSync(audioConf, conf) } catch (error) { console.error(LOG, 'write asound config failed:', error?.message ?? error) }
    const py = `import os, fcntl, sys, time, array
fifo = sys.argv[1]
mode = sys.argv[2] if len(sys.argv) > 2 else 'high'
try:
    import numpy as np
except Exception:
    np = None
rate = 192000  # 读入固定 48kHz 立体声 s16le = 192KB/s
fd = os.open(fifo, os.O_RDWR | os.O_NONBLOCK)
try:
    fcntl.fcntl(fd, 1031, 8192)  # F_SETPIPE_SZ：FIFO 缓冲 8KB≈43ms，减少音频延迟
except Exception:
    pass
out = sys.stdout.buffer
t0 = time.monotonic()
sent = 0
while True:
    due = int((time.monotonic() - t0) * rate) - sent
    if due < 512:
        time.sleep(0.005)
        continue
    n = min(due, 4096) & ~1  # 只读偶数个字节，保证 s16le 采样对齐
    if n < 2:
        time.sleep(0.005)
        continue
    try:
        data = os.read(fd, n)
    except BlockingIOError:
        t0 = time.monotonic()
        sent = 0
        time.sleep(0.005)
        continue
    if not data:
        t0 = time.monotonic()
        sent = 0
        time.sleep(0.005)
        continue
    if mode == 'low':
        # 低质量：降混成单声道（96KB/s，省一半带宽），前端按 1 声道播放。
        if np is not None:
            a = np.frombuffer(data, dtype='<i2')
            if len(a) % 2:
                a = a[:-1]
            m = ((a[0::2].astype(np.int32) + a[1::2].astype(np.int32)) // 2).astype('<i2')
            out.write(m.tobytes())
        else:
            a = array.array('h')
            a.frombytes(data[:len(data) & ~3])
            n = len(a) - (len(a) % 2)
            out.write(array.array('h', [(a[i] + a[i + 1]) // 2 for i in range(0, n, 2)]).tobytes())
    else:
        out.write(data)
    out.flush()
    sent += len(data)
`
    try { writeFileSync(audioPy, py) } catch (error) { console.error(LOG, 'write audio helper failed:', error?.message ?? error) }
    const startAudioHelper = () => {
      if (audioHelper !== undefined) { try { audioHelper.kill('SIGKILL') } catch (error) { /* gone */ } audioHelper = undefined }
      try {
        audioHelper = spawn('python3', [audioPy, audioFifo, settings.audioQuality === 'low' ? 'low' : 'high'], { stdio: ['ignore', 'pipe', 'ignore'] })
        audioHelper.on('error', (error) => { console.error(LOG, 'audio helper failed:', error?.message ?? error) })
        audioHelper.stdout.on('data', (chunk) => {
          if (settings.audioOutput !== 'panel') return
          const owner = audioOwner
          if (owner === undefined || owner.readyState !== owner.OPEN || owner.__audio === false) return
          if (owner.bufferedAmount >= AUDIO_BACKLOG) return
          try { owner.send(chunk, { binary: true }) } catch (error) { /* 该面板刚断开 */ }
        })
      } catch (error) { console.error(LOG, 'spawn audio helper failed:', error?.message ?? error) }
    }
    startAudioHelper()
    restartAudioHelper = startAudioHelper
  }

  const headless = createHeadlessManager((message) => console.log(LOG, message), {
    getConfig: () => ({ output: settings.audioOutput, alsaConfig: audioHelper === undefined ? undefined : audioConf }),
  })
  // 默认关闭：插件启动不自带无头，用户点「打开」才启动；点「关闭」后也不再自动拉起。
  let browserClosed = true
  const panelSockets = new Set()
  // 活动会话：状态接口把当前会话的实时参数（画质/码率/并发）报给面板。
  const activeSessions = new Set()
  // 面板编号：p1、p2…… 工具可以用 target 精确指定操作哪个面板。
  let panelSeq = 0
  // 插件卸载时杀掉自己启动的无头浏览器与音频帮手，清理临时文件。
  ctx.effect(() => () => {
    headless.stop()
    if (audioHelper !== undefined) { try { audioHelper.kill('SIGKILL') } catch (error) { /* gone */ } }
    try { unlinkSync(audioFifo) } catch (error) { /* absent */ }
    try { unlinkSync(audioConf) } catch (error) { /* absent */ }
    try { unlinkSync(audioPy) } catch (error) { /* absent */ }
  }, 'browser: headless + audio lifecycle')

  ctx.inject(['webServer'], (host) => {
    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: '/dsh-browser/status',
      handler: async (req, res) => {
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        await loaded
        const probe = await probeCdp(settings.cdpUrl)
        sendJson(res, 200, {
          ok: true,
          cdpUrl: settings.cdpUrl,
          audioOutput: settings.audioOutput,
          audioQuality: settings.audioQuality,
          codec: settings.codec,
          transcodeTo: settings.transcodeTo,
          losslessWebp: settings.losslessWebp,
          bitrate: settings.bitrate,
          quality: settings.quality,
          zoom: settings.zoom,
          hiDpi: settings.hiDpi,
          concurrency: settings.concurrency,
          fps: settings.fps,
          reachable: probe.reachable,
          running: probe.reachable || headless.running(),
          closed: browserClosed,
          browser: probe.browser,
          protocol: probe.protocol,
          stats: stats.snapshot(),
          audio: {
            output: settings.audioOutput,
            quality: settings.audioQuality,
            streamerAlive: audioHelper !== undefined && audioHelper.exitCode === null,
            panelListening: audioOwner !== undefined,
            panels: panelSockets.size,
          },
          live: (() => {
            const session = [...activeSessions][0]
            if (session === undefined) return null
            return {
              codec: session.codec,
              transcodeTo: session.transcodeTo,
              losslessWebp: session.losslessWebp,
              quality: session.quality,
              concurrency: session.concurrency,
              bitrateTarget: session.bitrateTarget ?? 0,
            }
          })(),
          error: probe.error,
        })
      },
    }), 'browser: status')

    // Settings: the panel reads them on open and writes them back from the gear
    // button. Only these four fields exist; anything else is ignored.
    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: '/dsh-browser/settings',
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'POST') {
          res.writeHead(405, { allow: 'GET, POST' }); res.end(); return
        }
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        await loaded
        if (req.method === 'GET') { sendJson(res, 200, { ok: true, settings, devices: await listAudioDevices() }); return }

        const body = await readJsonBody(req)
        if (body === null) { sendJson(res, 400, { ok: false, error: 'invalid JSON body' }); return }
        const next = normalizeSettings({
          cdpUrl: body.cdpUrl === undefined ? settings.cdpUrl : body.cdpUrl,
          codec: body.codec === undefined ? settings.codec : body.codec,
          bitrate: body.bitrate === undefined ? settings.bitrate : body.bitrate,
          decode: body.decode === undefined ? settings.decode : body.decode,
          transcodeTo: body.transcodeTo === undefined ? settings.transcodeTo : body.transcodeTo,
          losslessWebp: body.losslessWebp === undefined ? settings.losslessWebp : body.losslessWebp,
          quality: body.quality === undefined ? settings.quality : body.quality,
          width: body.width === undefined ? settings.width : body.width,
          height: body.height === undefined ? settings.height : body.height,
          zoom: body.zoom === undefined ? settings.zoom : body.zoom,
          hiDpi: body.hiDpi === undefined ? settings.hiDpi : body.hiDpi,
          concurrency: body.concurrency === undefined ? settings.concurrency : body.concurrency,
          audioOutput: body.audioOutput === undefined ? settings.audioOutput : body.audioOutput,
          audioQuality: body.audioQuality === undefined ? settings.audioQuality : body.audioQuality,
          fps: body.fps === undefined ? settings.fps : body.fps,
        })
        const deviceChanged = next.audioOutput !== settings.audioOutput
        const qualityChanged = next.audioQuality !== settings.audioQuality
        try {
          await saveSettings(next)
          settings = next
          // 声道数变了只需重启音频帮手；声卡是 Chrome 启动参数，要重启无头才生效。
          let restarting = false
          if (qualityChanged && restartAudioHelper !== undefined) {
            try { restartAudioHelper() } catch (error) { console.error(LOG, 'audio helper restart failed:', error?.message ?? error) }
          }
          if (qualityChanged && audioOwner !== undefined) {
            const channels = next.audioQuality === 'low' ? 1 : 2
            try { audioOwner.send(JSON.stringify({ op: 'audio-format', channels, rate: 48000 })) } catch (error) { /* gone */ }
          }
          // 只有涉及「服务端真声卡」的切换才需要重启浏览器（那是启动参数）；
          // panel ⇄ none 只靠软件闸门就能生效，绝不重启（重启会把所有会话打断，看起来像卡死）。
          const touchesServerCard = (value) => typeof value === 'string' && value.startsWith('server:')
          const needRestart = deviceChanged && (touchesServerCard(next.audioOutput) || touchesServerCard(settings.audioOutput))
          if (needRestart && headless.running() && isLocalCdp(next.cdpUrl)) {
            restarting = true
            headless.restart(next.cdpUrl).catch((error) => console.error(LOG, 'audio restart failed:', error?.message ?? error))
          }
          sendJson(res, 200, { ok: true, settings, restarting })
        } catch (error) {
          console.error(LOG, 'write settings failed:', error?.message ?? error)
          sendJson(res, 500, { ok: false, error: 'cannot save the settings' })
        }
      },
    }), 'browser: settings route')

    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: '/dsh-browser/control',
      handler: async (req, res) => {
        if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        await loaded
        const body = await readJsonBody(req)
        const action = body !== null && typeof body.action === 'string' ? body.action : ''
        if (!['open', 'close', 'restart', 'clear', 'wipe'].includes(action)) {
          sendJson(res, 400, { ok: false, error: 'action 只能是 open / close / restart / clear / wipe' }); return
        }
        try {
          if (action === 'open') {
            browserClosed = false
            const pre = await probeCdp(settings.cdpUrl)
            const already = pre.reachable === true
            if (!already && isLocalCdp(settings.cdpUrl)) await headless.ensure(settings.cdpUrl)
            const probe = await probeCdp(settings.cdpUrl)
            sendJson(res, 200, { ok: true, action, already, reachable: probe.reachable, browser: probe.browser, note: probe.reachable ? (already ? '浏览器已在运行' : '') : (isLocalCdp(settings.cdpUrl) ? '本地无头未能启动' : 'CDP 不可达：远程浏览器要在那台机器上启动（CDP 无法远程开机）') })
            return
          }
          if (action === 'close') {
            const local = isLocalCdp(settings.cdpUrl)
            browserClosed = true
            // 断开所有面板连接，避免它们继续显示画面/自动重连。
            for (const socket of panelSockets) { try { socket.close(1000, 'browser closed') } catch (error) { /* gone */ } }
            if (local) {
              headless.stop()
              const probe = await probeCdp(settings.cdpUrl)
              sendJson(res, 200, { ok: true, action, local, reachable: probe.reachable, note: '本地浏览器已关闭' })
              return
            }
            let note = '已让远程浏览器退出'
            let closedRemote = false
            try { closedRemote = await closeBrowserAt(settings.cdpUrl) } catch (error) {
              note = `远程浏览器关不掉：${error?.message ?? error}`
            }
            const probe = await probeCdp(settings.cdpUrl)
            sendJson(res, 200, { ok: true, action, local, closedRemote, reachable: probe.reachable, note })
            return
          }
          if (action === 'wipe') {
            // 删整个 profile：登录态、cookie、localStorage、缓存全没了，等于初始状态。
            browserClosed = true
            for (const socket of panelSockets) { try { socket.close(1000, 'profile wiped') } catch (error) { /* gone */ } }
            const removed = await headless.wipeProfile()
            sendJson(res, 200, { ok: true, action, wiped: removed, note: removed ? '已清除所有数据（登录态/配置/缓存），浏览器回到初始状态' : '数据目录不存在，已是初始状态' })
            return
          }
          if (action === 'clear') {
            // 只清磁盘缓存（Cache / Code Cache / GPU Cache 等），不碰 cookie / 登录态 / localStorage。
            const removed = await headless.clearCache()
            sendJson(res, 200, { ok: true, action, cleared: removed, note: `已清理 ${removed} 个缓存目录` })
            return
          }
          // restart：只重启，不动缓存（缓存由「清理缓存」按钮单独清）。
          browserClosed = false
          if (!isLocalCdp(settings.cdpUrl)) {
            // 远程：CDP 没有「启动浏览器」的接口，只能先关掉，那台机器需自己再起。
            try { await closeBrowserAt(settings.cdpUrl) } catch (error) { /* 已经关了也没关系 */ }
            sendJson(res, 200, { ok: true, action, remote: true, reachable: false, note: '已关闭远程浏览器；CDP 无法远程启动，请在那台机器上重新启动后再点「重连」' })
            return
          }
          await headless.restart(settings.cdpUrl)
          const probe = await probeCdp(settings.cdpUrl)
          sendJson(res, 200, { ok: true, action, reachable: probe.reachable, browser: probe.browser })
          return
        } catch (error) {
          sendJson(res, 500, { ok: false, error: error?.message ?? String(error) })
        }
      },
    }), 'browser: control route')

    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: '/dsh-browser/restart',
      handler: async (req, res) => {
        if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        await loaded
        try {
          browserClosed = false
          await headless.restart(settings.cdpUrl)
          const probe = await probeCdp(settings.cdpUrl)
          sendJson(res, 200, { ok: true, reachable: probe.reachable, browser: probe.browser })
        } catch (error) {
          sendJson(res, 500, { ok: false, error: error?.message ?? String(error) })
        }
      },
    }), 'browser: restart route')

    host.effect(() => host.webServer.registerUpgrade({
      path: WS_PATH,
      auth: 'required',
      handler: async (req, socket, head) => {
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { socket.destroy(); return }
        await loaded
        // 本地 CDP 地址没响应时，先把内置无头浏览器拉起来（远程地址不动）。
        // 用户点过「关闭浏览器」后不再自动拉起，直到点「打开」/「重启」。
        if (isLocalCdp(settings.cdpUrl) && browserClosed === false) {
          try { await headless.ensure(settings.cdpUrl) } catch (error) {
            console.error(LOG, 'headless launch failed:', error?.message ?? error)
          }
        }
        const wss = new WebSocketServer({ noServer: true })
        wss.handleUpgrade(req, socket, head, (ws) => {
          let session = null
          panelSockets.add(ws)
          headless.watch()
          ws.on('message', async (raw) => {
            let payload
            try { payload = JSON.parse(raw.toString()) } catch { return }
            // 面板申明自己是否可见/在收听：只有最后一个说「在听」的面板能收到音频。
            if (payload.op === 'audio') {
              const enabled = payload.enabled !== false
              ws.__audio = enabled
              if (enabled) {
                audioOwner = ws
                // 先告诉面板 PCM 的声道数，它据此建立 AudioWorklet 播放。
                const channels = settings.audioQuality === 'low' ? 1 : 2
                try { ws.send(JSON.stringify({ op: 'audio-format', channels, rate: 48000 })) } catch (error) { /* gone */ }
              } else if (audioOwner === ws) audioOwner = undefined
              return
            }
            // `ping` is answered here, outside the CDP session: it measures the
            // panel <-> host leg only, which is what the status bar shows.
            if (payload.op === 'ping') {
              if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ op: 'pong', t: payload.t }))
              return
            }
            try {
              if (payload.op === 'connect') {
                session?.close('replaced')
                session = new CdpSession(ws, settings.cdpUrl, {
                  panelId: `p${++panelSeq}`,
                  url: payload.url ?? 'about:blank',
                  lastUrl: settings.lastUrl,
                  onNavigate: (url) => {
                    // 只记 http(s)，并做节流：同一次导航只写一次盘。
                    if (settings.lastUrl === url) return
                    settings.lastUrl = url
                    saveSettings(settings).catch(() => {})
                  },
                  width: payload.width ?? settings.width,
                  height: payload.height ?? settings.height,
                  codec: payload.codec ?? settings.codec,
                  transcodeTo: payload.transcodeTo ?? settings.transcodeTo,
                  losslessWebp: payload.losslessWebp ?? settings.losslessWebp,
                  bitrate: payload.bitrate ?? settings.bitrate,
                  quality: payload.quality ?? settings.quality,
                  zoom: payload.zoom ?? settings.zoom,
                  concurrency: payload.concurrency ?? settings.concurrency,
                  fps: payload.fps ?? settings.fps,
                  scale: settings.hiDpi === true ? 2 : 1,
                }, stats)
                await session.start()
                activeSessions.add(session)
                return
              }
              await session?.handle(payload)
            } catch (error) {
              console.error(LOG, 'op failed:', payload?.op, error?.message ?? error)
              if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ op: 'error', message: error?.message ?? String(error) }))
            }
          })
          ws.on('close', () => { panelSockets.delete(ws); if (audioOwner === ws) audioOwner = undefined; if (session !== null) activeSessions.delete(session); session?.close('client closed'); headless.unwatch() })
          ws.on('error', () => { panelSockets.delete(ws); if (audioOwner === ws) audioOwner = undefined; if (session !== null) activeSessions.delete(session); session?.close('client error'); headless.unwatch() })
        })
      },
    }), 'browser: cdp relay')
  })

  // 把浏览器操作暴露成 agent 工具（没有 tools 服务时静默跳过）。
  registerAgentTools(ctx, {
    ensureRunning: async () => {
      browserClosed = false
      if (isLocalCdp(settings.cdpUrl)) await headless.ensure(settings.cdpUrl)
      const probe = await probeCdp(settings.cdpUrl)
      if (!probe.reachable) throw new Error(`浏览器没起来：${probe.error ?? '不可达'}`)
      return probe
    },
    sessionList: () => [...activeSessions].filter((session) => session.started === true),
    sessionNow: (target) => {
      const list = [...activeSessions].filter((session) => session.started === true)
      if (list.length === 0) return null
      if (target === undefined || target === null || target === '') {
        // 没指定就取最近活跃的那个（多数场景就是用户正在看的那个）。
        return list.reduce((a, b) => ((b.lastActiveAt ?? 0) >= (a.lastActiveAt ?? 0) ? b : a))
      }
      const key = String(target)
      return list.find((session) => session.panelId === key)
        ?? list.find((session) => (session.currentUrl ?? '').includes(key))
        ?? null
    },
    withPage: async (fn) => {
      const { wsUrl } = await resolveBrowserWs(settings.cdpUrl)
      const ws = new WebSocket(wsUrl, { perMessageDeflate: false })
      const pending = new Map()
      let nextId = 1
      const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
        const id = nextId++
        pending.set(id, { resolve, reject })
        ws.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }))
      })
      await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
      ws.on('message', (raw) => {
        let message
        try { message = JSON.parse(raw.toString()) } catch { return }
        const entry = pending.get(message.id)
        if (entry === undefined) return
        pending.delete(message.id)
        if (message.error !== undefined) entry.reject(new Error(message.error.message ?? 'CDP error'))
        else entry.resolve(message.result ?? {})
      })
      let targetId
      try {
        const created = await call('Target.createTarget', { url: 'about:blank' })
        targetId = created.targetId
        const attached = await call('Target.attachToTarget', { targetId, flatten: true })
        return await fn(call, attached.sessionId)
      } finally {
        if (targetId !== undefined) { try { await call('Target.closeTarget', { targetId }) } catch (error) { /* gone */ } }
        try { ws.close() } catch (error) { /* gone */ }
      }
    },
    probeNow: async () => ({ ...(await probeCdp(settings.cdpUrl)), url: settings.cdpUrl }),
  })

  console.log(LOG, 'ready')
}
