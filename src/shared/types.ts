import type { ScheduleSettings, ScheduleStatus } from './schedule'
import type { LanguageSetting } from './i18n/types'
export type NetworkInterfaceKind = 'wifi' | 'usb' | 'ethernet' | 'bridge' | 'vpn' | 'other'
export type IpFamily = 4 | 6

export interface NetworkAddress {
  address: string
  family: IpFamily
  netmask?: string
  /** Used by the existing IPv4 same-subnet warning. */
  subnet?: string
}

export type ThemeSource = 'light' | 'dark'

export interface NetworkInterfaceInfo {
  /** Stable identifier for this interface (currently the OS device name, e.g. "en0"). */
  id: string
  device: string
  displayName: string
  addresses: NetworkAddress[]
  kind: NetworkInterfaceKind
  mac?: string
}

interface ProbeResultBase {
  requestedUrl: string
  /** URL after following redirects — this is what the download should actually fetch. */
  finalUrl: string
  supportsRanges: boolean
  /** null when the server did not report a size. */
  totalBytes: number | null
  suggestedFileName: string
  contentType: string | null
  /** Strong validators, used to detect if the remote content changes between pause and resume. */
  etag: string | null
  lastModified: string | null
}

export interface HttpProbeResult extends ProbeResultBase {
  kind: 'http'
}

export interface TorrentProbeResult extends ProbeResultBase {
  kind: 'torrent'
  torrent: TorrentInfo
}

export type ProbeResult = HttpProbeResult | TorrentProbeResult

export interface TorrentInfo {
  infoHash: string
  pieceLength: number
  /** Where each file will be written, relative to the destination folder, already checked to be
   * safe (see main/download/torrent/paths.ts). */
  files: { path: string; length: number }[]
}

/** One of a torrent download's files, for listing them while it runs. */
export interface TorrentFileEntry {
  /** As TorrentInfo's: relative to the destination folder, the torrent's own folder first. */
  path: string
  length: number
  /** Chosen to be downloaded. */
  chosen: boolean
}

/** `queued`: waiting for one of the downloads running at once to end (see
 * AppSettings.downloadsAtOnce). */
export type DownloadStatus =
  'queued' | 'downloading' | 'paused' | 'completed' | 'error' | 'cancelled'

/** An HTTP stream's state. `pending` means it is waiting for work: it holds no block, either because
 * none is free for it right now or because it hasn't started. `downloading` always means it is
 * fetching one (`currentBlockIndex` says which). A stream that fails for good leaves the list;
 * what went wrong is its network's to report (see DownloadNetwork). */
export type HttpStreamStatus =
  'pending' | 'downloading' | 'retrying' | 'paused' | 'completed' | 'cancelled'

/** One connection to the server, through one network. Streams come and go as the download
 * runs; what a network has done is kept on its DownloadNetwork. */
export interface HttpStreamState {
  id: number
  /** The network it runs on: a DownloadNetwork's id. */
  interfaceId: string
  rangeStart: number
  /** null means an open-ended range (download to end of file). */
  rangeEnd: number | null
  /** New bytes it has delivered. */
  bytesDownloaded: number
  speedBytesPerSec: number
  status: HttpStreamStatus
  /** The block this stream is fetching. Unset whenever it holds none (idle, retrying, paused, done). */
  currentBlockIndex?: number
  /** True while this stream is racing another stream for `currentBlockIndex`, because that one
   * was too slow — see main/download/scheduler.ts. Whichever finishes first wins. */
  hedge?: boolean
  /** True while this stream is fetching the back part of `currentBlockIndex`, split off from what
   * another stream had left of it — see main/download/scheduler.ts. Each fetches its own part. */
  split?: boolean
}

/** A live BitTorrent peer connection. A peer does not own a piece: it may contribute blocks to
 * several pieces, and several peers may contribute to one piece. */
export interface TorrentPeerState {
  /** Unique in the download, in the order its peers connected: "Peer #(id + 1)". */
  id: number
  interfaceId: string
  status: 'connected' | 'receiving'
  /** The client it runs, as its peer id names it ("qBittorrent 4.6.2"); null when unknown. */
  client: string | null
  bytesDownloaded: number
  speedBytesPerSec: number
  bytesUploaded: number
  uploadSpeedBytesPerSec: number
}

export type HttpBlockStatus = 'pending' | 'downloading' | 'completed'
/** `skipped`: a piece that none of the files chosen for this torrent needs. */
export type TorrentPieceStatus = HttpBlockStatus | 'skipped'

