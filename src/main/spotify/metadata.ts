// Spotify metadata chain: official API (optional key) -> web-player token -> embed.
// Electron-free: everything goes through the injected FetchLike so tests can replace it.
// See docs/superpowers/plans/2026-12-02-spotify-downloader.md (D3, D4 and Task 2).

import { createHmac, randomUUID } from 'node:crypto'
import {
  isSpotifyImageHost,
  type SpotifyCollectionHead,
  type SpotifyCollectionMeta,
  type SpotifyMetaErrorCode,
  type SpotifyRef,
  type SpotifyTrackMeta,
  type SpotifyUnavailable
} from '../../shared/spotify'
import type { FetchLike, FetchResponse } from './fetchTypes'
import { WEB_PLAYER_KEYS } from './webPlayerKeys'

export class SpotifyMetaError extends Error {
  readonly code: SpotifyMetaErrorCode
  /** For 'rate-limited': how long Spotify asked us to wait. */
  readonly retryAfterSec?: number
  constructor(code: SpotifyMetaErrorCode, message?: string, retryAfterSec?: number) {
    super(message ?? code)
    this.name = 'SpotifyMetaError'
    this.code = code
    this.retryAfterSec = retryAfterSec
  }
}

export interface FetchCollectionOptions {
  fetch: FetchLike
  apiKey?: { clientId: string; clientSecret: string }
  signal?: AbortSignal
  /** Called once per page read, in page order, with that page's tracks. */
  onPage?: (tracks: SpotifyTrackMeta[], total: number, title?: string) => void
  /** Set to true for the rest of the session when the web-player source breaks. */
  webPlayerBroken?: { value: boolean }
  /** Set by the chain: 'ok' when the API answered, 'bad-key' when it refused the key. */
  apiStatus?: { value: 'none' | 'ok' | 'bad-key' }
  /** Replaceable in tests (fake clock). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

// ---- Guards ----

type Obj = Record<string, unknown>

const fail = (path: string): never => {
  throw new SpotifyMetaError('schema', path)
}
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const obj = (v: unknown, path: string): Obj => (isObj(v) ? v : fail(path))
const arr = (v: unknown, path: string): unknown[] => (Array.isArray(v) ? v : fail(path))
const str = (v: unknown, path: string): string => (typeof v === 'string' ? v : fail(path))
const num = (v: unknown, path: string): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fail(path)
const optStr = (v: unknown, path: string): string | undefined =>
  v === undefined || v === null ? undefined : str(v, path)
const optNum = (v: unknown, path: string): number | undefined =>
  v === undefined || v === null ? undefined : num(v, path)
const optObj = (v: unknown, path: string): Obj | undefined =>
  v === undefined || v === null ? undefined : obj(v, path)

function parseJson(text: string, path: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return fail(`${path}: not JSON`)
  }
}

/** The largest image on a Spotify image host. Accepts `{url, width|maxWidth|height}` entries. */
function pickImage(list: unknown): string | undefined {
  if (!Array.isArray(list)) return undefined
  let best: string | undefined
  let bestSize = -1
  for (const entry of list) {
    if (!isObj(entry) || typeof entry.url !== 'string') continue
    try {
      if (!isSpotifyImageHost(new URL(entry.url).hostname)) continue
    } catch {
      continue
    }
    const size = [entry.width, entry.maxWidth, entry.height].find((n) => typeof n === 'number')
    const value = typeof size === 'number' ? size : 0
    if (value > bestSize) {
      best = entry.url
      bestSize = value
    }
  }
  return best
}

function isoDate(value: unknown, precision?: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const m = /^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?/.exec(value)
  if (!m) return undefined
  if (precision === 'YEAR' || (!m[2] && !m[3])) return m[1]
  if (precision === 'MONTH' || !m[3]) return `${m[1]}-${m[2]}`
  return `${m[1]}-${m[2]}-${m[3]}`
}

function idFromUri(uri: unknown, path: string): { type: string; id: string } {
  const m = /^spotify:([a-z]+):([A-Za-z0-9]+)/.exec(str(uri, path))
  return m ? { type: m[1], id: m[2] } : fail(path)
}

function unavailableTrack(
  unavailable: SpotifyUnavailable,
  extra: Partial<SpotifyTrackMeta> = {}
): SpotifyTrackMeta {
  return { id: '', title: '', artists: [], album: '', durationMs: 0, ...extra, unavailable }
}

// ---- Requests ----

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })

interface Ctx {
  fetch: FetchLike
  signal?: AbortSignal
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
}

interface Reply {
  status: number
  text: string
  headers: FetchResponse['headers']
}

/** Waits of up to this long on a 429 are honoured in place; longer ones are reported. */
const MAX_INLINE_WAIT_MS = 10_000
const MAX_429_RETRIES = 2

function retryAfterMs(headers: Reply['headers'], attempt: number): number {
  const raw = headers.get('retry-after')
  if (raw) {
    const secs = Number(raw)
    if (Number.isFinite(secs)) return Math.max(0, secs) * 1000
    const at = Date.parse(raw)
    if (Number.isFinite(at)) return Math.max(0, at - Date.now())
  }
  return 2000 * (attempt + 1)
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
}

