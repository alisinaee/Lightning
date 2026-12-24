import { expect, test } from '@playwright/test'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SpotifyJobManager } from '../src/main/spotify/jobs'
import { createLibrary, type SpotifyLibrary } from '../src/main/spotify/library'
import { createSpotifyOptionsStore } from '../src/main/spotify/options'
import type {
  AudioProvider,
  ProviderContext,
  ProviderResult
} from '../src/main/spotify/providers/types'
import { verifyAudio } from '../src/main/spotify/verify'
import type {
  SpotifyCollectionMeta,
  SpotifyHold,
  SpotifyJobSummary,
  SpotifyOptions,
  SpotifyTrackMeta
} from '../src/shared/spotify'

// Node-only: a fake provider copies a real 3 s Opus file, so verify and tag run for real.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ffmpeg: string = require('ffmpeg-static')

let root: string
let sine: string

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'lightning-spotify-jobs-'))
  sine = join(root, 'sine.opus')
  execFileSync(ffmpeg, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=3',
    '-c:a',
    'libopus',
    sine
  ])
})

test.afterAll(async () => {
  // The manager's state writes are throttled, so a late one may land while this runs.
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const id22 = (prefix: string, n: number): string =>
  `${prefix}${String(n).padStart(8, '0')}`.padEnd(22, 'x')

function makeTracks(count: number, prefix = 'T'): SpotifyTrackMeta[] {
  return Array.from({ length: count }, (_, n) => ({
    id: id22(prefix, n),
    title: `Song ${n}`,
    artists: ['Tester'],
    album: 'Fixture',
    trackNumber: n + 1,
    discNumber: 1,
    durationMs: 3000
  }))
}

function collection(
  kind: 'playlist' | 'album' | 'track',
  title: string,
  tracks: SpotifyTrackMeta[]
): SpotifyCollectionMeta {
  return {
    ref: { kind, id: id22(kind[0].toUpperCase(), title.length) },
    title,
    total: tracks.length,
    tracks,
    source: 'webplayer',
    partial: false
  }
}

async function waitFor(check: () => boolean | Promise<boolean>, ms = 40_000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error('waitFor timed out')
}

type Behavior = (ctx: ProviderContext, call: number) => Promise<ProviderResult>

interface Fake {
  provider: AudioProvider
  calls: string[]
  concurrent: { now: number; max: number }
}

const pause = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    })
  })

const never = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => signal.addEventListener('abort', () => resolve()))

async function okFile(ctx: ProviderContext): Promise<ProviderResult> {
  ctx.onPhase('downloading')
  const file = join(ctx.tmpDir, 'a.opus')
  await copyFile(sine, file)
  ctx.onProgress(100, 100, 1000)
  return { ok: true, file, match: 'vid' }
}

function fake(behavior?: Behavior, id: AudioProvider['id'] = 'youtube'): Fake {
  const calls: string[] = []
  const concurrent = { now: 0, max: 0 }
  const provider: AudioProvider = {
    id,
    available: async () => true,
    async fetch(ctx) {
      calls.push(ctx.track.id)
      concurrent.now++
      concurrent.max = Math.max(concurrent.max, concurrent.now)
      try {
        return await (behavior ? behavior(ctx, calls.length) : okFile(ctx))
      } finally {
        concurrent.now--
      }
    }
  }
  return { provider, calls, concurrent }
}

interface Harness {
  manager: SpotifyJobManager
  dataDir: string
  out: string
  library: SpotifyLibrary
  holds: Array<SpotifyHold | null>
  finished: SpotifyJobSummary[]
  patches: number[]
  summaries: SpotifyJobSummary[]
}

