import type { PermissionKind, PermissionStatus } from './permissions'
import type { DuplicateMatch, DuplicateOptions } from './duplicates'
import type { DnsTestResult } from './dnsRecommend'
import type { TdlChat, TdlItem, TdlJob, TdlLoginMode, TdlRangeType, TdlStatus } from './telegram'
import type {
  StartYoutubeRequest,
  YoutubeJob,
  YoutubeOptions,
  YoutubeStatus,
  YoutubeVideoMeta
} from './youtube'
import type {
  SpotifyExistingResult,
  SpotifyJobSummary,
  SpotifyLibraryStatus,
  SpotifyOptions,
  SpotifyPresetImport,
  SpotifyQualityRule,
  SpotifyServerTestResult,
  SpotifyStartRequest,
  SpotifyStatus,
  SpotifyTestResult,
  SpotifyTrackMeta,
  SpotifyWatchResult
} from './spotify'
import type { LabPlanInfo, LabPlanRun, LabState } from './lab'
import type {
  AppSettings,
  ScanPageResult,
  UsageHistoryQuery,
  UsageHistoryResult,
  CreateGroupInput,
  DnsConfig,
  DnsProfile,
  DownloadUpdate,
  FinishedDownload,
  GroupInfo,
  GroupPatch,
  BrowserInfo,
  IntegrationInfo,
  NetworkInterfaceInfo,
  ClipboardHistoryEntry,
  PendingLink,
  ProbeResult,
  RequestExtras,
  StartDownloadRequest,
  TorrentFileEntry,
  UpdateInfo
} from './types'

/** The request/response half of the IPC surface (every IpcChannels entry except the
 * main->renderer push events, downloadUpdated, networksChanged, magnetStatus, historyChanged, groupsChanged, labEvent, settingsChanged, settingsRefresh, clipboardHistoryChanged, linkReceived, tdlJobUpdated, tdlLoginEvent, youtubeJobUpdated and the spotify* push events) — one source of truth for
 * both lightningApi (preload) and registerIpcHandlers (main), so a signature drift between the two
 * is a compile error instead of a runtime one. */
