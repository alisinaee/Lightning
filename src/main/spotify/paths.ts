// File and folder names for Spotify downloads. Pure (no Electron), so the tests import it directly.

import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fitFileName } from '../../shared/fileNames'
import type { SpotifyNamePattern, SpotifyTrackMeta } from '../../shared/spotify'

// Appended to a name while it is being written. Counted in the length budget so temp names fit too.
const TEMP_SUFFIX = '.lightning-tmp'
const MAX_EXTENSION_BYTES = 32
const PATTERNS: readonly SpotifyNamePattern[] = [
  '{artist} - {title}',
  '{n} - {artist} - {title}',
  '{title}'
]
const RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i

const byteLength = (text: string): number => new TextEncoder().encode(text).length

/**
 * One name part made safe for Windows and macOS: `/ \ : * ? " < > |` and control characters
 * become spaces, runs of spaces collapse, trailing dots and spaces go, and a reserved device name
 * (CON, NUL, COM1...) gets a trailing underscore. Empty becomes 'Untitled'.
 */
export function sanitizePart(text: string): string {
  let value = text
    .replace(/[\\/:*?"<>|]/g, ' ')
    // eslint-disable-next-line no-control-regex -- control characters are exactly what it strips
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  value = value.replace(/[. ]+$/, '')
  const dot = value.indexOf('.')
  const stem = dot === -1 ? value : value.slice(0, dot)
  if (RESERVED.test(stem)) value = `${stem}_${value.slice(stem.length)}`
  return value === '' ? 'Untitled' : value
}

/**
 * The file name for one track. `index` is the track's 1-based position in the collection, padded
 * to the width of `total`. With `multiDisc`, the number reads `{disc}-{n}`. `ext` may be given
 * with or without its dot. The base is cut by whole UTF-8 characters so that the name, the
 * " (9999)" a clash adds and the temp suffix all fit the 255-byte limit.
 */
export function trackFileName(
  pattern: SpotifyNamePattern,
  meta: SpotifyTrackMeta,
  index: number,
  total: number,
  multiDisc: boolean,
  ext: string
): string {
  const template = PATTERNS.includes(pattern) ? pattern : '{artist} - {title}'
  const width = String(Math.max(total, 1)).length
  const number = String(index).padStart(width, '0')
  const n = multiDisc ? `${Math.max(1, meta.discNumber ?? 1)}-${number}` : number
  const artistName = meta.artists[0]?.trim() ? sanitizePart(meta.artists[0]) : 'Unknown Artist'
  const values: Record<string, string> = {
    n,
    artist: artistName,
    title: sanitizePart(meta.title)
  }
  // One pass, so a value that itself contains "{title}" is never replaced again.
  const name = template.replace(/\{(n|artist|title)\}/g, (_, key: string) => values[key])
  const dottedExt = ext.startsWith('.') ? ext : `.${ext}`
  const fitted = fitFileName(`${name}${dottedExt}`, { suffix: TEMP_SUFFIX, extension: true })
  const base = fitted.base.replace(/[. ]+$/, '')
  return `${base || 'Untitled'}${fitted.ext}`
}

/** A collection's folder name: a safe name, cut to the 255-byte limit. */
export function collectionFolderName(title: string): string {
  const fitted = fitFileName(sanitizePart(title), { suffix: '', extension: false })
  return sanitizePart(fitted.base)
}

/**
 * The folder a job writes into. A single track, or any job with `perCollection` off, goes straight
 * into `base`. Otherwise each collection gets its own folder under `base`.
 */
export function jobDir(
  base: string,
  title: string,
  perCollection: boolean,
  isSingleTrack: boolean
): string {
  if (!perCollection || isSingleTrack) return base
  return join(base, collectionFolderName(title))
}

/**
 * The full path of a file, at most `max` UTF-16 units long (Windows MAX_PATH is 260 with the
 * terminator). The name's base is shortened first, by whole code points, and its extension is
 * kept. Throws when the folder alone leaves no room for a name.
 */
export function fitWindowsPath(dir: string, name: string, max = 250): string {
  const full = join(dir, name)
  if (full.length <= max) return full

  const dot = name.lastIndexOf('.')
  const ext = dot > 0 && byteLength(name.slice(dot)) <= MAX_EXTENSION_BYTES ? name.slice(dot) : ''
  const base = Array.from(name.slice(0, name.length - ext.length))
  // join(dir, 'x') ends in the separator, so its prefix is the folder and the separator.
  const head = join(dir, 'x').slice(0, -1)
  const budget = max - head.length - ext.length

  while (base.length > 0 && base.join('').length > budget) base.pop()
  const kept = base.join('').replace(/[. ]+$/, '')
  if (kept === '') throw new Error('The folder path is too long for a file name on Windows.')
  return `${head}${kept}${ext}`
}

/** Throws unless `file` resolves to a path inside `dir`. A relative `file` is taken from `dir`. */
export function assertInside(dir: string, file: string): void {
  const root = resolve(dir)
  const target = resolve(root, file)
  const rel = relative(root, target)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Refusing to write outside the job folder: ${file}`)
  }
}
