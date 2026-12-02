// The SoundCloud provider for Spotify tracks. Pure Node: yt-dlp is reached only through the
// injected `run` and `spawn`, so this file never imports electron. SoundCloud needs no sign-in, so
// there is no sign-in hold, and no Topic channels: an uploader named like an artist is the artist.

import type { ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import type { SpotifyTrackMeta } from '../../../shared/spotify'
import {
  describeTop,
  pick,
  pickOtherVersion,
  score,
  splitTitle,
  type MatchCandidate
} from '../match'
import type { AudioProvider, ProviderContext, ProviderResult } from './types'
import { errorText, lastLine, type YoutubeProviderDeps } from './youtube'
import { cancelled, runDownload } from './ytdlpDownload'

export interface SoundcloudProviderDeps {
  run: YoutubeProviderDeps['run']
  spawn: YoutubeProviderDeps['spawn']
  /** Proxy arguments (no YouTube sign-in), built by the caller. */
  baseArgs: YoutubeProviderDeps['baseArgs']
  strictness: () => 'normal' | 'strict'
  available: () => Promise<boolean>
  log?: (level: 'info' | 'warn', message: string, data?: unknown) => void
}

const SEARCH_TIMEOUT_MS = 90_000
const SEARCH_LIMIT = 2
const RESULTS = 10

const GONE =
  /HTTP Error (?:404|410)|not available|has been removed|does not exist|geo.?restrict|not available in your country|403 Forbidden|DRM protected/i

/** Maps a failed yt-dlp run (exit code, stderr or a spawn error) to a provider result. */
export function classifySoundcloud(stderr: string, error?: unknown): ProviderResult {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (error !== undefined && (code === 'ENOENT' || /ENOENT/.test(errorText(error)))) {
    return { ok: false, kind: 'hold', hold: 'engine', message: 'yt-dlp is missing' }
  }
  if (GONE.test(stderr)) return { ok: false, kind: 'no-match' }
  return {
    ok: false,
    kind: 'transient',
    message: error !== undefined ? errorText(error) : lastLine(stderr)
  }
}

/** The `scsearch10:` search text for a track: the first artist, or every artist, and the core title. */
export function soundcloudQueries(track: SpotifyTrackMeta): string[] {
  const { core } = splitTitle(track.title)
  const artists = track.artists.map((a) => a.trim()).filter(Boolean)
  const first = `${artists[0] ?? ''} ${core}`.trim()
  const all = `${artists.join(' ')} ${core}`.trim()
  return first === all ? [first] : [first, all]
}

/** One yt-dlp flat search on SoundCloud: the candidates, or the failure as a provider result. */
export async function searchSoundcloud(
  deps: Pick<SoundcloudProviderDeps, 'run' | 'baseArgs'>,
  query: string
): Promise<{ ok: true; candidates: MatchCandidate[] } | { ok: false; result: ProviderResult }> {
  let res: Awaited<ReturnType<SoundcloudProviderDeps['run']>>
  try {
    const args = [
      '--flat-playlist',
      '-J',
      ...(await deps.baseArgs()),
      '--',
      `scsearch${RESULTS}:${query}`
    ]
    res = await deps.run(args, SEARCH_TIMEOUT_MS)
  } catch (error) {
    return { ok: false, result: classifySoundcloud('', error) }
  }
  if (res.code !== 0) return { ok: false, result: classifySoundcloud(res.stderr) }
  let data: unknown
  try {
    data = JSON.parse(res.stdout)
  } catch {
    return {
      ok: false,
      result: { ok: false, kind: 'transient', message: 'Could not read the search results' }
    }
  }
  const entries = (data as { entries?: unknown })?.entries
  const candidates: MatchCandidate[] = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const e = entry as Record<string, unknown>
    const url =
      typeof e?.url === 'string' && e.url
        ? e.url
        : typeof e?.webpage_url === 'string'
          ? e.webpage_url
          : ''
    if (!/^https?:\/\//i.test(url)) continue
    const channel =
      typeof e.uploader === 'string' && e.uploader
        ? e.uploader
        : typeof e.channel === 'string'
          ? e.channel
          : undefined
    candidates.push({
      id: url,
      title: typeof e.title === 'string' ? e.title : '',
      channel,
      duration: typeof e.duration === 'number' ? e.duration : undefined,
      fromSongs: false,
      fromIsrc: false
    })
  }
  return { ok: true, candidates }
}

/** Finds the SoundCloud track for a Spotify track: the first accepted pick, or none. */
export async function findOnSoundcloud(
  deps: Pick<SoundcloudProviderDeps, 'run' | 'baseArgs' | 'strictness' | 'log'>,
  track: SpotifyTrackMeta,
  signal?: AbortSignal
): Promise<
  | {
      ok: true
      picked: MatchCandidate | null
      best: number | null
      seen: number
      /** Set when the pick is another version of the song: seconds longer (+) or shorter (-). */
      offset?: number
    }
  | { ok: false; result: ProviderResult }
> {
  const seen = new Map<string, MatchCandidate>()
  let best: number | null = null
  for (const query of soundcloudQueries(track)) {
    if (signal?.aborted) return { ok: false, result: cancelled() }
    const found = await searchSoundcloud(deps, query)
    if (!found.ok) return found
    for (const c of found.candidates) {
      if (!seen.has(c.id)) seen.set(c.id, c)
      const s = score(track, c)
      if (s !== null && (best === null || s > best)) best = s
    }
    const picked = pick(track, found.candidates, deps.strictness())
    if (picked) return { ok: true, picked, best, seen: seen.size }
  }
  if (deps.strictness() === 'normal') {
    const other = pickOtherVersion(track, [...seen.values()])
    if (other) {
      deps.log?.('info', 'took another version on SoundCloud', {
        track: `${track.artists[0] ?? '?'} - ${track.title}`,
        title: other.c.title,
        channel: other.c.channel,
        offset: other.offset
      })
      return { ok: true, picked: other.c, best, seen: seen.size, offset: other.offset }
    }
  }
  deps.log?.('info', 'no match on SoundCloud', {
    track: `${track.artists[0] ?? '?'} - ${track.title}`,
    sc: seen.size,
    best,
    top: describeTop(track, [...seen.values()])
  })
  return { ok: true, picked: null, best, seen: seen.size }
}

/** At most `limit` runs at once; a finished run hands its slot to the next waiter. */
function semaphore(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0
  const waiting: Array<() => void> = []
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve))
    else active++
    try {
      return await task()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
}

