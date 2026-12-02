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
  'bass boosted'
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

function tokens(s: string): Set<string> {
  return new Set(normalize(s).split(' ').filter(Boolean))
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0
  let shared = 0
  for (const token of a) if (b.has(token)) shared++
  return shared / (a.size + b.size - shared)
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

/** The artist's own channel: named like one of the artists (case and spaces ignored), or a VEVO channel. */
export function isArtistChannel(track: SpotifyTrackMeta, c: MatchCandidate): boolean {
  const channel = (c.channel ?? '').trim()
  if (!channel || isTopic(c)) return false
  if (/VEVO$/i.test(channel)) return true
  const name = squash(channel)
  return name !== '' && track.artists.some((artist) => squash(artist) === name)
}

const LYRICS_WORDS = ['lyrics', 'lyric', 'visualizer', 'visualiser'].map((w) => normalize(w))

/** A candidate's score for a track, or null when it is rejected (duration more than 8 s off). */
export function score(track: SpotifyTrackMeta, c: MatchCandidate): number | null {
  let points = 0
  if (c.duration !== undefined) {
    const delta = Math.abs(c.duration - track.durationMs / 1000)
    if (delta > 8) return null
    points += delta <= 2 ? 30 : delta <= 5 ? 20 : 8
  }

  const trackCore = splitTitle(track.title).core
  const candidateCore = splitTitle(c.title).core
  points += Math.round(jaccard(tokens(trackCore), tokens(candidateCore)) * 30)

  const [main, ...others] = track.artists.map((a) => normalize(a)).filter(Boolean)
  const haystack = normalize(`${channelName(c)} ${c.title}`)
  if (main && containsPhrase(haystack, main)) points += 20
  else if (isArtistChannel(track, c)) points += 20
  else if (others.some((artist) => containsPhrase(haystack, artist))) points += 10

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
  // Lyric and visualizer uploads are the right recording, just not the best source: they lose to
  // an official audio, a Topic channel or the artist's own channel, but stay acceptable. A
  // "lyric video" is already penalised as a keyword above.
  const lyricsInCandidate = LYRICS_WORDS.some((w) => containsPhrase(candidateText, w))
  const lyricsInTrack = LYRICS_WORDS.some((w) => containsPhrase(trackText, w))
  if (lyricsInCandidate && !lyricsInTrack && !containsPhrase(candidateText, 'lyric video')) {
    points -= 10
  }
  return points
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
