// Matching a Spotify track to YouTube search results. Pure: no Electron, no I/O.
// See docs/superpowers/plans/2026-12-02-spotify-downloader.md, Task 3.

import type { SpotifyTrackMeta } from '../../shared/spotify'

export interface MatchCandidate {
  id: string
  title: string
  channel?: string
  /** Seconds. */
  duration?: number
  fromSongs: boolean
  fromIsrc: boolean
}

export interface MatchQuery {
  url: string
  fromSongs: boolean
  fromIsrc: boolean
}

type Strictness = 'normal' | 'strict'

const FLOOR: Record<Strictness, number> = { normal: 60, strict: 75 }

// Letters that people type in several forms. Escapes keep the Arabic and Persian code points
// visible in the source, where they look alike.
const LETTERS: Record<string, string> = {
  ي: 'ی', // Arabic yeh -> Persian yeh
  ك: 'ک', // Arabic kaf -> Persian kaf
  ة: 'ه', // teh marbuta -> heh
  ۀ: 'ه', // heh with yeh above -> heh
  أ: 'ا', // alef with hamza above -> alef
  إ: 'ا', // alef with hamza below -> alef
  آ: 'ا', // alef with madda -> alef
  ё: 'е' // Cyrillic yo -> ye
}

const KEYWORDS = [
  'live',
  'remix',
  'cover',
  'karaoke',
  'instrumental',
  'sped up',
  'slowed',
  'nightcore',
  '8d',
  'reverb',
  'acoustic',
  'extended',
  '1 hour',
  'lyric video',
  'reaction',
  'mashup',
  'bass boosted',
  'ai generated',
  'ai cover',
  'ai version',
  'ai music'
].map((word) => normalize(word))

/** Lower case, unified Persian and Arabic letters and digits, no marks, words separated by spaces. */
export function normalize(s: string): string {
  let out = s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[يكةۀأإآё]/g, (ch) => LETTERS[ch])
  out = out
    .replace(/\u200c|\u0640|[\u064b-\u065f]/g, '') // ZWNJ, tatweel, Arabic diacritics
    .replace(/[۰-۹]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x06f0 + 48))
    .replace(/[٠-٩]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x0660 + 48))
  return out
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // Latin combining marks
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const EXTRA_SUFFIX =
  /\s+-\s+(.*\b(?:remaster(?:ed)?|remix|mix|live|edit|version|mono|stereo|demo|acoustic|instrumental|sped up|slowed)\b.*)$/i

/**
 * The title without its extras: bracketed parts and a trailing " - Remastered 2011" style suffix.
 * The core is what the candidates are matched on; the extras feed the keyword checks.
 */
export function splitTitle(title: string): { core: string; extras: string[] } {
  const extras: string[] = []
  let core = title.replace(/[([]([^)\]]*)[)\]]/g, (_all, inner: string) => {
    extras.push(inner.trim())
    return ' '
  })
  const suffix = EXTRA_SUFFIX.exec(core)
  if (suffix) {
    extras.push(suffix[1].trim())
    core = core.slice(0, suffix.index)
  }
  core = core.replace(/\s+/g, ' ').trim()
  return { core: core || title.trim(), extras: extras.filter(Boolean) }
}

/** Search URLs on YouTube Music: ISRC first (when known), then artist + title, then a video search. */
export function queries(track: SpotifyTrackMeta): MatchQuery[] {
  const { core } = splitTitle(track.title)
  const artists = track.artists.map((a) => a.trim()).filter(Boolean)
  const url = (q: string, songs: boolean): string =>
    `https://music.youtube.com/search?q=${encodeURIComponent(q)}${songs ? '#songs' : '#videos'}`
  const out: MatchQuery[] = []
  if (track.isrc) out.push({ url: url(track.isrc, true), fromSongs: true, fromIsrc: true })
  out.push({
    url: url(`${artists[0] ?? ''} ${core}`.trim(), true),
    fromSongs: true,
    fromIsrc: false
  })
  out.push({
    url: url(`${artists.join(' ')} ${core}`.trim(), false),
    fromSongs: false,
    fromIsrc: false
  })
  return out
}

const tokenList = (s: string): string[] => normalize(s).split(' ').filter(Boolean)

