import { expect, test } from '@playwright/test'
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  utimes,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalLibrary, parseFfmetadata } from '../src/main/spotify/localLibrary'
import { createLibraryProvider } from '../src/main/spotify/providers/library'
import type { ProviderContext } from '../src/main/spotify/providers/types'
import type { SpotifyTrackMeta } from '../src/shared/spotify'
import { ffmpeg, makeReal16, makeTagged } from './spotifyAudioFixtures'

// The local library index and the `library` provider. Node only, no Electron.

let root: string
let music: string
let wrapper: string
let calls: string

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'lightning-spotify-library-'))
  music = join(root, 'music')
  await mkdir(join(music, 'Artist', 'Album'), { recursive: true })
  await mkdir(join(music, 'Other'), { recursive: true })
  makeTagged(join(music, 'Artist', 'Album'), '01 Khooneye Man.flac', {
    title: 'Khooneye Man',
    artist: 'Koorosh',
    ISRC: 'IRABC2000001'
  })
  makeTagged(
    join(music, 'Other'),
    'untagged-isrc.mp3',
    { title: 'Mah Va Mahi', artist: 'Arta; Koorosh' },
    ['-c:a', 'libmp3lame', '-b:a', '192k']
  )
  makeTagged(
    join(music, 'Other'),
    'dup.mp3',
    { title: 'Khooneye Man', artist: 'Koorosh', TSRC: 'IRABC2000001' },
    ['-c:a', 'libmp3lame', '-b:a', '128k']
  )
  await writeFile(join(music, 'Other', 'notes.txt'), 'not audio')
  await writeFile(join(music, 'Other', 'broken.flac'), 'not really flac')
  await mkdir(join(music, '.hidden'))
  makeTagged(join(music, '.hidden'), 'secret.flac', { title: 'Hidden', artist: 'X' })
  // ffmpeg behind a script that counts how often it is called
  calls = join(root, 'calls.log')
  wrapper = join(root, 'ffmpeg-count.sh')
  await writeFile(wrapper, `#!/bin/sh\necho x >> "${calls}"\nexec "${ffmpeg}" "$@"\n`)
  await chmod(wrapper, 0o755)
})

test.afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

const callCount = async (): Promise<number> =>
  (await readFile(calls, 'utf-8').catch(() => '')).split('\n').filter(Boolean).length

const meta = (over: Partial<SpotifyTrackMeta>): SpotifyTrackMeta => ({
  id: 'sp1',
  title: 'Khooneye Man',
  artists: ['Koorosh'],
  album: 'A',
  durationMs: 6000,
  ...over
})

test('ffmetadata text is parsed, escapes and all', () => {
  expect(parseFfmetadata(';FFMETADATA1\ntitle=A\\=B\\;C\nARTIST=Me\nISRC=X')).toEqual({
    title: 'A=B;C',
    artist: 'Me',
    isrc: 'X'
  })
})

test('indexes tags, codec, bits and rate; skips hidden folders, non-audio and broken files', async () => {
  const lib = createLocalLibrary({ file: join(root, 'idx1.json'), ffmpegPath: () => ffmpeg })
  const result = await lib.refresh([music])
  expect(result).toMatchObject({ indexed: 3, added: 3, removed: 0 })
  expect(lib.count()).toBe(3)
  const entry = lib.find(meta({ isrc: 'IRABC2000001' }))
  expect(entry).toMatchObject({
    codec: 'flac',
    bits: 16,
    rate: 44100,
    lossless: true,
    isrc: 'IRABC2000001'
  })
  expect(entry?.path).toContain('01 Khooneye Man.flac')
})

