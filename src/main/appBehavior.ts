import { setGlassBlur } from './glass'
import { setTrayConfig } from './trayConfig'
import { app, clipboard, session, type BrowserWindow } from 'electron'
import type { AppSettings } from '../shared/types'
import { isProxyAddress } from '../shared/networks'
import { ClipboardWatcher, type TelegramQueue } from './clipboardWatcher'
import { integrationToken } from './integration'
import { LocalApi, type BrowserFeatures } from './localApi'
import { offerFocus, offerLink, offerSpotify } from './openLinks'
import type { ActivityJob } from './activity'
import type { BrowserStartResult } from './spotify/fromBrowser'
import { fileLinksOf } from './download/pageScan'
import { IpcChannels } from '../shared/ipc-channels'
import { prefsOf } from './settings'
import { isLang, resolveLanguage, setLanguage } from '../shared/i18n'
import { testKnobs } from './testKnobs'

/** What Settings asked of the process itself: hiding on close, the Dock, and the proxy. */
export const behavior = {
  closeHides: true
}

let clipboardWatcher: ClipboardWatcher | null = null
let localApi: LocalApi | null = null
let browserFeatures: BrowserFeatures = { capture: true, menuDownload: true, menuScan: true }

/** The port the browser extension's server listens on, or null while it is off. */
export const integrationPort = (): number | null => localApi?.port ?? null

/** Starts the server the browser extension talks to (when Settings has it on). A link it hands over
 * opens in the window, for the user to start. */
export function installLocalApi(
  getWindow: () => BrowserWindow | null,
  onVideo: (body: Record<string, unknown>) => Promise<boolean>,
  onVideoBatch: (body: Record<string, unknown>) => Promise<number>,
  requests: () => { youtubeCookies: boolean },
  onCookies: (body: Record<string, unknown>) => Promise<number>,
  spotifyStart: (url: string, trackIds?: string[]) => Promise<BrowserStartResult>,
  activity: () => ActivityJob[]
): void {
  localApi = new LocalApi({
    version: app.getVersion(),
    token: integrationToken,
    onAdd: (url, extras) => offerLink(url, getWindow(), extras),
    onSpotify: (url, preselect) => offerSpotify(url, getWindow(), preselect),
    onSpotifyStart: spotifyStart,
    activity,
    onFocus: (kind, id) => offerFocus(kind, id, getWindow()),
    onVideo,
    onVideoBatch,
    requests,
    onCookies,
    readClipboard: () => clipboard.readText(),
    features: () => browserFeatures,
    onLinks: (urls, extras) => {
      const window = getWindow()
      if (!window || window.isDestroyed()) return
      const { links, otherCount } = fileLinksOf(urls, false)
      // Nothing that looks like a file: every link is offered, so the person can pick.
      const found = links.length > 0 ? { links, otherCount } : fileLinksOf(urls, true)
      if (window.isMinimized()) window.restore()
      window.show()
      window.focus()
      window.webContents.send(
        IpcChannels.appCommand,
        'several-links',
        JSON.stringify({ links: found.links, extras })
      )
    }
  })
}

/** Gives the clipboard watcher the window a link it offers should open in. Called once, at startup. */
export function getClipboardWatcher(): ClipboardWatcher | null {
  return clipboardWatcher
}

export function installClipboardWatcher(
  getWindow: () => BrowserWindow | null,
  queueTelegram?: TelegramQueue
): void {
  clipboardWatcher = new ClipboardWatcher(getWindow, queueTelegram)
}

/** The argument a login-started Lightning carries, so it can stay in the tray. */
export const LOGIN_ARG = '--hidden'

/** True when the OS started Lightning at sign-in rather than the user opening it. */
export function startedAtLogin(): boolean {
  if (process.argv.includes(LOGIN_ARG)) return true
  try {
    return app.getLoginItemSettings().wasOpenedAtLogin === true
  } catch {
    return false
  }
}

/** Registers or removes the sign-in item. Skipped for an unpackaged build, which would register the
 * bare Electron binary. Linux has no login-item API, so it is a no-op there. */
function applyLoginItem(enabled: boolean): void {
  if (!app.isPackaged) return
  try {
    app.setLoginItemSettings({ openAtLogin: enabled, args: [LOGIN_ARG] })
  } catch {
    // The OS refusing leaves the previous registration as it was.
  }
}

/** Applies the parts of Settings that live outside a download: the Dock, and the proxy the
 * app's own requests use. */
/** Takes the language the person chose ('system' follows the computer's). An e2e run is held to
 * English (or LIGHTNING_E2E_LANG). Changing it re-words the menus, which listen for it. */
export function applyLanguage(setting: AppSettings | undefined): void {
  const forced = testKnobs.forcedLanguage
  if (forced) {
    setLanguage(isLang(forced) ? forced : 'en')
    return
  }
  const choice = setting ? prefsOf(setting).language : 'system'
  setLanguage(resolveLanguage(choice ?? 'system', app.getPreferredSystemLanguages()))
}

export async function applyBehavior(settings: AppSettings): Promise<void> {
  applyLanguage(settings)
  const prefs = prefsOf(settings)
  behavior.closeHides = prefs.closeToBackground
  setGlassBlur(prefs.glassBlur)
  setTrayConfig(prefs.statusBar, settings.networkPreferences, prefs.accent, {
    vpn: settings.useVpn ?? true,
    slowMode: settings.slowMode ?? false
  })
  applyLoginItem(prefs.openAtLogin)
  clipboardWatcher?.setEnabled({
    track: prefs.clipboardTrack,
    onlyInBackground: prefs.clipboardOnlyInBackground,
    files: prefs.watchClipboard,
    youtube: prefs.clipboardYoutube,
    spotify: prefs.clipboardSpotify,
    telegram: prefs.telegramWatchClipboard
  })
  browserFeatures = {
    capture: prefs.browserCapture,
    menuDownload: prefs.browserMenuDownload,
    menuScan: prefs.browserMenuScan
  }
  await localApi?.setEnabled(prefs.browserIntegration)
  // The Dock icon always stays: it is how macOS shows Lightning is running (dot, bounce, Cmd+Tab).
  if (process.platform === 'darwin' && app.dock) app.dock.show()
  // Checked again here, for the text that becomes the rules (prefsOf already dropped the rest).
  const valid = (value: string): string => (isProxyAddress(value) ? value : '')
  prefs.proxyHttp = valid(prefs.proxyHttp)
  prefs.proxyHttps = valid(prefs.proxyHttps)
  prefs.proxyFtp = valid(prefs.proxyFtp)
  prefs.proxySocks = valid(prefs.proxySocks)
  const manual = [prefs.proxyHttp, prefs.proxyHttps, prefs.proxyFtp, prefs.proxySocks].some(
    (value) => value.length > 0
  )
  try {
    if (prefs.proxyMode === 'direct') {
      await session.defaultSession.setProxy({ mode: 'direct' })
    } else if (prefs.proxyMode === 'manual' && manual) {
      const rules = [
        prefs.proxyHttp && `http=${prefs.proxyHttp}`,
        prefs.proxyHttps && `https=${prefs.proxyHttps}`,
        prefs.proxyFtp && `ftp=${prefs.proxyFtp}`,
        prefs.proxySocks && `socks=${prefs.proxySocks}`
      ]
        .filter(Boolean)
        .join(';')
      await session.defaultSession.setProxy({ proxyRules: rules })
    } else {
      await session.defaultSession.setProxy({ mode: 'system' })
    }
  } catch {
    // A proxy the OS rejects leaves the previous one in place.
  }
}
