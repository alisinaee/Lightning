// Searching YouTube and YouTube Music through their InnerTube search endpoint. Pure Node: the
// network comes in as a FetchLike, so this file never imports electron.
//
// One request takes 1 to 2 s, where a yt-dlp search takes about 15 s. The parsers never throw on a
// changed response shape: they return an empty list and the caller logs it. Only a failed request
// (no answer, a bad status, a timeout) throws, as a YtSearchError, so a caller can tell "nothing
// found" from "could not ask".

import type { FetchLike } from './fetchTypes'
import type { MatchCandidate } from './match'

const TIMEOUT_MS = 15_000
const MAX_RESULTS = 12
const MAX_NODES = 60_000
const MAX_DEPTH = 40
const MAX_BODY_CHARS = 8_000_000

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const YT_URL = 'https://www.youtube.com/youtubei/v1/search?prettyPrint=false'
const YTM_URL = 'https://music.youtube.com/youtubei/v1/search?prettyPrint=false'
/** Videos only. */
const YT_VIDEOS = 'EgIQAQ%3D%3D'
/** Songs only. */
const YTM_SONGS = 'EgWKAQIIAWoKEAoQAxAEEAkQBQ%3D%3D'

/** The request itself failed: no connection, a timeout, or a status that is not 2xx. */
export class YtSearchError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message)
    this.name = 'YtSearchError'
  }
}

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The `text` of each run, joined. Also reads the `simpleText` form. */
function runsText(node: unknown): string {
  if (!isObject(node)) return ''
  if (typeof node.simpleText === 'string') return node.simpleText
  const runs = node.runs
  if (!Array.isArray(runs)) return ''
  return runs.map((run) => (isObject(run) && typeof run.text === 'string' ? run.text : '')).join('')
}

/** "3:52" or "1:02:03" as seconds; undefined for anything else (live streams have no length). */
export function parseDuration(text: string): number | undefined {
  const match = /^\s*(?:(\d{1,3}):)?(\d{1,2}):(\d{2})\s*$/.exec(text)
  if (!match) return undefined
  const seconds = Number(match[3])
  const minutes = Number(match[2])
  const hours = match[1] === undefined ? 0 : Number(match[1])
  if (seconds > 59 || (match[1] !== undefined && minutes > 59)) return undefined
  return hours * 3600 + minutes * 60 + seconds
}

/** Every object stored under `key` anywhere in the tree, in document order. Bounded. */
function collect(root: unknown, key: string): Json[] {
  const found: Json[] = []
  const stack: Array<{ node: unknown; depth: number; hit: boolean }> = [
    { node: root, depth: 0, hit: false }
  ]
  let visited = 0
  while (stack.length > 0 && visited < MAX_NODES) {
    const { node, depth, hit } = stack.pop()!
    visited++
    if (depth > MAX_DEPTH) continue
    if (hit && isObject(node)) {
      found.push(node)
      continue
    }
    // Pushed in reverse so they come off in document order.
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        stack.push({ node: node[i], depth: depth + 1, hit: false })
      }
    } else if (isObject(node)) {
      const entries = Object.entries(node)
      for (let i = entries.length - 1; i >= 0; i--) {
        stack.push({ node: entries[i][1], depth: depth + 1, hit: entries[i][0] === key })
      }
    }
  }
  return found
}

/** The first `watchEndpoint.videoId` anywhere under `root`. */
function firstWatchVideoId(root: unknown): string | undefined {
  const stack: unknown[] = [root]
  let visited = 0
  while (stack.length > 0 && visited < 2000) {
    const node = stack.pop()
    visited++
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) stack.push(node[i])
    } else if (isObject(node)) {
      const watch = node.watchEndpoint
      if (isObject(watch) && typeof watch.videoId === 'string' && watch.videoId) {
        return watch.videoId
      }
      for (const value of Object.values(node)) stack.push(value)
    }
  }
  return undefined
}

const isVideoId = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w-]{11}$/.test(value)

/** Regular YouTube: the `videoRenderer` objects of a search response. */
export function parseYoutubeResults(data: unknown): MatchCandidate[] {
  const out: MatchCandidate[] = []
  const seen = new Set<string>()
  try {
    for (const renderer of collect(data, 'videoRenderer')) {
      const id = renderer.videoId
      if (!isVideoId(id) || seen.has(id)) continue
      const title = runsText(renderer.title).trim()
      if (!title) continue
      seen.add(id)
      const channel = runsText(renderer.ownerText).trim() || undefined
      out.push({
        id,
        title,
        channel,
        duration: parseDuration(runsText(renderer.lengthText)),
        fromSongs: false,
        fromIsrc: false
      })
      if (out.length >= MAX_RESULTS) break
    }
  } catch {
    return []
  }
  return out
}