/** One request with 429 handling. Network failures become SpotifyMetaError('network'). */
async function send(ctx: Ctx, url: string, init: Parameters<FetchLike>[1] = {}): Promise<Reply> {
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(ctx.signal)
    let reply: Reply
    try {
      const res = await ctx.fetch(url, { ...init, signal: ctx.signal })
      reply = { status: res.status, headers: res.headers, text: await res.text() }
    } catch (error) {
      if (ctx.signal?.aborted) throw error
      if (error instanceof SpotifyMetaError) throw error
      throw new SpotifyMetaError('network', error instanceof Error ? error.message : String(error))
    }
    if (reply.status !== 429) return reply
    const wait = retryAfterMs(reply.headers, attempt)
    if (attempt >= MAX_429_RETRIES || wait > MAX_INLINE_WAIT_MS) {
      throw new SpotifyMetaError(
        'rate-limited',
        'Spotify asked us to slow down',
        Math.ceil(wait / 1000)
      )
    }
    await ctx.sleep(wait, ctx.signal)
  }
}

/** Runs `load` for pages 1..count-1, four at a time, and hands each result to `emit` in order. */
async function readPages<T>(
  count: number,
  load: (page: number) => Promise<T>,
  emit: (result: T) => void
): Promise<void> {
  const PARALLEL = 4
  for (let first = 1; first < count; first += PARALLEL) {
    const pages: number[] = []
    for (let p = first; p < Math.min(count, first + PARALLEL); p++) pages.push(p)
    const results = await Promise.all(pages.map(load))
    for (const result of results) emit(result)
  }
}

// ---- Source 1: the official API ----

const API = 'https://api.spotify.com/v1'
const apiTokens = new WeakMap<FetchLike, Map<string, { token: string; expires: number }>>()

async function apiToken(
  ctx: Ctx,
  key: { clientId: string; clientSecret: string },
  force = false
): Promise<string> {
  let cache = apiTokens.get(ctx.fetch)
  if (!cache) apiTokens.set(ctx.fetch, (cache = new Map()))
  const cacheKey = `${key.clientId}:${key.clientSecret}`
  const hit = cache.get(cacheKey)
  if (hit && !force && hit.expires > Date.now()) return hit.token
  const basic = Buffer.from(`${key.clientId}:${key.clientSecret}`).toString('base64')
  const reply = await send(ctx, 'https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      authorization: `Basic ${basic}`,
      'content-type': 'application/x-www-form-urlencoded'
    },
    body: 'grant_type=client_credentials'
  })
  if (reply.status === 400 || reply.status === 401) throw new SpotifyMetaError('bad-key')
  if (reply.status < 200 || reply.status > 299) {
    throw new SpotifyMetaError('network', `token HTTP ${reply.status}`)
  }
  const body = obj(parseJson(reply.text, 'token'), 'token')
  const token = str(body.access_token, 'token.access_token')
  const expiresIn = num(body.expires_in, 'token.expires_in')
  cache.set(cacheKey, { token, expires: Date.now() + Math.max(0, expiresIn - 60) * 1000 })
  return token
}

async function apiGet(
  ctx: Ctx,
  key: { clientId: string; clientSecret: string },
  path: string,
  kind: SpotifyRef['kind']
): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const token = await apiToken(ctx, key, attempt > 0)
    const reply = await send(ctx, `${API}${path}`, {
      headers: { authorization: `Bearer ${token}` }
    })
    if (reply.status === 401) {
      if (attempt === 0) continue
      throw new SpotifyMetaError('bad-key')
    }
    if (reply.status === 404) throw new SpotifyMetaError('not-found', path)
    if (reply.status === 403) {
      throw new SpotifyMetaError(kind === 'playlist' ? 'private' : 'network', `HTTP 403 ${path}`)
    }
    if (reply.status < 200 || reply.status > 299) {
      throw new SpotifyMetaError('network', `HTTP ${reply.status} ${path}`)
    }
    return parseJson(reply.text, path)
  }
}

interface AlbumContext {
  name: string
  artist?: string
  date?: string
  cover?: string
}

function apiArtistNames(v: unknown, path: string): string[] {
  return arr(v, path).map((a, i) => str(obj(a, `${path}[${i}]`).name, `${path}[${i}].name`))
}

function mapApiTrack(raw: unknown, path: string, album?: AlbumContext): SpotifyTrackMeta {
  const t = obj(raw, path)
  if (t.is_local === true) {
    return unavailableTrack('local', {
      title: typeof t.name === 'string' ? t.name : '',
      artists: Array.isArray(t.artists)
        ? t.artists.flatMap((a) =>
            isObj(a) && typeof a.name === 'string' && a.name ? [a.name] : []
          )
        : [],
      durationMs: typeof t.duration_ms === 'number' ? t.duration_ms : 0
    })
  }
  if (t.type === 'episode') {
    return unavailableTrack('episode', { title: typeof t.name === 'string' ? t.name : '' })
  }
  if (t.id === null || t.id === '') return unavailableTrack('removed')
  const id = str(t.id, `${path}.id`)
  const artists = apiArtistNames(t.artists, `${path}.artists`)
  let ctx = album
  if (!ctx) {
    const a = obj(t.album, `${path}.album`)
    const names = Array.isArray(a.artists) ? apiArtistNames(a.artists, `${path}.album.artists`) : []
    ctx = {
      name: str(a.name, `${path}.album.name`),
      artist: names[0],
      date: isoDate(a.release_date),
      cover: pickImage(a.images)
    }
  }
  const ids = optObj(t.external_ids, `${path}.external_ids`)
  const meta: SpotifyTrackMeta = {
    id,
    isrc: ids ? optStr(ids.isrc, `${path}.external_ids.isrc`) : undefined,
    title: str(t.name, `${path}.name`),
    artists,
    album: ctx.name,
    albumArtist: ctx.artist,
    trackNumber: optNum(t.track_number, `${path}.track_number`),
    discNumber: optNum(t.disc_number, `${path}.disc_number`),
    durationMs: num(t.duration_ms, `${path}.duration_ms`),
    explicit: typeof t.explicit === 'boolean' ? t.explicit : undefined,
    releaseDate: ctx.date,
    coverUrl: ctx.cover
  }
  if (t.is_playable === false) meta.unavailable = 'region'
  return meta
}

