// The add dialog's source check: search one track on YouTube Music the way the provider does,
// then read the chosen video's formats (no download). Pure Node: yt-dlp comes in through `run`.

import type { SpotifyTestResult, SpotifyTrackMeta } from '../../shared/spotify'
import { isTopic, pick, queries, score, type MatchCandidate } from './match'
import { classify, searchCandidates, type YoutubeProviderDeps } from './providers/youtube'
import type { ProviderResult } from './providers/types'

const INFO_TIMEOUT_MS = 60_000

export type SourceTestDeps = Pick<YoutubeProviderDeps, 'run' | 'baseArgs' | 'strictness'> & {
  available: () => Promise<boolean>
  now?: () => number
}

type Problem = NonNullable<SpotifyTestResult['problem']>

function problemOf(result: ProviderResult): { problem: Problem; message?: string } {
  if (result.ok) return { problem: 'network' }
  if (result.kind === 'hold') {
    return {
      problem: result.hold === 'engine' ? 'engine' : 'signin',
      message: result.message
    }
  }
  if (result.kind === 'no-match' || result.kind === 'unavailable') return { problem: 'no-match' }
  return { problem: 'network', message: 'message' in result ? result.message : undefined }
}

const kbps = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined

/** Opus (itag 251/250) and AAC (141 = Premium, 140) bitrates from yt-dlp's `formats`. */
export function readFormats(info: unknown): NonNullable<SpotifyTestResult['formats']> {
  const list = (info as { formats?: unknown })?.formats
  const byId = new Map<string, Record<string, unknown>>()
  for (const f of Array.isArray(list) ? list : []) {
    const entry = f as Record<string, unknown>
    if (typeof entry?.format_id === 'string') byId.set(entry.format_id, entry)
  }
  const opus = byId.get('251') ?? byId.get('250')
  const premium = byId.has('141')
  const aac = byId.get('141') ?? byId.get('140')
  return {
    opusKbps: kbps(opus?.abr),
    aacKbps: kbps(aac?.abr) ?? (aac ? (premium ? 256 : 128) : undefined),
    premium
  }
}

export async function testSource(
  deps: SourceTestDeps,
  tracks: SpotifyTrackMeta[],
  index?: number
): Promise<SpotifyTestResult> {
  const now = deps.now ?? Date.now
  const started = now()
  const done = (
    r: Omit<SpotifyTestResult, 'provider' | 'suggested' | 'ms'>
  ): SpotifyTestResult => ({
    provider: 'youtube',
    suggested: 'auto',
    ms: now() - started,
    ...r
  })

  if (!(await deps.available().catch(() => false))) {
    return done({ ok: false, problem: 'engine' })
  }
  let at = index !== undefined && tracks[index] && !tracks[index].unavailable ? index : -1
  if (at < 0) at = tracks.findIndex((track) => !track.unavailable)
  if (at < 0) return done({ ok: false, problem: 'no-match', message: 'No track to test' })
  const track = tracks[at]
  const info = { index: at, title: track.title, artists: track.artists }

  let chosen: MatchCandidate | null = null
  for (const query of queries(track)) {
    const found = await searchCandidates(deps, query)
    if (!found.ok) return done({ ok: false, track: info, ...problemOf(found.result) })
    chosen = pick(track, found.candidates, deps.strictness())
    if (chosen) break
  }
  if (!chosen) return done({ ok: false, track: info, problem: 'no-match' })

  const match = {
    title: chosen.title,
    channel: chosen.channel?.replace(/\s*-\s*Topic$/i, ''),
    deltaSec:
      chosen.duration === undefined
        ? 0
        : Math.round(Math.abs(chosen.duration - track.durationMs / 1000) * 10) / 10,
    score: score(track, chosen) ?? 0,
    topic: isTopic(chosen)
  }

  let data: unknown
  try {
    const args = [
      '-J',
      '--no-playlist',
      ...(await deps.baseArgs()),
      '--',
      `https://music.youtube.com/watch?v=${chosen.id}`
    ]
    const res = await deps.run(args, INFO_TIMEOUT_MS)
    if (res.code !== 0) {
      return done({ ok: false, track: info, match, ...problemOf(classify(res.stderr)) })
    }
    data = JSON.parse(res.stdout)
  } catch (error) {
    const failure = error instanceof SyntaxError ? undefined : classify('', error)
    return done({
      ok: false,
      track: info,
      match,
      ...(failure ? problemOf(failure) : { problem: 'network' as const })
    })
  }
  const formats = readFormats(data)
  return {
    ...done({ ok: true, track: info, match, formats }),
    suggested: formats.premium ? 'm4a' : 'auto'
  }
}
