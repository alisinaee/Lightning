import { expect, test } from '@playwright/test'
import {
  type MatchCandidate,
  isArtistChannel,
  normalize,
  pick,
  queries,
  score,
  splitTitle
} from '../src/main/spotify/match'
import type { SpotifyTrackMeta } from '../src/shared/spotify'

// K. Matching a Spotify track to YouTube results: the score table, the floors, the tie-breaks,
// and the search URLs. A track is 200 s unless a case says otherwise.

const track = (over: Partial<SpotifyTrackMeta> = {}): SpotifyTrackMeta => ({
  id: '7pAjIWsm6hN0WGttf9KU1B',
  title: 'Blinding Lights',
  artists: ['The Weeknd'],
  album: 'After Hours',
  durationMs: 200_000,
  ...over
})

// Baseline: Δ0 (+30), same title (+30), artist in channel (+20), Topic (+10) = 90.
const cand = (over: Partial<MatchCandidate> = {}): MatchCandidate => ({
  id: 'yt1',
  title: 'Blinding Lights',
  channel: 'The Weeknd - Topic',
  duration: 200,
  fromSongs: true,
  fromIsrc: false,
  ...over
})

test.describe('Spotify matching', () => {
  test.describe('duration', () => {
    test('the baseline candidate scores 90', () => {
      expect(score(track(), cand())).toBe(90)
    })

    test('2 s off still gets the top duration points', () => {
      expect(score(track(), cand({ duration: 202 }))).toBe(90)
    })

    test('4 s off gets the middle duration points', () => {
      expect(score(track(), cand({ duration: 204 }))).toBe(80)
    })

    test('7 s off gets the low duration points: accepted normal, rejected strict', () => {
      const t = track()
      const c = cand({ duration: 207 })
      expect(score(t, c)).toBe(68)
      expect(pick(t, [c], 'normal')).toBe(c)
      expect(pick(t, [c], 'strict')).toBeNull()
    })

    test('8 s off is still allowed', () => {
      expect(score(track(), cand({ duration: 208 }))).toBe(68)
    })

    test('9 s off is rejected, even as the only candidate', () => {
      expect(score(track(), cand({ duration: 209 }))).toBeNull()
      expect(score(track(), cand({ duration: 191 }))).toBeNull()
      expect(pick(track(), [cand({ duration: 209 })], 'normal')).toBeNull()
    })

    test('a candidate without a duration is not rejected for it: 60, accepted normal only', () => {
      const t = track()
      const c = cand({ duration: undefined })
      expect(score(t, c)).toBe(60)
      expect(pick(t, [c], 'normal')).toBe(c)
      expect(pick(t, [c], 'strict')).toBeNull()
    })
  })

  test.describe('live, remix and sped up', () => {
    test('a live recording from an ordinary channel is rejected', () => {
      const c = cand({ title: 'Blinding Lights (Live)', channel: 'The Weeknd', fromSongs: false })
      expect(score(track(), c)).toBe(55)
      expect(pick(track(), [c], 'normal')).toBeNull()
    })

    test('a remix from an ordinary channel is rejected', () => {
      const c = cand({ title: 'Blinding Lights (Remix)', channel: 'The Weeknd', fromSongs: false })
      expect(pick(track(), [c], 'normal')).toBeNull()
    })

    test('a sped-up version from an ordinary channel is rejected', () => {
      const c = cand({
        title: 'Blinding Lights (Sped Up)',
        channel: 'The Weeknd',
        fromSongs: false
      })
      expect(pick(track(), [c], 'normal')).toBeNull()
    })

    test('two extra words in the candidate stack their penalties', () => {
      const c = cand({
        title: 'Blinding Lights (Slowed + Reverb)',
        channel: 'The Weeknd',
        fromSongs: false
      })
      expect(score(track(), c)).toBe(30)
    })

    test('a live keyword in both the Spotify title and the candidate is no penalty', () => {
      const t = track({ title: 'Blinding Lights (Live)' })
      const c = cand({ title: 'Blinding Lights (Live)', channel: 'The Weeknd', fromSongs: false })
      expect(score(t, c)).toBe(80)
    })

    test('a sped-up Spotify title with a plain candidate costs 15: accepted normal only', () => {
      const t = track({ title: 'Blinding Lights (Sped Up)' })
      const c = cand({ title: 'Blinding Lights', channel: 'The Weeknd', fromSongs: false })
      expect(score(t, c)).toBe(65)
      expect(pick(t, [c], 'normal')).toBe(c)
      expect(pick(t, [c], 'strict')).toBeNull()
    })

    test('keywords match whole words only: "live" is not in "Delivered"', () => {
      const t = track({ title: 'Delivered' })
      expect(score(t, cand({ title: 'Delivered' }))).toBe(90)
    })
  })

  test.describe('Persian, Arabic, Cyrillic and Latin text', () => {
    test('a Persian title against a Latin candidate is accepted on artist, duration and Topic', () => {
      const t = track({ title: 'بی‌تو', artists: ['Googoosh'] })
      const c = cand({ title: 'Bi To', channel: 'Googoosh - Topic' })
      expect(score(t, c)).toBe(60)
      expect(pick(t, [c], 'normal')).toBe(c)
      expect(pick(t, [c], 'strict')).toBeNull()
    })

    test('an Arabic yeh in the Spotify title matches a Persian yeh in the candidate', () => {
      // Escapes: Arabic yeh U+064A in the track, Persian yeh U+06CC in the candidate.
      const t = track({ title: 'ماهي', artists: ['Some Artist'] })
      const c = cand({ title: 'ماهی', channel: 'Some Artist - Topic' })
      expect(score(t, c)).toBe(90)
    })

    test('Arabic kaf and yeh normalize to the Persian forms', () => {
      expect(normalize('كتابي')).toBe(normalize('کتابی'))
      expect(normalize('ي')).toBe('ی')
      expect(normalize('ك')).toBe('ک')
    })

    test('a zero-width non-joiner is dropped, so the two spellings match', () => {
      expect(normalize('می‌خواهم')).toBe(normalize('میخواهم'))
    })

    test('teh marbuta, tatweel and diacritics are dropped or unified', () => {
      expect(normalize('ة')).toBe('ه')
      // Escapes: tatweel U+0640 between the first two letters of salam.
      expect(normalize('سـلام')).toBe(normalize('سلام'))
      expect(normalize('مُحَمَّد')).toBe(normalize('محمد'))
    })

    test('Persian and Arabic-Indic digits become ASCII', () => {
      expect(normalize('۱۹۹۰')).toBe('1990')
      expect(normalize('١٩٩٠')).toBe('1990')
    })

    test('Cyrillic yo matches ye, and the artist check works on the Cyrillic name', () => {
      expect(normalize('Ёлка')).toBe(normalize('Елка'))
      const t = track({ title: 'Ёлка', artists: ['Ёлка'] })
      expect(score(t, cand({ title: 'Елка', channel: 'Ёлка - Topic' }))).toBe(90)
    })

    test('Latin accents and punctuation are dropped', () => {
      expect(normalize('Beyoncé — Halo!')).toBe('beyonce halo')
    })
  })

  test.describe('artists', () => {
    test('a three-artist track scores a second artist in the channel', () => {
      const t = track({ artists: ['Main Artist', 'Feat One', 'Feat Two'] })
      const c = cand({ channel: 'Feat One - Topic' })
      expect(score(t, c)).toBe(80)
    })

    test('a three-artist track scores the main artist in the channel', () => {
      const t = track({ artists: ['Main Artist', 'Feat One', 'Feat Two'] })
      const c = cand({ channel: 'Main Artist', fromSongs: false })
      expect(score(t, c)).toBe(80)
    })

    test('a channel with the artist and a VEVO suffix still matches the artist', () => {
      const t = track({ artists: ['Ed Sheeran'], title: 'Shape of You' })
      expect(score(t, cand({ title: 'Shape of You', channel: 'Ed Sheeran VEVO' }))).toBe(90)
    })

    test('no artist in the channel or title: 60, accepted normal only', () => {
      const t = track({ artists: ['Ed Sheeran'], title: 'Shape of You' })
      const c = cand({ title: 'Shape of You', channel: 'Unrelated', fromSongs: false })
      expect(score(t, c)).toBe(60)
      expect(pick(t, [c], 'normal')).toBe(c)
      expect(pick(t, [c], 'strict')).toBeNull()
    })
  })

  test('a partial title match gets part of the 30 title points', () => {
    const c = cand({ title: 'Blinding' })
    expect(score(track(), c)).toBe(75)
    expect(pick(track(), [c], 'strict')).toBe(c)
  })

  test.describe('picking', () => {
    test('the ISRC hit is preferred over a plain search hit', () => {
      const t = track({ isrc: 'USUM71703861' })
      const plain = cand({ id: 'plain', channel: 'The Weeknd', fromSongs: false })
      const isrc = cand({ id: 'isrc', fromIsrc: true })
      expect(score(t, isrc)).toBe(100)
      expect(score(t, plain)).toBe(80)
      expect(pick(t, [plain, isrc], 'normal')).toBe(isrc)
    })

    test('the ISRC flag adds 10 points', () => {
      expect(score(track(), cand({ fromIsrc: true }))).toBe((score(track(), cand()) ?? 0) + 10)
    })

    test('on equal scores, the shorter duration difference wins over the Topic channel', () => {
      const exact = cand({ id: 'exact', channel: 'The Weeknd', fromSongs: false })
      const topic = cand({ id: 'topic', duration: 205 })
      expect(score(track(), exact)).toBe(80)
      expect(score(track(), topic)).toBe(80)
      expect(pick(track(), [topic, exact], 'normal')).toBe(exact)
    })

    test('on equal scores and durations, the Topic channel wins', () => {
      const plain = cand({ id: 'plain', channel: 'The Weeknd', fromSongs: false, fromIsrc: true })
      const topic = cand({ id: 'topic' })
      expect(score(track(), plain)).toBe(90)
      expect(score(track(), topic)).toBe(90)
      expect(pick(track(), [plain, topic], 'normal')).toBe(topic)
    })

    test('nothing at or above the floor gives null', () => {
      const weak = cand({ title: 'Blinding', channel: 'Random Channel', fromSongs: false })
      expect(score(track(), weak)).toBe(45)
      expect(pick(track(), [weak], 'normal')).toBeNull()
      expect(pick(track(), [], 'normal')).toBeNull()
    })
  })

  test.describe('lyrics and artist channels', () => {
    test('a lyrics upload loses 10 points but stays acceptable', () => {
      const plain = cand({ title: 'Blinding Lights', channel: 'The Weeknd', fromSongs: false })
      const lyrics = { ...plain, title: 'Blinding Lights (Lyrics)' }
      expect(score(track(), plain)).toBe(80)
      expect(score(track(), lyrics)).toBe(70)
      expect(pick(track(), [lyrics], 'normal')).toBe(lyrics)
    })

    test('"visualizer" counts too, and none of it when the Spotify title has the word', () => {
      const plain = cand({ title: 'Blinding Lights', channel: 'The Weeknd', fromSongs: false })
      const viz = { ...plain, title: 'Blinding Lights (Official Visualizer)' }
      expect(score(track(), viz)).toBe(score(track(), plain)! - 10)
      const t = track({ title: 'Blinding Lights (Lyrics)' })
      expect(score(t, { ...plain, title: 'Blinding Lights (Lyrics)' })).toBe(score(t, plain))
    })

    test('a "lyric video" is penalised once, as a keyword', () => {
      const c = cand({ title: 'Blinding Lights (Lyric Video)', channel: 'X', fromSongs: false })
      const base = cand({ title: 'Blinding Lights', channel: 'X', fromSongs: false })
      expect(score(track(), c)).toBe(score(track(), base)! - 25)
    })

    test('official audio and Topic beat a lyrics upload', () => {
      const lyrics = cand({
        id: 'l',
        title: 'Blinding Lights (Lyrics)',
        channel: 'Lyrics Hub',
        fromSongs: false
      })
      const audio = cand({
        id: 'a',
        title: 'Blinding Lights (Audio)',
        channel: 'Other',
        fromSongs: false
      })
      const topic = cand({ id: 't', channel: 'The Weeknd - Topic', fromSongs: false })
      expect(pick(track(), [lyrics, audio], 'normal')).toBe(audio)
      expect(pick(track(), [lyrics, topic], 'normal')).toBe(topic)
    })

    test('a channel named like the artist (case and spaces ignored) or ending in VEVO is the artist', () => {
      const t = track({ artists: ['Doja Cat'], title: 'Paint The Town Red' })
      const base = {
        title: 'Paint The Town Red',
        fromSongs: false,
        fromIsrc: false,
        duration: 200,
        id: 'x'
      }
      const stranger = score(t, { ...base, channel: 'Random' })!
      expect(score(t, { ...base, channel: 'DojaCat' })).toBe(stranger + 20)
      expect(score(t, { ...base, channel: 'doja cat' })).toBe(stranger + 20)
      expect(score(t, { ...base, channel: 'DojaCatVEVO' })).toBe(stranger + 20)
      expect(score(t, { ...base, channel: 'BBCRadio1VEVO' })).toBe(stranger + 20)
      expect(isArtistChannel(t, { ...base, channel: 'Random' })).toBe(false)
    })
  })

  test.describe('Doja Cat, Paint The Town Red (3:50)', () => {
    const doja = track({ title: 'Paint The Town Red', artists: ['Doja Cat'], durationMs: 230_000 })
    const video = (
      id: string,
      title: string,
      channel: string,
      duration: number
    ): MatchCandidate => ({
      id,
      title,
      channel,
      duration,
      fromSongs: false,
      fromIsrc: false
    })
    const official = video('v', 'Doja Cat - Paint The Town Red (Official Video)', 'Doja Cat', 296)
    const lyrics = video('l', 'Doja Cat - Paint The Town Red (Lyrics)', '7clouds', 232)
    const audio = video('a', 'Doja Cat - Paint The Town Red (audio)', 'Epiphany Hip-Hop', 232)
    const lounge = video(
      'x',
      'Doja Cat - Paint The Town Red in the Live Lounge',
      'BBCRadio1VEVO',
      240
    )

    test('the 4:56 video is 66 s off and rejected; the live lounge is rejected by duration and keyword', () => {
      expect(score(doja, official)).toBeNull()
      expect(score(doja, lounge)).toBeNull()
      expect(score(doja, { ...lounge, duration: 230 })).toBeLessThan(60)
    })

    test('the lyrics upload is acceptable but the audio upload wins', () => {
      expect(pick(doja, [lyrics], 'normal')).toBe(lyrics)
      expect(pick(doja, [official, lyrics, lounge, audio], 'normal')).toBe(audio)
      expect(score(doja, audio)! - score(doja, lyrics)!).toBe(10)
    })

    test('the artist channel with the audio length beats both', () => {
      const own = video('o', 'Paint The Town Red (Audio)', 'Doja Cat', 232)
      expect(pick(doja, [lyrics, audio, own], 'normal')).toBe(own)
    })
  })

  test.describe('search queries', () => {
    test('with an ISRC: the ISRC query first, then artist and title, then the videos search', () => {
      const t = track({ isrc: 'USUM71703861', title: 'Blinding Lights (feat. Someone)' })
      expect(queries(t)).toEqual([
        {
          url: 'https://music.youtube.com/search?q=USUM71703861#songs',
          fromSongs: true,
          fromIsrc: true
        },
        {
          url: 'https://music.youtube.com/search?q=The%20Weeknd%20Blinding%20Lights#songs',
          fromSongs: true,
          fromIsrc: false
        },
        {
          url: 'https://music.youtube.com/search?q=The%20Weeknd%20Blinding%20Lights#videos',
          fromSongs: false,
          fromIsrc: false
        }
      ])
    })

    test('without an ISRC: two queries, and the videos search joins every artist', () => {
      const t = track({ artists: ['Daft Punk', 'Pharrell Williams'], title: 'Get Lucky' })
      const urls = queries(t).map((q) => q.url)
      expect(urls).toEqual([
        'https://music.youtube.com/search?q=Daft%20Punk%20Get%20Lucky#songs',
        'https://music.youtube.com/search?q=Daft%20Punk%20Pharrell%20Williams%20Get%20Lucky#videos'
      ])
    })

    test('the query text is encoded', () => {
      const t = track({ artists: ['Queen'], title: 'Rock & Roll' })
      expect(queries(t)[0].url).toBe(
        'https://music.youtube.com/search?q=Queen%20Rock%20%26%20Roll#songs'
      )
    })
  })

  test.describe('splitTitle', () => {
    test('feat. and Remastered extras are pulled out of the core', () => {
      expect(splitTitle('Blinding Lights (feat. Someone) - Remastered 2011')).toEqual({
        core: 'Blinding Lights',
        extras: ['feat. Someone', 'Remastered 2011']
      })
    })

    test('bracketed words are extras; a plain title has none; a plain dash stays', () => {
      expect(splitTitle('Song [Live]')).toEqual({ core: 'Song', extras: ['Live'] })
      expect(splitTitle('Plain Title')).toEqual({ core: 'Plain Title', extras: [] })
      expect(splitTitle('Artist - Title')).toEqual({ core: 'Artist - Title', extras: [] })
    })

    test('a title that is all brackets keeps its text as the core', () => {
      expect(splitTitle('(Intro)')).toEqual({ core: '(Intro)', extras: ['Intro'] })
    })
  })
})