interface WorkUnitState {
  index: number
  rangeStart: number
  rangeEnd: number | null
  /** The network currently leasing this block (or the last one to touch it). Only meaningful
   * as "who is working on it now" — for who actually *delivered* the bytes, read
   * `bytesByInterface`, since a block can be started on one network and finished on another
   * after a retry or a pause/resume. */
  interfaceId?: string
  bytesDownloaded: number
  /** Bytes of this block delivered by each network, keyed by interface id. Summing to
   * `bytesDownloaded`, this is what the block grid colors by, so a block split across
   * networks is attributed to all of them instead of only the one that happened to finish it. */
  bytesByInterface: Record<string, number>
}

export interface HttpBlockState extends WorkUnitState {
  kind: 'http'
  status: HttpBlockStatus
}

export interface TorrentPieceState extends WorkUnitState {
  kind: 'torrent'
  status: TorrentPieceStatus
  /** Bytes received in this run but not yet hash-verified. This is live activity, not durable
   * progress, and may fall back to zero after a failed verification. */
  provisionalBytes: number
}

export type DownloadUnitState = HttpBlockState | TorrentPieceState

/**
 * - on: in use.
 * - off: the user switched it off. A network that turns up mid-download starts off.
 * A VPN network is off unless its preference says `off: false`.
 * - offline: not connected to this computer. It's used again as soon as it is.
 * - unreachable: connected, but the server can't be reached through it. One connection keeps
 *   trying, and the rest follow once it gets through.
 * - failed: the server kept refusing requests over it (`error` says how). Switching it off and
 *   on, reconnecting it, or resuming tries again.
 * - limit: it has used up its data for the chosen period (NetworkPreference.dataLimit). It's used again
 *   once the period ends or the limit is raised.
 */
export type NetworkStatus = 'on' | 'off' | 'offline' | 'unreachable' | 'failed' | 'limit'

/** A network as one download sees it: whether the user has it on, and how it is doing. */
interface DownloadNetworkBase {
  /** A NetworkInterfaceInfo id. */
  id: string
  /** Its name and kind as the OS last reported them. */
  label: string
  kind: NetworkInterfaceKind
  /** The user's choice; `status` is what came of it. */
  enabled: boolean
  status: NetworkStatus
  error?: string
  /** Bytes of the file it delivered. */
  bytesDownloaded: number
  speedBytesPerSec: number
  /** Requests over it that failed and were tried again. */
  retries: number
}

export interface HttpDownloadNetwork extends DownloadNetworkBase {
  transfer: 'http'
}

export interface TorrentDownloadNetwork extends DownloadNetworkBase {
  transfer: 'torrent'
  bytesUploaded: number
  uploadSpeedBytesPerSec: number
}

export type DownloadNetwork = HttpDownloadNetwork | TorrentDownloadNetwork

interface DownloadStateBase {
  id: string
  url: string
  fileName: string
  destinationPath: string
  /** 0 means the size could not be determined ahead of time. */
  totalBytes: number
  bytesDownloaded: number
  speedBytesPerSec: number
  /** Seconds left at this speed, smoothed (see updateTimeLeft); unset when there's no telling:
   * the size unknown, or nothing moving. */
  timeLeftSeconds?: number
  status: DownloadStatus
  error?: string
  /** For an error: whether resuming can pick up where it stopped. False when the progress was
   * thrown away, e.g. the file changed on the server. */
  resumable?: boolean
  /** An error Lightning will try again by itself: when (ms since epoch) and which try it is. */
  retryAt?: number
  retryAttempt?: number
  startedAt: number
  /** While queued: its place in the queue, lowest first. */
  queuedAt?: number
  pausedAt?: number
  totalPausedMs?: number
  completedAt?: number
  /** Each network's speed, by network id, sampled once a second over the last minute it ran.
   * Every series is as long as the others, so they line up in time. */
  speedHistory?: Record<string, number[]>
  /** The best combined speed held for a few seconds, so it only ever rises; unset until it has
   * run that long. A download done sooner gets the best speed it showed. */
  peakSpeedBytesPerSec?: number
  /** The group (an "Add several links" batch) it belongs to, if any; see DownloadGroup. */
  groupId?: string
  /** The DNS it resolves names with (a DnsProfile id, or 'system'); unset follows its group, then
   * the app's default. */
  dnsId?: string
  /** Set when the download was started with a hash to check: how the finished file compared. */
  checksum?: ChecksumResult
  /** The update this state is as of (see DownloadUpdate). */
  seq?: number
}

