import { expect, test } from '@playwright/test'
import { request } from 'node:http'
import { buildActivity } from '../src/main/activity'
import { LocalApi, type LocalApiDeps } from '../src/main/localApi'
import { startFromBrowser, type BrowserStartDeps } from '../src/main/spotify/fromBrowser'
import type { DownloadState } from '../src/shared/types'
import type { SpotifyCollectionMeta, SpotifyJobSummary } from '../src/shared/spotify'

// Node only: the extension's Spotify and activity routes, on a real listener with fake deps.

const EXTENSION = 'chrome-extension://abcdefghijklmnop'
const KEY = 'test-key'
const id = (n: number): string => `t${n}`.padEnd(22, 'x')

function call(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: unknown
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8')
          resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : {} })
        })
      }
    )
    req.on('error', reject)
    req.end(body ? JSON.stringify(body) : undefined)
  })
}

interface Harness {
  api: LocalApi
  port: number
  spotify: Array<{ url: string; preselect?: string[] }>
  started: Array<{ url: string; trackIds?: string[] }>
  focused: Array<{ kind: string; id: string }>
  menuDownload: { value: boolean }
  startImpl: { fn: LocalApiDeps['onSpotifyStart'] }
  post: (path: string, body: unknown, auth?: boolean) => ReturnType<typeof call>
}

async function harness(): Promise<Harness> {
  const spotify: Harness['spotify'] = []
  const started: Harness['started'] = []
  const focused: Harness['focused'] = []
  const menuDownload = { value: true }
  const startImpl: Harness['startImpl'] = {
    fn: async (url, trackIds) => {
      started.push({ url, trackIds })
      return { jobId: 'job1', queued: 3, skipped: 1 }
    }
  }
  const api = new LocalApi({
    version: '0',
    token: async () => KEY,
    onAdd: () => {},
    features: () => ({ capture: true, menuDownload: menuDownload.value, menuScan: true }),
    onLinks: () => {},
    onVideo: async () => false,
    onVideoBatch: async () => 0,
    onSpotify: (url, preselect) => spotify.push({ url, preselect }),
    onSpotifyStart: (url, trackIds) => startImpl.fn(url, trackIds),
    activity: () => [
      { id: 'a', kind: 'download', title: 'A', status: 'downloading', progress: 0.5 }
    ],
    onFocus: (kind, jobId) => focused.push({ kind, id: jobId }),
    readClipboard: async () => '',
    requests: () => ({ youtubeCookies: false }),
    onCookies: async () => 0
  })
  await api.setEnabled(true)
  const port = api.port!
  const post = (path: string, body: unknown, auth = true): ReturnType<typeof call> =>
    call(
      port,
      'POST',
      path,
      { Origin: EXTENSION, ...(auth ? { Authorization: `Bearer ${KEY}` } : {}) },
      body
    )
  return { api, port, spotify, started, focused, menuDownload, startImpl, post }
}

