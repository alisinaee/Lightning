import { expect, test } from '@playwright/test'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { SpotifyCollectionMeta, SpotifyRef } from '../src/shared/spotify'
import { coverFile } from '../src/main/spotify/covers'
import { isAllowedSpotifyHost, type FetchLike } from '../src/main/spotify/fetchTypes'
import {
  fetchCollection,
  ProbeRegistry,
  SpotifyMetaError,
  totp,
  type FetchCollectionOptions
} from '../src/main/spotify/metadata'
import { resolveRef } from '../src/main/spotify/refs'

// Node-only: the metadata chain runs against a fake FetchLike, no network and no Electron.

const fixture = <T = unknown>(name: string): T =>
  JSON.parse(readFileSync(join(__dirname, 'fixtures', 'spotify', name), 'utf8')) as T

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

interface Reply {
  status?: number
  body?: unknown
  text?: string
  headers?: Record<string, string>
}
type Handler = (url: string, init: Parameters<FetchLike>[1]) => Reply | undefined
interface Fake {
  fetch: FetchLike
  calls: string[]
  maxParallel: () => number
}

/** A fetch that answers from the first handler that returns a reply, and logs every URL. */
function fakeFetch(...handlers: Handler[]): Fake {
  const calls: string[] = []
  let live = 0
  let peak = 0
  const fetch: FetchLike = async (url, init) => {
    calls.push(url)
    live++
    peak = Math.max(peak, live)
    await new Promise((r) => setTimeout(r, 1)) // let parallel requests overlap
    live--
    for (const handler of handlers) {
      const reply = handler(url, init)
      if (!reply) continue
      const text = reply.text ?? JSON.stringify(reply.body ?? {})
      const headers = Object.fromEntries(
        Object.entries(reply.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
      )
      return {
        status: reply.status ?? 200,
        headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
        text: async () => text,
        arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer
      }
    }
    return {
      status: 404,
      headers: { get: () => null },
      text: async () => 'no fake route',
      arrayBuffer: async () => new ArrayBuffer(0)
    }
  }
  return { fetch, calls, maxParallel: () => peak }
}

// ---- Handlers for each source ----

const webToken: Handler = (url) =>
  url.startsWith('https://open.spotify.com/api/token')
    ? {
        body: {
          accessToken: 'web-token',
          accessTokenExpirationTimestampMs: Date.now() + 3_600_000,
          isAnonymous: true
        }
      }
    : undefined

/** Answers the web player's GraphQL calls with `answer(operationName, variables)`. */
const pathfinder =
  (answer: (op: string, variables: Json) => Reply): Handler =>
  (url, init) => {
    if (!url.includes('/pathfinder/')) return undefined
    const body = JSON.parse(init?.body ?? '{}') as Json
    return answer(body.operationName, body.variables)
  }

const apiToken: Handler = (url) =>
  url === 'https://accounts.spotify.com/api/token'
    ? { body: { access_token: 'api-token', expires_in: 3600 } }
    : undefined

const embedPage =
  (kind: string, id: string, entityFile: string | (() => unknown)): Handler =>
  (url) => {
    if (url !== `https://open.spotify.com/embed/${kind}/${id}`) return undefined
    const data = typeof entityFile === 'string' ? fixture(entityFile) : entityFile()
    return {
      text: `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script></html>`
    }
  }

const T1: SpotifyRef = { kind: 'track', id: '7pAjIWsm6hN0WGttf9KU1B' }
const PL2: SpotifyRef = { kind: 'playlist', id: '5lBTqUarIRNC2llyWGqdmy' }
const ALBUM: SpotifyRef = { kind: 'album', id: '4aawyAB9vmqN3uQ7FjRGTy' }
const KEY = { clientId: 'id', clientSecret: 'secret' }

const noSleep = async (): Promise<void> => undefined

function opts(f: Fake, more: Partial<FetchCollectionOptions> = {}): FetchCollectionOptions {
  return { fetch: f.fetch, sleep: noSleep, ...more }
}

/** The web-player fixtures behind one fake, keyed by operation. */
function webPlayerAnswers(overrides: Partial<Record<string, () => Reply>> = {}): Handler[] {
  return [
    webToken,
    pathfinder((op) => {
      const override = overrides[op]
      if (override) return override()
      if (op === 'getTrack') return { body: fixture('webplayer-track.json') }
      if (op === 'fetchPlaylist') return { body: fixture('webplayer-playlist.json') }
      if (op === 'getAlbum') return { body: fixture('webplayer-album-2disc.json') }
      return { status: 400 }
    })
  ]
}

// ---- Source 2: web player ----

test.describe('web player source', () => {
  test('maps a track', async () => {
    const f = fakeFetch(...webPlayerAnswers())
    const meta = await fetchCollection(T1, opts(f))
    expect(meta.source).toBe('webplayer')
    expect(meta.partial).toBe(false)
    expect(meta.total).toBe(1)
    expect(meta.tracks[0]).toMatchObject({
      id: T1.id,
      title: 'Soul',
      artists: ['Mari Sarg'],
      album: 'Soul',
      trackNumber: 1,
      durationMs: 144927,
      releaseDate: '2025-12-26'
    })
    expect(meta.tracks[0].coverUrl).toMatch(/^https:\/\/i\.scdn\.co\//)
    expect(meta.tracks[0].coverUrl).toContain('b273') // the 640 px one
  })

  test('maps a 4-track playlist', async () => {
    const f = fakeFetch(...webPlayerAnswers())
    const pages: number[] = []
    const meta = await fetchCollection(
      PL2,
      opts(f, { onPage: (t, total) => pages.push(t.length, total) })
    )
    expect(meta).toMatchObject({
      source: 'webplayer',
      title: 'test',
      owner: 'gafar',
      total: 4,
      partial: false
    })
    expect(meta.tracks).toHaveLength(4)
    expect(meta.tracks[0]).toMatchObject({
      id: '5toT3zt7rol3oSVvGHid8i',
      title: 'blinds',
      artists: ['Playd3ad'],
      album: 'heaven feels like miles away',
      albumArtist: 'Playd3ad',
      discNumber: 1,
      trackNumber: 6,
      durationMs: 259125,
      releaseDate: '2025-06-20'
    })
    expect(meta.coverUrl).toMatch(/^https:\/\/mosaic\.scdn\.co\/640\//)
    expect(pages).toEqual([4, 4])
    expect(meta.tracks.every((t) => !t.unavailable)).toBe(true)
  })

  test('maps a 2-disc album', async () => {
    const f = fakeFetch(...webPlayerAnswers())
    const meta = await fetchCollection(ALBUM, opts(f))
    expect(meta).toMatchObject({
      source: 'webplayer',
      title: 'Global Warming',
      owner: 'Pitbull',
      total: 4
    })
    expect(meta.tracks.map((t) => [t.discNumber, t.trackNumber])).toEqual([
      [1, 1],
      [1, 2],
      [2, 1],
      [2, 2]
    ])
    expect(meta.tracks[0]).toMatchObject({
      album: 'Global Warming',
      albumArtist: 'Pitbull',
      releaseDate: '2012-11-16'
    })
    expect(meta.tracks[0].artists).toEqual(['Pitbull', 'Sensato'])
  })

  test('local file, episode and null become unavailable and keep their place', async () => {
    const pl = fixture<Json>('webplayer-playlist.json')
    const items = pl.data.playlistV2.content.items as Json[]
    items[1].itemV2.data = {
      __typename: 'LocalTrack',
      uri: 'spotify:local:a:b:Song:123',
      name: 'Mine'
    }
    items[2].itemV2.__typename = 'EpisodeResponseWrapper'
    items[2].itemV2.data = { __typename: 'Episode', uri: 'spotify:episode:abc', name: 'Podcast' }
    items[3].itemV2.data = null
    items[0].itemV2.data.playability = { playable: false, reason: 'COUNTRY' }
    const f = fakeFetch(...webPlayerAnswers({ fetchPlaylist: () => ({ body: pl }) }))
    const meta = await fetchCollection(PL2, opts(f))
    expect(meta.tracks.map((t) => t.unavailable)).toEqual(['region', 'local', 'episode', 'removed'])
    expect(meta.tracks[1]).toMatchObject({ id: '', title: 'Mine' })
    expect(meta.total).toBe(4)
    expect(meta.tracks).toHaveLength(4)
    expect(meta.partial).toBe(false)
  })

  test('pages by what the server returns, four at a time, in order', async () => {
    const total = 23
    const track = (i: number): Json => ({
      itemV2: {
        __typename: 'TrackResponseWrapper',
        data: {
          __typename: 'Track',
          uri: `spotify:track:T${String(i).padStart(21, '0')}`,
          name: `Song ${i}`,
          artists: { items: [{ profile: { name: 'A' }, uri: 'spotify:artist:x' }] },
          albumOfTrack: {
            name: 'Alb',
            uri: 'spotify:album:y',
            artists: { items: [] },
            date: { isoString: '2020-01-01T00:00:00Z', precision: 'DAY' },
            coverArt: { sources: [] }
          },
          discNumber: 1,
          trackNumber: i + 1,
          trackDuration: { totalMilliseconds: 1000 + i }
        }
      }
    })
    const f = fakeFetch(
      webToken,
      pathfinder((_op, v) => {
        const offset = v.offset as number
        const items = Array.from({ length: Math.min(5, total - offset) }, (_, k) =>
          track(offset + k)
        ) // the server caps at 5
        return {
          body: {
            data: {
              playlistV2: {
                __typename: 'Playlist',
                name: 'Big',
                images: { items: [] },
                ownerV2: { data: { name: 'o' } },
                content: { totalCount: total, items }
              }
            }
          }
        }
      })
    )
    const seen: number[] = []
    const meta = await fetchCollection(PL2, opts(f, { onPage: (t) => seen.push(t.length) }))
    expect(meta.tracks.map((t) => t.title)).toEqual(
      Array.from({ length: total }, (_, i) => `Song ${i}`)
    )
    expect(seen).toEqual([5, 5, 5, 5, 3])
    expect(f.maxParallel()).toBeLessThanOrEqual(4)
    expect(f.maxParallel()).toBeGreaterThan(1)
    expect(meta.partial).toBe(false)
  })

  test('a missing track is not-found and does not fall through', async () => {
    const f = fakeFetch(
      ...webPlayerAnswers({
        getTrack: () => ({ body: { data: { trackUnion: { __typename: 'NotFound' } } } })
      })
    )
    await expect(fetchCollection(T1, opts(f))).rejects.toMatchObject({ code: 'not-found' })
    expect(f.calls.some((u) => u.includes('/embed/'))).toBe(false)
  })

  test('the TOTP matches the RFC 6238 vector', () => {
    // RFC 6238 appendix B, SHA-1, T=59 s: 94287082 -> last six digits.
    expect(totp(Buffer.from('12345678901234567890'), 59_000)).toBe('287082')
  })

  test('a rejected token retries with the server clock once, then reports a break', async () => {
    const f = fakeFetch(
      (url) =>
        url.includes('/api/server-time') ? { body: { serverTime: 1_700_000_000 } } : undefined,
      (url) =>
        url.includes('/api/token')
          ? { status: 400, body: { error: 'Unauthorized request' } }
          : undefined,
      embedPage('track', T1.id, 'embed-track.json')
    )
    const broken = { value: false }
    const meta = await fetchCollection(T1, opts(f, { webPlayerBroken: broken }))
    expect(f.calls.filter((u) => u.includes('/api/token'))).toHaveLength(2)
    expect(broken.value).toBe(true)
    expect(meta.source).toBe('embed')
  })
})

// ---- Source 3: embed ----

test.describe('embed source', () => {
  const broken = (): { value: boolean } => ({ value: true })

  test('maps a track', async () => {
    const f = fakeFetch(embedPage('track', T1.id, 'embed-track.json'))
    const meta = await fetchCollection(T1, opts(f, { webPlayerBroken: broken() }))
    expect(meta).toMatchObject({ source: 'embed', total: 1, partial: false })
    expect(meta.tracks[0]).toMatchObject({
      id: T1.id,
      title: 'Soul',
      artists: ['Mari Sarg'],
      durationMs: 144927
    })
    expect(meta.tracks[0].releaseDate).toBe('2025-12-26')
    expect(meta.tracks[0].isrc).toBeUndefined()
    expect(f.calls.some((u) => u.includes('pathfinder'))).toBe(false)
  })

  test('maps a 4-track playlist', async () => {
    const f = fakeFetch(embedPage('playlist', PL2.id, 'embed-playlist.json'))
    const meta = await fetchCollection(PL2, opts(f, { webPlayerBroken: broken() }))
    expect(meta).toMatchObject({
      source: 'embed',
      title: 'test',
      owner: 'gafar',
      total: 4,
      partial: false
    })
    expect(meta.tracks.map((t) => t.title)).toHaveLength(4)
    expect(meta.tracks[0]).toMatchObject({
      id: '5toT3zt7rol3oSVvGHid8i',
      title: 'blinds',
      artists: ['Playd3ad']
    })
  })

  test('maps an album', async () => {
    const f = fakeFetch(embedPage('album', ALBUM.id, 'embed-album.json'))
    const meta = await fetchCollection(ALBUM, opts(f, { webPlayerBroken: broken() }))
    expect(meta).toMatchObject({ source: 'embed', title: 'Global Warming', owner: 'Pitbull' })
    expect(meta.tracks[0]).toMatchObject({
      album: 'Global Warming',
      albumArtist: 'Pitbull',
      trackNumber: 1
    })
    expect(meta.tracks[0].artists).toEqual(['Pitbull', 'Sensato'])
  })

  test('local, episode and unplayable entries become unavailable', async () => {
    const entity = fixture<Json>('embed-playlist.json')
    const list = entity.props.pageProps.state.data.entity.trackList as Json[]
    list[0].uri = 'spotify:local:a:b:c:1'
    list[1].uri = 'spotify:episode:zzz'
    list[1].entityType = 'episode'
    list[2].isPlayable = false
    const f = fakeFetch(embedPage('playlist', PL2.id, () => entity))
    const meta = await fetchCollection(PL2, opts(f, { webPlayerBroken: broken() }))
    expect(meta.tracks.map((t) => t.unavailable)).toEqual(['local', 'episode', 'region', undefined])
  })

  test('a full page of 100 is flagged partial', async () => {
    const entity = fixture<Json>('embed-playlist.json')
    const inner = entity.props.pageProps.state.data.entity
    inner.trackList = Array.from({ length: 100 }, (_, i) => ({
      ...inner.trackList[0],
      uri: `spotify:track:E${String(i).padStart(21, '0')}`
    }))
    const f = fakeFetch(embedPage('playlist', PL2.id, () => entity))
    const meta = await fetchCollection(PL2, opts(f, { webPlayerBroken: broken() }))
    expect(meta.tracks).toHaveLength(100)
    expect(meta.partial).toBe(true)
  })
})

// ---- Schema changes ----

test.describe('schema break', () => {
  test('a renamed field marks the web player broken and falls to the embed, partial', async () => {
    const pl = fixture<Json>('webplayer-playlist.json')
    for (const item of pl.data.playlistV2.content.items as Json[]) {
      item.itemV2.data.title = item.itemV2.data.name // renamed: name -> title
      delete item.itemV2.data.name
    }
    pl.data.playlistV2.content.totalCount = 4
    // The embed holds the page cap (100); the full list is longer.
    const entity = fixture<Json>('embed-playlist.json')
    const inner = entity.props.pageProps.state.data.entity
    inner.trackList = Array.from({ length: 100 }, (_, i) => ({
      ...inner.trackList[0],
      uri: `spotify:track:E${String(i).padStart(21, '0')}`
    }))
    const f = fakeFetch(
      ...webPlayerAnswers({ fetchPlaylist: () => ({ body: pl }) }),
      embedPage('playlist', PL2.id, () => entity)
    )
    const flag = { value: false }
    const meta = await fetchCollection(PL2, opts(f, { webPlayerBroken: flag }))
    expect(flag.value).toBe(true)
    expect(meta.source).toBe('embed')
    expect(meta.partial).toBe(true)

    // The next probe in the session skips the web player entirely.
    const before = f.calls.filter((u) => u.includes('pathfinder')).length
    await fetchCollection(PL2, opts(f, { webPlayerBroken: flag }))
    expect(f.calls.filter((u) => u.includes('pathfinder')).length).toBe(before)
  })

  test('the guard error names the path', async () => {
    const pl = fixture<Json>('webplayer-playlist.json')
    delete pl.data.playlistV2.content.items[0].itemV2.data.trackDuration
    const f = fakeFetch(...webPlayerAnswers({ fetchPlaylist: () => ({ body: pl }) }))
    // No embed route: the chain ends with the last real error.
    const error = await fetchCollection(PL2, opts(f)).catch((e) => e as SpotifyMetaError)
    expect(error).toBeInstanceOf(SpotifyMetaError)
    expect(
      (error as SpotifyMetaError).code === 'schema' ||
        (error as SpotifyMetaError).code === 'not-found'
    ).toBe(true)
  })

  test('an HTTP 403 from the GraphQL call counts as a break', async () => {
    const f = fakeFetch(
      ...webPlayerAnswers({ getTrack: () => ({ status: 403 }) }),
      embedPage('track', T1.id, 'embed-track.json')
    )
    const flag = { value: false }
    const meta = await fetchCollection(T1, opts(f, { webPlayerBroken: flag }))
    expect(flag.value).toBe(true)
    expect(meta.source).toBe('embed')
  })
})

// ---- Rate limits ----

test.describe('429', () => {
  test('a short Retry-After is waited out and the request retried', async () => {
    let first = true
    const f = fakeFetch(
      ...webPlayerAnswers({
        getTrack: () => {
          if (first) {
            first = false
            return { status: 429, headers: { 'Retry-After': '3' } }
          }
          return { body: fixture('webplayer-track.json') }
        }
      })
    )
    const waits: number[] = []
    const meta = await fetchCollection(T1, opts(f, { sleep: async (ms) => void waits.push(ms) }))
    expect(waits).toEqual([3000])
    expect(meta.source).toBe('webplayer')
  })

  test('a long Retry-After is reported, not slept on, and does not break the web player', async () => {
    const f = fakeFetch(
      ...webPlayerAnswers({
        getTrack: () => ({ status: 429, headers: { 'Retry-After': '3600' } })
      }),
      embedPage('track', T1.id, () => ({ nothing: true })) // unusable embed: the rate limit is what to report
    )
    const waits: number[] = []
    const flag = { value: false }
    const error = await fetchCollection(
      T1,
      opts(f, { webPlayerBroken: flag, sleep: async (ms) => void waits.push(ms) })
    ).catch((e) => e as SpotifyMetaError)
    expect(waits).toEqual([])
    expect(flag.value).toBe(false)
    expect(error).toBeInstanceOf(SpotifyMetaError)
    expect((error as SpotifyMetaError).code).toBe('rate-limited')
    expect((error as SpotifyMetaError).retryAfterSec).toBe(3600)
  })

  test('gives up after repeated short 429s', async () => {
    const f = fakeFetch(
      ...webPlayerAnswers({ getTrack: () => ({ status: 429, headers: { 'retry-after': '1' } }) }),
      (url) => (url.includes('/embed/') ? { status: 500 } : undefined)
    )
    const waits: number[] = []
    const error = await fetchCollection(
      T1,
      opts(f, { sleep: async (ms) => void waits.push(ms) })
    ).catch((e) => e as SpotifyMetaError)
    expect(waits).toEqual([1000, 1000])
    expect((error as SpotifyMetaError).code).toBe('rate-limited')
  })
})

// ---- Source 1: official API ----

test.describe('official API source', () => {
  const track = (url: string): Reply | undefined =>
    url === `https://api.spotify.com/v1/tracks/${T1.id}`
      ? { body: fixture('api-track.json') }
      : undefined

  test('maps a track, with ISRC, and uses the key first', async () => {
    const f = fakeFetch(apiToken, track)
    const status = { value: 'none' as 'none' | 'ok' | 'bad-key' }
    const meta = await fetchCollection(T1, opts(f, { apiKey: KEY, apiStatus: status }))
    expect(meta.source).toBe('api')
    expect(status.value).toBe('ok')
    expect(meta.tracks[0]).toMatchObject({
      id: T1.id,
      isrc: 'QZXXX2500001',
      title: 'Soul',
      artists: ['Mari Sarg'],
      album: 'Soul',
      albumArtist: 'Mari Sarg',
      releaseDate: '2025-12-26'
    })
    expect(f.calls.some((u) => u.includes('pathfinder'))).toBe(false)
  })

  test('caches the token', async () => {
    const f = fakeFetch(apiToken, track)
    await fetchCollection(T1, opts(f, { apiKey: KEY }))
    await fetchCollection(T1, opts(f, { apiKey: KEY }))
    expect(f.calls.filter((u) => u.includes('accounts.spotify.com'))).toHaveLength(1)
  })

  test('maps a 4-track playlist', async () => {
    const f = fakeFetch(apiToken, (url) => {
      if (url.startsWith(`https://api.spotify.com/v1/playlists/${PL2.id}/items`)) {
        return { body: fixture('api-playlist-items.json') }
      }
      if (url.startsWith(`https://api.spotify.com/v1/playlists/${PL2.id}?`)) {
        return { body: fixture('api-playlist-head.json') }
      }
      return undefined
    })
    const meta = await fetchCollection(PL2, opts(f, { apiKey: KEY }))
    expect(meta).toMatchObject({
      source: 'api',
      title: 'test',
      owner: 'gafar',
      total: 4,
      partial: false
    })
    expect(meta.tracks.map((t) => t.title)).toEqual(['Song 1', 'Song 2', 'Song 3', 'Song 4'])
    expect(meta.tracks[1]).toMatchObject({ explicit: true, isrc: 'QZXXX250002' })
  })

  test('local file, episode and null playlist items are unavailable', async () => {
    const items = fixture<Json>('api-playlist-items.json')
    items.items[0].item = null
    items.items[0].track = null
    items.items[1].is_local = true
    items.items[1].item.is_local = true
    items.items[1].item.id = null
    items.items[2].item = { id: 'ep1', type: 'episode', name: 'Pod' }
    items.items[2].track = items.items[2].item
    items.items[3].item.is_playable = false
    const f = fakeFetch(apiToken, (url) =>
      url.includes('/items?')
        ? { body: items }
        : url.includes(`/playlists/${PL2.id}?`)
          ? { body: fixture('api-playlist-head.json') }
          : undefined
    )
    const meta = await fetchCollection(PL2, opts(f, { apiKey: KEY }))
    expect(meta.tracks.map((t) => t.unavailable)).toEqual(['removed', 'local', 'episode', 'region'])
  })

  test('maps a 2-disc album and adds ISRC from the batch lookup', async () => {
    const f = fakeFetch(apiToken, (url) => {
      if (url === `https://api.spotify.com/v1/albums/${ALBUM.id}`)
        return { body: fixture('api-album-2disc.json') }
      if (url.startsWith('https://api.spotify.com/v1/tracks?ids='))
        return { body: fixture('api-tracks-isrc.json') }
      return undefined
    })
    const meta = await fetchCollection(ALBUM, opts(f, { apiKey: KEY }))
    expect(meta).toMatchObject({ source: 'api', title: 'Global Warming', total: 4, partial: false })
    expect(meta.tracks.map((t) => [t.discNumber, t.trackNumber])).toEqual([
      [1, 1],
      [1, 2],
      [2, 1],
      [2, 2]
    ])
    expect(meta.tracks.map((t) => t.isrc)).toEqual([
      'USXXX1200001',
      'USXXX1200002',
      'USXXX1200003',
      'USXXX1200004'
    ])
    expect(meta.tracks[0]).toMatchObject({
      album: 'Global Warming',
      albumArtist: 'Pitbull',
      releaseDate: '2012-11-16'
    })
  })

  test('an album still maps when the ISRC lookup is refused', async () => {
    const f = fakeFetch(apiToken, (url) => {
      if (url === `https://api.spotify.com/v1/albums/${ALBUM.id}`)
        return { body: fixture('api-album-2disc.json') }
      if (url.startsWith('https://api.spotify.com/v1/tracks?ids=')) return { status: 403 }
      return undefined
    })
    const meta = await fetchCollection(ALBUM, opts(f, { apiKey: KEY }))
    expect(meta.source).toBe('api')
    expect(meta.tracks).toHaveLength(4)
    expect(meta.tracks[0].isrc).toBeUndefined()
  })

  test('a refused key reports bad-key and falls to the web player', async () => {
    const f = fakeFetch(
      (url) =>
        url === 'https://accounts.spotify.com/api/token'
          ? { status: 400, body: { error: 'invalid_client' } }
          : undefined,
      ...webPlayerAnswers()
    )
    const status = { value: 'none' as 'none' | 'ok' | 'bad-key' }
    const meta = await fetchCollection(T1, opts(f, { apiKey: KEY, apiStatus: status }))
    expect(status.value).toBe('bad-key')
    expect(meta.source).toBe('webplayer')
  })

  test('404 on an editorial 37i9 playlist falls to the web player, on any other it is not-found', async () => {
    const editorial: SpotifyRef = { kind: 'playlist', id: '37i9dQZF1DXcBWIGoYBM5M' }
    const f = fakeFetch(
      apiToken,
      (url) => (url.includes('/v1/playlists/') ? { status: 404 } : undefined),
      ...webPlayerAnswers()
    )
    const meta = await fetchCollection(editorial, opts(f, { apiKey: KEY }))
    expect(meta.source).toBe('webplayer')
    await expect(fetchCollection(PL2, opts(f, { apiKey: KEY }))).rejects.toMatchObject({
      code: 'not-found'
    })
  })

  test('a long API rate limit falls to the web player', async () => {
    const f = fakeFetch(
      apiToken,
      (url) =>
        url.startsWith('https://api.spotify.com/')
          ? { status: 429, headers: { 'retry-after': '7200' } }
          : undefined,
      ...webPlayerAnswers()
    )
    const meta = await fetchCollection(T1, opts(f, { apiKey: KEY }))
    expect(meta.source).toBe('webplayer')
  })
})

// ---- Cancelling ----

test('an aborted signal stops the chain with the abort, not a fallback', async () => {
  const controller = new AbortController()
  const f = fakeFetch(...webPlayerAnswers(), embedPage('track', T1.id, 'embed-track.json'))
  const inner = f.fetch
  const fetch: FetchLike = async (url, init) => {
    controller.abort()
    return inner(url, init)
  }
  await expect(
    fetchCollection(T1, { fetch, sleep: noSleep, signal: controller.signal })
  ).rejects.toBeTruthy()
  expect(f.calls.some((u) => u.includes('/embed/'))).toBe(false)
})

// ---- Probes ----

test.describe('ProbeRegistry', () => {
  const meta = (n: number): SpotifyCollectionMeta => ({
    ref: T1,
    title: 't',
    total: n,
    source: 'embed' as const,
    partial: false,
    tracks: Array.from({ length: n }, (_, i) => ({
      id: String(i),
      title: `s${i}`,
      artists: [],
      album: '',
      durationMs: 1
    }))
  })

  test('keeps three alive: the fourth cancels the oldest', () => {
    let now = 0
    const registry = new ProbeRegistry(() => now)
    const first = registry.begin()
    now += 1
    registry.begin()
    now += 1
    registry.begin()
    now += 1
    registry.begin()
    expect(first.signal.aborted).toBe(true)
    expect(registry.has(first.probeId)).toBe(false)
    expect(registry.size).toBe(3)
  })

  test('cancel aborts the requests and forgets the probe', () => {
    const registry = new ProbeRegistry()
    const p = registry.begin()
    expect(registry.cancel(p.probeId)).toBe(true)
    expect(p.signal.aborted).toBe(true)
    expect(registry.get(p.probeId)).toBeUndefined()
    expect(registry.cancel(p.probeId)).toBe(false)
    expect(registry.complete(p.probeId, meta(1))).toBe(false)
  })

  test('is forgotten 10 minutes after its result', () => {
    let now = 0
    const registry = new ProbeRegistry(() => now)
    const p = registry.begin()
    now = 5 * 60_000
    registry.complete(p.probeId, meta(3))
    now = 14 * 60_000 // 9 min after the result
    expect(registry.get(p.probeId)?.total).toBe(3)
    now = 16 * 60_000
    expect(registry.get(p.probeId)).toBeUndefined()
  })

  test('tracks() slices and caps a page at 500', () => {
    const registry = new ProbeRegistry()
    const p = registry.begin()
    registry.complete(p.probeId, meta(1200))
    expect(registry.tracks(p.probeId, 10, 3)?.map((t) => t.id)).toEqual(['10', '11', '12'])
    expect(registry.tracks(p.probeId, 0, 5000)).toHaveLength(500)
    expect(registry.tracks(p.probeId, 1190, 100)).toHaveLength(10)
    expect(registry.tracks('nope', 0, 1)).toBeNull()
  })
})

// ---- Links ----

test.describe('resolveRef', () => {
  const redirect = (to: string): Reply => ({ status: 302, headers: { Location: to } })

  test('parses a plain link without any request', async () => {
    const f = fakeFetch()
    expect(await resolveRef(`https://open.spotify.com/track/${T1.id}?si=x`, f.fetch)).toEqual(T1)
    expect(f.calls).toHaveLength(0)
  })

  test('follows a short link by HEAD, hop by hop, to open.spotify.com', async () => {
    const methods: string[] = []
    const f = fakeFetch((url, init) => {
      methods.push(`${init?.method}:${init?.redirect}`)
      if (url.startsWith('https://spotify.link/')) return redirect('https://spotify.app.link/abc')
      if (url.startsWith('https://spotify.app.link/'))
        return redirect(`https://open.spotify.com/playlist/${PL2.id}?si=1`)
      return undefined
    })
    expect(await resolveRef('https://spotify.link/xyz', f.fetch)).toEqual(PL2)
    expect(methods).toEqual(['HEAD:manual', 'HEAD:manual'])
  })

  test('refuses a hop off the allowlist and a chain that never arrives', async () => {
    const off = fakeFetch(() => redirect('https://evil.example/x'))
    expect(await resolveRef('https://spotify.link/xyz', off.fetch)).toBeNull()
    expect(off.calls).toEqual(['https://spotify.link/xyz'])
    const loop = fakeFetch(() => redirect('https://spotify.app.link/again'))
    expect(await resolveRef('https://spotify.link/xyz', loop.fetch)).toBeNull()
    expect(loop.calls).toHaveLength(3)
  })

  test('says what is unsupported and ignores other text', async () => {
    const f = fakeFetch()
    expect(
      await resolveRef('https://open.spotify.com/artist/0TnOYISbd1XYRBk9myaseg', f.fetch)
    ).toEqual({
      unsupported: 'artist'
    })
    expect(await resolveRef('https://example.com/track/' + T1.id, f.fetch)).toBeNull()
  })
})

test('the host allowlist', () => {
  for (const host of [
    'open.spotify.com',
    'api.spotify.com',
    'accounts.spotify.com',
    'api-partner.spotify.com',
    'spclient.wg.spotify.com',
    'i.scdn.co',
    'mosaic.scdn.co',
    'image-cdn-ak.spotifycdn.com',
    'spotify.link',
    'spotify.app.link'
  ]) {
    expect(isAllowedSpotifyHost(host), host).toBe(true)
  }
  for (const host of [
    'example.com',
    'spotify.com.evil.com',
    'evilspotifycdn.com',
    'spotifycdn.com.evil.io'
  ]) {
    expect(isAllowedSpotifyHost(host), host).toBe(false)
  }
})

// ---- Covers ----

test.describe('coverFile', () => {
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2, 3, 4, 5])
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])
  const url = 'https://i.scdn.co/image/ab67616d0000b273abc'

  test('caches under sha1(url).jpg and reuses it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cover-'))
    try {
      let gets = 0
      const get = async (): Promise<Uint8Array> => (gets++, JPEG)
      const file = await coverFile(url, dir, undefined, get)
      expect(file).toBe(join(dir, `${createHash('sha1').update(url).digest('hex')}.jpg`))
      expect([...(await readFile(file!))]).toEqual([...JPEG])
      expect(await coverFile(url, dir, undefined, get)).toBe(file)
      expect(gets).toBe(1)
      expect(await readdir(dir)).toHaveLength(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('accepts PNG, refuses other bytes, other hosts and oversize bodies', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cover-'))
    try {
      expect(await coverFile(url + '1', dir, undefined, async () => PNG)).not.toBeNull()
      expect(
        await coverFile(url + '2', dir, undefined, async () => new TextEncoder().encode('<html>'))
      ).toBeNull()
      expect(
        await coverFile('https://example.com/a.jpg', dir, undefined, async () => JPEG)
      ).toBeNull()
      expect(
        await coverFile('http://i.scdn.co/image/x', dir, undefined, async () => JPEG)
      ).toBeNull()
      expect(
        await coverFile(url + '3', dir, undefined, async () => {
          throw new Error('too large')
        })
      ).toBeNull()
      expect(
        await coverFile(url + '4', dir, undefined, async () =>
          new Uint8Array(2 * 1024 * 1024 + 1).fill(0xff)
        )
      ).toBeNull()
      expect(await readdir(dir)).toHaveLength(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
