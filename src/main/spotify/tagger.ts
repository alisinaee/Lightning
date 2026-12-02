// Electron-free. Writes Spotify tags and cover art into a finished audio file with ffmpeg.
//
// Spike result (Task 5, D10): ffmpeg 6.0 (ffmpeg-static) accepts a METADATA_BLOCK_PICTURE
// ffmetadata line for Opus/Ogg output and writes it as a Vorbis comment; on read-back it shows
// as an attached picture stream. Players (Apple Music, VLC, Foobar, Strawberry) were not run here,
// so that part is still unverified by hand. Opus therefore keeps its cover through this path.
//
// Known gap: ffmpeg's mov/ipod muxer drops ISRC for M4A (no atom mapping; a freeform
// ----:com.apple.iTunes:ISRC key is dropped too). M4A files are tagged without an ISRC.

import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import type { SpotifyTrackMeta } from '../../shared/spotify'

/** Whether an Opus/Ogg output can carry the cover (see the spike note above). */
export const opusCoverSupported = true

export interface TagFileOptions {
  ffmpegPath: string
  /** The downloaded file, already verified. */
  input: string
  /** Where the tagged file ends up. */
  finalPath: string
  meta: SpotifyTrackMeta
  trackTotal?: number
  /** A JPEG or PNG on disk. */
  coverFile?: string
  /** 'keep' copies the source codec; 'mp3' re-encodes to MP3 at `mp3Bitrate`; 'flac' and 'alac'
   * re-encode a lossless source (ALAC goes into an M4A). Never use them on a lossy source. */
  container: 'keep' | 'mp3' | 'flac' | 'alac'
  /** kb/s for 'mp3' (default 320). */
  mp3Bitrate?: number
  /** With 'flac' or 'alac': 16-bit / 44.1 kHz with triangular dither. */
  to1644?: boolean
  comment: string
  lyrics?: string
  signal?: AbortSignal
}

const FORMATS: Record<string, string> = {
  '.opus': 'ogg',
  '.ogg': 'ogg',
  '.m4a': 'ipod',
  '.mp4': 'mp4',
  '.flac': 'flac',
  '.mp3': 'mp3'
}

/** ffmetadata escapes = ; # \ and newlines with a backslash. */
export function escapeFfmetadata(value: string): string {
  return value.replace(/\r/g, '').replace(/[=;#\\\n]/g, (c) => (c === '\n' ? '\\\n' : `\\${c}`))
}

export function ffmetadataText(fields: Array<[string, string | undefined]>): string {
  const lines = [';FFMETADATA1']
  for (const [key, value] of fields) {
    if (value === undefined || value === '') continue
    lines.push(`${key}=${escapeFfmetadata(value)}`)
  }
  return `${lines.join('\n')}\n`
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}

/** The FLAC picture block (type 3, front cover), base64, as Vorbis comments carry it. */
export function pictureBlockBase64(image: Buffer, mime: string): string {
  const mimeBytes = Buffer.from(mime, 'ascii')
  const block = Buffer.concat([
    u32(3),
    u32(mimeBytes.length),
    mimeBytes,
    u32(0), // description, empty
    u32(0), // width (unknown)
    u32(0), // height (unknown)
    u32(0), // depth
    u32(0), // colors
    u32(image.length),
    image
  ])
  return block.toString('base64')
}

/** JPEG or PNG by magic bytes; anything else gives null and no cover is written. */
export function imageMime(image: Buffer): string | null {
  if (image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff) return 'image/jpeg'
  if (image[0] === 0x89 && image[1] === 0x50 && image[2] === 0x4e && image[3] === 0x47) {
    return 'image/png'
  }
  return null
}

const soxrSupport = new Map<string, Promise<boolean>>()

/** Whether this ffmpeg was built with libsoxr (ffmpeg-static is not). */
export function hasSoxr(ffmpegPath: string): Promise<boolean> {
  let known = soxrSupport.get(ffmpegPath)
  if (!known) {
    known = new Promise<boolean>((resolve) => {
      execFile(
        ffmpegPath,
        ['-hide_banner', '-buildconf'],
        { maxBuffer: 1024 * 1024, windowsHide: true },
        (_error, stdout, stderr) => resolve(/--enable-libsoxr/.test(`${stdout}${stderr}`))
      )
    })
    soxrSupport.set(ffmpegPath, known)
  }
  return known
}

/** The filter that takes a hi-res file to 44.1 kHz with triangular dither (soxr when built in). */
export function downconvertFilter(soxr: boolean): string {
  return soxr
    ? 'aresample=resampler=soxr:osr=44100:dither_method=triangular'
    : 'aresample=osr=44100:dither_method=triangular'
}

function runFfmpeg(ffmpegPath: string, args: string[], signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      ffmpegPath,
      ['-hide_banner', ...args],
      { signal, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, _stdout, stderr) => {
        if (!error) return resolve()
        const tail = String(stderr).trim().split('\n').slice(-3).join(' | ')
        reject(new Error(`ffmpeg failed: ${tail || error.message}`))
      }
    )
  })
}

