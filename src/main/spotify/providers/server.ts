// The "Your server" provider: a server the person runs (or has the key to) that answers
//   GET {base}/v1/track?isrc=&spotifyId=&quality=hires|lossless   (Bearer key)  -> audio, or 404
//   GET {base}/v1/health                                                        -> { name, qualities }
// Lightning ships no URL (D1). Pure Node: the network call is injected.
//
// Rules: https, or http only to loopback and private addresses; redirects stay on the same origin;
// text and JSON bodies are not audio; the body is streamed to the temp folder with a 400 MB cap.
// What the file really is gets decided afterwards by verify.ts, never by what the server says.

import { createWriteStream } from 'node:fs'
import { rename } from 'node:fs/promises'
import { isIP } from 'node:net'
import { join } from 'node:path'
import type { SpotifyServerTestResult } from '../../../shared/spotify'
import type { AudioProvider, ProviderContext, ProviderResult } from './types'

export const SERVER_MAX_BYTES = 400 * 1024 * 1024
const MAX_HOPS = 3
const HEADERS_TIMEOUT_MS = 30_000
const IDLE_TIMEOUT_MS = 30_000
const PROGRESS_EVERY_MS = 150
const HEALTH_MAX_BYTES = 64 * 1024

export type ServerFetch = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal; redirect: 'manual' }
) => Promise<Response>

export interface ServerProviderDeps {
  baseUrl: () => string
  /** The key, when one is stored. */
  key: () => Promise<string | undefined>
  fetch: ServerFetch
  log?: (level: 'info' | 'warn', message: string, data?: unknown) => void
}

function isPrivateV4(host: string): boolean {
  const [a, b] = host.split('.').map(Number)
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

/** 127/8, ::1 and localhost; 10/8, 172.16/12, 192.168/16; fc00::/7 (and IPv4-mapped forms). */
export function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const kind = isIP(host)
  if (kind === 4) return isPrivateV4(host)
  if (kind === 6) {
    if (host === '::1') return true
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host)
    if (mapped) return isPrivateV4(mapped[1])
    const first = parseInt(host.split(':')[0], 16)
    return Number.isFinite(first) && (first & 0xfe00) === 0xfc00
  }
  return false
}

/** The server's base as a URL (no query or hash, no trailing slash), or null when not allowed. */
export function serverBase(value: string): URL | null {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return null
  }
  if (url.username || url.password) return null
  if (url.protocol === 'http:' && !isLocalOrPrivateHost(url.hostname)) return null
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  url.search = ''
  url.hash = ''
  url.pathname = url.pathname.replace(/\/+$/, '')
  return url
}

const endpoint = (base: URL, path: string, params?: Record<string, string>): URL => {
  const url = new URL(base.toString())
  url.pathname = `${base.pathname.replace(/\/+$/, '')}${path}`
  for (const [key, value] of Object.entries(params ?? {}))
    if (value) url.searchParams.set(key, value)
  return url
}

type Answer =
  | { ok: true; res: Response }
  | { ok: false; kind: 'redirect' | 'timeout' | 'network'; message: string }

/** One GET that follows redirects itself, only within the base's origin. */
async function get(
  deps: Pick<ServerProviderDeps, 'fetch'>,
  base: URL,
  url: URL,
  key: string | undefined,
  signal: AbortSignal,
  accept: string
): Promise<Answer> {
  const headers: Record<string, string> = { accept }
  if (key) headers.authorization = `Bearer ${key}`
  let target = url
  for (let hop = 0; ; hop++) {
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), HEADERS_TIMEOUT_MS)
    const both = AbortSignal.any([signal, timeout.signal])
    let res: Response
    try {
      res = await deps.fetch(target.toString(), { headers, signal: both, redirect: 'manual' })
    } catch (error) {
      if (signal.aborted) return { ok: false, kind: 'network', message: 'Cancelled' }
      return {
        ok: false,
        kind: timeout.signal.aborted ? 'timeout' : 'network',
        message: error instanceof Error ? error.message : String(error)
      }
    } finally {
      clearTimeout(timer)
    }
    const location = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => undefined)
      let next: URL
      try {
        next = new URL(location, target)
      } catch {
        return { ok: false, kind: 'redirect', message: 'Bad redirect' }
      }
      // The same origin only: the key must never follow a redirect to another host.
      if (next.origin !== base.origin || hop >= MAX_HOPS) {
        return { ok: false, kind: 'redirect', message: `Redirect to ${next.host} refused` }
      }
      target = next
      continue
    }
    return { ok: true, res }
  }
}

