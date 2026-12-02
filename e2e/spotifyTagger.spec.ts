import { expect, test } from '@playwright/test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { opusCoverSupported, tagFile } from '../src/main/spotify/tagger'
import { verifyAudio } from '../src/main/spotify/verify'
import type { SpotifyTrackMeta } from '../src/shared/spotify'

// Node-only: uses the real ffmpeg from ffmpeg-static, no Electron.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ffmpeg: string = require('ffmpeg-static')

const META: SpotifyTrackMeta = {
  id: '4uLU6hMCjMI75M1A2tKUQC',
  isrc: 'USRC17607839',
  title: 'Test Tone',
  artists: ['Lightning Tester', 'Guest Artist'],
  album: 'Fixture Album',
  trackNumber: 3,
  discNumber: 1,
  durationMs: 3000,
  releaseDate: '2026-12-02'
}
const COMMENT = 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC'

let dir: string
let sineOpus: string
let sineM4a: string
let sineFlac: string
let sineFlac24: string
let cover: string

/** ffmpeg -i prints its info on stderr and exits 1 when there is no output file. */
function ffmpegInfo(file: string): string {
  return spawnSync(ffmpeg, ['-hide_banner', '-i', file]).stderr.toString()
}

function ffmpegMake(args: string[]): void {
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args])
}

test.beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lightning-tagger-'))
  sineOpus = join(dir, 'sine.opus')
  sineM4a = join(dir, 'sine.m4a')
  sineFlac = join(dir, 'sine.flac')
  sineFlac24 = join(dir, 'sine24.flac')
  cover = join(dir, 'cover.jpg')
  const tone = ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3']
  ffmpegMake([...tone, '-c:a', 'libopus', '-b:a', '96k', sineOpus])
  ffmpegMake([...tone, '-c:a', 'aac', '-b:a', '128k', sineM4a])
  ffmpegMake([...tone, '-c:a', 'flac', '-sample_fmt', 's16', '-ar', '44100', sineFlac])
  ffmpegMake([
    ...tone,
    '-c:a',
    'flac',
    '-sample_fmt',
    's32',
    '-ar',
    '96000',
    '-bits_per_raw_sample',
    '24',
    sineFlac24
  ])
  ffmpegMake(['-f', 'lavfi', '-i', 'color=c=red:s=64x64', '-frames:v', '1', cover])
})

test.afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
})

