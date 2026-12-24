import { t } from '../shared/i18n'
import { removeStaleTemps } from './jsonFile'
import { registerGrantPanel } from './permissions'
import { registerGlassWindow } from './glass'
import { externalStates } from './externalActivity'
import { buildActivity } from './activity'
import { electronApp, is, optimizer } from '@electron-toolkit/utils'
import { app, BrowserWindow, Menu, nativeImage, nativeTheme, session, shell } from 'electron'
import { installAppMenu, installTray } from './appMenu'
import { createTrayPanel } from './trayPanel'
import {
  applyBehavior,
  applyLanguage,
  behavior,
  installClipboardWatcher,
  installLocalApi,
  startedAtLogin
} from './appBehavior'
import { loadSettings } from './settings'
import { askForFolderAccess } from './folderAccess'
import { loadWindowState, trackWindowState } from './windowState'
import { spawn } from 'node:child_process'
import { basename, join } from 'path'
import { pathToFileURL } from 'url'
import icon from '../../resources/icon-dark.png?asset'
import dockIcon from '../../resources/icon-mac.png?asset'
import { registerIpcHandlers } from './ipc/handlers'
import { registerTelegramHandlers, type TelegramHandlers } from './ipc/telegramHandlers'
import { registerYoutubeHandlers, type YoutubeHandlers } from './ipc/youtubeHandlers'
import { registerSpotifyHandlers, type SpotifyHandlers } from './ipc/spotifyHandlers'
import { getYoutubeStatus } from './youtube/binary'
import { startYtDlpUpdater } from './youtube/updater'
import { acceptedLink, linkFromArgs, offerLink } from './openLinks'
import {
  loadThemeSource,
  migrateLegacyNetworkPreferences,
  migrateVpnDefault,
  sealSavedPasswords
} from './settings'
import { log, logFilePath } from './logger'
import { testKnobs } from './testKnobs'
import { syncFinished } from './fileSync'
import { migrateLegacyUserData } from './legacyData'
import { appVariant } from './variant'
import { refreshInstalledExtension } from './integration'
import { raiseSettingsWindow } from './settingsWindow'
import type { DownloadManager } from './download/downloadManager'

// In dev mode the app runs as the raw `electron` binary, which otherwise shows "Electron" in
// the Dock tooltip/menu bar — must be set before the app is ready. Packaged builds already get
// this from electron-builder's productName, but setting it here keeps dev and packaged in sync.
app.setName(appVariant().name)
// Bring the data over from when the app was called Plexo (once; the old folder stays).
if (!testKnobs.userDataDir) migrateLegacyUserData()

// Each e2e test runs against its own throwaway userData folder (downloads, manifests, settings).
if (testKnobs.userDataDir) app.setPath('userData', testKnobs.userDataDir)

// One Lightning at a time (per userData folder, so parallel e2e runs each have their own): a second
// launch — a magnet link clicked, a .torrent opened — hands its link to the first and exits.
// An e2e run stays in the background: no window is shown and nothing takes the focus.
if (testKnobs.hideWindow) {
  if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
  app.focus = () => {}
  for (const method of ['show', 'focus', 'moveTop'] as const) {
    BrowserWindow.prototype[method] = () => {}
  }
  if (testKnobs.drawWindow) {
    BrowserWindow.prototype.show = BrowserWindow.prototype.showInactive
    // Two workers' windows cover each other, and Windows stops drawing a covered one.
    app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
    // The machine's own pointer rests over the window, and is reported anew whenever another
    // worker's window opens or closes there, ending the test's hover. Tests send their own events.
    app.on('browser-window-created', (_event, window) => window.setIgnoreMouseEvents(true))
  }
}
if (!app.requestSingleInstanceLock()) app.exit(0)

process.on('uncaughtException', (error) => log.error('process', 'uncaughtException', error))
process.on('unhandledRejection', (reason) => log.error('process', 'unhandledRejection', reason))