function mapApiPlaylistItem(raw: unknown, path: string): SpotifyTrackMeta {
  const entry = obj(raw, path)
  // The playlist items endpoint calls the payload `item`; the older one called it `track`.
  const key = 'item' in entry ? 'item' : 'track' in entry ? 'track' : fail(`${path}.item`)
  const inner = entry[key]
  if (inner === null) return unavailableTrack('removed')
  if (entry.is_local === true && isObj(inner)) {
    return mapApiTrack({ ...inner, is_local: true }, `${path}.${key}`)
  }
  return mapApiTrack(inner, `${path}.${key}`)
}

async function viaApi(
  ref: SpotifyRef,
  ctx: Ctx,
  key: { clientId: string; clientSecret: string },
  opts: FetchCollectionOptions
): Promise<SpotifyCollectionMeta> {
  const get = (path: string): Promise<unknown> => apiGet(ctx, key, path, ref.kind)

  if (ref.kind === 'track') {
    const track = mapApiTrack(await get(`/tracks/${ref.id}`), 'track')
    opts.onPage?.([track], 1, track.title)
    return {
      ref,
      title: track.title,
      owner: track.artists[0],
      coverUrl: track.coverUrl,
      total: 1,
      tracks: [track],
      source: 'api',
      partial: false
    }
  }

  if (ref.kind === 'album') {
    const album = obj(await get(`/albums/${ref.id}`), 'album')
    const names = apiArtistNames(album.artists, 'album.artists')
    const albumCtx: AlbumContext = {
      name: str(album.name, 'album.name'),
      artist: names[0],
      date: isoDate(album.release_date),
      cover: pickImage(album.images)
    }
    const page0 = obj(album.tracks, 'album.tracks')
    const total = num(page0.total, 'album.tracks.total')
    const tracks: SpotifyTrackMeta[] = []
    const take = (items: unknown, path: string): void => {
      const page = arr(items, path).map((t, i) => mapApiTrack(t, `${path}[${i}]`, albumCtx))
      tracks.push(...page)
      opts.onPage?.(page, total, albumCtx.name)
    }
    take(page0.items, 'album.tracks.items')
    const size = tracks.length
    if (total > size && size > 0) {
      await readPages(
        Math.ceil(total / size),
        async (p) =>
          obj(await get(`/albums/${ref.id}/tracks?limit=50&offset=${p * size}`), 'albumTracks')
            .items,
        (items) => take(items, 'albumTracks.items')
      )
    }
    await addIsrc(tracks, ctx, key)
    return {
      ref,
      title: albumCtx.name,
      owner: albumCtx.artist,
      coverUrl: albumCtx.cover,
      total,
      tracks,
      source: 'api',
      partial: tracks.length < total
    }
  }

  // Playlist: the head and the first page are independent, so ask for both at once.
  const itemsPath = (offset: number, base: string): string =>
    `/playlists/${ref.id}/${base}?limit=100&offset=${offset}&additional_types=track,episode`
  const headPromise = get(
    `/playlists/${ref.id}?fields=name,owner(display_name),images,tracks(total),items(total)`
  )
  let base = 'items'
  const firstPromise = get(itemsPath(0, base)).catch(async (error) => {
    if (error instanceof SpotifyMetaError && error.code === 'not-found') {
      base = 'tracks'
      return get(itemsPath(0, base))
    }
    throw error
  })
  const [headRaw, firstRaw] = await Promise.all([headPromise, firstPromise])
  const head = obj(headRaw, 'playlist')
  const totals = optObj(head.tracks, 'playlist.tracks') ?? optObj(head.items, 'playlist.items')
  const total = num((totals ?? fail('playlist.tracks')).total, 'playlist.tracks.total')
  const title = str(head.name, 'playlist.name')
  const owner = optStr(optObj(head.owner, 'playlist.owner')?.display_name, 'playlist.owner')
  const tracks: SpotifyTrackMeta[] = []
  const take = (page: unknown, path: string): void => {
    const mapped = arr(obj(page, path).items, `${path}.items`).map((e, i) =>
      mapApiPlaylistItem(e, `${path}.items[${i}]`)
    )
    tracks.push(...mapped)
    opts.onPage?.(mapped, total, title)
  }
  take(firstRaw, 'playlistItems')
  const size = tracks.length
  if (total > size && size > 0) {
    await readPages(
      Math.ceil(total / size),
      (p) => get(itemsPath(p * size, base)),
      (page) => take(page, 'playlistItems')
    )
  }
  return {
    ref,
    title,
    owner,
    coverUrl: pickImage(head.images),
    total,
    tracks,
    source: 'api',
    partial: tracks.length < total
  }
}

