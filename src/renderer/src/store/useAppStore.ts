import { sameProxyEndpoint } from '@shared/proxy'
import { CLIPBOARD_OFFER_MS } from '@shared/clipboardLinks'
import { connectionsOnly, isVpn } from '@shared/networks'
import type { FileKind } from '@shared/fileKind'
import { applyDownloadUpdate } from '@shared/downloadUpdate'
import type { TgMediaKind } from '@shared/telegram'
import type {
  AppSettings,
  DownloadState,
  DownloadUpdate,
  FinishedDownload,
  GroupInfo,
  NetworkInterfaceInfo,
  NetworkPreference,
  NetworkPreferences,
  RequestExtras,
  ResolvedPrefs,
  SettingsPush,
  StatusBarPrefs,
  ThemeSource,
  UpdateInfo,
  ProxyConfig
} from '@shared/types'
import { create } from 'zustand'

export interface GroupUi {
  open: boolean
  decisions: boolean
}

const GROUP_UI_KEY = 'lightning.groupUi'

function loadGroupUi(): Record<string, GroupUi> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(GROUP_UI_KEY) ?? '{}')
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, GroupUi>) : {}
  } catch {
    return {}
  }
}

/** What the list shows by status: the menu's four, and the sidebar's finer ones. */
export type DownloadFilter =
  'all' | 'progress' | 'finished' | 'failed' | 'downloading' | 'queued' | 'paused'

/** The list's columns, as the user left them (see components/downloads/columns.ts). */
export type ColumnId = 'name' | 'size' | 'status' | 'speed' | 'eta' | 'added' | 'connections'
export type SortKey = ColumnId
export interface TableLayout {
  sort: { key: SortKey; dir: 'asc' | 'desc' }
  widths: Partial<Record<ColumnId, number>>
  hidden: ColumnId[]
  /** Whole file names over as many lines as they need, not cut with "…". */
  wrapNames: boolean
}

const TABLE_KEY = 'lightning.table'
const DEFAULT_TABLE: TableLayout = {
  sort: { key: 'status', dir: 'asc' },
  widths: {},
  hidden: [],
  wrapNames: false
}

const COLUMN_IDS: ColumnId[] = ['name', 'size', 'status', 'speed', 'eta', 'added', 'connections']

/** A saved table layout made safe to use: unknown columns dropped, widths numbers in a sane range,
 * the name and status columns never hidden, and the defaults for anything unreadable. */
export function sanitizeTable(raw: unknown): TableLayout {
  const parsed = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const known = (id: unknown): id is ColumnId => COLUMN_IDS.includes(id as ColumnId)
  const sort = parsed.sort as { key?: unknown; dir?: unknown } | undefined
  const widths: Partial<Record<ColumnId, number>> = {}
  if (parsed.widths && typeof parsed.widths === 'object') {
    for (const [id, width] of Object.entries(parsed.widths)) {
      if (known(id) && typeof width === 'number' && Number.isFinite(width)) {
        widths[id] = Math.min(2000, Math.max(20, Math.round(width)))
      }
    }
  }
  const hidden = Array.isArray(parsed.hidden)
    ? [...new Set(parsed.hidden.filter(known))].filter((id) => id !== 'name' && id !== 'status')
    : []
  return {
    sort:
      sort && known(sort.key) && (sort.dir === 'asc' || sort.dir === 'desc')
        ? { key: sort.key, dir: sort.dir }
        : DEFAULT_TABLE.sort,
    widths,
    hidden,
    wrapNames: parsed.wrapNames === true
  }
}

function loadTable(): TableLayout {
  try {
    return sanitizeTable(JSON.parse(localStorage.getItem(TABLE_KEY) ?? '{}'))
  } catch {
    return DEFAULT_TABLE
  }
}

/** Forgets the saved layout: the table is as it first was. */
function forgetTable(): void {
  try {
    localStorage.removeItem(TABLE_KEY)
  } catch {
    // Nothing saved to forget.
  }
}

function saveTable(layout: TableLayout): void {
  try {
    localStorage.setItem(TABLE_KEY, JSON.stringify(layout))
  } catch {
    // Not remembered across launches; still kept for this one.
  }
}

type LoadStatus = 'idle' | 'loading' | 'ready' | 'error'