test.describe('local API: Spotify and activity', () => {
  let h: Harness
  test.beforeEach(async () => {
    h = await harness()
  })
  test.afterEach(async () => {
    await h.api.stop()
  })

  test('needs the pairing key', async () => {
    const url = 'https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy'
    expect((await h.post('/v1/spotify', { url }, false)).status).toBe(401)
    expect((await call(h.port, 'GET', '/v1/activity', { Origin: EXTENSION })).status).toBe(401)
    expect((await h.post('/v1/focus', { kind: 'spotify', id: 'x' }, false)).status).toBe(401)
    expect(h.spotify).toEqual([])
  })

  test('validates the link and the track ids', async () => {
    for (const url of ['', 'https://example.com/x', 'https://open.spotify.com/artist/abc123', 5]) {
      const bad = await h.post('/v1/spotify', { url })
      expect(bad.status).toBe(400)
      expect(bad.json).toEqual({ error: 'url' })
    }
    const url = 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'
    for (const trackIds of ['x', ['short'], [5], [id(1), 'has space 22 chars long']]) {
      expect((await h.post('/v1/spotify', { url, trackIds })).status).toBe(400)
    }
    const many = Array.from({ length: 10_001 }, (_, n) => id(n))
    expect((await h.post('/v1/spotify', { url, trackIds: many })).status).toBe(400)
    expect(h.spotify).toEqual([])
  })

  test('is off with the browser menu features', async () => {
    h.menuDownload.value = false
    const sent = await h.post('/v1/spotify', { url: 'spotify:track:4aawyAB9vmqN3uQ7FjRGTy' })
    expect(sent).toMatchObject({ status: 403, json: { error: 'off' } })
  })

  test('without start it opens the dialog with the link and the picked ids', async () => {
    const url = 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'
    const sent = await h.post('/v1/spotify', { url, trackIds: [id(1), id(2)] })
    expect(sent).toMatchObject({ status: 200, json: { ok: true, route: 'spotify' } })
    expect(sent.json.started).toBeUndefined()
    expect(h.spotify).toEqual([{ url, preselect: [id(1), id(2)] }])
    // A short link is accepted too (it is resolved in main).
    expect((await h.post('/v1/spotify', { url: 'https://spotify.link/AbCdEf' })).status).toBe(200)
    expect(h.started).toEqual([])
  })

  test('with start it starts a job and answers with the counts', async () => {
    const url = 'https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy'
    const sent = await h.post('/v1/spotify', { url, trackIds: [id(1)], start: true })
    expect(sent).toMatchObject({
      status: 200,
      json: { ok: true, route: 'spotify', started: { jobId: 'job1', queued: 3, skipped: 1 } }
    })
    expect(h.started).toEqual([{ url, trackIds: [id(1)] }])
    expect(h.spotify).toEqual([])
  })

  test('maps start errors to 400 and 502', async () => {
    const url = 'https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy'
    h.startImpl.fn = async () =>
      Promise.reject(Object.assign(new Error('x'), { code: 'not-found' }))
    expect(await h.post('/v1/spotify', { url, start: true })).toMatchObject({
      status: 400,
      json: { error: 'not-found' }
    })
    h.startImpl.fn = async () =>
      Promise.reject(Object.assign(new Error('x'), { code: 'rate-limited' }))
    expect(await h.post('/v1/spotify', { url, start: true })).toMatchObject({
      status: 502,
      json: { error: 'rate-limited' }
    })
    h.startImpl.fn = async () => Promise.reject(new Error('boom'))
    expect(await h.post('/v1/spotify', { url, start: true })).toMatchObject({
      status: 502,
      json: { error: 'network' }
    })
  })

  test('lists the activity and focuses a job', async () => {
    const list = await call(h.port, 'GET', '/v1/activity', {
      Origin: EXTENSION,
      Authorization: `Bearer ${KEY}`
    })
    expect(list.status).toBe(200)
    expect(list.json).toEqual({
      jobs: [{ id: 'a', kind: 'download', title: 'A', status: 'downloading', progress: 0.5 }]
    })
    expect((await h.post('/v1/focus', { kind: 'nope', id: 'x' })).status).toBe(400)
    expect((await h.post('/v1/focus', { kind: 'spotify' })).status).toBe(400)
    expect((await h.post('/v1/focus', { kind: 'spotify', id: 'job1' })).status).toBe(200)
    expect(h.focused).toEqual([{ kind: 'spotify', id: 'job1' }])
  })
})

const track = (n: number, extra: object = {}): SpotifyCollectionMeta['tracks'][number] => ({
  id: id(n),
  title: `Song ${n}`,
  artists: ['A'],
  album: 'B',
  durationMs: 1000,
  ...extra
})
const meta = {
  tracks: [track(0), track(1), track(2), track(3, { unavailable: 'region' })]
} as unknown as SpotifyCollectionMeta

function deps(over: Partial<BrowserStartDeps> = {}): BrowserStartDeps & { picked: number[][] } {
  const picked: number[][] = []
  return {
    probe: async () => meta,
    existing: async () => ({ inLibrary: [1], inFolder: [2] }),
    dedupe: async () => 'skip',
    start: async (_meta, selected) => {
      picked.push(selected)
      return { jobId: 'j' }
    },
    ...over,
    picked
  }
}

