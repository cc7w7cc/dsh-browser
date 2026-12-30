/**
 * dsh-browser-tab — host half.
 *
 * Bridges a Chrome DevTools Protocol endpoint (a headless Chrome started on the
 * machine that HAS the internet, e.g. `chrome --headless=new --remote-debugging-port=9222`)
 * to the right-sidebar panel:
 *
 *   WS  /dsh-browser/cdp    JSON frames: {op:'connect'|'nav'|'mouse'|'key'|'text'|...}
 *                            ← {op:'frame', jpeg} {op:'meta', url,title} {op:'error'}
 *   GET /dsh-browser/status  which CDP endpoint is configured and reachable
 *
 * The Host is only a relay + JPEG pump: it never interprets page content, and it
 * is the panel that draws the frames. That keeps the page's cookies/session in
 * the remote Chrome, which is exactly what "keep the session" means.
 */
import { WebSocketServer, WebSocket } from 'ws'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'browser-tab'
export const inject = ['webServer']

const LOG = '[browser-tab]'
const WS_PATH = '/dsh-browser/cdp'

function settingsPath() {
  return join(homedir(), '.dsh', 'browser-tab.json')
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
    quality: Math.round(clampNumber(source.quality, 30, 95, 85)),
    width: Math.round(clampNumber(source.width, 320, 3840, 1280)),
    height: Math.round(clampNumber(source.height, 200, 2160, 800)),
    zoom: Math.round(clampNumber(source.zoom, 0.5, 2, 1) * 100) / 100,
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
  const frames = []
  const trim = (list) => {
    const cut = Date.now() - STATS_WINDOW_MS
    while (list.length > 0 && list[0].at < cut) list.shift()
  }
  return {
    frame(bytes) { frames.push({ at: Date.now(), bytes }); trim(frames) },
    snapshot() {
      trim(frames)
      const first = frames[0]
      const last = frames[frames.length - 1]
      const span = first === undefined || last === undefined ? 0 : (last.at - first.at) / 1000
      const fps = frames.length > 1 && span > 0 ? (frames.length - 1) / Math.max(span, 0.05) : 0
      const bytes = frames.length === 0 ? 0 : frames.reduce((sum, f) => sum + f.bytes, 0) / frames.length
      return {
        fps: Math.round(fps * 10) / 10,
        frameKb: Math.round(bytes / 1024 * 10) / 10,
        frames: frames.length,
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
const PROFILE_DIR = join(homedir(), '.dsh', 'browser-tab-profile')

/** The port to launch the browser on, taken from the configured `cdpUrl`. */
function portOf(cdpUrl) {
  try {
    const port = Number(new URL(cdpUrl).port)
    if (Number.isInteger(port) && port > 0 && port < 65536) return port
  } catch (error) { /* fall through to the default */ }
  return CDP_PORT
}

/** Where a Chromium might live on this machine. */
const BROWSER_CANDIDATES = [
  process.env.DSH_BROWSER_PATH,
  process.env.CHROME_PATH,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/snap/bin/chromium',
  '/opt/google/chrome/chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
].filter((value) => typeof value === 'string' && value.length > 0)

const BROWSER_NAMES = ['chrome', 'chrome.exe', 'chromium', 'Chromium', 'Google Chrome']

/** Read `chrome --version`; returns [major, minor, build, patch] or undefined. */
async function browserVersion(binary) {
  const { execFile } = await import('node:child_process')
  const stdout = await new Promise((resolve) => {
    execFile(binary, ['--version'], { timeout: 5000 }, (error, out) => resolve(error === null ? out : undefined))
  })
  if (typeof stdout !== 'string') return undefined
  const match = stdout.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)/)
  if (match === null) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])]
}

function compareVersions(a, b) {
  if (a === undefined) return b === undefined ? 0 : 1
  if (b === undefined) return -1
  for (let i = 0; i < 4; i++) {
    if (a[i] !== b[i]) return b[i] - a[i]
  }
  return 0
}

