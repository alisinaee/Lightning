// Electron-free types and the host allowlist for everything Lightning fetches from Spotify.
// Kept apart from http.ts so metadata, refs and covers can run (and be tested) in plain Node.

export interface FetchInit {
  method?: string
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
  redirect?: 'follow' | 'manual'
}

export interface FetchResponse {
  status: number
  headers: { get(name: string): string | null }
  text(): Promise<string>
  arrayBuffer(): Promise<ArrayBuffer>
}

/** The slice of `fetch` the Spotify code needs. Tests inject a fake; main injects net.fetch. */
export type FetchLike = (url: string, init?: FetchInit) => Promise<FetchResponse>

/** Reads at most `maxBytes` of a body, or throws. */
export type BytesGetter = (
  url: string,
  opts: { maxBytes: number; signal?: AbortSignal }
) => Promise<Uint8Array>

const ALLOWED_HOSTS = new Set([
  'open.spotify.com',
  'api.spotify.com',
  'accounts.spotify.com',
  'api-partner.spotify.com',
  'spclient.wg.spotify.com',
  'i.scdn.co',
  'mosaic.scdn.co',
  'spotify.link',
  'spotify.app.link',
  // The YouTube search that finds a track's video (POST /youtubei/v1/search only, see ytSearch.ts).
  'www.youtube.com',
  'music.youtube.com'
])

/** Hosts Lightning may talk to for Spotify and its YouTube search. HTTPS only. */
export function isAllowedSpotifyHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return ALLOWED_HOSTS.has(host) || host.endsWith('.spotifycdn.com')
}

export function isAllowedSpotifyUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && isAllowedSpotifyHost(u.hostname)
  } catch {
    return false
  }
}