export interface IpcContract {
  listInterfaces: { args: []; result: NetworkInterfaceInfo[] }
  pingInterfaces: { args: []; result: Record<string, number | null> }
  deviceBindingSupported: { args: []; result: boolean }
  openNetworkSettings: { args: []; result: void }
  updateSettings: { args: [patch: AppSettings]; result: void }
  /** Settings in its own window, on a page when one is named. */
  openSettingsWindow: { args: [page?: string]; result: void }
  /** Something Settings can only do in the main window: its dialogs and the guided tour. */
  runMainCommand: { args: [command: 'limits' | 'tour' | 'intro']; result: void }
  /** The saved DNS profiles and the app's default. */
  getDns: { args: []; result: DnsConfig }
  /** Looks the link's host up with every DNS (the system's, saved and well-known ones), measures
   * each server they lead to, and says which DNS suits it. The winner is remembered for Auto. */
  testDns: {
    args: [url: string, currentDnsId: string | null, extras?: RequestExtras]
    result: DnsTestResult
  }
  /** Adds or replaces a profile; servers are IP addresses, as a list or typed text. */
  saveDns: {
    args: [input: { id?: string; name: string; servers: string[] | string }]
    result: DnsProfile
  }
  removeDns: { args: [id: string]; result: void }
  /** The DNS the whole app uses; null is the system's. */
  setDefaultDns: { args: [id: string | null]; result: void }
  /** The DNS one download uses ('system' for the system's); null follows its group and the app. */
  setDownloadDns: { args: [id: string, dnsId: string | null]; result: void }
  /** `extras`: headers, Referer, Cookie or sign-in details the request needs. */
  /** The browser extension's pairing details; port is null while the integration is off. */
  getIntegration: { args: []; result: IntegrationInfo }
  /** A new pairing key: the extension paired with the old one has to be paired again. */
  regenerateIntegrationKey: { args: []; result: string }
  openExtensionFolder: { args: []; result: void }
  /** Browsers on this computer the extension can be added to. */
  listBrowsers: { args: []; result: BrowserInfo[] }
  /** Sets the extension up in Documents and opens the browser's extensions page; returns the folder. */
  addExtensionToBrowser: { args: [id: string]; result: string }
  probeUrl: { args: [url: string, extras?: RequestExtras]; result: ProbeResult }
  chooseDestinationFolder: { args: [defaultPath: string]; result: string | null }
  chooseTorrentFile: { args: []; result: string | null }
  readClipboardText: { args: []; result: string }
  /** The links the clipboard watcher noticed, newest first (Settings → Clipboard). */
  getClipboardHistory: { args: []; result: ClipboardHistoryEntry[] }
  removeClipboardEntry: { args: [id: string]; result: void }
  clearClipboardHistory: { args: []; result: void }
  /** Opens the entry's link in the Add dialog, as the notification would. */
  downloadClipboardEntry: { args: [id: string]; result: void }
  /** The newest `limit` lines of the app log, oldest first. */
  readLog: { args: [limit: number]; result: string[] }
  openLogFolder: { args: []; result: void }
  clearLog: { args: []; result: void }
  /** A text report for support: versions, networks, settings, counts, recent log and errors. */
  diagnosticReport: { args: []; result: string }
  /** Existing downloads, group files, finished entries and files on disk that these links repeat. */
  findDuplicates: {
    args: [urls: string[], destinationDir?: string, options?: DuplicateOptions]
    result: DuplicateMatch[]
  }
  /** Shows a download's file in its folder, by the download's own path. False when nothing is
   * there any more: history is re-sent, with it marked missing. */
  revealDownload: { args: [id: string]; result: boolean }
  /** Opens a finished download's file with the app the OS has for it. */
  openDownloadedFile: { args: [id: string]; result: void }
  startDownload: { args: [request: StartDownloadRequest]; result: string }
  /** Every download, oldest first, each as a snapshot. */
  listDownloads: { args: []; result: DownloadUpdate[] }
  /** Finished downloads, newest first. One is forgotten with removeDownload. */
  listHistory: { args: []; result: FinishedDownload[] }
  /** Forgets every finished download; their files stay. */
  clearHistory: { args: []; result: void }
  updateHistory: { args: [id: string, fileName: string]; result: void }
  /** Bytes each network has received in its selected calendar period, by id (see NetworkPreference.dataLimit). */
  networkUsage: { args: []; result: Record<string, number> }
  usageHistory: { args: [query: UsageHistoryQuery]; result: UsageHistoryResult }
  scanPage: { args: [url: string, all: boolean, extras?: RequestExtras]; result: ScanPageResult }
  resetNetworkUsage: { args: [id: string]; result: void }
  /** Bytes free on the drive holding `dir`; null when it can't be told. */
  freeSpace: { args: [dir: string]; result: number | null }
  /** A torrent download's files, in the torrent's order; empty for any other download. */
  torrentFiles: { args: [id: string]; result: TorrentFileEntry[] }
  /** Which of a torrent download's files to fetch, by index, as it runs or not. Refused for one
   * already downloaded, or with no room on disk for what's added. */
  chooseTorrentFiles: { args: [id: string, selected: number[]]; result: void }
  pauseDownload: { args: [id: string]; result: void }
  resumeDownload: { args: [id: string]; result: void }
  /** A fresh link to the same file, for a download whose link stopped working; it resumes.
   * `force`: no byte check against disk; the new link's ETag and date are taken and the last
   * blocks are downloaded again. A running or queued download is paused first. */
  relinkDownload: { args: [id: string, url: string, options?: { force?: boolean }]; result: void }
  setDownloadNetwork: { args: [id: string, networkId: string, enabled: boolean]; result: void }
  cancelDownload: { args: [id: string]; result: void }
  /** Removes a download, cancelling one under way. A finished one's file stays, unless
   * `trashFile`: then it goes to the Trash. */
  removeDownload: {
    args: [id: string, options?: { trashFile?: boolean; keepEntry?: boolean }]
    result: void
  }
  /** Every group, with the files of an auto group still waiting to start. */
  listGroups: { args: []; result: GroupInfo[] }
  /** Makes a group of the requests and starts it; `failed` says which files couldn't start. */
  createGroup: { args: [input: CreateGroupInput]; result: { group: GroupInfo; failed: string[] } }
  updateGroup: { args: [id: string, patch: GroupPatch]; result: void }
  /** Removes the group and its downloads, cancelling those under way. Finished files stay,
   * unless `trashFiles`: then they go to the Trash. Unfinished files are cancelled and their
   * partial data deleted only with `deletePartial`; otherwise they stay in the list, paused and
   * out of the group. `removeFolder` also removes the group's folder when it ends up empty. */
  removeGroup: {
    args: [
      id: string,
      options?: { trashFiles?: boolean; deletePartial?: boolean; removeFolder?: boolean }
    ]
    result: void
  }
  /** Adds files to a group: started at once in a manual group, queued for a network in an auto one. */
  addGroupItems: {
    args: [id: string, requests: StartDownloadRequest[]]
    result: { failed: string[] }
  }
  /** Drops a file of an auto group that hasn't started. */
  removeGroupItem: { args: [id: string, itemId: string]; result: void }
  /** The user chose the networks of one file of an auto group (`pin`) or gave it back to Auto
   * (`null`). For a file still waiting its networks are `networks`; a running one was already
   * switched with setDownloadNetwork. */
  setGroupFileChoice: {
    args: [id: string, fileId: string, networks: string[] | null]
    result: void
  }
  /** Tries a group's failed files again: those that can continue do, the rest start over from a
   * fresh look at their link. `only` names the files (downloads or waiting ones); left out, all. */
  /** Starts a group that was added for later. */
  startGroup: { args: [id: string]; result: void }
  /** Pauses every file of the group, and keeps its waiting files from starting until resumed. */
  pauseGroup: { args: [id: string]; result: void }
  retryGroup: { args: [id: string, only?: string[]]; result: { failed: string[] } }
  checkForUpdate: { args: []; result: UpdateInfo | null }
  /** The user pressed Check for updates: asks GitHub now (not the startup answer) and says
   * whether that worked. A found update is never marked dismissed. */
  checkForUpdateNow: { args: []; result: { ok: boolean; update: UpdateInfo | null } }
  /** A link the OS handed over (main/openLinks.ts), once; null when there's none. */
  takePendingLink: { args: []; result: PendingLink | null }
  /** The Test lab (main/debug/lab.ts): its plans, and what a run (or the last run) has done. */
  labList: { args: []; result: LabPlanInfo[] }
  labGetState: { args: []; result: LabState }
  /** Runs one plan to its end and gives how it went; the window follows it through labEvent. */
  labRun: { args: [planId: string]; result: LabPlanRun }
  labRunAll: { args: []; result: LabState }
  /** The second half of a plan that needed Lightning restarted. */
  labVerify: { args: [planId: string]; result: LabPlanRun }
  /** Stops the running plan (it cleans up first) and brings the real networks back. */
  labStop: { args: []; result: void }
  /** Telegram downloads (main/telegram): the bundled tdl program and whether it is signed in. */
  tdlStatus: { args: []; result: TdlStatus }
  /** Starts a sign-in; the sessionId names its tdlLoginEvent pushes. */
  tdlLoginStart: {
    args: [mode: TdlLoginMode, options?: { desktopDir?: string; passcode?: string }]
    result: string
  }
  /** The phone number, code or password a sign-in asked for. */
  tdlLoginAnswer: { args: [sessionId: string, value: string]; result: void }
  tdlLoginCancel: { args: [sessionId: string]; result: void }
  /** Signs out and deletes tdl's stored session. */
  tdlLogout: { args: []; result: void }
  tdlListChats: { args: []; result: TdlChat[] }
  /** The messages of a chat range that hold files, to review before they are downloaded. */
  tdlExportPreview: {
    args: [input: { chat: string; rangeType: TdlRangeType; range: string; filter?: string }]
    result: { file: string; items: TdlItem[] }
  }
  /** Queues a job from links, or from an export file (all of it, or only `keys`). */
  tdlStartJob: {
    args: [input: { links?: string[]; exportFile?: string; keys?: string[]; dir?: string }]
    result: string
  }
  tdlListJobs: { args: []; result: TdlJob[] }
  tdlPauseJob: { args: [id: string]; result: void }
  tdlResumeJob: { args: [id: string]; result: void }
  tdlCancelJob: { args: [id: string]; result: void }
  tdlRetryJob: { args: [id: string]; result: void }
  /** Forgets a job (cancelling one under way); its files stay, unless `trashFiles`. */
  tdlRemoveJob: { args: [id: string, options?: { trashFiles?: boolean }]; result: void }
  /** Shows / opens one item's file; false when it is not there. */
  tdlRevealItem: { args: [jobId: string, key: string]; result: boolean }
  tdlOpenItem: { args: [jobId: string, key: string]; result: boolean }

