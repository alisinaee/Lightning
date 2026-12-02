// The values Spotify's own web player rotates. Everything the "web-player token" source needs
// lives here, so a break is a one-file patch release (no remote config: plan decision D3).
//
// capturedAt: 2026-12-02. All of it verified live that day (token, track, playlist, album).
//
// HOW TO RE-CAPTURE
//  1. Operation names and sha256 hashes: open https://open.spotify.com, find the script
//     `.../cdn/build/web-player/web-player.<hash>.js` in the page source, download it and grep for
//     `sha256Hash`: the persisted queries look like
//       new X.l("getTrack","query","<64 hex>",null)       // track
//       new X.l("getAlbum","query","<64 hex>",null)       // album (also queryAlbumTracks)
//       new X.l("fetchPlaylist","query","<64 hex>",null)  // playlist (also fetchPlaylistContents)
//     Or open DevTools > Network on a track/album/playlist page and read the POST to
//     api-partner.spotify.com/pathfinder/v2/query (operationName + extensions.persistedQuery).
//  2. TOTP secret: the token endpoint wants a time-based code. The secret lives obfuscated in the
//     web player and rotates with `totpVer`. Open-source projects publish the current ones; this one
//     came from github.com/xyloflake/spot-secrets-go (secrets/secretDict.json, newest version).
//     The same list is what spotDL, SpotiFLAC and votify-style tools use. A rotated secret shows
//     up as HTTP 400 "Unauthorized request" from /api/token.
//  3. The key is built from the cipher like this (see totpKey in metadata.ts):
//       bytes[i] = cipher[i] XOR ((i % 33) + 9); key = utf8(bytes joined as decimal text)
//     then RFC 6238 (SHA-1, 30 s, 6 digits).

export const WEB_PLAYER_KEYS = {
  capturedAt: '2026-12-02',
  totp: {
    version: 61,
    /** Cipher bytes (the "secret" published for this version, as char codes). */
    cipher: [
      44, 55, 47, 42, 70, 40, 34, 114, 76, 74, 50, 111, 120, 97, 75, 76, 94, 102, 43, 69, 49, 120,
      118, 80, 64, 78
    ]
  },
  tokenUrl: 'https://open.spotify.com/api/token',
  serverTimeUrl: 'https://open.spotify.com/api/server-time',
  pathfinderUrl: 'https://api-partner.spotify.com/pathfinder/v2/query',
  operations: {
    track: {
      name: 'getTrack',
      sha256: 'e7b1bf4e95cb3d733d48b442f93006e9712fd504e8b88d7a82e6e3bac9306a6b'
    },
    album: {
      name: 'getAlbum',
      sha256: '0b6ce3511e1b02e4a40fa95440f992acbe85080eb308af9194322d708fc1914f'
    },
    playlist: {
      name: 'fetchPlaylist',
      sha256: '21ea11a6ac75a5f3e01fd365d29c18e0a4a8b7dc09f89bbb5d73910190c6acaf'
    }
  },
  /** The web player's own page sizes. */
  playlistPageSize: 343,
  albumPageSize: 50,
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
} as const
