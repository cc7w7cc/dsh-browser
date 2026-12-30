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
import { readFile, writeFile, mkdir, access, readdir, rm, stat as statFile, unlink } from 'node:fs/promises'
import { writeFileSync, unlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, execFile, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'

let sharpLib
/** 惰性加载 sharp（中转压缩用）；没装就退化成直传，不影响其它功能。 */
async function getSharp() {
  if (sharpLib !== undefined) return sharpLib
  try {
    const mod = await import('sharp')
    sharpLib = mod.default ?? mod
  } catch (error) {
    logLine('error', 'sharp 不可用，中转压缩关闭:', error?.message ?? error)
    sharpLib = null
  }
  return sharpLib
}

export const name = 'browser'
export const inject = ['webServer']

const LOG = '[browser]'
/** 弹窗去重：同一标签 + 同一地址在 3 秒内只开一个新标签。 */
const POPUP_SEEN = new Set()
/** 全局限流：整个浏览器 2 秒内最多开 1 个弹窗标签（防止站点连环 window.open 刷出一堆）。 */
let POPUP_LAST_AT = 0
const POPUP_MIN_GAP_MS = 2000
/** 最近 300 条插件日志，供面板底部「日志」抽屉读取。 */
/**
 * CDP errors that mean "the page moved on", not "the plugin is broken":
 * a target closed under us, a screencast that is already running, a zoom script
 * the previous document owned. They still reject the call, they just do not
 * deserve an error line every time a page closes.
 */
function isBenignCdpError(message) {
  const text = String(message ?? '')
  return text.includes('Not attached to an active page')
    || text.includes('Screencast is already active')
    || text.includes('Script not found')
    || text.includes('Cannot find context')
    || text.includes('No target with given id')
    || text.includes('Target closed')
    || text.includes("wasn't found")
}

/**
 * Filename from a `Content-Disposition` header: `filename*` (RFC 5987) first, then
 * plain `filename`. Falls back to the URL's last path segment.
 */
/** 能在页面里直接渲染的类型；其余 + Document/Other 请求就当下载。 */
const RENDERABLE_MIME = /^(text\/html|application\/xhtml|image\/|text\/css|application\/javascript|text\/javascript|font\/|application\/font|application\/wasm|application\/json|text\/plain|text\/xml|application\/xml|video\/|audio\/)/i

/**
 * Whether one response is a download.
 *
 * `Content-Disposition: attachment` is the unambiguous signal, but plenty of sites
 * just answer `application/octet-stream` and let Chrome decide to download — that
 * is the case a user actually meets by clicking a 下载 button.
 */
function looksLikeDownload(response, requestType, disposition) {
  if (typeof disposition === 'string' && /attachment/i.test(disposition)) return true
  const mime = String(response?.mimeType ?? '')
  if (mime.length === 0) return false
  if (RENDERABLE_MIME.test(mime)) return false
  const type = String(requestType ?? '')
  return type === 'Document' || type === 'Other' || type === 'XHR' || type === 'Fetch'
}

function downloadNameOf(disposition, url) {
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(disposition)
  if (utf8 !== null) {
    try { return decodeURIComponent(utf8[1].trim().replace(/^"|"$/g, '')) } catch (error) { /* fall through */ }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition)
  if (plain !== null && plain[1].trim().length > 0) return plain[1].trim()
  try {
    const path = new URL(String(url ?? '')).pathname
    const last = path.split('/').filter((part) => part.length > 0).pop()
    if (last !== undefined) return decodeURIComponent(last)
  } catch (error) { /* not a URL */ }
  return 'download'
}

/** 下载：浏览器把文件写到这里，面板通过 /dsh-browser/download/<token> 取走。 */
const DOWNLOAD_DIR = join(tmpdir(), 'dsh-browser-downloads')
/** token → { path, name, at }：只保留最近 30 个。 */
const DOWNLOAD_TOKENS = new Map()

/** 会话编号：每个 CdpSession 一个，日志里用它区分是哪个标签产生的。 */
let SESSION_SEQ = 0
/**
 * 只写进程输出：日志面板（dsh-logs）抓的就是 stdout/stderr，插件不再自己存一份。
 */
function logLine(level, ...args) {
  // 只写进程输出：dsh-logs 抓的就是 stdout/stderr，插件不再自己存一份缓冲。
  // debug 默认不打印（良性噪音，免得把终端刷满）；需要时 DSH_BROWSER_DEBUG=1。
  if (level === 'debug' && process.env.DSH_BROWSER_DEBUG !== '1') return
  if (level === 'error') console.error(LOG, ...args)
  else console.log(LOG, ...args)
}

/** 最近 40 条弹窗事件，供 /dsh-browser/status 的 popups 字段读取（诊断用）。 */
const POPUP_LOG = []
function notePopup(entry) {
  POPUP_LOG.push({ at: new Date().toISOString(), ...entry })
  if (POPUP_LOG.length > 40) POPUP_LOG.shift()
}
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
    quality: Math.round(clampNumber(source.quality, 1, 100, 30)),
    // 目标码率（KB/s）：0 = 不限；>0 时按实测带宽自动调画质贴近目标。
    bitrate: Math.round(clampNumber(source.bitrate, 0, 20000, 0)),
    // 面板解码方式：auto = 优先 WebCodecs；bitmap = 只走 createImageBitmap。
    decode: source.decode === 'bitmap' ? 'bitmap' : 'auto',
    // Screenshot fallback concurrency. Measured on a CDP-over-SSH link: 4 → 55 fps,
    // 8 → 93, 16 → 113, 30 → 100. 16 is the sweet spot.
    // 截图回退的并发抓图数：并行抓，按「开始顺序」去乱序，帧率高且不闪。
    // 0 = 关闭截图回退（只靠 screencast）；1–20 = 并行截图数量。
    concurrency: Math.round(clampNumber(source.concurrency, 0, 20, 0)),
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
    if (error?.code !== 'ENOENT') logLine('error', 'settings read failed:', error?.message ?? error)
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
    // 会话编号：面板的日志抽屉是全局的，每条都带来源，多个标签才分得清。
    this.tag = `#${++SESSION_SEQ}`
    // 由弹窗打开的标签禁止再拦弹窗（防止 window.open 链条无限开标签）。
    this.allowPopup = options.allowPopup !== false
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
        const before = this.concurrency ?? 16
        // 只会往下降，绝不反过来把 1 抬成 2（之前的 Math.max(2, …) 就干过这事）。
        const next = Math.floor(before / 2)
        if (next >= 1 && next < before) {
          this.concurrency = next
          // 只在「第一次被压」时记一条，之后静默降（否则链路慢的时候每 2 秒刷一行）。
          if (!this.backpressureNoted) {
            this.backpressureNoted = true
            this.note('info', `链路跟不上：并发 ${before} → ${next}（继续下降不再记录）`)
          }
        } else if (!this.backpressureNoted) {
          this.backpressureNoted = true
          this.note('info', '链路跟不上：并发已经是 1，保持（不再记录）')
        }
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
    // 下载转发：靠 Network 域把响应体取回 Host，远程浏览器也能把文件交给面板。
    await this.call('Network.enable', { maxPostDataSize: 65536 }, this.sessionId).catch(() => {})
    // 下载：Chromium 默认在无头模式下静默丢弃下载，必须先允许并把目录定死。
    try {
      await mkdir(DOWNLOAD_DIR, { recursive: true })
      // 清掉上一次运行留下的残余文件（都是已经交付过的，或者失败的半成品）。
      await readdir(DOWNLOAD_DIR)
        .then((names) => Promise.all(names.map((name) => unlink(join(DOWNLOAD_DIR, name)).catch(() => {}))))
        .catch(() => {})
      await this.call('Browser.setDownloadBehavior', {
        // 本机：允许写盘，用真实文件名（后面读完就删）。
        // 远程：直接拒绝——文件不留在那台机器，改由下面的 URL 转发交给用户浏览器。
        behavior: isLocalCdp(this.cdpUrl) ? 'allow' : 'deny',
        downloadPath: DOWNLOAD_DIR,
        eventsEnabled: true,
      })
    } catch (error) {
      // 老版本 CDP 只认 Page.setDownloadBehavior：退一步。
      await this.call('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DOWNLOAD_DIR }, this.sessionId).catch(() => {})
    }
    // 监听新出现的 page target：页面里 target=_blank / window.open 会在这里冒出来，
    // 面板据此在右侧栏再开一个浏览器标签（而不是点完什么都看不到）。
    await this.call('Target.setDiscoverTargets', { discover: true }).catch(() => {})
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
    const blank = wanted === '' || wanted === undefined || wanted === 'about:blank'
    // 新标签（面板带了 fresh）永远是空白页；只有「恢复上次页面」的标签才回落到 lastUrl。
    const target = blank ? (fallback !== '' ? fallback : 'about:blank') : wanted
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
      // 关闭过程中在飞的调用失败是正常的（screencast 的 ack/stop 会连着报），
      // 只有会话还活着时才算真错误。
      const message = String(error?.message ?? error)
      const closing = this.closed === true || message.includes('session closed') || message.includes('client closed')
      if (!closing) this.note(isBenignCdpError(message) ? 'debug' : 'error', `cdp ${method} failed:`, message)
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
    if (message.method === 'Network.requestWillBeSent') {
      const requestId = message.params?.requestId
      const url = message.params?.request?.url
      const type = message.params?.type
      // 页面自然加载的子资源：即便浏览器把它当文件下下来（有些站点用
      // octet-stream 发 JS），也不是用户点的下载，不该转发给面板。
      if (typeof url === 'string' && ['Script', 'Stylesheet', 'Image', 'Font', 'Media', 'Manifest', 'Ping', 'CSPViolationReport'].includes(String(type))) {
        this.subresourceUrls ??= new Map()
        this.subresourceUrls.set(url, Date.now())
        if (this.subresourceUrls.size > 500) {
          const oldest = this.subresourceUrls.keys().next().value
          if (oldest !== undefined) this.subresourceUrls.delete(oldest)
        }
      }
      if (typeof requestId === 'string') {
        this.requestTypes ??= new Map()
        this.requestTypes.set(requestId, message.params?.type)
        if (this.requestTypes.size > 200) {
          const oldest = this.requestTypes.keys().next().value
          if (oldest !== undefined) this.requestTypes.delete(oldest)
        }
      }
      return
    }
    if (message.method === 'Network.responseReceived') {
      const requestId = message.params?.requestId
      const response = message.params?.response
      const headers = response?.headers ?? {}
      const disposition = Object.entries(headers)
        .find(([key]) => key.toLowerCase() === 'content-disposition')?.[1]
      const type = this.requestTypes?.get(requestId)
      if (typeof requestId === 'string' && looksLikeDownload(response, type, disposition)) {
        const name = downloadNameOf(typeof disposition === 'string' ? disposition : '', response?.url)
        this.markDownloadCandidate(requestId, name)
      }
      return
    }
    if (message.method === 'Network.loadingFinished') {
      const requestId = message.params?.requestId
      const candidate = this.downloadCandidates?.get(requestId)
      if (candidate !== undefined) {
        this.downloadCandidates.delete(requestId)
        void this.captureDownloadBody(requestId, candidate)
      }
      return
    }
    if (message.method === 'Network.loadingFailed') {
      this.downloadCandidates?.delete(message.params?.requestId)
      return
    }
    if (message.method === 'Browser.downloadWillBegin') {
      const guid = message.params?.guid
      const name = message.params?.suggestedFilename ?? 'download'
      const url = typeof message.params?.url === 'string' ? message.params.url : ''
      // 只转发「用户真的点了下载」的那些：页面自己加载的 JS/图片被浏览器
      // 当成文件下载时，不该弹到用户下载列表里。
      const seenAt = this.subresourceUrls?.get(url) ?? 0
      const isSubresource = seenAt > 0 && Date.now() - seenAt < 30_000
      this.forwardedUrls ??= new Map()
      const forwardedAt = this.forwardedUrls.get(url) ?? 0
      const duplicate = Date.now() - forwardedAt < 10_000
      if (/^https?:/i.test(url) && !isSubresource && !duplicate) {
        this.forwardedUrls.set(url, Date.now())
        if (this.forwardedUrls.size > 100) {
          const oldest = this.forwardedUrls.keys().next().value
          if (oldest !== undefined) this.forwardedUrls.delete(oldest)
        }
        // 统一走 Host 代理：不依赖 CORS、也不用在远程机器上落盘。
        this.send({ op: 'download-url', url, name })
        this.note('info', `下载转发：${name}`)
      } else if (isSubresource) {
        this.note('debug', `忽略页面子资源下载：${name}`)
      }
      if (typeof guid === 'string') {
        this.downloads ??= new Map()
        this.downloads.set(guid, { name, url })
      }
      return
    }
    if (message.method === 'Browser.downloadProgress') {
      const params = message.params ?? {}
      if (params.state === 'completed') void this.finishDownload(params.guid)
      if (params.state === 'canceled') this.downloads?.delete(params.guid)
      return
    }
    if (message.method === 'Target.targetCreated' || message.method === 'Target.targetInfoChanged') {
      const info = message.params?.targetInfo
      // 只处理「本会话这一页自己弹出的窗口」：openerId 必须是我。
      // 否则每个标签都会看到别人新建的 target，一次点击就弹出 N 个标签。
      if (
        info !== undefined && info !== null
        && info.type === 'page'
        && info.targetId !== this.targetId
        && info.openerId === this.targetId
      ) {
        const url = typeof info.url === 'string' ? info.url : ''
        // 诊断：能看出一次点击到底产生了几次事件、是同一个 target 还是链条。
        notePopup({ method: message.method, targetId: info.targetId, openerId: info.openerId ?? null, url, allowed: this.allowPopup !== false, from: this.panelSeq ?? null })
        this.seenTargets ??= new Set()
        if (!this.seenTargets.has(info.targetId) && /^https?:/i.test(url) && this.allowPopup !== false) {
          this.seenTargets.add(info.targetId)
          // 全局去重：同一个地址 + 同一时刻只开一个标签。
          const key = `${this.targetId}|${url}`
          const now = Date.now()
          if (!POPUP_SEEN.has(key) && now - POPUP_LAST_AT >= POPUP_MIN_GAP_MS) {
            POPUP_SEEN.add(key)
            POPUP_LAST_AT = now
            notePopup({ opened: url, key })
            setTimeout(() => POPUP_SEEN.delete(key), 3000).unref?.()
            this.send({ op: 'popup', url })
          }
          // CDP 自己开的那个窗口要关掉，否则会在后台堆孤儿页。
          this.call('Target.closeTarget', { targetId: info.targetId }).catch(() => {})
        }
      }
      return
    }
    if (message.method === 'Page.frameNavigated' && message.params?.frame?.parentId === undefined) {
      const url = message.params.frame.url
      this.send({ op: 'meta', url })
      // 记住最后停留的页面，面板下次打开直接回到这里（而不是 about:blank）。
      if (typeof url === 'string' && /^https?:/i.test(url) && typeof this.onNavigate === 'function') {
        this.onNavigate(url)
      }
      return
    }
    if (message.method === 'Page.screencastFrame') {
      // 记录推流帧时间：截图兜底据此判断"推流是不是还活着"。
      this.screencastTimes ??= []
      this.screencastTimes.push(Date.now())
      if (this.screencastTimes.length > 64) this.screencastTimes.shift()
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
          this.note('error', 'transcode failed:', error?.message ?? error)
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
      const message = String(error?.message ?? error)
      // Chromium 说已经在推流了：状态对齐，别当成失败。
      if (message.includes('Screencast is already active')) { this.screencasting = true; return }
      this.note(isBenignCdpError(message) ? 'debug' : 'error', 'startScreencast failed:', message)
    }
  }

  /**
   * `Page.startScreencast` only produces frames for a *visible* tab: switch to
   * another tab in the remote browser (or minimise its window) and the stream
   * stops dead, leaving a frozen picture. `Page.captureScreenshot` works
   * regardless of visibility, so fall back to polling it whenever the stream has
   * been quiet for a while — and step aside the moment frames resume.
   */
  /**
   * Whether the screencast is still delivering frames at a usable rate.
   *
   * The screenshot fallback exists for pages whose screencast stalls (backgrounded
   * tab, heavy video). While frames keep arriving it must stay off, otherwise both
   * paths push the same picture and the link carries every frame twice.
   */
  screencastHealthy() {
    const slots = this.screencastTimes
    if (slots === undefined || slots.length === 0) return false
    const now = Date.now()
    let recent = 0
    for (let index = slots.length - 1; index >= 0; index--) {
      if (now - slots[index] > 1000) break
      recent += 1
    }
    return recent >= 8
  }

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
        // 推流正常时不做截图兜底：两条通道同时送帧等于把带宽翻倍（同一个画面送到两次）。
        if (this.screencastHealthy()) return
        if ((this.shotInFlight ?? 0) >= (this.concurrency ?? 4)) return
        this.shotInFlight = (this.shotInFlight ?? 0) + 1
        void capture().finally(() => { this.shotInFlight = Math.max(0, (this.shotInFlight ?? 1) - 1) })
      } catch (error) {
        const message = String(error?.message ?? error)
        this.note(isBenignCdpError(message) ? 'debug' : 'error', 'frame fallback tick failed:', message)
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
        this.note('info', `bitrate target ${target}KB/s, actual ${actual}KB/s → quality ${next}`)
        void this.restartScreencast()
      } catch (error) {
        this.note('error', 'bitrate control failed:', error?.message ?? error)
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
      const message = String(error?.message ?? error)
      if (message.includes('Screencast is already active')) { this.screencasting = true; return }
      this.note(isBenignCdpError(message) ? 'debug' : 'error', 'restartScreencast failed:', message)
    }
  }

  /**
   * Send an input event on the page session, recovering from a stale session.
   *
   * After a page crash or a target swap Chromium answers "'Input.…' wasn't found"
   * for the old session id: the event is dropped and every click silently does
   * nothing. Reattaching once turns that into a delivered click.
   */
  async dispatchInput(method, params) {
    if (this.sessionId === undefined) return
    try {
      await this.call(method, params, this.sessionId)
    } catch (error) {
      const message = String(error?.message ?? error)
      if (!message.includes("wasn't found") && !message.includes('Not attached')) throw error
      const restored = await this.reattach().catch(() => false)
      if (restored !== true) return
      await this.call(method, params, this.sessionId)
    }
  }

  /** 记住一个「响应头说这是附件」的请求，等它结束后把响应体取回来。 */
  markDownloadCandidate(requestId, name) {
    this.downloadCandidates ??= new Map()
    this.downloadCandidates.set(requestId, { name })
    // 只留最近的 20 个，避免异常流量把内存占满。
    if (this.downloadCandidates.size > 20) {
      const oldest = this.downloadCandidates.keys().next().value
      if (oldest !== undefined) this.downloadCandidates.delete(oldest)
    }
  }

  /** 把响应体取回来（base64 走 CDP），再交给面板。远程浏览器同样有效。 */
  async captureDownloadBody(requestId, candidate) {
    try {
      const body = await this.call('Network.getResponseBody', { requestId }, this.sessionId)
      if (body === undefined || body === null || typeof body.body !== 'string') return
      const buffer = body.base64Encoded === true
        ? Buffer.from(body.body, 'base64')
        : Buffer.from(body.body, 'utf8')
      if (buffer.length === 0) return
      await this.deliverDownload(candidate.name, buffer)
    } catch (error) {
      // 响应体已被 Chromium 回收，或这次不是真下载：安静跳过（本地下载事件还会补一条）。
      this.note('debug', 'download body capture failed:', error?.message ?? error)
    }
  }

  /** 把一份文件交给面板：写进下载目录，发 token，面板点一下就保存。 */
  async deliverDownload(name, buffer) {
    try {
      await mkdir(DOWNLOAD_DIR, { recursive: true })
      const token = randomBytes(8).toString('hex')
      const path = join(DOWNLOAD_DIR, token)
      await writeFile(path, buffer)
      DOWNLOAD_TOKENS.set(token, { path, name, at: Date.now() })
      if (DOWNLOAD_TOKENS.size > 30) {
        const oldest = [...DOWNLOAD_TOKENS].sort((a, b) => a[1].at - b[1].at)[0]
        if (oldest !== undefined) {
          DOWNLOAD_TOKENS.delete(oldest[0])
          await unlink(oldest[1].path).catch(() => {})
        }
      }
      this.send({ op: 'download', name, token, size: buffer.length })
      this.note('info', `下载已转发：${name}（${Math.round(buffer.length / 1024)}KB）`)
    } catch (error) {
      this.note('error', '下载转发失败:', error?.message ?? error)
    }
  }

  /**
   * A download finished inside the browser. When that browser is local we can read
   * the file and hand it to the panel; when it is remote the bytes live on the
   * other machine and the panel can only be told where they are.
   */
  async finishDownload(guid) {
    const entry = this.downloads?.get(guid)
    const name = entry?.name ?? 'download'
    this.downloads?.delete(guid)
    // 远程浏览器：URL 已经在 downloadWillBegin 里交给面板的浏览器了，
    // 这里不再尝试读那台机器的磁盘（读不到）。
    if (!isLocalCdp(this.cdpUrl)) return
    const source = join(DOWNLOAD_DIR, guid)
    try {
      const info = await statFile(source).catch(() => null)
      if (info === null || info.size === 0) { this.note('debug', `下载文件为空，跳过：${name}`); return }
      // 子资源误下载：删掉，不打扰用户。
      const seenAt = this.subresourceUrls?.get(entry?.url ?? '') ?? 0
      if (seenAt > 0 && Date.now() - seenAt < 30_000) {
        await unlink(source).catch(() => {})
        this.note('debug', `忽略页面子资源下载（本机）：${name}`)
        return
      }
      const buffer = await readFile(source)
      await this.deliverDownload(name, buffer)
      // 已经交付给面板了，本机这份立刻删掉，别在 /tmp 里越堆越多。
      await unlink(source).catch(() => {})
    } catch (error) {
      this.note('error', '下载处理失败:', error?.message ?? error)
    }
  }

  async navigate(url) {
    const raw = String(url ?? '').trim()
    // 空地址和没有协议头的地址都会让 CDP 报 "Cannot navigate to invalid URL"。
    const target = raw.length === 0
      ? 'about:blank'
      : (/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`)
    if (!this.started) { this.options.url = target; return }
    await this.call('Page.navigate', { url: target }, this.sessionId)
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
        await this.dispatchInput('Input.dispatchMouseEvent', {
          type: payload.type, x: payload.x, y: payload.y, button: payload.button ?? 'none',
          buttons: payload.buttons ?? 0, clickCount: payload.clickCount ?? 0,
        })
        break
      case 'wheel':
        await this.dispatchInput('Input.dispatchMouseEvent', {
          type: 'mouseWheel', x: payload.x, y: payload.y, deltaX: payload.deltaX ?? 0, deltaY: payload.deltaY ?? 0,
        })
        break
      case 'key': await this.dispatchInput('Input.dispatchKeyEvent', payload.event); break
      case 'text': await this.dispatchInput('Input.insertText', { text: String(payload.text ?? '') }); break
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
    // 面板主动断开是最常见的情况，不该占日志；只有异常关闭才记一条。
    if (reason !== 'client closed' && reason !== 'client error') this.note('info', `session closed (${reason})`)
  }

  /** 写一条带会话标签的日志：抽屉里汇总所有标签，靠这个前缀分辨来源。 */
  note(level, ...args) {
    const text = args.map((item) => (typeof item === 'string' ? item : (item?.message ?? String(item)))).join(' ')
    logLine(level, `${this.tag} ${text}`)
  }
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
    try { execFileSync('mkfifo', [audioFifo], { stdio: 'ignore' }) } catch (error) { logLine('error', 'mkfifo failed:', error?.message ?? error) }
    const conf = `</usr/share/alsa/alsa.conf>\npcm.!default {\n  type file\n  slave.pcm "null"\n  file "${audioFifo}"\n  format "raw"\n}\n`
    try { writeFileSync(audioConf, conf) } catch (error) { logLine('error', 'write asound config failed:', error?.message ?? error) }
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
    try { writeFileSync(audioPy, py) } catch (error) { logLine('error', 'write audio helper failed:', error?.message ?? error) }
    const startAudioHelper = () => {
      if (audioHelper !== undefined) { try { audioHelper.kill('SIGKILL') } catch (error) { /* gone */ } audioHelper = undefined }
      try {
        audioHelper = spawn('python3', [audioPy, audioFifo, settings.audioQuality === 'low' ? 'low' : 'high'], { stdio: ['ignore', 'pipe', 'ignore'] })
        audioHelper.on('error', (error) => { logLine('error', 'audio helper failed:', error?.message ?? error) })
        audioHelper.stdout.on('data', (chunk) => {
          if (settings.audioOutput !== 'panel') return
          const owner = audioOwner
          if (owner === undefined || owner.readyState !== owner.OPEN || owner.__audio === false) return
          if (owner.bufferedAmount >= AUDIO_BACKLOG) return
          try { owner.send(chunk, { binary: true }) } catch (error) { /* 该面板刚断开 */ }
        })
      } catch (error) { logLine('error', 'spawn audio helper failed:', error?.message ?? error) }
    }
    startAudioHelper()
    restartAudioHelper = startAudioHelper
  }

  const headless = createHeadlessManager((message) => logLine('info', message), {
    getConfig: () => ({ output: settings.audioOutput, alsaConfig: audioHelper === undefined ? undefined : audioConf }),
  })
  // 默认关闭：插件启动不自带无头，用户点「打开」才启动；点「关闭」后也不再自动拉起。
  let browserClosed = true
  const panelSockets = new Set()
  // 活动会话：状态接口把当前会话的实时参数（画质/码率/并发）报给面板。
  const activeSessions = new Set()
  // 插件卸载时杀掉自己启动的无头浏览器与音频帮手，清理临时文件。
  ctx.effect(() => () => {
    headless.stop()
    if (audioHelper !== undefined) { try { audioHelper.kill('SIGKILL') } catch (error) { /* gone */ } }
    try { unlinkSync(audioFifo) } catch (error) { /* absent */ }
    try { unlinkSync(audioConf) } catch (error) { /* absent */ }
    try { unlinkSync(audioPy) } catch (error) { /* absent */ }
  }, 'browser: headless + audio lifecycle')

  ctx.inject(['webServer'], (host) => {
    // 远程浏览器下载的转发通道：Host 把 URL 取回来，以附件形式推给面板所在浏览器。
    // 这样不依赖 CORS，也不需要在远程机器上落盘。
    host.effect(() => host.webServer.register({
      kind: 'prefix',
      path: '/dsh-browser/proxy',
      handler: async (req, res) => {
        const fail = (status, message) => {
          try { sendJson(res, status, { ok: false, error: message }) } catch (error) { /* already answered */ }
        }
        if (req.method !== 'GET') { fail(405, '只需要 GET'); return }
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { fail(rejection === 401 ? 401 : 403, 'forbidden'); return }
        const query = new URL(req.url ?? '/', 'http://host').searchParams
        const target = query.get('url') ?? ''
        const wanted = (query.get('name') ?? '').trim()
        let parsed = null
        try { parsed = new URL(target) } catch (error) { parsed = null }
        if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
          fail(400, 'url 无效')
          return
        }
        // 先把内容整块取回来，再一次性写响应：中间出错时还能给出清楚的错误，
        // 不会出现"头已经发了、正文却被截断"的坏下载。
        let body = null
        let upstreamName = ''
        let upstreamType = 'application/octet-stream'
        let upstreamLength = null
        try {
          const upstream = await fetch(parsed, { redirect: 'follow', signal: AbortSignal.timeout(120_000) })
          if (!upstream.ok) { fail(502, `下载失败：HTTP ${upstream.status}`); return }
          upstreamName = downloadNameOf(upstream.headers.get('content-disposition') ?? '', parsed.href)
          upstreamType = upstream.headers.get('content-type') ?? 'application/octet-stream'
          upstreamLength = upstream.headers.get('content-length')
          body = Buffer.from(await upstream.arrayBuffer())
        } catch (error) {
          fail(502, `下载失败：${error?.message ?? error}`)
          return
        }
        const name = wanted.length > 0 ? wanted : upstreamName
        try {
          res.writeHead(200, {
            'content-type': upstreamType,
            'content-length': String(body.length),
            // filename= 必须是 ASCII（否则 Node 拒绝写这个头），非 ASCII 交给 filename*。
            'content-disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
            'cache-control': 'no-store',
          })
          res.end(body)
          logLine('info', '已转发下载:', name, `${Math.round(body.length / 1024)}KB`)
        } catch (error) {
          try { res.end() } catch (ignored) { /* gone */ }
        }
      },
    }), 'browser: download proxy route')

    // 面板点「保存」时从这里把文件取走（流式，不占内存）。
    host.effect(() => host.webServer.register({
      kind: 'prefix',
      path: '/dsh-browser/download/',
      handler: async (req, res) => {
        if (req.method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method' }); return }
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        const token = String(new URL(req.url, 'http://x').pathname.split('/').pop() ?? '')
        const entry = DOWNLOAD_TOKENS.get(token)
        if (entry === undefined) { sendJson(res, 404, { ok: false, error: '文件已过期' }); return }
        const info = await statFile(entry.path).catch(() => null)
        if (info === null) { sendJson(res, 404, { ok: false, error: '文件已不存在' }); return }
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(info.size),
          // 文件名带引号并转义，避免下载名里出现换行/引号时破坏响应头。
          'content-disposition': `attachment; filename="${entry.name.replace(/["\r\n]/g, '_')}"`,
          'cache-control': 'no-store',
        })
        createReadStream(entry.path).on('error', () => { try { res.end() } catch (error) { /* gone */ } }).pipe(res)
      },
    }), 'browser: download route')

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
          popups: POPUP_LOG.slice(-20),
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
            try { restartAudioHelper() } catch (error) { logLine('error', 'audio helper restart failed:', error?.message ?? error) }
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
            headless.restart(next.cdpUrl).catch((error) => logLine('error', 'audio restart failed:', error?.message ?? error))
          }
          sendJson(res, 200, { ok: true, settings, restarting })
        } catch (error) {
          logLine('error', 'write settings failed:', error?.message ?? error)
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
            logLine('error', 'headless launch failed:', error?.message ?? error)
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
                  url: payload.url ?? 'about:blank',
                  // 由弹窗打开的标签不再继续拦截弹窗，否则站点会连锁弹出一串标签。
                  allowPopup: payload.allowPopup !== false,
                  // 面板明确说「这是新标签」就不回落到上次的页面。
                  lastUrl: payload.fresh === true ? '' : settings.lastUrl,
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
              const message = String(error?.message ?? error)
              logLine(isBenignCdpError(message) ? 'debug' : 'error', 'op failed:', payload?.op, message)
              if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ op: 'error', message: error?.message ?? String(error) }))
            }
          })
          ws.on('close', () => { panelSockets.delete(ws); if (audioOwner === ws) audioOwner = undefined; if (session !== null) activeSessions.delete(session); session?.close('client closed'); headless.unwatch() })
          ws.on('error', () => { panelSockets.delete(ws); if (audioOwner === ws) audioOwner = undefined; if (session !== null) activeSessions.delete(session); session?.close('client error'); headless.unwatch() })
        })
      },
    }), 'browser: cdp relay')
  })

  logLine('info', 'ready')
}