  /** YouTube downloads (main/youtube) */
  youtubeStatus: { args: []; result: YoutubeStatus }
  youtubeProbe: { args: [url: string, offerId?: string]; result: YoutubeVideoMeta }
  youtubeStart: { args: [request: StartYoutubeRequest]; result: YoutubeJob }
  youtubeListJobs: { args: []; result: YoutubeJob[] }
  youtubePauseJob: { args: [id: string]; result: void }
  youtubeResumeJob: { args: [id: string]; result: void }
  youtubeCancelJob: { args: [id: string]; result: void }
  youtubeRetryJob: { args: [id: string]; result: void }
  youtubeRemoveJob: { args: [id: string, deleteFile?: boolean]; result: void }
  youtubeRevealJob: { args: [id: string]; result: void }
  youtubeOpenJob: { args: [id: string]; result: void }
  youtubeGetOptions: { args: []; result: YoutubeOptions }
  youtubeSetOptions: { args: [options: Partial<YoutubeOptions>]; result: YoutubeOptions }
  youtubeChooseFolder: { args: [defaultPath?: string]; result: string | null }
  youtubeChooseCookies: { args: []; result: string | null }
  /** The browsers installed here that can lend their YouTube sign-in. */
  youtubeBrowsers: { args: []; result: Exclude<YoutubeOptions['cookiesBrowser'], ''>[] }
  /** Opens youtube.com in the default browser so the Lightning extension there sends a fresh
   * YouTube sign-in. */
  youtubeGetBrowserSignIn: { args: []; result: { opened: boolean } }
  /** macOS: opens System Settings at Full Disk Access (Safari's cookies need it). */
  openFullDiskAccess: { args: []; result: void }
  /** The macOS privacy permissions Lightning holds. */
  permissionStatus: { args: []; result: PermissionStatus }
  /** Opens System Settings at a permission, with the drag panel over it. */
  guidePermission: { args: [kind: PermissionKind]; result: void }
  youtubeCancelOffer: { args: [id: string]; result: void }

