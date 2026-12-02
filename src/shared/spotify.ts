// Spotify section: shared types and link parsing. See docs/superpowers/plans/2026-12-02-spotify-downloader.md.

export type SpotifyKind = 'track' | 'album' | 'playlist'
export interface SpotifyRef {
  kind: SpotifyKind
  /** Base62, 22 characters. */
  id: string
}

export type SpotifyUnavailable = 'local' | 'episode' | 'removed' | 'region'

export interface SpotifyTrackMeta {
  /** '' for local files. */
  id: string
  isrc?: string
  title: string
  /** artists[0] is the main artist. */
  artists: string[]
  album: string
  albumArtist?: string
  trackNumber?: number
  discNumber?: number
  durationMs: number
  explicit?: boolean
  /** 'YYYY' | 'YYYY-MM' | 'YYYY-MM-DD' */
  releaseDate?: string
  /** The largest image, on an allowed host only. */
  coverUrl?: string
  unavailable?: SpotifyUnavailable
}

export type SpotifyMetaSource = 'api' | 'webplayer' | 'embed'

export interface SpotifyCollectionMeta {
  ref: SpotifyRef
  title: string
  owner?: string
  coverUrl?: string
  /** What Spotify reports. */
  total: number
  /** What was read. */
  tracks: SpotifyTrackMeta[]
  source: SpotifyMetaSource
  partial: boolean
}

/** The collection without its tracks: what the probe-done event carries. */
export type SpotifyCollectionHead = Omit<SpotifyCollectionMeta, 'tracks'> & { read: number }

export type SpotifyMetaErrorCode =
  'not-found' | 'private' | 'unsupported-kind' | 'schema' | 'rate-limited' | 'network' | 'bad-key'

export interface SpotifyProbeProgress {
  probeId: string
  loaded: number
  total: number
  title?: string
}

export type SpotifyProbeResult =
  | { probeId: string; ok: true; head: SpotifyCollectionHead; inLibrary: number[] }
  | { probeId: string; ok: false; code: SpotifyMetaErrorCode; message?: string }

export type SpotifyProviderId = 'youtube' | 'soundcloud' | 'server' | 'tool' | 'library'

export type SpotifyTrackStatus =
  | 'queued'
  | 'searching'
  | 'downloading'
  | 'tagging'
  | 'done'
  | 'skipped'
  | 'no-match'
  | 'no-lossless'
  | 'failed'

export const SPOTIFY_TRACK_STATUSES: readonly SpotifyTrackStatus[] = [
  'queued',
  'searching',
  'downloading',
  'tagging',
  'done',
  'skipped',
  'no-match',
  'no-lossless',
  'failed'
]

/** Compact on purpose: 5,000 of these live in memory and on disk. */
export interface SpotifyTrackState {
  /** Index into the collection's tracks. */
  i: number
  s: SpotifyTrackStatus
  p?: SpotifyProviderId
  /** Quality badge, e.g. 'OPUS 141k', 'FLAC 24/96'; just 'FLAC' for a lossy source in a lossless
   * container. */
  q?: string
  /** True only for a genuinely lossless file (never for `fake`). */
  lossless?: boolean
  /** Bit depth and sample rate (Hz) of a lossless file, as ffmpeg reads them. */
  bits?: number
  rate?: number
  /** A lossless container whose audio has no energy above 16 kHz: a lossy source. */
  fake?: boolean
  /** Why the file is not what was asked for, e.g. a lossy source kept as it is (English source
   * string, translated in the renderer). */
  note?: string
  /** A rule for this track alone: 'fastest' is "download these lossy". */
  rule?: SpotifyQualityRule
  /** Final path, relative to the job's dir. */
  file?: string
  bytes?: number
  /** 0–100 while downloading. */
  pct?: number
  speed?: number
  /** An English source string (translated in the renderer) or the tool's own words. */
  err?: string
  tries?: number
  /** The chosen YouTube video id, cached for retries. */
  match?: string
  /** The cached match is another version of the song: seconds longer (+) or shorter (-). */
  matchOffset?: number
  /** The finished file is another version of the song: seconds longer (+) or shorter (-). */
  alt?: number
  /** A link the user gave this track (YouTube, SoundCloud or any page yt-dlp reads): used instead
   * of searching. Kept across retries. */
  src?: string
  /** Index of the same track earlier in this collection. */
  dupOf?: number
}