const NOT_AUDIO = /^(?:text\/|application\/(?:json|xml|xhtml\+xml|javascript))/i

/** The extension for a body's first bytes, or null when they are not audio Lightning accepts. */
export function sniffExtension(head: Uint8Array): string | null {
  const text = (a: number, b: number): string => String.fromCharCode(...head.slice(a, b))
  if (head.length < 4) return null
  if (text(0, 4) === 'fLaC') return '.flac'
  if (text(0, 4) === 'OggS') return '.ogg'
  if (text(0, 3) === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) return '.mp3'
  if (head.length >= 8 && text(4, 8) === 'ftyp') return '.m4a'
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return '.webm'
  return null
}

const classify = (status: number): ProviderResult | null => {
  if (status === 404 || status === 204 || status === 410) return { ok: false, kind: 'no-match' }
  if (status === 401 || status === 403) {
    return { ok: false, kind: 'fatal', message: 'Check the server key' }
  }
  if (status === 429 || status >= 500) {
    return { ok: false, kind: 'transient', message: `The server answered ${status}` }
  }
  if (status < 200 || status > 299) return { ok: false, kind: 'unavailable' }
  return null
}

/** Streams the body to `<tmpDir>/a<ext>`: first bytes sniffed, size capped, idle time limited. */
async function download(res: Response, ctx: ProviderContext): Promise<ProviderResult> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > SERVER_MAX_BYTES) {
    await res.body?.cancel().catch(() => undefined)
    return { ok: false, kind: 'unavailable' }
  }
  if (!res.body) return { ok: false, kind: 'unavailable' }
  const reader = res.body.getReader()
  const partial = join(ctx.tmpDir, 'a.part')
  let out: ReturnType<typeof createWriteStream> | undefined
  let ext: string | null = null
  let received = 0
  let lastReport = 0
  const startedAt = Date.now()
  const idle = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => idle.abort(), IDLE_TIMEOUT_MS)
  }
  const onAbort = (): void => void reader.cancel().catch(() => undefined)
  ctx.signal.addEventListener('abort', onAbort, { once: true })
  idle.signal.addEventListener('abort', onAbort, { once: true })
  try {
    arm()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      arm()
      if (!out) {
        ext = sniffExtension(value)
        // HTML, JSON or anything else that is not audio, whatever its Content-Type says.
        if (!ext) {
          await reader.cancel().catch(() => undefined)
          return { ok: false, kind: 'unavailable' }
        }
        out = createWriteStream(partial)
      }
      received += value.byteLength
      if (received > SERVER_MAX_BYTES) {
        await reader.cancel().catch(() => undefined)
        out.destroy()
        return { ok: false, kind: 'unavailable' }
      }
      const sink = out
      await new Promise<void>((resolve, reject) =>
        sink.write(value, (error) => (error ? reject(error) : resolve()))
      )
      const now = Date.now()
      if (now - lastReport >= PROGRESS_EVERY_MS) {
        lastReport = now
        const seconds = Math.max(0.001, (now - startedAt) / 1000)
        ctx.onProgress(
          received,
          Number.isFinite(declared) && declared > 0 ? declared : undefined,
          received / seconds
        )
      }
    }
  } catch (error) {
    out?.destroy()
    if (ctx.signal.aborted) return { ok: false, kind: 'transient', message: 'Cancelled' }
    return {
      ok: false,
      kind: 'transient',
      message: idle.signal.aborted
        ? 'The server stopped sending'
        : error instanceof Error
          ? error.message
          : String(error)
    }
  } finally {
    clearTimeout(timer)
    ctx.signal.removeEventListener('abort', onAbort)
    idle.signal.removeEventListener('abort', onAbort)
  }
  if (ctx.signal.aborted) {
    out?.destroy()
    return { ok: false, kind: 'transient', message: 'Cancelled' }
  }
  if (idle.signal.aborted) {
    out?.destroy()
    return { ok: false, kind: 'transient', message: 'The server stopped sending' }
  }
  if (!out || !ext) return { ok: false, kind: 'unavailable' }
  const stream = out
  await new Promise<void>((resolve, reject) => {
    stream.once('error', reject)
    stream.end(resolve)
  })
  const file = join(ctx.tmpDir, `a${ext}`)
  await rename(partial, file)
  ctx.onProgress(received, received, 0)
  return { ok: true, file }
}