test('matches by ISRC first (best quality wins), then by artist, title and duration ±2 s', async () => {
  const lib = createLocalLibrary({ file: join(root, 'idx2.json'), ffmpegPath: () => ffmpeg })
  await lib.refresh([music])
  // Two files share the ISRC: FLAC beats the 128k MP3.
  expect(
    lib.find(meta({ isrc: 'IRABC2000001', title: 'Wrong Title', artists: ['Nobody'] }))?.codec
  ).toBe('flac')
  // No ISRC on the Spotify side: artist + title (a featured artist on either side is fine).
  const fuzzy = lib.find(
    meta({
      id: 'sp2',
      title: 'Mah Va Mahi',
      artists: ['Arta', 'Koorosh'],
      isrc: undefined,
      durationMs: 7500
    })
  )
  expect(fuzzy?.path).toContain('untagged-isrc.mp3')
  // Title decorations are ignored.
  expect(lib.find(meta({ title: 'Khooneye Man (Remastered 2011)', isrc: undefined }))?.codec).toBe(
    'flac'
  )
  // Duration more than 2 s away, another artist or another title: no match.
  expect(lib.find(meta({ isrc: undefined, durationMs: 9000 }))).toBeUndefined()
  expect(lib.find(meta({ isrc: undefined, artists: ['Somebody Else'] }))).toBeUndefined()
  expect(lib.find(meta({ isrc: undefined, title: 'Totally Different' }))).toBeUndefined()
  // An ISRC match is still held to the duration.
  expect(lib.find(meta({ isrc: 'IRABC2000001', durationMs: 90_000 }))).toBeUndefined()
})

test('a rescan reads only changed files, and the index survives a restart', async () => {
  test.skip(process.platform === 'win32', 'counts the reads with a shell script')
  const file = join(root, 'idx3.json')
  const lib = createLocalLibrary({ file, ffmpegPath: () => wrapper })
  await lib.refresh([music])
  expect(await callCount()).toBeGreaterThanOrEqual(3)

  const again = createLocalLibrary({ file, ffmpegPath: () => wrapper })
  await again.load()
  expect(again.count()).toBe(3)
  // A new run tries the one unreadable file once more; the three indexed files are not read.
  const same = await again.refresh([music])
  expect(same).toMatchObject({ indexed: 3, added: 0, removed: 0 })
  const first = await callCount()
  expect(first).toBeLessThanOrEqual(5)
  await again.refresh([music])
  expect(await callCount()).toBe(first)

  // one file changes, one is removed
  const changed = join(music, 'Other', 'untagged-isrc.mp3')
  const later = new Date(Date.now() + 60_000)
  await utimes(changed, later, later)
  await copyFile(join(music, 'Other', 'dup.mp3'), join(root, 'spare.mp3'))
  await rm(join(music, 'Other', 'dup.mp3'))
  const next = await again.refresh([music])
  expect(next).toMatchObject({ indexed: 2, added: 1, removed: 1 })
  expect(await callCount()).toBe(first + 1)
  // a folder taken out of the list drops its files
  expect((await again.refresh([join(music, 'Artist')])).indexed).toBe(1)
  await copyFile(join(root, 'spare.mp3'), join(music, 'Other', 'dup.mp3'))
})

test('the library provider copies the match and leaves the original alone; no match, no copy', async () => {
  const lib = createLocalLibrary({ file: join(root, 'idx4.json'), ffmpegPath: () => ffmpeg })
  await lib.refresh([music])
  const provider = createLibraryProvider({ library: lib, folders: () => [music] })
  expect(await provider.available()).toBe(true)
  const tmpDir = await mkdtemp(join(root, 'tmp-'))
  const ctx = (track: SpotifyTrackMeta): ProviderContext =>
    ({
      track,
      state: { i: 0, s: 'queued' },
      container: 'auto',
      tmpDir,
      signal: new AbortController().signal,
      onPhase: () => {},
      onProgress: () => {}
    }) as ProviderContext
  const hit = await provider.fetch(ctx(meta({ isrc: 'IRABC2000001' })))
  expect(hit.ok).toBe(true)
  if (hit.ok) {
    expect(hit.file.endsWith('.flac')).toBe(true)
    expect((await readFile(hit.file)).length).toBeGreaterThan(1000)
  }
  expect(await readdir(join(music, 'Artist', 'Album'))).toEqual(['01 Khooneye Man.flac'])
  expect(await provider.fetch(ctx(meta({ title: 'Not Here', isrc: undefined })))).toEqual({
    ok: false,
    kind: 'no-match'
  })
  const empty = createLibraryProvider({ library: lib, folders: () => [] })
  expect(await empty.available()).toBe(false)
  void makeReal16
})