export function createSoundcloudProvider(deps: SoundcloudProviderDeps): AudioProvider {
  const searchSlot = semaphore(SEARCH_LIMIT)
  // The picked track page per Spotify track, so a retry after a failed download does not search again.
  const picked = new Map<string, { url: string; offset?: number }>()

  async function download(
    ctx: ProviderContext,
    url: string,
    offset?: number
  ): Promise<ProviderResult> {
    ctx.onPhase('downloading')
    const args = [
      '-f',
      'bestaudio',
      '--no-playlist',
      '--newline',
      '--progress-template',
      'download:%(progress)j',
      '-o',
      join(ctx.tmpDir, 'a.%(ext)s'),
      ...(await deps.baseArgs()),
      '--',
      url
    ]
    const result = await runDownload(deps.spawn as (args: string[]) => ChildProcess, args, ctx, {
      classify: classifySoundcloud,
      onNoMatch: () => picked.delete(ctx.track.id)
    })
    return result.ok && offset !== undefined ? { ...result, offset } : result
  }

  return {
    id: 'soundcloud',
    available: () => deps.available(),
    async fetch(ctx: ProviderContext): Promise<ProviderResult> {
      if (ctx.signal.aborted) return cancelled()
      // state.match belongs to the YouTube provider (a video id), so it is never read here.
      let choice = picked.get(ctx.track.id)
      if (!choice) {
        ctx.onPhase('searching')
        const found = await searchSlot(() => findOnSoundcloud(deps, ctx.track, ctx.signal))
        if (!found.ok) return found.result
        if (!found.picked) return { ok: false, kind: 'no-match' }
        choice = { url: found.picked.id, offset: found.offset }
        picked.set(ctx.track.id, choice)
      }
      return download(ctx, choice.url, choice.offset)
    }
  }
}
