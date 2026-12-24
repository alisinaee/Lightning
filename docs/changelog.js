/*
 * The "What's new" panel on the download page. The page shows the entry whose `version` matches
 * the latest GitHub release's tag; a release with no entry here falls back to its own notes.
 *
 * Add the next version's entry before publishing it, newest first. `kind` is one of new, faster,
 * improved or fixed; `text` may wrap `code` in backticks.
 */
;(function (root) {
  'use strict'

  root.LightningChangelog = [
    {
      version: 'v1.0.0-rc.62',
      items: [
        {
          kind: 'new',
          title: 'Lightning for Windows and Linux',
          text: 'One Windows installer covers regular and ARM PCs. Linux has AppImage, `.deb`, `.rpm` and `.tar.gz`, each for x86_64 and ARM64. The regular Windows installer and the `.deb` were installed and opened on test machines; the ARM versions have not been tried on a real device yet.'
        },
        {
          kind: 'improved',
          title: 'Everything for videos and Telegram is included',
          text: 'The Windows and Linux installers come with yt-dlp, ffmpeg and the Telegram downloader, so there is nothing else to install. Linux has its own ffmpeg, because the usual one crashes there on some video streams.'
        },
        {
          kind: 'fixed',
          title: 'Resume all right after Pause all',
          text: 'Pressing Resume all while the pause was still finishing did nothing. The press now counts.'
        },
        {
          kind: 'fixed',
          title: 'Stopping a Spotify song as it starts',
          text: 'A song stopped in the moment its download began could carry on anyway. It now stops.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.61',
      items: [
        {
          kind: 'new',
          title: 'YouTube, Spotify and Telegram follow your networks',
          text: 'The Networks menu, “Use VPN”, each network’s proxy and your DNS now apply to them too. A site that is blocked on the chosen networks is reached through the VPN, and a slow VPN is waited for instead of being dropped after 10 seconds.'
        },
        {
          kind: 'new',
          title: 'Copied Telegram links download at once',
          text: 'Copy a Telegram message link and it joins the Telegram queue, with no dialog. The same message is never added twice.'
        },
        {
          kind: 'improved',
          title: 'Proxy passwords are encrypted',
          text: 'A network’s proxy password is kept encrypted by the macOS keychain instead of as plain text. One saved by an older version is encrypted the next time Lightning starts.'
        },
        {
          kind: 'improved',
          title: 'Links that can’t be read stay in the list',
          text: 'A video link that fails to load in the background goes to Failed with a Retry button, instead of a banner that is easy to miss.'
        },
        {
          kind: 'improved',
          title: 'Newer download tools',
          text: 'yt-dlp `2026.12.12`, with its latest YouTube and Bilibili fixes, and Electron `44.13.3`.'
        },
        {
          kind: 'improved',
          title: 'Downloads almost half the size',
          text: 'The installers are about 230 MB instead of about 400 MB: they no longer carry files the app never used.'
        },
        {
          kind: 'fixed',
          title: 'Intel Macs: Telegram, video merging and audio conversion',
          text: 'The Intel installer came without the Telegram downloader and with an ffmpeg made for Apple silicon. It now has the right ones.'
        },
        {
          kind: 'fixed',
          title: 'Downloads keep to the network you chose',
          text: 'The packaged Mac app was missing the library that ties a download to its network, so a VPN could carry traffic meant for Wi-Fi or a phone. Each network now carries its own.'
        },
        {
          kind: 'fixed',
          title: 'Progress survives a crash or power cut',
          text: 'Saved progress is written fully to disk before it replaces the old copy, and a damaged copy is recovered from the checkpoint beside it.'
        },
        {
          kind: 'fixed',
          title: 'Pause all stops the whole group',
          text: 'One press pauses every file. Files that were still waiting no longer start in the freed slots.'
        },
        {
          kind: 'fixed',
          title: 'Telegram jobs after quitting',
          text: 'Quitting no longer leaves a hidden process behind that made every Telegram job fail at the next start.'
        },
        {
          kind: 'fixed',
          title: 'File names, cookies and restarts',
          text: 'A file name the server encodes wrongly no longer hides the correct one, cookies saved for one site stay on that site, and one broken saved download no longer stops the others from being restored.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.60',
      items: [
        {
          kind: 'new',
          title: 'Spotify',
          text: 'A Spotify section next to Downloads, Telegram and YouTube. Paste a track, album or playlist link (5,000+ tracks work): each track is found on YouTube or SoundCloud, downloaded, checked and tagged with title, artists, album, number and cover.'
        },
        {
          kind: 'new',
          title: 'Spotify formats, duplicates and your own sources',
          text: 'Pick Original (Opus), M4A or MP3 per download. Tracks already in the folder are skipped unless you ask again. Lossless sources you own (your server, a tool you installed, your music library) give FLAC or ALAC, with honest Lossless and Hi-Res labels.'
        },
        {
          kind: 'new',
          title: 'Spotify and TikTok in the extension',
          text: 'On open.spotify.com, a Download with Lightning button and tick boxes on track rows. TikTok videos work in select mode. The popup is redesigned to match the app, in English, Persian and Russian.'
        },
        {
          kind: 'new',
          title: 'Refresh link (forced)',
          text: 'Right-click an unfinished download to give it a new link to the same file without the byte check. Lightning downloads the last few blocks again from the new link and carries on.'
        },
        {
          kind: 'improved',
          title: 'More Spotify tracks matched',
          text: 'Better title matching (Persian spellings, accents, intros, fan uploads), a version of another length when nothing else fits, Try again for no-match tracks, and Use my own link… to paste a YouTube or SoundCloud link for any track.'
        },
        {
          kind: 'faster',
          title: 'yt-dlp starts in a moment',
          text: 'macOS uses yt-dlp’s one-folder build: it starts in about 0.2 s instead of about 16 s, and track searches take about 1 s each.'
        },
        {
          kind: 'fixed',
          title: 'No more waiting on a keychain prompt',
          text: 'The window opens right away; the keychain is read only when a saved key is used.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.46',
      items: [
        {
          kind: 'new',
          title: 'Video from any site',
          text: 'The extension finds the video on any page, and .m3u8 streams go to the video queue, where yt-dlp saves them as one file instead of a playlist.'
        },
        {
          kind: 'new',
          title: 'Permissions in Settings, with drag to allow',
          text: 'Settings → Permissions shows what macOS lets Lightning do. Allow opens System Settings with a small panel over it: drag the Lightning icon into Full Disk Access and it closes once the permission is on.'
        },
        {
          kind: 'new',
          title: 'Every copied link, and batches',
          text: 'Any link you copy is offered, whatever its type. Links copied together open Add several links, and a copied YouTube link goes straight to its confirmation.'
        },
        {
          kind: 'new',
          title: 'Auto sync',
          text: 'A finished download whose file you moved or deleted leaves the list by itself. Only the entry goes; your files are never touched. Turn it off in Settings → General.'
        },
        {
          kind: 'improved',
          title: 'The extension starts Lightning',
          text: 'With Lightning closed, the extension opens it and hands over the link, instead of falling back to the browser.'
        },
        {
          kind: 'fixed',
          title: 'Links that expire mid-download',
          text: 'A signed link (Hugging Face, S3) that stops working during or after a pause is fetched fresh from the page it came from, and the download goes on.'
        },
        {
          kind: 'fixed',
          title: 'Pasted .torrent paths in quotes',
          text: 'A .torrent path pasted with quotes around it is accepted.'
        },
        {
          kind: 'fixed',
          title: 'Security update',
          text: 'Electron 44.11.6 closes two published security advisories.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.39',
      items: [
        {
          kind: 'new',
          title: 'Add the extension in a click',
          text: 'Settings → Browser has a button for each browser on your Mac, with its icon. The extension is set up in Documents and pairs by itself — no key to paste. Steps for Chrome, Edge, Brave, Arc, Opera, Vivaldi, Firefox and Safari are listed there.'
        },
        {
          kind: 'new',
          title: 'Settings in its own window',
          text: 'Settings opens beside the main window, in clean grouped lists, so you can keep working while you change things.'
        },
        {
          kind: 'new',
          title: 'Window glass on macOS',
          text: 'The window can be see-through and blur what is behind it. Set how much in Settings → Appearance.'
        },
        {
          kind: 'new',
          title: 'A menu-bar panel you arrange',
          text: 'Pick up to six buttons (VPN, slow mode, new download and more), drag them into order, and pin the panel open. The speed shows beside the bolt, in KB/s or MB/s.'
        },
        {
          kind: 'improved',
          title: 'VPN switch always in view',
          text: 'The VPN switch stays beside the + button. With no VPN connected it is dimmed and off, instead of disappearing.'
        },
        {
          kind: 'improved',
          title: 'Network icons',
          text: 'Wi-Fi, Ethernet and a phone tethered over USB each get their own icon in the networks menu, which is now cleaner and more minimal.'
        },
        {
          kind: 'improved',
          title: 'YouTube and Telegram count too',
          text: 'Their downloads are included in the menu-bar speed and counts.'
        },
        {
          kind: 'fixed',
          title: 'App icon size',
          text: 'The Dock icon now has the standard margin, so it is the same size as other apps.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.38',
      items: [
        {
          kind: 'new',
          title: 'First-run intro and tour',
          text: 'A short intro on first launch, then a tour of the main screens. It is shown once.'
        },
        {
          kind: 'improved',
          title: 'New look',
          text: 'Refreshed icons and layout across the app, in the same place as before.'
        },
        {
          kind: 'fixed',
          title: 'One folder-access prompt on macOS',
          text: 'When macOS blocks saving to your folder, Lightning asks once and opens Files and Folders for you.'
        },
        {
          kind: 'fixed',
          title: 'Parallel downloads after redirects and on more servers',
          text: 'Downloads that redirect ask for byte ranges again, so they keep their parallel streams, and hosts that report the file end in the range header download in parallel.'
        },
        {
          kind: 'fixed',
          title: 'Clear messages for refusals during a download',
          text: 'A server that refuses a download partway through (for example with a 429 or 5xx) shows a plain explanation instead of raw status text.'
        },
        {
          kind: 'fixed',
          title: 'Accented folder names',
          text: 'Folder names with accents show correctly in the home folder path on macOS.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.37',
      items: [
        {
          kind: 'new',
          title: 'YouTube downloader',
          text: 'Download a YouTube video or its audio with yt-dlp. Pick the quality, start the queue on its own, and follow each row as it runs.'
        },
        {
          kind: 'new',
          title: 'One side panel for Downloads, Telegram and YouTube',
          text: 'The three tools now share one sidebar, as sections you can open and close, with one top bar and one selection for all of them.'
        },
        {
          kind: 'fixed',
          title: 'Dock icon and app icon',
          text: 'On macOS the Dock icon stays visible and shows the app’s own icon.'
        },
        {
          kind: 'fixed',
          title: 'Filenames and certificate messages',
          text: 'Filenames keep their spaces, a file named from its link when the server sends an empty name, and a host name containing TLS or SSL is no longer reported as a certificate problem.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.36',
      items: [
        {
          kind: 'new',
          title: 'Proxy for each network',
          text: 'Send one network through an HTTP, HTTPS, SOCKS5 or SOCKS4 proxy (with a user name and password if it needs one). Set it from the pencil next to the network; a PROXY badge shows which networks use one.'
        },
        {
          kind: 'faster',
          title: 'Torrents use every network on each peer',
          text: 'A peer is now reached over each network that is on, so a swarm with one or two fast seeders fills all your networks, not just one.'
        },
        {
          kind: 'faster',
          title: 'The last blocks are shared',
          text: 'When no block is left waiting, a free stream takes the back half of the slowest one, so the end of a download no longer waits on a single slow stream. Nothing is fetched twice.'
        },
        {
          kind: 'fixed',
          title: 'Linux network list',
          text: 'Docker, virtual machine and other virtual bridges are left out of the networks on Linux.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.35',
      items: [
        {
          kind: 'improved',
          title: 'No peers found yet',
          text: 'A magnet link that is still being checked shows "No peers found yet" instead of looking stuck.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.34',
      items: [
        {
          kind: 'new',
          title: 'Usage page in Settings',
          text: 'Shows data used per connection and per file, with 1h to All filters and charts.'
        },
        {
          kind: 'new',
          title: 'Scan a web page for downloads',
          text: 'Add several links can read a page address, and the browser extension has Scan this page, which downloads all selected links. Each has an on/off switch in Settings → Browser.'
        },
        {
          kind: 'new',
          title: 'Warning for duplicates',
          text: 'Warns before downloading something already downloading, queued, finished or on disk. Turn it off with the switch in Settings.'
        },
        {
          kind: 'new',
          title: 'More options in Settings',
          text: 'Default download folder, history size, stall timeout, a button for speed and data limits, and removing finished items whose file was deleted.'
        },
        {
          kind: 'improved',
          title: 'Auto groups use every connection',
          text: 'Idle connections join at once and dead ones are replaced, and each connection shows its downloaded total.'
        },
        {
          kind: 'improved',
          title: 'Windows and Settings remember their size',
          text: 'The main window remembers its size, position, monitor and full screen. Settings remembers its size as a share of the window.'
        },
        {
          kind: 'fixed',
          title: 'Download fixes from upstream',
          text: 'Links answering 416 stop retrying, servers refusing ranges with 403 are handled, per-range ETags such as pCloud work, exhausted redirects are handled, long names are shortened, 1m 0s shows correctly, daylight-saving schedules are right, and magnet links stop after 30 seconds.'
        },
        {
          kind: 'new',
          title: 'Linux .tar.gz package',
          text: 'A plain archive for distros without FUSE or a native package: extract it and run ./lightning. It does not update itself.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.33',
      items: [
        {
          kind: 'improved',
          title: 'Progress line aligned with the title',
          text: 'The line along the bottom of a row starts exactly where its title text starts, for files and for groups.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.32',
      items: [
        {
          kind: 'improved',
          title: 'Progress line starts at the name',
          text: 'The line along the bottom of a row now starts where the file name starts and runs to the end of the row.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.31',
      items: [
        {
          kind: 'fixed',
          title: 'Resuming somewhere else',
          text: 'A download started on a network that is not there any more (a USB cable left at work) used to wait for ever when resumed. After a few seconds it now carries on over the networks that are connected.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.30',
      items: [
        {
          kind: 'improved',
          title: 'Less dead space in Status',
          text: 'The Status column is narrower now that it shows just the percentage; the room goes to the file name.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.29',
      items: [
        {
          kind: 'improved',
          title: 'Cleaner rows',
          text: 'The coloured line down the left edge of running and failed rows is gone; the tint, the percentage and the progress line along the bottom remain.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.28',
      items: [
        {
          kind: 'new',
          title: 'A progress line on every row',
          text: 'A thin line along the bottom of each row fills as the download goes, and the Status cell shows just the percentage. Settings → Interface can bring the old bar back.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.27',
      items: [
        {
          kind: 'improved',
          title: 'Hide the side panel',
          text: 'A hide button with a confirmation; Settings → Interface brings it back, and a Filter menu keeps the filters reachable meanwhile.'
        },
        {
          kind: 'fixed',
          title: 'Counts, filters and search',
          text: 'The side panel counts files, groups included. A filter or search lists the matching files, opening their groups, and the up and down buttons mark the match you step to.'
        },
        {
          kind: 'fixed',
          title: 'The list stays put',
          text: 'It no longer jumps while downloads run and files change state.'
        },
        {
          kind: 'improved',
          title: 'VPN switch',
          text: 'A labelled switch with a hint in the top bar. It reaches downloads that are already running. On by default for new installs; existing installs keep their choice.'
        },
        {
          kind: 'fixed',
          title: 'Resizing the Name column',
          text: 'Its divider follows the mouse through the columns to its right instead of stopping early.'
        },
        {
          kind: 'new',
          title: 'Right-click menus',
          text: 'On groups, files inside groups and files still waiting to start.'
        },
        {
          kind: 'improved',
          title: 'Smaller things',
          text: 'Slow mode looks editable, and the website under file names is off by default (Settings → Interface).'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.26',
      items: [
        {
          kind: 'fixed',
          title: 'Search marks the match',
          text: 'Found files are tinted and the one you step to with the up and down buttons is marked.'
        },
        {
          kind: 'fixed',
          title: 'VPN switch reaches running downloads',
          text: 'Switching Use VPN on now adds the tunnel to downloads that are running, queued or paused, not only new ones.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.25',
      items: [
        {
          kind: 'improved',
          title: 'Hide the side panel',
          text: 'A hide button with a confirmation; Settings → Interface brings it back, and a Filter menu keeps the filters reachable meanwhile.'
        },
        {
          kind: 'fixed',
          title: 'Counts, filters and search',
          text: 'The side panel counts files, groups included, and a filter or search lists the matching files, opening their groups.'
        },
        {
          kind: 'fixed',
          title: 'The list stays put',
          text: 'It no longer jumps while downloads run and files change state.'
        },
        {
          kind: 'improved',
          title: 'VPN switch',
          text: 'A labelled switch with a hint in the top bar. On by default for new installs; yours keeps its choice.'
        },
        {
          kind: 'new',
          title: 'Right-click menus',
          text: 'On groups, files inside groups and files still waiting to start.'
        },
        {
          kind: 'improved',
          title: 'Smaller things',
          text: 'Slow mode looks editable, and the website under file names is off by default (Settings → Interface).'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.24',
      items: [
        {
          kind: 'improved',
          title: 'One download has the VPN switch too',
          text: 'The New download dialog now has the same Use VPN for downloads switch as adding several links, shown while a VPN is detected.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.23',
      items: [
        {
          kind: 'fixed',
          title: 'Actions when you select downloads',
          text: 'The selection bar now has Remove from list, Delete files and Cancel for what is selected, each showing how many it applies to and asking first. Before, a selection of finished or failed downloads showed no actions.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.22',
      items: [
        {
          kind: 'faster',
          title: 'Kinder to slow disks',
          text: 'On a slow drive, many streams writing at once make the disk the bottleneck. Auto now uses fewer streams when the disk falls behind and brings them back when it catches up, and no longer mistakes a connection held up by the disk for a slow one.'
        },
        {
          kind: 'fixed',
          title: 'Mail-style file names',
          text: 'Names a server sends in the mail style (=?UTF-8?B?...?=) are decoded instead of being saved as that text.'
        },
        {
          kind: 'fixed',
          title: 'The menu bar panel closes when you click elsewhere',
          text: 'Like other menu bar apps, the panel under the icon closes when you click outside it, even when Lightning was not the active app.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.21',
      items: [
        {
          kind: 'fixed',
          title: 'The menu bar panel closes when you click elsewhere',
          text: 'Like other menu bar apps, the panel under the icon now closes when you click outside it, even when Lightning was not the active app.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.20',
      items: [
        {
          kind: 'new',
          title: 'A panel under the menu bar icon',
          text: 'Click the Lightning icon for a live panel: the total speed, a speed graph, each network in its colour with its connections, the running downloads with progress bars, the queue and quick buttons. Right-click still gives the menu. Settings → Status bar chooses every part.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.19',
      items: [
        {
          kind: 'new',
          title: 'Live menu bar icon',
          text: 'The menu behind the Lightning icon at the top of the screen now shows what is downloading: the total speed, each network and its connections, the running downloads (click one to open it) and the waiting, paused and failed counts. Settings → Status bar chooses every part.'
        },
        {
          kind: 'fixed',
          title: 'Check for Updates from the menu',
          text: 'It asks GitHub straight away and tells you what it found.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.18',
      items: [
        {
          kind: 'new',
          title: 'Status bar menu',
          text: 'Click the count and speed in the bar for a live menu: a speed graph, totals, each network with its connections, the running downloads, the queue and the disk. Settings → Status bar switches every item of the bar and every part of the menu.'
        },
        {
          kind: 'faster',
          title: 'Easier on your computer',
          text: 'When Lightning is behind other windows, minimized or hidden, its window is sent progress far less often. Downloads run at full speed, and the CPU and fans are left alone.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.17',
      items: [
        {
          kind: 'new',
          title: 'Download later for several links',
          text: 'The last step of Several links has a Download later button. The group is added and waits; its Start button begins it.'
        },
        {
          kind: 'improved',
          title: 'DNS you can understand',
          text: 'Every DNS in the list says what it is. The test takes a second sample from the best servers and only suggests a change that is worth making.'
        },
        {
          kind: 'fixed',
          title: 'Auto DNS on resume',
          text: 'A resumed download on Auto DNS has its site tested, just as a new one does.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.16',
      items: [
        {
          kind: 'new',
          title: 'Test DNS for a site',
          text: 'Try every DNS on a link and see which server each leads to, how fast it connects and how fast it sends a sample. Iranian DNSs (Electro, Shecan, Begzar, 403, Radar) are in the list, and one that sends a site to a server with a bad certificate is flagged.'
        },
        {
          kind: 'new',
          title: 'Auto DNS',
          text: 'Choose Auto and Lightning remembers the best DNS it found for each site, and tests a new site in the background when a download starts.'
        },
        {
          kind: 'fixed',
          title: 'Auto groups and the VPN switch',
          text: 'Turning the VPN option on is no longer treated as a network coming back, so it gets files at once.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.15',
      items: [
        {
          kind: 'fixed',
          title: 'Retry in groups',
          text: 'A group and each of its failed files have a Retry button, and the top bar button retries failures when nothing is running. A file that can no longer continue starts over from a fresh look at its link.'
        },
        {
          kind: 'fixed',
          title: 'VPN and link checks',
          text: 'Checking a link now goes out on a real network like the download does, so a VPN can no longer make a link look like a different file.'
        },
        {
          kind: 'fixed',
          title: 'Steadier Auto groups',
          text: 'A network that keeps dropping out gets a new file only after it has stayed up for 20 seconds, so files no longer pile up on the other networks.'
        },
        {
          kind: 'improved',
          title: 'Tidier windows',
          text: 'Every dialog has a close button, Edit group has Cancel beside Done, hints sit on the button they describe at any text size, queued files say Queued, and running rows show just a bar and percentage.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.14',
      items: [
        {
          kind: 'new',
          title: 'Browser extension',
          text: 'Chrome, Edge, Brave and Firefox can hand downloads to Lightning, with the page and cookies they came from. Pair it once in Settings → Browser.'
        },
        {
          kind: 'new',
          title: 'Schedule',
          text: 'Weekly run or pause windows, overnight ones too, each with an optional speed cap. Settings → Schedule.'
        },
        {
          kind: 'new',
          title: 'Sign-in, cookies and headers',
          text: 'Basic auth, a Referer, cookies (or a `cookies.txt`), a User-Agent and extra headers per download, for links behind a login.'
        },
        {
          kind: 'new',
          title: 'Checksums',
          text: 'Paste a SHA-256, SHA-1 or MD5 and the finished file is verified.'
        },
        {
          kind: 'new',
          title: 'When downloads finish',
          text: 'Optionally ask whether to quit, sleep or shut down, and open a file or show it in its folder when it is done.'
        },
        {
          kind: 'new',
          title: 'Start at login and copied links',
          text: 'Lightning can start hidden when you sign in, and offer to download a link to a file when you copy one.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.13',
      items: [
        {
          kind: 'fixed',
          title: 'Check for updates works',
          text: 'The button in Settings now asks GitHub straight away and says whether you are up to date, an update is available, or GitHub could not be reached. The update icon blinks so you notice it.'
        },
        {
          kind: 'improved',
          title: 'Tidier list',
          text: 'Row actions are icons, columns fit their headers, and the Logs and Debug buttons can be switched on in Settings → Interface.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.12',
      items: [
        {
          kind: 'new',
          title: 'Lightning',
          text: 'Renamed and rebranded, with a new Settings window, download history, group settings, DNS and proxy options, and format badges on every file.'
        },
        {
          kind: 'fixed',
          title: 'Steadier downloads',
          text: 'Turning the VPN off now takes it out of running downloads, the last file in a group uses every network, and file names in ISO-8859-1 save correctly.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.11',
      items: [
        {
          kind: 'faster',
          title: 'More streams, sooner',
          text: 'Each network starts with 8 streams and doubles once they are all receiving, up to 32. Far-away servers fill your connection much faster.'
        },
        {
          kind: 'new',
          title: 'Pick your stream count',
          text: 'Leave it on Auto, or choose a fixed 4, 8, 16 or 32 streams per network on the start screen.'
        },
        {
          kind: 'improved',
          title: 'Backs off when a server asks',
          text: 'If a server turns some streams away or leaves them unanswered, that network drops to the ones it accepted, then gets one more back each minute.'
        },
        {
          kind: 'faster',
          title: 'Quicker finish',
          text: 'A slow block near the end is raced by a free stream sooner, and raced again if that backup gets stuck too.'
        },
        {
          kind: 'improved',
          title: 'Unticking the last network pauses',
          text: 'Switching off the last network pauses the download, and switching one back on resumes it.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.10',
      items: [
        {
          kind: 'new',
          title: 'Switch networks mid-download',
          text: 'Networks can join, leave or be ticked on and off while a download runs. Unplug your phone and the download carries on over Wi-Fi; plug it back in and add it again.'
        },
        {
          kind: 'new',
          title: 'Waits instead of failing',
          text: 'With no network available, a download waits for one to come back. An error keeps the partial file, so you can resume from the error screen.'
        },
        {
          kind: 'faster',
          title: 'Picks its own stream count',
          text: 'Each network starts with 4 streams and Lightning adds more only while they actually add speed, so the streams setting is gone.'
        },
        {
          kind: 'faster',
          title: 'Reuses connections',
          text: 'Each stream keeps one connection open instead of reconnecting for every 8 MB block, which saves a handshake per block.'
        },
        {
          kind: 'improved',
          title: 'Writes straight to your folder',
          text: 'Downloads go into a `.lightning` file in the folder you chose and take their real name when they finish, with no copy at the end.'
        },
        {
          kind: 'improved',
          title: 'Rides out busy servers and sleep',
          text: 'Busy servers are waited out, connections recover when your computer wakes up, and the computer stays awake while a download runs. IPv6 now works on every network you select.'
        },
        {
          kind: 'improved',
          title: 'Windows installer options',
          text: 'Choose where Lightning is installed, and whether it adds a desktop shortcut.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.9',
      items: [
        {
          kind: 'new',
          title: 'Remembers your settings',
          text: 'Parallel streams and your download folder are kept between launches, and the app opens with them already in place.'
        },
        {
          kind: 'new',
          title: 'Same-network warning',
          text: 'Lightning warns you when two selected connections are on the same local network, since Windows only uses one adapter then.'
        },
        {
          kind: 'improved',
          title: 'Explains single-connection downloads',
          text: 'When a server can’t split a download, the app now says why only one connection can be used.'
        },
        {
          kind: 'fixed',
          title: 'Smaller fixes',
          text: 'Downloading to a drive root on Windows (like `D:\\`) works, pause and cancel stay visible on small windows, and a dismissed update prompt stays dismissed.'
        }
      ]
    }
  ]
})(typeof window !== 'undefined' ? window : module.exports)
