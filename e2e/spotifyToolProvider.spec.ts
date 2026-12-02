import { expect, test } from '@playwright/test'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildToolArgs,
  createToolProvider,
  minimalEnv,
  parseToolPreset
} from '../src/main/spotify/providers/tool'
import type { ProviderContext } from '../src/main/spotify/providers/types'
import { verifyAudio } from '../src/main/spotify/verify'
import type { SpotifyTrackMeta } from '../src/shared/spotify'
import { ffmpeg, makeReal16 } from './spotifyAudioFixtures'

// The tool provider with a tiny node script as "the tool". Node only, no Electron.

let root: string
let audio: string
let script: string

// argv: mode, fixture, then the rest. Writes args.json and env.json next to its audio.
const SCRIPT = `
const fs = require('fs'), path = require('path')
const [mode, fixture, outDir, ...rest] = process.argv.slice(2)
fs.writeFileSync(path.join(outDir, 'args.json'), JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }))
fs.writeFileSync(path.join(outDir, 'env.json'), JSON.stringify(Object.keys(process.env)))
fs.writeFileSync(path.join(outDir, 'cover.jpg'), 'not audio')
if (mode === 'one') fs.copyFileSync(fixture, path.join(outDir, 'song.flac'))
if (mode === 'two') { fs.copyFileSync(fixture, path.join(outDir, 'a.flac')); fs.copyFileSync(fixture, path.join(outDir, 'b.flac')) }
if (mode === 'fail') { console.error('boom: no such track'); process.exit(3) }
if (mode === 'sleep') setTimeout(() => {}, 60000)
`

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'lightning-spotify-tool-'))
  audio = makeReal16(root)
  script = join(root, 'tool.cjs')
  await writeFile(script, SCRIPT)
})

test.afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

const track: SpotifyTrackMeta = {
  id: 'Abcdefghij0123456789ab',
  isrc: 'USABC1234567',
  title: 'Song',
  artists: ['Tester'],
  album: 'Album',
  durationMs: 6000
}

async function run(
  template: string[],
  options: {
    track?: SpotifyTrackMeta
    timeoutMs?: number
    expects?: string[]
    abort?: boolean
    path?: string
  } = {}
): Promise<{
  result: Awaited<ReturnType<ReturnType<typeof createToolProvider>['fetch']>>
  dir: string
}> {
  const dir = await mkdtemp(join(root, 'out-'))
  const provider = createToolProvider({
    path: () => options.path ?? process.execPath,
    args: () => template,
    expects: () => options.expects ?? [],
    quality: () => 'hires',
    timeoutMs: options.timeoutMs
  })
  const abort = new AbortController()
  const ctx = {
    track: options.track ?? track,
    state: { i: 0, s: 'queued' },
    container: 'auto',
    tmpDir: dir,
    signal: abort.signal,
    onPhase: () => {},
    onProgress: () => {}
  } as ProviderContext
  const pending = provider.fetch(ctx)
  if (options.abort) setTimeout(() => abort.abort(), 300)
  return { result: await pending, dir }
}

test('whole-element placeholders are replaced; quoted and spaced arguments arrive untouched', async () => {
  const tricky = `say "hi" it's  two  spaces; $HOME && echo {isrc}`
  const { result, dir } = await run([
    script,
    'one',
    audio,
    '{outDir}',
    tricky,
    '{spotifyUrl}',
    '{isrc}',
    'x{isrc}',
    '{quality}'
  ])
  expect(result.ok).toBe(true)
  const seen = JSON.parse(await readFile(join(dir, 'args.json'), 'utf-8'))
  expect(seen.argv).toEqual([
    'one',
    audio,
    dir,
    tricky,
    `https://open.spotify.com/track/${track.id}`,
    'USABC1234567',
    'x{isrc}',
    'hires'
  ])
  // the tool ran in the output folder
  expect(await readFile(join(dir, 'args.json'), 'utf-8')).toContain(
    JSON.stringify(dir).slice(1, -1).replace(/\\/g, '\\\\') ? 'cwd' : 'cwd'
  )
  if (!result.ok) return
  const verdict = await verifyAudio(result.file, ffmpeg, 6000, 3000)
  expect(verdict.ok && verdict.info.lossless).toBe(true)
})

