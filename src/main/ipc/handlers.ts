import { setSettingsApplier } from '../settingsToggle'
import { broadcastSettingsRefresh, openSettingsWindow } from '../settingsWindow'
import { rmdir, stat, statfs } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import {
  app,
  clipboard,
  dialog,
  ipcMain,
  nativeTheme,
  powerMonitor,
  shell,
  BrowserWindow
} from 'electron'
import { describeError } from '../../shared/errors'
import { IpcChannels } from '../../shared/ipc-channels'
import type { IpcContract } from '../../shared/ipc-contract'
import {
  DEFAULT_SLOW_MODE_SPEED,
  DOWNLOADS_AT_ONCE,
  type AppSettings,
  type CreateGroupInput,
  type GroupInfo,
  type GroupPatch,
  type InitialState,
  type RequestExtras,
  type SettingsPush,
  type StartDownloadRequest,
  type ThemeSource
} from '../../shared/types'
import { DownloadManager } from '../download/downloadManager'
import { getDefaultDownloadsDir, getHomeDir } from '../download/paths'
import { findInHistory, listHistory } from '../download/history'
import { probeUrl } from '../download/probe'
import { onMagnetCheckStatus } from '../download/torrent/metadata'
import { scanPage } from '../download/pageScan'
import { askWhatNext, runFinishedAction } from '../postActions'
import { ScheduleController } from '../scheduleController'
import {
  addExtensionToBrowser,
  installExtension,
  installedExtensionFolder,
  installedBrowsers,
  integrationToken,
  regenerateToken
} from '../integration'
import { ALWAYS_ALLOWED, DEFAULT_SCHEDULE } from '../../shared/schedule'
import { normalizeRequest, sanitizeExtras } from '../../shared/requestHeaders'
import { deviceBindingSupported } from '../network/deviceBinding'
import { takePendingLink } from '../openLinks'
import { measureLatencies } from '../network/latency'
import { NetworkMonitor } from '../network/interfaces'
import { startRelay } from '../network/relayClients'
import { preferencesForWindow } from '../proxyPasswords'
import { systemResolve } from '../network/routes'
import { relayFallback, relayNetworks } from '../../shared/networks'
import { AutoScheduler } from '../groups/autoScheduler'
import { GroupStore } from '../groups/groupStore'
import { clearLog, log, logFilePath, readLog } from '../logger'
import { redactUrl } from '../../shared/urlTools'
import { diagnosticReport } from '../diagnostics'
import { findDuplicates } from '../download/findDuplicates'
import { appVariant } from '../variant'
import { applyBehavior, getClipboardWatcher, integrationPort } from '../appBehavior'
import { loadSettings, prefsOf, saveSettings } from '../settings'
import { AUTO_DNS, DnsService, SYSTEM_DNS } from '../network/dns'
import { testDnsForUrl, type DnsCandidate } from '../network/dnsTest'
import { DNS_PRESETS } from '../../shared/dnsPresets'
import { SYSTEM_NAME } from '../../shared/dnsRecommend'
import { testKnobs } from '../testKnobs'
import { checkForUpdate, UPDATE_PAGE_URL } from '../updateCheck'
import { handle, sendToWindow } from './ipcHelpers'

async function openNetworkSettings(): Promise<void> {
  if (process.platform === 'win32') {
    await shell.openExternal('ms-settings:network-status')
  } else if (process.platform === 'darwin') {
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.network')
  } else if (process.platform === 'linux') {
    try {
      const { exec } = await import('node:child_process')
      exec('gnome-control-center network || nm-connection-editor || true')
    } catch {
      // Best-effort
    }
  }
}

const DESTINATION_CHECK_MS = 300
const BEHAVIOR_DEBOUNCE_MS = 250

/** The window is trusted to send the right types, but not to be the only thing that could. */
function requireAbsolutePath(value: unknown, what: string): string {
  if (typeof value !== 'string' || value === '' || !isAbsolute(value)) {
    throw new Error(`${what} must be an absolute path.`)
  }
  return value
}

/** The window's list of networks: ids only (the checks startDownload makes). */
function requireNetworkIds(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string')) {
    throw new Error('The networks must be a list of ids.')
  }
  return value
}