async function harness(
  name: string,
  fakeProvider: Fake,
  extra: {
    options?: Partial<SpotifyOptions>
    sleep?: (ms: number) => Promise<void>
    library?: SpotifyLibrary
    sameAs?: Harness
    /** More providers after the first, in the order they are listed. */
    more?: AudioProvider[]
  } = {}
): Promise<Harness> {
  const base = extra.sameAs ? join(root, name) : await mkdtemp(join(root, `${name}-`))
  const dataDir = extra.sameAs?.dataDir ?? join(base, 'data')
  const out = extra.sameAs?.out ?? join(base, 'out')
  await mkdir(out, { recursive: true })
  const options = createSpotifyOptionsStore(dataDir, {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => ''
  })
  await options.save({ folder: out, concurrency: 3, ...extra.options })
  const library = extra.library ?? createLibrary(join(dataDir, 'library.json'))
  const h: Harness = {
    dataDir,
    out,
    library,
    holds: [],
    finished: [],
    patches: [],
    summaries: [],
    manager: undefined as unknown as SpotifyJobManager
  }
  h.manager = new SpotifyJobManager({
    dataDir,
    options,
    library,
    providers: [fakeProvider.provider, ...(extra.more ?? [])],
    ffmpegPath: () => ffmpeg,
    coverFile: async () => null,
    defaultFolder: () => out,
    trash: async (path) => {
      await rm(path, { force: true })
    },
    onSummary: (job) => h.summaries.push(job),
    onPatch: (patch) => h.patches.push(patch.states.length),
    onHold: (hold) => h.holds.push(hold),
    onRemoved: () => {},
    onFinished: (job) => h.finished.push(job),
    sleep: extra.sleep ?? (async () => {})
  })
  return h
}

const job = (h: Harness, id: string): SpotifyJobSummary => {
  const found = h.manager.list().find((j) => j.id === id)
  if (!found) throw new Error('job missing')
  return found
}

const inFlight = (j: SpotifyJobSummary): number =>
  j.counts.searching + j.counts.downloading + j.counts.tagging

async function filesIn(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true })).map(String).sort()
}

test('50 tracks, concurrency 3: all done, never more than 3 at once, real verify and tag', async () => {
  const f = fake(async (ctx) => {
    await pause(15)
    return okFile(ctx)
  })
  const h = await harness('fifty', f)
  await h.manager.load()
  const { jobId } = await h.manager.start(collection('playlist', 'Fifty', makeTracks(50)), 'all')
  await waitFor(() => job(h, jobId).status === 'completed')

  const summary = job(h, jobId)
  expect(summary.counts.done).toBe(50)
  expect(f.concurrent.max).toBeLessThanOrEqual(3)
  expect(f.concurrent.max).toBeGreaterThan(1)
  expect(summary.bytes).toBeGreaterThan(0)

  // The playlist and the saves come just after the job shows as completed; this comes last.
  await waitFor(() => h.finished.length > 0, 5_000)
  const files = await filesIn(summary.dir)
  expect(files.filter((n) => n.endsWith('.opus'))).toHaveLength(50)
  expect(files.filter((n) => n.includes('.lightning-tmp'))).toEqual([])
  expect(files).toContain('Fifty.m3u8')
  const m3u = await readFile(join(summary.dir, 'Fifty.m3u8'), 'utf-8')
  expect(m3u).toContain('#EXTINF:3,Tester - Song 0')
  expect(m3u).toContain('Tester - Song 49.opus')

  const one = h.manager.filePath(jobId, 7)
  expect(one).toBeTruthy()
  const verdict = await verifyAudio(one as string, ffmpeg, 3000, 1000)
  expect(verdict.ok).toBe(true)
  const info = spawnSync(ffmpeg, ['-hide_banner', '-i', one as string]).stderr.toString()
  expect(info).toContain('Song 7')
  expect(info).toContain('open.spotify.com/track/')
  expect(h.finished).toHaveLength(1)
  // state.json holds the final picture, meta.json the tracks
  const state = JSON.parse(
    await readFile(join(h.dataDir, 'collections', `${jobId}.state.json`), 'utf-8')
  )
  expect(state.filter((s: { s: string }) => s.s === 'done')).toHaveLength(50)
})