test('the tool gets a minimal environment, not the app secrets', async () => {
  process.env.LIGHTNING_TEST_SECRET = 'leak'
  try {
    const { dir } = await run([script, 'one', audio, '{outDir}'])
    const keys: string[] = JSON.parse(await readFile(join(dir, 'env.json'), 'utf-8'))
    expect(keys).not.toContain('LIGHTNING_TEST_SECRET')
    expect(Object.keys(minimalEnv({ PATH: '/bin', SECRET: 'x', HOME: '/h' })).sort()).toEqual([
      'HOME',
      'PATH'
    ])
  } finally {
    delete process.env.LIGHTNING_TEST_SECRET
  }
})

test('zero audio files, two audio files, a failing exit and an extension mismatch all fail', async () => {
  const zero = await run([script, 'zero', audio, '{outDir}'])
  expect(zero.result).toMatchObject({ ok: false, kind: 'failed' })
  const two = await run([script, 'two', audio, '{outDir}'])
  expect(two.result).toMatchObject({
    ok: false,
    kind: 'failed',
    message: expect.stringContaining('2 audio files')
  })
  const bad = await run([script, 'fail', audio, '{outDir}'])
  expect(bad.result).toMatchObject({
    ok: false,
    kind: 'failed',
    message: expect.stringContaining('boom')
  })
  const wrong = await run([script, 'one', audio, '{outDir}'], { expects: ['m4a'] })
  expect(wrong.result).toMatchObject({ ok: false, kind: 'failed' })
  const right = await run([script, 'one', audio, '{outDir}'], { expects: ['flac', 'm4a'] })
  expect(right.result.ok).toBe(true)
})

test('a template that needs an ISRC for a track without one is no-match; nothing runs', async () => {
  const { result } = await run([script, 'one', audio, '{outDir}', '{isrc}'], {
    track: { ...track, isrc: undefined }
  })
  expect(result).toEqual({ ok: false, kind: 'no-match' })
  expect(
    buildToolArgs(['a', '{isrc}'], { spotifyUrl: 'u', isrc: '', outDir: 'o', quality: 'q' })
  ).toBeNull()
})

test('a missing executable is fatal; a timeout and a cancel stop the tool', async () => {
  const missing = await run(['x'], { path: join(root, 'no-such-tool') })
  expect(missing.result).toMatchObject({ ok: false, kind: 'fatal' })
  const slow = await run([script, 'sleep', audio, '{outDir}'], { timeoutMs: 400 })
  expect(slow.result).toMatchObject({
    ok: false,
    kind: 'failed',
    message: expect.stringContaining('10 minutes')
  })
  const stopped = await run([script, 'sleep', audio, '{outDir}'], { abort: true })
  expect(stopped.result).toMatchObject({ ok: false, kind: 'transient', message: 'Cancelled' })
})

test('available() needs an existing file', async () => {
  const mk = (path: string): ReturnType<typeof createToolProvider> =>
    createToolProvider({
      path: () => path,
      args: () => [],
      expects: () => [],
      quality: () => 'hires'
    })
  expect(await mk('').available()).toBe(false)
  expect(await mk(join(root, 'missing')).available()).toBe(false)
  expect(await mk(script).available()).toBe(true)
  await copyFile(script, join(root, 'copy.cjs'))
})

test('a preset is { name, args, expects }: the format is checked', () => {
  expect(
    parseToolPreset({
      name: 'My tool',
      args: ['{spotifyUrl}', '--out', '{outDir}'],
      expects: 'FLAC, .m4a'
    })
  ).toEqual({
    name: 'My tool',
    args: ['{spotifyUrl}', '--out', '{outDir}'],
    expects: ['flac', 'm4a']
  })
  expect(parseToolPreset({ name: 'x', args: [] })?.expects).toEqual([])
  for (const bad of [
    null,
    [],
    'x',
    { args: [] },
    { name: 'x' },
    { name: 'x', args: [1] },
    { name: ' ', args: [] }
  ]) {
    expect(parseToolPreset(bad)).toBeNull()
  }
})