/** Album tracks carry no ISRC; one batched lookup adds it. Best effort: a failure keeps the tracks. */
async function addIsrc(
  tracks: SpotifyTrackMeta[],
  ctx: Ctx,
  key: { clientId: string; clientSecret: string }
): Promise<void> {
  const ids = tracks.filter((t) => t.id).map((t) => t.id)
  const byId = new Map<string, string>()
  try {
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200)
      const batches: string[][] = []
      for (let j = 0; j < chunk.length; j += 50) batches.push(chunk.slice(j, j + 50))
      const replies = await Promise.all(
        batches.map((b) => apiGet(ctx, key, `/tracks?ids=${b.join(',')}`, 'album'))
      )
      for (const reply of replies) {
        const list = isObj(reply) && Array.isArray(reply.tracks) ? reply.tracks : []
        for (const t of list) {
          if (!isObj(t) || typeof t.id !== 'string' || !isObj(t.external_ids)) continue
          if (typeof t.external_ids.isrc === 'string') byId.set(t.id, t.external_ids.isrc)
        }
      }
    }
  } catch (error) {
    if (ctx.signal?.aborted) throw error
    // Spotify has been removing external_ids and batch lookups for new apps; carry on without.
  }
  for (const t of tracks) {
    const isrc = byId.get(t.id)
    if (isrc) t.isrc = isrc
  }
}

// ---- Source 2: the web player ----

/** RFC 6238 (SHA-1, 30 s, 6 digits). */
export function totp(key: Buffer, timeMs: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(timeMs / 30_000)))
  const hash = createHmac('sha1', key).update(counter).digest()
  const offset = hash[hash.length - 1] & 15
  const code = (hash.readUInt32BE(offset) & 0x7fffffff) % 1_000_000
  return String(code).padStart(6, '0')
}

/** The HMAC key the web player derives from its published cipher. */
export function webPlayerTotpKey(cipher: readonly number[]): Buffer {
  return Buffer.from(cipher.map((b, i) => b ^ ((i % 33) + 9)).join(''), 'utf8')
}

const webTokens = new WeakMap<FetchLike, { token: string; expires: number }>()

async function webToken(ctx: Ctx, force = false): Promise<string> {
  const hit = webTokens.get(ctx.fetch)
  if (hit && !force && hit.expires > Date.now()) return hit.token
  const keys = WEB_PLAYER_KEYS
  const key = webPlayerTotpKey(keys.totp.cipher)
  const headers = { 'user-agent': keys.userAgent }
  const request = async (timeMs: number): Promise<Reply> => {
    const q = new URLSearchParams({
      reason: 'init',
      productType: 'web-player',
      totp: totp(key, timeMs),
      totpVer: String(keys.totp.version),
      ts: String(timeMs)
    })
    return send(ctx, `${keys.tokenUrl}?${q}`, { headers })
  }
  let reply = await request(Date.now())
  if (reply.status === 400 || reply.status === 401 || reply.status === 403) {
    // A wrong clock gives a wrong code: try once with Spotify's own time before giving up.
    const time = await send(ctx, keys.serverTimeUrl, { headers })
    if (time.status === 200) {
      const secs = obj(parseJson(time.text, 'server-time'), 'server-time').serverTime
      if (typeof secs === 'number') reply = await request(secs * 1000)
    }
  }
  if ([400, 401, 403, 412].includes(reply.status)) {
    throw new SpotifyMetaError('schema', `web player token HTTP ${reply.status}`)
  }
  if (reply.status < 200 || reply.status > 299) {
    throw new SpotifyMetaError('network', `web player token HTTP ${reply.status}`)
  }
  const body = obj(parseJson(reply.text, 'wpToken'), 'wpToken')
  const token = str(body.accessToken, 'wpToken.accessToken')
  const expires = num(body.accessTokenExpirationTimestampMs, 'wpToken.expires') - 60_000
  webTokens.set(ctx.fetch, { token, expires })
  return token
}

type OperationName = keyof typeof WEB_PLAYER_KEYS.operations

async function query(ctx: Ctx, op: OperationName, variables: Obj): Promise<Obj> {
  const operation = WEB_PLAYER_KEYS.operations[op]
  const body = JSON.stringify({
    operationName: operation.name,
    variables,
    extensions: { persistedQuery: { version: 1, sha256Hash: operation.sha256 } }
  })
  for (let attempt = 0; ; attempt++) {
    const token = await webToken(ctx, attempt > 0)
    const reply = await send(ctx, WEB_PLAYER_KEYS.pathfinderUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'app-platform': 'WebPlayer',
        'user-agent': WEB_PLAYER_KEYS.userAgent
      },
      body
    })
    if (reply.status === 401 && attempt === 0) continue
    if ([400, 401, 403, 412].includes(reply.status)) {
      throw new SpotifyMetaError('schema', `web player ${operation.name} HTTP ${reply.status}`)
    }
    if (reply.status < 200 || reply.status > 299) {
      throw new SpotifyMetaError('network', `web player HTTP ${reply.status}`)
    }
    const json = obj(parseJson(reply.text, operation.name), operation.name)
    if (!isObj(json.data)) fail(`${operation.name}.data (${errorText(json.errors)})`)
    return json.data as Obj
  }
}