test('pause leaves no temp files, resume finishes', async () => {
  const f = fake(async (ctx) => {
    ctx.onPhase('downloading')
    await pause(250, ctx.signal)
    if (ctx.signal.aborted) return { ok: false, kind: 'transient', message: 'aborted' }
    return okFile(ctx)
  })
  const h = await harness('pause', f)
  await h.manager.load()
  const { jobId } = await h.manager.start(collection('album', 'Pausing', makeTracks(12)), 'all')
  await waitFor(() => inFlight(job(h, jobId)) === 3)
  await writeFile(join(job(h, jobId).dir, 'a.txt'), 'keep') // unrelated files stay
  h.manager.pause([jobId])
  await waitFor(() => inFlight(job(h, jobId)) === 0)

  const paused = job(h, jobId)
  expect(paused.status).toBe('paused')
  expect(paused.counts.done).toBeLessThan(12)
  expect((await filesIn(paused.dir)).filter((n) => n.includes('.lightning-tmp'))).toEqual([])
  const callsAtPause = f.calls.length
  await pause(400)
  expect(f.calls.length).toBe(callsAtPause)

  h.manager.resume([jobId])
  await waitFor(() => job(h, jobId).status === 'completed')
  expect(job(h, jobId).counts.done).toBe(12)
  expect((await filesIn(paused.dir)).filter((n) => n.endsWith('.opus'))).toHaveLength(12)
})

test('a hold touches only in-flight tracks; releaseHold continues', async () => {
  let release = false
  let held = false
  const f = fake(async (ctx) => {
    const n = Number(ctx.track.title.replace('Song ', ''))
    if (n === 2 && !held) {
      held = true
      // Only once the first two are verified, tagged and done, however slow the machine.
      await waitFor(() => h.manager.list()[0]?.counts.done === 2)
      return { ok: false, kind: 'hold', hold: 'youtube-signin', message: 'Sign in to YouTube' }
    }
    if (n >= 3 && !release) {
      await never(ctx.signal)
      return { ok: false, kind: 'transient', message: 'aborted' }
    }
    return okFile(ctx)
  })
  const h = await harness('hold', f)
  await h.manager.load()
  const { jobId } = await h.manager.start(collection('playlist', 'Holding', makeTracks(10)), 'all')
  await waitFor(() => h.manager.currentHold() === 'youtube-signin')
  await waitFor(() => inFlight(job(h, jobId)) === 0)

  const during = job(h, jobId)
  expect(during.status).toBe('held')
  expect(during.counts.done).toBe(2) // tracks 0 and 1 were already finished and stay done
  expect(during.counts.queued).toBe(8)
  expect(h.holds).toEqual(['youtube-signin'])
  const calls = f.calls.length
  await pause(300)
  expect(f.calls.length).toBe(calls)

  release = true
  h.manager.releaseHold('offline') // a different hold: ignored
  expect(h.manager.currentHold()).toBe('youtube-signin')
  h.manager.releaseHold()
  expect(h.holds).toEqual(['youtube-signin', null])
  await waitFor(() => job(h, jobId).status === 'completed')
  expect(job(h, jobId).counts.done).toBe(10)
})

test('three transient failures in a row put the queue offline, which releases itself', async () => {
  let online = false
  const waiters: Array<() => void> = []
  const f = fake(async (ctx) => {
    if (online) return okFile(ctx)
    return { ok: false, kind: 'transient', message: 'ECONNRESET' }
  })
  const h = await harness('offline', f, {
    sleep: (ms) =>
      ms >= 30_000 ? new Promise<void>((resolve) => waiters.push(resolve)) : Promise.resolve()
  })
  await h.manager.load()
  const { jobId } = await h.manager.start(collection('playlist', 'Offline', makeTracks(8)), 'all')
  await waitFor(() => h.manager.currentHold() === 'offline')
  await waitFor(() => inFlight(job(h, jobId)) === 0)

  const during = job(h, jobId)
  expect(during.status).toBe('held')
  expect(during.counts.failed).toBe(0) // the tracks that hit the wall are queued again
  expect(during.counts.queued).toBe(8)
  expect(waiters).toHaveLength(1)

  online = true
  waiters[0]()
  await waitFor(() => job(h, jobId).status === 'completed')
  expect(job(h, jobId).counts.done).toBe(8)
  expect(h.holds).toEqual(['offline', null])
})

