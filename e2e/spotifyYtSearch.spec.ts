import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { pick, score } from '../src/main/spotify/match'
import { createTrackSearch, type TrackSearchDeps } from '../src/main/spotify/trackSearch'
import {
  parseDuration,
  parseYoutubeMusicResults,
  parseYoutubeResults,
  searchYoutube,
  searchYoutubeMusic,
  YtSearchError
} from '../src/main/spotify/ytSearch'
import type { SpotifyTrackMeta } from '../src/shared/spotify'
import { fakeInnertube, YTM_NO_RESULTS, ytmSongs, ytVideos, type Answer } from './innertubeFake'

// The InnerTube search: parsers on saved responses, the request itself, and the order the
// searcher tries things in. Node only.

const fixture = (name: string): string =>
  readFileSync(join(__dirname, 'fixtures', 'spotify', name), 'utf8')

const doja: SpotifyTrackMeta = {
  id: 'sp-doja',
  title: 'Paint The Town Red',
  artists: ['Doja Cat'],
  album: 'Scarlet',
  durationMs: 230_000,
  isrc: 'USRC12301234'
}

test.describe('parsers', () => {
  test('durations: m:ss, h:mm:ss, and nothing else', () => {
    expect(parseDuration('3:52')).toBe(232)
    expect(parseDuration('1:02:03')).toBe(3723)
    expect(parseDuration('0:31')).toBe(31)
    expect(parseDuration('LIVE')).toBeUndefined()
    expect(parseDuration('3:75')).toBeUndefined()
    expect(parseDuration('')).toBeUndefined()
  })

  test('YouTube: ids, joined titles, channels and seconds from a real response', () => {
    const list = parseYoutubeResults(JSON.parse(fixture('yt-search-doja.json')))
    expect(list.map((c) => c.id)).toEqual([
      'kzMNOf8btMo',
      'm4_9TFeMfJE',
      'EiAMmYbr3vA',
      'kijSRA6YD0U',
      'tlBrQU07yV0',
      'skZV05aA4vs',
      '2U3Jh3crlWw'
    ])
    expect(list[1]).toEqual({
      id: 'm4_9TFeMfJE',
      title: 'Doja Cat - Paint The Town Red (Official Video)',
      channel: 'Doja Cat',
      duration: 296,
      fromSongs: false,
      fromIsrc: false
    })
    expect(list[5].duration).toBe(31)
  })

  test('YouTube Music: songs from playlistItemData or the play overlay, artists, duration', () => {
    const list = parseYoutubeMusicResults(JSON.parse(fixture('ytm-search-songs.json')), {
      fromIsrc: true
    })
    expect(list.map((c) => c.id)).toEqual([
      'ytmDoja0001',
      'ytmDoja0002',
      'ytmDuet0003',
      'ytmLong0004'
    ])
    expect(list[0]).toEqual({
      id: 'ytmDoja0001',
      title: 'Paint The Town Red',
      channel: 'Doja Cat - Topic',
      duration: 230,
      fromSongs: true,
      fromIsrc: true
    })
    expect(list[2].channel).toBe('Daft Punk & Pharrell Williams - Topic')
    expect(list[3].duration).toBe(3723)
  })

  test('a leading "Song" word in the subtitle is not the artist', () => {
    const data = JSON.parse(ytmSongs([{ id: 'abcdefghijk', title: 'T', artist: 'Song' }]))
    const runs =
      data.contents.tabbedSearchResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer
        .contents[0].musicShelfRenderer.contents[0].musicResponsiveListItemRenderer.flexColumns[1]
        .musicResponsiveListItemFlexColumnRenderer.text.runs
    runs.unshift({ text: 'Song' }, { text: ' • ' }, { text: 'Real Artist' })
    runs.splice(3, 1)
    const [first] = parseYoutubeMusicResults(data)
    expect(first.channel).toBe('Real Artist - Topic')
  })

  test('"No results", junk and wrong shapes give [] and never throw', () => {
    expect(parseYoutubeMusicResults(JSON.parse(fixture('ytm-search-empty.json')))).toEqual([])
    for (const junk of [null, undefined, 5, 'x', [], {}, { contents: 7 }, [[[[]]]]]) {
      expect(parseYoutubeResults(junk)).toEqual([])
      expect(parseYoutubeMusicResults(junk)).toEqual([])
    }
    // Renderers with missing or odd fields are skipped, the good one stays.
    const odd = {
      a: { videoRenderer: { videoId: 12, title: { runs: [{ text: 'x' }] } } },
      b: { videoRenderer: { videoId: 'short' } },
      c: { videoRenderer: { videoId: 'abcdefghijk', title: { runs: 'nope' } } },
      d: { videoRenderer: { videoId: 'abcdefghijl', title: { runs: [{ text: 'Ok' }] } } }
    }
    expect(parseYoutubeResults(odd)).toEqual([
      {
        id: 'abcdefghijl',
        title: 'Ok',
        fromSongs: false,
        fromIsrc: false,
        channel: undefined,
        duration: undefined
      }
    ])
  })

  test('a very deep tree does not blow the stack', () => {
    let deep: unknown = {
      videoRenderer: { videoId: 'abcdefghijk', title: { runs: [{ text: 'T' }] } }
    }
    for (let i = 0; i < 50_000; i++) deep = { x: deep }
    expect(parseYoutubeResults(deep)).toEqual([])
  })
})