export type SpotifyJobStatus =
  'queued' | 'running' | 'paused' | 'held' | 'completed' | 'error' | 'cancelled'

export type SpotifyHold = 'youtube-signin' | 'offline' | 'disk-full' | 'engine'

export type SpotifyCounts = Record<SpotifyTrackStatus, number>

export interface SpotifyJobSummary {
  id: string
  ref: SpotifyRef
  title: string
  owner?: string
  coverUrl?: string
  /** Absolute job folder. */
  dir: string
  status: SpotifyJobStatus
  counts: SpotifyCounts
  /** Selected tracks. */
  total: number
  bytes: number
  speed: number
  eta?: number
  partial: boolean
  metaSource: SpotifyMetaSource
  createdAt: number
  finishedAt?: number
  error?: string
}

export interface SpotifyTrackPatch {
  jobId: string
  states: SpotifyTrackState[]
}

export interface SpotifyWatchResult {
  tracks: SpotifyTrackMeta[]
  states: SpotifyTrackState[]
}

export interface SpotifyStartRequest {
  probeId: string
  selected: number[] | 'all'
  dir?: string
  /** This job's format. Omitted: the options' container. */
  container?: SpotifyJobContainer
  /** Only for 'mp3'. Omitted: the options' bitrate. */
  mp3Bitrate?: SpotifyMp3Bitrate
  /** Omitted: the options' quality rule. */
  qualityRule?: SpotifyQualityRule
}

/** Answer of the duplicate check: indexes into the probed collection's tracks. */
export interface SpotifyExistingResult {
  /** In the Spotify library (and the file still exists). */
  inLibrary: number[]
  /** The expected file is already in the folder this job would use. */
  inFolder: number[]
}

/** Where a YouTube sign-in problem stands: the browser extension is asked for fresh cookies, or the
 * person has to give Lightning a sign-in. */
export type SpotifySignIn = 'asking-browser' | 'needs-user'

/** Pushed to the window when the sign-in situation changes. */
export interface SpotifySignInEvent {
  signIn?: SpotifySignIn
  /** A fresh sign-in arrived and was saved: test the source again. */
  arrived?: boolean
}

/** What the add dialog's Test button learns about the download source. */
export interface SpotifyTestResult {
  provider: SpotifyProviderId
  ok: boolean
  problem?: 'signin' | 'network' | 'no-match' | 'engine'
  message?: string
  /** The track the test used. */
  track?: { index: number; title: string; artists: string[] }
  match?: { title: string; channel?: string; deltaSec: number; score: number; topic: boolean }
  formats?: { opusKbps?: number; aacKbps?: number; premium: boolean }
  /** With problem 'signin': Lightning is asking the browser extension for a fresh sign-in, or the
   * person has to fix it. */
  signIn?: SpotifySignIn
  /** 'm4a' when 256 kb/s AAC (Premium) is on offer, else 'auto' (Opus). */
  suggested: 'auto' | 'm4a'
  ms: number
}

export type SpotifyMp3Bitrate = 320 | 256 | 192 | 128
export const SPOTIFY_MP3_BITRATES: readonly SpotifyMp3Bitrate[] = [320, 256, 192, 128]

/** 'flac' and 'alac' only apply to a lossless source; a lossy one is kept as it is (D9: lossy is
 * never made into "lossless"). */
export type SpotifyContainer = 'auto' | 'opus' | 'm4a' | 'mp3' | 'flac' | 'alac'
/** What one job can ask for. */
export type SpotifyJobContainer = 'auto' | 'm4a' | 'mp3' | 'flac' | 'alac'
/** Per job: 'fastest' takes the first source that works, 'best' tries every enabled source and
 * keeps the highest quality, 'lossless-only' accepts only lossless files. */
export type SpotifyQualityRule = 'best' | 'lossless-only' | 'fastest'
export const SPOTIFY_QUALITY_RULES: readonly SpotifyQualityRule[] = [
  'fastest',
  'best',
  'lossless-only'
]
/** 'keep' leaves a hi-res file as it is; '16-44' makes it 16-bit / 44.1 kHz. */
export type SpotifyHiresMode = 'keep' | '16-44'

/** Sources that can give a lossless file. YouTube and SoundCloud never can. */
export const LOSSLESS_CAPABLE_PROVIDERS: readonly SpotifyProviderId[] = [
  'server',
  'tool',
  'library'
]

