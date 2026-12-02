# Spotify Downloader Implementation Plan

> **For agentic workers:** work task by task, in order. Each task lists the files, the steps
> (`- [ ]` checkboxes, ticked as they land) and the checks that decide it is done. Don't start a
> task before the previous task's checks pass. This is the only Spotify plan. Where an older
> draft says otherwise, this plan wins.

**Status (2026-12-02):** Tasks 1–12 are written. 154 Node-only Spotify specs pass, and typecheck,
lint, build and i18n-check are clean. Not done yet: Task 13 (Electron e2e, which opens windows),
Task 14 (v1.1) and Task 15 (live smoke test). Findings during the build:
- **No ISRC without a key.** The web player and embed carry no ISRC, so matching uses artist and
  title unless the user adds a Spotify app key.
- **M4A drops ISRC.** ffmpeg's M4A muxer can't write an ISRC tag.
- **Opus cover is untested in players.** ffmpeg writes it, but it hasn't been checked in Apple
  Music, VLC or Foobar.

**Goal:** add a **Spotify** section to Lightning. The user pastes a track, album or playlist link
(5,000+ tracks included) and gets correctly tagged audio files. The section looks and behaves
like the YouTube and Telegram sections.

**Architecture in one paragraph:** pure TypeScript in `src/main/spotify/`, with no new bundled
binary. **Metadata** comes from a fixed three-step chain: the user's own Spotify app key →
anonymous web-player token → `/embed/` page (100 tracks, marked partial). **Audio** comes from
an ordered list of **providers** tried per track. v1 has one provider, YouTube Music (the
bundled yt-dlp, cookies and ffmpeg). v1.1 adds two "bring your own" providers: *Your own
server* and *External tool*. **ffmpeg** tags and embeds the cover, and the final file appears
only through an atomic rename. **One job per collection.** Track metadata is written once.
Per-track state is a compact array saved at most every 2 s, and only the summary of each job,
plus the one group the user has open, crosses IPC.

**Tech:** Electron 44, React 19, Zustand 5, Tailwind and Base UI, Phosphor icons,
`ffmpeg-static`, the bundled `yt-dlp`, Playwright for tests. One new dependency:
`@tanstack/react-virtual` (MIT).

---

## 0. Decisions (final, with reasons)