let mainWindow: BrowserWindow | null = null
let downloadManager: DownloadManager | null = null
let telegram: TelegramHandlers | null = null
let youtube: YoutubeHandlers | null = null
let spotify: SpotifyHandlers | null = null
let quitAfterSuspending = false
let quitting = false

/** A link the OS handed over goes to the window's link field (see openLinks.ts). */
function offer(candidate: string): void {
  const link = acceptedLink(candidate)
  if (!link) return
  offerLink(link, mainWindow)
}

app.on('second-instance', (_event, argv) => {
  const link = linkFromArgs(argv)
  if (link) return offer(link)
  if (mainWindow?.isMinimized()) mainWindow.restore()
  mainWindow?.focus()
})
// macOS hands links over as events, and may do so before the app is ready.
app.on('open-url', (event, url) => {
  event.preventDefault()
  // lightning:// only starts or wakes the app (the browser extension opens it); it carries no link.
  if (/^lightning:/i.test(url)) {
    if (mainWindow?.isMinimized()) mainWindow.restore()
    mainWindow?.focus()
    return
  }
  offer(url)
})
app.on('open-file', (event, path) => {
  event.preventDefault()
  offer(path)
})
// Windows and Linux put the first launch's link on its command line.
const launchLink = linkFromArgs(process.argv)
if (launchLink) offer(launchLink)

/** The Windows/Linux window controls, in the title bar's colors (main.css's --bg-secondary and
 * --text) for the theme in use, at its height. */
function titleBarOverlay(): Electron.TitleBarOverlayOptions {
  const dark = nativeTheme.shouldUseDarkColors
  return {
    color: dark ? '#202325' : '#fafafa',
    symbolColor: dark ? '#eae7e2' : '#1d1d1f',
    height: 44
  }
}