/** More than CD quality: deeper than 16 bits, or above 48 kHz. */
export function isHiRes(bits: number | undefined, rate: number | undefined): boolean {
  return (bits ?? 16) > 16 || (rate ?? 44100) > 48000
}
export type SpotifyNamePattern = '{artist} - {title}' | '{n} - {artist} - {title}' | '{title}'

export interface SpotifyProviderSlot {
  id: SpotifyProviderId
  enabled: boolean
}

export interface SpotifyOptions {
  /** '' = <Downloads>/Spotify */
  folder: string
  providerOrder: SpotifyProviderSlot[]
  container: SpotifyContainer
  /** Bitrate when the container is 'mp3'. */
  mp3Bitrate: SpotifyMp3Bitrate
  namePattern: SpotifyNamePattern
  /** A single track never gets a folder. */
  folderPerCollection: boolean
  embedCover: boolean
  lyrics: 'off' | 'lrc' | 'embed'
  writeM3u: boolean
  dedupe: 'copy' | 'skip' | 'download'
  concurrency: 1 | 2 | 3 | 4
  matchStrictness: 'normal' | 'strict'
  notifyOnFinish: boolean
  spotifyApp: { clientId: string; hasSecret: boolean }
  server: { baseUrl: string; hasSecret: boolean }
  /** `expects`: file extensions the tool is meant to write (empty: any audio file). */
  tool: { path: string; args: string[]; expects: string[]; presetName: string }
  /** Folders of music the person owns, searched before anything is downloaded. */
  libraryFolders: string[]
  qualityRule: SpotifyQualityRule
  hiresMode: SpotifyHiresMode
}

/** A tool preset the person brings: a JSON file with these fields. Lightning ships none. */
export interface SpotifyToolPreset {
  name: string
  args: string[]
  expects: string[]
}

/** What the Test button on "Your server" learns from its /v1/health. */
export interface SpotifyServerTestResult {
  ok: boolean
  problem?: 'url' | 'key' | 'network' | 'reply'
  name?: string
  qualities?: string[]
  ms: number
}

export type SpotifyPresetImport =
  { ok: true; preset: SpotifyToolPreset } | { ok: false; error: string }

/** How many music files the library index holds, and whether a scan is running. */
export interface SpotifyLibraryStatus {
  indexed: number
  scanning: boolean
}

export const DEFAULT_SPOTIFY_OPTIONS: SpotifyOptions = {
  folder: '',
  providerOrder: [
    { id: 'youtube', enabled: true },
    { id: 'soundcloud', enabled: true },
    { id: 'server', enabled: false },
    { id: 'tool', enabled: false },
    { id: 'library', enabled: false }
  ],
  container: 'auto',
  mp3Bitrate: 320,
  namePattern: '{artist} - {title}',
  folderPerCollection: true,
  embedCover: true,
  lyrics: 'off',
  writeM3u: true,
  dedupe: 'skip',
  concurrency: 3,
  matchStrictness: 'normal',
  notifyOnFinish: true,
  spotifyApp: { clientId: '', hasSecret: false },
  server: { baseUrl: '', hasSecret: false },
  tool: { path: '', args: ['{spotifyUrl}', '{outDir}'], expects: [], presetName: '' },
  libraryFolders: [],
  qualityRule: 'fastest',
  hiresMode: 'keep'
}

export interface SpotifyStatus {
  ytDlp: boolean
  ffmpeg: boolean
  webplayer: 'ok' | 'broken' | 'untested'
  api: 'none' | 'ok' | 'bad-key'
  hold: SpotifyHold | null
  /** With hold 'youtube-signin': what is being done about it. */
  signIn?: SpotifySignIn
}

// ---- Links ----

const ID = /^[A-Za-z0-9]{22}$/
const KINDS: readonly SpotifyKind[] = ['track', 'album', 'playlist']
const UNSUPPORTED = new Set(['artist', 'show', 'episode', 'user', 'collection', 'genre', 'search'])
const WEB_HOSTS = new Set(['open.spotify.com', 'play.spotify.com'])

function refFrom(kind: string, id: string): SpotifyRef | { unsupported: string } | null {
  const k = kind.toLowerCase()
  if (UNSUPPORTED.has(k)) return { unsupported: k }
  if (!(KINDS as readonly string[]).includes(k)) return null
  return ID.test(id) ? { kind: k as SpotifyKind, id } : null
}

