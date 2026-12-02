// The person's own music folders, indexed so a Spotify track they already own is copied instead of
// downloaded. Electron-free. userData/spotify/library-index.json holds, per audio file, its tags
// (ISRC, artist, title) and what ffmpeg reads (duration, codec, bits, rate); a rescan only reads
// files whose mtime or size changed. Matching: ISRC first, then artist + title with the duration
// within 2 s.

import { execFile } from 'node:child_process'
import { readdir, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { SpotifyTrackMeta } from '../../shared/spotify'
import { readJson, updateJson } from '../jsonFile'
import { normalize, splitTitle, titleFit } from './match'
import { qualityRank } from './quality'
import { parseFfmpegInfo } from './verify'

const AUDIO = new Set(['.flac', '.m4a', '.mp4', '.mp3', '.ogg', '.opus', '.oga'])
const LOSSLESS = new Set(['flac', 'alac', 'wavpack'])
const INDEX_CONCURRENCY = 3
const MAX_DEPTH = 12
const MAX_FILES = 200_000
export const DURATION_TOLERANCE_MS = 2000
const VERSION = 1

export interface LibraryEntry {
  path: string
  mtimeMs: number
  size: number
  isrc?: string
  artist: string
  title: string
  durationMs: number
  codec: string
  bits?: number
  rate: number
  kbps?: number
  lossless: boolean
}

export interface LocalLibraryDeps {
  /** userData/spotify/library-index.json */
  file: string
  ffmpegPath: () => string | undefined
  log?: (message: string, data?: Record<string, unknown>) => void
}

export interface ScanResult {
  indexed: number
  added: number
  removed: number
}

export interface LocalLibrary {
  load(): Promise<void>
  /** Indexes the folders (only changed files are read) and drops what is gone or out of scope. */
  refresh(folders: string[], signal?: AbortSignal): Promise<ScanResult>
  count(): number
  scanning(): boolean
  /** The best file for a track: ISRC first, then artist + title with the duration within 2 s. */
  find(track: SpotifyTrackMeta): LibraryEntry | undefined
}

/** ffmpeg's ffmetadata dump escapes = ; # \ and newlines with a backslash. */
export function parseFfmetadata(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith(';') || !raw.includes('=')) continue
    // The first unescaped '=' separates the key.
    let at = -1
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === '\\') i++
      else if (raw[i] === '=') {
        at = i
        break
      }
    }
    if (at < 1) continue
    const unescape = (v: string): string => v.replace(/\\(.)/g, '$1')
    const key = unescape(raw.slice(0, at)).toLowerCase()
    if (!(key in out)) out[key] = unescape(raw.slice(at + 1))
  }
  return out
}

function runFfmpeg(ffmpegPath: string, file: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      ffmpegPath,
      ['-hide_banner', '-nostats', '-i', file, '-vn', '-f', 'ffmetadata', '-'],
      { maxBuffer: 8 * 1024 * 1024, windowsHide: true, timeout: 30_000 },
      (error, stdout, stderr) => {
        // ffmpeg exits non-zero for some files that still print their info; only a spawn failure
        // (string code) or a timeout is fatal.
        if (error && (typeof (error as NodeJS.ErrnoException).code === 'string' || error.killed)) {
          reject(error)
          return
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) })
      }
    )
  })
}

/** Tags and stream info of one file, or null when it is not readable audio. */
export async function readAudioFile(
  ffmpegPath: string,
  path: string,
  size: number,
  mtimeMs: number
): Promise<LibraryEntry | null> {
  let out: { stdout: string; stderr: string }
  try {
    out = await runFfmpeg(ffmpegPath, path)
  } catch {
    return null
  }
  const info = parseFfmpegInfo(out.stderr)
  if (!info) return null
  const tags = parseFfmetadata(out.stdout)
  const lossless = LOSSLESS.has(info.codec)
  const kbps =
    info.kbps ??
    (!lossless && info.durationMs > 0 ? Math.round((size * 8) / info.durationMs) : undefined)
  const isrc = (tags.isrc ?? tags.tsrc ?? '').replace(/[\s-]/g, '').toUpperCase()
  return {
    path,
    mtimeMs,
    size,
    isrc: /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(isrc) ? isrc : undefined,
    artist: tags.artist ?? tags.album_artist ?? '',
    title: tags.title ?? '',
    durationMs: info.durationMs,
    codec: info.codec,
    bits: info.bits,
    rate: info.rate,
    kbps,
    lossless
  }
}

async function listAudio(
  folder: string,
  out: string[],
  depth: number,
  signal?: AbortSignal
): Promise<void> {
  if (depth > MAX_DEPTH || out.length >= MAX_FILES || signal?.aborted) return
  let items
  try {
    items = await readdir(folder, { withFileTypes: true })
  } catch {
    return
  }
  for (const item of items) {
    if (item.name.startsWith('.')) continue
    const path = join(folder, item.name)
    // Symbolic links are not followed, so a loop cannot trap the scan.
    if (item.isDirectory()) await listAudio(path, out, depth + 1, signal)
    else if (item.isFile() && AUDIO.has(extname(item.name).toLowerCase())) out.push(path)
    if (out.length >= MAX_FILES) return
  }
}