test('a crash (no suspend) continues with no duplicate final files', async () => {
  let blockFrom = 8
  const a = fake(async (ctx) => {
    const n = Number(ctx.track.title.replace('Song ', ''))
    if (n >= blockFrom) {
      ctx.onPhase('downloading')
      await writeFile(join(ctx.tmpDir, 'partial.part'), 'x')
      await never(new AbortController().signal) // forever: this process "died"
    }
    return okFile(ctx)
  })
  const h = await harness('crash', a, { options: { dedupe: 'download' } })
  await h.manager.load()
  const { jobId } = await h.manager.start(collection('playlist', 'Crashy', makeTracks(20)), 'all')
  const stateFile = join(h.dataDir, 'collections', `${jobId}.state.json`)
  const readState = async (): Promise<Array<{ s: string; i: number }>> =>
    JSON.parse(await readFile(stateFile, 'utf-8'))
  await waitFor(async () => {
    const s = await readState()
    return (
      s.filter((x) => x.s === 'done').length === 8 &&
      s.filter((x) => x.s === 'searching' || x.s === 'downloading').length === 3
    )
  })
  blockFrom = 99
  const dir = job(h, jobId).dir
  expect((await filesIn(dir)).some((n) => n.includes('.lightning-tmp'))).toBe(true)

  // The save of track 7 "was lost": its state says queued while its file is already there.
  const lost = await readState()
  const seven = lost.find((x) => x.i === 7) as Record<string, unknown>
  for (const key of ['file', 'bytes', 'q', 'p', 'lossless', 'match']) delete seven[key]
  seven.s = 'queued'
  await writeFile(stateFile, JSON.stringify(lost))

  const b = fake()
  const second = await harness('crash', b, { sameAs: h, options: { dedupe: 'download' } })
  await second.manager.load()
  expect(second.manager.list()).toHaveLength(1)
  await waitFor(() => job(second, jobId).status === 'completed')

  const finalState = job(second, jobId)
  expect(finalState.counts.done).toBe(20)
  const files = await filesIn(dir)
  expect(files.filter((n) => n.endsWith('.opus'))).toHaveLength(20)
  expect(files.filter((n) => / \(\d+\)\./.test(n))).toEqual([])
  expect(files.filter((n) => n.includes('.lightning-tmp'))).toEqual([])
  expect(b.calls).not.toContain(id22('T', 0)) // finished tracks were not fetched again
})

test('suspendAll keeps statuses so a relaunch continues', async () => {
  const a = fake(async (ctx) => {
    ctx.onPhase('downloading')
    await pause(200, ctx.signal)
    if (ctx.signal.aborted) return { ok: false, kind: 'transient', message: 'aborted' }
    return okFile(ctx)
  })
  const h = await harness('suspend', a)
  await h.manager.load()
  const { jobId } = await h.manager.start(collection('album', 'Quit', makeTracks(9)), 'all')
  await waitFor(() => inFlight(job(h, jobId)) === 3)
  await h.manager.suspendAll()
  const saved = JSON.parse(await readFile(join(h.dataDir, 'jobs.json'), 'utf-8'))
  expect(saved[0].status).toBe('running')
  expect((await filesIn(job(h, jobId).dir)).filter((n) => n.includes('.lightning-tmp'))).toEqual([])

  const second = await harness('suspend', fake(), { sameAs: h })
  await second.manager.load()
  await waitFor(() => job(second, jobId).status === 'completed')
  expect(job(second, jobId).counts.done).toBe(9)
})

