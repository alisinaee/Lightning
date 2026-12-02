import { expect, test } from '@playwright/test'
import { testSource, type SourceTestDeps } from '../src/main/spotify/sourceTest'
import type { SpotifyTrackMeta } from '../src/shared/spotify'

// The add dialog's source check with yt-dlp replaced by a fake `run`. Node only.

const tracks: SpotifyTrackMeta[] = [
  { id: '', title: 'Local', artists: ['X'], album: 'A', durationMs: 1000, unavailable: 'local' },
  { id: 'sp1', title: 'Soul', artists: ['Mari Sarg'], album: 'A', durationMs: 200_000 }
]

const search = JSON.stringify({
  entries: [{ id: 'vid123abcde', title: 'Soul', channel: 'Mari Sarg - Topic', duration: 200.4 }]
})
const formats = (ids: Array<[string, number]>): string =>
  JSON.stringify({ formats: ids.map(([format_id, abr]) => ({ format_id, abr })) })

type Reply = { code: number | null; stdout: string; stderr: string }
const ok = (stdout: string): Reply => ({ code: 0, stdout, stderr: '' })

function deps(
  answer: (args: string[]) => Reply | Error,
  over: Partial<SourceTestDeps> = {}
): SourceTestDeps & { calls: string[][] } {
  const calls: string[][] = []
  return {
    calls,
    run: async (args) => {
      calls.push(args)
      const reply = answer(args)
      if (reply instanceof Error) throw reply
      return reply
    },
    baseArgs: async () => ['--proxy', 'http://p'],
    strictness: () => 'normal',
    available: async () => true,
    ...over
  }
}

const isSearch = (args: string[]): boolean => args.includes('--flat-playlist')

test('works: matches a track and reads the formats, suggesting Opus without Premium', async () => {
  const d = deps((args) =>
    isSearch(args)
      ? ok(search)
      : ok(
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
    match: { channel: 'Mari Sarg', topic: true, deltaSec: 0.4 },
    formats: { opusKbps: 141, aacKbps: 130, premium: false }
  })
  expect(result.match?.score).toBeGreaterThan(60)
  // The same search and the sign-in/proxy arguments; the info call downloads nothing.
  expect(d.calls[0]).toContain('--proxy')
  const info = d.calls[1]
  expect(info).toContain('--no-playlist')
  expect(info).toContain('-J')
  expect(info.at(-1)).toBe('https://music.youtube.com/watch?v=vid123abcde')
})

test('premium: itag 141 suggests M4A', async () => {
  const d = deps((args) =>
    isSearch(args)
      ? ok(search)
      : ok(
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
  const bad = JSON.stringify({
    entries: [
      { id: 'other000001', title: 'Completely different', channel: 'Nobody', duration: 900 }
    ]
  })
  const d = deps(() => ok(bad))
  const result = await testSource(d, tracks)
  expect(result).toMatchObject({ ok: false, problem: 'no-match', track: { index: 1 } })
})

test('a missing yt-dlp is engine, from the check and from a spawn error', async () => {
  const none = deps(() => ok(search), { available: async () => false })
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
  const d = deps(() => ({
    code: 1,
    stdout: '',
    stderr: 'ERROR: unable to download webpage: getaddrinfo ENOTFOUND music.youtube.com\n'
  }))
  expect(await testSource(d, tracks)).toMatchObject({ ok: false, problem: 'network' })
  expect(
    await testSource(
      deps(() => ok(search)),
      [tracks[0]]
    )
  ).toMatchObject({
    ok: false,
    problem: 'no-match'
  })
})