test.describe('Download now from the browser', () => {
  test('takes every downloadable track, skipping the downloaded ones', async () => {
    const d = deps()
    expect(await startFromBrowser(d, 'u')).toEqual({ jobId: 'j', queued: 1, skipped: 2 })
    expect(d.picked).toEqual([[0]])
  })

  test('takes only the picked ids, and keeps them all when dedupe is not skip', async () => {
    const d = deps({ dedupe: async () => 'copy' })
    expect(await startFromBrowser(d, 'u', [id(1), id(2), id(3), id(9)])).toEqual({
      jobId: 'j',
      queued: 2,
      skipped: 0
    })
    expect(d.picked).toEqual([[1, 2]])
  })

  test('starts nothing when every pick is a duplicate', async () => {
    const d = deps()
    expect(await startFromBrowser(d, 'u', [id(1), id(2)])).toEqual({
      jobId: '',
      queued: 0,
      skipped: 2
    })
    expect(d.picked).toEqual([])
  })

  test('a failed probe rejects', async () => {
    const d = deps({ probe: async () => Promise.reject(new Error('private')) })
    await expect(startFromBrowser(d, 'u')).rejects.toThrow('private')
  })
})

const state = (idValue: string, over: Partial<DownloadState> = {}): DownloadState =>
  ({
    id: idValue,
    url: 'https://x.test/f',
    fileName: idValue,
    destinationPath: '/d',
    totalBytes: 100,
    bytesDownloaded: 25,
    speedBytesPerSec: 10,
    status: 'downloading',
    startedAt: 1,
    networks: [],
    ...over
  }) as unknown as DownloadState

const spotifyJob = (idValue: string, over: Partial<SpotifyJobSummary> = {}): SpotifyJobSummary =>
  ({
    id: idValue,
    title: 'Playlist',
    status: 'running',
    total: 10,
    speed: 5,
    createdAt: 50,
    counts: { done: 3, skipped: 1, failed: 0, 'no-match': 0 },
    ...over
  }) as unknown as SpotifyJobSummary

test.describe('activity', () => {
  test('has the documented shape, active first, newest first, at most 5', () => {
    const states = [
      state('old-done', { status: 'completed', startedAt: 5, completedAt: 900 }),
      state('d1', { startedAt: 10 }),
      state('yt:v1', { startedAt: 30 }),
      state('tg:c1', { startedAt: 20, totalBytes: 0 }),
      state('sp:ignored'),
      state('d2', { startedAt: 40 }),
      state('d3', { startedAt: 5 })
    ]
    const jobs = buildActivity({ states, spotify: [spotifyJob('s1')] })
    expect(jobs).toHaveLength(5)
    expect(jobs.map((job) => job.id)).toEqual(['s1', 'd2', 'v1', 'c1', 'd1'])
    expect(jobs[0]).toEqual({
      id: 's1',
      kind: 'spotify',
      title: 'Playlist',
      status: 'downloading',
      progress: 0.4,
      speed: 5,
      done: 4,
      total: 10
    })
    expect(jobs[1]).toEqual({
      id: 'd2',
      kind: 'download',
      title: 'd2',
      status: 'downloading',
      progress: 0.25,
      speed: 10,
      done: 25,
      total: 100
    })
    expect(jobs[2].kind).toBe('youtube')
    expect(jobs[3]).toMatchObject({ kind: 'telegram', progress: 0 })
    expect(jobs[3].total).toBeUndefined()
  })

  test('a finished job comes after the running ones', () => {
    const jobs = buildActivity({
      states: [state('done', { status: 'completed', completedAt: 999 })],
      spotify: [spotifyJob('s', { status: 'held' })]
    })
    expect(jobs.map((job) => [job.id, job.status])).toEqual([
      ['s', 'queued'],
      ['done', 'completed']
    ])
    expect(jobs[1].progress).toBe(1)
  })
})
