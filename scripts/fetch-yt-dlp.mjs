// Downloads the pinned yt-dlp release (https://github.com/yt-dlp/yt-dlp, Unlicense) for one platform into
// vendor/yt-dlp/<platform>-<arch>/, checking it against the release's SHA2-256SUMS.
//   node scripts/fetch-yt-dlp.mjs                 this machine
//   node scripts/fetch-yt-dlp.mjs darwin-arm64    one target
//   node scripts/fetch-yt-dlp.mjs all             every target Lightning ships
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const YT_DLP_VERSION = '2026.12.12'
const BASE = `https://github.com/yt-dlp/yt-dlp/releases/download/${YT_DLP_VERSION}`
const ASSETS = {
  // macOS gets the ONEDIR build (a folder), which starts in well under a second; the single file
  // checks all its unpacked files again on every run, about 15 s each. Both Mac builds are universal.
  'darwin-arm64': 'yt-dlp_macos.zip',
  'darwin-x64': 'yt-dlp_macos.zip',
  'win32-x64': 'yt-dlp.exe',
  'win32-arm64': 'yt-dlp_arm64.exe',
  'linux-x64': 'yt-dlp_linux',
  'linux-arm64': 'yt-dlp_linux_aarch64'
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

async function download(url) {
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}

async function fetchTarget(target, checksums) {
  const asset = ASSETS[target]
  if (!asset)
    throw new Error(`No yt-dlp build for ${target}. Known: ${Object.keys(ASSETS).join(', ')}`)
  const out = join(root, 'vendor', 'yt-dlp', target)
  const isWin = target.startsWith('win32')
  const isMac = target.startsWith('darwin')
  const exe = join(out, isWin ? 'yt-dlp.exe' : isMac ? 'yt-dlp_macos' : 'yt-dlp')
  const stamp = join(out, '.version')
  if (
    existsSync(exe) &&
    existsSync(stamp) &&
    (await readFile(stamp, 'utf-8')).trim() === YT_DLP_VERSION
  ) {
    console.log(`yt-dlp ${YT_DLP_VERSION} ${target}: already there`)
    return
  }
  const expected = checksums.get(asset)
  if (!expected) throw new Error(`${asset} is not in SHA2-256SUMS`)

  console.log(`downloading ${BASE}/${asset}...`)
  const bytes = await download(`${BASE}/${asset}`)
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== expected) {
    throw new Error(`${asset}: sha256 mismatch (expected ${expected}, got ${actual})`)
  }

  // Beside its final place: it is moved there whole, which only works within one drive (on
  // Windows the temp folder is often on another).
  const tmp = join(root, 'vendor', 'yt-dlp', `.fetch-${process.pid}-${target}`)
  await rm(tmp, { recursive: true, force: true })
  await mkdir(tmp, { recursive: true })
  if (isMac) {
    // The zip holds yt-dlp_macos and _internal/ at its top level. ditto keeps permissions.
    const zip = join(tmp, 'yt-dlp_macos.zip')
    const unpacked = join(tmp, 'out')
    await writeFile(zip, bytes)
    if (process.platform === 'darwin') execFileSync('ditto', ['-x', '-k', zip, unpacked])
    else execFileSync('unzip', ['-q', zip, '-d', unpacked])
    await chmod(join(unpacked, 'yt-dlp_macos'), 0o755)
    await rm(zip)
    await rename(unpacked, join(tmp, 'ready'))
  } else {
    const tmpExe = join(tmp, 'ready', isWin ? 'yt-dlp.exe' : 'yt-dlp')
    await mkdir(dirname(tmpExe), { recursive: true })
    await writeFile(tmpExe, bytes)
    if (!isWin) await chmod(tmpExe, 0o755)
  }

  await rm(out, { recursive: true, force: true })
  await mkdir(dirname(out), { recursive: true })
  await rename(join(tmp, 'ready'), out)
  await rm(tmp, { recursive: true, force: true })
  await writeFile(stamp, YT_DLP_VERSION + '\n', 'utf-8')
  console.log(`yt-dlp ${YT_DLP_VERSION} ${target}: installed`)
}

async function readChecksums() {
  const body = (await download(`${BASE}/SHA2-256SUMS`)).toString('utf-8')
  const map = new Map()
  for (const line of body.split('\n')) {
    const match = /^([0-9a-f]{64})\s+(.+)$/i.exec(line.trim())
    if (match) map.set(match[2].trim(), match[1].toLowerCase())
  }
  return map
}

async function main() {
  const arg = process.argv[2]
  const checksums = await readChecksums()
  if (arg === 'all') {
    for (const target of Object.keys(ASSETS)) {
      await fetchTarget(target, checksums)
    }
    return
  }
  const target = arg || `${process.platform}-${process.arch}`
  await fetchTarget(target, checksums)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
