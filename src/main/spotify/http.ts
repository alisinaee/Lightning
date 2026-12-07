import { relayFetch } from '../network/relayClients'
import {
  isAllowedSpotifyUrl,
  type BytesGetter,
  type FetchInit,
  type FetchLike,
  type FetchResponse
} from './fetchTypes'
import { SpotifyMetaError } from './metadata'

export type { FetchLike } from './fetchTypes'

const TIMEOUT_MS = 20_000
const MAX_HOPS = 5

function refuse(url: string): never {
  throw new SpotifyMetaError('network', `blocked host: ${safeHost(url)}`)
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return 'invalid url'
  }
}

/**
 * A fetch that only talks to Spotify hosts over HTTPS, gives up after 20 s, and follows redirects
 * itself so every hop is checked against the allowlist. The 20 s covers the body too.
 */
export function createSpotifyFetch(): FetchLike {
  return async (url: string, init: FetchInit = {}): Promise<FetchResponse> => {
    if (!isAllowedSpotifyUrl(url)) refuse(url)
    const controller = new AbortController()
    const onAbort = (): void => controller.abort(init.signal?.reason)
    if (init.signal?.aborted) onAbort()
    else init.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(new Error('timeout')), TIMEOUT_MS)
    const done = (): void => {
      clearTimeout(timer)
      init.signal?.removeEventListener('abort', onAbort)
    }
    try {
      let target = url
      const manual = init.redirect === 'manual'
      for (let hop = 0; ; hop++) {
        const res = await relayFetch(target, {
          method: init.method,
          headers: init.headers,
          body: init.body,
          signal: controller.signal,
          redirect: 'manual'
        })
        const location = res.headers.get('location')
        if (!manual && res.status >= 300 && res.status < 400 && location) {
          if (hop >= MAX_HOPS) throw new SpotifyMetaError('network', 'too many redirects')
          const next = new URL(location, target).toString()
          if (!isAllowedSpotifyUrl(next)) refuse(next)
          target = next
          continue
        }
        return {
          status: res.status,
          headers: res.headers,
          text: () => res.text().finally(done),
          arrayBuffer: () => res.arrayBuffer().finally(done)
        }
      }
    } catch (error) {
      done()
      if (error instanceof SpotifyMetaError) throw error
      if (init.signal?.aborted) throw error
      throw new SpotifyMetaError('network', error instanceof Error ? error.message : String(error))
    }
  }
}

/** A cover or other small file. Throws when the host is not allowed, the status is not 2xx or the body is over `maxBytes`. */
export const getBytes: BytesGetter = async (url, { maxBytes, signal }) => {
  if (!isAllowedSpotifyUrl(url)) refuse(url)
  const controller = new AbortController()
  const onAbort = (): void => controller.abort(signal?.reason)
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(new Error('timeout')), TIMEOUT_MS)
  try {
    const res = await relayFetch(url, { signal: controller.signal, redirect: 'error' })
    if (res.status < 200 || res.status > 299) throw new Error(`HTTP ${res.status}`)
    const declared = Number(res.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) throw new Error('too large')
    if (!res.body) throw new Error('no body')
    const chunks: Uint8Array[] = []
    let size = 0
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        controller.abort()
        throw new Error('too large')
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}
