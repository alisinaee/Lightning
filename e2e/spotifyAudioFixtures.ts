// Real audio fixtures for the Spotify quality tests, made with ffmpeg-static (Node only).
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

// eslint-disable-next-line @typescript-eslint/no-require-imports
export const ffmpeg: string = require('ffmpeg-static')

const run = (args: string[]): void => {
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args])
}

export const FIXTURE_SECONDS = 6

/** White noise, so there is real energy above 16 kHz. 16-bit / 44.1 kHz FLAC. */
export function makeReal16(dir: string, name = 'real16.flac'): string {
  const out = join(dir, name)
  run([
    '-f',
    'lavfi',
    '-i',
    `anoisesrc=a=0.3:d=${FIXTURE_SECONDS}:r=44100:c=white`,
    '-ac',
    '2',
    '-sample_fmt',
    's16',
    out
  ])
  return out
}

/** White noise at 24-bit / 96 kHz FLAC. */
export function makeReal24(dir: string, name = 'real24.flac'): string {
  const out = join(dir, name)
  run([
    '-f',
    'lavfi',
    '-i',
    `anoisesrc=a=0.3:d=${FIXTURE_SECONDS}:r=96000:c=white`,
    '-ac',
    '2',
    '-sample_fmt',
    's32',
    '-bits_per_raw_sample',
    '24',
    out
  ])
  return out
}

/** A FLAC whose audio was low-passed hard at 12 kHz first: a lossy-looking source in a lossless
 * container. (A 20th-order crossover, so nothing is left above 16 kHz.) */
export function makeFake(dir: string, name = 'fake.flac'): string {
  const out = join(dir, name)
  run([
    '-f',
    'lavfi',
    '-i',
    `anoisesrc=a=0.3:d=${FIXTURE_SECONDS}:r=44100:c=white`,
    '-filter_complex',
    '[0:a]acrossover=split=12000:order=20th[lo][hi];[hi]anullsink',
    '-map',
    '[lo]',
    '-ac',
    '2',
    '-sample_fmt',
    's16',
    out
  ])
  return out
}

/** A 30 s sine clip: what a "preview" looks like. */
export function makePreview(dir: string, name = 'preview.flac'): string {
  const out = join(dir, name)
  run([
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=30',
    '-ac',
    '2',
    '-sample_fmt',
    's16',
    out
  ])
  return out
}

/** A lossy Opus file of the same noise (6 s). */
export function makeOpus(dir: string, name = 'lossy.opus'): string {
  const out = join(dir, name)
  run([
    '-f',
    'lavfi',
    '-i',
    `anoisesrc=a=0.3:d=${FIXTURE_SECONDS}:r=48000:c=white`,
    '-c:a',
    'libopus',
    out
  ])
  return out
}

/** A tagged file: extra ffmpeg args pick the codec and the tags. */
export function makeTagged(
  dir: string,
  name: string,
  tags: Record<string, string>,
  codecArgs: string[] = ['-c:a', 'flac', '-sample_fmt', 's16']
): string {
  const out = join(dir, name)
  const meta = Object.entries(tags).flatMap(([k, v]) => ['-metadata', `${k}=${v}`])
  run([
    '-f',
    'lavfi',
    '-i',
    `anoisesrc=a=0.3:d=${FIXTURE_SECONDS}:r=44100:c=white`,
    '-ac',
    '2',
    ...codecArgs,
    ...meta,
    out
  ])
  return out
}
