// The YouTube provider for Spotify tracks. Pure Node: yt-dlp is reached only through the
// injected `run` and `spawn`, so this file never imports electron.

import type { ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { needsSignIn } from '../../../shared/signIn'
import type { MatchCandidate, MatchQuery } from '../match'
import type { SearchOutcome, TrackSearch } from '../trackSearch'
import type { SpotifyTrackMeta } from '../../../shared/spotify'
import type { AudioProvider, ProviderContext, ProviderResult } from './types'
import { cancelled, runDownload } from './ytdlpDownload'

export interface YoutubeProviderDeps {
  run: (
    args: string[],
    timeoutMs: number
  ) => Promise<{ code: number | null; stdout: string; stderr: string }>
  spawn: (args: string[]) => ChildProcess
  /** Proxy, cookies and JavaScript runtime arguments, built by the caller. */
  baseArgs: () => Promise<string[]>
  strictness: () => 'normal' | 'strict'
  available: () => Promise<boolean>
  /** Finds the video for a track (InnerTube search, yt-dlp as the last fallback). */
  search: TrackSearch
}

const SEARCH_TIMEOUT_MS = 60_000
const SEARCH_LIMIT = 2
const JITTER_MIN_MS = 300
const JITTER_MAX_MS = 900

const UNAVAILABLE =
  /Video unavailable|Private video|This video is not available|video has been removed|DRM protected/i

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** At most `limit` runs at once. A finished run hands its slot straight to the next waiter. */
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

export const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** The last meaningful line of yt-dlp's stderr, without its "ERROR:" prefix. */
export function lastLine(text: string): string {
  const lines = text
    .split('\n')
    .map((line) => line.replace(/^ERROR:\s*/, '').trim())
    .filter(Boolean)
  return lines[lines.length - 1] ?? 'yt-dlp failed'
}

/** Maps a failed yt-dlp run (exit code, stderr or a spawn error) to a provider result. */
export function classify(stderr: string, error?: unknown): ProviderResult {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (error !== undefined && (code === 'ENOENT' || /ENOENT/.test(errorText(error)))) {
    return { ok: false, kind: 'hold', hold: 'engine', message: 'yt-dlp is missing' }
  }
  if (needsSignIn(stderr)) {
    return { ok: false, kind: 'hold', hold: 'youtube-signin', message: lastLine(stderr) }
  }
  if (UNAVAILABLE.test(stderr)) return { ok: false, kind: 'no-match' }
  const message = error !== undefined ? errorText(error) : lastLine(stderr)
  return { ok: false, kind: 'transient', message }
}

/** One yt-dlp flat search on YouTube Music: the candidates, or the failure as a provider result. */
export async function searchCandidates(
  deps: Pick<YoutubeProviderDeps, 'run' | 'baseArgs'>,
  query: MatchQuery
): Promise<{ ok: true; candidates: MatchCandidate[] } | { ok: false; result: ProviderResult }> {
  let res: Awaited<ReturnType<YoutubeProviderDeps['run']>>
  try {
    const args = [
      '--flat-playlist',
      '-J',
      '--playlist-end',
      '10',
      ...(await deps.baseArgs()),
      '--',
      query.url
    ]
    res = await deps.run(args, SEARCH_TIMEOUT_MS)
  } catch (error) {
    return { ok: false, result: classify('', error) }
  }
  if (res.code !== 0) return { ok: false, result: classify(res.stderr) }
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
    if (typeof e?.id !== 'string' || !e.id) continue
    const channel = typeof e.channel === 'string' ? e.channel : undefined
    const duration = typeof e.duration === 'number' ? e.duration : undefined
    candidates.push({
      id: e.id,
      title: typeof e.title === 'string' ? e.title : '',
      channel,
      duration,
      fromSongs: query.fromSongs,
      fromIsrc: query.fromIsrc
    })
  }
  return { ok: true, candidates }
}

export function createYoutubeProvider(deps: YoutubeProviderDeps): AudioProvider {
  const searchSlot = semaphore(SEARCH_LIMIT)

  async function search(track: SpotifyTrackMeta, signal: AbortSignal): Promise<SearchOutcome> {
    return searchSlot(async () => {
      await sleep(JITTER_MIN_MS + Math.random() * (JITTER_MAX_MS - JITTER_MIN_MS))
      if (signal.aborted) {
        const stats = { ytm: 0, yt: 0, best: null, ytmSkipped: false }
        return { ok: false, result: cancelled(), stats }
      }
      return deps.search(track, signal)
    })
  }

  /** `id` is a YouTube video id, or with `own` the whole link the user gave (any site yt-dlp reads). */
  async function download(
    ctx: ProviderContext,
    id: string,
    extra: { offset?: number; own?: boolean } = {}
  ): Promise<ProviderResult> {
    ctx.onPhase('downloading')
    // 141 is 256 kb/s AAC, offered to YouTube Music Premium sign-ins only; 140 is 128 kb/s.
    const format = ctx.container === 'm4a' ? '141/140/bestaudio[ext=m4a]' : '251/250/bestaudio'
    const args = [
      '-f',
      format,
      '--no-playlist',
      '--newline',
      '--progress-template',
      'download:%(progress)j',
      '-o',
      join(ctx.tmpDir, 'a.%(ext)s'),
      ...(await deps.baseArgs()),
      '--',
      extra.own ? id : `https://www.youtube.com/watch?v=${id}`
    ]
    if (extra.own) args[1] = `${format}/bestaudio/best`

    const result = await runDownload(deps.spawn, args, ctx, {
      classify,
      match: extra.own ? undefined : id,
      // A video that is gone must not keep its cached match.
      onNoMatch: () => {
        ctx.state.match = undefined
        ctx.state.matchOffset = undefined
      }
    })
    if (result.ok && extra.offset !== undefined) return { ...result, offset: extra.offset }
    if (result.ok && extra.own) return { ...result, own: true }
    return result
  }

  return {
    id: 'youtube',
    available: () => deps.available(),
    async fetch(ctx: ProviderContext): Promise<ProviderResult> {
      if (ctx.signal.aborted) return cancelled()

      if (ctx.state.src) return download(ctx, ctx.state.src, { own: true })

      let match = ctx.state.match
      let offset = match ? ctx.state.matchOffset : undefined
      if (!match) {
        ctx.onPhase('searching')
        const found = await search(ctx.track, ctx.signal)
        if (!found.ok) return found.result
        if (!found.picked) return { ok: false, kind: 'no-match' }
        match = found.picked.id
        offset = found.offset
        if (offset === undefined) delete ctx.state.matchOffset
        else ctx.state.matchOffset = offset
      }
      return download(ctx, match, { offset })
    }
  }
}