/**
 * Every executable Chromium the plugin downloaded earlier. The snapshot zip is
 * a `chrome-linux/` tree, but an interrupted or repeated unzip can leave it
 * nested one level deeper, so walk the directory instead of assuming a layout.
 */
async function downloadedBrowsers() {
  const legacy = join(homedir(), '.dsh', 'browser-tab-profile', 'chromium')
  const { readdir, stat } = await import('node:fs/promises')
  const found = []
  const walk = async (dir, depth) => {
    if (depth > 4) return
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch (error) { return }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'locales' || entry.name === 'resources' || entry.name === 'extensions') continue
        await walk(full, depth + 1)
      } else if (entry.isFile() && BROWSER_NAMES.includes(entry.name)) {
        try {
          const info = await stat(full)
          if (info.size > 10_000_000) found.push(full)
        } catch (error) { /* raced away */ }
      }
    }
  }
  await walk(snapshotDir(), 0)
  if (found.length === 0) await walk(legacy, 0)
  return found
}

/**
 * All candidate binaries, best first. The downloaded snapshots come first and
 * are ordered by version: the newest one is the one that wrote the profile, and
 * an older Chromium refuses to open a newer profile (web_app database CHECK),
 * so picking the newest avoids that crash.
 */
let candidatesCache = { at: 0, list: [] }

async function browserCandidates() {
  if (Date.now() - candidatesCache.at < 30_000 && candidatesCache.list.length > 0) return candidatesCache.list
  const { access } = await import('node:fs/promises')
  const scored = []
  for (const binary of await downloadedBrowsers()) {
    scored.push({ binary, version: await browserVersion(binary) })
  }
  scored.sort((a, b) => compareVersions(a.version, b.version))
  const ordered = scored.map((entry) => entry.binary)
  for (const candidate of BROWSER_CANDIDATES) {
    try { await access(candidate); ordered.push(candidate) } catch (error) { /* not here */ }
  }
  // Last resort: whatever PATH resolves (works on Windows/macOS and most Linux).
  const { execFile } = await import('node:child_process')
  for (const name of ['chromium', 'chromium-browser', 'google-chrome', 'chrome']) {
    const found = await new Promise((resolve) => {
      execFile(name, ['--version'], (error, stdout) => resolve(error === null && stdout ? name : undefined))
    })
    if (found !== undefined && !ordered.includes(found)) ordered.push(found)
  }
  candidatesCache = { at: Date.now(), list: ordered }
  return ordered
}

async function findBrowser() {
  return (await browserCandidates())[0]
}

/** Probe URLs for one configured CDP address: never trust the host part blindly. */
function cdpProbeUrls(cdpUrl) {
  const raw = String(cdpUrl ?? CDP_URL).replace(/\/+$/, '')
  const urls = [`${raw}/json/version`]
  try {
    const parsed = new URL(raw)
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      // Chromium only listens on loopback unless told otherwise, so a LAN address
      // written in the settings must not read as "the browser never started".
      urls.push(`http://127.0.0.1:${parsed.port || '9222'}/json/version`)
    }
  } catch (error) { /* keep the raw url only */ }
  return urls
}

async function cdpReachable(cdpUrl = CDP_URL) {
  for (const url of cdpProbeUrls(cdpUrl)) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1500) })
      if (response.ok) return true
    } catch (error) { /* try the next form */ }
  }
  return false
}

/**
 * One browser per plugin lifetime. `ensure()` is called before every CDP use, so a
 * crash or a manual kill is recovered on the next click instead of showing an error.
 */

// ---------------------------------------------------------------------------
// No browser on the machine? Fetch one. Chromium snapshots are plain zips on
// Google's storage bucket (mirrored by npmmirror for networks that block it);
// the download lands under ~/.dsh/browser-tab-profile/chromium so the plugin is
// self-contained and the profile directory stays the only thing it owns.
// ---------------------------------------------------------------------------

