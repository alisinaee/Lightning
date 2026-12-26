<p align="center">
  <img src="resources/icon.png" alt="Lightning" width="120" />
</p>

<h1 align="center">Lightning</h1>

<p align="center">
  <strong>The download manager for slow, filtered and unstable internet.</strong><br />
  Use every network you have at once, find a DNS that works, and carry on where you stopped.
</p>

<p align="center">
  <a href="https://github.com/alisinaee/Lightning/releases"><strong>Download</strong></a> ·
  <a href="#why-lightning">Why Lightning</a> ·
  <a href="#features">Features</a> ·
  <a href="#install">Install</a> ·
  <a href="https://github.com/alisinaee/Lightning/issues/new/choose">Report a problem</a> ·
  <a href="README.fa.md">فارسی</a>
</p>

<p align="center">
  <a href="https://github.com/alisinaee/Lightning/releases"><img alt="Release" src="https://img.shields.io/github/v/release/alisinaee/Lightning?include_prereleases&color=d97706" /></a>
  <img alt="Platforms" src="https://img.shields.io/badge/macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-lightgrey" />
  <img alt="Licence" src="https://img.shields.io/badge/licence-MIT-blue" />
</p>

<p align="center">
  <img src="docs/screenshots/main.png" alt="Lightning's download list: four files downloading over Wi-Fi and Ethernet together, two finished" width="860" />
</p>

---

## Why Lightning

- **Your networks add up.** Wi-Fi, Ethernet, a tethered phone and a VPN can carry the same file together.
- **It finds a DNS that works.** Lightning tests DNS servers against the site you are downloading from, including Electro, Shecan and Begzar, and can pick the best one by itself.
- **It survives a bad connection.** Failed pieces are tried again, silent connections are replaced, and a dead link can be swapped for a fresh one without starting over.
- **One app for the rest.** Direct links, torrents, YouTube, Telegram and Spotify links.
- **It speaks your language.** English, Persian (right to left) and Russian.

### Lightning or Plexo?