/**
 * A Spotify track, album or playlist in `text`: an open.spotify.com or play.spotify.com link
 * (with or without intl-xx, query or hash) or a spotify: URI. Artist, show, episode, user and
 * Liked Songs links come back as `{ unsupported }`. spotify.link short links are resolved in main.
 */
export function parseSpotifyRef(text: string): SpotifyRef | { unsupported: string } | null {
  if (!text || typeof text !== 'string') return null
  const value = text.trim()
  const userPlaylist = /^spotify:user:[^:]+:playlist:([A-Za-z0-9]+)/i.exec(value)
  if (userPlaylist) return refFrom('playlist', userPlaylist[1])
  const uri = /^spotify:(?:\/\/)?([a-z]+)[:/]([A-Za-z0-9]+)/i.exec(value)
  if (uri) return refFrom(uri[1], uri[2])
  if (/^spotify:(?:\/\/)?(?:user:[^:]+:)?collection\b/i.test(value))
    return { unsupported: 'collection' }
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (!WEB_HOSTS.has(url.hostname.toLowerCase())) return null
  const parts = url.pathname.split('/').filter(Boolean)
  if (parts[0] && /^intl-[a-z]{2}(?:-[a-z]{2})?$/i.test(parts[0])) parts.shift()
  if (parts[0] === 'embed') parts.shift()
  if (parts.length === 0) return null
  if (parts[0] === 'collection') return { unsupported: 'collection' }
  if (parts[0] === 'user' && parts[2] === 'playlist' && parts[3])
    return refFrom('playlist', parts[3])
  if (parts.length < 2) return UNSUPPORTED.has(parts[0]) ? { unsupported: parts[0] } : null
  return refFrom(parts[0], parts[1])
}

/** A link Lightning treats as Spotify: a web link, a spotify: URI, or a spotify.link short link. */
export function isSpotifyUrl(text: string): boolean {
  if (!text || typeof text !== 'string') return false
  if (isSpotifyShortLink(text)) return true
  const ref = parseSpotifyRef(text)
  return ref !== null && !('unsupported' in ref)
}

/** A spotify.link short link (resolved in main with a HEAD request). */
export function isSpotifyShortLink(text: string): boolean {
  try {
    const value = text.trim()
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`)
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      /^(?:spotify\.link|spotify\.app\.link)$/i.test(url.hostname) &&
      url.pathname.length > 1
    )
  } catch {
    return false
  }
}

/** Spotify links in copied text, for the clipboard: at most 50, de-duplicated by kind and id. */
export function spotifyLinksIn(text: string): string[] {
  if (!text || typeof text !== 'string' || text.length > 65_536) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const word of text.split(/[\s<>"']+/)) {
    if (!word) continue
    if (isSpotifyShortLink(word)) {
      if (!seen.has(word)) {
        seen.add(word)
        out.push(word)
      }
    } else {
      const ref = parseSpotifyRef(word)
      if (!ref || 'unsupported' in ref) continue
      const key = `${ref.kind}:${ref.id}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(word)
    }
    if (out.length >= 50) break
  }
  return out
}

export function canonicalSpotifyUrl(ref: SpotifyRef): string {
  return `https://open.spotify.com/${ref.kind}/${ref.id}`
}

// ---- Jobs ----

export function emptyCounts(): SpotifyCounts {
  return {
    queued: 0,
    searching: 0,
    downloading: 0,
    tagging: 0,
    done: 0,
    skipped: 0,
    'no-match': 0,
    'no-lossless': 0,
    failed: 0
  }
}

export function isActiveSpotifyJob(job: SpotifyJobSummary): boolean {
  return job.status === 'queued' || job.status === 'running' || job.status === 'held'
}

export function isFinishedSpotifyJob(job: SpotifyJobSummary): boolean {
  return job.status === 'completed'
}

export function isFailedSpotifyJob(job: SpotifyJobSummary): boolean {
  return job.status === 'error' || job.counts.failed > 0
}

export function needsAttention(job: SpotifyJobSummary): boolean {
  return job.counts['no-match'] + job.counts['no-lossless'] + job.counts.skipped > 0
}

/** Hosts cover art may come from (also in the renderer's CSP img-src). */
export function isSpotifyImageHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'i.scdn.co' || host === 'mosaic.scdn.co' || host.endsWith('.spotifycdn.com')
}