const SNAPSHOT_BASE = [
  'https://registry.npmmirror.com/-/binary/chromium-browser-snapshots',
  'https://storage.googleapis.com/chromium-browser-snapshots',
]

function snapshotDir() {
  return join(homedir(), '.dsh', 'browser-tab-browser')
}

/** Download + unzip the newest Chromium snapshot for this platform. */
async function downloadBrowser(log) {
  const { mkdir, unlink } = await import('node:fs/promises')
  const { spawn } = await import('node:child_process')
  const platform = process.platform
  const arch = process.arch
  if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') {
    throw new Error(`no Chromium snapshot for ${platform}/${arch}`)
  }
  const folder = platform === 'linux' ? (arch === 'arm64' ? 'Linux_ARM64' : 'Linux_x64')
    : platform === 'darwin' ? (arch === 'arm64' ? 'Mac_Arm' : 'Mac')
    : 'Win_x64'

  let zipUrl
  for (const base of SNAPSHOT_BASE) {
    try {
      const listResponse = await fetch(`${base}/${folder}/`, { signal: AbortSignal.timeout(15_000) })
      if (!listResponse.ok) continue
      const entries = await listResponse.json()
      // Chromium names snapshot directories with the commit position.
      const latest = entries
        .map((entry) => String(entry.name).replace(/\/$/, ''))
        .filter((name) => /^\d+$/.test(name))
        .sort((a, b) => Number(b) - Number(a))[0]
      if (latest === undefined) continue
      const innerResponse = await fetch(`${base}/${folder}/${latest}/`, { signal: AbortSignal.timeout(15_000) })
      const inner = innerResponse.ok ? await innerResponse.json() : []
      const file = inner.find((entry) => /chrome-.*\.zip$/.test(String(entry.name)))
      if (file === undefined) continue
      zipUrl = `${base}/${folder}/${latest}/${file.name}`
      break
    } catch (error) {
      log(`snapshot mirror ${base} failed: ${error?.message ?? error}`)
    }
  }
  if (zipUrl === undefined) throw new Error('could not locate a Chromium snapshot to download')

  const target = snapshotDir()
  await mkdir(target, { recursive: true })
  const zipPath = join(target, 'chromium.zip')
  log(`downloading ${zipUrl}`)
  const download = await fetch(zipUrl, { signal: AbortSignal.timeout(600_000) })
  if (!download.ok) throw new Error(`download failed: HTTP ${download.status}`)
  const { writeFile } = await import('node:fs/promises')
  await writeFile(zipPath, Buffer.from(await download.arrayBuffer()))
  log(`downloaded ${zipPath}`)

  // Unzip: `unzip` on unix, PowerShell on Windows. Fall back to the zip's own
  // layout (`chrome-linux/chrome`) so the caller does not care.
  await new Promise((resolve, reject) => {
    const command = platform === 'win32' ? 'powershell' : 'unzip'
    const args = platform === 'win32'
      ? ['-Command', `Expand-Archive -Force -Path '${zipPath}' -DestinationPath '${target}'`]
      : ['-o', '-q', zipPath, '-d', target]
    const proc = spawn(command, args, { stdio: 'ignore' })
    proc.on('error', () => reject(new Error(`${command} is missing; cannot unpack the Chromium download`)))
    proc.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}`))))
  })
  await unlink(zipPath).catch(() => {})
  candidatesCache = { at: 0, list: [] }
  log('chromium unpacked')
  return target
}

function createBrowserManager(log, cdpUrlOf) {
  let child
  let starting
  /** Panels currently attached; the browser is stopped a minute after the last one leaves. */
  let watchers = 0
  let idleTimer

  const browserArgs = (cdpUrl) => [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    `--remote-debugging-port=${portOf(cdpUrl)}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${PROFILE_DIR}`,
    '--window-size=1280,800',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    // Keep the footprint down: this host has a few GB of RAM, and Chromium's
    // defaults spawn a renderer per site plus a GPU/utility fleet.
    '--renderer-process-limit=1',
    '--process-per-site',
    '--js-flags=--max-old-space-size=256',
    '--disable-features=Translate,MediaRouter,OptimizationHints,CalculateNativeWinOcclusion',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-sync',
    '--metrics-recording-only',
    '--mute-audio',
    '--no-zygote',
    'about:blank',
  ]

  const start = async () => {
    const cdpUrl = cdpUrlOf()
    const args = browserArgs(cdpUrl)
    let candidates = await browserCandidates()
    if (candidates.length === 0) {
      // Nothing installed: fetch a Chromium snapshot so the plugin works on a
      // bare machine too. This is a one-time ~200 MB download.
      log('no local Chromium: downloading a snapshot')
      try {
        await downloadBrowser(log)
        candidates = await browserCandidates()
      } catch (error) {
        log(`download failed: ${error?.message ?? error}`)
      }
    }
    if (candidates.length === 0) {
      throw new Error('no Chromium found and the download failed: install Chrome/Chromium, or set DSH_BROWSER_PATH')
    }
    const { spawn } = await import('node:child_process')
    // A Chromium refuses to migrate a profile written by a newer one (and dies
    // on a CHECK before its CDP port opens), so try the candidates in order and
    // fall through to the next when one cannot start.
    let lastError
    for (const binary of candidates) {
      log(`starting ${binary}`)
      const stderr = []
      let exitedCode
      const proc = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: false })
      child = proc
      const exited = new Promise((resolve) => {
        proc.on('exit', (code) => {
          log(`browser exited (${code})`)
          exitedCode = code
          if (child === proc) child = undefined
          resolve(code)
        })
      })
      proc.stderr.on('data', (chunk) => {
        // Keep only the first lines: Chromium's startup noise buries the one
        // FATAL line that says why it refused to start.
        if (stderr.length < 8) stderr.push(String(chunk).split('\n').filter((l) => l.length > 0).slice(0, 2).join('\n'))
      })
      // The socket shows up a few seconds after spawn.
      let answered = false
      for (let attempt = 0; attempt < 40; attempt++) {
        if (exitedCode !== undefined) break
        await Promise.race([new Promise((resolve) => setTimeout(resolve, 300)), exited])
        if (await cdpReachable(cdpUrl)) { answered = true; break }
        // Give a crashing browser a moment to report its exit.
        if (stderr.some((line) => line.includes('FATAL') || line.includes('Check failed'))) break
      }
      if (answered) return
      log(`could not start ${binary}${stderr.length > 0 ? `: ${stderr.join(' | ').slice(0, 400)}` : ''}`)
      lastError = new Error(`${binary} did not open its CDP port`)
      try { if (exitedCode === undefined) proc.kill() } catch (error) { /* gone */ }
      if (child === proc) child = undefined
    }
    throw lastError ?? new Error('Chromium started but its CDP port never answered')
  }

  return {
    /** Start the browser if it is not running; resolves once CDP answers. */
    async ensure() {
      const cdpUrl = cdpUrlOf()
      if (await cdpReachable(cdpUrl)) return cdpUrl
      if (starting === undefined) {
        starting = start().finally(() => { starting = undefined })
      }
      await starting
      return cdpUrl
    },
    /** A panel attached: keep the browser alive. */
    watch() {
      watchers += 1
      if (idleTimer !== undefined) { clearTimeout(idleTimer); idleTimer = undefined }
    },
    /** A panel left: stop the browser once nothing has been watching for a while. */
    unwatch() {
      watchers = Math.max(0, watchers - 1)
      if (watchers > 0 || idleTimer !== undefined) return
      idleTimer = setTimeout(() => {
        idleTimer = undefined
        if (watchers > 0) return
        // Idle means nobody is looking at the picture: free the memory instead of
        // leaving a headless browser resident for hours.
        console.log(LOG, 'stopping idle browser')
        this.stop()
      }, 60_000)
    },
    watchers: () => watchers,
    /** Kill the browser this plugin started (no-op when it did not start one). */
    stop() {
      if (child === undefined) return
      try { child.kill() } catch (error) { /* gone */ }
      child = undefined
    },
    binary: () => child?.spawnfile,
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
  const versionUrl = `${base}/json/version`
  const response = await fetch(versionUrl, { signal: AbortSignal.timeout(5000) })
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
    this.stats = stats
    this.nextId = 1
    this.pending = new Map()
    this.ws = null
    this.sessionId = undefined
    this.closed = false
    /** Zoom is emulated on top of the panel size via CSS zoom on the root. */
    this.zoom = Math.min(2, Math.max(0.5, Number(options.zoom) || 1))
    this.quality = Math.round(clampNumber(options.quality, 30, 95, 85))
    /**
     * Supersampling: on a HiDPI display the canvas is blown up to the panel's
     * device pixels, so a frame at CSS-pixel size looks soft. The panel sends
     * its `devicePixelRatio` and we render the page at `size * scale` device
     * pixels, compensating with CSS zoom so the layout is unchanged.
     */
    this.scale = Math.min(2, Math.max(1, Number(options.scale) || 1))
  }

  send(payload) {
    if (this.socket.readyState === this.socket.OPEN) this.socket.send(JSON.stringify(payload))
  }

  async start() {
    const { wsUrl } = await resolveBrowserWs(this.cdpUrl)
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
    await this.applyViewport()

    this.started = true
    this.send({ op: 'ready', targetId })
    await this.startScreencast()
    await this.navigate(this.options.url ?? 'about:blank')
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
      this.send({ op: 'meta', url: message.params.frame.url })
      return
    }
    if (message.method === 'Page.screencastFrame') {
      const { data, sessionId: frameSession } = message.params ?? {}
      if (typeof data === 'string' && data.length > 0) {
        this.stats?.frame(data.length * 3 / 4)
        this.send({ op: 'frame', jpeg: data })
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
        format: 'jpeg',
        quality: this.quality,
        // Cap at the panel size: `0` follows the page, which is the same thing
        // here, but an explicit bound keeps a stray page from sending 4K frames.
        maxWidth: this.viewportWidth ?? 0,
        maxHeight: this.viewportHeight ?? 0,
        everyNthFrame: 1,
      }, this.sessionId)
      this.screencasting = true
    } catch (error) {
      console.error(LOG, 'startScreencast failed:', error?.message ?? error)
    }
  }

  /** Re-arm the screencast after the viewport cap changed. */
  async restartScreencast() {
    if (!this.screencasting || this.sessionId === undefined) return
    try {
      await this.call('Page.stopScreencast', {}, this.sessionId)
      await this.call('Page.startScreencast', {
        format: 'jpeg',
        quality: this.quality,
        maxWidth: this.viewportWidth ?? 0,
        maxHeight: this.viewportHeight ?? 0,
        everyNthFrame: 1,
      }, this.sessionId)
    } catch (error) {
      console.error(LOG, 'restartScreencast failed:', error?.message ?? error)
    }
  }

  async navigate(url) {
    if (!this.started) { this.options.url = url; return }
    await this.call('Page.navigate', { url }, this.sessionId)
  }

  async handle(payload) {
    if (this.ws === null) return
    const s = this.sessionId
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
      case 'quality':
        this.quality = Math.round(clampNumber(payload.quality, 30, 95, 85))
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
  }

  close(reason = 'closed') {
    if (this.closed) return
    this.closed = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    try { if (this.screencasting) this.call('Page.stopScreencast', {}, this.sessionId).catch(() => {}) } catch (error) { /* gone */ }
    for (const entry of this.pending.values()) entry.reject(new Error(`session closed: ${reason}`))
    this.pending.clear()
    try { this.ws?.close() } catch (error) { /* gone */ }
    console.log(LOG, `session closed (${reason})`)
  }
}

export function apply(ctx) {
  let settings = normalizeSettings({})
  const loaded = loadSettings().then((value) => { settings = value; return value }).catch(() => {})
  const stats = createStats()
  // Also starts listening on the port of a configured cdpUrl: the panel can point
  // at another port, and the browser the plugin launches follows that.
  const browser = createBrowserManager((message) => console.log(LOG, message), () => settings.cdpUrl)
  // The plugin owns the browser it started: unload kills it.
  ctx.effect(() => () => browser.stop(), 'browser-tab: browser lifecycle')

  ctx.inject(['webServer'], (host) => {
    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: '/dsh-browser/status',
      handler: async (req, res) => {
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        await loaded
        // The browser that is actually running wins over the theoretical best
        // candidate, so the status line reports what the user is looking at.
        const binary = browser.binary() ?? await findBrowser()
        const running = await cdpReachable(settings.cdpUrl)
        let info = null
        if (running) {
          try { info = await resolveBrowserWs(settings.cdpUrl) } catch (error) { /* reported below */ }
        }
        sendJson(res, 200, {
          ok: true,
          cdpUrl: settings.cdpUrl,
          quality: settings.quality,
          zoom: settings.zoom,
          reachable: info !== null,
          running,
          binary: binary ?? null,
          browser: info?.browser ?? null,
          stats: stats.snapshot(),
          error: info === null ? (binary === undefined ? 'no Chromium on this machine' : 'browser not started yet') : null,
        })
      },
    }), 'browser-tab: status')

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
        if (req.method === 'GET') { sendJson(res, 200, { ok: true, settings }); return }

        const body = await readJsonBody(req)
        if (body === null) { sendJson(res, 400, { ok: false, error: 'invalid JSON body' }); return }
        const next = normalizeSettings({
          cdpUrl: body.cdpUrl === undefined ? settings.cdpUrl : body.cdpUrl,
          quality: body.quality === undefined ? settings.quality : body.quality,
          width: body.width === undefined ? settings.width : body.width,
          height: body.height === undefined ? settings.height : body.height,
          zoom: body.zoom === undefined ? settings.zoom : body.zoom,
        })
        try {
          await saveSettings(next)
          settings = next
          sendJson(res, 200, { ok: true, settings })
        } catch (error) {
          console.error(LOG, 'write settings failed:', error?.message ?? error)
          sendJson(res, 500, { ok: false, error: 'cannot save the settings' })
        }
      },
    }), 'browser-tab: settings route')

    host.effect(() => host.webServer.registerUpgrade({
      path: WS_PATH,
      auth: 'required',
      handler: async (req, socket, head) => {
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { socket.destroy(); return }
        await loaded
        // Start the browser on demand: the panel never has to know how it was launched.
        try { await browser.ensure() } catch (error) {
          console.error(LOG, 'browser unavailable:', error?.message ?? error)
          socket.destroy()
          return
        }
        const wss = new WebSocketServer({ noServer: true })
        wss.handleUpgrade(req, socket, head, (ws) => {
          let session = null
          browser.watch()
          ws.on('message', async (raw) => {
            let payload
            try { payload = JSON.parse(raw.toString()) } catch { return }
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
                  width: payload.width ?? settings.width,
                  height: payload.height ?? settings.height,
                  quality: payload.quality ?? settings.quality,
                  zoom: payload.zoom ?? settings.zoom,
                }, stats)
                await session.start()
                return
              }
              await session?.handle(payload)
            } catch (error) {
              console.error(LOG, 'op failed:', payload?.op, error?.message ?? error)
              if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ op: 'error', message: error?.message ?? String(error) }))
            }
          })
          ws.on('close', () => { session?.close('client closed'); browser.unwatch() })
          ws.on('error', () => { session?.close('client error'); browser.unwatch() })
        })
      },
    }), 'browser-tab: cdp relay')
  })

  console.log(LOG, 'ready')
}