export async function tagFile(opts: TagFileOptions): Promise<void> {
  const { meta, trackTotal, container, signal } = opts
  const sourceExt = extname(opts.input).toLowerCase()
  // YouTube's Opus arrives in WebM; it is copied into an Ogg .opus file, which tags properly.
  const outExt =
    container === 'mp3'
      ? '.mp3'
      : container === 'flac'
        ? '.flac'
        : container === 'alac'
          ? '.m4a'
          : sourceExt === '.webm'
            ? '.opus'
            : sourceExt
  const format = FORMATS[outExt]
  const isOgg = format === 'ogg'
  const tmpFinal = `${opts.finalPath}.lightning-tmp${outExt}`

  const artists = meta.artists.filter(Boolean)
  const fields: Array<[string, string | undefined]> = [
    ['title', meta.title],
    ['artist', artists.length ? artists.join('; ') : undefined],
    ['album_artist', meta.albumArtist ?? artists[0]],
    ['album', meta.album],
    [
      'track',
      meta.trackNumber === undefined
        ? undefined
        : trackTotal
          ? `${meta.trackNumber}/${trackTotal}`
          : String(meta.trackNumber)
    ],
    ['disc', meta.discNumber === undefined ? undefined : String(meta.discNumber)],
    ['date', meta.releaseDate],
    ['ISRC', meta.isrc],
    ['comment', opts.comment],
    ['lyrics', opts.lyrics]
  ]

  const workDir = await mkdtemp(join(tmpdir(), 'lightning-tag-'))
  const metaPath = join(workDir, 'meta.txt')
  try {
    // A file that is not a JPEG or PNG gets no cover rather than failing the track.
    const cover = opts.coverFile ? await readFile(opts.coverFile) : null
    const coverMime = cover ? imageMime(cover) : null
    // Opus/Ogg: the cover rides in the comments. Everything else: an attached picture stream.
    if (isOgg && cover && coverMime) {
      fields.push(['METADATA_BLOCK_PICTURE', pictureBlockBase64(cover, coverMime)])
    }
    const attachCover = !isOgg && !!cover && !!coverMime

    await writeFile(metaPath, ffmetadataText(fields))

    const args = ['-y', '-i', opts.input, '-f', 'ffmetadata', '-i', metaPath]
    if (attachCover && opts.coverFile) args.push('-i', opts.coverFile)
    args.push('-map', '0:a', '-map_metadata', '1', '-map_chapters', '-1')
    if (attachCover && opts.coverFile) {
      args.push('-map', '2', '-disposition:v', 'attached_pic', '-c:v', 'copy')
    }
    if (container === 'mp3') {
      args.push('-c:a', 'libmp3lame', '-b:a', `${opts.mp3Bitrate ?? 320}k`)
    } else if (container === 'flac' || container === 'alac') {
      args.push('-c:a', container)
      if (opts.to1644) {
        args.push(
          '-af',
          downconvertFilter(await hasSoxr(opts.ffmpegPath)),
          '-sample_fmt',
          container === 'alac' ? 's16p' : 's16'
        )
      }
    } else {
      args.push('-c:a', 'copy')
    }
    if (format) args.push('-f', format)
    args.push(tmpFinal)

    try {
      await runFfmpeg(opts.ffmpegPath, args, signal)
      await rename(tmpFinal, opts.finalPath)
    } catch (err) {
      await unlink(tmpFinal).catch(() => undefined)
      throw err
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  }
}