/** What the window shows: the list of downloads, or one download. */
export type View =
  | { name: 'list' }
  | { name: 'download'; id: string }
  /** The Telegram section; `kind` narrows it to one media group. */
  | { name: 'telegram'; kind: TgMediaKind | null }
  | { name: 'youtube' }
  | { name: 'spotify' }

interface AppStore {
  /** The connections the UI lists: never a VPN tunnel (those are one separate layer). */
  interfaces: NetworkInterfaceInfo[]
  /** The VPN tunnels detected; shown only by the VPN control. */
  vpnInterfaces: NetworkInterfaceInfo[]
  /** Everything detected, VPN tunnels included. For colours and starting downloads only. */
  allInterfaces: NetworkInterfaceInfo[]
  interfacesStatus: LoadStatus
  interfacesError: string | null
  latencies: Record<string, number | null>
  /** User customizations (name/color) per network interface id — persisted in the main process. */
  networkPreferences: NetworkPreferences

  /** Persisted in the main process alongside nativeTheme.themeSource. */
  themeSource: ThemeSource

  /** Null until the one-time startup check resolves, or if it found nothing worth showing
   * (already up to date, already dismissed, or the check failed). */
  availableUpdate: UpdateInfo | null
  /** Which title bar buttons Settings → Interface has switched on. */
  showLogs: boolean
  /** The list is scrolled away from its top: it then holds its order instead of re-sorting. */
  listScrolled: boolean
  setListScrolled: (scrolled: boolean) => void
  showDebug: boolean
  setTitleBarButtons: (patch: { showLogs?: boolean; showDebug?: boolean }) => void
  /** Every saved pref as last known. Writers send this whole object, since main replaces the prefs
   * with what is sent: so a change from the side panel never undoes one made in Settings. */
  prefsSnapshot: ResolvedPrefs
  setPrefsSnapshot: (prefs: ResolvedPrefs) => void
  /** The side panel of the list is hidden (Settings → Interface shows it again). */
  sidebarHidden: boolean
  setSidebarHidden: (on: boolean) => void
  /** The Hide action of the side panel: hidden and saved. */
  hideSidebar: () => void
  /** Whether each file's website is shown under its name (Settings → Interface). */
  showSourceHost: boolean
  /** Whether rows show a progress line along their bottom (Settings → Interface). */
  progressLine: boolean
  /** The status bar's items and menu (Settings → Status bar). */
  statusBar: StatusBarPrefs
  setStatusBar: (statusBar: StatusBarPrefs) => void

  homeDir: string
  downloadsDir: string

  /** Every download that isn't finished, by id — running, queued, paused or failed. */
  downloads: Record<string, DownloadState>
  /** Finished downloads, newest first (see main/download/history.ts). */
  history: FinishedDownload[]
  /** Groups of downloads (see main/groups), with the files of an auto group still waiting. */
  groups: GroupInfo[]
  /** The group whose edit dialog is open. */
  editingGroupId: string | null
  view: View
  downloadFilter: DownloadFilter
  setDownloadFilter: (filter: DownloadFilter) => void
  /** The sidebar's file-type group, or null for every kind. */
  kindFilter: FileKind | null
  setKindFilter: (kind: FileKind | null) => void
  /** The search box over the list. */
  search: string
  setSearch: (text: string) => void
  /** Sort, column widths and hidden columns of the downloads table; remembered. */
  tableLayout: TableLayout
  sortBy: (key: SortKey) => void
  /** Several columns at once, e.g. two that trade width across a divider. */
  setColumnWidths: (widths: Partial<Record<ColumnId, number>>) => void
  setWrapNames: (on: boolean) => void
  toggleColumn: (id: ColumnId) => void
  /** Back to the default layout, forgetting the saved one. */
  resetTableLayout: () => void
  /** The New download dialog, over whatever the window shows. */
  newDownloadOpen: boolean
  /** The Add several links dialog. */
  multiLinksOpen: boolean
  /** Links (and the cookies and page they came with) the browser extension collected, for the several-links dialog to start from. */
  multiLinksSeed: { links: string[]; extras?: RequestExtras } | null
  /** Persisted — how many downloads run at once; the rest wait in the queue. */
  downloadsAtOnce: number
  /** Persisted — the speed limits (see AppSettings). */
  speedLimit: number | undefined
  slowMode: boolean
  slowModeSpeed: number
  /** Persisted — whether VPN tunnels may be used as connections. */
  useVpn: boolean
  setUseVpn: (useVpn: boolean) => void
  /** Settings changed from main (the Test lab), not by the window: shown, not saved again. */
  receiveSettings: (settings: SettingsPush) => void

