# Upstream: Plexo (anmolkapil/plexo)

Lightning is a fork of Plexo. Plexo is the parent repository on GitHub
(`gh repo view alisinaee/Lightning --json parent` shows it). Plexo keeps shipping core and bug
fixes, and we pull the safe ones into Lightning. This file is the job description for that work,
so any agent or person doing it follows the same steps.

## Remotes

- `origin` = `https://github.com/alisinaee/Lightning.git` (ours)
- `upstream` = `https://github.com/anmolkapil/plexo.git` (Plexo)

If `upstream` is missing: `git remote add upstream https://github.com/anmolkapil/plexo.git`

## Fetch

Fetch the branch only. Do not fetch Plexo's tags: its `v1.0.0-rc.*` tags clash with ours and
git refuses to overwrite them.

```bash
git fetch upstream main --no-tags
```

## Find what is new

Plexo's latest release tags are listed with `git ls-remote --tags upstream`. The unported work is
the commits on `upstream/main` that our history does not contain:

```bash
git log --since=<date of last sync> --no-merges --format='%h %ad %s' --date=short upstream/main
```

Use the date of the last port we made from Plexo (the newest "Port upstream" commit on `main`,
`git log --grep=upstream -i`). Plexo's merge commits are not ported directly: their commits are.

## Decide: safe to take

Take a Plexo commit only when all of these hold:

1. It is a fix, a performance change or a small core change. Skip features that Plexo builds
   for its own product direction (Usenet, Telegram, landing page, website, funding, CNAME, extension
   store listings, privacy page), unless the user asks for them.
2. It applies cleanly: `git merge-tree --write-tree --merge-base=<sha>^ HEAD <sha>` exits 0.
3. It does not touch files with uncommitted work on `main` (compare `git status --short`).
4. Typecheck and the e2e specs that cover the area pass (see below).

Commits that conflict are not taken blindly. Port them by hand, keeping our code, and mention it
in the commit message. Report conflicts to the user rather than guessing.

## Rebrand rules when porting

Lightning renamed Plexo. When a ported commit uses Plexo names, rename them to our names:

- The e2e fixture is `lightning`, not `plexo` (`e2e/fixtures.ts`).
- The app is `Lightning`; keep our bundle ids, product names and URLs.
- Do not bring Plexo's website, landing page or release URLs (`getplexo.app`).

## Apply

Cherry-pick in the upstream order, with `-x` so the source is recorded:

```bash
git rev-list --reverse --no-merges upstream/main | grep -E '^(<sha1>|<sha2>)' | xargs git cherry-pick -x
```

Cherry-pick needs no uncommitted changes in the files it touches. Keep the user's uncommitted work
out of these commits.

## Verify

```bash
npm run typecheck:node && npm run typecheck:web
npx eslint <changed files>
npx playwright test <specs for the touched area>
```

The e2e specs run the built app; they take a few minutes. Run the ones named after the touched
code (download, probe, torrent, format, youtube).

## Record

After a sync, update the status below with the upstream commit reached and the date, and list
the commits that were skipped on purpose with the reason.

## Status

- Last upstream commit reviewed: `31ac18d` (Plexo `main`, 2026-12-20)
- Reviewed on 2026-12-22. Ported by hand: `35f4fa2` (manifests and settings are flushed to disk
  before they replace the old copy, and a damaged or missing manifest is restored from the
  checkpoint beside it). Ours differs: the reading is in `readManifest` in `downloadManager.ts`.
  `f2101a7` (undecodable `filename*`) is Plexo's merge of pull request #328, already ours.
  Skipped: `407ac16` (torrents saved to a Windows drive root: we ship macOS only), `31ac18d`
  (category folders) and `7869937` (launch at login), which are features, and `eca498b`
  (localization: we have our own). Bundled cores: yt-dlp moved to `2026.12.12`; tdl `v0.20.4` is
  still the latest release; the Spotify web-player TOTP secret is still version 61. npm dependencies
  moved to the newest versions inside their ranges (Electron `44.13.3`); major upgrades were not
  taken.
- Previously reviewed: `a5f9720` (Plexo `main`, 2026-12-08)
- Checked again on 2026-12-11: no new commits. Ported by hand from Plexo's open pull request #328
  (`343e98e`, not merged there yet): a `filename*` that can't be decoded no longer hides a usable
  `filename=`. Ported by hand at the user's request: `219755f` (proxy passwords sealed,
  in `src/main/proxyPasswords.ts`). Ours differs: a password is opened when a connection uses the
  proxy, not when the settings load, as the keychain can prompt; the menu-bar panel is not sent them
  either; without a keychain they stay as they are, like a download's sign-in, instead of lasting
  only until the app quits. Of `d4d3168`, only its lower limit of 4 downloads at once is not ours; sharing Auto streams is.
  Bundled cores are still the latest (yt-dlp `2026.12.06`, tdl `v0.20.4`); npm: Playwright
  `1.66.0`, react-virtual `3.14.34`, `@types/node` `22.20.8`.