test('a 5,000-track job writes state.json at most once per 2 s', async () => {
  test.setTimeout(120_000)
  const f = fake(async (ctx) => {
    await pause(3)
    return { ok: false, kind: 'no-match' } satisfies ProviderResult
    void ctx
  })
  const h = await harness('big', f, { options: { concurrency: 4 } })
  await h.manager.load()
  const { jobId } = await h.manager.start(collection('playlist', 'Big', makeTracks(5000)), 'all')
  const stateFile = join(h.dataDir, 'collections', `${jobId}.state.json`)
  const seen = new Set<string>()
  const started = Date.now()
  let last = ''
  const timer = setInterval(() => {
    stat(stateFile).then(
      (info) => {
        const key = `${info.ino}:${info.mtimeMs}:${info.size}`
        if (key !== last) {
          last = key
          seen.add(key)
        }
      },
      () => {}
    )
  }, 10)
  try {
    await waitFor(() => job(h, jobId).status === 'completed', 100_000)
  } finally {
    clearInterval(timer)
  }
  const elapsed = Date.now() - started
  const final = job(h, jobId)
  expect(final.counts['no-match']).toBe(5000)
  expect(elapsed).toBeGreaterThan(3000) // long enough for the limit to matter
  // The first write seen is the start's own; the last is the forced flush at the end.
  expect(seen.size).toBeLessThanOrEqual(Math.floor(elapsed / 2000) + 3)
})

test('dedupe copy reuses a library file; skip skips; download fetches again', async () => {
  const f = fake()
  const h = await harness('dedupe', f, { options: { dedupe: 'copy' } })
  await h.manager.load()
  const shared = makeTracks(2, 'S')
  const first = await h.manager.start(collection('playlist', 'First list', shared), 'all')
  await waitFor(() => job(h, first.jobId).status === 'completed')
  expect(f.calls).toHaveLength(2)

  const mixed = [shared[0], ...makeTracks(1, 'N')]
  const second = await h.manager.start(collection('album', 'Second list', mixed), 'all')
  await waitFor(() => job(h, second.jobId).status === 'completed')
  expect(f.calls).toHaveLength(3) // only the new track was fetched
  const copied = h.manager.filePath(second.jobId, 0) as string
  const original = h.manager.filePath(first.jobId, 0) as string
  expect(copied).not.toBe(original)
  expect((await stat(copied)).size).toBe((await stat(original)).size)
  expect(await readFile(copied)).toEqual(await readFile(original))

  const optionsFile = join(h.dataDir, 'options.json')
  const stored = JSON.parse(await readFile(optionsFile, 'utf-8'))
  await writeFile(optionsFile, JSON.stringify({ ...stored, dedupe: 'skip' }))
  await new Promise((r) => setTimeout(r, 2100)) // options are re-read every 2 s
  const third = await h.manager.start(collection('album', 'Third list', [shared[1]]), 'all')
  await waitFor(() => job(h, third.jobId).status === 'completed')
  expect(job(h, third.jobId).counts.skipped).toBe(1)
  expect(f.calls).toHaveLength(3)
})

test('the same track twice in one collection is fetched once', async () => {
  const f = fake()
  const h = await harness('dup', f)
  await h.manager.load()
  const t = makeTracks(2, 'D')
  const { jobId } = await h.manager.start(
    collection('playlist', 'Twice', [t[0], t[1], t[0]]),
    'all'
  )
  await waitFor(() => job(h, jobId).status === 'completed')
  expect(f.calls.filter((c) => c === t[0].id)).toHaveLength(1)
  const done = job(h, jobId)
  expect(done.counts.done).toBe(3)
  const watched = h.manager.watch(jobId)
  expect(watched?.states[2].dupOf).toBe(0)
  expect(watched?.states[2].file).toBe(watched?.states[0].file)
  expect((await filesIn(done.dir)).filter((n) => n.endsWith('.opus'))).toHaveLength(2)
})

test('single track: no folder; unavailable tracks are skipped; clashing names get (2)', async () => {
  const f = fake()
  const h = await harness('single', f)
  await h.manager.load()
  const one = await h.manager.start(collection('track', 'Lone', makeTracks(1, 'L')), 'all')
  await waitFor(() => job(h, one.jobId).status === 'completed')
  expect(job(h, one.jobId).dir).toBe(h.out)
  expect(await filesIn(h.out)).toContain('Tester - Song 0.opus')

  const tracks = [
    ...makeTracks(2, 'C'),
    { ...makeTracks(1, 'U')[0], unavailable: 'region' as const }
  ]
  tracks[1].title = 'Song 0' // same "Tester - Song 0" as the lone track, different id
  const two = await h.manager.start(collection('track', 'Clash', tracks), [1, 2])
  await waitFor(() => job(h, two.jobId).status === 'completed')
  const files = await filesIn(h.out)
  expect(files).toContain('Tester - Song 0 (2).opus')
  expect(job(h, two.jobId).counts.skipped).toBe(1)
})

