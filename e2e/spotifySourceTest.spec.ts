import { expect, test } from '@playwright/test'
import { testSource, type SourceTestDeps } from '../src/main/spotify/sourceTest'
import { createTrackSearch } from '../src/main/spotify/trackSearch'
import type { SpotifyTrackMeta } from '../src/shared/spotify'
import { fakeInnertube, ytmSongs, ytVideos, type Answer } from './innertubeFake'

// The add dialog's source check with yt-dlp replaced by a fake `run`. Node only.

const tracks: SpotifyTrackMeta[] = [
  { id: '', title: 'Local', artists: ['X'], album: 'A', durationMs: 1000, unavailable: 'local' },
  { id: 'sp1', title: 'Soul', artists: ['Mari Sarg'], album: 'A', durationMs: 200_000 }
]

const goodSong = ytmSongs([
  { id: 'vid123abcde', title: 'Soul', artist: 'Mari Sarg', album: 'Soul', length: '3:20' }
])
const formats = (ids: Array<[string, number]>): string =>
  JSON.stringify({ formats: ids.map(([format_id, abr]) => ({ format_id, abr })) })

type Reply = { code: number | null; stdout: string; stderr: string }
const ok = (stdout: string): Reply => ({ code: 0, stdout, stderr: '' })

interface Routes {
  ytm?: (query: string, nth: number) => Answer
  yt?: (query: string, nth: number) => Answer
}

function deps(
  answer: (args: string[]) => Reply | Error,
  routes: Routes = {},
  over: Partial<SourceTestDeps> = {}
): SourceTestDeps & {
  calls: string[][]
  innertube: ReturnType<typeof fakeInnertube>
  logs: string[]
} {
  const calls: string[][] = []
  const logs: string[] = []
  const innertube = fakeInnertube({ ytm: routes.ytm ?? (() => goodSong), yt: routes.yt })
  const run: SourceTestDeps['run'] = async (args) => {
    calls.push(args)
    const reply = answer(args)
    if (reply instanceof Error) throw reply
    return reply
  }
  const baseArgs = async (): Promise<string[]> => ['--proxy', 'http://p']
  return {
    calls,
    innertube,
    logs,
    run,
    baseArgs,
    search: createTrackSearch({
      fetch: innertube.fetch,
      run,
      baseArgs,
      strictness: () => 'normal'
    }),
    log: (_level, message) => logs.push(message),
    available: async () => true,
    ...over
  }
}

test('works: matches a track and reads the formats, suggesting Opus without Premium', async () => {
  const d = deps(() =>
    ok(
      formats([
        ['251', 141.2],
        ['140', 129.5]
      ])
    )
  )
  const result = await testSource(d, tracks)
  expect(result).toMatchObject({
    provider: 'youtube',
    ok: true,
    suggested: 'auto',
    track: { index: 1, title: 'Soul' },
    match: { channel: 'Mari Sarg', topic: true, deltaSec: 0 },
    formats: { opusKbps: 141, aacKbps: 130, premium: false }
  })
  expect(result.match?.score).toBeGreaterThan(60)
  // The search is one InnerTube request; yt-dlp only reads the formats and downloads nothing.
  expect(d.innertube.calls.map((c) => c.host)).toEqual(['ytm'])
  expect(d.calls).toHaveLength(1)
  const info = d.calls[0]
  expect(info).toContain('--proxy')
  expect(info).toContain('--no-playlist')
  expect(info).toContain('-J')
  expect(info.at(-1)).toBe('https://www.youtube.com/watch?v=vid123abcde')
  expect(d.logs).toContain('source test')
})

test('premium: itag 141 suggests M4A', async () => {
  const d = deps(() =>
    ok(
      formats([
        ['251', 150],
        ['141', 256],
        ['140', 128]
      ])
    )
  )
  const result = await testSource(d, tracks, 1)
  expect(result).toMatchObject({
    ok: true,
    suggested: 'm4a',
    formats: { aacKbps: 256, premium: true }
  })
})

test('a sign-in error is signin', async () => {
  const d = deps(() => ({
    code: 1,
    stdout: '',
    stderr: 'ERROR: [youtube] x: Sign in to confirm you are not a bot.\n'
  }))
  expect(await testSource(d, tracks)).toMatchObject({
    ok: false,
    problem: 'signin',
    suggested: 'auto'
  })
})

test('nothing acceptable is no-match', async () => {
  const bad = ytVideos([
    { id: 'other000001', title: 'Completely different', channel: 'Nobody', length: '15:00' }
  ])
  const d = deps(() => ok('{}'), { ytm: () => ytmSongs([]), yt: () => bad })
  const result = await testSource(d, tracks)
  expect(result).toMatchObject({ ok: false, problem: 'no-match', track: { index: 1 } })
  expect(d.logs).toContain('source test: no match')
  expect(d.calls).toHaveLength(0)
})

test('a missing yt-dlp is engine, from the check and from a spawn error', async () => {
  const none = deps(() => ok('{}'), {}, { available: async () => false })
  expect(await testSource(none, tracks)).toMatchObject({ ok: false, problem: 'engine' })
  expect(none.calls).toHaveLength(0)

  const enoent = Object.assign(new Error('spawn yt-dlp ENOENT'), { code: 'ENOENT' })
  expect(
    await testSource(
      deps(() => enoent),
      tracks
    )
  ).toMatchObject({
    ok: false,
    problem: 'engine'
  })
})

test('a network failure is network, and a list with no downloadable track is no-match', async () => {
  const down = new Error('getaddrinfo ENOTFOUND www.youtube.com')
  const d = deps(
    () => ({
      code: 1,
      stdout: '',
      stderr: 'ERROR: unable to download webpage: getaddrinfo ENOTFOUND www.youtube.com\n'
    }),
    { ytm: () => down, yt: () => down }
  )
  expect(await testSource(d, tracks)).toMatchObject({ ok: false, problem: 'network' })
  expect(
    await testSource(
      deps(() => ok('{}')),
      [tracks[0]]
    )
  ).toMatchObject({
    ok: false,
    problem: 'no-match'
  })
})
