import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { app } from 'electron'
import type { ResolvedPrefs } from '../../shared/types'
import type { YoutubeStatus } from '../../shared/youtube'

/** Set once the updated yt-dlp is seen; cleared with the status cache after an update. */
let updatedYtDlpSeen = false

/**
 * macOS runs the PyInstaller ONEDIR build (yt-dlp_macos.zip): a folder with the executable and its
 * _internal files, already extracted. The single-file build unpacks Python and its libraries into a
 * fresh temp folder on every run, and macOS then checks all of them again, about 15 s each time;
 * the folder is checked once and starts in well under a second.
 */
export const MAC_ONEDIR_EXE = 'yt-dlp_macos'

/** Where the updater puts a newer yt-dlp: a folder on macOS (the executable inside), a file elsewhere. */
export function updatedYtDlpDir(): string {
  const bin = join(youtubeDataDir(), 'bin')
  return process.platform === 'darwin' ? join(bin, 'yt-dlp-macos') : bin
}

export function updatedYtDlpPath(): string {
  const name =
    process.platform === 'darwin'
      ? MAC_ONEDIR_EXE
      : process.platform === 'win32'
        ? 'yt-dlp.exe'
        : 'yt-dlp'
  return join(updatedYtDlpDir(), name)
}

export function ytDlpExecutable(): string {
  const name =
    process.platform === 'darwin'
      ? MAC_ONEDIR_EXE
      : process.platform === 'win32'
        ? 'yt-dlp.exe'
        : 'yt-dlp'
  // A newer yt-dlp fetched by the updater (see updater.ts) wins over the one shipped with the app.
  const updated = updatedYtDlpPath()
  if (updatedYtDlpSeen || existsSync(updated)) {
    updatedYtDlpSeen = true
    return updated
  }
  return app.isPackaged
    ? join(process.resourcesPath, 'yt-dlp', name)
    : join(app.getAppPath(), 'vendor', 'yt-dlp', `${process.platform}-${process.arch}`, name)
}

let ffmpegFound: string | undefined

export function ffmpegExecutable(): string | undefined {
  if (ffmpegFound) return ffmpegFound
  ffmpegFound = findFfmpeg()
  return ffmpegFound
}

function findFfmpeg(): string | undefined {
  // 1. Packaged ffmpeg
  if (app.isPackaged) {
    const packaged = join(
      process.resourcesPath,
      'ffmpeg',
      process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
    )
    if (existsSync(packaged)) return packaged
  }

  // 2. Linux from the sources: the build scripts/fetch-ffmpeg.mjs puts in vendor/. ffmpeg-static's
  //    own crashes there on every MPEG-TS file, so it is only the last resort.
  if (!app.isPackaged && process.platform === 'linux') {
    const fetched = join(app.getAppPath(), 'vendor', 'ffmpeg', `linux-${process.arch}`, 'ffmpeg')
    if (existsSync(fetched)) return fetched
  }

  // 3. ffmpeg-static from node_modules
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ffmpegStatic = require('ffmpeg-static')
    if (typeof ffmpegStatic === 'string') {
      // Inside app.asar a binary can be found but not run, so yt-dlp could not merge with it.
      // electron-builder unpacks ffmpeg next to the archive; use that copy.
      const runnable = ffmpegStatic.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
      if (existsSync(runnable)) return runnable
    }
  } catch {
    // ignore
  }

  return undefined
}

export function youtubeDataDir(): string {
  return join(app.getPath('userData'), 'youtube')
}

export function proxyArg(prefs: ResolvedPrefs): string | undefined {
  if (prefs.proxyMode !== 'manual') return undefined
  const withScheme = (value: string | undefined, scheme: string): string | undefined => {
    const text = value?.trim()
    if (!text) return undefined
    return /^[a-z0-9+.-]+:\/\//i.test(text) ? text : `${scheme}://${text}`
  }
  return (
    withScheme(prefs.proxySocks, 'socks5') ??
    withScheme(prefs.proxyHttps, 'http') ??
    withScheme(prefs.proxyHttp, 'http')
  )
}

export function ytDlpEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    NO_COLOR: '1'
  }
  const ffmpeg = ffmpegExecutable()
  if (ffmpeg) {
    env.PATH = `${join(ffmpeg, '..')}${delimiter}${process.env.PATH ?? ''}`
  }
  return env
}

