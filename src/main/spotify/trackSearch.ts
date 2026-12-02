// Finding the YouTube video for one Spotify track. Pure Node: the network comes in as a FetchLike
// (InnerTube search, about 1 s) and yt-dlp as `run` (a last fallback, about 15 s).
//
// Order for each track:
//   a. YouTube Music songs: the ISRC when the track has one, then "<artist> <title>". When the
//      artist and title search finds no song at all, YouTube Music is not available from here and
//      is skipped for the rest of the session.
//   b. YouTube videos: "<artist> - <title> audio", then "<artists> <title>", then the same
//      without accents ("Cloe" for "Cloē") when that differs.
//   c. Nothing passed: the same song in a version of another length (see pickOtherVersion), on
//      the normal strictness only. The track says so ("A version 33 s longer").
// The first accepted pick (see match.ts) wins. yt-dlp searches only when no YouTube call got an
// answer at all (the network failed), never because the lists were empty.

import {
  describeTop,
  pick,
  pickOtherVersion,
  queries,
  score,
  splitTitle,
  type MatchCandidate
} from './match'
import type { FetchLike } from './fetchTypes'
import type { ProviderResult } from './providers/types'
import { searchCandidates, type YoutubeProviderDeps } from './providers/youtube'
import { searchYoutube, searchYoutubeMusic } from './ytSearch'
import type { SpotifyTrackMeta } from '../../shared/spotify'

export interface SearchStats {
  /** Songs YouTube Music returned, over all its searches. */
  ytm: number
  /** Videos YouTube returned, over all its searches. */
  yt: number
  /** The best score seen, whatever the floor; null when nothing was scored. */
  best: number | null
  /** Where the pick came from. */
  via?: 'ytm' | 'yt' | 'yt-dlp'
  /** True when YouTube Music was skipped because it returned nothing earlier in the session. */
  ytmSkipped: boolean
}

export type SearchOutcome =
  | {
      ok: true
      picked: MatchCandidate | null
      stats: SearchStats
      /** Set when the pick is another version: seconds longer (+) or shorter (-) than Spotify's. */
      offset?: number
    }
  | { ok: false; result: ProviderResult; stats: SearchStats }

export type TrackSearch = (track: SpotifyTrackMeta, signal?: AbortSignal) => Promise<SearchOutcome>

export interface TrackSearchDeps {
  fetch: FetchLike
  /** The yt-dlp fallback. */
  run: YoutubeProviderDeps['run']
  baseArgs: YoutubeProviderDeps['baseArgs']
  strictness: () => 'normal' | 'strict'
  log?: (level: 'info' | 'warn', message: string, data?: unknown) => void
}

/** "Artist - Title" for log lines. */
export const trackLabel = (track: SpotifyTrackMeta): string =>
  `${track.artists[0] ?? '?'} - ${track.title}`