  /** Lifted out of the Idle screen so it survives a swap to/from the No-connections screen. */
  draftUrl: string
  /** The link last started: still on the clipboard afterwards, so not offered again. */
  startedUrl: string
  /** Persisted — the last folder picked, falling back to downloadsDir. */
  destinationDir: string

  /** Asks the main process for the network list now; it also pushes every change. */
  loadInterfaces: () => Promise<void>
  receiveInterfaces: (interfaces: NetworkInterfaceInfo[]) => void
  refreshLatencies: () => Promise<void>
  setNetworkPreference: (id: string, patch: NetworkPreference) => void
  setThemeSource: (source: ThemeSource) => void
  checkForUpdate: () => Promise<void>
  /** The Settings button: a fresh check. 'failed' when GitHub couldn't be reached. */
  checkForUpdateNow: () => Promise<'available' | 'current' | 'failed'>
  dismissUpdate: () => void
  /** A snapshot or an update of a download, from the main process. */
  receiveDownloadUpdate: (update: DownloadUpdate) => void
  /** Finished downloads as main lists them; any that finished leave `downloads`. */
  receiveHistory: (history: FinishedDownload[]) => void
  receiveGroups: (groups: GroupInfo[]) => void
  /** Which groups are open in the list, and which have their decisions list open. Kept here (not
   * in the row) so a row that moves between sections, or remounts, stays as the user left it. */
  groupUi: Record<string, GroupUi>
  toggleGroupUi: (id: string, key: keyof GroupUi) => void
  /** Text typed into a group's "Add links" box, kept while the dialog is open or pushes arrive. */
  groupDrafts: Record<string, string>
  setGroupDraft: (id: string, text: string) => void
  /** The ticked downloads of the list. */
  selectedDownloads: Set<string>
  setSelectedDownloads: (next: Set<string> | ((previous: Set<string>) => Set<string>)) => void
  editGroup: (id: string | null) => void
  /** Removes a download (cancelling one under way), or forgets a finished one. */
  removeDownload: (id: string, options?: { trashFile?: boolean }) => void
  setView: (view: View) => void
  /** Opens New download, with `link` in its link field when one is given. `autoClose` (a link the
   * clipboard offered) closes it after a while, unless the person uses it. */
  openNewDownload: (
    link?: string,
    replacesId?: string,
    extras?: RequestExtras,
    autoClose?: boolean
  ) => void
  /** When the open New download closes by itself, as a time in ms; null when it stays open. */
  newDownloadCloseAt: number | null
  /** When the open Add several links closes by itself; null when it stays open. */
  multiLinksCloseAt: number | null
  /** What the browser knew about the link New download was opened with (see PendingLink). */
  draftExtras: RequestExtras | null
  /** A finished download whose file is gone, which the download now being set up replaces. */
  replacesId: string | null
  closeNewDownload: () => void
  openMultiLinks: (seed?: { links: string[]; extras?: RequestExtras }, autoClose?: boolean) => void
  closeMultiLinks: () => void
  setDownloadsAtOnce: (count: number) => void
  /** Each one applies at once, to every download (see main/network/limits.ts). */
  setSpeedLimit: (bytesPerSec: number | undefined) => void
  setSlowMode: (on: boolean) => void
  setSlowModeSpeed: (bytesPerSec: number) => void
  setDraftUrl: (url: string) => void
  setDestinationDir: (dir: string) => void

  /** The Speed and data limits dialog, opened from outside its screen (Settings → Network). The
   * screen clears the flag when it opens the dialog. */
  limitsDialogOpen: boolean
  /** The page the limits dialog opens on, when it was asked for one (null: the general page). */
  limitsDialogPage: string | null
  openLimitsDialog: (page?: string | null) => void
  closeLimitsDialog: () => void
}

/** A proxy as the window keeps it once saved: whether it has a password, as main decides it (see
 * keepSavedPasswords): none sent keeps the one saved for the same proxy and username. */