  /** Spotify downloads (main/spotify) */
  spotifyStatus: { args: []; result: SpotifyStatus }
  /** Starts reading a link; progress and the result arrive as spotifyProbeProgress / spotifyProbeDone. */
  spotifyProbe: { args: [url: string]; result: { probeId: string } }
  spotifyProbeCancel: { args: [probeId: string]; result: void }
  /** A page of a probed collection's tracks (count ≤ 500), so 5,000 never cross in one message. */
  spotifyProbeTracks: {
    args: [probeId: string, from: number, count: number]
    result: SpotifyTrackMeta[]
  }
  spotifyStart: {
    args: [request: SpotifyStartRequest]
    result: { jobId: string; warning?: string }
  }
  /** Which probed tracks are already downloaded: in the library, or in the folder `dir` would use. */
  spotifyCheckExisting: {
    args: [probeId: string, dir?: string]
    result: SpotifyExistingResult
  }
  /** Searches and inspects (no download) one track on the download source. */
  spotifyTestSource: {
    args: [probeId: string, index?: number]
    result: SpotifyTestResult
  }
  spotifyListJobs: { args: []; result: SpotifyJobSummary[] }
  /** Opens one job's tracks (patches follow as spotifyTrackPatch); null closes it. */
  spotifyWatchJob: { args: [jobId: string | null]; result: SpotifyWatchResult | null }
  spotifyPause: { args: [jobIds: string[]]; result: void }
  spotifyResume: { args: [jobIds: string[]]; result: void }
  spotifyCancel: { args: [jobIds: string[]]; result: void }
  /** Retries the given tracks, or every failed, no-match and no-lossless track. With `rule`
   * 'fastest' the retried tracks take a lossy file ("download these lossy"). */
  spotifyRetry: {
    args: [jobId: string, indexes?: number[], rule?: SpotifyQualityRule]
    result: void
  }
  /** Gives one track a link of the user's own (null takes it away) and downloads it again. */
  spotifySetSource: {
    args: [jobId: string, index: number, url: string | null]
    result: boolean
  }
  spotifyRemove: { args: [jobIds: string[], options: { trashFiles: boolean }]; result: void }
  spotifyReveal: { args: [jobId: string, index?: number]; result: boolean }
  spotifyOpen: { args: [jobId: string, index: number]; result: boolean }
  spotifyExportM3u: { args: [jobId: string]; result: string | null }
  spotifyReleaseHold: { args: []; result: void }
  spotifyGetOptions: { args: []; result: SpotifyOptions }
  spotifySetOptions: { args: [patch: Partial<SpotifyOptions>]; result: SpotifyOptions }
  /** Stores (or with null, forgets) a secret; the Spotify app key is tested first. */
  spotifySetSecret: {
    args: [which: 'spotifyApp' | 'server', value: string | null]
    result: { ok: boolean; error?: string }
  }
  spotifyChooseFolder: { args: [defaultPath?: string]; result: string | null }
  spotifyPickTool: { args: []; result: string | null }
  /** Reads /v1/health of the saved server URL (with the saved key). */
  spotifyTestServer: { args: []; result: SpotifyServerTestResult }
  /** A file chooser for a tool preset (JSON); null when cancelled. */
  spotifyImportPreset: { args: []; result: SpotifyPresetImport | null }
  spotifyLibraryStatus: { args: []; result: SpotifyLibraryStatus }
  /** Indexes the library folders now; resolves when the scan is done. */
  spotifyLibraryScan: { args: []; result: SpotifyLibraryStatus }
}
