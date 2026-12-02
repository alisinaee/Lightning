// The YouTube Music provider for Spotify tracks. Pure Node: yt-dlp is reached only through the
// injected `run` and `spawn`, so this file never imports electron.

import type { ChildProcess } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { needsSignIn } from '../../../shared/signIn'
import { pick, queries, type MatchCandidate, type MatchQuery } from '../match'
import type { AudioProvider, ProviderContext, ProviderResult } from './types'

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
}

const SEARCH_TIMEOUT_MS = 60_000
const SEARCH_LIMIT = 2
const JITTER_MIN_MS = 300
const JITTER_MAX_MS = 900

const UNAVAILABLE =
  /Video unavailable|Private video|This video is not available|video has been removed/i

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

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** The last meaningful line of yt-dlp's stderr, without its "ERROR:" prefix. */
function lastLine(text: string): string {
  const lines = text
    .split('\n')
    .map((line) => line.replace(/^ERROR:\s*/, '').trim())
    .filter(Boolean)
  return lines[lines.length - 1] ?? 'yt-dlp failed'
}

const cancelled = (): ProviderResult => ({
  ok: false,
  kind: 'transient',
  message: 'Cancelled'
})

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

/** The finished download: the a.* file, skipping yt-dlp's partial and temporary files. */
async function outputFile(dir: string): Promise<string | undefined> {
  try {
    const names = await readdir(dir)
    const name = names.find((n) => /^a\./.test(n) && !/\.(part|ytdl|temp)$/.test(n))
    return name ? join(dir, name) : undefined
  } catch {
    return undefined
  }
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

  async function search(
    query: MatchQuery,
    signal: AbortSignal
  ): Promise<{ ok: true; candidates: MatchCandidate[] } | { ok: false; result: ProviderResult }> {
    return searchSlot(async () => {
      await sleep(JITTER_MIN_MS + Math.random() * (JITTER_MAX_MS - JITTER_MIN_MS))
      if (signal.aborted) return { ok: false, result: cancelled() }
      return searchCandidates(deps, query)
    })
  }

  async function download(ctx: ProviderContext, id: string): Promise<ProviderResult> {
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
      `https://music.youtube.com/watch?v=${id}`
    ]

    let child: ChildProcess
    try {
      child = deps.spawn(args)
    } catch (error) {
      return classify('', error)
    }

    return new Promise<ProviderResult>((resolve) => {
      let settled = false
      let stderr = ''
      let buffer = ''

      const finish = (result: ProviderResult): void => {
        if (settled) return
        settled = true
        ctx.signal.removeEventListener('abort', onAbort)
        resolve(result)
      }

      const onAbort = (): void => {
        child.kill('SIGTERM')
        finish(cancelled())
      }

      // yt-dlp prints one JSON object per line from the progress template.
      const handleLine = (raw: string): void => {
        const text = raw.trim().replace(/^download:/, '')
        if (!text.startsWith('{')) return
        let p: Record<string, unknown>
        try {
          p = JSON.parse(text)
        } catch {
          return
        }
        const received = Number(p.downloaded_bytes) || 0
        const total = Number(p.total_bytes ?? p.total_bytes_estimate) || undefined
        const speed = Number(p.speed) || undefined
        ctx.onProgress(received, total, speed)
      }

      if (ctx.signal.aborted) {
        child.kill('SIGTERM')
        finish(cancelled())
        return
      }
      ctx.signal.addEventListener('abort', onAbort, { once: true })

      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        buffer += chunk
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        lines.forEach(handleLine)
      })
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk: string) => {
        stderr += chunk
      })
      child.on('error', (error) => finish(classify(stderr, error)))
      child.on('close', (code) => {
        if (buffer) handleLine(buffer)
        buffer = ''
        if (settled) return
        if (code === 0) {
          void outputFile(ctx.tmpDir).then((file) => {
            if (file) finish({ ok: true, file, match: id })
            else
              finish({
                ok: false,
                kind: 'transient',
                message: 'yt-dlp finished without a file'
              })
          })
          return
        }
        const result = classify(stderr)
        // A video that is gone must not keep its cached match.
        if (result.ok === false && result.kind === 'no-match') ctx.state.match = undefined
        finish(result)
      })
    })
  }

  return {
    id: 'youtube',
    available: () => deps.available(),
    async fetch(ctx: ProviderContext): Promise<ProviderResult> {
      if (ctx.signal.aborted) return cancelled()

      let match = ctx.state.match
      if (!match) {
        ctx.onPhase('searching')
        for (const query of queries(ctx.track)) {
          const found = await search(query, ctx.signal)
          if (!found.ok) return found.result
          const picked = pick(ctx.track, found.candidates, deps.strictness())
          if (picked) {
            match = picked.id
            break
          }
          if (ctx.signal.aborted) return cancelled()
        }
        if (!match) return { ok: false, kind: 'no-match' }
      }
      return download(ctx, match)
    }
  }
}
