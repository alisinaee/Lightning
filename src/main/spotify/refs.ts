import { isSpotifyShortLink, parseSpotifyRef, type SpotifyRef } from '../../shared/spotify'
import { isAllowedSpotifyUrl, type FetchLike } from './fetchTypes'

const MAX_HOPS = 3

/**
 * The Spotify collection a pasted link points at. Web links and spotify: URIs are parsed as they
 * are. A spotify.link short link takes one HEAD per hop (redirects not followed by fetch), at
 * most 3 hops, each hop on the host allowlist, ending on open.spotify.com. Returns null when it
 * isn't a Spotify link or the chain doesn't end there.
 */
export async function resolveRef(
  text: string,
  fetch: FetchLike,
  signal?: AbortSignal
): Promise<SpotifyRef | { unsupported: string } | null> {
  const direct = parseSpotifyRef(text)
  if (direct) return direct
  if (!isSpotifyShortLink(text)) return null
  const value = text.trim()
  let current = /^https?:\/\//i.test(value) ? value : `https://${value}`
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    if (!isAllowedSpotifyUrl(current)) return null
    let res: Awaited<ReturnType<FetchLike>>
    try {
      res = await fetch(current, { method: 'HEAD', redirect: 'manual', signal })
    } catch {
      return null
    }
    const location = res.headers.get('location')
    if (res.status < 300 || res.status >= 400 || !location) return null
    let next: string
    try {
      next = new URL(location, current).toString()
    } catch {
      return null
    }
    if (!isAllowedSpotifyUrl(next)) return null
    if (new URL(next).hostname.toLowerCase() === 'open.spotify.com') return parseSpotifyRef(next)
    current = next
  }
  return null
}