export interface HttpDownloadState extends DownloadStateBase {
  kind: 'http'
  /** The link it was given (see StartHttpDownloadRequest.requestedUrl). */
  requestedUrl?: string
  networks: HttpDownloadNetwork[]
  streams: HttpStreamState[]
  peakStreams: number
  blocks: HttpBlockState[]
  totalBlocks: number
  blockSizeBytes: number
  /** The disk can't keep up: most streams are waiting for their writes (see concurrency.ts). */
  diskLimited?: boolean
}

export interface TorrentDownloadState extends DownloadStateBase {
  kind: 'torrent'
  networks: TorrentDownloadNetwork[]
  peers: TorrentPeerState[]
  peakPeers: number
  pieces: TorrentPieceState[]
  totalPieces: number
  pieceLength: number
  /** How many files it has, how many are chosen, and which (by index; unset: every one). */
  files: { chosen: number; total: number; selected?: number[] }
  /** Its files come in the torrent's folder (`fileName`), rather than as one file. */
  folder: boolean
  /** Of `totalBytes`, the bytes of pieces that no chosen file needs. */
  skippedBytes: number
  bytesUploaded: number
  uploadSpeedBytesPerSec: number
}

export type DownloadState = HttpDownloadState | TorrentDownloadState

/** A finished download as history keeps it: its state without the work units and connections,
 * which only a running download needs. */
export type FinishedDownload = (
  Omit<HttpDownloadState, 'blocks' | 'streams'> | Omit<TorrentDownloadState, 'pieces' | 'peers'>
) & {
  /** The blocks or pieces it was written in (a torrent's: those its chosen files needed). */
  unitsWritten: number
  /** Set when listed: its file or folder is no longer where it was saved. */
  missing?: boolean
  /** Chosen torrent files relative to its destination folder, retained for safe file removal. */
  downloadedFiles?: string[]
  /** Kept in the list after its file was trashed: auto sync leaves it be, even once it's gone. */
  keepWhenMissing?: boolean
}

/** What the main process sends as a download changes: everything but its blocks, and only the
 * blocks that changed since it last sent. A download can have tens of thousands of blocks, and
 * copying every one several times a second would cost the process that carries every byte. A
 * snapshot is the same with every block in it. */
export interface HttpDownloadUpdate {
  seq: number
  state: Omit<HttpDownloadState, 'blocks'>
  blocks: HttpBlockState[]
}

export interface TorrentDownloadUpdate {
  seq: number
  state: Omit<TorrentDownloadState, 'pieces'>
  pieces: TorrentPieceState[]
}

export type DownloadUpdate = HttpDownloadUpdate | TorrentDownloadUpdate

/** User customization for one physical network, keyed by NetworkInterfaceInfo.id — lets a
 * cryptic OS device name (e.g. "feth0") get a real label, and a color distinct from its
 * kind's default. Persisted in the main process, independent of any single download. */
export type ProxyType = 'http' | 'https' | 'socks4' | 'socks5'

export interface ProxyConfig {
  enabled: boolean
  type: ProxyType
  host: string
  port: number
  username?: string
  /** In the clear: typed just now, or opened for a connection. From a window it is a new one, ''
   * to clear the saved one, or left out to keep it (see main/proxyPasswords.ts). */
  password?: string
  /** The password as app-settings.json keeps it, sealed by the OS keychain. Main only. */
  sealedPassword?: string
  /** A password is saved: all a window is told of it. */
  hasPassword?: boolean
}

export type DataLimitPeriod = 'day' | 'week' | 'month'

export interface NetworkPreference {
  customName?: string
  /** One of the app's curated swatch ids (see NETWORK_COLOR_SWATCHES) — not a raw hex, so every
   * swatch is guaranteed to have a legible on-solid text color already picked out for it. */
  colorId?: string
  /** Optional per-interface proxy configuration. */
  proxy?: ProxyConfig
  /** Left out of new downloads by default (see the title bar's networks). A download can still
   * be started on it. */
  off?: boolean
  /** Bytes a second all downloads together may take over it. */
  speedLimit?: number
  /** Bytes Lightning may receive in the chosen calendar period. */
  dataLimit?: number
  /** Defaults to month for existing settings. Weeks start Monday in local time. */
  dataLimitPeriod?: DataLimitPeriod
}