/** The runs of one flex column, split at their " • " separators into groups of text. */
function columnGroups(column: unknown): string[] {
  if (!isObject(column)) return []
  const renderer = column.musicResponsiveListItemFlexColumnRenderer
  const text = isObject(renderer) ? renderer.text : undefined
  const runs = isObject(text) && Array.isArray(text.runs) ? text.runs : []
  const groups: string[] = ['']
  for (const run of runs) {
    const piece = isObject(run) && typeof run.text === 'string' ? run.text : ''
    if (piece.trim() === '•') groups.push('')
    else groups[groups.length - 1] += piece
  }
  return groups.map((group) => group.trim()).filter(Boolean)
}

const KIND_WORD = /^(song|video|songs|videos)$/i

/** YouTube Music songs: the `musicResponsiveListItemRenderer` rows of a songs search. */
export function parseYoutubeMusicResults(
  data: unknown,
  opts: { fromIsrc?: boolean } = {}
): MatchCandidate[] {
  const out: MatchCandidate[] = []
  const seen = new Set<string>()
  try {
    for (const item of collect(data, 'musicResponsiveListItemRenderer')) {
      const playlistItem = item.playlistItemData
      let id: unknown = isObject(playlistItem) ? playlistItem.videoId : undefined
      if (!isVideoId(id)) id = firstWatchVideoId(item.overlay ?? item)
      if (!isVideoId(id) || seen.has(id)) continue

      const columns = Array.isArray(item.flexColumns) ? item.flexColumns : []
      const title = columnGroups(columns[0]).join(' • ').trim()
      if (!title) continue

      const groups = columnGroups(columns[1])
      let duration: number | undefined
      const last = groups[groups.length - 1]
      if (last !== undefined) {
        duration = parseDuration(last)
        if (duration !== undefined) groups.pop()
      }
      if (groups.length > 0 && KIND_WORD.test(groups[0])) groups.shift()
      const artist = groups[0]

      seen.add(id)
      out.push({
        id,
        title,
        channel: artist ? `${artist} - Topic` : undefined,
        duration,
        fromSongs: true,
        fromIsrc: opts.fromIsrc === true
      })
      if (out.length >= MAX_RESULTS) break
    }
  } catch {
    return []
  }
  return out
}

function withTimeout(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function post(
  url: string,
  body: Json,
  origin: string,
  fetch: FetchLike,
  signal?: AbortSignal
): Promise<unknown> {
  const combined = withTimeout(signal)
  let text: string
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
        'accept-language': 'en-US,en;q=0.9',
        origin
      },
      body: JSON.stringify(body),
      signal: combined
    })
    if (res.status < 200 || res.status > 299) {
      throw new YtSearchError(`HTTP ${res.status}`, res.status)
    }
    text = await res.text()
  } catch (error) {
    if (error instanceof YtSearchError) throw error
    if (signal?.aborted) throw error
    const message = combined.aborted
      ? 'timeout'
      : error instanceof Error
        ? error.message
        : String(error)
    throw new YtSearchError(message)
  }
  if (text.length > MAX_BODY_CHARS) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** Songs on YouTube Music. [] when none (also where YouTube Music is not offered). */
export async function searchYoutubeMusic(
  q: string,
  fetch: FetchLike,
  signal?: AbortSignal,
  opts: { fromIsrc?: boolean } = {}
): Promise<MatchCandidate[]> {
  const data = await post(
    YTM_URL,
    {
      context: { client: { clientName: 'WEB_REMIX', clientVersion: '1.20261125.01.00', hl: 'en' } },
      query: q,
      params: YTM_SONGS
    },
    'https://music.youtube.com',
    fetch,
    signal
  )
  return parseYoutubeMusicResults(data, opts)
}

/** Videos on regular YouTube. */
export async function searchYoutube(
  q: string,
  fetch: FetchLike,
  signal?: AbortSignal
): Promise<MatchCandidate[]> {
  const data = await post(
    YT_URL,
    {
      context: { client: { clientName: 'WEB', clientVersion: '2.20261125.01.00', hl: 'en' } },
      query: q,
      params: YT_VIDEOS
    },
    'https://www.youtube.com',
    fetch,
    signal
  )
  return parseYoutubeResults(data)
}
