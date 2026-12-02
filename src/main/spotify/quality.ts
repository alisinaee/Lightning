// Electron-free. Ranks verified files for the "best" quality rule and decides what a job writes
// (the plan, P2-C): hi-res > lossless > lossy by bit rate; a fake lossless file counts as lossy.

import {
  isHiRes,
  type SpotifyHiresMode,
  type SpotifyJobContainer,
  type SpotifyProviderId
} from '../../shared/spotify'
import type { AudioInfo } from './verify'

type Facts = Pick<AudioInfo, 'codec' | 'rate' | 'bits' | 'kbps' | 'lossless' | 'fake'>

const HIRES_BASE = 2_000_000
const LOSSLESS_BASE = 1_000_000
/** A lossless container with a lossy source and no known bit rate. */
const FAKE_RANK = 96

/** Higher is better. Genuine lossless beats every lossy file; hi-res beats plain lossless. */
export function qualityRank(info: Facts): number {
  if (info.fake || !info.lossless) return info.fake ? FAKE_RANK : (info.kbps ?? 0)
  const depth = (info.bits ?? 16) * ((info.rate || 44100) / 1000)
  return (isHiRes(info.bits, info.rate) ? HIRES_BASE : LOSSLESS_BASE) + depth
}

/** The best a file can be: nothing is worth trying after it. */
export function isTopQuality(info: Facts): boolean {
  return info.lossless === true && isHiRes(info.bits, info.rate)
}

/** Sources that can never give a lossless file are skipped by "lossless only". */
export const isLosslessCapable = (id: SpotifyProviderId): boolean =>
  id === 'server' || id === 'tool' || id === 'library'

export interface OutputPlan {
  /** Extension of the final file, with the dot. */
  ext: string
  /** 'keep' copies the source codec; the others re-encode. */
  codec: 'keep' | 'mp3' | 'flac' | 'alac'
  /** Make a hi-res file 16-bit / 44.1 kHz (with dither). */
  to1644: boolean
  /** English source string: why the file is not in the format that was asked for. */
  note?: string
}

/**
 * What to write for a verified source (D9: nothing lossy ever becomes FLAC or ALAC).
 * FLAC and ALAC are only made from a genuinely lossless source; a lossy (or fake) one keeps its
 * own codec and the plan says so. A lossless source in any other format is kept as it is.
 */
export function planOutput(
  container: SpotifyJobContainer,
  info: Facts,
  hiresMode: SpotifyHiresMode,
  sourceExt: string
): OutputPlan {
  const ext = sourceExt.toLowerCase()
  const keepExt = ext === '.webm' || !ext ? '.opus' : ext
  if (container === 'mp3') return { ext: '.mp3', codec: 'mp3', to1644: false }
  const genuine = info.lossless === true && !info.fake
  const wantsLossless = container === 'flac' || container === 'alac'
  if (wantsLossless && !genuine) {
    return {
      ext: keepExt,
      codec: 'keep',
      to1644: false,
      note: info.fake
        ? 'Kept as it is: not truly lossless'
        : 'Kept as it is: the source is not lossless'
    }
  }
  const to1644 = genuine && hiresMode === '16-44' && isHiRes(info.bits, info.rate)
  // The codec a lossless file ends up in: the asked-for one, else its own (wavpack becomes FLAC
  // when it must be re-encoded).
  const target: 'flac' | 'alac' | undefined = wantsLossless
    ? (container as 'flac' | 'alac')
    : genuine && to1644
      ? info.codec === 'alac'
        ? 'alac'
        : 'flac'
      : undefined
  if (!target) return { ext: keepExt, codec: 'keep', to1644: false }
  if (info.codec === target && !to1644) return { ext: keepExt, codec: 'keep', to1644: false }
  return { ext: target === 'flac' ? '.flac' : '.m4a', codec: target, to1644 }
}