function errorText(errors: unknown): string {
  if (!Array.isArray(errors) || !isObj(errors[0])) return 'no data'
  return typeof errors[0].message === 'string' ? errors[0].message : 'errors'
}

/** `__typename` of a union result, mapped to not-found / schema. */
function expectTyped(value: unknown, wanted: string, path: string): Obj {
  const o = obj(value, path)
  const type = str(o.__typename, `${path}.__typename`)
  if (type === wanted) return o
  if (/not.?found/i.test(type)) throw new SpotifyMetaError('not-found', path)
  if (/forbidden|private|restricted/i.test(type)) throw new SpotifyMetaError('private', path)
  return fail(`${path}.__typename=${type}`)
}

function wpNames(items: unknown, path: string): string[] {
  return arr(items, path).map((a, i) =>
    str(
      obj(obj(a, `${path}[${i}]`).profile, `${path}[${i}].profile`).name,
      `${path}[${i}].profile.name`
    )
  )
}

function wpMs(v: unknown, path: string): number {
  return num(obj(v, path).totalMilliseconds, `${path}.totalMilliseconds`)
}

function wpDate(v: unknown, path: string): string | undefined {
  const d = optObj(v, path)
  return d ? isoDate(d.isoString, d.precision) : undefined
}

function wpAlbumContext(album: Obj, path: string): AlbumContext {
  const artists = optObj(album.artists, `${path}.artists`)
  return {
    name: str(album.name, `${path}.name`),
    artist: artists ? wpNames(artists.items, `${path}.artists.items`)[0] : undefined,
    date: wpDate(album.date, `${path}.date`),
    cover: pickImage(optObj(album.coverArt, `${path}.coverArt`)?.sources)
  }
}

/** A track as the web player's album and playlist queries return it. */
function mapWpTrack(
  raw: unknown,
  path: string,
  album: AlbumContext,
  durationKey: 'duration' | 'trackDuration'
): SpotifyTrackMeta {
  const t = obj(raw, path)
  const uri = idFromUri(t.uri, `${path}.uri`)
  const title = str(t.name, `${path}.name`)
  const playability = optObj(t.playability, `${path}.playability`)
  const rating = optObj(t.contentRating, `${path}.contentRating`)
  const meta: SpotifyTrackMeta = {
    id: uri.id,
    title,
    artists: wpNames(obj(t.artists, `${path}.artists`).items, `${path}.artists.items`),
    album: album.name,
    albumArtist: album.artist,
    trackNumber: optNum(t.trackNumber, `${path}.trackNumber`),
    discNumber: optNum(t.discNumber, `${path}.discNumber`),
    durationMs: wpMs(t[durationKey], `${path}.${durationKey}`),
    explicit: rating ? rating.label === 'EXPLICIT' : undefined,
    releaseDate: album.date,
    coverUrl: album.cover
  }
  if (playability?.playable === false) meta.unavailable = 'region'
  return meta
}

function wpKindOf(typename: unknown, uri: unknown): 'track' | 'local' | 'episode' | 'removed' {
  const type = typeof typename === 'string' ? typename : ''
  const u = typeof uri === 'string' ? uri : ''
  if (u.startsWith('spotify:local:') || /local/i.test(type)) return 'local'
  if (u.startsWith('spotify:episode:') || /episode|chapter|audiobook|podcast/i.test(type)) {
    return 'episode'
  }
  if (type === 'Track') return 'track'
  if (/not.?found|unavailable|removed|restricted|generic/i.test(type) || !type) return 'removed'
  return 'episode'
}

function mapWpPlaylistItem(raw: unknown, path: string): SpotifyTrackMeta {
  const item = obj(raw, path)
  if (!('itemV2' in item)) fail(`${path}.itemV2`)
  if (item.itemV2 === null) return unavailableTrack('removed')
  const w = obj(item.itemV2, `${path}.itemV2`)
  const data = w.data
  if (data === null || data === undefined) return unavailableTrack('removed')
  const d = obj(data, `${path}.itemV2.data`)
  const kind = wpKindOf(d.__typename, d.uri)
  if (kind === 'local') {
    return unavailableTrack('local', { title: typeof d.name === 'string' ? d.name : '' })
  }
  if (kind === 'episode') {
    return unavailableTrack('episode', { title: typeof d.name === 'string' ? d.name : '' })
  }
  if (kind === 'removed') return unavailableTrack('removed')
  const albumPath = `${path}.itemV2.data.albumOfTrack`
  const album = wpAlbumContext(obj(d.albumOfTrack, albumPath), albumPath)
  return mapWpTrack(d, `${path}.itemV2.data`, album, 'trackDuration')
}