export type NetworkPreferences = Record<string, NetworkPreference>

export interface UpdateInfo {
  version: string
  /** Where clicking the notification should take the user — the landing page's downloads. */
  url: string
  /** True once the user has dismissed the banner for this exact version (persisted, so it stays
   * dismissed across relaunches) — the app then falls back to a quiet titlebar icon instead. */
  dismissed: boolean
}

/** What the status bar along the bottom shows, and what the menu opened by clicking it holds.
 * Every part can be switched off from Settings → Status bar. */
export interface StatusBarPrefs {
  /** In the bar itself. */
  showCount: boolean
  showSpeed: boolean
  showLimit: boolean
  showWaiting: boolean
  showNetworks: boolean
  showSlowMode: boolean
  /** A switch that turns clipboard tracking on and off (Settings → Clipboard's main switch). */
  showClipboard: boolean
  showFree: boolean
  /** Clicking the count and speed opens a menu of live details. */
  menu: boolean
  /** The menu's parts. */
  menuGraph: boolean
  menuTotals: boolean
  menuNetworks: boolean
  menuConnections: boolean
  menuDownloads: boolean
  menuQueue: boolean
  menuDisk: boolean
  /** How many running downloads the menu lists at most. */
  menuRows: number
  /** The menu of the icon in the menu bar (the system tray). */
  trayText: boolean
  trayTotals: boolean
  trayNetworks: boolean
  trayDownloads: boolean
  trayQueue: boolean
  /** How many running downloads that menu lists at most. */
  trayRows: number
  /** Clicking the icon opens a panel under it (with bars, colours and buttons) instead of a menu. */
  trayPanel: boolean
  trayGraph: boolean
  trayActions: boolean
  /** Which buttons the panel shows, in the order of TRAY_BUTTONS. */
  trayButtons: TrayButton[]
  /** The unit of the speed beside the menu-bar icon and in the panel. */
  trayUnit: SpeedUnit
}

/** The buttons the menu-bar panel can hold; the person picks which in Settings → Status bar. */
export const TRAY_BUTTONS = [
  'new-download',
  'several-links',
  'pause-all',
  'resume-all',
  'show',
  'settings',
  'vpn',
  'slow-mode',
  'open-folder',
  'telegram',
  'check-update',
  'logs'
] as const
export type TrayButton = (typeof TRAY_BUTTONS)[number]
/** At most this many buttons fit the panel. */
export const TRAY_BUTTONS_MAX = 6
export const SPEED_UNITS = ['auto', 'kb', 'mb'] as const
export type SpeedUnit = (typeof SPEED_UNITS)[number]

export const DEFAULT_TRAY_BUTTONS: TrayButton[] = [
  'new-download',
  'pause-all',
  'resume-all',
  'vpn',
  'slow-mode',
  'settings'
]

export const DEFAULT_STATUS_BAR: StatusBarPrefs = {
  showCount: true,
  showSpeed: true,
  showLimit: true,
  showWaiting: true,
  showNetworks: true,
  showSlowMode: true,
  showClipboard: true,
  showFree: true,
  menu: true,
  menuGraph: true,
  menuTotals: true,
  menuNetworks: true,
  menuConnections: true,
  menuDownloads: true,
  menuQueue: true,
  menuDisk: true,
  menuRows: 5,
  trayText: true,
  trayTotals: true,
  trayNetworks: true,
  trayDownloads: true,
  trayQueue: true,
  trayRows: 4,
  trayPanel: true,
  trayGraph: true,
  trayActions: true,
  trayButtons: DEFAULT_TRAY_BUTTONS,
  trayUnit: 'auto'
}

/** Choices from Settings. Absent fields mean the defaults in DEFAULT_PREFS. */
export type AccentId = 'amber' | 'blue' | 'teal' | 'green' | 'violet' | 'rose'

/** How strongly the window blurs what is behind it (macOS). */
export const GLASS_BLURS = ['off', 'standard', 'strong'] as const
export type GlassBlur = (typeof GLASS_BLURS)[number]

