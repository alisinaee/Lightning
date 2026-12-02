import { expect, test } from '@playwright/test'
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { SpotifyJobManager } from '../src/main/spotify/jobs'
import { createLibrary } from '../src/main/spotify/library'
import { createSpotifyOptionsStore } from '../src/main/spotify/options'
import type { AudioProvider, ProviderResult } from '../src/main/spotify/providers/types'
import { isTopQuality, planOutput, qualityRank } from '../src/main/spotify/quality'
import { tagFile, downconvertFilter } from '../src/main/spotify/tagger'
import { verifyAudio } from '../src/main/spotify/verify'
import {
  isHiRes,
  needsAttention,
  type SpotifyCollectionMeta,
  type SpotifyJobContainer,
  type SpotifyJobSummary,
  type SpotifyOptions,
  type SpotifyProviderId,
  type SpotifyQualityRule,
  type SpotifyTrackMeta,
  type SpotifyTrackState
} from '../src/shared/spotify'
import { ffmpeg, makeFake, makeOpus, makeReal16, makeReal24 } from './spotifyAudioFixtures'

// Quality truth, ALAC and 16/44.1 output, and the per-job quality rules. Node only.

let root: string
let f16: string
let f24: string
let fake: string
let opus: string

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'lightning-spotify-quality-'))
  f16 = makeReal16(root)
  f24 = makeReal24(root)
  fake = makeFake(root)
  opus = makeOpus(root)
})