async function viaWebPlayer(
  ref: SpotifyRef,
  ctx: Ctx,
  opts: FetchCollectionOptions
): Promise<SpotifyCollectionMeta> {
  const uri = `spotify:${ref.kind}:${ref.id}`

  if (ref.kind === 'track') {
    const data = await query(ctx, 'track', { uri })
    const t = expectTyped(data.trackUnion, 'Track', 'trackUnion')
    const albumRaw = obj(t.albumOfTrack, 'trackUnion.albumOfTrack')
    const names = [
      ...wpNames(
        obj(t.firstArtist, 'trackUnion.firstArtist').items,
        'trackUnion.firstArtist.items'
      ),
      ...wpNames(
        obj(t.otherArtists, 'trackUnion.otherArtists').items,
        'trackUnion.otherArtists.items'
      )
    ]
    const album = wpAlbumContext(albumRaw, 'trackUnion.albumOfTrack')
    const playability = optObj(t.playability, 'trackUnion.playability')
    const rating = optObj(t.contentRating, 'trackUnion.contentRating')
    const track: SpotifyTrackMeta = {
      id: idFromUri(t.uri, 'trackUnion.uri').id,
      title: str(t.name, 'trackUnion.name'),
      artists: names,
      album: album.name,
      albumArtist: album.artist,
      trackNumber: optNum(t.trackNumber, 'trackUnion.trackNumber'),
      durationMs: wpMs(t.duration, 'trackUnion.duration'),
      explicit: rating ? rating.label === 'EXPLICIT' : undefined,
      releaseDate: album.date,
      coverUrl: album.cover
    }
    if (playability?.playable === false) track.unavailable = 'region'
    opts.onPage?.([track], 1, track.title)
    return {
      ref,
      title: track.title,
      owner: names[0],
      coverUrl: track.coverUrl,
      total: 1,
      tracks: [track],
      source: 'webplayer',
      partial: false
    }
  }

  if (ref.kind === 'album') {
    const pageSize = WEB_PLAYER_KEYS.albumPageSize
    const read = async (offset: number): Promise<Obj> =>
      expectTyped(
        (await query(ctx, 'album', { uri, locale: '', offset, limit: pageSize })).albumUnion,
        'Album',
        'albumUnion'
      )
    const first = await read(0)
    const album = wpAlbumContext(first, 'albumUnion')
    const artists = wpNames(
      obj(first.artists, 'albumUnion.artists').items,
      'albumUnion.artists.items'
    )
    const tracksV2 = obj(first.tracksV2, 'albumUnion.tracksV2')
    const total = num(tracksV2.totalCount, 'albumUnion.tracksV2.totalCount')
    const tracks: SpotifyTrackMeta[] = []
    const take = (v: Obj): void => {
      const items = arr(obj(v.tracksV2, 'albumUnion.tracksV2').items, 'albumUnion.tracksV2.items')
      const page = items.map((entry, i) => {
        const path = `albumUnion.tracksV2.items[${i}]`
        const track = obj(entry, path).track
        if (track === null) return unavailableTrack('removed')
        return mapWpTrack(track, `${path}.track`, album, 'duration')
      })
      tracks.push(...page)
      opts.onPage?.(page, total, album.name)
    }
    take(first)
    const size = tracks.length
    if (total > size && size > 0) {
      await readPages(Math.ceil(total / size), (p) => read(p * size), take)
    }
    return {
      ref,
      title: album.name,
      owner: artists[0],
      coverUrl: album.cover,
      total,
      tracks,
      source: 'webplayer',
      partial: tracks.length < total
    }
  }

  const pageSize = WEB_PLAYER_KEYS.playlistPageSize
  const read = async (offset: number): Promise<Obj> =>
    expectTyped(
      (
        await query(ctx, 'playlist', {
          uri,
          offset,
          limit: pageSize,
          enableWatchFeedEntrypoint: false
        })
      ).playlistV2,
      'Playlist',
      'playlistV2'
    )
  const first = await read(0)
  const title = str(first.name, 'playlistV2.name')
  const owner = optStr(
    optObj(optObj(first.ownerV2, 'playlistV2.ownerV2')?.data, 'playlistV2.ownerV2.data')?.name,
    'playlistV2.ownerV2.data.name'
  )
  const cover = pickImage(
    optObj(arr(obj(first.images, 'playlistV2.images').items, 'playlistV2.images.items')[0], 'img')
      ?.sources
  )
  const total = num(
    obj(first.content, 'playlistV2.content').totalCount,
    'playlistV2.content.totalCount'
  )
  const tracks: SpotifyTrackMeta[] = []
  const take = (v: Obj): void => {
    const items = arr(obj(v.content, 'playlistV2.content').items, 'playlistV2.content.items')
    const page = items.map((entry, i) => mapWpPlaylistItem(entry, `playlistV2.content.items[${i}]`))
    tracks.push(...page)
    opts.onPage?.(page, total, title)
  }
  take(first)
  // The server may cap the page below what was asked: step by what it actually returned.
  const size = tracks.length
  if (total > size && size > 0) {
    await readPages(Math.ceil(total / size), (p) => read(p * size), take)
  }
  return {
    ref,
    title,
    owner,
    coverUrl: cover,
    total,
    tracks,
    source: 'webplayer',
    partial: tracks.length < total
  }
}

// ---- Source 3: the embed page ----

/** What the embed page can hold at most. */
const EMBED_LIMIT = 100