/** Words that describe the upload, not the song. Kept in the comparison when the Spotify title has them. */
const NOISE = new Set(
  [
    'official',
    'audio',
    'video',
    'music',
    'track',
    'lyric',
    'lyrics',
    'visualizer',
    'visualiser',
    'hd',
    'hq',
    '4k',
    'mv',
    'clip',
    'x',
    'ft',
    'feat',
    'featuring',
    'prod',
    'new',
    'full',
    'version'
  ].map((word) => normalize(word))
)

function editDistance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1
  let prev = Array.from({ length: b.length + 1 }, (_v, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = row
  }
  return prev[b.length]
}

/**
 * Equal, or for tokens of 5 letters or more: at most one edit per 5 letters, or a shared prefix of
 * 5. Persian transliterations vary (khooneye, khoone, khunye).
 */
function sameToken(a: string, b: string): boolean {
  if (a === b) return true
  const shorter = Math.min(a.length, b.length)
  if (shorter < 5) return false
  let prefix = 0
  while (prefix < shorter && a[prefix] === b[prefix]) prefix++
  if (prefix >= 5) return true
  const allowed = Math.floor(Math.max(a.length, b.length) / 5)
  return editDistance(a, b, allowed) <= allowed
}

interface TitleFit {
  /** Share of the Spotify core-title tokens found in the candidate, 0..1. */
  recall: number
  /** Candidate tokens that are neither the song, an artist name nor a noise word. */
  leftover: number
}

/**
 * How much of the Spotify title the candidate's title carries. The candidate's artist names and
 * noise words (official, video, x, ...) are taken out first, unless the Spotify title uses them
 * itself, so a longer upload title is not punished for naming the artists.
 */
export function titleFit(track: SpotifyTrackMeta, candidateTitle: string): TitleFit {
  const wanted = tokenList(splitTitle(track.title).core)
  if (wanted.length === 0) {
    return { recall: normalize(track.title) === normalize(candidateTitle) ? 1 : 0, leftover: 0 }
  }
  const own = new Set(wanted)
  const artistTokens = new Set(track.artists.flatMap((artist) => tokenList(artist)))
  const have = tokenList(candidateTitle).filter(
    (token) => own.has(token) || !(artistTokens.has(token) || NOISE.has(token))
  )
  const used = new Set<number>()
  let found = 0
  for (const token of wanted) {
    const at = have.findIndex((h, i) => !used.has(i) && sameToken(token, h))
    if (at >= 0) {
      used.add(at)
      found++
    }
  }
  return { recall: found / wanted.length, leftover: have.length - used.size }
}

/** Whole-word (token sequence) containment, so "sped up" matches "sped up" but not "speedup". */
function containsPhrase(text: string, phrase: string): boolean {
  return phrase !== '' && ` ${text} `.includes(` ${phrase} `)
}

export function isTopic(c: MatchCandidate): boolean {
  return /-\s*Topic$/i.test((c.channel ?? '').trim())
}

