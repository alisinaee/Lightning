import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import {
  clearYoutubeStatusCache,
  MAC_ONEDIR_EXE,
  updatedYtDlpDir,
  updatedYtDlpPath,
  youtubeDataDir
} from './binary'
import { log } from '../logger'

// Matches the release assets scripts/fetch-yt-dlp.mjs knows how to install.
const ASSETS: Record<string, string> = {
  // The onedir build, as a zip: see MAC_ONEDIR_EXE in binary.ts.
  'darwin-arm64': 'yt-dlp_macos.zip',
  'darwin-x64': 'yt-dlp_macos.zip',
  'win32-x64': 'yt-dlp.exe',
  'win32-arm64': 'yt-dlp_arm64.exe',
  'linux-x64': 'yt-dlp_linux',
  'linux-arm64': 'yt-dlp_linux_aarch64'
}

const RELEASES = 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest'
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000
const FIRST_CHECK_DELAY_MS = 30_000

async function getBytes(url: string): Promise<Buffer> {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'Lightning-yt-dlp-updater' }
  })
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}

const run = promisify(execFile)

/** Windows and Linux: one executable. */
async function installFile(bytes: Buffer, tag: string): Promise<void> {
  const isWin = process.platform === 'win32'
  const exe = updatedYtDlpPath()
  const dir = dirname(exe)
  const tmp = `${exe}.download`
  await mkdir(dir, { recursive: true })
  await writeFile(tmp, bytes)
  if (!isWin) await chmod(tmp, 0o755)
  await rm(exe, { force: true })
  await rename(tmp, exe)
  await writeFile(join(dir, '.version'), `${tag}\n`, 'utf-8')
}

/**
 * macOS: the zip is unpacked beside the install folder, started once (macOS checks every new file
 * on its first run, about 15 s, which would otherwise land on the first download), and then
 * swapped in by renaming, so a running yt-dlp and the next one never see a half-written folder.
 */
async function installOnedir(bytes: Buffer, tag: string): Promise<void> {
  const final = updatedYtDlpDir()
  const parent = dirname(final)
  const staging = `${final}.new`
  const old = `${final}.old`
  const zip = `${final}.zip`
  await mkdir(parent, { recursive: true })
  await rm(staging, { recursive: true, force: true })
  await rm(old, { recursive: true, force: true })
  try {
    await writeFile(zip, bytes)
    // ditto keeps permissions and the attributes of the files; Node has no zip reader.
    await run('/usr/bin/ditto', ['-x', '-k', zip, staging])
    const exe = join(staging, MAC_ONEDIR_EXE)
    await chmod(exe, 0o755)
    // The build must start before it replaces the one that works.
    await run(exe, ['--version'], { timeout: 180_000 })
    await writeFile(join(staging, '.version'), `${tag}\n`, 'utf-8')
    await rename(final, old).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    try {
      await rename(staging, final)
    } catch (error) {
      await rename(old, final).catch(() => {})
      throw error
    }
    await rm(old, { recursive: true, force: true })
    // The single-file build an earlier version left here is no longer used.
    await rm(join(parent, 'yt-dlp'), { force: true })
  } finally {
    await rm(zip, { force: true })
    await rm(staging, { recursive: true, force: true })
  }
}

/** Fetch the newest yt-dlp release into the app data folder when it differs from the installed one.
 * The download must match the release's SHA2-256SUMS, or it is dropped. */
export async function updateYtDlp(installedVersion: string | undefined): Promise<boolean> {
  const target = `${process.platform}-${process.arch}`
  const asset = ASSETS[target]
  if (!asset) return false

  const release = JSON.parse((await getBytes(RELEASES)).toString('utf-8')) as {
    tag_name?: string
    assets?: { name: string; browser_download_url: string }[]
  }
  const tag = release.tag_name
  if (!tag || tag === installedVersion) return false

  const base = `https://github.com/yt-dlp/yt-dlp/releases/download/${tag}`
  const sums = (await getBytes(`${base}/SHA2-256SUMS`)).toString('utf-8')
  const expected = sums
    .split('\n')
    .map((line) => /^([0-9a-f]{64})\s+(.+)$/i.exec(line.trim()))
    .find((match) => match && match[2].trim() === asset)?.[1]
    ?.toLowerCase()
  if (!expected) throw new Error(`${asset} is not listed in ${tag} SHA2-256SUMS`)

  const bytes = await getBytes(`${base}/${asset}`)
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== expected) throw new Error(`${asset}: sha256 mismatch for ${tag}`)

  if (process.platform === 'darwin') await installOnedir(bytes, tag)
  else await installFile(bytes, tag)
  clearYoutubeStatusCache()
  log.info('app', `yt-dlp updated to ${tag}`)
  return true
}

/** macOS used to keep the single-file build in <userData>/youtube/bin; the folder build replaces it. */
async function removeLegacyMacFile(): Promise<void> {
  const bin = join(youtubeDataDir(), 'bin')
  await rm(join(bin, 'yt-dlp'), { force: true }).catch(() => {})
  await rm(join(bin, '.version'), { force: true }).catch(() => {})
}

/** Check for a newer yt-dlp shortly after start and then once a day. Failures are logged, never thrown. */
export function startYtDlpUpdater(
  readInstalledVersion: () => Promise<string | undefined>
): () => void {
  const check = async (): Promise<void> => {
    try {
      if (process.platform === 'darwin') await removeLegacyMacFile()
      const stamp = join(updatedYtDlpDir(), '.version')
      const installed =
        (await readFile(stamp, 'utf-8').catch(() => undefined))?.trim() ||
        (await readInstalledVersion())
      await updateYtDlp(installed)
    } catch (error) {
      log.warn('app', 'yt-dlp update check failed', { error: String(error) })
    }
  }
  const first = setTimeout(() => void check(), FIRST_CHECK_DELAY_MS)
  const timer = setInterval(() => void check(), CHECK_EVERY_MS)
  return () => {
    clearTimeout(first)
    clearInterval(timer)
  }
}
