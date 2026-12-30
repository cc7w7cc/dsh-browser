#!/usr/bin/env node
// 下载 chrome-headless-shell 到插件 headless/ 目录（npm 镜像优先，国内可直连）。
// 用法：node tools/fetch-headless.mjs [版本号]
//   node tools/fetch-headless.mjs 162.0.8249.0
import { mkdir, writeFile, readdir, access } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TARGET = join(ROOT, 'headless')
const MIRRORS = [
  'https://registry.npmmirror.com/-/binary/chrome-for-testing',
  'https://storage.googleapis.com/chrome-for-testing-public',
]

async function latestVersion() {
  for (const base of MIRRORS) {
    try {
      const res = await fetch(`${base}/`, { signal: AbortSignal.timeout(15000) })
      if (!res.ok) continue
      const list = await res.json()
      const names = list.map((x) => String(x.name).replace(/\/$/, '')).filter((n) => /^\d+\.\d+\.\d+\.\d+$/.test(n))
      names.sort((a, b) => {
        const pa = a.split('.').map(Number), pb = b.split('.').map(Number)
        for (let i = 0; i < 4; i++) if (pa[i] !== pb[i]) return pb[i] - pa[i]
        return 0
      })
      if (names[0]) return { base, version: names[0] }
    } catch (e) { /* next mirror */ }
  }
  throw new Error('无法从镜像获取版本列表')
}

const wanted = process.argv[2]
const { base, version } = wanted ? { base: MIRRORS[0], version: wanted } : await latestVersion()
const zipUrl = `${base}/${version}/linux64/chrome-headless-shell-linux64.zip`
console.log(`下载 ${zipUrl}`)
const res = await fetch(zipUrl, { signal: AbortSignal.timeout(600000) })
if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`)
await mkdir(TARGET, { recursive: true })
const zipPath = join(TARGET, 'chrome-headless-shell.zip')
await writeFile(zipPath, Buffer.from(await res.arrayBuffer()))
console.log('解压…')
await new Promise((resolve, reject) => {
  const p = spawn('unzip', ['-o', '-q', zipPath, '-d', TARGET], { stdio: 'inherit' })
  p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`unzip 退出 ${code}`))))
  p.on('error', reject)
})
const { unlink } = await import('node:fs/promises')
await unlink(zipPath).catch(() => {})
console.log('完成:', join(TARGET, 'chrome-headless-shell-linux64', 'chrome-headless-shell'))
