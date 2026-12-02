import { expect, test } from '@playwright/test'
import {
  canonicalSpotifyUrl,
  isSpotifyUrl,
  parseSpotifyRef,
  spotifyLinksIn
} from '../src/shared/spotify'

// K. Spotify links: which ones name a track, album or playlist, which are unsupported, and how
// copied text is scanned for them.

const TRACK = '7pAjIWsm6hN0WGttf9KU1B'
const ALBUM = '5lBTqUarIRNC2llyWGqdmy'
const PLAYLIST = '37i9dQZF1DXcBWIGoYBM5M'
const ARTIST = '1Xyo4u8uXC1ZmMpatF05PJ'

test.describe('Spotify link parsing', () => {
  test('a track web link parses to its kind and id', () => {
    expect(parseSpotifyRef(`https://open.spotify.com/track/${TRACK}`)).toEqual({
      kind: 'track',
      id: TRACK
    })
  })

  test('album and playlist web links parse', () => {
    expect(parseSpotifyRef(`https://open.spotify.com/album/${ALBUM}`)).toEqual({
      kind: 'album',
      id: ALBUM
    })
    expect(parseSpotifyRef(`https://open.spotify.com/playlist/${PLAYLIST}`)).toEqual({
      kind: 'playlist',
      id: PLAYLIST
    })
  })

  test('an intl-de path segment is dropped', () => {
    expect(parseSpotifyRef(`https://open.spotify.com/intl-de/track/${TRACK}`)).toEqual({
      kind: 'track',
      id: TRACK
    })
  })

  test('a si tracking query is ignored', () => {
    expect(parseSpotifyRef(`https://open.spotify.com/track/${TRACK}?si=abc123XYZ`)).toEqual({
      kind: 'track',
      id: TRACK
    })
  })

  test('a hash fragment is ignored', () => {
    expect(parseSpotifyRef(`https://open.spotify.com/album/${ALBUM}#credits`)).toEqual({
      kind: 'album',
      id: ALBUM
    })
  })

  test('a spotify: URI parses', () => {
    expect(parseSpotifyRef(`spotify:track:${TRACK}`)).toEqual({ kind: 'track', id: TRACK })
  })

  test('a spotify:// URI parses', () => {
    expect(parseSpotifyRef(`spotify://track/${TRACK}`)).toEqual({ kind: 'track', id: TRACK })
  })

  test('a play.spotify.com link parses', () => {
    expect(parseSpotifyRef(`https://play.spotify.com/track/${TRACK}`)).toEqual({
      kind: 'track',
      id: TRACK
    })
  })

  test('an embed link parses to the kind it embeds', () => {
    expect(parseSpotifyRef(`https://open.spotify.com/embed/album/${ALBUM}`)).toEqual({
      kind: 'album',
      id: ALBUM
    })
  })

  test('a user playlist link parses as a playlist', () => {
    expect(parseSpotifyRef(`https://open.spotify.com/user/someone/playlist/${PLAYLIST}`)).toEqual({
      kind: 'playlist',
      id: PLAYLIST
    })
  })

  test('artist, show, episode and Liked Songs links are unsupported', () => {
    expect(parseSpotifyRef(`https://open.spotify.com/artist/${ARTIST}`)).toEqual({
      unsupported: 'artist'
    })
    expect(parseSpotifyRef(`https://open.spotify.com/show/${ALBUM}`)).toEqual({
      unsupported: 'show'
    })
    expect(parseSpotifyRef(`https://open.spotify.com/episode/${TRACK}`)).toEqual({
      unsupported: 'episode'
    })
    expect(parseSpotifyRef('https://open.spotify.com/collection/tracks')).toEqual({
      unsupported: 'collection'
    })
  })

  test('an id of the wrong length is rejected', () => {
    expect(parseSpotifyRef(`https://open.spotify.com/track/${TRACK.slice(1)}`)).toBeNull()
    expect(parseSpotifyRef(`https://open.spotify.com/track/${TRACK}x`)).toBeNull()
  })

  test('a host other than Spotify is rejected, including look-alikes', () => {
    expect(parseSpotifyRef(`https://example.com/track/${TRACK}`)).toBeNull()
    expect(parseSpotifyRef(`https://open.spotify.com.example.com/track/${TRACK}`)).toBeNull()
  })

  test('a non-http scheme and an unknown kind are rejected', () => {
    expect(parseSpotifyRef(`ftp://open.spotify.com/track/${TRACK}`)).toBeNull()
    expect(parseSpotifyRef(`https://open.spotify.com/podcast/${TRACK}`)).toBeNull()
  })

  test('empty input is rejected', () => {
    expect(parseSpotifyRef('')).toBeNull()
    expect(parseSpotifyRef('   ')).toBeNull()
  })

  test('isSpotifyUrl accepts supported links and spotify.link short links', () => {
    expect(isSpotifyUrl(`https://open.spotify.com/track/${TRACK}`)).toBe(true)
    expect(isSpotifyUrl(`spotify:album:${ALBUM}`)).toBe(true)
    expect(isSpotifyUrl('https://spotify.link/AbC123')).toBe(true)
  })

  test('isSpotifyUrl rejects unsupported kinds and other hosts', () => {
    expect(isSpotifyUrl(`https://open.spotify.com/artist/${ARTIST}`)).toBe(false)
    expect(isSpotifyUrl(`https://example.com/track/${TRACK}`)).toBe(false)
    expect(isSpotifyUrl('https://spotify.link/')).toBe(false)
  })

  test('spotifyLinksIn finds three links, one of them a duplicate, and returns two', () => {
    const text = [
      'listen',
      `https://open.spotify.com/track/${TRACK}`,
      `and <https://open.spotify.com/album/${ALBUM}>`,
      `also https://open.spotify.com/track/${TRACK}?si=xyz`
    ].join(' ')
    expect(spotifyLinksIn(text)).toEqual([
      `https://open.spotify.com/track/${TRACK}`,
      `https://open.spotify.com/album/${ALBUM}`
    ])
  })

  test('spotifyLinksIn de-duplicates the same kind and id across link forms', () => {
    const text = `spotify:track:${TRACK} "https://play.spotify.com/track/${TRACK}"`
    expect(spotifyLinksIn(text)).toEqual([`spotify:track:${TRACK}`])
  })

  test('spotifyLinksIn skips unsupported links', () => {
    const text = `https://open.spotify.com/artist/${ARTIST} https://open.spotify.com/track/${TRACK}`
    expect(spotifyLinksIn(text)).toEqual([`https://open.spotify.com/track/${TRACK}`])
  })

  test('spotifyLinksIn keeps short links and de-duplicates them by string', () => {
    expect(
      spotifyLinksIn('https://spotify.link/a1 https://spotify.link/a1 https://spotify.link/b2')
    ).toEqual(['https://spotify.link/a1', 'https://spotify.link/b2'])
  })

  test('spotifyLinksIn stops at 50 links', () => {
    const ids = Array.from({ length: 60 }, (_, n) => n.toString(36).padStart(22, '0'))
    const text = ids.map((id) => `https://open.spotify.com/track/${id}`).join('\n')
    expect(spotifyLinksIn(text)).toHaveLength(50)
  })

  test('spotifyLinksIn reads nothing from text over 64 kB, and nothing from empty text', () => {
    const link = `https://open.spotify.com/track/${TRACK} `
    // Each link is 54 characters; 1,300 of them is over the 64 kB (65,536) cap.
    expect(spotifyLinksIn(link.repeat(1300))).toEqual([])
    expect(spotifyLinksIn('')).toEqual([])
  })

  test('canonicalSpotifyUrl builds the open.spotify.com link for a ref', () => {
    expect(canonicalSpotifyUrl({ kind: 'album', id: ALBUM })).toBe(
      `https://open.spotify.com/album/${ALBUM}`
    )
  })
})

test('spotify:user:…:playlist: URI is a playlist', () => {
  expect(parseSpotifyRef('spotify:user:someone:playlist:5lBTqUarIRNC2llyWGqdmy')).toEqual({
    kind: 'playlist',
    id: '5lBTqUarIRNC2llyWGqdmy'
  })
})
