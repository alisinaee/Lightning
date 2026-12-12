import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { app, BrowserWindow } from 'electron'
import { IpcChannels } from '../shared/ipc-channels'
import { isSpotifyUrl } from '../shared/spotify'
import type { PendingLink, RequestExtras } from '../shared/types'

// Links the OS hands Lightning — a magnet link clicked in a browser, a .torrent opened from the file
// manager — for the window's link field. They're never started on their own: the user still sees
// what the link is and presses Start.

/** The links handed over and not yet taken by the window, oldest first. */
const pending: PendingLink[] = []

/** The window the last link was handed to: where a Spotify link is sent when the window takes it. */
let lastWindow: BrowserWindow | null = null

/** A magnet link, a Spotify link, or the path of a .torrent file that exists; anything else isn't
 * taken. */
export function acceptedLink(candidate: string): string | null {
  if (/^magnet:\?/i.test(candidate)) return candidate
  if (isSpotifyUrl(candidate)) return candidate.trim()
  if (!isAbsolute(candidate) || !/\.torrent$/i.test(candidate)) return null
  try {
    return statSync(candidate).isFile() ? candidate : null
  } catch {
    return null
  }
}

/** The link in a command line (Windows and Linux hand one over as an argument). */
export function linkFromArgs(argv: readonly string[]): string | null {
  for (const argument of argv.slice(1)) {
    const link = acceptedLink(argument)
    if (link) return link
  }
  return null
}

/**
 * Hands `link` to the window: it's kept until the window takes it (takePendingLink), so one that
 * arrives before the window is ready isn't lost, and two in a row are both kept. The window is
 * brought forward.
 */
export function offerLink(
  link: string,
  window: BrowserWindow | null,
  extras?: RequestExtras,
  fromClipboard = false
): void {
  pending.push({ url: link, extras, fromClipboard })
  lastWindow = window
  if (!window || window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  // Brings Lightning itself to the front, not just its window, when another app is in front.
  app.focus({ steal: true })
  window.focus()
  window.webContents.send(IpcChannels.linkReceived)
}

/** The oldest link handed over, once: whoever takes it puts it in the link field. The window takes
 * one per link it hears of, so each queued link is taken in turn. */
export function takePendingLink(): PendingLink | null {
  const next = pending.shift() ?? null
  // A Spotify link is not for the file dialog: the Spotify section reads it.
  if (next && isSpotifyUrl(next.url)) {
    const window = lastWindow ?? BrowserWindow.getAllWindows()[0] ?? null
    offerSpotify(next.url, window)
    return takePendingLink()
  }
  return next
}

/** Brings the window forward and opens the Spotify section's Add dialog with the link. With
 * `preselect` (Spotify track ids), the dialog ticks exactly those tracks once it has read the link. */
export function offerSpotify(
  url: string,
  window: BrowserWindow | null,
  preselect?: string[]
): void {
  if (!window || window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  // Brings Lightning itself to the front, not just its window, when another app is in front.
  app.focus({ steal: true })
  window.focus()
  window.webContents.send(
    IpcChannels.appCommand,
    'spotify-link',
    preselect && preselect.length > 0 ? JSON.stringify({ url, preselect }) : url
  )
}

/** Brings the window forward on a section and, where it is cheap, on one job in it (a row of the
 * browser extension's Recent list). */
export function offerFocus(kind: string, id: string, window: BrowserWindow | null): void {
  if (!window || window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  app.focus({ steal: true })
  window.focus()
  window.webContents.send(IpcChannels.appCommand, 'focus-job', JSON.stringify({ kind, id }))
}

/** Brings the window forward and opens Add several links with the links that were copied together. */
export function offerSeveralLinks(links: string[], window: BrowserWindow | null): void {
  if (!window || window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  // Brings Lightning itself to the front, not just its window, when another app is in front.
  app.focus({ steal: true })
  window.focus()
  window.webContents.send(
    IpcChannels.appCommand,
    'several-links',
    JSON.stringify({ links, fromClipboard: true })
  )
}

/** Brings the window forward and hands it Telegram message links to fill the Add dialog with. Links
 * the clipboard offered (`fromClipboard`) open a dialog that closes by itself if ignored. */
export function offerTelegram(
  links: string[],
  window: BrowserWindow | null,
  fromClipboard = false
): void {
  if (!window || window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  // Brings Lightning itself to the front, not just its window, when another app is in front.
  app.focus({ steal: true })
  window.focus()
  window.webContents.send(
    IpcChannels.appCommand,
    'telegram-links',
    JSON.stringify({ links, fromClipboard })
  )
}
