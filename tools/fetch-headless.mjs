#!/usr/bin/env node
// 下载与本机匹配的 chrome-headless-shell 到插件 headless/ 目录。
//
//   node tools/fetch-headless.mjs              # 自动识别平台 + 取最新版本
//   node tools/fetch-headless.mjs 162.0.8249.0 # 指定版本
//
// 支持的平台：linux64 / mac-arm64 / mac-x64 / win64 / win32
// 镜像优先用国内（npmmirror），失败再走 Google 官方源。
import { mkdir, writeFile, unlink, access } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TARGET = join(ROOT, 'headless')
// 下载源，按顺序尝试：
//   1. 本仓库的 GitHub Release 附件（如果有人传过，最快最稳）
//   2. npmmirror（国内快）
//   3. Google 官方
// 也可以用环境变量 DSH_BROWSER_ZIP=文件或 URL 直接指定。
const REPO = 'cc7w7cc/dsh-browser'
const RELEASE_TAG = 'headless-159.0.8154.6'
const MIRRORS = [
  'https://registry.npmmirror.com/-/binary/chrome-for-testing',
  'https://storage.googleapis.com/chrome-for-testing-public',
]
const RELEASE_BASE = `https://github.com/${REPO}/releases/download/${RELEASE_TAG}`

/** 本机对应的 chrome-for-testing 平台目录名。 */
function platformTag() {
  if (process.platform === 'linux') return process.arch === 'arm64' ? 'linux64' : 'linux64'
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'mac-arm64' : 'mac-x64'
  if (process.platform === 'win32') return process.arch === 'ia32' ? 'win32' : 'win64'
  throw new Error(`不支持的平台：${process.platform}/${process.arch}`)
}

function unzip(zipPath, dest) {
  const cmd = process.platform === 'win32'
    ? ['powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${dest}' -Force`]]
    : ['unzip', ['-o', '-q', zipPath, '-d', dest]]
  return new Promise((resolve, reject) => {
    const child = spawn(cmd[0], cmd[1], { stdio: 'inherit' })
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd[0]} 退出码 ${code}`))))
    child.on('error', reject)
  })
}

async function latestVersion() {
  for (const base of MIRRORS) {
    try {
      const res = await fetch(`${base}/`, { signal: AbortSignal.timeout(15000) })
      if (!res.ok) continue
      const list = await res.json()
      const names = list
        .map((item) => String(item.name).replace(/\/$/, ''))
        .filter((name) => /^\d+\.\d+\.\d+\.\d+$/.test(name))
        .sort((a, b) => {
          const pa = a.split('.').map(Number)
          const pb = b.split('.').map(Number)
          for (let i = 0; i < 4; i++) if (pa[i] !== pb[i]) return pb[i] - pa[i]
          return 0
        })
      if (names[0] !== undefined) return { base, version: names[0] }
    } catch (error) { /* 换下一个镜像 */ }
  }
  throw new Error('拿不到版本列表（网络不通？）')
}

const arg = process.argv[2]
if (arg === '-h' || arg === '--help') {
  console.log(`用法：
  node tools/fetch-headless.mjs              # 自动识别平台，取最新版
  node tools/fetch-headless.mjs 162.0.8249.0 # 指定版本
当前平台对应：${platformTag()}`)
  process.exit(0)
}

const tag = platformTag()
const fileName = `chrome-headless-shell-${tag}.zip`

/** 依次试：手动指定的 zip → Release 附件 → 各镜像。 */
async function resolveDownload() {
  const manual = process.env.DSH_BROWSER_ZIP
  if (manual !== undefined && manual.length > 0) return { url: manual, label: '手动指定' }
  // 版本没指定时两个来源的版本可能不同，所以分两轮：先决定版本，再拼 URL。
  const fixed = arg
  const candidates = []
  if (fixed !== undefined) {
    candidates.push({ url: `${RELEASE_BASE}/${fileName}`, label: `Release ${RELEASE_TAG}`, version: fixed })
    for (const base of MIRRORS) candidates.push({ url: `${base}/${fixed}/${tag}/${fileName}`, label: base, version: fixed })
    return candidates
  }
  candidates.push({ url: `${RELEASE_BASE}/${fileName}`, label: `Release ${RELEASE_TAG}`, version: RELEASE_TAG.replace('headless-', '') })
  const latest = await latestVersion().catch(() => null)
  if (latest !== null) {
    for (const base of [latest.base, ...MIRRORS]) {
      candidates.push({ url: `${base}/${latest.version}/${tag}/${fileName}`, label: base, version: latest.version })
    }
  }
  return candidates
}

const candidates = await resolveDownload()
if (!Array.isArray(candidates) || candidates.length === 0) throw new Error('没有可用的下载源')
let res = null
let used = null
for (const candidate of candidates) {
  console.log(`尝试 ${candidate.label}：${candidate.url}`)
  try {
    const attempt = await fetch(candidate.url, { signal: AbortSignal.timeout(600000), redirect: 'follow' })
    if (attempt.ok) { res = attempt; used = candidate; break }
    console.log(`  → HTTP ${attempt.status}，换下一个`)
  } catch (error) {
    console.log(`  → ${error?.message ?? error}，换下一个`)
  }
}
if (res === null) throw new Error('所有下载源都失败了；可以手动下载 zip 后设置 DSH_BROWSER_ZIP 指向它')
const source = used
console.log(`平台 ${tag}  版本 ${source.version}  来源 ${source.label}`)
await mkdir(TARGET, { recursive: true })
const zipPath = join(TARGET, fileName)
await writeFile(zipPath, Buffer.from(await res.arrayBuffer()))
console.log('解压…')
await unzip(zipPath, TARGET)
await unlink(zipPath).catch(() => {})

// 确认二进制真的在
const exe = process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'
const binary = join(TARGET, `chrome-headless-shell-${tag}`, exe)
try {
  await access(binary)
  console.log(`完成：${binary}`)
  console.log('插件启动时会自动找到它；也可以用 DSH_BROWSER_PATH 指向任意 Chrome。')
} catch (error) {
  console.error(`解压后没找到 ${binary}，请检查压缩包结构。`)
  process.exitCode = 1
}