test.afterAll(async () => {
  // The job manager's state writes are throttled, so a late one may land while this runs.
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const meta = (over: Partial<SpotifyTrackMeta> = {}): SpotifyTrackMeta => ({
  id: 'Abcdefghij0123456789ab',
  isrc: 'USABC1234567',
  title: 'Song',
  artists: ['Tester'],
  album: 'Album',
  trackNumber: 1,
  discNumber: 1,
  durationMs: 6000,
  ...over
})

async function ok(
  path: string
): Promise<Extract<Awaited<ReturnType<typeof verifyAudio>>, { ok: true }>['info']> {
  const verdict = await verifyAudio(path, ffmpeg, 0, 0)
  if (!verdict.ok) throw new Error(`not audio: ${verdict.reason}`)
  return verdict.info
}

// ---- Quality truth ----

test('verify: genuine lossless, hi-res, fake and lossy get honest flags and badges', async () => {
  expect(await ok(f16)).toMatchObject({
    lossless: true,
    bits: 16,
    rate: 44100,
    badge: 'FLAC 16/44.1'
  })
  expect(await ok(f16)).not.toHaveProperty('fake', true)
  expect(await ok(f24)).toMatchObject({
    lossless: true,
    bits: 24,
    rate: 96000,
    badge: 'FLAC 24/96'
  })
  expect(await ok(fake)).toMatchObject({ lossless: false, fake: true, badge: 'FLAC' })
  const lossy = await ok(opus)
  expect(lossy.lossless).toBe(false)
  expect(lossy.fake).toBeUndefined()
  expect(lossy.badge).toMatch(/^OPUS \d+k$/)
  // the spectral pass can be skipped
  const skipped = await verifyAudio(fake, ffmpeg, 0, 0, { spectral: false })
  expect(skipped.ok && skipped.info.lossless).toBe(true)
})

test('rank: hi-res > lossless > lossy by bit rate; fake counts as lossy', async () => {
  const hires = await ok(f24)
  const cd = await ok(f16)
  const bad = await ok(fake)
  const lossy = await ok(opus)
  expect(qualityRank(hires)).toBeGreaterThan(qualityRank(cd))
  expect(qualityRank(cd)).toBeGreaterThan(qualityRank(lossy))
  expect(qualityRank(cd)).toBeGreaterThan(qualityRank(bad))
  expect(qualityRank({ ...lossy, kbps: 256 })).toBeGreaterThan(qualityRank({ ...lossy, kbps: 128 }))
  expect(isTopQuality(hires)).toBe(true)
  expect(isTopQuality(cd)).toBe(false)
  expect(isHiRes(24, 44100)).toBe(true)
  expect(isHiRes(16, 96000)).toBe(true)
  expect(isHiRes(16, 48000)).toBe(false)
})

// ---- Output planning ----

test('plan: FLAC and ALAC only from genuine lossless; a lossy source keeps its codec and says so', async () => {
  const cd = await ok(f16)
  const hi = await ok(f24)
  const bad = await ok(fake)
  const lossy = await ok(opus)
  expect(planOutput('flac', cd, 'keep', '.flac')).toMatchObject({
    codec: 'keep',
    ext: '.flac',
    to1644: false
  })
  expect(planOutput('alac', cd, 'keep', '.flac')).toMatchObject({ codec: 'alac', ext: '.m4a' })
  expect(planOutput('auto', cd, 'keep', '.flac')).toMatchObject({ codec: 'keep', ext: '.flac' })
  expect(planOutput('m4a', cd, 'keep', '.flac')).toMatchObject({ codec: 'keep', ext: '.flac' })
  expect(planOutput('mp3', cd, 'keep', '.flac')).toMatchObject({ codec: 'mp3', ext: '.mp3' })
  expect(planOutput('auto', hi, '16-44', '.flac')).toMatchObject({ codec: 'flac', to1644: true })
  expect(planOutput('alac', hi, '16-44', '.flac')).toMatchObject({ codec: 'alac', to1644: true })
  expect(planOutput('auto', cd, '16-44', '.flac')).toMatchObject({ codec: 'keep', to1644: false })
  for (const container of ['flac', 'alac'] as const) {
    const lossyPlan = planOutput(container, lossy, 'keep', '.webm')
    expect(lossyPlan).toMatchObject({ codec: 'keep', ext: '.opus', to1644: false })
    expect(lossyPlan.note).toMatch(/not lossless/)
    const fakePlan = planOutput(container, bad, '16-44', '.flac')
    expect(fakePlan).toMatchObject({ codec: 'keep', to1644: false })
    expect(fakePlan.note).toMatch(/not truly lossless/)
  }
})

test('ALAC: a lossless source is written as M4A with tags, and the badge says ALAC', async () => {
  const stage = join(root, 'out.m4a')
  await tagFile({
    ffmpegPath: ffmpeg,
    input: f16,
    finalPath: stage,
    meta: meta({ title: 'Alac Song' }),
    container: 'alac',
    comment: 'https://open.spotify.com/track/Abcdefghij0123456789ab'
  })
  const info = await ok(stage)
  expect(info).toMatchObject({
    codec: 'alac',
    lossless: true,
    bits: 16,
    rate: 44100,
    badge: 'ALAC 16/44.1'
  })
  const log = await new Promise<string>((resolve) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('node:child_process').execFile(
      ffmpeg,
      ['-hide_banner', '-i', stage],
      (_e: unknown, _o: string, err: string) => resolve(err)
    )
  })
  expect(log).toContain('Alac Song')
})

test('16/44.1: a 24/96 source becomes 16-bit / 44.1 kHz FLAC or ALAC (dithered); 16-bit is left alone', async () => {
  expect(downconvertFilter(false)).toBe('aresample=osr=44100:dither_method=triangular')
  expect(downconvertFilter(true)).toBe(
    'aresample=resampler=soxr:osr=44100:dither_method=triangular'
  )
  for (const [container, ext, badge] of [
    ['flac', '.flac', 'FLAC 16/44.1'],
    ['alac', '.m4a', 'ALAC 16/44.1']
  ] as const) {
    const out = join(root, `down${ext}`)
    await tagFile({
      ffmpegPath: ffmpeg,
      input: f24,
      finalPath: out,
      meta: meta(),
      container,
      to1644: true,
      comment: ''
    })
    const info = await ok(out)
    expect(info).toMatchObject({ lossless: true, bits: 16, rate: 44100, badge })
    expect(Math.abs(info.durationMs - 6000)).toBeLessThan(100)
  }
  // Keep: the 24/96 original is written as it is.
  const kept = join(root, 'keep.flac')
  await tagFile({
    ffmpegPath: ffmpeg,
    input: f24,
    finalPath: kept,
    meta: meta(),
    container: 'keep',
    comment: ''
  })
  expect(await ok(kept)).toMatchObject({ bits: 24, rate: 96000, badge: 'FLAC 24/96' })
})

// ---- The quality rules in the job manager ----

type Source = string | ProviderResult | null

function provider(
  id: SpotifyProviderId,
  source: (ctx: { track: SpotifyTrackMeta }) => Source,
  calls: string[] = []
): AudioProvider {
  return {
    id,
    available: async () => true,
    async fetch(ctx) {
      calls.push(`${id}:${ctx.track.title}`)
      const what = source(ctx)
      if (what === null) return { ok: false, kind: 'no-match' }
      if (typeof what !== 'string') return what
      const file = join(ctx.tmpDir, `a${extname(what)}`)
      await copyFile(what, file)
      return { ok: true, file }
    }
  }
}

async function setup(
  providers: AudioProvider[],
  options: Partial<SpotifyOptions>
): Promise<{
  manager: SpotifyJobManager
  out: string
  states: (id: string) => SpotifyTrackState[]
}> {
  const base = await mkdtemp(join(root, 'job-'))
  const dataDir = join(base, 'data')
  const out = join(base, 'out')
  await mkdir(out, { recursive: true })
  const store = createSpotifyOptionsStore(dataDir, {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => ''
  })
  await store.save({ folder: out, concurrency: 2, writeM3u: false, ...options })
  const manager = new SpotifyJobManager({
    dataDir,
    options: store,
    library: createLibrary(join(dataDir, 'library.json')),
    providers,
    ffmpegPath: () => ffmpeg,
    coverFile: async () => null,
    defaultFolder: () => out,
    trash: async (path) => {
      await rm(path, { force: true })
    },
    onSummary: () => {},
    onPatch: () => {},
    onHold: () => {},
    onRemoved: () => {},
    onFinished: () => {},
    sleep: async () => {}
  })
  await manager.load()
  const states = (id: string): SpotifyTrackState[] => manager.watch(id)?.states ?? []
  return { manager, out, states }
}

const tracks = (titles: string[]): SpotifyTrackMeta[] =>
  titles.map((title, n) => ({
    id: `T${String(n).padStart(8, '0')}`.padEnd(22, 'x'),
    isrc: `USABC12345${String(n).padStart(2, '0')}`,
    title,
    artists: ['Tester'],
    album: 'Fixture',
    trackNumber: n + 1,
    discNumber: 1,
    durationMs: 6000
  }))

const album = (list: SpotifyTrackMeta[]): SpotifyCollectionMeta => ({
  ref: { kind: 'playlist', id: 'P'.padEnd(22, 'x') },
  title: 'Quality',
  total: list.length,
  tracks: list,
  source: 'webplayer',
  partial: false
})

async function finished(m: SpotifyJobManager, jobId: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const job = m.list().find((j) => j.id === jobId)
    if (job && job.status !== 'queued' && job.status !== 'running') return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('job did not finish')
}

async function run(
  providers: AudioProvider[],
  list: SpotifyTrackMeta[],
  rule: SpotifyQualityRule | undefined,
  options: Partial<SpotifyOptions> = {},
  container?: SpotifyJobContainer
): Promise<Awaited<ReturnType<typeof setup>> & { jobId: string; job: SpotifyJobSummary }> {
  const s = await setup(providers, options)
  const { jobId } = await s.manager.start(album(list), 'all', undefined, {
    qualityRule: rule,
    container
  })
  await finished(s.manager, jobId)
  return {
    ...s,
    jobId,
    job: s.manager.list().find((j) => j.id === jobId)!
  }
}

const order = (...ids: SpotifyProviderId[]): SpotifyOptions['providerOrder'] =>
  ids.map((id) => ({ id, enabled: true }))

test('fastest: the first source that works wins; the rest are never asked', async () => {
  const calls: string[] = []
  const r = await run(
    [provider('youtube', () => opus, calls), provider('server', () => f24, calls)],
    tracks(['A', 'B']),
    'fastest',
    { providerOrder: order('youtube', 'server') }
  )
  expect(r.job.counts.done).toBe(2)
  expect(calls.every((c) => c.startsWith('youtube:'))).toBe(true)
  expect(r.states(r.jobId).map((s) => s.p)).toEqual(['youtube', 'youtube'])
  expect(r.states(r.jobId)[0].lossless).toBe(false)
})

test('no rule given: the options default applies (fastest)', async () => {
  const calls: string[] = []
  const r = await run(
    [provider('youtube', () => opus, calls), provider('server', () => f24, calls)],
    tracks(['A']),
    undefined,
    { providerOrder: order('youtube', 'server') }
  )
  expect(r.job.counts.done).toBe(1)
  expect(calls).toEqual(['youtube:A'])
})

test('best: every enabled source is tried and the highest quality is kept; the others are discarded', async () => {
  const calls: string[] = []
  const r = await run(
    [
      provider('youtube', () => opus, calls),
      provider('tool', ({ track }) => (track.title === 'C' ? null : f16), calls),
      provider(
        'server',
        ({ track }) => (track.title === 'A' ? f24 : track.title === 'B' ? fake : null),
        calls
      )
    ],
    tracks(['A', 'B', 'C']),
    'best',
    { providerOrder: order('youtube', 'tool', 'server') }
  )
  expect(r.job.counts.done).toBe(3)
  const [a, b, c] = r.states(r.jobId)
  // A: hi-res from the server beats CD from the tool and Opus from YouTube
  expect(a).toMatchObject({ p: 'server', q: 'FLAC 24/96', lossless: true, bits: 24, rate: 96000 })
  // B: the tool's real CD-quality FLAC beats the server's fake FLAC
  expect(b).toMatchObject({ p: 'tool', q: 'FLAC 16/44.1', lossless: true })
  expect(b.fake).toBeUndefined()
  // C: the tool had nothing and the server had nothing: YouTube's Opus is all there is
  expect(c).toMatchObject({ p: 'youtube', lossless: false })
  expect(c.q).toMatch(/^OPUS/)
  // Hi-res ends the search: after A's server result nothing else is asked, but B and C went on.
  expect(calls.filter((x) => x.endsWith(':A'))).toEqual(['youtube:A', 'tool:A', 'server:A'])
  // one file per track, no leftovers of the discarded ones
  const files = (await readdir(r.job.dir)).sort()
  expect(files).toEqual(['Tester - A.flac', 'Tester - B.flac', 'Tester - C.opus'])
})

test('best: a hi-res result stops the search', async () => {
  const calls: string[] = []
  const r = await run(
    [
      provider('server', () => f24, calls),
      provider('tool', () => f16, calls),
      provider('youtube', () => opus, calls)
    ],
    tracks(['A']),
    'best',
    { providerOrder: order('server', 'tool', 'youtube') }
  )
  expect(r.job.counts.done).toBe(1)
  expect(calls).toEqual(['server:A'])
})

test('best with nothing anywhere is no-match; a fake FLAC next to an Opus counts as lossy', async () => {
  const none = await run(
    [provider('server', () => null), provider('youtube', () => null)],
    tracks(['A']),
    'best',
    {
      providerOrder: order('server', 'youtube')
    }
  )
  expect(none.job.counts['no-match']).toBe(1)
  const onlyFake = await run([provider('server', () => fake)], tracks(['A']), 'best', {
    providerOrder: order('server')
  })
  expect(onlyFake.states(onlyFake.jobId)[0]).toMatchObject({
    s: 'done',
    q: 'FLAC',
    fake: true,
    lossless: false
  })
})

test('lossless-only: lossy sources are never asked; lossy and fake results become no-lossless', async () => {
  const calls: string[] = []
  const r = await run(
    [
      provider('youtube', () => opus, calls),
      provider(
        'server',
        ({ track }) =>
          track.title === 'Real'
            ? f16
            : track.title === 'Fake'
              ? fake
              : track.title === 'Lossy'
                ? opus
                : null,
        calls
      )
    ],
    tracks(['Real', 'Fake', 'Lossy', 'Nothing']),
    'lossless-only',
    { providerOrder: order('youtube', 'server') }
  )
  expect(calls.some((c) => c.startsWith('youtube:'))).toBe(false)
  const [real, fakeState, lossy, nothing] = r.states(r.jobId)
  expect(real).toMatchObject({ s: 'done', q: 'FLAC 16/44.1', lossless: true })
  expect([fakeState.s, lossy.s, nothing.s]).toEqual(['no-lossless', 'no-lossless', 'no-lossless'])
  expect(r.job.counts).toMatchObject({ done: 1, 'no-lossless': 3, failed: 0 })
  expect(r.job.status).toBe('completed')
  expect(needsAttention(r.job)).toBe(true)
  // the rejected files left nothing behind
  expect(await readdir(r.job.dir)).toEqual(['Tester - Real.flac'])
})

test('lossless-only with no lossless source enabled: every track is no-lossless', async () => {
  const calls: string[] = []
  const r = await run(
    [provider('youtube', () => opus, calls)],
    tracks(['A', 'B']),
    'lossless-only',
    {
      providerOrder: order('youtube')
    }
  )
  expect(r.job.counts['no-lossless']).toBe(2)
  expect(calls).toEqual([])
})

test('lossless-only: a failing source is a failure, not "no lossless"', async () => {
  const r = await run(
    [provider('tool', () => ({ ok: false, kind: 'failed', message: 'The tool failed (3)' }))],
    tracks(['A']),
    'lossless-only',
    { providerOrder: order('tool') }
  )
  expect(r.states(r.jobId)[0]).toMatchObject({ s: 'failed', err: 'The tool failed (3)' })
})

test('retry: a plain retry asks again under the job rule; "download these lossy" takes a lossy file', async () => {
  const calls: string[] = []
  const r = await run(
    [provider('youtube', () => opus, calls), provider('server', () => null, calls)],
    tracks(['A', 'B']),
    'lossless-only',
    { providerOrder: order('youtube', 'server') }
  )
  expect(r.job.counts['no-lossless']).toBe(2)
  r.manager.retry(r.jobId)
  await finished(r.manager, r.jobId)
  expect(r.manager.list()[0].counts['no-lossless']).toBe(2)
  expect(calls.some((c) => c.startsWith('youtube:'))).toBe(false)
  // now only B, lossy
  r.manager.retry(r.jobId, [1], 'fastest')
  await finished(r.manager, r.jobId)
  const [a, b] = r.states(r.jobId)
  expect(a.s).toBe('no-lossless')
  expect(b).toMatchObject({ s: 'done', p: 'youtube', lossless: false, rule: 'fastest' })
  expect(r.manager.list()[0].counts).toMatchObject({ done: 1, 'no-lossless': 1 })
  expect(await readdir(r.job.dir)).toEqual(['Tester - B.opus'])
})

// ---- Output through the job ----

test('container FLAC: a lossless source is saved as FLAC; a lossy one is kept as it is, with a note', async () => {
  const r = await run(
    [provider('server', ({ track }) => (track.title === 'Lossless' ? f16 : opus))],
    tracks(['Lossless', 'Lossy']),
    'fastest',
    { providerOrder: order('server') },
    'flac'
  )
  const [lossless, lossy] = r.states(r.jobId)
  expect(lossless).toMatchObject({ s: 'done', q: 'FLAC 16/44.1', lossless: true })
  expect(lossless.note).toBeUndefined()
  expect(lossy).toMatchObject({ s: 'done', lossless: false })
  expect(lossy.q).toMatch(/^OPUS/)
  expect(lossy.note).toMatch(/not lossless/)
  expect((await readdir(r.job.dir)).sort()).toEqual([
    'Tester - Lossless.flac',
    'Tester - Lossy.opus'
  ])
})

test('container ALAC with "Make it 16/44.1": a 24/96 source comes out as 16/44.1 ALAC in an M4A', async () => {
  const r = await run(
    [provider('server', () => f24)],
    tracks(['Hi']),
    'fastest',
    {
      providerOrder: order('server'),
      hiresMode: '16-44'
    },
    'alac'
  )
  expect(r.states(r.jobId)[0]).toMatchObject({
    s: 'done',
    q: 'ALAC 16/44.1',
    lossless: true,
    bits: 16,
    rate: 44100
  })
  expect(await readdir(r.job.dir)).toEqual(['Tester - Hi.m4a'])
})

test('hi-res mode keep: the 24/96 file is saved untouched', async () => {
  const r = await run([provider('server', () => f24)], tracks(['Hi']), 'fastest', {
    providerOrder: order('server'),
    hiresMode: 'keep'
  })
  expect(r.states(r.jobId)[0]).toMatchObject({ s: 'done', q: 'FLAC 24/96', bits: 24, rate: 96000 })
})