// yt-dlp only enables Deno as a JavaScript runtime by default. Without any runtime,
// YouTube extraction warns and can stall while it retries, so point it at a Node
// binary when one exists. A packaged Electron app is launched by launchd/Finder with a
// minimal PATH, so common install locations are checked explicitly.
const NODE_CANDIDATES = ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']

let nodeFound: string | undefined

export function nodeRuntimePath(): string | undefined {
  if (nodeFound) return nodeFound
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const candidates = [
    ...pathDirs.map((dir) => join(dir, process.platform === 'win32' ? 'node.exe' : 'node')),
    ...NODE_CANDIDATES
  ]
  nodeFound = candidates.find((candidate) => existsSync(candidate))
  return nodeFound
}

export function spawnYtDlp(args: string[], options: SpawnOptions = {}): ChildProcess {
  const ffmpeg = ffmpegExecutable()
  const finalArgs = [...args]
  if (ffmpeg && !finalArgs.includes('--ffmpeg-location') && !finalArgs.includes('--version')) {
    finalArgs.unshift('--ffmpeg-location', ffmpeg)
  }
  const node = nodeRuntimePath()
  if (node && !finalArgs.includes('--js-runtimes')) {
    finalArgs.unshift('--js-runtimes', `node:${node}`)
  }
  return spawn(ytDlpExecutable(), finalArgs, {
    ...options,
    env: { ...ytDlpEnv(), ...options.env },
    windowsHide: true
  })
}

export function runYtDlp(
  args: string[],
  timeoutMs = 60_000
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess
    try {
      child = spawnYtDlp(args)
    } catch (error) {
      reject(error)
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d) => (stdout += d))
    child.stderr?.on('data', (d) => (stderr += d))
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      const lastLine = stderr.trim().split('\n').pop()
      const hint = lastLine ? `: ${lastLine}` : ''
      reject(new Error(`yt-dlp timed out after ${timeoutMs}ms${hint}`))
    }, timeoutMs)
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

let cachedStatus: YoutubeStatus | undefined

export async function getYoutubeStatus(): Promise<YoutubeStatus> {
  const exe = ytDlpExecutable()
  const exists = existsSync(exe)
  if (!exists) {
    return { binary: false, ffmpeg: false }
  }
  if (cachedStatus && cachedStatus.binary) {
    return cachedStatus
  }

  let fallbackVersion: string | undefined
  try {
    const versionFile = join(exe, '..', '.version')
    if (existsSync(versionFile)) {
      fallbackVersion = (await readFile(versionFile, 'utf-8')).trim()
    }
  } catch {
    // ignore
  }

  try {
    // The first run of a new macOS folder build is checked by the system for up to a minute.
    const { code, stdout } = await runYtDlp(
      ['--version'],
      process.platform === 'darwin' ? 120_000 : 30_000
    )
    const version = code === 0 && stdout.trim() ? stdout.trim() : fallbackVersion
    cachedStatus = {
      binary: code === 0 || fallbackVersion !== undefined,
      version: version || fallbackVersion,
      ffmpeg: ffmpegExecutable() !== undefined
    }
    return cachedStatus
  } catch {
    if (fallbackVersion) {
      cachedStatus = {
        binary: true,
        version: fallbackVersion,
        ffmpeg: ffmpegExecutable() !== undefined
      }
      return cachedStatus
    }
    return { binary: false, ffmpeg: ffmpegExecutable() !== undefined }
  }
}

/**
 * The yt-dlp and ffmpeg status without running anything: the cached one when there is one, else
 * what the files on disk say. For answers that must be fast; getYoutubeStatus() fills the cache.
 */
export function peekYoutubeStatus(): YoutubeStatus {
  if (cachedStatus && cachedStatus.binary) return cachedStatus
  return { binary: existsSync(ytDlpExecutable()), ffmpeg: ffmpegExecutable() !== undefined }
}

/** Forget the cached yt-dlp version so the next status check reads the binary again. */
export function clearYoutubeStatusCache(): void {
  cachedStatus = undefined
  updatedYtDlpSeen = false
}