/** The window's list of files: each one has a link and networks (the checks startDownload makes). */
function requireRequests(value: unknown): StartDownloadRequest[] {
  if (!Array.isArray(value)) throw new Error('The files must be a list.')
  for (const request of value as unknown[]) {
    const entry = request as Partial<StartDownloadRequest> | null
    if (typeof entry?.url !== 'string') throw new Error('Each file needs a link.')
    requireNetworkIds(entry.interfaceIds)
  }
  return value as StartDownloadRequest[]
}

async function freeSpace(dir: string): Promise<number | null> {
  try {
    const stats = await statfs(dir)
    return stats.bavail * stats.bsize
  } catch {
    return null
  }
}

export function registerIpcHandlers(getWindow: () => BrowserWindow | null): DownloadManager {
  // The main process keeps the network list, for downloads and the window alike.
  let known: string[] = []
  const networks = new NetworkMonitor((list) => {
    const now = list.map(
      (n) => `${n.id} (${n.kind}, ${n.addresses.map((a) => a.address).join('/')})`
    )
    for (const n of now.filter((n) => !known.includes(n))) log.info('network', `appeared: ${n}`)
    for (const n of known.filter((n) => !now.includes(n))) log.info('network', `gone: ${n}`)
    known = now
    manager.networksChanged()
    sendToWindow(getWindow(), IpcChannels.networksChanged, list)
  })
  const manager = new DownloadManager(getWindow, networks)
  // How a magnet link's check is going, for the window to show while it waits.
  onMagnetCheckStatus((status) => {
    sendToWindow(getWindow(), IpcChannels.magnetStatus, status)
  })
  // Waking from sleep, the networks may have changed without a poll in between to see it.
  powerMonitor.on('resume', () => {
    manager.systemResumed()
    void networks.refresh()
  })

  const scheduleController = new ScheduleController(manager, getWindow)
  void loadSettings().then((saved) => scheduleController.apply(saved.schedule))

  const groups = new GroupStore(() => {
    sendToWindow(getWindow(), IpcChannels.groupsChanged)
  })
  void loadSettings().then((saved) => {
    networks.useVpn = saved.useVpn ?? true
  })
  const dns = new DnsService((config) => {
    sendToWindow(getWindow(), IpcChannels.dnsChanged, config)
  })
  manager.dnsFor = (dnsId, groupId) =>
    dns.resolverFor(dnsId, groupId ? groups.dnsOf(groupId) : undefined)
  // YouTube, Spotify and Telegram run outside the download engine; the relay sends their
  // connections through the same networks, VPN choice, per-network proxy and DNS (network/relay.ts).
  startRelay({
    networks: () => relayNetworks(networks.current ?? [], manager.networkChoices, networks.useVpn),
    fallback: () => relayFallback(networks.current ?? [], manager.networkChoices, networks.useVpn),
    networkProxy: (id) => manager.proxyOf(id),
    resolveHost: (name) => (manager.dnsFor?.(undefined, undefined) ?? systemResolve)(name),
    vpnOn: () => networks.useVpn
  })
  // Every DNS worth trying for a site: the system's, the saved ones, then the well-known ones not
  // saved yet.
  const dnsCandidates = (): DnsCandidate[] => {
    const saved = dns.get().profiles
    const known = new Set(saved.map((profile) => profile.servers.join()))
    return [
      { name: SYSTEM_NAME, servers: [] },
      ...saved.map((profile) => ({ name: profile.name, servers: profile.servers })),
      ...DNS_PRESETS.filter((preset) => !known.has(preset.servers.join())).map((preset) => ({
        name: preset.name,
        servers: preset.servers
      }))
    ]
  }
  /** Tests a link's host, and remembers what suited it for the Auto choice. */
  const testAndRemember = async (
    url: string,
    currentId: string | null,
    extras?: RequestExtras
  ): Promise<ReturnType<typeof testDnsForUrl>> => {
    await dns.loaded
    const candidates = dnsCandidates()
    const currentProfile = dns.get().profiles.find((profile) => profile.id === currentId)
    const current = currentProfile?.name ?? SYSTEM_NAME
    // The host that matters is the one the file is served from, after any redirects.
    const probe = await probeUrl(url, extras, () => networks.selectable()).catch(() => null)
    const final = probe?.kind === 'http' ? probe.finalUrl : url
    const result = await testDnsForUrl(final, candidates, networks.selectable()[0], extras, current)
    const { recommendation } = result
    if (recommendation.kind === 'better' && recommendation.name) {
      await dns.setBest(result.host, {
        name: recommendation.name,
        servers: recommendation.servers
      })
    } else if (recommendation.kind !== 'none') {
      await dns.setBest(result.host, {
        name: current,
        servers: currentProfile?.servers ?? []
      })
    }
    return result
  }
  handle('testDns', async (_event, url, currentId, extras) => {
    if (typeof url !== 'string' || (currentId !== null && typeof currentId !== 'string')) {
      throw new Error('Bad request')
    }
    return testAndRemember(url, currentId, sanitizeExtras(extras))
  })
  // A download that starts on Auto DNS with no result for its site yet: its site is tested in
  // the background, so the next connections (and downloads) use what suits it. At most one test
  // for a host at a time, and a failure only means the system's DNS carries on.
  const learning = new Set<string>()
  manager.onStart = (request) => {
    const chosen = dns.effectiveId(
      request.dnsId,
      request.groupId ? groups.dnsOf(request.groupId) : undefined
    )
    if (chosen !== AUTO_DNS || request.kind !== 'http') return
    let host: string
    try {
      host = new URL(request.url).hostname
    } catch {
      return
    }
    if (dns.bestFor(host) || learning.has(host)) return
    learning.add(host)
    void testAndRemember(request.url, null, request)
      .catch((error) => log.warn('dns', 'learning a site failed', { host, error: String(error) }))
      .finally(() => learning.delete(host))
  }
  handle('getDns', async () => {
    await dns.loaded
    return dns.get()
  })
  handle('saveDns', async (_event, input) => dns.save(input))
  handle('removeDns', async (_event, id) => dns.remove(id))
  handle('setDefaultDns', async (_event, id) => dns.setDefault(id))
  handle('setDownloadDns', async (_event, id, dnsId) => {
    if (dnsId !== null && typeof dnsId !== 'string') throw new Error('Not a DNS server id.')
    if (dnsId && dnsId !== SYSTEM_DNS) void dns.touch(dnsId)
    manager.setDnsFor(id, dnsId)
  })
  // A group may run fewer files at once than the general limit lets it.
  manager.groupLimitOf = (id) => groups.limitOf(id)
  // The last download ended: ask what to do next, if Settings says to (see askWhenFinished).
  manager.hasPendingWork = () => groups.hasPending()
  manager.onQueueFinished = (completed) => {
    void askWhatNext(getWindow(), completed)
      .then((action) => runFinishedAction(action, getWindow()))
      .catch((error) => log.error('app', 'finished action failed', error))
  }
  const autoScheduler = new AutoScheduler(manager, groups, networks)
  void groups.loaded.then(() => autoScheduler.run())

  /** Adds files to a group: a manual group's start at once, an auto group's wait for a network. */
  const addToGroup = async (id: string, incoming: StartDownloadRequest[]): Promise<string[]> => {
    const requests = incoming.map(normalizeRequest)
    const group = groups.get(id)
    if (!group) throw new Error('This group no longer exists.')
    if (group.mode === 'auto') {
      groups.addPending(id, requests)
      if (!group.held) autoScheduler.activate(id)
      return []
    }
    const failed: string[] = []
    for (const request of requests) {
      try {
        await manager.start({
          ...request,
          // A general rule gives every file the group's networks.
          ...(group.rule === 'general' ? { interfaceIds: group.interfaceIds } : {}),
          destinationDir: group.destinationDir,
          groupId: id,
          groupLane: false,
          // Added for later: in the list, paused, until the group is started.
          ...(group.held ? { startPaused: true } : {})
        })
      } catch (error) {
        failed.push(`${request.suggestedFileName}: ${describeError(error)}`)
      }
    }
    return failed
  }

  handle('listInterfaces', () => networks.refresh())

  handle('pingInterfaces', async () => measureLatencies(networks.selectable()))

  // Started now so it has settled before the first ping or download needs it.
  const bindingSupport = deviceBindingSupported()
  handle('deviceBindingSupported', async () => bindingSupport)

  // The app only ever assigns 'light'/'dark' to nativeTheme.themeSource (main/index.ts's startup
  // call to loadThemeSource() never resolves to 'system') — narrow Electron's wider type here
  // rather than widening our own ThemeSource just to match it.
  const currentThemeSource = (): ThemeSource =>
    nativeTheme.themeSource === 'dark' ? 'dark' : 'light'

  // A burst of setting changes runs the behavior (login item, menus, ...) once, with the latest
  // settings, a short moment after the last one.
  let behaviorTimer: NodeJS.Timeout | null = null
  let behaviorSettings: AppSettings | null = null
  const applyBehaviorSoon = (settings: AppSettings): void => {
    behaviorSettings = settings
    if (behaviorTimer) clearTimeout(behaviorTimer)
    behaviorTimer = setTimeout(() => {
      behaviorTimer = null
      const latest = behaviorSettings
      behaviorSettings = null
      if (!latest) return
      applyBehavior(latest).catch((error: unknown) =>
        log.warn('settings', 'behavior could not be applied', { error: String(error) })
      )
    }, BEHAVIOR_DEBOUNCE_MS)
  }

  const applySettings = async (patch: AppSettings): Promise<void> => {
    // The one setting main also applies — before saving, so a failed write still switches the
    // window to the theme the toggle now shows.
    if (patch?.themeSource === 'light' || patch?.themeSource === 'dark') {
      nativeTheme.themeSource = patch.themeSource
    }
    log.info('settings', 'changed', { keys: Object.keys(patch ?? {}) })
    if (patch && 'useVpn' in patch) log.info('action', `use VPN ${patch.useVpn ? 'on' : 'off'}`)
    await saveSettings(patch)
    // Read back rather than taken from the patch: what was saved is what passed the checks.
    const saved = await loadSettings()
    const vpnWasOn = networks.useVpn
    networks.useVpn = saved.useVpn ?? true
    // Switched on: downloads already running (or paused) take the tunnel too, as new ones would.
    if (networks.useVpn && !vpnWasOn) await manager.enableVpn()
    manager.applySettings(saved)
    scheduleController.apply(saved.schedule)
    applyBehaviorSoon(saved)
    sendToWindow(getWindow(), IpcChannels.settingsChanged, {
      downloadsAtOnce: saved.downloadsAtOnce ?? DOWNLOADS_AT_ONCE.default,
      speedLimit: saved.speedLimit,
      slowMode: saved.slowMode ?? false,
      slowModeSpeed: saved.slowModeSpeed ?? DEFAULT_SLOW_MODE_SPEED,
      useVpn: saved.useVpn ?? true
    } satisfies SettingsPush)
    broadcastSettingsRefresh()
  }
  setSettingsApplier(applySettings)
  handle('updateSettings', async (_event, patch) => applySettings(patch))
  handle('openSettingsWindow', async (event, page) =>
    openSettingsWindow(page, BrowserWindow.fromWebContents(event.sender))
  )
  handle('runMainCommand', async (_event, command) => {
    const window = getWindow()
    if (!window || window.isDestroyed()) return
    if (!window.isVisible()) window.show()
    window.focus()
    sendToWindow(window, IpcChannels.appCommand, command)
  })

  // Answered via sendSync from the preload, which blocks the page until returnValue is set — so a
  // throw here must still reply (with no saved values) rather than leave the window never showing.
  ipcMain.on(IpcChannels.getInitialState, async (event) => {
    try {
      const settings = await loadSettings()
      const { destinationDir } = settings
      // Capped: a folder on a dropped network share can take many seconds to answer, and launch
      // waits on this reply — past the cap it's treated as gone and Downloads is used instead.
      const destinationExists =
        destinationDir !== undefined &&
        (await Promise.race([
          stat(destinationDir).then(
            (stats) => stats.isDirectory(),
            () => false
          ),
          new Promise<boolean>((resolve) => setTimeout(resolve, DESTINATION_CHECK_MS, false))
        ]))
      event.returnValue = {
        appName: appVariant().name,
        skipFirstRun: testKnobs.skipFirstRun,
        homeDir: getHomeDir(),
        downloadsDir: getDefaultDownloadsDir(),
        themeSource: currentThemeSource(),
        networkPreferences: preferencesForWindow(settings.networkPreferences),
        downloadsAtOnce: settings.downloadsAtOnce ?? DOWNLOADS_AT_ONCE.default,
        speedLimit: settings.speedLimit,
        slowMode: settings.slowMode ?? false,
        slowModeSpeed: settings.slowModeSpeed ?? DEFAULT_SLOW_MODE_SPEED,
        useVpn: settings.useVpn ?? true,
        destinationDir: destinationExists ? destinationDir : undefined,
        telegramDir: settings.telegramDir,
        version: app.getVersion(),
        prefs: prefsOf(settings),
        schedule: settings.schedule ?? DEFAULT_SCHEDULE,
        scheduleStatus: scheduleController.status,
        labEnabled: !app.isPackaged
      } satisfies InitialState
    } catch (error) {
      console.error('[lightning] failed to read initial state', error)
      // No getPath() here — it may be what threw. An empty destination just keeps Start disabled.
      event.returnValue = {
        homeDir: '',
        downloadsDir: '',
        themeSource: currentThemeSource(),
        networkPreferences: {},
        downloadsAtOnce: DOWNLOADS_AT_ONCE.default,
        slowMode: false,
        slowModeSpeed: DEFAULT_SLOW_MODE_SPEED,
        useVpn: true,
        version: app.getVersion(),
        prefs: prefsOf({}),
        schedule: DEFAULT_SCHEDULE,
        scheduleStatus: ALWAYS_ALLOWED,
        labEnabled: !app.isPackaged
      } satisfies InitialState
    }
  })

  handle('openNetworkSettings', async () => {
    await openNetworkSettings()
  })

  handle('getIntegration', async () => ({
    port: integrationPort(),
    key: await integrationToken(),
    folder: installedExtensionFolder()
  }))
  handle('regenerateIntegrationKey', async () => regenerateToken())
  handle('openExtensionFolder', async () => {
    // The visible copy: a browser's folder picker cannot step inside the app bundle.
    const failure = await shell.openPath(await installExtension())
    if (failure) throw new Error(failure)
  })
  handle('listBrowsers', async () => installedBrowsers())
  handle('addExtensionToBrowser', async (_event, id) => addExtensionToBrowser(String(id)))
  handle('scanPage', async (_event, url, all, extras) =>
    scanPage(url, sanitizeExtras(extras), all === true)
  )
  handle('probeUrl', async (_event, url, extras) =>
    probeUrl(url, sanitizeExtras(extras), () => networks.selectable())
  )

  handle('chooseDestinationFolder', async (_event, defaultPath) => {
    const window = getWindow()
    if (!window) return null
    const result = await dialog.showOpenDialog(window, {
      defaultPath,
      properties: ['openDirectory', 'createDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  handle('chooseTorrentFile', async () => {
    const window = getWindow()
    if (!window) return null
    const result = await dialog.showOpenDialog(window, {
      properties: ['openFile'],
      filters: [{ name: 'Torrent', extensions: ['torrent'] }]
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  handle('takePendingLink', async () => takePendingLink())

  handle('readClipboardText', async () => clipboard.readText())

  handle('getClipboardHistory', async () => getClipboardWatcher()?.history() ?? [])
  handle('removeClipboardEntry', async (_event, id) => getClipboardWatcher()?.remove(id))
  handle('clearClipboardHistory', async () => getClipboardWatcher()?.clear())
  handle('downloadClipboardEntry', async (_event, id) => getClipboardWatcher()?.download(id))

  const revealLogFile = (): void => {
    const path = logFilePath()
    if (path) shell.showItemInFolder(path)
  }

  handle('readLog', async (_event, limit) => {
    const count = Number.isFinite(limit) ? Math.trunc(limit) : 0
    return readLog(Math.min(Math.max(count, 1), 10_000))
  })
  handle('openLogFolder', async () => revealLogFile())
  handle('clearLog', async () => {
    clearLog()
    log.info('app', 'log cleared by the user')
  })
  handle('diagnosticReport', async () =>
    diagnosticReport({
      networks: (await networks.refresh()).slice(),
      statuses: manager.liveStates().map((state) => state.status),
      history: await listHistory()
    })
  )
  handle('findDuplicates', async (_event, urls, destinationDir, options) =>
    findDuplicates(
      await manager.knownDownloads(),
      await groups.loaded.then(() => groups.list()),
      urls,
      destinationDir,
      options
    )
  )

  handle('revealDownload', async (_event, id) => manager.reveal(id))

  // Only a download Lightning knows can be opened: the window sends an id, never a path to run.
  handle('openDownloadedFile', async (_event, id) => {
    const path =
      manager.liveStates().find((state) => state.id === id)?.destinationPath ??
      (await findInHistory(id))?.destinationPath
    if (!path) throw new Error('That download is no longer listed.')
    const failure = await shell.openPath(path)
    if (failure) throw new Error(failure)
  })

  handle('startDownload', async (_event, request) => {
    requireAbsolutePath(request?.destinationDir, 'The destination folder')
    requireNetworkIds(request.interfaceIds)
    log.info('action', 'new download', {
      url: redactUrl(request.url),
      kind: request.kind,
      group: request.groupId
    })
    return manager.start(normalizeRequest(request))
  })

  handle('listDownloads', async () => manager.listDownloads())

  handle('listHistory', async () => listHistory())

  handle('updateHistory', async (_event, id, fileName) => {
    if (typeof fileName !== 'string') throw new Error('The file name must be text.')
    return manager.updateHistory(id, fileName)
  })

  handle('listGroups', async () => {
    await groups.loaded
    groups.prune(await manager.groupIdsInUse())
    return groups.list()
  })

  const createGroup = async (
    input: CreateGroupInput
  ): Promise<{ group: GroupInfo; failed: string[] }> => {
    await groups.loaded
    const created = groups.create({ ...input, fileCount: input.requests.length })
    log.info('action', `group created ${created.name}`, {
      id: created.id,
      files: input.requests.length,
      mode: input.mode
    })
    const failed = await addToGroup(created.id, input.requests)
    const group = groups.get(created.id)
    if (!group) throw new Error('The group could not be created.')
    return { group, failed }
  }

  /** Every unfinished file of a manual group with a general rule runs on exactly the group's
   * networks: the new ones are switched on first, so a file is never left with none. */
  const applyGroupNetworks = async (group: GroupInfo): Promise<void> => {
    const wanted = new Set(group.interfaceIds)
    for (const state of manager.groupDownloads(group.id)) {
      if (state.status !== 'downloading' && state.status !== 'queued' && state.status !== 'paused')
        continue
      const enabled = state.networks.filter((network) => network.enabled).map((n) => n.id)
      for (const networkId of wanted) {
        if (!enabled.includes(networkId)) {
          await manager.setNetworkEnabled(state.id, networkId, true).catch(() => {})
        }
      }
      for (const networkId of enabled) {
        if (!wanted.has(networkId)) {
          await manager.setNetworkEnabled(state.id, networkId, false).catch(() => {})
        }
      }
    }
    groups.setPendingNetworks(group.id, group.interfaceIds)
  }

  const updateGroup = async (id: string, patch: GroupPatch): Promise<void> => {
    log.info('action', 'group edited', { id, ...patch })
    const before = groups.get(id)
    // Going to Auto without saying which networks: it may use every one there is now, not the
    // few the group was made with.
    if (patch.mode === 'auto' && before?.mode !== 'auto' && !patch.interfaceIds) {
      const ids = networks.selectable().map((iface) => iface.id)
      if (ids.length > 0) patch = { ...patch, interfaceIds: ids }
    }
    groups.update(id, patch)
    const group = groups.get(id)
    if (!group) return
    if (group.mode === 'manual' && group.rule === 'general') {
      if (patch.mode || patch.rule || patch.interfaceIds) await applyGroupNetworks(group)
    }
    if (patch.mode === 'manual') await autoScheduler.startPending(group)
    else if (patch.mode === 'auto') autoScheduler.activate(id)
    if (patch.maxAtOnce !== undefined) manager.rebalance()
  }

  const removeGroup = async (
    id: string,
    options?: IpcContract['removeGroup']['args'][1]
  ): Promise<void> => {
    log.info('action', 'group removed', { id, ...options })
    const group = groups.get(id)
    autoScheduler.forget(id)
    groups.remove(id)
    await manager.removeGroupDownloads(id, options)
    // The folder Lightning made for the group goes too, once nothing is left in it (rmdir refuses
    // a folder that still holds anything).
    if (options?.removeFolder && group?.ownsFolder)
      await rmdir(group.destinationDir).catch(() => {})
  }

  handle('createGroup', async (_event, input) => {
    requireAbsolutePath(input?.destinationDir, 'The destination folder')
    requireNetworkIds(input?.interfaceIds)
    requireRequests(input?.requests)
    return createGroup(input)
  })
  handle('updateGroup', async (_event, id, patch) => updateGroup(id, patch))
  handle('removeGroup', async (_event, id, options) => removeGroup(id, options))

  handle('addGroupItems', async (_event, id, requests) => {
    requireRequests(requests)
    return { failed: await addToGroup(id, requests) }
  })

  handle('setGroupFileChoice', async (_event, id, fileId, networks) =>
    groups.choose(id, fileId, networks)
  )

  // "Download later" ends: the group's files may begin.
  handle('startGroup', async (_event, id) => {
    if (typeof id !== 'string') throw new Error('Bad request')
    log.info('action', 'start group', { id })
    groups.release(id)
    autoScheduler.activate(id)
    for (const state of manager.groupDownloads(id)) {
      if (state.status === 'paused') manager.resume(state.id)
    }
  })

  // Pause all in group: the scheduler lets go of the group first, so the files still waiting don't
  // take the slots the paused ones free. Each pause flips its file to paused before it awaits, so
  // no scheduler tick sees one still running and takes the group back.
  const pauseGroup = async (id: string): Promise<void> => {
    autoScheduler.deactivate(id)
    await Promise.all(
      manager
        .groupDownloads(id)
        .filter((state) => state.status === 'downloading' || state.status === 'queued')
        .map((state) => manager.pause(state.id))
    )
  }
  handle('pauseGroup', async (_event, id) => {
    if (typeof id !== 'string') throw new Error('Bad request')
    log.info('action', 'pause group', { id })
    await pauseGroup(id)
  })

  handle('retryGroup', async (_event, id, only) => {
    if (typeof id !== 'string' || (only !== undefined && !Array.isArray(only))) {
      throw new Error('Bad request')
    }
    log.info('action', 'retry group', { id })
    const failed: string[] = []
    const wanted = (itemId: string): boolean => !only || only.includes(itemId)
    for (const state of manager.groupDownloads(id)) {
      if (state.status !== 'error' || !wanted(state.id)) continue
      if (state.resumable !== false) {
        manager.resume(state.id)
        continue
      }
      try {
        const request = await manager.startOver(state.id)
        const left = await addToGroup(id, [request])
        failed.push(...left)
      } catch (error) {
        failed.push(`${state.fileName}: ${describeError(error)}`)
      }
    }
    groups.retryPending(id, only)
    autoScheduler.activate(id)
    return { failed }
  })

  handle('removeGroupItem', async (_event, id, itemId) => groups.removePending(id, itemId))

  handle('clearHistory', async () => manager.clearHistory())

  handle('networkUsage', async () => manager.limits.usedByPeriod())
  handle('usageHistory', async (_event, query) => manager.limits.history.query(query))
  handle('resetNetworkUsage', async (_event, id) => manager.resetNetworkUsage(id))

  handle('freeSpace', async (_event, dir) =>
    typeof dir === 'string' && isAbsolute(dir) ? freeSpace(dir) : null
  )

  handle('torrentFiles', async (_event, id) => manager.torrentFiles(id))
  handle('chooseTorrentFiles', async (_event, id, selected) =>
    manager.chooseTorrentFiles(id, selected)
  )

  handle('pauseDownload', async (_event, id) => {
    log.info('action', 'pause', { id })
    await manager.pause(id)
  })

  handle('resumeDownload', async (_event, id) => {
    log.info('action', 'resume / retry', { id })
    manager.resume(id)
  })

  handle('relinkDownload', async (_event, id, url, options) => {
    if (typeof url !== 'string') throw new Error('The link must be text.')
    const force = options?.force === true
    log.info('action', force ? 'refresh link (forced)' : 'fix link', { id, url: redactUrl(url) })
    return manager.relink(id, url, force ? { force } : undefined)
  })

  handle('setDownloadNetwork', async (_event, id, networkId, enabled) => {
    await manager.setNetworkEnabled(id, networkId, enabled)
  })

  handle('cancelDownload', async (_event, id) => {
    log.info('action', 'cancel', { id })
    return manager.cancel(id)
  })

  handle('removeDownload', async (_event, id, options) => {
    log.info('action', 'remove', { id, ...options })
    return manager.remove(id, options?.trashFile === true, options?.keepEntry === true)
  })

  // Kicked off once at startup, not per-call — later renderer calls (e.g. a remount) just await
  // the same in-flight/settled check instead of re-hitting the GitHub API.
  const updateCheckPromise = (async () => {
    log.info('update', 'checking for a newer version')
    const info = testKnobs.forceUpdateVersion
      ? { version: testKnobs.forceUpdateVersion, url: UPDATE_PAGE_URL }
      : await checkForUpdate(app.getVersion())
    log.info('update', info ? `newer version ${info.version} found` : 'up to date')
    return info
  })()

  // Dismissal is read per call, not cached with the check — a reload after "Not now" must not
  // bring the dialog back.
  handle('checkForUpdate', async () => {
    const info = await updateCheckPromise
    if (!info) return null
    const { dismissedUpdateVersion } = await loadSettings()
    return { ...info, dismissed: info.version === dismissedUpdateVersion }
  })

  handle('checkForUpdateNow', async () => {
    log.info('update', 'checking for a newer version (asked for)')
    try {
      const info = testKnobs.forceUpdateVersion
        ? { version: testKnobs.forceUpdateVersion, url: UPDATE_PAGE_URL }
        : await checkForUpdate(app.getVersion(), true)
      log.info('update', info ? `newer version ${info.version} found` : 'up to date')
      return { ok: true, update: info ? { ...info, dismissed: false } : null }
    } catch (error) {
      log.warn('update', 'check failed', { error: String(error) })
      return { ok: false, update: null }
    }
  })

  // Not in a packaged build: the lab can rewrite settings and the network list.
  if (!app.isPackaged) {
    // The Test lab's code is loaded only here, so a packaged build never has it at startup.
    // The Test lab (title bar's Debug button) drives the app through the same operations as above.
    void import('../debug/lab')
      .then(({ Lab }) => {
        const lab = new Lab({
          manager,
          groups,
          networks,
          readSettings: loadSettings,
          resetPlanner: () => autoScheduler.forgetBaselines(),
          ops: {
            applySettings,
            createGroup,
            updateGroup,
            removeGroup: (id) => removeGroup(id),
            addGroupItems: async (id, requests) => ({ failed: await addToGroup(id, requests) }),
            setGroupFileChoice: async (id, fileId, chosen) => groups.choose(id, fileId, chosen),
            pauseGroup,
            // What the window's Resume does for a group: its paused files go on, and an auto group's
            // planner is let loose on the files still waiting.
            resumeGroup: async (id) => {
              autoScheduler.activate(id)
              for (const state of manager.groupDownloads(id)) {
                if (state.status === 'paused') manager.resume(state.id)
              }
            }
          },
          push: () => {
            sendToWindow(getWindow(), IpcChannels.labEvent, {
              kind: 'state',
              state: lab.getState()
            })
          }
        })
        handle('labList', async () => lab.list())
        handle('labGetState', async () => lab.getState())
        handle('labRun', async (_event, planId) => lab.run(planId))
        handle('labRunAll', async () => lab.runAll())
        handle('labVerify', async (_event, planId) => lab.verify(planId))
        handle('labStop', async () => lab.stop())
      })
      .catch((error) => log.warn('app', 'test lab not loaded', { error: String(error) }))
  }

  return manager
}