test('failed tracks retry; remove with trashFiles deletes the files and the folder', async () => {
  let failing = true
  const f = fake(async (ctx) => {
    if (failing && ctx.track.title === 'Song 1') {
      return { ok: false, kind: 'transient', message: 'boom' }
    }
    return okFile(ctx)
  })
  const h = await harness('retry', f)
  await h.manager.load()
  const { jobId } = await h.manager.start(collection('album', 'Retry Me', makeTracks(3)), 'all')
  await waitFor(() => job(h, jobId).status === 'completed')
  expect(job(h, jobId).counts.failed).toBe(1)
  expect(job(h, jobId).counts.done).toBe(2)

  expect(h.manager.watch(jobId)?.states[1].err).toBe('boom')
  failing = false
  h.manager.retry(jobId)
  await waitFor(() => job(h, jobId).status === 'completed')
  expect(job(h, jobId).counts.done).toBe(3)
  const dir = job(h, jobId).dir
  await h.manager.remove([jobId], { trashFiles: true })
  expect(h.manager.list()).toHaveLength(0)
  await expect(stat(dir)).rejects.toThrow()
  const saved = JSON.parse(await readFile(join(h.dataDir, 'jobs.json'), 'utf-8'))
  expect(saved).toEqual([])
})

test("a job keeps the format it was started with, not the options'", async () => {
  const seen: string[] = []
  const f = fake(async (ctx) => {
    seen.push(ctx.container)
    return okFile(ctx)
  })
  const h = await harness('format', f, { options: { container: 'opus', mp3Bitrate: 320 } })
  await h.manager.load()

  // MP3 at 128 kb/s for this job: the provider gets the original, the file is re-encoded.
  const mp3 = await h.manager.start(
    collection('playlist', 'Mp3 job', makeTracks(1, 'M')),
    'all',
    undefined,
    { container: 'mp3', mp3Bitrate: 128 }
  )
  await waitFor(() => job(h, mp3.jobId).status === 'completed')
  const mp3File = h.manager.filePath(mp3.jobId, 0) as string
  expect(mp3File.endsWith('.mp3')).toBe(true)
  const verdict = await verifyAudio(mp3File, ffmpeg, 3000, 1000)
  expect(verdict.ok && verdict.info.kbps).toBe(128)

  // M4A for another job reaches the provider; the saved job meta holds the choice.
  const m4a = await h.manager.start(
    collection('playlist', 'M4a job', makeTracks(1, 'A')),
    'all',
    undefined,
    { container: 'm4a' }
  )
  await waitFor(() => job(h, m4a.jobId).status === 'completed')
  expect(seen).toEqual(['auto', 'm4a'])
  const meta = JSON.parse(
    await readFile(join(h.dataDir, 'collections', `${m4a.jobId}.meta.json`), 'utf-8')
  )
  expect(meta.container).toBe('m4a')
  expect(meta.mp3Bitrate).toBe(320)
})