| # | Decision | Why |
|---|---|---|
| D1 | **Lightning ships no lossless endpoints, mirror list or remote manifest.** | Public `hifi-api`/Tidal/Qobuz/Amazon mirrors are proxies in front of shared paid accounts. Shipping them invites a DMCA takedown of the **whole** repository. The benchmark showed them dead or behind Cloudflare within weeks (5 of 6 mirror tools scored 0/5). A remote manifest would let a third party choose the hosts Lightning writes files from. |
| D2 | **No Deezer ARL, Qobuz or Tidal token clients.** | Private, reverse-engineered APIs. Deezer needs stream decryption (DRM circumvention). They break every few months. |
| D3 | **No remote config for Spotify keys.** The rotating web-player values live in one file, `webPlayerKeys.ts`, so a fix is a one-file patch release. | Remote config is the same hole as D1. |
| D4 | **Metadata chain:** official Web API (user's own Client ID + Secret, optional) → web-player token → embed (100 tracks, `partial: true`). Whichever source was used is shown. | Stable when the user adds a key, and works with zero setup otherwise. It degrades out loud, never silently. |
| D5 | **Providers:** `youtube` (v1), `server` and `tool` (v1.1). "Auto" is the **provider order** with a checkbox each, and fallback works per track. | The draft's "custom API + CLI" put two unrelated features behind one choice. |
| D6 | **The unit of resume is the track.** Pausing kills tracks in flight and deletes their temp files; resuming downloads them again from the start. No HTTP `Range` resume. | Tracks are 3–40 MB. This removes stale-`.part` and fragment-state bugs. |
| D7 | **One job per collection; meta written once; state saved separately and throttled; IPC sends summaries plus the watched group only; virtual lists.** | The YouTube model (one job per video, whole `jobs.json` rewritten, whole job pushed) doesn't hold at 5,000 tracks. |
| D8 | **Circuit breaker:** a sign-in or bot-gate error holds the **whole queue** once, with one banner. Three network failures in a row put it in `hold: 'offline'`, which retries on its own. | 500 failed tracks in a row is the worst UX this feature could have. |
| D9 | **Never fake lossless.** No transcode to FLAC. The quality badge comes from ffmpeg's stream info, never from a filename or a server's claim. | Honesty, and the reason Sunnify's output was rejected. |
| D10 | **Default container: `auto`, which keeps the source codec:** Opus for YouTube, or M4A if the Opus cover spike (Task 5) fails. | Opus can't take an attached picture through ffmpeg. |
| D11 | **Accent `#1db954`, with `--color-accent-onsolid: #000000`.** | White on `#1db954` is 2.0:1 contrast; black is 10.3:1. |
| D12 | **Private playlists, Liked Songs, artist, show, episode and user links are out of scope**, each with a clear message. | They need the user's Spotify login, or aren't music collections. |

---

## 1. Edge cases the implementation must handle (checklist for review)

- [ ] Playlist items that are `spotify:local:` files, podcast episodes, `null` (removed), or not
      playable in the market → `skipped` with a reason, counted in the header ("5,031 tracks · 5 skipped").
- [ ] The same track id twice in one collection → downloaded once; the second row shows "Same as #12".
- [ ] A track already in `library.json` from another job → `dedupe` option: `copy` (default,
      `fs.copyFile` with `COPYFILE_FICLONE`), `skip`, or `download`. A library entry whose file is
      gone is pruned.
- [ ] Two different tracks with the same "Artist - Title" in one folder → the second gets ` (2)`
      through the same name-claiming the downloader uses.
- [ ] Persian, Arabic and Cyrillic titles: file name parts cut by **UTF-8 bytes** (`fitFileName`),
      and a full Windows path under 250 characters (shorten the title first, then the folder name).
- [ ] Windows reserved names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`), trailing dots and spaces,
      `/ \ : * ? " < > |` and control characters → replaced; the final path is checked to be
      inside the job folder.
- [ ] Albums with several discs → `{disc}-{n}` numbering when `discNumber > 1` for any track.
- [ ] Spotify `429` → honour `Retry-After`, pausing probes only (downloads go on).
- [ ] The web-player shape changes → `SpotifyMetaError{code:'schema'}`, fall to embed, one banner per session.
- [ ] Probe cancelled while paging → requests aborted, the probe deleted, no job created.
- [ ] More than 3 probes at once → the oldest is cancelled. A probe is forgotten 10 minutes after its result.
- [ ] Disk full during a write → `hold: 'disk-full'`, the track back to `queued`, temp files deleted.
- [ ] Destination folder gone or unwritable at start → the job fails with a clear message before any download.
- [ ] Lightning quits mid-job → state flushed on `before-quit`. On launch, `searching | downloading
      | tagging` → `queued`, and `*.lightning-tmp*` files in the job folder are deleted.
- [ ] A job removed while running → workers aborted first, then files (if asked), then collection files.
- [ ] yt-dlp missing or being updated (`updater.ts`) → the Spotify queue waits for the YouTube
      engine instead of failing.
- [ ] Proxy or VPN changed mid-job → new spawns read `proxyArg(prefs)` again, and so do new `net.fetch` calls.
- [ ] A YouTube match returns a 30-second preview, or the wrong length → duration check
      (±8 s for YouTube, ±3 s for the others) → that candidate is rejected and the next one tried.
- [ ] Mixed-script titles in the UI → `dir="auto"` on title cells; numbers in `dir="ltr"` spans.

---

## 2. Contracts

### 2.1 `src/shared/spotify.ts` (create)

```ts
export type SpotifyKind = 'track' | 'album' | 'playlist'
export interface SpotifyRef { kind: SpotifyKind; id: string }   // id: base62, 22 chars

export type SpotifyUnavailable = 'local' | 'episode' | 'removed' | 'region'

export interface SpotifyTrackMeta {
  id: string                    // '' for local files
  isrc?: string
  title: string
  artists: string[]             // artists[0] is the main artist
  album: string
  albumArtist?: string
  trackNumber?: number
  discNumber?: number
  durationMs: number
  explicit?: boolean
  releaseDate?: string          // 'YYYY' | 'YYYY-MM' | 'YYYY-MM-DD'
  coverUrl?: string             // the largest image, on an allowed host only
  unavailable?: SpotifyUnavailable
}

export type SpotifyMetaSource = 'api' | 'webplayer' | 'embed'

export interface SpotifyCollectionMeta {
  ref: SpotifyRef
  title: string
  owner?: string
  coverUrl?: string
  total: number                 // what Spotify reports
  tracks: SpotifyTrackMeta[]    // what was read
  source: SpotifyMetaSource
  partial: boolean
}

/** The collection without its tracks: what the probe-done event carries. */
export type SpotifyCollectionHead = Omit<SpotifyCollectionMeta, 'tracks'> & { read: number }

export type SpotifyMetaErrorCode =
  | 'not-found' | 'private' | 'unsupported-kind' | 'schema' | 'rate-limited' | 'network' | 'bad-key'

export interface SpotifyProbeProgress { probeId: string; loaded: number; total: number; title?: string }
export type SpotifyProbeResult =
  | { probeId: string; ok: true; head: SpotifyCollectionHead; inLibrary: number[] }
  | { probeId: string; ok: false; code: SpotifyMetaErrorCode; message?: string }

export type SpotifyProviderId = 'youtube' | 'server' | 'tool'

export type SpotifyTrackStatus =
  | 'queued' | 'searching' | 'downloading' | 'tagging'
  | 'done' | 'skipped' | 'no-match' | 'failed'

/** Compact on purpose: 5,000 of these live in memory and on disk. */
export interface SpotifyTrackState {
  i: number                     // index into the collection's tracks
  s: SpotifyTrackStatus
  p?: SpotifyProviderId
  q?: string                    // quality badge, e.g. 'OPUS 141k', 'FLAC 24/96'
  lossless?: boolean
  file?: string                 // final path, relative to the job's dir
  bytes?: number
  pct?: number                  // 0–100 while downloading
  speed?: number
  err?: string                  // an English source string (translated in the renderer) or yt-dlp's words
  tries?: number
  match?: string                // the chosen YouTube video id (cached for retries)
  dupOf?: number                // index of the same track earlier in this collection
}

export type SpotifyJobStatus =
  | 'queued' | 'running' | 'paused' | 'held' | 'completed' | 'error' | 'cancelled'

export type SpotifyHold = 'youtube-signin' | 'offline' | 'disk-full' | 'engine'

export type SpotifyCounts = Record<SpotifyTrackStatus, number>

export interface SpotifyJobSummary {
  id: string
  ref: SpotifyRef
  title: string
  owner?: string
  coverUrl?: string
  dir: string                   // absolute job folder
  status: SpotifyJobStatus
  counts: SpotifyCounts
  total: number                 // selected tracks
  bytes: number
  speed: number
  eta?: number
  partial: boolean
  metaSource: SpotifyMetaSource
  createdAt: number
  finishedAt?: number
  error?: string
}

export interface SpotifyTrackPatch { jobId: string; states: SpotifyTrackState[] }

export type SpotifyContainer = 'auto' | 'opus' | 'm4a' | 'mp3' | 'flac'
export type SpotifyNamePattern = '{artist} - {title}' | '{n} - {artist} - {title}' | '{title}'

export interface SpotifyProviderSlot { id: SpotifyProviderId; enabled: boolean }

export interface SpotifyOptions {
  folder: string                // '' = <Downloads>/Spotify
  providerOrder: SpotifyProviderSlot[]
  container: SpotifyContainer   // 'flac' applies to lossless sources only
  namePattern: SpotifyNamePattern
  folderPerCollection: boolean  // default true; a single track never gets a folder
  embedCover: boolean           // default true
  lyrics: 'off' | 'lrc' | 'embed' // v1.1, default 'off'
  writeM3u: boolean             // default true for playlists
  dedupe: 'copy' | 'skip' | 'download'
  concurrency: 1 | 2 | 3 | 4    // default 3
  matchStrictness: 'normal' | 'strict'
  notifyOnFinish: boolean
  spotifyApp: { clientId: string; hasSecret: boolean }
  server: { baseUrl: string; hasSecret: boolean }     // v1.1
  tool: { path: string; args: string[] }              // v1.1
}

export const DEFAULT_SPOTIFY_OPTIONS: SpotifyOptions

export interface SpotifyStatus {
  ytDlp: boolean
  ffmpeg: boolean
  webplayer: 'ok' | 'broken' | 'untested'
  api: 'none' | 'ok' | 'bad-key'
  hold: SpotifyHold | null
}

export function parseSpotifyRef(text: string): SpotifyRef | { unsupported: string } | null
export function spotifyLinksIn(text: string): string[]       // for the clipboard, max 50, de-duplicated
export function isSpotifyUrl(text: string): boolean          // open.spotify.com, spotify:, spotify.link
export function canonicalSpotifyUrl(ref: SpotifyRef): string // https://open.spotify.com/<kind>/<id>
export function emptyCounts(): SpotifyCounts
export function isActiveSpotifyJob(job: SpotifyJobSummary): boolean
export function isFinishedSpotifyJob(job: SpotifyJobSummary): boolean
export function isFailedSpotifyJob(job: SpotifyJobSummary): boolean   // error | has failed tracks
export function needsAttention(job: SpotifyJobSummary): boolean       // no-match + skipped > 0
```

`parseSpotifyRef` accepts:
- `open.spotify.com/(intl-xx/)?(track|album|playlist)/<id>`, including `?si=`, `?context=` and `#…`
- `spotify:(track|album|playlist):<id>` and `spotify://…`
- `play.spotify.com/…`

It returns `{ unsupported }` for artist, show, episode, user, collection (Liked Songs) and genre
links. `spotify.link/<code>` is resolved in main (Task 2).

### 2.2 IPC

Add the keys to `src/shared/ipc-channels.ts`, the signatures to `src/shared/ipc-contract.ts`,
and the bridges to `src/preload/index.ts` and its `globals.d.ts`.

| Key | Channel | Signature |
|---|---|---|
| `spotifyStatus` | `spotify:status` | `() → SpotifyStatus` |
| `spotifyProbe` | `spotify:probe` | `(url: string) → { probeId: string }` |
| `spotifyProbeCancel` | `spotify:probe-cancel` | `(probeId) → void` |
| `spotifyProbeTracks` | `spotify:probe-tracks` | `(probeId, from: number, count: number ≤ 500) → SpotifyTrackMeta[]` |
| `spotifyStart` | `spotify:start` | `({ probeId, selected: number[] \| 'all', dir?: string }) → { jobId }` |
| `spotifyListJobs` | `spotify:list-jobs` | `() → SpotifyJobSummary[]` |
| `spotifyWatchJob` | `spotify:watch-job` | `(jobId \| null) → { tracks: SpotifyTrackMeta[]; states: SpotifyTrackState[] } \| null` |
| `spotifyPause` | `spotify:pause` | `(jobIds: string[]) → void` |
| `spotifyResume` | `spotify:resume` | `(jobIds: string[]) → void` |
| `spotifyCancel` | `spotify:cancel` | `(jobIds: string[]) → void` |
| `spotifyRetry` | `spotify:retry` | `(jobId, indexes?: number[]) → void` (by default retries `failed` and `no-match`) |
| `spotifyRemove` | `spotify:remove` | `(jobIds: string[], { trashFiles: boolean }) → void` |
| `spotifyReveal` | `spotify:reveal` | `(jobId, index?) → boolean` |
| `spotifyOpen` | `spotify:open` | `(jobId, index) → boolean` |
| `spotifyExportM3u` | `spotify:export-m3u` | `(jobId) → string \| null` (the path written) |
| `spotifyReleaseHold` | `spotify:release-hold` | `() → void` |
| `spotifyGetOptions` | `spotify:get-options` | `() → SpotifyOptions` |
| `spotifySetOptions` | `spotify:set-options` | `(patch: Partial<SpotifyOptions>) → SpotifyOptions` (secrets are not in it) |
| `spotifySetSecret` | `spotify:set-secret` | `(which: 'spotifyApp' \| 'server', value: string \| null) → { ok: boolean; error?: string }` (for `spotifyApp` it tests the key first) |
| `spotifyPickTool` | `spotify:pick-tool` | `() → string \| null` (v1.1) |

Push events (not in `IpcContract`; update its header comment, as for `youtubeJobUpdated`):
- `spotifyProbeProgress` → `SpotifyProbeProgress`, at most every 150 ms
- `spotifyProbeDone` → `SpotifyProbeResult`
- `spotifyJobUpdated` → `SpotifyJobSummary`, through `createJobThrottler` (`src/main/ipc/ipcHelpers.ts`)
- `spotifyTrackPatch` → `SpotifyTrackPatch`, for the watched job only, batched at 250 ms
- `spotifyHoldChanged` → `SpotifyHold | null`
- `spotifyJobRemoved` → `jobId`
- App commands: `spotify-link` (url) and `open-spotify`

### 2.3 Provider interface: `src/main/spotify/providers/types.ts`

```ts
export interface ProviderContext {
  track: SpotifyTrackMeta
  state: SpotifyTrackState          // read state.match to reuse a cached match
  tmpDir: string                    // empty folder inside the job folder, deleted afterwards
  signal: AbortSignal
  onPhase(phase: 'searching' | 'downloading'): void
  onProgress(received: number, total?: number, speed?: number): void
}
export type ProviderResult =
  | { ok: true; file: string; match?: string }
  | { ok: false; kind: 'no-match' | 'unavailable' }
  | { ok: false; kind: 'transient'; message: string }
  | { ok: false; kind: 'hold'; hold: SpotifyHold; message: string }
  | { ok: false; kind: 'fatal'; message: string }
export interface AudioProvider {
  id: SpotifyProviderId
  available(): Promise<boolean>
  fetch(ctx: ProviderContext): Promise<ProviderResult>
}
```

**Per-track state machine** (`jobs.ts → runTrack`):

```
queued → (provider loop) → verify → tagging → done
for slot in options.providerOrder where enabled and provider.available() and not disabledThisSession:
  for attempt in 1..3:
    r = provider.fetch(ctx)
    ok          → verify(file): ffprobe-style read via ffmpeg -i; magic bytes; |duration − meta| ≤ 8 s (youtube) / 3 s (others)
                  verify failed → treat as 'no-match' for this provider (and for youtube, drop state.match)
    transient   → wait 2 s / 8 s / 20 s (±30 % jitter), retry; after 3 → next provider, remember message
    no-match | unavailable → next provider
    fatal       → disable the provider for the session, next provider
    hold        → track back to 'queued'; manager.hold(r.hold); return
no provider worked → 'no-match' if every result was no-match/unavailable, otherwise 'failed' (err = the last message)
after 'done' or 'failed': consecutiveNetworkFailures updates; 3 → hold('offline')
```

**Hold behaviour:** `hold(x)` aborts every in-flight track (each goes back to `queued` with its
temp files deleted), sets the status of every running job to `held`, and emits
`spotifyHoldChanged`. `offline` releases itself after 30 s, then 60 s, then 120 s, and then waits
for the user. `youtube-signin` is released by `spotifyReleaseHold`, or automatically when the
YouTube cookie settings change. `engine` is released when `getYoutubeStatus()` reports yt-dlp
again.

### 2.4 Your own server API (v1.1; documented in a short section of `docs/TESTING.md` for the fixture)

`GET {base}/v1/track?isrc=<ISRC>&spotifyId=<id>&quality=lossless`, with
`Authorization: Bearer <key>` when a key is set, returns `200` with an audio body or `404`.
Lightning ships no URL.

---

## 3. Storage layout (`app.getPath('userData')/spotify/`)

| File | Content | Written |
|---|---|---|
| `jobs.json` | `SpotifyJobSummary[]` | through `updateJson`, debounced 1 s |
| `collections/<jobId>.meta.json` | `{ head: SpotifyCollectionHead; tracks: SpotifyTrackMeta[]; selected: number[] }` | once, at start |
| `collections/<jobId>.state.json` | `SpotifyTrackState[]` (selected tracks only) | when dirty, at most every 2 s, plus pause, cancel, hold and `before-quit` |
| `library.json` | `Record<spotifyTrackId, absPath>` | debounced 2 s; pruned through `addFinishedSource` |
| `options.json` | `SpotifyOptions` without secrets | on change |
| `secrets.bin` | `safeStorage.encryptString(JSON.stringify({spotifyApp?, server?}))` | on change. If `safeStorage.isEncryptionAvailable()` is false, refuse to store, with a message. |
| `covers/<sha1(url)>.jpg` | cover cache for tagging, max 2 MB per file | LRU, capped at 200 MB |

Temp files: `<jobDir>/.lightning-tmp-<trackIndex>/` (one folder per track in flight), and
`<final>.lightning-tmp.<ext>` for tagging output. The rename happens inside the same folder.

---

## 4. Tasks

### Task 1: Shared types and link parsing

**Files:** create `src/shared/spotify.ts` and `e2e/spotifyRefs.spec.ts`.

- [ ] Write the types and helpers from 2.1, plus `DEFAULT_SPOTIFY_OPTIONS`
      (`providerOrder: [{ id: 'youtube', enabled: true }, { id: 'server', enabled: false }, { id: 'tool', enabled: false }]`).
- [ ] `parseSpotifyRef` with the id regex `/^[A-Za-z0-9]{22}$/`. Strip `intl-xx` and query strings.
- [ ] `spotifyLinksIn`: split on whitespace, `<>"'`; cap the input at 64 kB; at most 50 links; de-duplicate by `kind:id`.
- [ ] Tests: 25 cases. Track, album and playlist; intl; `?si=`; `spotify:` URI; `spotify://`;
      `play.spotify.com`; artist, show, episode and Liked Songs → unsupported; bad id length →
      null; text with 3 links and a duplicate → 2.

**Done when:** `npx playwright test e2e/spotifyRefs.spec.ts` passes and `npm run typecheck` is clean.

### Task 2: Metadata chain

**Files:** create `src/main/spotify/refs.ts`, `src/main/spotify/webPlayerKeys.ts`,
`src/main/spotify/metadata.ts`, `src/main/spotify/http.ts`, `e2e/fixtures/spotify/*.json`
(recorded and trimmed) and `e2e/spotifyMetadata.spec.ts`.

- [ ] `http.ts`: `getJson(url, init)` and `getBytes(url, {maxBytes, allowHosts})` on Electron
      `net.fetch`, with a timeout (20 s), `AbortSignal`, `429 Retry-After`, and a host allowlist
      (`open.spotify.com`, `api.spotify.com`, `accounts.spotify.com`, `api-partner.spotify.com`,
      `spclient.wg.spotify.com`, `i.scdn.co`, `mosaic.scdn.co`, `*.spotifycdn.com`, `spotify.link`).
      Inject the fetch so tests can replace it.
- [ ] `refs.ts`: `resolveRef(text)`. `spotify.link` → one `HEAD` with manual redirects, at most 3
      hops, each hop on the allowlist, ending in `open.spotify.com`.
- [ ] **Source 1: official API.** `POST accounts.spotify.com/api/token` with
      `grant_type=client_credentials` (cache the token until `expires_in − 60 s`).
      - Track: `GET /v1/tracks/{id}`.
      - Album: `GET /v1/albums/{id}`, then pages of `/v1/albums/{id}/tracks?limit=50`, then
        `GET /v1/tracks?ids=` in batches of 50 for ISRC (album tracks don't carry `external_ids`).
      - Playlist: `GET /v1/playlists/{id}?fields=name,owner(display_name),images,tracks(total)`,
        then pages of the playlist items endpoint (`limit=100`, `offset`), 4 requests in parallel
        once `total` is known.
      - `404` on a `37i9…` playlist → fall to source 2. `401` → `bad-key`, and the status
        reports `api: 'bad-key'`.
- [ ] **Source 2: web-player token.** `webPlayerKeys.ts` holds the TOTP secret and version, the
      token path, the GraphQL endpoint, and the operation names and `sha256Hash` values for
      track, album and playlist, plus a `capturedAt` date. Capture these from the current
      web player at implementation time (Network tab), with a comment on how. The TOTP is
      RFC 6238 (SHA-1, 30 s, 6 digits) through `node:crypto` HMAC. Page playlists at 343 per
      request (the web player's own page size), 4 in parallel.
      - Any 400, 401, 403 or 412, or a guard failure → `webPlayerBroken = true` for the session,
        and emit the status.
- [ ] **Source 3: embed.** `GET open.spotify.com/embed/<kind>/<id>`, then parse
      `<script id="__NEXT_DATA__">` → `props.pageProps.state.data.entity`. It has no ISRC and
      at most 100 tracks, so `partial = total > tracks.length`.
- [ ] Guards: a hand-written `isObj/str/num/arr` set. Each source maps raw → `SpotifyTrackMeta` in
      one function and throws `SpotifyMetaError('schema', path)` on the first bad field.
- [ ] `probe(url, onPage)`: tries 1 → 2 → 3, streams `onPage(tracks, total)`, and keeps the
      probe in a registry (`Map<probeId, {meta, abort, createdAt}>`, max 3, TTL 10 min).
- [ ] Tests with the fixtures: each source maps T1, PL2 and an album with 2 discs. A playlist
      containing a local file, an episode and a `null` → `unavailable`. A fixture with a
      renamed field → `schema` and fallback to embed with `partial: true`. `429` honoured
      (fake clock).

**Done when:** the fixture tests pass, and a temporary live script
(`scripts/spotify-probe.mts`, deleted before commit) reads PL1 in full (≥ 5,030 tracks,
ISRC ≥ 99 %, < 60 s) and PL2, through source 2 without a key and through source 1 with one.

### Task 3: Matching

**Files:** create `src/main/spotify/match.ts` and `e2e/spotifyMatch.spec.ts`.

- [ ] `normalize(s)`: NFKC → lower case → `ي→ی`, `ك→ک`, `ة→ه`, `ۀ→ه`, `أإآ→ا` → drop ZWNJ
      (U+200C), tatweel (U+0640) and Arabic diacritics (U+064B–U+065F) → Persian and Arabic digits
      to ASCII → `ё→е` → NFD and strip Latin combining marks → punctuation to spaces → collapse spaces.
- [ ] `splitTitle(title)`: pull `(feat. …)`, `(with …)`, `[…]` and ` - Remastered 2011` into
      `extras` (for the keyword checks); the core title is matched.
- [ ] `queries(track)`: [ISRC on `#songs`] (when present), `artists[0] + core` on `#songs`,
      `artists.join(' ') + core` on `#videos`.
- [ ] `score(track, candidate)` exactly as this table:

| Signal | Points |
|---|---|
| \|Δduration\| ≤ 2 s / ≤ 5 s / ≤ 8 s / > 8 s | +30 / +20 / +8 / **reject** |
| Title token Jaccard × 30 | 0…30 |
| Main artist in channel or title / another artist | +20 / +10 |
| Channel ends in ` - Topic`, or the result comes from `#songs` | +10 |
| Result of the ISRC query | +10 |
| Each word in `live, remix, cover, karaoke, instrumental, sped up, slowed, nightcore, 8d, reverb, acoustic, extended, 1 hour, lyric video, reaction, mashup, bass boosted` present in the candidate but not in the Spotify title or its extras | −25 |
| A word from that list in the Spotify title but not in the candidate | −15 |

- [ ] `pick(track, candidates, strictness)` → the best result with score ≥ 60 (`normal`) or ≥ 75
      (`strict`), otherwise null. Ties go to the shorter Δ, then the Topic channel.
- [ ] Tests: 30 table cases. Live, remix and sped-up rejected; a Persian title with a Latin
      candidate accepted on artist + duration + Topic; Cyrillic `ё`; three-artist tracks; a
      candidate 9 s off rejected; the ISRC hit preferred.

**Done when:** the tests pass. `match.ts` imports nothing from Electron.

### Task 4: YouTube provider

**Files:** create `src/main/spotify/providers/types.ts` and `src/main/spotify/providers/youtube.ts`.

- [ ] Search: `runYtDlp(['--flat-playlist', '-J', '--playlist-end', '10', ...signInArgs(opts), ...proxy, '--', url])`
      for each query in turn. A semaphore allows 2 searches at once, with 300–900 ms of jitter.
      Map `entries` → `{ id, title, channel, duration }`.
- [ ] When `ctx.state.match` is set, skip the search.
- [ ] Download: `spawnYtDlp(['-f', format, '--no-playlist', '--newline', '--progress-template',
      'download:%(progress)j', '-o', join(tmpDir, 'a.%(ext)s'), ...signInArgs, ...proxy,
      '--', 'https://music.youtube.com/watch?v=' + id])`, where format is `251/250/bestaudio`
      for `opus`/`auto` and `140/bestaudio[ext=m4a]` for `m4a`. Kill the process on `signal`
      abort (the same tree-kill as `youtube/jobs.ts`).
- [ ] Errors: `needsSignIn(stderr)` from `src/shared/signIn.ts` → `hold: 'youtube-signin'`.
      Network patterns (`timed out`, `ECONNRESET`, `getaddrinfo`, `HTTP Error 5`) → `transient`.
      `Video unavailable` / `Private video` → drop the match, `no-match`. A missing binary → `hold: 'engine'`.
- [ ] Reuse `ytDlpEnv()` and `--js-runtimes node` exactly as `youtube/jobs.ts` builds them.
      Factor that argument builder out of `youtube/jobs.ts` into `youtube/binary.ts`
      (`baseYtDlpArgs(prefs, options)`), so both sections share one copy.

- [ ] The provider takes its `run` and `spawn` functions as constructor arguments (defaulting to
      `runYtDlp` and `spawnYtDlp`). There is no test override for the yt-dlp path today, and
      this avoids adding one.

**Done when:** a Node-only spec (`e2e/spotifyYoutubeProvider.spec.ts`) injects a fake spawn that
replays recorded yt-dlp output and drives these cases: search → download → progress → file, a
sign-in error → hold, and a network error ×3 → transient then fail.

### Task 5: Verify and tag

**Files:** create `src/main/spotify/verify.ts`, `src/main/spotify/tagger.ts`,
`src/main/spotify/covers.ts` and `e2e/spotifyTagger.spec.ts`.

- [ ] `verify(file, expectedMs, tolerance)`: read 12 bytes (`fLaC`, `OggS`, `ID3`/`0xFFFx`,
      `....ftyp`), then `ffmpeg -hide_banner -i file` (exit 1 is normal) and parse
      `Duration:` and the `Stream #0:0: Audio: <codec>, <rate> Hz, <layout>, <fmt>, <kb/s>` line →
      `{ codec, rate, bits?, kbps?, lossless: codec in [flac, alac, wavpack] }`. The badge reads
      `OPUS 141k`, `AAC 128k`, `MP3 320k`, `FLAC 16/44.1` or `FLAC 24/96`.
- [ ] `covers.ts`: fetch the cover through `http.getBytes` (allowlist, ≤ 2 MB, JPEG/PNG magic bytes)
      into the cache.
- [ ] `tagger.ts`: `ffmpeg -y -i in [-i cover] -map 0:a [-map 1 -disposition:v attached_pic]
      -c copy` (or `-c:a libmp3lame -q:a 0` for `mp3`) `-map_metadata -1` plus metadata from an
      **ffmetadata file** (title, artist joined by `; `, album_artist, album, track `n/N`, disc,
      date, ISRC, comment = Spotify URL, lyrics when `embed`) → `<final>.lightning-tmp.<ext>` →
      `rename` → final.
- [ ] **Spike (blocking D10):** for Opus, write `METADATA_BLOCK_PICTURE` (the FLAC picture block,
      base64) into the ffmetadata file. Check that the cover shows in Apple Music, VLC and Foobar
      (or Strawberry on macOS). If any of them fails, set `auto` to M4A for YouTube and remove
      the Opus cover path. Record the result in this task's checkbox.
- [ ] Tests (Node-only, real `ffmpeg-static`): generate 3 s of a sine wave as Opus, M4A and FLAC
      with ffmpeg, tag each, read the tags back with `ffmpeg -i`, check verify's badge, and check
      that an HTML file renamed `.flac` is rejected and a 30 s file expected at 145 s is rejected.

**Done when:** the tests pass and the spike result is recorded.

### Task 6: Job manager and persistence

**Files:** create `src/main/spotify/options.ts`, `src/main/spotify/library.ts`,
`src/main/spotify/paths.ts`, `src/main/spotify/jobs.ts` and `e2e/spotifyJobs.spec.ts`.

- [ ] `options.ts`: load and merge with defaults, save, secrets through `safeStorage`;
      `getSecret(which)` is used in main only.
- [ ] `paths.ts`: `jobDir(options, head)` and `trackFileName(options, meta, index, ext)`, using
      `fitFileName` from `src/shared/fileNames.ts` with a sanitizer for reserved names and the
      Windows 250-character guard. A containment check is applied to the final path.
- [ ] `library.ts`: `lookup(id)`, `record(id, path)`, and a prune registered with `addFinishedSource`.
- [ ] `jobs.ts` (`SpotifyJobManager`, modelled on `YoutubeJobManager`):
  - [ ] `load()`: read `jobs.json`; for each unfinished job, read `state.json` and reset in-flight
        tracks to `queued`; delete `.lightning-tmp*` in each job folder.
  - [ ] `start(probe, selected, dir)`: check the folder is writable and the free space (estimate
        tracks × 4.5 MB, warn below 1.2× through the result `warning`); write the meta file;
        build states with `dupOf` and `skipped` for unavailable tracks; apply `dedupe` through the
        library.
  - [ ] A global worker pool of `options.concurrency` slots, shared by all jobs and FIFO by job
        `createdAt`; then `runTrack` (2.3).
  - [ ] Pause, resume, cancel, retry and remove on lists of job ids; `hold` and `releaseHold`.
  - [ ] Summary maths: counts, bytes, speed (sum of in-flight speeds, smoothed over 3 s), and
        ETA from the bytes done per finished track × remaining tracks.
  - [ ] Change routing: summary → `onSummary` (throttled); state → dirty set → `onPatch` when
        this job is watched; state file flush on the 2 s timer.
  - [ ] Finishing: write the `.m3u8` (relative paths, `#EXTINF:<sec>,<artist> - <title>`) when
        `writeM3u` is on; `onFinished` → notification; record in the library.
  - [ ] `before-quit`: pause everything in place (no status change to `paused`, so a relaunch
        continues the job) and flush synchronously.
- [ ] Tests with a fake provider (injected): 50 tracks run with concurrency 3; a pause during the
      run leaves no temp files; resume finishes them; a `hold` at track 3 touches only the
      in-flight tracks, and `releaseHold` continues; three transient network failures in a row
      → `offline`; a simulated crash (drop the manager without flushing, then load again) →
      continues with no duplicate final files; for a 5,000-track job, `state.json` is written
      ≤ 1 time per 2 s (count the writes).

**Done when:** the tests pass.

### Task 7: IPC handlers and main-process wiring

**Files:** create `src/main/ipc/spotifyHandlers.ts`. Modify `src/shared/ipc-channels.ts`,
`src/shared/ipc-contract.ts`, `src/preload/index.ts`, `src/preload/globals.d.ts`, and `src/main/index.ts` (register handlers and
`before-quit`), `src/main/externalActivity.ts`, `src/main/appMenu.ts`, `src/main/clipboardWatcher.ts`,
`src/main/openLinks.ts`, `src/main/localApi.ts`, and the extension's `background.js`.

- [ ] Handlers for every row of 2.2, through `handle()` from `ipcHelpers.ts`. Validate inputs (ids
      are strings matching the job map, indexes are integers in range, `count ≤ 500`).
- [ ] `createJobThrottler<SpotifyJobSummary>({ channel: spotifyJobUpdated, onReport: reportSpotify })`.
- [ ] `externalActivity.ts`: `reportSpotify(summary)` → one tray row per running job, titled
      "Spotify · <title> · done/total".
- [ ] `appMenu.ts`: a "Spotify" item → app command `open-spotify`.
- [ ] `clipboardWatcher.ts`: a `spotify: boolean` option (default false) and an entry kind
      `spotify`. Check it before the file check, since a Spotify link is an `https` page. One link
      → notification "Download from Spotify?" with the link (no probe in the background);
      clicking it → `spotify-link`. History entries open the Spotify dialog.
- [ ] `localApi.ts`: in the `/v1/download` route, `isSpotifyUrl(url)` → `onSpotify(url)` →
      `{ ok: true, route: 'spotify' }`, behind the same feature flags as video.
- [ ] Extension (`extension/background.js`): send `open.spotify.com` page links through the same
      route. Keep that change separate from the extension edits already in the working tree.
- [ ] `openLinks.ts` (`acceptedLink`): also accept a Spotify URL, so
      `open -a Lightning 'https://open.spotify.com/…'` and argv on Windows and Linux land in the
      Spotify dialog. This is the CLI- and agent-friendly entry; check that macOS delivers it
      through `open-url`.
- [ ] When the YouTube cookie options change, call `spotifyJobs.releaseHold('youtube-signin')`.

**Done when:** `npm run typecheck` and `npm run lint` pass, and a dev run (`npm run dev`, by the
user or with their OK) shows the IPC calls answering from the DevTools console.

### Task 8: Renderer store, events and virtual list

**Files:** add `@tanstack/react-virtual` to `package.json`. Create
`src/renderer/src/store/useSpotifyStore.ts`, `src/renderer/src/hooks/useSpotifyEvents.ts` and
`src/renderer/src/components/spotify/VirtualRows.tsx`.

- [ ] Store: `summaries: Record<string, SpotifyJobSummary>`, `order: string[]` (newest first),
      `watched: { jobId; tracks; states: SpotifyTrackState[] } | null`, `hold`, `status`,
      `filter: 'all' | 'active' | 'finished' | 'failed' | 'attention'`, `search`, `selected: Set<string>`,
      `options`. Actions wrap the IPC calls. `applyPatch` replaces the changed states by `i`
      inside one `set`, with a new array only for the watched list.
- [ ] Events hook: status, list, summary updates, patches, hold, and removals; reload on
      `onHistoryChanged` (as `useYoutubeEvents` does).
- [ ] `VirtualRows`: a generic `useVirtualizer` wrapper, 44 px fixed rows, overscan 10,
      `role="treegrid"` container, keyboard focus kept on the active row index (roving tabindex).

**Done when:** typecheck passes and a mocked store with 5,000 track states scrolls in a dev build
without dropped frames (checked with the Performance panel, with the user's OK).

### Task 9: Spotify screen and rows

**Files:** create `src/renderer/src/screens/SpotifyScreen.tsx`,
`src/renderer/src/components/spotify/SpotifyGroupRow.tsx`, `SpotifyTrackRow.tsx`,
`SpotifyBadge.tsx`, `SpotifyIcon.tsx`, `SpotifyHoldBanner.tsx`, `spotifyRowModel.ts` and
`spotifyErrors.ts`. Modify `src/renderer/src/App.tsx`, `src/renderer/src/components/AppSidebar.tsx`,
`src/renderer/src/store/useAppStore.ts` (view `{ name: 'spotify' }`) and
`src/renderer/index.html` (CSP).

- [ ] `App.tsx`: a `view.name === 'spotify'` branch; accent `#1db954` with onsolid `#000000`; the
      app commands `spotify-link` (open the add dialog with the URL) and `open-spotify`; and
      `sectionName` extended at line ~258.
- [ ] `AppSidebar.tsx`: a fourth tab (icon `SpotifyIcon`). Set the highlight width to
      `calc((100% - 6px) / 4)` and `sectionIndex` 3 (lines ~357–453, including the collapsed
      `translateY`). Filters: All, Active, Finished, Failed, **Needs attention**, with counts.
- [ ] CSP `img-src`: add `https://i.scdn.co https://mosaic.scdn.co https://*.spotifycdn.com`.
- [ ] `SpotifyScreen`: `ListTopBar` (Add link, Pause all / Resume all, search, Options), the hold
      banner, the empty state, and the virtual list mixing group rows and, under the one expanded
      group, track rows. The `@container` column rules are the same as YouTube's
      (`eta ≥ 820px`, `added ≥ 940px`).
- [ ] `SpotifyGroupRow`: chevron, cover (32 px, rounded), title (`dir="auto"`), a line like
      "1,204 / 5,031 · 12 no match · 5 skipped", the partial note, `RowProgressLine`, and
      `StatusCell`, `SizeCell`, `SpeedCell`, `EtaCell` and `AddedCell` via a `RowInfo` from
      `spotifyRowModel.ts`. Row actions: Pause/Resume, Retry failed, Open folder, Export
      .m3u8, Copy Spotify link, Remove….
- [ ] `SpotifyTrackRow`: #, title and artists (`dir="auto"`), `SpotifyBadge`, status (with
      "Same as #12" for `dupOf`), size, and a per-row progress line. Actions: Retry, Open, Reveal,
      Copy Spotify link, and "Search on YouTube Music" for `no-match`.
- [ ] `SpotifyBadge`: lossless → accent outline, label `FLAC 24/96 · Lossless`; lossy → neutral,
      `OPUS 141k · YouTube`; `aria-label` in full words.
- [ ] `SpotifyHoldBanner`: `youtube-signin` → embeds `YoutubeSignInFix` with
      `onFixed = releaseHold`; `offline` → a countdown and "Try now"; `disk-full` → "Free some
      space, then Resume"; `engine` → "Waiting for the YouTube engine".
- [ ] Selection: checkboxes on group rows only; `useSelectionShortcuts({ ids: visibleJobIds, … })`;
      Space pauses or resumes the selection; Delete opens Remove; Enter toggles the expansion.
- [ ] Expanding a group calls `spotifyWatchJob(id)`; collapsing it, or leaving the screen,
      calls `spotifyWatchJob(null)`.

**Done when:** typecheck passes, and in a dev run with a mocked 5,036-track job the expanded
group scrolls smoothly and the summary line updates.

### Task 10: Add dialog

**Files:** create `src/renderer/src/components/spotify/SpotifyAddDialog.tsx`. Modify
`src/renderer/src/components/NewDownloadDialog.tsx` and `MultiLinkDialog.tsx` (redirect Spotify
URLs).

- [ ] Steps in one dialog (`ui/dialog`, styled like `YoutubeAddDialog`):
  - **Link:** a field, pre-filled from the clipboard only when the clipboard switch allows it
    (same rule as commit `375172c`).
  - **Reading:** a progress line ("Reading playlist… 2,300 / 5,036", `aria-live="polite"`) and Cancel.
  - **Review:** a header (cover, title, owner, "5,036 tracks · 5 can't be downloaded · 1,204
    already downloaded", the partial note, and the source when it isn't the API); a virtual
    picker that pulls `spotifyProbeTracks` in pages of 500 as the user scrolls; a search box;
    select all, none, or "Not yet downloaded"; the folder (via `chooseDestinationFolder`); a
    provider summary ("YouTube Music · lossy (Opus ~130 kb/s)") linking to Options; and Start.
- [ ] A single-track link skips the picker: header, folder, Start.
- [ ] Errors map each `SpotifyMetaErrorCode` to one sentence plus a next step:
  - `private` → "Lightning can only read public playlists. Make this one public in Spotify, then try again."
  - `not-found` → "This link doesn't lead to a track, album or playlist. Check it and try again."
  - `unsupported-kind` → "Artist, podcast and profile links aren't supported. Open an album or playlist and copy its link."
  - `schema` → "Spotify changed how its web player works. Update Lightning, or add your own Spotify app key." (with a button to Options)
  - `bad-key` → "Spotify didn't accept your app key. Check it in Options." (with a button)
  - `rate-limited` → "Spotify asked Lightning to slow down. Trying again in {seconds} s." (retries on its own)
  - `network` → "Couldn't reach Spotify. Check your connection or proxy, then try again."
- [ ] `NewDownloadDialog` and `MultiLinkDialog`: a pasted Spotify URL opens `SpotifyAddDialog`
      instead, as YouTube URLs do.

**Done when:** a mocked e2e (Task 13) goes paste → progress → select 10 → Start → rows.

### Task 11: Options sheet and Settings

**Files:** create `src/renderer/src/components/spotify/SpotifyOptionsSheet.tsx` (exports
`SpotifyOptionsPanel` + Sheet). Modify `src/renderer/src/components/SettingsDialog.tsx`,
`src/renderer/src/components/settings/searchIndex.ts` and
`src/renderer/src/components/settings/ClipboardSettings.tsx`.

- [ ] Panel sections:
  - **Saving:** folder, folder per collection, file name pattern (with a live example), container
    (FLAC disabled with the note "Only for lossless sources"), embed cover, `.m3u8`.
  - **Sources:** the provider order list (drag handle plus up/down buttons for keyboard use,
    checkbox each; `server` and `tool` show "Coming soon" in v1); match strictness.
  - **Spotify app key:** Client ID field, secret field (write-only; shows "Saved" when set),
    "Test key" button, and a link to the Spotify developer dashboard with a two-line how-to.
  - **Duplicates:** copy, skip or download.
  - **Speed:** concurrency 1–4.
- [ ] Reuse the `SettingsStyle` context pattern from `YoutubeOptionsSheet.tsx`: export the
      context from a shared file instead of copying it, since both sheets need it now.
- [ ] `SettingsDialog`: a "Spotify" page (color `#1db954`, icon), a "Spotify options" entry in
      General, and the note "Used by every new Spotify download."
- [ ] `searchIndex.ts`: entries for every option, plus Clipboard → "Spotify links".
- [ ] `ClipboardSettings.tsx`: a "Spotify links" toggle bound to the clipboard watcher's `spotify` option.

**Done when:** the panel renders the same in the Sheet and in Settings (screenshots of both),
and settings search finds "Spotify", "ISRC", "client id" and "m3u".

### Task 12: i18n

**Files:** create `src/shared/i18n/locales/fa/spotify.ts` and `src/shared/i18n/locales/ru/spotify.ts`;
register them in each locale's `index.ts`.

- [ ] Every new string goes through `t()` or `tn()`. Russian plurals use three forms through `tn`'s
      vars, as in the existing `youtube.ts`.
- [ ] RTL: logical properties only (`ps-`, `pe-`, `ms-`, `me-`, `start-`, `end-`); mirror the
      chevron; numbers, sizes, durations and badges in `dir="ltr"` spans.

**Done when:** `node scripts/i18n-check.mjs` exits 0, and an `fa` screenshot of the screen and
the dialog shows correct mirroring.

### Task 13: Tests (mocked UI)

**Files:** create `e2e/spotify.spec.ts` (Electron, mocked main through the existing e2e harness
used by `e2e/download.spec.ts`).

- [ ] Paste a link → progress → review → select 10 → Start → 10 rows, a summary, and the badge after "done".
- [ ] Hold banner on a sign-in error; "Retry" after the fix releases it.
- [ ] Filter counts; Needs attention; search.
- [ ] Remove with and without files.
- [ ] The sidebar tab highlight sits under the fourth tab in LTR and RTL.

**Done when:** they pass when run with the user's OK (they open Electron windows; see memory
"No focus-stealing tests").

### Task 14: v1.1 providers and extras (after v1 ships)

**Files:** create `src/main/spotify/providers/server.ts`, `src/main/spotify/providers/tool.ts`,
`src/main/spotify/lyrics.ts` and `e2e/fixtures/spotify-server.mjs`.

- [ ] `server`: the base URL must be `https:`, or `http:` to loopback or a private range (10/8,
      172.16/12, 192.168/16, fc00::/7). Redirects are followed only within the same origin. Stream
      to the temp folder with a 200 MB cap. `text/*` content is rejected. Then verify (±3 s).
      `401` → `fatal` ("Check the server key").
- [ ] `tool`: the executable is chosen through `spotifyPickTool` (a file dialog in main); args
      are a JSON array where `{spotifyUrl}`, `{isrc}` and `{outDir}` must be whole elements;
      `spawn(path, args, { shell: false, cwd: outDir, env: minimal })`; 10-minute timeout; exactly
      one audio file → verify; otherwise `failed`.
- [ ] `lyrics.ts`: LRCLIB `GET /api/get?artist_name&track_name&album_name&duration`, with a
      `User-Agent` of `Lightning (https://github.com/<repo>)`. `syncedLyrics` → `.lrc` next to the
      file, or embedded. Failure is ignored.
- [ ] Fixture tests: HTML-200, a 30 s preview, a redirect to another host and a fake FLAC are
      each **rejected**; tool arguments with spaces and quotes arrive untouched; a tool that
      writes two files or none → `failed`.

### Task 15: Live smoke test and release

- [ ] T1 and PL2 with cookies → 5/5, every Δ ≤ 2 s, tags and cover visible in Finder Get Info
      and Apple Music.
- [ ] PL1 in full: no UI stall; quit at ~300 tracks, relaunch, it continues; no duplicates.
- [ ] Remove the YouTube cookies mid-run → one banner, zero `failed`; fix → it continues.
- [ ] Airplane mode mid-run → `held: offline`; recovers on its own.
- [ ] The `fa` UI with a Persian playlist; `ru` plurals.
- [ ] A path near 250 characters on Windows (VM or CI).
- [ ] `npm run typecheck && npm run lint && node scripts/i18n-check.mjs`, plus the Spotify specs.
- [ ] Build, delete `dist/mac*` and every other `*.app` in `dist/`, install only into
      `/Applications`, and check that `mdfind "kMDItemFSName == 'Lightning.app'"` lists just that one.

---

## 5. Order and size

| Task | Depends on | Size |
|---|---|---|
| 1 Shared types | – | S |
| 2 Metadata | 1 | L |
| 3 Matching | 1 | M |
| 4 YouTube provider | 1, 3 | M |
| 5 Verify and tag (+ spike) | 1 | M |
| 6 Job manager | 2, 4, 5 | L |
| 7 IPC and wiring | 6 | M |
| 8 Store and virtual list | 7 | M |
| 9 Screen and rows | 8 | L |
| 10 Add dialog | 8 | M |
| 11 Options and Settings | 7 | M |
| 12 i18n | 9–11 | S |
| 13 Mocked e2e | 9–11 | M |
| 14 v1.1 | 15 | M |
| 15 Smoke and release | 1–13 | S |

Tasks 2, 3 and 5 don't depend on each other, so they can be done in parallel after Task 1.

---

# Phase 2 (planned 2026-12-02)

Shipped since phase 1 (rc.49 → rc.55):
- format choice, duplicate warning and source test in the add dialog
- YouTube's own search API, with YouTube Music tried first
- fresh sign-in from the extension, and the "Get sign-in from browser" button
- recall-based matching
- SoundCloud as a second source
- yt-dlp's onedir build on macOS (0.2 s start instead of 16 s)
- WebM/Opus accepted by the file check

Phase 2 has three tracks. They are independent and can run in parallel, except where noted.

## P2-A. Spotify on the web, in the extension

**Goal:** on `open.spotify.com`, one click sends a track, album or playlist (or a selection of
tracks) to Lightning's Spotify section. It works the same way the YouTube and TikTok select
mode does today.

**Content script `extension/spotify-page.js`:**
- **Where it runs:** add `https://open.spotify.com/*` to `content_scripts` in `manifest.json`,
  at `document_idle`, using `i18n.js`.
- **Header button:** a floating "Download with Lightning" button sits in the page header area,
  anchored to Spotify's action bar (`[data-testid="action-bar-row"]`). It falls back to a fixed
  pill at the bottom-right when that selector misses. It sends the current page's canonical
  URL (from `location.pathname`: `/track|album|playlist/<id>`).
- **Select mode:** a checkbox is added to each track row (`[data-testid="tracklist-row"]`, or
  `[role="row"]` inside `[data-testid="playlist-tracklist"]`). There is one sticky bar: "N
  selected · Download". It sends `{ url, indexes }` or `{ trackIds }`. The selector set lives in
  one table at the top of the file, so a Spotify markup change is a one-line fix.
- **Track row menu:** a small Lightning icon appears on row hover, to download that one track.
- **Watching the page:** a `MutationObserver` reacts to client-side navigation (Spotify is a
  SPA), with a 300 ms debounce, and removes itself when the page leaves a supported route.

**Right-click menu (`background.js`):**
- "Download with Lightning (Spotify)" on links that match `open.spotify.com/(track|album|playlist)/…`
  and on `spotify:` URIs.
- It is also on the page itself when the tab is on one of those routes.

**App side:**
- **New route:** `POST /v1/spotify` in `src/main/localApi.ts`, body
  `{ url, trackIds?: string[], start?: boolean }`. It sits behind the same feature flags as
  video, and each call is validated with `parseSpotifyRef`.
- **The dialog:** without `start`, it opens the Spotify add dialog with the URL, and `trackIds`
  pre-selects exactly those rows. A new optional `preselect` in the `spotify-link` app command
  carries them.
- **"Download now" (`start: true`):** it starts straight away with the saved format and
  folder, as the YouTube batch route does, and reports through the tray.
- **Duplicate rule:** the extension shows the app's answer, for example "Sent 37 tracks · 5
  already downloaded, skipped". The route returns the counts from `spotifyCheckExisting`.

**Popup:** on a Spotify tab, the popup's top action is "Download this playlist/album/track",
with a count when the page exposes one, and "Select tracks…".

**Tests:**
- Node specs for the route (validation, preselect, start) with a fake job manager.
- A static spec in `e2e/` that runs `spotify-page.js` against saved HTML fixtures of a track
  page, an album and a playlist (jsdom is not available, so use Playwright's `page.setContent`
  in a plain browser context; no Electron window). It checks that buttons and checkboxes
  appear and that the right message is sent.

**Done when:** on a real playlist page in Arc, Select → 5 rows → Download opens Lightning's
dialog with exactly those 5 ticked, and "Download now" starts them.

## P2-B. Extension: modern UI and UX, in step with the app

**Goal:** the popup and the on-page UI look and behave like Lightning itself (same tokens,
typography, radius, motion and accent per site) and do more with fewer clicks.

**1. Design tokens shared with the app:**
- A build step, `scripts/extension-tokens.mjs`, reads the app's CSS variables (colours,
  radius, spacing, font stack, focus ring) and writes `extension/tokens.css`. `popup.css` and
  the injected UI (in a Shadow DOM, so pages can't restyle it) use only those variables.
- Light and dark follow the browser (`prefers-color-scheme`).
- The accent follows the site, like the app's sections: YouTube `#e53935`, TikTok
  `#fe2c55`, Spotify `#1db954`, everything else the app accent.

**2. Popup layout** (360 px wide, one column, top to bottom):
- **Header:** Lightning logo, the connection chip (Connected · Lightning 1.0.0-rc.xx / Not
  running → "Open Lightning" / Pairing needed → "Pair"), and a settings gear.
- **This page card:** it changes with the site:
  - **YouTube or TikTok:** Download video, Select videos.
  - **Spotify:** Download playlist/album/track, Select tracks.
  - **Any page:** Find media on this page, plus a list of found files with size, type and a
    Download button each.
- **Sign-in card:** "YouTube sign-in: saved in Lightning · 2 min ago" with "Send fresh
  sign-in". It is the same action as the app's "Get sign-in from browser" button.
- **Recent card:** the last 5 jobs from Lightning, with progress bars, through a new local API
  route `GET /v1/activity`. It is read-only, and clicking a row focuses that job in the app.
- **Options:** cookie mode, minimum size, never-for-these-sites. These move to an options page
  (`options.html`, opened from the gear) with live saving, so there is no Save button any more.

**3. UX rules:**
- Every action gives feedback in place within 150 ms: a spinner on the button, then a check
  or an error with a fix.
- No action needs the popup to stay open: work continues in `background.js`, and the result
  comes as a notification.
- **Keyboard:** Tab order and Enter/Space work on every control; Esc closes the page overlays.
- Strings are added to the extension's `i18n.js` for en, fa and ru. The fa layout is RTL with
  logical CSS.
- **Accessibility:** `aria-live` for status, visible focus rings, contrast checked (4.5:1).

**4. Behaviour in step with the app:**
- The extension reads the app's language and theme from the existing settings response
  (`features()`), so it matches what the user chose in Lightning.
- The extension version and the app's bundled version keep the same "reload when newer" rule as
  today. Add a visible "Updated to 1.0.x" toast after a reload.

**Files:**
- `popup.html`, `popup.css` and `popup.js` are rewritten in plain modules, with no framework.
  The extension stays dependency-free.
- `options.html` and `options.js` are new.
- `ui-kit.js` is new: a small Shadow-DOM component kit (button, chip, toast, checkbox, bar)
  shared by `youtube-select.js`, `page-select.js` and `spotify-page.js`.

**Tests:**
- Playwright runs the popup HTML in a plain Chromium context with `chrome.*` stubbed, so no
  extension install is needed. It renders each state (connected, not running, pairing, each
  site card).
- An axe-core check, if it can be added without a runtime dependency (dev only).

**Done when:** the popup and the in-page bars match the app's look in light and dark, en and fa,
and every action from the old popup is still reachable.

## P2-C. Lossless and hi-res audio

**Where we stand (unchanged from decisions D1/D2):** Lightning does not ship lossless mirror
lists or remote manifests, and does not decrypt or bypass any service's DRM. Lossless
therefore comes from sources the user owns or runs. The work here makes that path first-class,
easy, and honest about quality.

**1. "Your own server" provider (Task 14, now scheduled):**
- **Contract:** `GET {base}/v1/track?isrc=&spotifyId=&quality=hires|lossless`, with Bearer key
  → audio, or 404.
- **Options:**
  - A connection test that fetches the server's `/v1/health` and shows its name and the
    qualities it offers.
  - A "Prefer for lossless" switch.
  - A quality ladder (Hi-Res 24-bit → Lossless 16-bit → whatever it has).
- **Validation:** magic bytes, duration within ±3 s, and the real codec, bit depth and sample
  rate from ffmpeg. A file that claims FLAC but holds lossy-band-limited audio is flagged.
  The flag comes from a cheap spectral check with ffmpeg: measure the energy above 16 kHz
  (a `highpass=f=16000,astats` pass). If there is almost none, the file is marked "Lossless
  container, lossy source" instead of Lossless.

**2. "External tool" provider (Task 14):**
- **Contract:** a user-installed executable chosen with a file picker, a fixed argument
  template, no shell, a 10-minute timeout, and exactly one audio file out. It then goes through
  the same validation as above.
- **Presets:** a "Presets" menu can import a preset JSON (tool name, argument template,
  expected output) that the user brings. Lightning ships the format and no presets for
  third-party services.

**3. Local library:**
- **Setting:** a "Use my music library" option. Point it at folders (for example a FLAC
  collection).
- **Index:** Lightning indexes them once: tags (ISRC, artist, title, duration) through ffmpeg,
  stored in `userData/spotify/library-index.json` and refreshed incrementally on file changes.
- **Matching:** a Spotify track that matches an indexed file (ISRC first, then artist + title
  + duration ±2 s) is copied or linked from there instead of downloaded.
- **Why:** this is the most reliable lossless path for people who already own the music.

**4. Output and quality UI:**
- **Containers:** FLAC and ALAC (M4A) come back as choices, enabled only when the chosen source
  can give lossless. No transcode from lossy to lossless, ever (D9).
- **Hi-res options:** keep the original sample rate and bit depth; or "Make it 16/44.1"
  (dither with `aresample=resampler=soxr:dither_method=triangular`) for players that can't
  play 24/96. ALAC is written by ffmpeg `-c:a alac`, with tags and cover as for M4A.
- **Badges:**
  - Lossy sources stay neutral: `OPUS 140k · YouTube`.
  - Lossless sources get the accent: `FLAC 16/44.1 · Lossless`, `FLAC 24/96 · Hi-Res`.
  - The add dialog's Source row shows the best quality each enabled source can give for the
    test track.
- **Per-job quality rule:**
  - "Best available": try the sources in order and keep the highest quality.
  - "Lossless only": tracks without a lossless source become "No lossless source" (and can
    be retried later, or downloaded lossy with one click).
  - "Fastest": first source that works.

**5. Tests:**
- Server provider against a fixture server: HTML-200, a 30 s preview, a redirect to another
  host, a fake FLAC (band-limited), and real 16- and 24-bit files.
- Tool provider: arguments with quotes and spaces, zero or two output files.
- Library index: ISRC and fuzzy matching.
- ALAC and 16/44.1 conversion.
- The quality-rule state machine.

**Done when:** with a test server serving real FLAC, a playlist downloads as `FLAC 24/96 ·
Hi-Res` where available and falls back according to the rule. The badges and the log show
the real quality of every file.

## Order and size

| Item | Depends on | Size |
|---|---|---|
| P2-A route + dialog preselect | – | M |
| P2-A content script + menus | route | M |
| P2-B tokens + ui-kit | – | M |
| P2-B popup + options page | ui-kit | L |
| P2-A on-page UI on ui-kit | ui-kit, content script | S |
| P2-C server + tool providers | – | M |
| P2-C quality check + ALAC + hi-res options | providers | M |
| P2-C local library index | – | M |
| P2-C quality rule + UI | all P2-C | M |

These can run in parallel from the start: the P2-A route, the P2-B tokens, and the P2-C
providers and library.