export interface AppPrefs {
  /** How see-through the window's surfaces are, 0 (solid) to 90 (nearly clear). */
  glassTransparency?: number
  glassBlur?: GlassBlur
  uiScale?: number
  accent?: AccentId
  notifyAdded?: boolean
  notifyCompleted?: boolean
  notifyFailed?: boolean
  notifyWhenInactive?: boolean
  preventSleep?: boolean
  closeToBackground?: boolean
  /** No longer used: the Dock icon always stays so the launcher shows the running app. Kept so old settings files still load. */
  hideDock?: boolean
  /** The side panel of the downloads list, hidden completely until Settings brings it back. */
  sidebarHidden?: boolean
  /** The website each file came from, shown under its name in the list. */
  showSourceHost?: boolean
  /** A thin line along the bottom of each row fills as the download goes (the Status cell then
   * shows only the percentage). */
  progressLine?: boolean
  /** The status bar's items and menu; a part left out is as in DEFAULT_STATUS_BAR. */
  statusBar?: Partial<StatusBarPrefs>
  /** The app's language; 'system' follows the computer's preferred languages. */
  language?: LanguageSetting
  /** Start Lightning when the user signs in, hidden in the tray. */
  openAtLogin?: boolean
  /** Offer to download a link to a file when one is copied while Lightning is in the background. */
  watchClipboard?: boolean
  /** The main switch of Settings → Clipboard: the clipboard is read (once a second) only while this
   * is on. Absent in settings saved before it existed: on when `watchClipboard` was on. */
  clipboardTrack?: boolean
  /** Only read the clipboard for history and offers while Lightning is in the background. */
  clipboardOnlyInBackground?: boolean
  /** Track YouTube links (a sub-switch of clipboardTrack, like watchClipboard for files and
   * telegramWatchClipboard for Telegram). */
  clipboardYoutube?: boolean
  /** Track Spotify links (a sub-switch of clipboardTrack, like clipboardYoutube). Off until the user turns it on. */
  clipboardSpotify?: boolean
  /** Ask what to do (quit, sleep, shut down) when the last download finishes. */
  askWhenFinished?: boolean
  /** Auto sync: a finished download, YouTube video or Telegram file whose file is moved or deleted
   * leaves its list (the record only; the files are never touched). */
  autoSyncFiles?: boolean
  /** Warn in the New download and several links dialogs when a link is already downloaded, queued or in the folder. */
  warnDuplicates?: boolean
  /** How many finished downloads the history keeps, newest first (50 to 5000). */
  historyLimit?: number
  /** Seconds a connection may go without data before it is treated as stalled (5 to 120). */
  stallTimeoutSec?: number
  /** Let the browser extension send links to Lightning (a server on this computer only). */
  browserIntegration?: boolean
  /** The extension takes over the browser's own downloads. */
  browserCapture?: boolean
  /** Right-click a link → Download with Lightning (also several selected links). */
  browserMenuDownload?: boolean
  /** Right-click a page → Scan this page with Lightning. */
  browserMenuScan?: boolean
  /** The Logs and Debug (Test lab) buttons in the title bar; both off until switched on. */
  showLogs?: boolean
  showDebug?: boolean
  /** system: the OS proxy. direct: none. manual: the addresses below. */
  proxyMode?: 'system' | 'direct' | 'manual'
  proxyHttp?: string
  proxyHttps?: string
  proxyFtp?: string
  proxySocks?: string
  /** Offer to download Telegram message links when they are copied (needs a signed-in account). */
  telegramWatchClipboard?: boolean
  /** Connections a Telegram download uses (tdl -t), 1 to 16. */
  telegramThreads?: number
  /** Files downloaded at once in a Telegram job (tdl -l), 1 to 8. */
  telegramParallel?: number
  /** Skip files already in the folder with the same name and size. */
  telegramSkipSame?: boolean
  /** Move a finished file into Videos, Photos, Audio, Documents or Other inside the folder. */
  telegramSortByKind?: boolean
  /** Download an album's files together. */
  telegramGroupAlbums?: boolean
  /** Use Telegram's takeout session (gentler limits for big exports). */
  telegramTakeout?: boolean
  /** Pass the manual proxy above to tdl. */
  telegramUseProxy?: boolean
  /** tdl's file name template; empty is tdl's own. */
  telegramTemplate?: string
}

/** Every choice, with its default filled in: what the app reads. */
export type ResolvedPrefs = Omit<Required<AppPrefs>, 'statusBar'> & { statusBar: StatusBarPrefs }