test.describe('requests', () => {
  test('YouTube: a WEB client POST with the videos filter', async () => {
    const f = fakeInnertube({ yt: () => fixture('yt-search-doja.json') })
    const list = await searchYoutube('Doja Cat Paint The Town Red', f.fetch)
    expect(list.length).toBe(7)
    expect(f.calls[0]).toMatchObject({
      host: 'yt',
      url: 'https://www.youtube.com/youtubei/v1/search?prettyPrint=false',
      query: 'Doja Cat Paint The Town Red'
    })
    expect(f.calls[0].params).toBe('EgIQAQ%3D%3D')
  })

  test('YouTube Music: a WEB_REMIX POST with the songs filter, ISRC flag passed on', async () => {
    const f = fakeInnertube({ ytm: () => fixture('ytm-search-songs.json') })
    const list = await searchYoutubeMusic('USRC12301234', f.fetch, undefined, { fromIsrc: true })
    expect(list[0].fromIsrc).toBe(true)
    expect(f.calls[0].url).toBe('https://music.youtube.com/youtubei/v1/search?prettyPrint=false')
    expect(f.calls[0].params).toBe('EgWKAQIIAWoKEAoQAxAEEAkQBQ%3D%3D')
  })

  test('an empty answer is [], a bad status or a broken connection is a YtSearchError', async () => {
    expect(
      await searchYoutubeMusic('q', fakeInnertube({ ytm: () => YTM_NO_RESULTS }).fetch)
    ).toEqual([])
    expect(await searchYoutube('q', fakeInnertube({ yt: () => 'not json' }).fetch)).toEqual([])
    await expect(searchYoutube('q', fakeInnertube({ yt: () => 429 }).fetch)).rejects.toBeInstanceOf(
      YtSearchError
    )
    await expect(
      searchYoutube('q', fakeInnertube({ yt: () => new Error('ECONNRESET') }).fetch)
    ).rejects.toMatchObject({ message: 'ECONNRESET' })
  })

  test('a cancelled signal rethrows the abort instead of a YtSearchError', async () => {
    const controller = new AbortController()
    const fetch = (async (_url: string, init?: { signal?: AbortSignal }) => {
      controller.abort(new Error('stop'))
      throw init?.signal?.reason
    }) as never
    await expect(searchYoutube('q', fetch, controller.signal)).rejects.not.toBeInstanceOf(
      YtSearchError
    )
  })

  test('the 15 s timeout reaches the fetch as an abort signal', async () => {
    let signal: AbortSignal | undefined
    const fetch = (async (_url: string, init?: { signal?: AbortSignal }) => {
      signal = init?.signal
      throw new Error('boom')
    }) as never
    await searchYoutube('q', fetch).catch(() => undefined)
    expect(signal).toBeDefined()
    expect(signal?.aborted).toBe(false)
  })
})

