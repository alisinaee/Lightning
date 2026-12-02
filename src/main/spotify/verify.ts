// Electron-free. Checks that a downloaded file really is audio and reads its quality from ffmpeg's
// stream info (D9: never from a filename or a server's claim).

import { execFile } from 'node:child_process'
import { open } from 'node:fs/promises'

export interface AudioInfo {
  /** ffmpeg's codec name: opus, aac, mp3, flac, alac, wavpack, ... */
  codec: string
  rate: number
  bits?: number
  kbps?: number
  durationMs: number
  lossless: boolean
  /** 'OPUS 141k', 'AAC 128k', 'MP3 320k', 'FLAC 16/44.1', 'FLAC 24/96'. */
  badge: string
}

export type VerifyResult =
  { ok: true; info: AudioInfo } | { ok: false; reason: 'not-audio' | 'duration' | 'unreadable' }

const LOSSLESS = new Set(['flac', 'alac', 'wavpack'])
const SAMPLE_BITS: Record<string, number> = { s8: 8, u8: 8, s16: 16, s24: 24, s32: 32 }

/** Magic bytes for the containers Lightning accepts. */
export function looksLikeAudio(head: Uint8Array): boolean {
  const text = (start: number, end: number): string =>
    String.fromCharCode(...head.slice(start, end))
  if (head.length < 4) return false
  if (text(0, 4) === 'fLaC' || text(0, 4) === 'OggS') return true
  if (head.length >= 3 && text(0, 3) === 'ID3') return true
  if (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return true
  if (head.length >= 8 && text(4, 8) === 'ftyp') return true
  // WebM / Matroska (EBML): YouTube's Opus audio comes in this container.
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return true
  return false
}

function runFfmpegInfo(ffmpegPath: string, file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      ffmpegPath,
      ['-hide_banner', '-i', file],
      { maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, _stdout, stderr) => {
        // A spawn failure has a string code (ENOENT). A normal ffmpeg exit 1 is expected here.
        if (error && typeof (error as NodeJS.ErrnoException).code === 'string') {
          reject(error)
          return
        }
        resolve(String(stderr))
      }
    )
  })
}

/** Parses ffmpeg's `-i` banner. Returns null when the duration or the audio stream is missing. */
export function parseFfmpegInfo(text: string): Omit<AudioInfo, 'badge' | 'lossless'> | null {
  const dur = /Duration: (\d+):(\d{2}):(\d{2})\.(\d+)/.exec(text)
  if (!dur) return null
  const durationMs =
    Number(dur[1]) * 3_600_000 +
    Number(dur[2]) * 60_000 +
    Number(dur[3]) * 1000 +
    Math.round(Number(`0.${dur[4]}`) * 1000)

  // ffmpeg writes `Stream #0:0[0x1](und): Audio: ...`: an optional [id] and (lang) before the colon.
  const audio = /Stream #\d+:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?: Audio: ([^\r\n]*)/.exec(text)
  if (!audio) return null
  const rest = audio[1]
  const codec = /^([a-z0-9_]+)/i.exec(rest)?.[1].toLowerCase()
  const rate = /(\d+) Hz/.exec(rest)?.[1]
  if (!codec || !rate) return null

  const bitsExplicit = /\((\d+) bit\)/.exec(rest)?.[1]
  const fmt = /, (s8|s16|s24|s32|u8)p?\b/.exec(rest)?.[1]
  const fmtBits = fmt ? SAMPLE_BITS[fmt] : undefined
  const bits = bitsExplicit ? Number(bitsExplicit) : fmtBits
  const kbpsText = /(\d+) kb\/s/.exec(rest)?.[1]

  return {
    codec,
    rate: Number(rate),
    bits,
    kbps: kbpsText ? Number(kbpsText) : undefined,
    durationMs
  }
}

/** The badge shown in the UI, built from parsed stream info only. */
export function qualityBadge(
  info: Pick<AudioInfo, 'codec' | 'rate' | 'bits' | 'kbps' | 'lossless'>
): string {
  const name = info.codec.toUpperCase()
  if (info.lossless) {
    const khz = info.rate / 1000
    return info.bits ? `${name} ${info.bits}/${khz}` : `${name} ${khz}`
  }
  return info.kbps ? `${name} ${info.kbps}k` : name
}

/**
 * Reads the first 12 bytes, then ffmpeg's stream info. `expectedMs` is what Spotify says the
 * track lasts; a file outside `toleranceMs` of that is rejected as `duration`.
 */
export async function verifyAudio(
  file: string,
  ffmpegPath: string,
  expectedMs: number,
  toleranceMs: number
): Promise<VerifyResult> {
  let head: Uint8Array
  let size = 0
  try {
    const handle = await open(file, 'r')
    try {
      const buf = Buffer.alloc(12)
      const { bytesRead } = await handle.read(buf, 0, 12, 0)
      head = buf.subarray(0, bytesRead)
      size = (await handle.stat()).size
    } finally {
      await handle.close()
    }
  } catch {
    return { ok: false, reason: 'unreadable' }
  }
  if (!looksLikeAudio(head)) return { ok: false, reason: 'not-audio' }

  let text: string
  try {
    text = await runFfmpegInfo(ffmpegPath, file)
  } catch {
    return { ok: false, reason: 'unreadable' }
  }
  const parsed = parseFfmpegInfo(text)
  if (!parsed) {
    // Magic bytes passed but ffmpeg found no audio stream: not an audio file after all.
    return { ok: false, reason: /Audio:/.test(text) ? 'unreadable' : 'not-audio' }
  }

  if (expectedMs > 0 && Math.abs(parsed.durationMs - expectedMs) > toleranceMs) {
    return { ok: false, reason: 'duration' }
  }

  const lossless = LOSSLESS.has(parsed.codec)
  // Opus files often carry no bit rate line in the banner. The average over the file is then
  // the honest figure: bytes × 8 over milliseconds gives kb/s.
  const kbps =
    parsed.kbps ??
    (!lossless && parsed.durationMs > 0 ? Math.round((size * 8) / parsed.durationMs) : undefined)
  const withFlags = { ...parsed, kbps, lossless }
  return { ok: true, info: { ...withFlags, badge: qualityBadge(withFlags) } }
}