export const DEFAULT_PREFS: ResolvedPrefs = {
  glassTransparency: 56,
  glassBlur: 'standard',
  uiScale: 1,
  accent: 'amber',
  notifyAdded: true,
  notifyCompleted: true,
  notifyFailed: false,
  notifyWhenInactive: true,
  preventSleep: true,
  closeToBackground: true,
  hideDock: false,
  sidebarHidden: false,
  showSourceHost: false,
  progressLine: true,
  statusBar: DEFAULT_STATUS_BAR,
  openAtLogin: false,
  language: 'system',
  // File links: a sub-switch of clipboardTrack, which is off until the user turns it on.
  watchClipboard: true,
  clipboardTrack: false,
  clipboardOnlyInBackground: true,
  clipboardYoutube: true,
  clipboardSpotify: false,
  askWhenFinished: false,
  autoSyncFiles: true,
  warnDuplicates: true,
  historyLimit: 500,
  stallTimeoutSec: 20,
  browserIntegration: true,
  browserCapture: true,
  browserMenuDownload: true,
  browserMenuScan: true,
  showLogs: false,
  showDebug: false,
  proxyMode: 'system',
  proxyHttp: '',
  proxyHttps: '',
  proxyFtp: '',
  proxySocks: '',
  telegramWatchClipboard: true,
  telegramThreads: 4,
  telegramParallel: 2,
  telegramSkipSame: true,
  telegramSortByKind: false,
  telegramGroupAlbums: true,
  telegramTakeout: false,
  telegramUseProxy: true,
  telegramTemplate: ''
}

/** What app-settings.json holds, and what the renderer sends to change it (merged over the saved
 * values, `undefined` clearing one). A missing field was never set. */
export interface AppSettings {
  themeSource?: ThemeSource
  dismissedUpdateVersion?: string
  prefs?: AppPrefs
  /** The last destination folder picked. */
  destinationDir?: string
  /** Where Telegram downloads go; unset: Lightning Telegram in Downloads. */
  telegramDir?: string
  /** User customizations (name/color) per network interface id. */
  networkPreferences?: NetworkPreferences
  /** How many downloads run at once; the rest wait in the queue. */
  downloadsAtOnce?: number
  /** Bytes a second every download together may take, over every network; unset: no limit. */
  speedLimit?: number
  /** While on, slowModeSpeed stands in for speedLimit: a one-click lower limit for calls. */
  slowMode?: boolean
  slowModeSpeed?: number
  /** Whether downloads may use VPN tunnels as connections. Off: they use the real networks. */
  useVpn?: boolean
  /** Set once `useVpn` became on by default (see vpnMigration). */
  vpnDefaultMigrated?: boolean
  /** Weekly windows in which downloads run, are held, or are slowed. */
  schedule?: ScheduleSettings
  /** The key the browser extension pairs with (see main/integration.ts). */
  integrationToken?: string
}

export const DOWNLOADS_AT_ONCE = { default: 2, min: 1, max: 8 }
export const DEFAULT_SLOW_MODE_SPEED = 2 * 1024 ** 2

/** Everything the renderer needs for its first paint, read synchronously by the preload so no
 * saved value flashes in over a default a moment after launch. */
export interface InitialState {
  /** An e2e run: no first-run intro or tour. */
  skipFirstRun?: boolean
  /** "Lightning", or "Lightning" for that build. */
  appName?: string
  homeDir: string
  downloadsDir: string
  themeSource: ThemeSource
  networkPreferences: NetworkPreferences
  downloadsAtOnce: number
  speedLimit?: number
  slowMode: boolean
  slowModeSpeed: number
  useVpn: boolean
  /** The last folder picked, if it still exists — otherwise the renderer uses downloadsDir. */
  destinationDir?: string
  /** The saved Telegram folder, if one was chosen; otherwise Lightning Telegram in downloadsDir. */
  telegramDir?: string
  version: string
  prefs: ResolvedPrefs
  schedule: ScheduleSettings
  /** What the schedule asks of the downloads right now. */
  scheduleStatus: ScheduleStatus
  /** The Test lab (the title bar's Debug button) is there: not in a packaged build. */
  labEnabled: boolean
}

export type ChecksumAlgo = 'md5' | 'sha1' | 'sha256' | 'sha512'

/** A hash the finished file should have, as lowercase hex. */
export interface Checksum {
  algo: ChecksumAlgo
  value: string
}

/** How a finished file compared with the hash it was expected to have. */
export interface ChecksumResult {
  algo: ChecksumAlgo
  expected: string
  /** verifying: still being read. unreadable: the file could not be read to check it. */
  status: 'verifying' | 'verified' | 'mismatch' | 'unreadable'
  actual?: string
}

