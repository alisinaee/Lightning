// Downloads ffmpeg for Linux (https://github.com/yt-dlp/FFmpeg-Builds, GPL) into
// vendor/ffmpeg/linux-<arch>/, checking it against the sums below. Only Linux needs it: the build
// ffmpeg-static has there crashes on every MPEG-TS file, which is what a streamed video is made of.
//   node scripts/fetch-ffmpeg.mjs              this machine (nothing to do off Linux)
//   node scripts/fetch-ffmpeg.mjs linux-arm64  one target
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// A month's last build is kept; the daily ones are deleted after two weeks.
const TAG = 'autobuild-2026-11-29-21-54'
const BUILD = 'ffmpeg-N-129398-gbfce5ca571'
const ASSETS = {
  'linux-x64': {
    name: `${BUILD}-linux64-gpl`,
    sha256: '8240b858d18ef9a725072d457fe9042e1aa7a9d87256759fb5f845c14b9d5acb'
  },
  'linux-arm64': {
    name: `${BUILD}-linuxarm64-gpl`,
    sha256: 'e0d7d180d3dc3217f8ad353eac6026625ddc9aec1ecc7e85ee7d941c0adcaa64'
  }
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const target = process.argv[2] ?? `${process.platform}-${process.arch}`
const asset = ASSETS[target]

if (!asset) {
  if (process.argv[2]) throw new Error(`No ffmpeg for ${target}: ${Object.keys(ASSETS).join(', ')}`)
  console.log(`ffmpeg ${target}: ffmpeg-static's own is used`)
  process.exit(0)
}

const out = join(root, 'vendor', 'ffmpeg', target)
const stamp = join(out, '.version')
if (existsSync(join(out, 'ffmpeg')) && existsSync(stamp)) {
  if ((await readFile(stamp, 'utf-8')).trim() === BUILD) {
    console.log(`ffmpeg ${target}: already there`)
    process.exit(0)
  }
}

const url = `https://github.com/yt-dlp/FFmpeg-Builds/releases/download/${TAG}/${asset.name}.tar.xz`
console.log(`downloading ${url}...`)
const response = await fetch(url)
if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
const bytes = Buffer.from(await response.arrayBuffer())
const actual = createHash('sha256').update(bytes).digest('hex')
if (actual !== asset.sha256) {
  throw new Error(`${asset.name}: sha256 mismatch (expected ${asset.sha256}, got ${actual})`)
}

const work = join(root, 'vendor', 'ffmpeg', `.fetch-${process.pid}-${target}`)
await rm(work, { recursive: true, force: true })
await mkdir(work, { recursive: true })
const archive = join(work, 'ffmpeg.tar.xz')
await writeFile(archive, bytes)
execFileSync('tar', [
  '-xf',
  archive,
  '-C',
  work,
  `${asset.name}/bin/ffmpeg`,
  `${asset.name}/LICENSE.txt`
])
await rm(out, { recursive: true, force: true })
await mkdir(out, { recursive: true })
await rename(join(work, asset.name, 'bin', 'ffmpeg'), join(out, 'ffmpeg'))
await rename(join(work, asset.name, 'LICENSE.txt'), join(out, 'LICENSE.txt'))
await chmod(join(out, 'ffmpeg'), 0o755)
await writeFile(stamp, `${BUILD}\n`)
await rm(work, { recursive: true, force: true })
console.log(`ffmpeg ${target}: installed`)