/** The ladder: Hi-Res first, then plain lossless; whatever comes back is verified afterwards. */
const LADDER = ['hires', 'lossless'] as const

export function createServerProvider(deps: ServerProviderDeps): AudioProvider {
  return {
    id: 'server',
    available: async () => serverBase(deps.baseUrl()) !== null,
    async fetch(ctx: ProviderContext): Promise<ProviderResult> {
      const base = serverBase(deps.baseUrl())
      if (!base) return { ok: false, kind: 'unavailable' }
      const { isrc, id } = ctx.track
      if (!isrc && !id) return { ok: false, kind: 'no-match' }
      const key = await deps.key()
      ctx.onPhase('searching')
      for (const quality of LADDER) {
        if (ctx.signal.aborted) return { ok: false, kind: 'transient', message: 'Cancelled' }
        const url = endpoint(base, '/v1/track', {
          isrc: isrc ?? '',
          spotifyId: id,
          quality
        })
        const answer = await get(deps, base, url, key, ctx.signal, 'audio/*')
        if (!answer.ok) {
          deps.log?.('warn', 'server request failed', { kind: answer.kind })
          if (answer.kind === 'redirect') return { ok: false, kind: 'unavailable' }
          return { ok: false, kind: 'transient', message: answer.message }
        }
        const { res } = answer
        const failure = classify(res.status)
        if (failure) {
          await res.body?.cancel().catch(() => undefined)
          // This quality is not on offer: try the next one down.
          if (failure.ok === false && failure.kind === 'no-match') continue
          return failure
        }
        if (NOT_AUDIO.test(res.headers.get('content-type') ?? '')) {
          await res.body?.cancel().catch(() => undefined)
          return { ok: false, kind: 'unavailable' }
        }
        ctx.onPhase('downloading')
        return download(res, ctx)
      }
      return { ok: false, kind: 'no-match' }
    }
  }
}

/** The connection test: reads /v1/health for the server's name and the qualities it offers. */
export async function testServer(
  deps: Pick<ServerProviderDeps, 'fetch'> & { baseUrl: string; key?: string },
  now: () => number = Date.now
): Promise<SpotifyServerTestResult> {
  const started = now()
  const done = (result: Omit<SpotifyServerTestResult, 'ms'>): SpotifyServerTestResult => ({
    ...result,
    ms: now() - started
  })
  const base = serverBase(deps.baseUrl)
  if (!base) return done({ ok: false, problem: 'url' })
  const answer = await get(
    deps,
    base,
    endpoint(base, '/v1/health'),
    deps.key,
    AbortSignal.timeout(15_000),
    'application/json'
  )
  if (!answer.ok) return done({ ok: false, problem: 'network' })
  const { res } = answer
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => undefined)
    return done({ ok: false, problem: 'key' })
  }
  if (res.status < 200 || res.status > 299) {
    await res.body?.cancel().catch(() => undefined)
    return done({ ok: false, problem: 'network' })
  }
  try {
    const declared = Number(res.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > HEALTH_MAX_BYTES) throw new Error('too large')
    const body = (await res.text()).slice(0, HEALTH_MAX_BYTES)
    const data: unknown = JSON.parse(body)
    const name = (data as { name?: unknown })?.name
    const list = (data as { qualities?: unknown })?.qualities
    if (typeof name !== 'string' || !Array.isArray(list)) throw new Error('bad reply')
    const qualities = list
      .filter((q): q is string => typeof q === 'string' && q.length > 0 && q.length <= 24)
      .slice(0, 8)
    return done({ ok: true, name: name.slice(0, 80), qualities })
  } catch {
    return done({ ok: false, problem: 'reply' })
  }
}