/** What Settings shows of the browser integration. */
/** A browser on this computer the extension can be added to. */
export interface BrowserInfo {
  id: string
  name: string
  firefox: boolean
  /** Loaded only until the browser quits (Firefox, Safari). */
  temporary: boolean
  /** The browser's app icon as a data URL ('' when it could not be read). */
  icon: string
}

export interface IntegrationInfo {
  /** Null while it is off (or no port was free). */
  port: number | null
  /** The pairing key the extension needs. */
  key: string
  /** Where the extension's files are. */
  folder: string
}

/** A link handed to the window, with what the browser knew about it (the page, the cookies). */
export interface PendingLink {
  url: string
  extras?: RequestExtras
  /** Copied to the clipboard and noticed by Lightning: the dialog closes by itself after a while. */
  fromClipboard?: boolean
}

/** Sign-in details for HTTP Basic authentication. */
export interface RequestAuth {
  user: string
  pass: string
}

/** What a download's requests carry beyond the link: set by the user in the dialog, or handed over
 * by the browser extension (the page it came from, its cookies). */
export interface RequestExtras {
  /** Extra request headers, by name. */
  headers?: Record<string, string>
  referer?: string
  /** A Cookie header value. */
  cookie?: string
  userAgent?: string
  auth?: RequestAuth
  /** Internal: auth and cookie encrypted for storage (see main/secrets.ts). */
  sealed?: string
}

interface StartDownloadRequestBase extends RequestExtras {
  url: string
  destinationDir: string
  suggestedFileName: string
  /** 0 means unknown. */
  totalBytes: number
  supportsRanges: boolean
  /** The networks to start on. Every other one starts switched off. */
  interfaceIds: string[]
  etag: string | null
  lastModified: string | null
  /** The group it belongs to, if any. */
  groupId?: string
  /** The DNS to resolve with; see DownloadState.dnsId. */
  dnsId?: string
  /** What to do with the file when it finishes: open it, or show it in its folder. */
  onComplete?: 'open' | 'folder'
  /** A hash the finished file is checked against (web downloads). */
  checksum?: Checksum
  /** Added to the list and left paused, for the user to start later. */
  startPaused?: boolean
  /** Set for a download an auto group runs on one network of its own: it doesn't count towards
   * downloadsAtOnce, which would otherwise keep two networks from each running a file. */
  groupLane?: boolean
}

export interface StartHttpDownloadRequest extends StartDownloadRequestBase {
  kind: 'http'
  /** The link as it was given, when `url` is where it redirected to. A signed link it redirects
   * to (a CDN's, an S3 presigned one) can run out mid-download; this one is asked for a fresh
   * one then. Unset in downloads saved before it was kept. */
  requestedUrl?: string
  /** Streams per network the user picked; left out, the count is decided automatically. */
  streamsPerNetwork?: number
}

export interface StartTorrentDownloadRequest extends StartDownloadRequestBase {
  kind: 'torrent'
  /** The download starts from the .torrent retained when this info hash was probed. */
  infoHash: string
  /** For a torrent: the files to download, as indexes into its probe's `files`. Left out: all. */
  selectedFiles?: number[]
}

export type StartDownloadRequest = StartHttpDownloadRequest | StartTorrentDownloadRequest

/** `auto`: Lightning gives each file a network of its own to finish the group soonest. `manual`: each
 * file uses the networks the user picked for it. */
export type GroupMode = 'auto' | 'manual'

/** In a manual group: `general`, every file uses the group's networks; `perFile`, only what is
 * set on each file counts (a file nobody set uses the group's networks to begin with). */
export type GroupRule = 'general' | 'perFile'

/** A batch of links added together, kept in one folder. */
export interface DownloadGroup {
  id: string
  name: string
  destinationDir: string
  mode: GroupMode
  createdAt: number
  /** The networks the group uses: all of them in a general rule, or the ones an auto group may
   * use. */
  interfaceIds: string[]
  /** How many of its files run at once; unset, the group follows the general limit (manual) or
   * runs one file on each network (auto). */
  maxAtOnce?: number
  /** Manual groups only; unset means `perFile`, as groups were before there was a choice. */
  rule?: GroupRule
  /** The DNS its files use (a DnsProfile id, or 'system'); unset follows the app's default. */
  dnsId?: string
  /** Lightning made the folder for this group: it may take it away again once it is empty. */
  ownsFolder?: boolean
  /** Added with "Download later": its files wait until the group is started. */
  held?: boolean
}