- Reviewed on 2026-12-09. Nothing to port: `a5f9720` is a sponsor slot on Plexo's landing page
  (their product). Bundled cores: yt-dlp `2026.12.06` and tdl `v0.20.4` are still the latest
  releases; the Spotify web-player TOTP secret is still version 61. npm dependencies moved to the
  newest versions inside their ranges (Electron `44.12.2`); major upgrades were not taken.
- Previously reviewed: `369c0a8` (Plexo `main`, 2026-12-05)
- Reviewed on 2026-12-06. Nothing to port: `369c0a8` is Plexo's landing page (their product).
  Bundled cores: yt-dlp moved to `2026.12.06`; tdl `v0.20.4` is still the latest release; the
  Spotify web-player TOTP secret is still version 61.
- Previously reviewed: `0b86955` (Plexo `main`, 2026-11-30)
- Reviewed on 2026-12-05. Ported by hand at the user's request: `d08f945` (Refresh link (forced):
  no byte check, takes the new link's ETag and date, downloads partial blocks and the last 4
  finished ones again, pauses a running download first). Ours differs: the action is in the row
  menu (`refreshLinkOf` in `rowActions.ts`), the Fix link dialog keeps "Continue download", strings
  are translated, and sign-in typed into the link still carries over. Skipped: `eff2c2c` (CI and a
  torrent folder-tree test we don't have), `b777a06`, `32021a6`, `bd6618a`, `33e67dd`, `0b86955`
  (Plexo 1.0 welcome, update button redesign, release, README: their product). Bundled cores
  checked the same day: yt-dlp `2026.11.23` and tdl `v0.20.4` are the latest releases; the Spotify
  web-player TOTP secret is still version 61 (matches `src/main/spotify/webPlayerKeys.ts`).
- Previously reviewed: `38680b3` (Plexo `main`, 2026-11-25)
- Synced on 2026-11-26: cherry-picked `399a395` (keep Retry-After out of probe test); ported by
  hand `79fe5d1` + `38680b3` (pasted .torrent path with quotes or forward slashes; no .nzb) and
  `9451db6` (Electron security advisories: we went to `^44.11.6`). Skipped: `e48f0ca` (Windows
  adapter pinning: we ship macOS only and it conflicts in four files), `ae8fc26` (queue reordering,
  a feature), `7825a72` (Sentry and Plexo onboarding, their product).
- Previously reviewed: `ec6dc5d` (Plexo `main`, 2026-11-18)
- Ported by hand on 2026-11-23 (all conflicted): `88470e9` (no split of a part waiting on its
  writer), `b485bb3` (fresh signed link), `0e5d922` (torrent names Windows can't take).
  Already ours: `933d46f` (Basic auth in a link). Not needed: `fe243f8` (we have no such menu guard).
- Skipped on 2026-11-23: `219755f` (proxy passwords sealed; conflicts in six files, needs the user's
  decision), `3bac4da` (Linux tethering, conflicts in five files), `ec6dc5d`, `379d950`, `86daa81`,
  `ebb970d`, `2a02965` (Telegram and Usenet code we do not have), and the features, tests and docs.
- Ported from Plexo in the last sync (all clean, all verified with the e2e specs above):
  `fd22a88`, `3eba463`, `481e529`, `022ef29`, `3f4c908`, `6c72334`, `899d99b`, `da179d6`
  (landed as `033536f`, `f509663`, `35da209`, `464066e`, `d743b11`, `19dccbf`, `1a1fa86`, `c32c8b7`)
- Ported by hand in the sync after that (2026-11-07): `4397c76` (ranges after a redirect),
  `2d2132f` (range-reporting hosts), `7cc640e` (translated refusals during a transfer), `a101497`
  (NFC home path, smaller than upstream: no separator rewrite), and `b6b263a` (E2E count, cherry-picked).
- Already in our code, nothing to port: `884683f`, `7a9b1b4`, `7795d03`, `b258555`, `1b805b8`,
  `4995e05`, `c2e8a39`, `3947503`, `96e7ef1`, `e65fc4c`, `f928dac`, `7a06ad1`, `2ffd681`, `9ce20c7`,
  `e184f75`, `8cc15e4`, `f140129`, `5366a8c`, `84752c3`, `873cef9`.
- Skipped on purpose: `f060843` (new empty-network message is UI, not ported), `3f1133b`
  (tray and reveal features we never took), `ef81b53` (`calendar.tsx` deleted in our tree),
  `131c143` and `3272d6b` and `aac0b97` (test-only), `d4d3168` and `e8b84b6` rest and `746ccd5`
  (need the user's decision).
- Plexo features since the last sync, not taken: Usenet, Telegram Saved Messages, NZB, landing and
  website work.