test('tagging writes readable tags and keeps the cover for each container', async () => {
  const cases = [
    {
      input: sineOpus,
      out: 'out.opus',
      attached: opusCoverSupported,
      isrc: true,
      badge: /^OPUS \d+k$/
    },
    // ffmpeg's mov muxer drops ISRC (no atom, and freeform keys are dropped too), so M4A is
    // the one container without an ISRC check. See the note in tagger.ts.
    { input: sineM4a, out: 'out.m4a', attached: true, isrc: false, badge: /^AAC \d+k$/ },
    { input: sineFlac, out: 'out.flac', attached: true, isrc: true, badge: /^FLAC 16\/44\.1$/ },
    { input: sineFlac24, out: 'out24.flac', attached: true, isrc: true, badge: /^FLAC 24\/96$/ }
  ]
  for (const c of cases) {
    const finalPath = join(dir, c.out)
    await tagFile({
      ffmpegPath: ffmpeg,
      input: c.input,
      finalPath,
      meta: META,
      trackTotal: 10,
      coverFile: cover,
      container: 'keep',
      comment: COMMENT,
      lyrics: 'line one\nline two; with = signs # and \\ slash'
    })

    const info = ffmpegInfo(finalPath)
    expect(info, c.out).toMatch(/title\s*:\s*Test Tone/)
    expect(info, c.out).toMatch(/artist\s*:\s*Lightning Tester; Guest Artist/)
    expect(info, c.out).toMatch(/album\s*:\s*Fixture Album/)
    if (c.isrc) expect(info, c.out).toMatch(/ISRC\s*:\s*USRC17607839/)
    expect(info, c.out).toMatch(/track\s*:\s*3\/10/)
    expect(info, c.out).toMatch(/comment\s*:\s*https:\/\/open\.spotify\.com\/track\//)
    if (c.attached) expect(info, c.out).toMatch(/Video: mjpeg.*attached pic/)

    // A pure sine has nothing above 16 kHz, so the spectral check would call its FLAC a lossy source.
    const verified = await verifyAudio(finalPath, ffmpeg, 3000, 1000, { spectral: false })
    expect(verified.ok, c.out).toBe(true)
    if (verified.ok) {
      expect(verified.info.badge, c.out).toMatch(c.badge)
      expect(verified.info.durationMs, c.out).toBeGreaterThan(2900)
      expect(verified.info.durationMs, c.out).toBeLessThan(3100)
    }
  }

  // The finished files are in place and no temp file is left behind.
  const names = await readdir(dir)
  expect(names.filter((n) => n.includes('lightning-tmp'))).toEqual([])
  expect((await stat(join(dir, 'out.opus'))).size).toBeGreaterThan(0)
})

test('mp3 is re-encoded at the bitrate it is given', async () => {
  for (const bitrate of [320, 128]) {
    const finalPath = join(dir, `out-${bitrate}.mp3`)
    await tagFile({
      ffmpegPath: ffmpeg,
      input: sineOpus,
      finalPath,
      meta: META,
      container: 'mp3',
      mp3Bitrate: bitrate,
      comment: COMMENT
    })
    const verified = await verifyAudio(finalPath, ffmpeg, 3000, 1000)
    expect(verified.ok).toBe(true)
    if (verified.ok) {
      expect(verified.info.codec).toBe('mp3')
      // Constant bitrate: the stream reports what was asked for.
      expect(verified.info.kbps).toBe(bitrate)
    }
  }
})

test('spike: an Opus cover is read back from METADATA_BLOCK_PICTURE', async () => {
  // Opus gets no picture stream from us: the only way the cover can show is the comment.
  const finalPath = join(dir, 'spike.opus')
  await tagFile({
    ffmpegPath: ffmpeg,
    input: sineOpus,
    finalPath,
    meta: META,
    coverFile: cover,
    container: 'keep',
    comment: COMMENT
  })
  const info = ffmpegInfo(finalPath)
  expect(info).toMatch(/Video: mjpeg.*attached pic/)
  const bytes = await readFile(finalPath)
  expect(bytes.includes(Buffer.from('METADATA_BLOCK_PICTURE=', 'ascii'))).toBe(true)
})

test('verify rejects a non-audio file renamed .flac', async () => {
  const fake = join(dir, 'fake.flac')
  await writeFile(fake, '<!doctype html><html><body>not audio</body></html>')
  const result = await verifyAudio(fake, ffmpeg, 3000, 1000)
  expect(result).toEqual({ ok: false, reason: 'not-audio' })
})

test('verify rejects a 3 s file expected at 145 s', async () => {
  const result = await verifyAudio(sineOpus, ffmpeg, 145_000, 2000)
  expect(result).toEqual({ ok: false, reason: 'duration' })
})

test('verify reports a missing file as unreadable', async () => {
  const result = await verifyAudio(join(dir, 'missing.opus'), ffmpeg, 3000, 1000)
  expect(result).toEqual({ ok: false, reason: 'unreadable' })
})

test('YouTube Opus in WebM passes the check and is saved as a tagged .opus file', async () => {
  const webm = join(dir, 'yt.webm')
  ffmpegMake(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'libopus', webm])
  const verdict = await verifyAudio(webm, ffmpeg, 3000, 8000)
  expect(verdict.ok).toBe(true)
  if (verdict.ok) expect(verdict.info.badge).toMatch(/^OPUS/)
  const finalPath = join(dir, 'yt-final.opus')
  await tagFile({
    ffmpegPath: ffmpeg,
    input: webm,
    finalPath,
    meta: META,
    container: 'keep',
    comment: COMMENT
  })
  const info = ffmpegInfo(finalPath)
  expect(info).toMatch(/Input #0, ogg/)
  expect(info).toMatch(/title\s*:\s*/i)
})