export function createTrackSearch(deps: TrackSearchDeps): TrackSearch {
  // Set once for the session: YouTube Music answered a song search with nothing.
  let ytmEmpty = false
  // Failed YouTube Music requests in a row; two in a row also skip it, so a blocked host does not
  // cost a timeout per track.
  let ytmFailures = 0

  return async (track, signal) => {
    const skipYtm = (): boolean => ytmEmpty || ytmFailures >= 2
    const stats: SearchStats = { ytm: 0, yt: 0, best: null, ytmSkipped: skipYtm() }
    const strictness = deps.strictness()
    const cancelled = (): SearchOutcome => ({
      ok: false,
      result: { ok: false, kind: 'transient', message: 'Cancelled' },
      stats
    })

    /** Counts the candidates and returns the accepted one, if any. */
    const seen = new Map<string, MatchCandidate>()
    const consider = (candidates: MatchCandidate[]): MatchCandidate | null => {
      for (const c of candidates) if (!seen.has(c.id)) seen.set(c.id, c)
      for (const c of candidates) {
        const s = score(track, c)
        if (s !== null && (stats.best === null || s > stats.best)) stats.best = s
      }
      return pick(track, candidates, strictness)
    }

    const { core } = splitTitle(track.title)
    const artists = track.artists.map((a) => a.trim()).filter(Boolean)

    // a. YouTube Music songs.
    if (!stats.ytmSkipped) {
      const searches: Array<{ q: string; isrc: boolean }> = []
      if (track.isrc) searches.push({ q: track.isrc, isrc: true })
      searches.push({ q: `${artists[0] ?? ''} ${core}`.trim(), isrc: false })
      for (const { q, isrc } of searches) {
        if (signal?.aborted) return cancelled()
        let found: MatchCandidate[]
        try {
          found = await searchYoutubeMusic(q, deps.fetch, signal, { fromIsrc: isrc })
        } catch (error) {
          if (signal?.aborted) return cancelled()
          ytmFailures++
          deps.log?.('warn', 'YouTube Music search failed', { error: errorText(error) })
          break
        }
        ytmFailures = 0
        stats.ytm += found.length
        if (!isrc && found.length === 0) {
          ytmEmpty = true
          deps.log?.('info', 'YouTube Music returned no songs, skipping it for this session', {
            track: trackLabel(track)
          })
        }
        const picked = consider(found)
        if (picked) return { ok: true, picked, stats: { ...stats, via: 'ytm' } }
      }
    }

    // b. YouTube videos.
    let ytAnswered = 0
    let ytFailed = 0
    const videoQueries = [
      `${artists[0] ?? ''} - ${core} audio`.trim(),
      `${artists.join(' ')} ${core}`.trim()
    ]
    const plain = stripAccents(`${artists[0] ?? ''} ${core}`).trim()
    if (plain !== `${artists[0] ?? ''} ${core}`.trim()) videoQueries.push(plain)
    for (const q of videoQueries) {
      if (signal?.aborted) return cancelled()
      let found: MatchCandidate[]
      try {
        found = await searchYoutube(q, deps.fetch, signal)
      } catch (error) {
        if (signal?.aborted) return cancelled()
        ytFailed++
        deps.log?.('warn', 'YouTube search failed', { error: errorText(error) })
        continue
      }
      ytAnswered++
      stats.yt += found.length
      const picked = consider(found)
      if (picked) return { ok: true, picked, stats: { ...stats, via: 'yt' } }
    }

    // Nothing answered: yt-dlp, the slow way.
    if (ytAnswered === 0 && ytFailed > 0) {
      deps.log?.('warn', 'YouTube search unreachable, falling back to yt-dlp', {
        track: trackLabel(track)
      })
      for (const query of queries(track)) {
        if (signal?.aborted) return cancelled()
        const found = await searchCandidates(deps, query)
        if (!found.ok) return { ok: false, result: found.result, stats }
        const picked = consider(found.candidates)
        if (picked) return { ok: true, picked, stats: { ...stats, via: 'yt-dlp' } }
      }
    } else if (ytFailed > 0) {
      return {
        ok: false,
        result: { ok: false, kind: 'transient', message: 'The YouTube search failed' },
        stats
      }
    }

    if (strictness === 'normal') {
      const other = pickOtherVersion(track, [...seen.values()])
      if (other) {
        deps.log?.('info', 'took another version', {
          track: trackLabel(track),
          title: other.c.title,
          channel: other.c.channel,
          offset: other.offset
        })
        return { ok: true, picked: other.c, stats, offset: other.offset }
      }
    }

    deps.log?.('info', 'no match', {
      track: trackLabel(track),
      ytm: stats.ytm,
      yt: stats.yt,
      best: stats.best,
      top: describeTop(track, [...seen.values()])
    })
    return { ok: true, picked: null, stats }
  }
}

/** Latin letters without their marks: "Cloē" -> "Cloe". Other scripts are left as they are. */
function stripAccents(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