test('a no-match on YouTube falls through to SoundCloud, which is recorded as the source', async () => {
  const youtube = fake(async (ctx) => {
    const n = Number(ctx.track.title.replace('Song ', ''))
    if (n === 1) return okFile(ctx)
    return { ok: false, kind: 'no-match' }
  })
  const soundcloud = fake(async (ctx) => {
    const n = Number(ctx.track.title.replace('Song ', ''))
    if (n === 2) return { ok: false, kind: 'no-match' }
    return okFile(ctx)
  }, 'soundcloud')
  const h = await harness('soundcloud-fallback', youtube, { more: [soundcloud.provider] })
  await h.manager.load()
  const { jobId } = await h.manager.start(
    collection('playlist', 'Two sources', makeTracks(3)),
    'all'
  )
  await waitFor(() => job(h, jobId).status === 'completed')
  await waitFor(() => h.finished.length > 0, 5_000) // the last state is saved by then

  // Track 0: YouTube said no, SoundCloud supplied it. Track 1: YouTube. Track 2: nobody.
  expect(youtube.calls).toHaveLength(3)
  expect([...soundcloud.calls].sort()).toEqual([id22('T', 0), id22('T', 2)])
  expect(job(h, jobId).counts.done).toBe(2)
  expect(job(h, jobId).counts['no-match']).toBe(1)
  const state = JSON.parse(
    await readFile(join(h.dataDir, 'collections', `${jobId}.state.json`), 'utf-8')
  ) as Array<{ i: number; s: string; p?: string; q?: string }>
  const by = (i: number): { s: string; p?: string; q?: string } => state.find((x) => x.i === i)!
  expect(by(0)).toMatchObject({ s: 'done', p: 'soundcloud' })
  expect(by(0).q).toMatch(/^OPUS \d+k$/)
  expect(by(1)).toMatchObject({ s: 'done', p: 'youtube' })
  expect(by(2).s).toBe('no-match')
})

test('another version is checked against its own length and the track says how far off it is', async () => {
  // Spotify says 23 s; the source is the 3 s version, 20 s shorter.
  const tracks = makeTracks(2, 'V').map((t) => ({ ...t, durationMs: 23_000 }))
  const f = fake(async (ctx) => {
    const result = await okFile(ctx)
    return ctx.track.title === 'Song 0' && result.ok ? { ...result, offset: -20 } : result
  })
  const h = await harness('version', f)
  await h.manager.load()
  const { jobId } = await h.manager.start(collection('album', 'Versions', tracks), 'all')
  await waitFor(() => job(h, jobId).status === 'completed')
  const states = h.manager.watch(jobId)!.states
  // With the offset the 3 s file fits; without it, 20 s off is rejected.
  expect(states[0].s).toBe('done')
  expect(states[0].alt).toBe(-20)
  expect(states[1].s).not.toBe('done')
  expect(states[1].alt).toBeUndefined()
})

test("the user's own link: only that link is downloaded, kept across retries, and replaces a finished file", async () => {
  const links: Array<string | undefined> = []
  const f = fake(async (ctx) => {
    links.push(ctx.state.src)
    if (!ctx.state.src && ctx.track.title === 'Song 1') return { ok: false, kind: 'no-match' }
    const result = await okFile(ctx)
    return result.ok && ctx.state.src ? { ...result, own: true, match: undefined } : result
  })
  const other = fake(async () => ({ ok: false, kind: 'no-match' }), 'soundcloud')
  const h = await harness('own-link', f, { more: [other.provider] })
  await h.manager.load()
  const { jobId } = await h.manager.start(
    collection('album', 'Own Links', makeTracks(2, 'L')),
    'all'
  )
  await waitFor(() => job(h, jobId).status === 'completed')
  expect(job(h, jobId).counts['no-match']).toBe(1)
  const soundcloudCalls = other.calls.length

  const link = 'https://soundcloud.com/someone/song-1'
  expect(await h.manager.setSource(jobId, 1, link)).toBe(true)
  await waitFor(() => job(h, jobId).status === 'completed')
  const state = h.manager.watch(jobId)!.states[1]
  expect(state.s).toBe('done')
  expect(state.src).toBe(link)
  expect(links.at(-1)).toBe(link)
  // The own link goes through the yt-dlp downloader alone.
  expect(other.calls.length).toBe(soundcloudCalls)

  // A finished track given a link is downloaded again under the same name, with no "(2)" copy.
  const before = await filesIn(job(h, jobId).dir)
  expect(await h.manager.setSource(jobId, 0, 'https://www.youtube.com/watch?v=abcdefghijk')).toBe(
    true
  )
  await waitFor(
    () =>
      job(h, jobId).status === 'completed' &&
      h.manager.watch(jobId)!.states[0].src !== undefined &&
      h.manager.watch(jobId)!.states[0].s === 'done'
  )
  expect(await filesIn(job(h, jobId).dir)).toEqual(before)
})