const rankOf = (entry: LibraryEntry): number =>
  qualityRank({
    codec: entry.codec,
    rate: entry.rate,
    bits: entry.bits,
    kbps: entry.kbps,
    lossless: entry.lossless
  })

export function createLocalLibrary(deps: LocalLibraryDeps): LocalLibrary {
  let entries: LibraryEntry[] = []
  let byIsrc = new Map<string, LibraryEntry[]>()
  let running: Promise<ScanResult> | undefined
  // Files ffmpeg could not read, by "mtime:size", so a rescan does not try them again (this run).
  const unreadable = new Map<string, string>()

  const reindex = (): void => {
    byIsrc = new Map()
    for (const entry of entries) {
      if (!entry.isrc) continue
      const list = byIsrc.get(entry.isrc) ?? []
      list.push(entry)
      byIsrc.set(entry.isrc, list)
    }
  }

  async function load(): Promise<void> {
    const raw = await readJson(deps.file)
    const list = (raw as { entries?: unknown } | undefined)?.entries
    entries = []
    if ((raw as { version?: unknown } | undefined)?.version === VERSION && Array.isArray(list)) {
      for (const item of list) {
        const e = item as Partial<LibraryEntry>
        if (
          typeof e?.path === 'string' &&
          typeof e.mtimeMs === 'number' &&
          typeof e.size === 'number' &&
          typeof e.durationMs === 'number' &&
          typeof e.codec === 'string' &&
          typeof e.rate === 'number'
        ) {
          entries.push(e as LibraryEntry)
        }
      }
    }
    reindex()
  }

  async function scan(folders: string[], signal?: AbortSignal): Promise<ScanResult> {
    const ffmpeg = deps.ffmpegPath()
    const files: string[] = []
    for (const folder of folders) await listAudio(folder, files, 0, signal)
    const known = new Map(entries.map((entry) => [entry.path, entry]))
    const next: LibraryEntry[] = []
    const todo: string[] = []
    let added = 0
    await Promise.all(
      files.map(async (path) => {
        const info = await stat(path).catch(() => null)
        if (!info) return
        const old = known.get(path)
        if (old && old.mtimeMs === info.mtimeMs && old.size === info.size) next.push(old)
        else if (unreadable.get(path) !== `${info.mtimeMs}:${info.size}`) todo.push(path)
      })
    )
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < todo.length && !signal?.aborted && ffmpeg) {
        const path = todo[cursor++]
        const info = await stat(path).catch(() => null)
        if (!info) continue
        const entry = await readAudioFile(ffmpeg, path, info.size, info.mtimeMs)
        if (entry) {
          next.push(entry)
          added++
        } else {
          unreadable.set(path, `${info.mtimeMs}:${info.size}`)
        }
      }
    }
    await Promise.all(Array.from({ length: INDEX_CONCURRENCY }, worker))
    if (signal?.aborted) return { indexed: entries.length, added: 0, removed: 0 }
    next.sort((a, b) => (a.path < b.path ? -1 : 1))
    const kept = new Set(next.map((entry) => entry.path))
    const removed = entries.filter((entry) => !kept.has(entry.path)).length
    entries = next
    reindex()
    await updateJson(deps.file, () => ({ version: VERSION, entries })).catch((error: unknown) =>
      deps.log?.('library index not saved', { error: String(error) })
    )
    return { indexed: entries.length, added, removed }
  }

  function candidates(track: SpotifyTrackMeta): LibraryEntry[] {
    const close = (e: LibraryEntry): boolean =>
      track.durationMs <= 0 || Math.abs(e.durationMs - track.durationMs) <= DURATION_TOLERANCE_MS
    if (track.isrc) {
      const same = (byIsrc.get(track.isrc.toUpperCase()) ?? []).filter(close)
      if (same.length > 0) return same
    }
    const first = normalize(track.artists[0] ?? '')
    if (!first || !normalize(track.title)) return []
    return entries.filter((e) => {
      if (!e.title || !close(e)) return false
      const artist = ` ${normalize(e.artist)} `
      const artists = track.artists.map((a) => normalize(a)).filter(Boolean)
      if (!artists.some((a) => artist.includes(` ${a} `))) return false
      const fit = titleFit(track, splitTitle(e.title).core)
      return fit.recall === 1 && fit.leftover === 0
    })
  }

  return {
    load,
    refresh(folders, signal) {
      // One scan at a time; a second request waits for it and then runs again.
      const previous = running ?? Promise.resolve({ indexed: 0, added: 0, removed: 0 })
      const run = previous.catch(() => undefined).then(() => scan(folders, signal))
      running = run
      void run
        .finally(() => {
          if (running === run) running = undefined
        })
        .catch(() => undefined)
      return run
    },
    count: () => entries.length,
    scanning: () => running !== undefined,
    find(track) {
      const list = candidates(track)
      if (list.length === 0) return undefined
      return [...list].sort(
        (a, b) =>
          rankOf(b) - rankOf(a) ||
          Math.abs(a.durationMs - track.durationMs) - Math.abs(b.durationMs - track.durationMs)
      )[0]
    }
  }
}