function withoutPassword(
  { password, ...proxy }: ProxyConfig,
  before: ProxyConfig | undefined
): ProxyConfig {
  const kept = before?.hasPassword === true && sameProxyEndpoint(before, proxy)
  return { ...proxy, hasPassword: password === undefined ? kept : password !== '' }
}

// Finished ids, built once per history list: every progress push checks it.
const historyIdCache = new WeakMap<FinishedDownload[], Set<string>>()
function historyIds(history: FinishedDownload[]): Set<string> {
  let ids = historyIdCache.get(history)
  if (!ids) {
    ids = new Set(history.map((entry) => entry.id))
    historyIdCache.set(history, ids)
  }
  return ids
}

// Settings saved by the main process, read once before the first paint (see InitialState).
const initial = window.lightning.initialState

/** Every setting changes optimistically: the store is updated first so the UI feels instant,
 * then this saves it. The store stays the source of truth either way — a failed save just means
 * the change isn't remembered next launch. */
function persist(patch: AppSettings): void {
  window.lightning.updateSettings(patch).catch(() => {})
}

export const useAppStore = create<AppStore>((set, get) => ({
  interfaces: [],
  vpnInterfaces: [],
  allInterfaces: [],
  interfacesStatus: 'idle',
  interfacesError: null,
  latencies: {},
  networkPreferences: initial.networkPreferences,
  themeSource: initial.themeSource,
  availableUpdate: null,
  showLogs: window.lightning.initialState.prefs.showLogs,
  listScrolled: false,
  setListScrolled: (listScrolled) => set({ listScrolled }),
  showDebug: window.lightning.initialState.prefs.showDebug,
  setTitleBarButtons: (patch) => set(patch),
  prefsSnapshot: window.lightning.initialState.prefs,
  setPrefsSnapshot: (prefsSnapshot) =>
    set({
      prefsSnapshot,
      sidebarHidden: prefsSnapshot.sidebarHidden,
      showSourceHost: prefsSnapshot.showSourceHost,
      progressLine: prefsSnapshot.progressLine
    }),
  sidebarHidden: window.lightning.initialState.prefs.sidebarHidden,
  setSidebarHidden: (sidebarHidden) => {
    const prefsSnapshot = { ...get().prefsSnapshot, sidebarHidden }
    set({ sidebarHidden, prefsSnapshot })
    persist({ prefs: prefsSnapshot })
  },
  hideSidebar: () => get().setSidebarHidden(true),
  showSourceHost: window.lightning.initialState.prefs.showSourceHost,
  progressLine: window.lightning.initialState.prefs.progressLine,
  statusBar: window.lightning.initialState.prefs.statusBar,
  setStatusBar: (statusBar) => set({ statusBar }),

  homeDir: initial.homeDir,
  downloadsDir: initial.downloadsDir,

  downloads: {},
  history: [],
  groups: [],
  editingGroupId: null,
  view: { name: 'list' },
  downloadFilter: 'all',
  setDownloadFilter: (downloadFilter) => set({ downloadFilter }),
  kindFilter: null,
  setKindFilter: (kindFilter) => set({ kindFilter }),
  search: '',
  setSearch: (search) => set({ search }),
  tableLayout: loadTable(),
  // Clicking the sorted column flips it; another column starts ascending.
  sortBy: (key) => {
    const { sort } = get().tableLayout
    const tableLayout = {
      ...get().tableLayout,
      sort: {
        key,
        dir: sort.key === key && sort.dir === 'asc' ? ('desc' as const) : ('asc' as const)
      }
    }
    set({ tableLayout })
    saveTable(tableLayout)
  },
  setColumnWidths: (widths) => {
    const rounded = Object.fromEntries(
      Object.entries(widths).map(([id, width]) => [id, Math.round(width)])
    )
    const tableLayout = {
      ...get().tableLayout,
      widths: { ...get().tableLayout.widths, ...rounded }
    }
    set({ tableLayout })
    saveTable(tableLayout)
  },

  setWrapNames: (wrapNames) => {
    const tableLayout = { ...get().tableLayout, wrapNames }
    set({ tableLayout })
    saveTable(tableLayout)
  },

  toggleColumn: (id) => {
    const { hidden } = get().tableLayout
    const tableLayout = {
      ...get().tableLayout,
      hidden: hidden.includes(id) ? hidden.filter((other) => other !== id) : [...hidden, id]
    }
    set({ tableLayout })
    saveTable(tableLayout)
  },
  resetTableLayout: () => {
    forgetTable()
    set({ tableLayout: DEFAULT_TABLE })
  },
  newDownloadOpen: false,
  multiLinksOpen: false,
  multiLinksSeed: null,
  downloadsAtOnce: initial.downloadsAtOnce,
  speedLimit: initial.speedLimit,
  slowMode: initial.slowMode,
  slowModeSpeed: initial.slowModeSpeed,
  useVpn: initial.useVpn,
  receiveSettings: (settings) => set({ ...settings }),
  setUseVpn: (useVpn) => {
    set({ useVpn })
    persist({ useVpn })
  },

  draftUrl: '',
  startedUrl: '',
  destinationDir: initial.destinationDir ?? initial.downloadsDir,

  loadInterfaces: async () => {
    // A re-scan keeps showing the last result rather than flashing back to 'loading'.
    if (get().interfacesStatus !== 'ready') set({ interfacesStatus: 'loading' })
    set({ interfacesError: null })
    try {
      get().receiveInterfaces(await window.lightning.listInterfaces())
    } catch (error) {
      set({
        interfacesStatus: 'error',
        interfacesError: error instanceof Error ? error.message : String(error)
      })
    }
  },

  receiveInterfaces: (allInterfaces) =>
    set({
      allInterfaces,
      interfaces: connectionsOnly(allInterfaces),
      vpnInterfaces: allInterfaces.filter(isVpn),
      interfacesStatus: 'ready',
      interfacesError: null
    }),

  refreshLatencies: async () => {
    try {
      const latencies = await window.lightning.pingInterfaces()
      set({ latencies })
    } catch {
      // Latency is a nice-to-have readout — a failed probe just leaves stale values.
    }
  },

  // An explicit `undefined` in `patch` clears that field; main drops an entry left with neither.
  setNetworkPreference: (id, patch) => {
    const preferences = get().networkPreferences
    const preference = { ...preferences[id], ...patch }
    // A password typed goes to main, which encrypts it: the window keeps only that there is one,
    // and what it sends later, with none, keeps it.
    const shown = preference.proxy
      ? { ...preference, proxy: withoutPassword(preference.proxy, preferences[id]?.proxy) }
      : preference
    set({ networkPreferences: { ...preferences, [id]: shown } })
    persist({ networkPreferences: { ...preferences, [id]: preference } })
  },

  setThemeSource: (themeSource) => {
    set({ themeSource })
    persist({ themeSource })
  },

  checkForUpdate: async () => {
    try {
      const availableUpdate = await window.lightning.checkForUpdate()
      set({ availableUpdate })
    } catch {
      // Best-effort — a failed check just leaves the banner hidden.
    }
  },

  checkForUpdateNow: async () => {
    try {
      const { ok, update } = await window.lightning.checkForUpdateNow()
      if (!ok) return 'failed'
      // Shown inline by Settings and as the title bar icon — not as a second dialog on top.
      set({ availableUpdate: update ? { ...update, dismissed: true } : null })
      return update ? 'available' : 'current'
    } catch {
      return 'failed'
    }
  },

  dismissUpdate: () => {
    const update = get().availableUpdate
    if (!update) return
    // Keeps the update visible as a quiet titlebar icon rather than clearing it outright.
    set({ availableUpdate: { ...update, dismissed: true } })
    persist({ dismissedUpdateVersion: update.version })
  },

  receiveDownloadUpdate: (update) => {
    const { downloads, history } = get()
    // Finished already: an update that arrives late mustn't bring it back.
    if (historyIds(history).has(update.state.id)) return
    const previous = downloads[update.state.id] ?? null
    const download = applyDownloadUpdate(previous, update)
    if (!download || download === previous) return
    set({ downloads: { ...downloads, [download.id]: download } })
  },

  receiveHistory: (history) => {
    const { downloads, history: current } = get()
    // An entry that did not change keeps its object, so the rows showing it do not re-render.
    const before = new Map(current.map((entry) => [entry.id, entry]))
    let historyChanged = history.length !== current.length
    const next = history.map((entry) => {
      const old = before.get(entry.id)
      if (old && JSON.stringify(old) === JSON.stringify(entry)) return old
      historyChanged = true
      return entry
    })
    // Finished downloads leave the live map; it is copied only when one of them was in it.
    const finished = new Set(history.map((entry) => entry.id))
    const leaving = Object.keys(downloads).some((id) => finished.has(id))
    if (!historyChanged && !leaving) return
    set({
      history: historyChanged ? next : current,
      ...(leaving
        ? {
            downloads: Object.fromEntries(
              Object.entries(downloads).filter(([id]) => !finished.has(id))
            )
          }
        : {})
    })
  },

  receiveGroups: (groups) => {
    // Keep what the window already holds when nothing changed, so a push that brings the same
    // groups again re-renders nothing.
    const before = get().groups
    if (JSON.stringify(before) === JSON.stringify(groups)) return
    set({ groups })
  },
  groupUi: loadGroupUi(),
  toggleGroupUi: (id, key) => {
    const current = get().groupUi[id] ?? { open: false, decisions: false }
    const groupUi = { ...get().groupUi, [id]: { ...current, [key]: !current[key] } }
    set({ groupUi })
    try {
      localStorage.setItem(GROUP_UI_KEY, JSON.stringify(groupUi))
    } catch {
      // Not remembered across launches; still kept for this one.
    }
  },
  groupDrafts: {},
  setGroupDraft: (id, text) => set({ groupDrafts: { ...get().groupDrafts, [id]: text } }),
  selectedDownloads: new Set<string>(),
  setSelectedDownloads: (next) =>
    set({
      selectedDownloads: typeof next === 'function' ? next(get().selectedDownloads) : next
    }),
  editGroup: (editingGroupId) => set({ editingGroupId }),

  removeDownload: (id, options) => {
    const { [id]: removed, ...downloads } = get().downloads
    void removed
    set({ downloads, history: get().history.filter((entry) => entry.id !== id) })
    void window.lightning.removeDownload(id, options).catch(() => {})
  },

  setView: (view) => set({ view }),

  replacesId: null,
  draftExtras: null,
  newDownloadCloseAt: null,
  multiLinksCloseAt: null,
  openNewDownload: (link, replacesId, extras, autoClose) =>
    set(
      link === undefined
        ? {
            newDownloadOpen: true,
            replacesId: null,
            draftExtras: null,
            newDownloadCloseAt: null
          }
        : {
            newDownloadOpen: true,
            draftUrl: link,
            replacesId: replacesId ?? null,
            draftExtras: extras ?? null,
            newDownloadCloseAt: autoClose === true ? Date.now() + CLIPBOARD_OFFER_MS : null
          }
    ),

  closeNewDownload: () =>
    set({
      newDownloadOpen: false,
      replacesId: null,
      draftExtras: null,
      newDownloadCloseAt: null
    }),
  openMultiLinks: (seed, autoClose) =>
    set({
      multiLinksOpen: true,
      multiLinksSeed: seed ?? null,
      multiLinksCloseAt: autoClose === true ? Date.now() + CLIPBOARD_OFFER_MS : null
    }),
  closeMultiLinks: () =>
    set({ multiLinksOpen: false, multiLinksSeed: null, multiLinksCloseAt: null }),

  setDownloadsAtOnce: (downloadsAtOnce) => {
    set({ downloadsAtOnce })
    persist({ downloadsAtOnce })
  },

  setSpeedLimit: (speedLimit) => {
    set({ speedLimit })
    persist({ speedLimit })
  },

  setSlowMode: (slowMode) => {
    set({ slowMode })
    persist({ slowMode })
  },

  setSlowModeSpeed: (slowModeSpeed) => {
    set({ slowModeSpeed })
    persist({ slowModeSpeed })
  },

  setDraftUrl: (draftUrl) => set({ draftUrl }),
  limitsDialogOpen: false,
  limitsDialogPage: null,
  openLimitsDialog: (page) => set({ limitsDialogOpen: true, limitsDialogPage: page ?? null }),
  closeLimitsDialog: () => set({ limitsDialogOpen: false }),
  setDestinationDir: (destinationDir) => {
    set({ destinationDir })
    persist({ destinationDir })
  }
}))