Lightning started from [Plexo](https://github.com/anmolkapil/plexo) by Anmol Kapil, and still takes fixes from it. The idea of downloading over several networks, and much of the engine, comes from there.

- **Choose Lightning** if you need DNS testing, a VPN switch, or YouTube and Spotify links.
- **Choose Plexo** if you need Usenet, or want a signed macOS app and a stable release today.

### How several networks help

Your computer normally sends everything through one network, so a second one sits idle even when it is connected. Lightning splits a file into pieces and fetches them through each network in parallel.

```text
                 ┌── Wi-Fi ────────┐
                 │                 │
 File ──▶ split ─┼── USB tether ───┼──▶ one finished file
                 │                 │
                 └── Ethernet ─────┘
```

Faster networks take more pieces, so a slow one never holds the others back.

## Features

**Jump to:** [Networks](#networks) · [DNS, VPN and proxy](#dns-vpn-and-proxy) · [Reliable downloads](#reliable-downloads) · [Torrents](#torrents) · [YouTube and video](#youtube-and-video) · [Telegram](#telegram) · [Spotify links](#spotify-links) · [Browser extension](#browser-extension) · [Organising](#organising-your-downloads) · [Limits and schedule](#limits-schedule-and-power) · [Menu bar](#menu-bar-panel) · [Look and language](#look-and-language) · [Privacy](#privacy-and-troubleshooting)

### Networks

- **Several networks per download.** Choose **All**, **Auto** or single networks for one download, a group or the whole app.
- **Fast networks do more.** Pieces come from a shared queue, so a slow network never holds the others back.
- **See who did what.** Live speed and share for each network, and a map of every piece coloured by the network that fetched it.
- **Networks can come and go.** Turn one on or off during a download. One that changes address or wakes from sleep reconnects by itself.
- **Usage page.** Data used by each connection and each file, with charts.

<p align="center">
  <img src="docs/screenshots/details.png" alt="A download's details: Wi-Fi and Ethernet combined, speed over time, and a map of pieces coloured by network" width="860" />
</p>

### DNS, VPN and proxy

- **Choose a DNS** for the app, a group or one download. Built in: Electro, Shecan, Begzar, 403 online, Radar, Cloudflare, Google, Quad9, AdGuard and OpenDNS. You can add your own.
- **Test DNS for this site** tries each DNS on the link's real host and measures the servers it leads to.
- **Auto** remembers the best DNS for each site. A DNS that leads to a server with the wrong certificate is flagged and never chosen.
- **VPN switch.** Lightning detects your VPN and lets you decide whether downloads may use it.
- **Proxy.** One for the app's own requests, and a separate one for each network (HTTP, HTTPS or SOCKS).

<p align="center">
  <img src="docs/screenshots/dns.png" alt="The networks menu with the DNS list open: System DNS, Auto, Electro and Shecan" width="860" />
</p>

### Reliable downloads

- **Safe resume.** Pause, quit and continue later. Lightning checks that the file on the server is still the same before it resumes.
- **Self-healing.** Failed pieces are tried again, silent connections are replaced, and progress survives a crash or power cut.
- **Fix a dead link.** Paste a fresh link to the same file and carry on from where it stopped.
- **Force a new link.** When the server cannot prove the file is the same, you can still swap the link: Lightning downloads the last few pieces again and carries on.
- **Checksums.** Paste a SHA-256, SHA-1 or MD5 and the finished file is verified.
- **Sign-in, cookies and headers.** Basic auth, a Referer, cookies (paste or import `cookies.txt`), a User-Agent and extra headers for each download. They are never sent on to another host after a redirect.
- **Duplicate warning.** Tells you before you download something you already have.

### Torrents

- Open magnet links and `.torrent` files, and tick only the files you want.
- Watch peers, pieces and speed. Peers are reached over every network that is on.

### YouTube and video

- Save a video or only its audio, at the quality you pick, one at a time or as a playlist.
- When YouTube asks you to sign in, Lightning offers to use your browser's cookies.
- With the browser extension, find the video on other sites too, including `.m3u8` streams.

<p align="center">
  <img src="docs/screenshots/youtube.png" alt="The YouTube tab: videos downloading, queued, paused and finished" width="860" />
</p>

### Telegram

- Download files from messages, or from a range of a chat, with your own account.
- Copy a message link and it can join the queue by itself.
- Filter by videos, photos, audio and documents.

<p align="center">
  <img src="docs/screenshots/telegram.png" alt="The Telegram tab: a group of messages downloading and a finished document" width="860" />
</p>

### Spotify links

- Paste a track, album or playlist link. Lightning looks each track up on YouTube or SoundCloud, downloads it and adds the title, artist, album and cover. Nothing is taken from Spotify's own audio.
- Pick Original (Opus), M4A or MP3. Tracks you already have are skipped.
- Use your own lossless sources, such as your music server or library, for FLAC or ALAC.

<p align="center">
  <img src="docs/screenshots/spotify.png" alt="The Spotify tab: a playlist downloading, a finished album and a queued track" width="860" />
</p>

Download only what you have the right to.

### Browser extension

- Works with Chrome, Edge, Brave, Arc, Opera, Vivaldi, Firefox and Safari. Settings → Browser adds it in a click or two, and it pairs by itself.
- Takes over the browser's downloads, sends links from the right-click menu, and scans a page for files.
- Starts Lightning when it is closed. See [`extension/`](extension/README.md).

### Organising your downloads

- **Groups.** Add many links at once, choose how many run together, and let **Auto** share the networks between them.
- **Filters** by status and file type, search, sortable columns and a badge for each kind of file.
- **Download later.** Add a file paused and start it when you like.
- **Bulk actions** for everything you select. Anything destructive asks first.
- **Clipboard.** Links you copy can be offered for download.
- **Auto sync.** A finished download whose file you moved or deleted leaves the list by itself. Your files are never touched.
- **Status bar.** Count, total speed, each network and free space, with a menu of live details. You choose what it shows.
- **Notifications** when downloads finish.
- **History.** Search finished files, rename them, open them or show them in their folder.

### Limits, schedule and power

- **Speed and data limits.** Cap the total speed, or give each network its own speed and its own daily, weekly or monthly data limit.
- **Slow mode.** One switch to leave room for calls and streaming.
- **Schedule.** Weekly windows to run or pause, each with an optional speed cap.
- **Power.** Keeps the computer awake while downloading, and can offer to quit, sleep or shut down at the end. A finished file can also open by itself.
- **Start at login**, hidden in the menu bar or tray (macOS and Windows).

### Menu-bar panel

<img src="docs/screenshots/menu-bar.png" alt="The menu-bar panel: total speed, each network's share, running downloads and six buttons" width="280" align="right" />

- Click the bolt in the menu bar (macOS) to see the total speed, a live graph, each network's share and what is downloading.
- The speed can sit beside the icon, in KB/s or MB/s.
- Arrange up to six buttons of your own: new download, pause all, VPN, slow mode and more.
- Pin it to keep it open while you work elsewhere.

<br clear="all" />

### Look and language

- English, Persian (right to left) and Russian.
- Light or dark, six accent colours, four text sizes, and see-through window glass on macOS.
- A short tour on first launch, and Settings in a window of its own with search.

<p align="center">
  <img src="docs/screenshots/persian.png" alt="Lightning in Persian, laid out from right to left" width="860" />
</p>

<p align="center">
  <img src="docs/screenshots/settings.png" alt="Settings, on the Appearance page: text size, theme, window glass and colours" width="640" />
</p>

### Privacy and troubleshooting

- The browser extension talks to Lightning on your own computer only, with a private key.
- Proxy passwords are encrypted by the macOS keychain.
- A Logs window and a diagnostic report help when something goes wrong. Read the report before you share it: it lists your network addresses and settings.

## Install

Open [Releases](https://github.com/alisinaee/Lightning/releases) and take the file for your computer from the newest version:

| Computer                             | File        |
| ------------------------------------ | ----------- |
| Mac with Apple silicon (M1 or later) | `arm64.dmg` |
| Mac with Intel                       | `x64.dmg`   |
| Windows 10 or 11                     | `setup.exe` |
| Ubuntu, Debian, Mint                 | `.deb`      |
| Fedora, RHEL, openSUSE               | `.rpm`      |
| Any other Linux                      | `.AppImage` |

Lightning isn't signed yet, so your system may warn you the first time:

- **macOS says it is damaged or can't be opened:** move Lightning to Applications, run the command below in Terminal, and open it again.

  ```bash
  xattr -dr com.apple.quarantine /Applications/Lightning.app
  ```

- **Windows protected your PC:** choose **More info**, then **Run anyway**.

Lightning checks the same page for updates.

## Requirements

- **Windows 10 or 11** (x64 and ARM64).
- **macOS** (Apple silicon and Intel).
- **Linux** (x86_64 and ARM64), as an AppImage, a `.deb`, an `.rpm` or a `.tar.gz`. Using several networks at once needs **kernel 5.7 or later**, which is when unprivileged interface binding arrived. **Open at login** does nothing on Linux yet.

## Getting the most from several networks

Combining networks only helps when each one has its **own route to the internet**.

- Use genuinely different connections, such as home Wi-Fi plus a phone's USB or hotspot tethering. Wi-Fi and Ethernet plugged into the _same router_ share one upstream link and add nothing.
- **Windows:** if Wi-Fi drops when Ethernet is plugged in, open `gpedit.msc`, go to _Computer Configuration → Administrative Templates → Network → Windows Connection Manager_ and set _Minimize the number of simultaneous connections to the Internet or a Windows domain_ to **Disabled**.
- **Android USB tethering on macOS:** macOS has no RNDIS driver. Install [TetherKit](https://github.com/XiaoMiku01/TetherKit) with `brew install XiaoMiku01/tap/tetherkit`, turn on USB tethering on the phone, and the interface appears in Lightning.
- Lightning can only use connections your operating system exposes as network interfaces. VPN and virtual adapters show up too, so check each network's speed on the details page.

## How it works

1. **Probe.** A range request learns the file size, whether the server allows `206 Partial Content`, and its validators.
2. **Chunk.** The file is cut into chunks of up to 8 MB and written directly into the destination, with no second copy.
3. **Bind.** Worker connections are bound to specific network interfaces. Each interface starts with 8 and grows up to 32 while the server keeps accepting them. It drops back when the server refuses.
4. **Steal work.** Chunks come from a shared queue, so fast networks do more of the work.
5. **Recover.** Failed chunks go back in the queue, and connections that go silent for 20 seconds are replaced.

## Help and feedback

- **Something broke?** [Report a problem](https://github.com/alisinaee/Lightning/issues/new?template=bug_report.yml).
- **Missing something?** [Suggest a feature](https://github.com/alisinaee/Lightning/issues/new?template=feature_request.yml).
- **Does it work for you?** A star helps other people find Lightning.

You can write in English or Persian.

## How it is built

Lightning is an [Electron](https://www.electronjs.org) app written in TypeScript. The window only shows things and asks for them. The main process does the downloading, and the two talk through one typed list of messages.

```mermaid
flowchart LR
  EXT["Browser extension"] -->|"local address + key"| MAIN
  UI["Window<br/>React"] <-->|"typed messages"| PRE["Preload<br/>safe bridge"]
  PRE <--> MAIN["Main process"]
  MAIN --> ENG["Download engine<br/>split, retry, resume"]
  MAIN --> TOR["Torrents<br/>WebTorrent"]
  MAIN --> TOOLS["yt-dlp, ffmpeg, tdl<br/>separate programs"]
  ENG --> NET["Network layer<br/>DNS, proxy, limits"]
  TOR --> NET
  TOOLS --> NET
  NET --> WIFI["Wi-Fi"]
  NET --> ETH["Ethernet"]
  NET --> USB["Phone over USB"]
  NET --> VPN["VPN"]
```

### Where things are

```text
src/
├── main/            the app itself: files, networks and downloads
│   ├── download/    splitting, retrying, resuming, history; torrent/ inside it
│   ├── network/     network list, binding, DNS tests, proxy, limits, VPN
│   ├── groups/      sharing networks between the files of a group
│   ├── youtube/     yt-dlp jobs and sign-in
│   ├── telegram/    tdl jobs and sign-in
│   ├── spotify/     finding, checking and tagging tracks
│   └── ipc/         answers the window's messages
├── preload/         the only bridge between the window and the app
├── renderer/        the window: React screens, components and stores
└── shared/          types, messages and translations used by both sides
extension/           the browser extension
e2e/                 tests that drive the real app
```

### Technology

| Part            | Built with                                                                                                            |
| --------------- | --------------------------------------------------------------------------------------------------------------------- |
| App             | Electron 44, TypeScript                                                                                               |
| Interface       | React 19, Tailwind CSS 4, Base UI, Zustand, Phosphor icons, TanStack Virtual                                          |
| Networks        | Node.js sockets tied to one network through system calls (koffi) on macOS and Linux, and by source address on Windows |
| Torrents        | WebTorrent                                                                                                            |
| Video and audio | yt-dlp, ffmpeg                                                                                                        |
| Telegram        | tdl                                                                                                                   |
| Build           | electron-vite, Vite, electron-builder                                                                                 |
| Tests           | Playwright, fast-check                                                                                                |

The window runs in Electron's sandbox with context isolation, so the page has no direct access to your files.

## Build from source

You need Node.js 22.12 or later and npm 9 or later.

```bash
git clone https://github.com/alisinaee/Lightning.git
cd Lightning
npm install
npm run dev
```

Package an app:

```bash
npm run build:mac
npm run build:win
npm run build:linux
```

Output goes to `dist/`.

## Testing

```bash
npm run typecheck
npm run lint
npm run test:e2e:smoke   # quick smoke tests
npm run test:e2e         # full Playwright suite, including integrity and chaos tests
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/TESTING.md](docs/TESTING.md).

## Licence

MIT. See [LICENSE](LICENSE). Based on [Plexo](https://github.com/anmolkapil/plexo), © 2026 Anmol Kapil.