interface Setup {
  ytm?: (query: string, nth: number) => Answer
  yt?: (query: string, nth: number) => Answer
  run?: TrackSearchDeps['run']
}

function searcher(setup: Setup): {
  search: ReturnType<typeof createTrackSearch>
  innertube: ReturnType<typeof fakeInnertube>
  runCalls: string[][]
  logs: Array<[string, unknown]>
} {
  const innertube = fakeInnertube({ ytm: setup.ytm, yt: setup.yt })
  const runCalls: string[][] = []
  const logs: Array<[string, unknown]> = []
  const search = createTrackSearch({
    fetch: innertube.fetch,
    run:
      setup.run ??
      (async (args) => {
        runCalls.push(args)
        return { code: 0, stdout: JSON.stringify({ entries: [] }), stderr: '' }
      }),
    baseArgs: async () => [],
    strictness: () => 'normal',
    log: (_level, message, data) => logs.push([message, data])
  })
  return { search, innertube, runCalls, logs }
}

const dojaAudio = ytmSongs([
  { id: 'ytmDoja0001', title: 'Paint The Town Red', artist: 'Doja Cat', length: '3:50' }
])

test.describe('search order', () => {
  test('YouTube Music first: the ISRC, then the song title; the first accepted pick wins', async () => {
    const s = searcher({ ytm: () => dojaAudio })
    const out = await s.search(doja)
    expect(out).toMatchObject({
      ok: true,
      picked: { id: 'ytmDoja0001', fromIsrc: true },
      stats: { via: 'ytm' }
    })
    // The ISRC search found it, so nothing else ran.
    expect(s.innertube.calls.map((c) => [c.host, c.query])).toEqual([['ytm', 'USRC12301234']])
  })

  test('no ISRC: "<artist> <title>" on YouTube Music', async () => {
    const s = searcher({ ytm: () => dojaAudio })
    await s.search({ ...doja, isrc: undefined, title: 'Paint The Town Red (feat. X)' })
    expect(s.innertube.calls.map((c) => c.query)).toEqual(['Doja Cat Paint The Town Red'])
  })

  test('YouTube Music empty: YouTube is used with "<artist> - <title> audio" first', async () => {
    const s = searcher({
      ytm: () => YTM_NO_RESULTS,
      yt: () => fixture('yt-search-doja.json')
    })
    const out = await s.search(doja)
    expect(out.ok && out.picked?.id).toBeTruthy()
    expect(s.innertube.calls.map((c) => [c.host, c.query])).toEqual([
      ['ytm', 'USRC12301234'],
      ['ytm', 'Doja Cat Paint The Town Red'],
      ['yt', 'Doja Cat - Paint The Town Red audio']
    ])
    expect(s.runCalls).toHaveLength(0)
  })

  test('the second YouTube query joins every artist, when the first finds nothing good', async () => {
    const s = searcher({
      ytm: () => YTM_NO_RESULTS,
      yt: (_q, nth) =>
        nth === 0
          ? ytVideos([{ id: 'other000001', title: 'Unrelated', channel: 'Nobody', length: '9:00' }])
          : fixture('yt-search-doja.json')
    })
    const out = await s.search({ ...doja, artists: ['Doja Cat', 'SZA'] })
    expect(out.ok && out.picked).toBeTruthy()
    expect(s.innertube.calls.filter((c) => c.host === 'yt').map((c) => c.query)).toEqual([
      'Doja Cat - Paint The Town Red audio',
      'Doja Cat SZA Paint The Town Red'
    ])
  })

  test('YouTube Music returning no songs once skips it for the rest of the session', async () => {
    const s = searcher({ ytm: () => YTM_NO_RESULTS, yt: () => fixture('yt-search-doja.json') })
    await s.search(doja)
    const before = s.innertube.calls.length
    const second = await s.search({ ...doja, id: 'sp2' })
    expect(second.ok && second.stats.ytmSkipped).toBe(true)
    expect(s.innertube.calls.slice(before).every((c) => c.host === 'yt')).toBe(true)
    // A fresh searcher is a fresh session.
    const other = searcher({ ytm: () => dojaAudio })
    expect((await other.search(doja)).ok).toBe(true)
    expect(other.innertube.calls[0].host).toBe('ytm')
  })

  test('an empty ISRC search alone does not set the flag; the title search still runs', async () => {
    const s = searcher({
      ytm: (q) => (q === 'USRC12301234' ? YTM_NO_RESULTS : dojaAudio)
    })
    const out = await s.search(doja)
    expect(out).toMatchObject({ ok: true, picked: { id: 'ytmDoja0001', fromIsrc: false } })
    const again = await s.search(doja)
    expect(again.ok && again.stats.ytmSkipped).toBe(false)
  })

  test('YouTube Music failing at the network level still tries YouTube, without yt-dlp', async () => {
    const s = searcher({
      ytm: () => new Error('ECONNRESET'),
      yt: () => fixture('yt-search-doja.json')
    })
    const out = await s.search(doja)
    expect(out).toMatchObject({ ok: true, stats: { via: 'yt' } })
    expect(s.runCalls).toHaveLength(0)
  })

  test('both failing at the network level: yt-dlp is the last fallback', async () => {
    const down = new Error('ENOTFOUND')
    const runCalls: string[][] = []
    const s = searcher({
      ytm: () => down,
      yt: () => down,
      run: async (args) => {
        runCalls.push(args)
        return {
          code: 0,
          stdout: JSON.stringify({
            entries: [
              {
                id: 'dlpVid00001',
                title: 'Paint The Town Red',
                channel: 'Doja Cat - Topic',
                duration: 230
              }
            ]
          }),
          stderr: ''
        }
      }
    })
    const out = await s.search(doja)
    expect(out).toMatchObject({ ok: true, picked: { id: 'dlpVid00001' }, stats: { via: 'yt-dlp' } })
    expect(runCalls[0]).toContain('--flat-playlist')
  })

  test('empty lists never reach yt-dlp: no match is logged with the counts and the best score', async () => {
    const s = searcher({
      ytm: () => YTM_NO_RESULTS,
      yt: () =>
        ytVideos([
          { id: 'other000001', title: 'Paint The Town Red cover', channel: 'X', length: '3:51' }
        ])
    })
    const out = await s.search(doja)
    expect(out).toMatchObject({ ok: true, picked: null, stats: { ytm: 0, yt: 2 } })
    expect(s.runCalls).toHaveLength(0)
    const line = s.logs.find(([message]) => message === 'no match')
    expect(line?.[1]).toMatchObject({ track: 'Doja Cat - Paint The Town Red', ytm: 0, yt: 2 })
    expect(typeof (line?.[1] as { best: unknown }).best).toBe('number')
  })

  test('a cancelled search stops', async () => {
    const controller = new AbortController()
    controller.abort()
    const s = searcher({ ytm: () => dojaAudio })
    expect(await s.search(doja, controller.signal)).toMatchObject({
      ok: false,
      result: { kind: 'transient', message: 'Cancelled' }
    })
    expect(s.innertube.calls).toHaveLength(0)
  })

  test('the Doja Cat results pick the 3:52 audio, never the 4:56 video or the live lounge', () => {
    const list = parseYoutubeResults(JSON.parse(fixture('yt-search-doja.json')))
    const picked = pick(doja, list, 'normal')
    expect(picked).not.toBeNull()
    expect(picked?.duration).toBe(232)
    expect(['kzMNOf8btMo', 'kijSRA6YD0U']).toContain(picked?.id)
    const video = list.find((c) => c.id === 'm4_9TFeMfJE')!
    const lounge = list.find((c) => c.id === 'tlBrQU07yV0')!
    expect(score(doja, video)).toBeNull()
    expect(score(doja, lounge)).toBeNull()
  })
})