function embedNames(subtitle: unknown): string[] {
  if (typeof subtitle !== 'string' || !subtitle) return []
  return subtitle.split(/,\s+/).filter(Boolean)
}

function mapEmbedTrack(
  raw: unknown,
  path: string,
  album: { name: string; artist?: string; cover?: string; date?: string },
  position: number
): SpotifyTrackMeta {
  const t = obj(raw, path)
  const uri = str(t.uri, `${path}.uri`)
  const kind = wpKindOf(t.entityType === 'track' ? 'Track' : t.entityType, uri)
  if (kind === 'local')
    return unavailableTrack('local', { title: optStr(t.title, `${path}.title`) ?? '' })
  if (kind === 'episode') {
    return unavailableTrack('episode', { title: optStr(t.title, `${path}.title`) ?? '' })
  }
  if (kind === 'removed') return unavailableTrack('removed')
  const meta: SpotifyTrackMeta = {
    id: idFromUri(uri, `${path}.uri`).id,
    title: str(t.title, `${path}.title`),
    artists: embedNames(t.subtitle),
    album: album.name,
    albumArtist: album.artist,
    trackNumber: position,
    durationMs: num(t.duration, `${path}.duration`),
    explicit: typeof t.isExplicit === 'boolean' ? t.isExplicit : undefined,
    releaseDate: album.date,
    coverUrl: album.cover
  }
  if (t.isPlayable === false) meta.unavailable = 'region'
  return meta
}

function parseEmbed(html: string): Obj {
  const m = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html)
  if (!m) return fail('embed: no __NEXT_DATA__')
  const data = obj(parseJson(m[1], 'embed'), 'embed')
  const state = obj(obj(obj(data.props, 'props').pageProps, 'pageProps').state, 'state')
  return obj(obj(state.data, 'state.data').entity, 'entity')
}

async function viaEmbed(
  ref: SpotifyRef,
  ctx: Ctx,
  opts: FetchCollectionOptions,
  knownTotal?: number
): Promise<SpotifyCollectionMeta> {
  const reply = await send(ctx, `https://open.spotify.com/embed/${ref.kind}/${ref.id}`, {
    headers: { 'user-agent': WEB_PLAYER_KEYS.userAgent }
  })
  if (reply.status === 404) throw new SpotifyMetaError('not-found', 'embed')
  if (reply.status < 200 || reply.status > 299) {
    throw new SpotifyMetaError('network', `embed HTTP ${reply.status}`)
  }
  const entity = parseEmbed(reply.text)
  const title = str(entity.name, 'entity.name')
  const cover = pickImage(
    optObj(entity.coverArt, 'entity.coverArt')?.sources ??
      optObj(entity.visualIdentity, 'entity.visualIdentity')?.image
  )

  if (ref.kind === 'track') {
    const artists = arr(entity.artists, 'entity.artists').map((a, i) =>
      str(obj(a, `entity.artists[${i}]`).name, `entity.artists[${i}].name`)
    )
    const date = optObj(entity.releaseDate, 'entity.releaseDate')
    const track: SpotifyTrackMeta = {
      id: ref.id,
      title,
      artists,
      album: '',
      durationMs: num(entity.duration, 'entity.duration'),
      explicit: typeof entity.isExplicit === 'boolean' ? entity.isExplicit : undefined,
      releaseDate: date ? isoDate(date.isoString) : undefined,
      coverUrl: cover
    }
    if (entity.isPlayable === false) track.unavailable = 'region'
    opts.onPage?.([track], 1, title)
    return {
      ref,
      title,
      owner: artists[0],
      coverUrl: cover,
      total: 1,
      tracks: [track],
      source: 'embed',
      partial: false
    }
  }

  const subtitle = optStr(entity.subtitle, 'entity.subtitle')
  const list = arr(entity.trackList, 'entity.trackList')
  const album =
    ref.kind === 'album'
      ? { name: title, artist: embedNames(subtitle)[0], cover, date: undefined }
      : { name: '', artist: undefined, cover: undefined, date: undefined }
  const tracks = list.map((t, i) => mapEmbedTrack(t, `entity.trackList[${i}]`, album, i + 1))
  if (ref.kind === 'playlist') {
    // Without an album the tracks have no cover of their own; the playlist cover stands in.
    for (const t of tracks) if (!t.unavailable) t.coverUrl = cover
  }
  const total = Math.max(knownTotal ?? 0, tracks.length)
  opts.onPage?.(tracks, total, title)
  return {
    ref,
    title,
    owner: subtitle,
    coverUrl: cover,
    total,
    tracks,
    source: 'embed',
    partial: total > tracks.length || tracks.length >= EMBED_LIMIT
  }
}

// ---- The chain ----

const TERMINAL: readonly SpotifyMetaErrorCode[] = ['not-found', 'private', 'unsupported-kind']

/**
 * Reads a track, album or playlist: the official API when a key is given, then the web player,
 * then the embed page. Terminal answers (not found, private) stop the chain; everything else
 * falls to the next source. The source used is `meta.source`.
 */