function createWindow(): void {
  const saved = testKnobs.hideWindow ? null : loadWindowState()
  mainWindow = new BrowserWindow({
    // The click that brings the window forward also presses the button under it (macOS otherwise
    // spends it on the window alone, so every action after using another app took two clicks).
    acceptFirstMouse: true,
    width: 760,
    height: 640,
    ...(saved ? saved.bounds : {}),
    minWidth: 720,
    // Room under the download screen's pinned block grid for a network row and a few of its rows.
    minHeight: 620,
    show: false,
    autoHideMenuBar: true,
    title: appVariant().name,
    // Matches the renderer's dark-mode background so a live window resize
    // (which briefly exposes the raw window background) doesn't flash white.
    // On macOS the window is frosted glass the page's translucent surfaces show through.
    ...(process.platform === 'darwin'
      ? { vibrancy: 'under-window' as const, visualEffectState: 'active' as const }
      : {}),
    backgroundColor:
      process.platform === 'darwin'
        ? '#00000000'
        : nativeTheme.shouldUseDarkColors
          ? '#1c1c1e'
          : '#ffffff',
    ...(process.platform !== 'darwin' ? { icon } : {}),
    // One title bar on every OS: the renderer's own strip (see TitleBar.tsx), with the OS's
    // window controls over it — macOS's traffic lights, or the minimize/maximize/close that
    // Windows and Linux draw over the strip's right end.
    titleBarStyle: 'hidden',
    ...(process.platform === 'darwin'
      ? // Center the 14px native buttons in the renderer’s 32px macOS title bar.
        { trafficLightPosition: { x: 16, y: 9 } }
      : { titleBarOverlay: titleBarOverlay() }),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // A hidden e2e window would otherwise have its timers throttled.
      backgroundThrottling: !testKnobs.hideWindow,
      // The defaults, said out loud: the page gets no Node, and only what the preload exposes.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  registerGlassWindow(mainWindow)
  if (saved?.maximized) mainWindow.maximize()
  trackWindowState(mainWindow)
  mainWindow.on('ready-to-show', () => {
    if (testKnobs.drawWindow) mainWindow?.showInactive()
    // Started at sign-in: stay in the tray (the tray is what makes a hidden window reachable).
    if (!testKnobs.hideWindow && !startedAtLogin()) {
      mainWindow?.show()
      // Full screen only once the window is on screen: asked before, macOS moves a hidden window
      // to its own Space and leaves the person looking at an empty desktop.
      if (saved?.fullScreen) {
        setTimeout(() => {
          if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
            mainWindow.setFullScreen(true)
          }
        }, 400)
      }
    }
  })
  // Close hides the window and leaves downloads running, unless the user is actually quitting
  // or Settings turned that off.
  mainWindow.on('close', (event) => {
    if (quitting || !behavior.closeHides) return
    event.preventDefault()
    mainWindow?.hide()
  })

  // What the window says when it goes wrong (window.onerror and unhandled rejections reach the
  // console as errors), and when its page dies.
  mainWindow.webContents.on('console-message', (event) => {
    // Electron 44 puts these on the event (level is a word); older ones passed them separately.
    const { level, message, lineNumber, sourceId } = event as unknown as {
      level: string | number
      message: string
      lineNumber: number
      sourceId: string
    }
    const kind =
      level === 'error' || level === 3
        ? 'error'
        : level === 'warning' || level === 2
          ? 'warn'
          : null
    if (kind) log[kind]('renderer', message, `${sourceId}:${lineNumber}`)
  })
  // A window that stops answering: macOS shows the spinning wheel, and the log says when.
  let unresponsiveAt = 0
  mainWindow.on('unresponsive', () => {
    unresponsiveAt = Date.now()
    log.warn('window', 'not responding')
  })
  mainWindow.on('responsive', () => {
    if (!unresponsiveAt) return
    log.warn(
      'window',
      `responding again after ${Math.round((Date.now() - unresponsiveAt) / 1000)} s`
    )
    unresponsiveAt = 0
  })
  mainWindow.webContents.on('render-process-gone', (_event, details) =>
    log.error('renderer', 'render-process-gone', details)
  )
  mainWindow.webContents.on('did-fail-load', (_event, code, description, url) =>
    log.error('renderer', 'did-fail-load', { code, description, url })
  )

  // The page's own <title> would otherwise rename the window back to "Lightning".
  mainWindow.on('page-title-updated', (event) => event.preventDefault())
  // Back from the Dock, the main window would cover an open Settings window.
  mainWindow.on('restore', raiseSettingsWindow)
  // Finished files are checked again when the window comes to the front (see fileSync.ts).
  mainWindow.on('focus', () => void syncFinished())
  log.info('window', 'created')
  mainWindow.webContents.on('did-finish-load', () => log.info('window', 'page loaded'))
  mainWindow.on('closed', () => {
    log.info('window', 'closed')
    mainWindow = null
  })

  // The window only ever shows the app's own page: a link or script that tries to navigate it
  // elsewhere is stopped (links open in the browser through the handler below).
  const appUrl =
    is.dev && process.env['ELECTRON_RENDERER_URL']
      ? new URL(process.env['ELECTRON_RENDERER_URL'])
      : pathToFileURL(join(__dirname, '../renderer/index.html'))
  mainWindow.webContents.on('will-navigate', (event, url) => {
    let target: URL
    try {
      target = new URL(url)
    } catch {
      event.preventDefault()
      return
    }
    const ours =
      appUrl.protocol === 'file:'
        ? target.protocol === 'file:' && target.pathname === appUrl.pathname
        : target.origin === appUrl.origin
    if (!ours) {
      event.preventDefault()
      log.warn('window', 'blocked navigation', { protocol: target.protocol, host: target.host })
    }
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    // Only hand http(s) links to the OS shell — an arbitrary scheme (e.g. a custom protocol
    // handler) reaching shell.openExternal is a known Electron risk if this ever fires with
    // attacker- or server-influenced data.
    if (/^https?:/i.test(details.url)) void shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // Electron shows no right-click menu of its own: give every text field Cut/Copy/Paste, and any
  // selected text Copy.
  mainWindow.webContents.on('context-menu', (_, { isEditable, selectionText, editFlags }) => {
    const template: Electron.MenuItemConstructorOptions[] = isEditable
      ? [
          { role: 'cut', label: t('Cut'), enabled: editFlags.canCut },
          { role: 'copy', label: t('Copy'), enabled: editFlags.canCopy },
          { role: 'paste', label: t('Paste'), enabled: editFlags.canPaste },
          { type: 'separator' },
          { role: 'selectAll', label: t('Select All'), enabled: editFlags.canSelectAll }
        ]
      : selectionText.trim()
        ? [{ role: 'copy', label: t('Copy') }]
        : []
    if (template.length) Menu.buildFromTemplate(template).popup()
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

/** Logs when the main process was held up long enough to feel: its thread also takes the
 * window's clicks and keys, so a stall here freezes the window. A sleeping computer isn't one. */
function watchMainThreadStalls(): void {
  const everyMs = 1000
  const stallMs = 2000
  // hrtime is monotonic and, on macOS, stops while the computer sleeps, so a sleep or a clock
  // change never reads as a stall (Date.now kept counting through sleep and logged false ones).
  const nowMs = (): number => Number(process.hrtime.bigint() / 1_000_000n)
  let last = nowMs()
  setInterval(() => {
    const now = nowMs()
    const late = now - last - everyMs
    last = now
    if (late >= stallMs && late < 60_000) {
      log.warn('app', `main process was blocked for ${(late / 1000).toFixed(1)} s`)
    }
  }, everyMs).unref()
}

app.whenReady().then(async () => {
  electronApp.setAppUserModelId('com.lightning.app')
  watchMainThreadStalls()
  // Packaged, the Dock uses the app bundle's icon, the same one the pinned Dock icon uses, so the
  // running app and its launcher icon are one. A runtime setIcon would replace it with a copy that
  // stays stale after an update. Only a dev run (no bundle icon) sets the image.
  if (process.platform === 'darwin' && app.dock && !app.isPackaged) {
    app.dock.setIcon(nativeImage.createFromPath(dockIcon))
  }
  log.info(
    'app',
    `${appVariant().name} ${app.getVersion()} on ${process.platform} ${process.arch}`,
    {
      userData: app.getPath('userData'),
      log: logFilePath(),
      packaged: app.isPackaged
    }
  )

  void removeStaleTemps(app.getPath('userData'))
  registerGrantPanel()

  // The extension set up in Documents gets this version's files (the browser reloads it).
  void refreshInstalledExtension().catch((error) =>
    log.warn('integration', 'extension refresh', { error: String(error) })
  )

  // A failed move keeps the old file, to retry next launch — it must never stop the window opening.
  await migrateLegacyNetworkPreferences().catch((error) =>
    console.error('[lightning] failed to migrate network-preferences.json', error)
  )

  // "Use VPN" became on by default: installs with settings keep their off, once, before it is read.
  await migrateVpnDefault().catch((error) =>
    console.error('[lightning] failed to migrate the VPN default', error)
  )

  // Applied before the window is created so the initial background/icon already match —
  // the saved preference otherwise only takes effect on the next 'updated' event.
  nativeTheme.themeSource = await loadThemeSource()

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  downloadManager = registerIpcHandlers(() => mainWindow)
  telegram = await registerTelegramHandlers(() => mainWindow)
  youtube = await registerYoutubeHandlers(() => mainWindow)
  spotify = await registerSpotifyHandlers(() => mainWindow)
  // Keep yt-dlp current with YouTube's changes without waiting for a new app build.
  startYtDlpUpdater(async () => (await getYoutubeStatus()).version)

  nativeTheme.on('updated', () => {
    if (process.platform !== 'darwin') {
      mainWindow?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#ffffff')
    }
    if (process.platform !== 'darwin') mainWindow?.setTitleBarOverlay(titleBarOverlay())
  })

  createWindow()
  // After the window, as the keychain may ask. Failing, they are sealed by the next save or launch.
  void sealSavedPasswords().catch((error) =>
    log.warn('settings', 'saved proxy passwords could not be encrypted', { error: String(error) })
  )
  if (!testKnobs.hideWindow) {
    askForFolderAccess(mainWindow).catch((error) =>
      console.error('[lightning] folder access check failed', error)
    )
  }
  // The language is known before any menu is built (a later change re-words them).
  applyLanguage(await loadSettings())
  installAppMenu(() => mainWindow)
  if (testKnobs.trayPanel) {
    createTrayPanel({
      downloads: () => [...(downloadManager?.liveStates() ?? []), ...externalStates()],
      version: app.getVersion(),
      act: () => {},
      always: true
    })
  }
  if (!testKnobs.hideWindow) {
    installTray(() => mainWindow, {
      downloads: () => [...(downloadManager?.liveStates() ?? []), ...externalStates()],
      pause: (id) => void downloadManager?.pause(id)
    })
  }
  installClipboardWatcher(
    () => mainWindow,
    (links) =>
      telegram
        ? telegram.queueLinks(links)
        : Promise.reject(new Error('Telegram downloads are not ready.'))
  )
  installLocalApi(
    () => mainWindow,
    (body) => youtube?.fromBrowser(body) ?? Promise.resolve(false),
    (body) => youtube?.fromBrowserBatch(body) ?? Promise.resolve(0),
    () => youtube?.browserRequests() ?? { youtubeCookies: false },
    (body) => youtube?.fromBrowserCookies(body) ?? Promise.resolve(0),
    (url, trackIds) =>
      spotify ? spotify.startFromLink(url, trackIds) : Promise.reject(new Error('not ready')),
    () =>
      buildActivity({
        states: [...(downloadManager?.liveStates() ?? []), ...externalStates()],
        spotify: spotify?.jobList() ?? []
      })
  )
  await applyBehavior(await loadSettings())
  if (testKnobs.hideWindow) app.dock?.hide()

  app.on('activate', function () {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show()
      return
    }
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

/** Ends this process for sure once it has said it is quitting. Node's last cleanup can wait
 * forever on a handle that never closes, leaving a Lightning with no window that macOS brings
 * forward instead of opening a new one. Everything is saved by now, so a hard stop loses nothing;
 * the check of the process name keeps it from touching anything else. */
function exitForSure(): void {
  app.releaseSingleInstanceLock()
  // What the pages keep (local storage, cookies) is written out now, so the stop below can't
  // cut it short.
  session.defaultSession.flushStorageData()
  if (process.platform !== 'win32') {
    const name = basename(process.execPath).replace(/'/g, '')
    spawn(
      '/bin/sh',
      [
        '-c',
        `sleep 0.8; ps -p ${process.pid} -o comm= | grep -q '${name}' && kill -9 ${process.pid}`
      ],
      { detached: true, stdio: 'ignore' }
    ).unref()
  }
  app.exit(0)
}

app.on('before-quit', (event) => {
  quitting = true
  if (quitAfterSuspending || !downloadManager) return
  log.info('app', 'quitting: pausing downloads')

  event.preventDefault()

  // Guarantee the process exits even if suspending hangs
  const forceQuitTimeout = setTimeout(exitForSure, 3000)

  void Promise.all([
    downloadManager.suspendAll(),
    telegram?.dispose(),
    youtube?.dispose(),
    spotify?.dispose()
  ])
    .catch((error) => log.warn('app', 'quit: a save failed', error))
    .finally(() => {
      clearTimeout(forceQuitTimeout)
      quitAfterSuspending = true
      log.info('app', 'quit')
      // Everything is saved: a Lightning opened while this one is still closing down (Quit, then
      // the Dock at once, or macOS's Quit & Reopen) may start, instead of finding the lock held
      // and leaving without a window.
      exitForSure()
    })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