/** A file of an auto group that hasn't started yet: it starts when a network is free for it. */
export interface PendingGroupItem {
  id: string
  request: StartDownloadRequest
  /** Why it couldn't start; it then stays here for the user to remove. */
  error?: string
}

/** One thing the auto planner did or noticed, in plain words. */
export interface PlanEvent {
  at: number
  kind: 'measure' | 'plan' | 'slow' | 'recover' | 'faster' | 'lost' | 'help' | 'release' | 'drop'
  text: string
}

export type PlanNetworkState = 'fast' | 'slow' | 'idle' | 'lost'

export interface PlanNetwork {
  id: string
  name?: string
  /** What it delivers now (sustained), bytes a second. */
  speedBps: number
  /** The best sustained speed it has shown. */
  baselineBps: number
  state: PlanNetworkState
}

/** How a group is being downloaded and why, for the "How Lightning is downloading this group" panel. */
export interface GroupPlan {
  mode: GroupMode
  measuring: boolean
  networks: PlanNetwork[]
  summary: string
  /** Newest last, at most 50. */
  log: PlanEvent[]
}

export interface GroupInfo extends DownloadGroup {
  pending: PendingGroupItem[]
  plan: GroupPlan
  /** For each file still waiting (by item id), the network the plan has for it; auto only. */
  plannedNetworks: Record<string, string>
  /** Files (downloads or waiting items, by id) whose networks the user chose; Auto leaves them. */
  pinned: string[]
}

export interface CreateGroupInput {
  /** Empty: a name is made up from the file count and the date. */
  name: string
  destinationDir: string
  mode: GroupMode
  interfaceIds: string[]
  maxAtOnce?: number
  rule?: GroupRule
  dnsId?: string
  requests: StartDownloadRequest[]
  ownsFolder?: boolean
  /** "Download later": the files are added and wait until the group is started. */
  startLater?: boolean
}

export interface GroupPatch {
  name?: string
  mode?: GroupMode
  interfaceIds?: string[]
  /** `null` goes back to no limit of its own. */
  maxAtOnce?: number | null
  rule?: GroupRule
  /** `null` goes back to following the app's default. */
  dnsId?: string | null
}

/** The settings the window shows, as main pushes them when something other than the window
 * changed them (the Test lab). */
export type SettingsPush = Pick<
  InitialState,
  'downloadsAtOnce' | 'speedLimit' | 'slowMode' | 'slowModeSpeed' | 'useVpn'
>

/** A DNS setup the user named: the servers names are looked up with instead of the system's. */
export interface DnsProfile {
  id: string
  name: string
  /** One to four IP addresses (IPv4 or IPv6). */
  servers: string[]
  /** When it was last picked; the most recent come first in lists. */
  usedAt?: number
}

/** The saved DNS profiles, and which one the app uses unless a group or download says otherwise. */
export interface DnsConfig {
  profiles: DnsProfile[]
  /** A profile id, 'auto', or unset for the system's DNS. */
  defaultId?: string
  /** What 'auto' uses, by host: the best DNS a test found for it. */
  best?: Record<string, DnsBest>
}

/** The DNS a test found best for one host (see DnsService.setBest). */
export interface DnsBest {
  name: string
  /** Empty: the system's own DNS is as good as any. */
  servers: string[]
  at: number
}

export interface UsageHistoryQuery {
  /** How far back to look, in ms; null for everything recorded. */
  rangeMs: number | null
  /** The width of each slice of the chart's series, in ms. */
  bucketMs: number
  /** Only what came in on this network. */
  network?: string
}

export interface UsageHistoryResult {
  total: number
  byNetwork: Record<string, number>
  files: { id: string; name: string; bytes: number; byNetwork: Record<string, number> }[]
  series: { time: number; byNetwork: Record<string, number> }[]
  bucketMs: number
}

export interface ScanPageResult {
  /** Absolute links to files (every link when asked for all), in page order. */
  links: string[]
  /** Links on the page that were left out as not being files. */
  otherCount: number
}

/** What kind of link the clipboard watcher noticed. */
export type ClipboardLinkKind = 'file' | 'youtube' | 'spotify' | 'telegram'

/** One link the clipboard watcher noticed (Settings → Clipboard keeps the latest 50). */
export interface ClipboardHistoryEntry {
  id: string
  kind: ClipboardLinkKind
  /** The link as copied (a file or YouTube link, or one Telegram message link). */
  url: string
  /** When it was copied (ms since the epoch). */
  at: number
}