function channelName(c: MatchCandidate): string {
  return (c.channel ?? '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '')
}

const squash = (s: string): string => normalize(s).replace(/ /g, '')

/** The channel's name has one of the artists in it as whole words ("Koorosh and Arta"), or is spelled like one. */
function channelNamesArtist(track: SpotifyTrackMeta, c: MatchCandidate): boolean {
  const channel = channelName(c).trim()
  if (!channel) return false
  const text = normalize(channel)
  const name = squash(channel)
  return track.artists.some((artist) => {
    const wanted = normalize(artist)
    return wanted !== '' && (containsPhrase(text, wanted) || squash(artist) === name)
  })
}

/**
 * The artist's own channel: its name has an artist in it (or is spelled like one), or it is a VEVO
 * channel. A Topic channel is the label's, so it is not counted here.
 */
export function isArtistChannel(track: SpotifyTrackMeta, c: MatchCandidate): boolean {
  const channel = (c.channel ?? '').trim()
  if (!channel || isTopic(c)) return false
  if (/VEVO$/i.test(channel)) return true
  return channelNamesArtist(track, c)
}

const LYRICS_WORDS = ['lyrics', 'lyric'].map((w) => normalize(w))
/** More than this many words the title does not account for: a medley or a compilation. */
const LEFTOVER_LIMIT = 4

interface Scored {
  points: number
  rejected: boolean
  delta?: number
}

function compute(track: SpotifyTrackMeta, c: MatchCandidate): Scored {
  let points = 0
  let rejected = false
  const { recall, leftover } = titleFit(track, c.title)
  const named = !isTopic(c) && channelNamesArtist(track, c)
  let delta: number | undefined
  if (c.duration !== undefined) {
    delta = Math.abs(c.duration - track.durationMs / 1000)
    // An official video can start with an intro: up to 15 s off is fine on the artist's own
    // channel when the whole title is there.
    if (delta > 8 && !(delta <= 15 && named && recall === 1)) rejected = true
    // The intro case earns 12: alone with the full title and the artist's channel it passes (62).
    // 5 to 8 s off is a different master or a fade, common in re-uploads: also 12.
    else points += delta <= 2 ? 30 : delta <= 5 ? 20 : 12
  }

  points += Math.round(recall * 30)
  if (leftover > LEFTOVER_LIMIT) points -= 5

  // The artist on the channel (the main artist also on a Topic channel) is worth 20; an artist
  // only named in the title is worth 10, or 18 when the title is exactly artist and song.
  const [main, ...others] = track.artists.map((a) => normalize(a)).filter(Boolean)
  const channelText = normalize(channelName(c))
  const haystack = normalize(`${channelName(c)} ${c.title}`)
  if ((main && containsPhrase(channelText, main)) || isArtistChannel(track, c)) points += 20
  else if ([main, ...others].some((artist) => artist && containsPhrase(haystack, artist))) {
    // Exactly "Artist - Title" and nothing else, uploaded by someone else ("Farshad-Azat Mikham"
    // by a fan): nearly as good as the artist's channel (18, so the channel still wins a tie).
    // Without the artist an exact title is anyone's, so that earns nothing extra.
    points += recall === 1 && leftover === 0 ? 18 : 10
  }

  if (isTopic(c) || c.fromSongs) points += 10
  if (c.fromIsrc) points += 10

  const trackText = normalize(track.title)
  const candidateText = normalize(c.title)
  for (const keyword of KEYWORDS) {
    const inCandidate = containsPhrase(candidateText, keyword)
    const inTrack = containsPhrase(trackText, keyword)
    if (inCandidate && !inTrack) points -= 25
    else if (inTrack && !inCandidate) points -= 15
  }
  // A lyrics upload is the right recording, just not the best source: it loses to an official
  // audio, a Topic channel or the artist's own channel, but stays acceptable. On the artist's own
  // channel it is theirs and costs nothing. A "lyric video" is already penalised as a keyword
  // above. A "visualizer" is the official audio with a still image, so it costs nothing.
  const lyricsInCandidate = LYRICS_WORDS.some((w) => containsPhrase(candidateText, w))
  const lyricsInTrack = LYRICS_WORDS.some((w) => containsPhrase(trackText, w))
  if (
    lyricsInCandidate &&
    !lyricsInTrack &&
    !containsPhrase(candidateText, 'lyric video') &&
    !isArtistChannel(track, c)
  ) {
    points -= 10
  }
  return { points, rejected, delta }
}

/** A candidate's score for a track, or null when it is rejected (duration too far off). */
export function score(track: SpotifyTrackMeta, c: MatchCandidate): number | null {
  const scored = compute(track, c)
  return scored.rejected ? null : scored.points
}

/**
 * The best few candidates as one log line, for telling why a track found no match:
 * `"title" | channel | Δ12s | 59` (a rejected duration shows as `Δ66s rejected`).
 */
export function describeTop(
  track: SpotifyTrackMeta,
  candidates: MatchCandidate[],
  count = 3
): string {
  const rows = candidates.map((c) => ({ c, s: compute(track, c) }))
  rows.sort((a, b) => Number(a.s.rejected) - Number(b.s.rejected) || b.s.points - a.s.points)
  return rows
    .slice(0, count)
    .map(({ c, s }) => {
      const delta = s.delta === undefined ? 'Δ?' : `Δ${Math.round(s.delta)}s`
      return `"${c.title}" | ${c.channel ?? '?'} | ${delta}${s.rejected ? ' rejected' : ''} | ${s.points}`
    })
    .join(' ; ')
}

/** Words of an upload that is not the song itself, or not this take of it. */
const OTHER_TAKE = ['teaser', 'snippet', 'preview', 'trailer', 'mix', 'edit', 'rework', 'version']

/** How far a version may be from Spotify's length and still be taken as the same song (seconds). */
export function versionLimit(track: SpotifyTrackMeta): number {
  return Math.max(40, (track.durationMs / 1000) * 0.25)
}

/**
 * When no candidate passes: the same song in a version of another length (Spotify's radio edit
 * where only the full track is uploaded, or the other way round). Only on the artist's own channel
 * (or a Topic channel or with the main artist in the title), with the whole title and at most one
 * other word, no remix/live/cover word, and within `versionLimit`. The closest length wins.
 * Returns the candidate and how many seconds longer (+) or shorter (-) it is.
 */
export function pickOtherVersion(
  track: SpotifyTrackMeta,
  candidates: MatchCandidate[]
): { c: MatchCandidate; offset: number } | null {
  const wanted = track.durationMs / 1000
  if (!(wanted > 0)) return null
  const limit = versionLimit(track)
  const trackText = normalize(track.title)
  const main = normalize(track.artists[0] ?? '')
  let best: { c: MatchCandidate; offset: number; artistChannel: boolean } | null = null
  for (const c of candidates) {
    if (c.duration === undefined) continue
    const offset = c.duration - wanted
    if (Math.abs(offset) <= 8 || Math.abs(offset) > limit) continue
    const { recall, leftover } = titleFit(track, c.title)
    const artistChannel = isArtistChannel(track, c)
    // The artist's own upload often repeats the title in Persian or Arabic script.
    if (recall < 1 || leftover > (artistChannel ? LEFTOVER_LIMIT : 1)) continue
    const text = normalize(c.title)
    if (KEYWORDS.some((k) => containsPhrase(text, k) && !containsPhrase(trackText, k))) continue
    if (OTHER_TAKE.some((w) => containsPhrase(text, w) && !containsPhrase(trackText, w))) continue
    // A bracketed part that is more than "Official Video" or a featured artist names another take.
    const artistTokens = new Set(track.artists.flatMap((artist) => tokenList(artist)))
    const ownExtras = new Set(splitTitle(track.title).extras.flatMap((e) => tokenList(e)))
    const otherTake = splitTitle(c.title).extras.some((extra) =>
      tokenList(extra).some(
        (token) => !NOISE.has(token) && !artistTokens.has(token) && !ownExtras.has(token)
      )
    )
    if (otherTake) continue
    const own =
      artistChannel ||
      (isTopic(c) && main !== '' && containsPhrase(normalize(channelName(c)), main)) ||
      (main !== '' && containsPhrase(text, main))
    if (!own) continue
    // The artist's own upload first, then the closest length.
    const better =
      !best ||
      (artistChannel && !best.artistChannel) ||
      (artistChannel === best.artistChannel && Math.abs(offset) < Math.abs(best.offset))
    if (better) best = { c, offset: Math.round(offset), artistChannel }
  }
  return best ? { c: best.c, offset: best.offset } : null
}

/**
 * The best candidate at or above the floor (60 normal, 75 strict). Ties go to the shorter
 * duration difference, then to the Topic channel.
 */
export function pick(
  track: SpotifyTrackMeta,
  candidates: MatchCandidate[],
  strictness: Strictness
): MatchCandidate | null {
  const floor = FLOOR[strictness]
  let best: { c: MatchCandidate; s: number; delta: number; topic: boolean } | null = null
  for (const c of candidates) {
    const s = score(track, c)
    if (s === null || s < floor) continue
    const delta =
      c.duration === undefined ? Infinity : Math.abs(c.duration - track.durationMs / 1000)
    const topic = isTopic(c)
    const better =
      !best ||
      s > best.s ||
      (s === best.s && (delta < best.delta || (delta === best.delta && topic && !best.topic)))
    if (better) best = { c, s, delta, topic }
  }
  return best ? best.c : null
}