export async function fetchCollection(
  ref: SpotifyRef,
  opts: FetchCollectionOptions
): Promise<SpotifyCollectionMeta> {
  const ctx: Ctx = { fetch: opts.fetch, signal: opts.signal, sleep: opts.sleep ?? defaultSleep }
  let last: unknown
  // Spotify's total as far as an earlier source read it, so the embed can report what it misses.
  let knownTotal: number | undefined
  const counting: FetchCollectionOptions = {
    ...opts,
    onPage: (tracks, total, title) => {
      knownTotal = total
      opts.onPage?.(tracks, total, title)
    }
  }
  // Pages already handed to onPage by a source that then failed are re-sent by the next one.
  // The consumer replaces its list on a fresh first page, so nothing is duplicated.

  const key = opts.apiKey?.clientId && opts.apiKey.clientSecret ? opts.apiKey : undefined
  if (key) {
    try {
      const meta = await viaApi(ref, ctx, key, counting)
      if (opts.apiStatus) opts.apiStatus.value = 'ok'
      return meta
    } catch (error) {
      throwIfAborted(ctx.signal)
      if (error instanceof SpotifyMetaError && error.code === 'bad-key' && opts.apiStatus) {
        opts.apiStatus.value = 'bad-key'
      }
      const editorial = ref.kind === 'playlist' && ref.id.startsWith('37i9')
      const stop =
        error instanceof SpotifyMetaError &&
        TERMINAL.includes(error.code) &&
        !(error.code === 'not-found' && editorial)
      if (stop) throw error
      last = error
    }
  }

  if (!opts.webPlayerBroken?.value) {
    try {
      return await viaWebPlayer(ref, ctx, counting)
    } catch (error) {
      throwIfAborted(ctx.signal)
      if (error instanceof SpotifyMetaError) {
        if (TERMINAL.includes(error.code)) throw error
        if (error.code === 'schema' && opts.webPlayerBroken) opts.webPlayerBroken.value = true
      }
      last = error
    }
  }

  try {
    return await viaEmbed(ref, ctx, counting, knownTotal)
  } catch (error) {
    throwIfAborted(ctx.signal)
    if (error instanceof SpotifyMetaError && error.code === 'rate-limited') throw error
    const earlier = last instanceof SpotifyMetaError ? last : undefined
    // Prefer the more telling failure: a rate limit beats an unusable embed, and anything
    // beats a bare network error.
    if (error instanceof SpotifyMetaError && earlier) {
      if (error.code === 'network') throw earlier
      if (error.code === 'schema' && earlier.code === 'rate-limited') throw earlier
    }
    throw error
  }
}

// ---- Probes ----

export function collectionHead(meta: SpotifyCollectionMeta): SpotifyCollectionHead {
  const { tracks, ...head } = meta
  return { ...head, read: tracks.length }
}

interface ProbeEntry {
  abort: AbortController
  createdAt: number
  doneAt?: number
  meta?: SpotifyCollectionMeta
}

/** Collections being previewed before the user starts a download: max 3 alive, 10 minutes each. */
export class ProbeRegistry {
  static readonly MAX_LIVE = 3
  static readonly TTL_MS = 10 * 60 * 1000
  static readonly MAX_PAGE = 500

  private readonly entries = new Map<string, ProbeEntry>()

  constructor(private readonly now: () => number = Date.now) {}

  /** Registers a probe. If three are alive, the oldest is cancelled. */
  begin(): { probeId: string; signal: AbortSignal } {
    this.sweep()
    while (this.entries.size >= ProbeRegistry.MAX_LIVE) {
      const oldest = [...this.entries.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0]
      this.cancel(oldest[0])
    }
    const probeId = randomUUID()
    const abort = new AbortController()
    this.entries.set(probeId, { abort, createdAt: this.now() })
    return { probeId, signal: abort.signal }
  }

  /** The probe finished: keep its collection for 10 more minutes. */
  complete(probeId: string, meta: SpotifyCollectionMeta): boolean {
    const entry = this.entries.get(probeId)
    if (!entry || entry.abort.signal.aborted) return false
    entry.meta = meta
    entry.doneAt = this.now()
    return true
  }

  /** Aborts its requests and forgets it. */
  cancel(probeId: string): boolean {
    const entry = this.entries.get(probeId)
    if (!entry) return false
    this.entries.delete(probeId)
    entry.abort.abort()
    return true
  }

  /** Forgets it without aborting (the job took over, or the probe failed). */
  discard(probeId: string): boolean {
    return this.entries.delete(probeId)
  }

  get(probeId: string): SpotifyCollectionMeta | undefined {
    this.sweep()
    return this.entries.get(probeId)?.meta
  }

  has(probeId: string): boolean {
    this.sweep()
    return this.entries.has(probeId)
  }

  tracks(probeId: string, from: number, count: number): SpotifyTrackMeta[] | null {
    const meta = this.get(probeId)
    if (!meta) return null
    const start = Math.max(0, Math.floor(from) || 0)
    const size = Math.min(ProbeRegistry.MAX_PAGE, Math.max(0, Math.floor(count) || 0))
    return meta.tracks.slice(start, start + size)
  }

  get size(): number {
    this.sweep()
    return this.entries.size
  }

  private sweep(): void {
    const now = this.now()
    for (const [id, entry] of [...this.entries]) {
      if (now - (entry.doneAt ?? entry.createdAt) > ProbeRegistry.TTL_MS) this.cancel(id)
    }
  }
}
