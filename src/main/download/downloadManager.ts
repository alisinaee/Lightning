import { t } from '../../shared/i18n'
import { prefsOf } from '../settings'
import { addFinishedSource, startFinishedSync, stopFinishedSync } from '../fileSync'
import { trashDownload } from './trashDownload'
import { describeError } from '../../shared/errors'
import { AUTO_RETRY_ATTEMPTS, autoRetryDelaySeconds, isTransientFailure } from '../../shared/retry'
import type { KnownDownload } from '../../shared/duplicates'
import { redactUrl } from '../../shared/urlTools'
import { randomUUID } from 'node:crypto'
import { readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'
import type { BrowserWindow } from 'electron'
import { app, Notification, powerSaveBlocker, shell } from 'electron'
import { IpcChannels } from '../../shared/ipc-channels'
import {
  DOWNLOADS_AT_ONCE,
  type AppSettings,
  type DownloadNetwork,
  type DownloadState,
  type DownloadStatus,
  type DownloadUnitState,
  type DownloadUpdate,
  type FinishedDownload,
  type HttpBlockState,
  type HttpDownloadState,
  type NetworkInterfaceInfo,
  type NetworkPreferences,
  type NetworkStatus,
  type StartDownloadRequest,
  type StartHttpDownloadRequest,
  type StartTorrentDownloadRequest,
  type TorrentDownloadState,
  type TorrentFileEntry,
  type TorrentInfo,
  type ProxyConfig
} from '../../shared/types'
import { Limits } from '../network/limits'
import { selectableNetworks } from '../../shared/networks'
import { UI_UPDATE_HIDDEN_MS, uiUpdateDelay } from '../../shared/uiThrottle'
import { loadSettings } from '../settings'
import {
  addToHistory,
  findInHistory,
  keepHistoryEntryWhenMissing,
  listHistory,
  removeMissingFromHistory,
  removeFromHistory,
  setHistoryLimit,
  updateHistoryEntry
} from './history'
import { setStallTimeoutSec, testKnobs, stallTimeoutMs } from '../testKnobs'
import { DownloadFile } from './downloadFile'
import {
  choiceOf,
  choosePieces,
  ensureDiskSpace,
  formatGigabytes,
  headersForLink,
  isDone,
  newHttpNetwork,
  newTorrentNetwork,
  sampleSpeeds,
  unchosenPaths,
  unitsOf,
  webLink
} from './downloadHelpers'
import { HttpTransfer } from './httpTransfer'
import { rewindBlocks } from './blockProgress'
import { compareSamples, pickedStreams, splittable } from './httpHelpers'
import {
  isCurrentManifest,
  isNotFound,
  isOtherVersion,
  partialLeftovers,
  type PersistedDownload,
  type PersistedState
} from './manifestStore'
import { ensureDirectory, pathExists, reserveDestinationPath } from './paths'
import { planBlocks, planDownload, planPieces } from './plan'
import { restoreBlocks, restorePieces, saveBlocks, type SavedBlocks } from './savedProgress'
import { chosenFiles, finishedFiles, wantedPieces } from './torrent/files'
import { splitUrlCredentials } from '../../shared/requestHeaders'
import { renameWithRetry, writeDurably } from '../jsonFile'
import { proxyPasswords } from '../proxyPasswords'
import { sealRequest, unsealInPlace } from '../secrets'
import { hashFile } from './checksum'
import { probeUrl } from './probe'
import { describeTorrent, probedTorrentFile } from './torrent/metadata'
import { TorrentDestination } from './torrent/torrentDestination'
import { TorrentTransfer } from './torrent/torrentTransfer'
import {
  clearSpeeds,
  delay,
  Meters,
  recomputeAggregates,
  updateSpeeds,
  updateTimeLeft,
  type TransferHost,
  type HttpTransferTarget,
  type TorrentTransferTarget
} from './transfer'
import { log } from '../logger'
import type { NetworkMonitor } from '../network/interfaces'
import {
  compatibleInterfaces,
  NoCompatibleRouteError,
  resolveTargetWithin,
  StreamConnection,
  systemResolve,
  type ResolveHost,
  targetHost
} from '../network/routes'

interface RuntimeFields {
  publicationPath?: string
  publicationIdentity?: { dev: number; ino: number }
  runPromise?: Promise<void>
  cancelPromise?: Promise<void>
  publishing: boolean
  pushScheduled: boolean
  updateTimer?: ReturnType<typeof setTimeout>
  persistenceTimer?: NodeJS.Timeout
  /** A routine checkpoint waits its turn: it will save whatever has changed by then. */
  checkpointQueued?: boolean
  persistenceChain: Promise<void>
  removed: boolean
  /** Updates sent to the window so far (see DownloadUpdate). */
  sentUpdates: number
  /** Each block as the window was last sent it, by index — what tells a changed block apart. */
  sentUnits: (Pick<DownloadUnitState, 'status' | 'interfaceId' | 'bytesDownloaded'> & {
    provisionalBytes?: number
  })[]
  /** The network most recently switched off: what a resume switches back on if it finds none on.
   * Not persisted: after a restart, the first network present is used instead. */
  lastSwitchedOff?: string
  /** Paused by switching off its last network, rather than by Pause: switching one back on
   * resumes it. */
  pausedForNoNetwork?: boolean
  /** Paused by the schedule closing, so that it opening again resumes it (and not what the user paused). */
  pausedBySchedule?: boolean
  /** Since when none of the networks switched on for it has been connected (see useWhatIsThere). */
  noNetworkSince?: number
  /** When the speeds last went into the history (see sampleSpeeds). */
  speedSampledAt: number
  /** The best combined speed this run has shown: the peak of one done before it held one. */
  bestSpeedSeen: number
  /** Changes asked of a torrent's choice of files, counted: only the latest applies. */
  fileChoices: number
  /** Waiting to try a failed download again by itself (see scheduleAutoRetry). */
  retryTimer?: NodeJS.Timeout
}

interface HttpDownloadRuntime extends RuntimeFields, HttpTransferTarget {
  kind: 'http'
  transfer: HttpTransfer
}

interface TorrentDownloadRuntime extends RuntimeFields, TorrentTransferTarget {
  kind: 'torrent'
  transfer: TorrentTransfer
}

type DownloadRuntime = HttpDownloadRuntime | TorrentDownloadRuntime

/** Logs a background step that failed: nothing waits on it, so nothing else would say so. */
function logBackgroundFailure(step: string, error: unknown): void {
  log.error('download', `${step} failed`, {
    message: error instanceof Error ? error.message : String(error)
  })
}

/** How long after a download ends the manager waits to see whether the queue is really empty. */
/** Finished blocks a forced new link downloads again, besides every block partly in: where the
 * old link's bytes end and the new link's begin is where a wrong guess would show. */
const FORCE_RELINK_REWIND_BLOCKS = 4
const IDLE_CHECK_MS = 3000
/** How long a download may have none of its networks connected before others are switched on. */
const NO_NETWORK_GRACE_MS = 5000
/** How often a running download takes stock (see run). */
const TICK_MS = 500
// Syncing a growing file can briefly monopolize a slow destination drive. Keep recovery
// checkpoints independent of UI updates; pause and publication still force an immediate sync.
const CHECKPOINT_INTERVAL_MS = 15_000

export class DownloadManager {
  private runtimes = new Map<string, DownloadRuntime>()
  private readonly initialization: Promise<void>
  private suspending = false
  /** Each network's addresses as last seen, by id: what tells a network that has changed. */
  private seenAddresses = new Map<string, string[]>()
  private networkPreferences: NetworkPreferences = {}
  /** Downloads whose link is being refreshed (see refreshLink). */
  private relinking = new Set<string>()
  /** The powerSaveBlocker keeping the computer awake while a download runs (see keepAwake). */
  private awakeBlocker: number | null = null
  /** From Settings: which notices to show, and whether a running download keeps the Mac awake. */
  private prefs = prefsOf({})
  /** How many downloads may run at once; the rest wait, queued (see pump). */
  private downloadsAtOnce = DOWNLOADS_AT_ONCE.default
  /** How many files of a group may run at once, when the group has a limit of its own. */
  groupLimitOf: ((groupId: string) => number | undefined) | null = null
  /** Speed and data limits, for every download together. */
  readonly limits = new Limits(() => this.limitsChanged())

  constructor(
    private getWindow: () => BrowserWindow | null,
    private networks: NetworkMonitor
  ) {
    this.initialization = Promise.all([
      this.restorePersistedDownloads(),
      this.limits.loaded,
      loadSettings().then((settings) => this.applySettings(settings))
    ]).then(() => {})
    addFinishedSource(() => this.removeMissingFinished())
  }

  /** Each network's own settings, as last saved. */
  get networkChoices(): NetworkPreferences {
    return this.networkPreferences
  }

  /** A network's own proxy, its password opened for the connection. */
  proxyOf(networkId: string): ProxyConfig | undefined {
    return proxyPasswords.open(this.networkPreferences[networkId]?.proxy)
  }

  /** Takes up what the user set: how many run at once, and the limits. One running past a
   * lowered count is left to finish; a raised one starts the next ones in the queue. */
  applySettings(settings: AppSettings): void {
    const previousPreferences = this.networkPreferences
    this.networkPreferences = settings.networkPreferences ?? {}
    this.downloadsAtOnce = settings.downloadsAtOnce ?? DOWNLOADS_AT_ONCE.default
    this.prefs = prefsOf(settings)
    setHistoryLimit(this.prefs.historyLimit)
    setStallTimeoutSec(this.prefs.stallTimeoutSec)
    this.watchFinishedFiles()
    this.limits.configure(settings)
    this.limitsChanged()
    this.keepAwake()
    this.wakeChangedProxies(previousPreferences)
    this.pump()
  }

  /** A network's proxy was changed or removed: its streams reconnect through the new setting. */
  private wakeChangedProxies(previous: NetworkPreferences): void {
    const changed = new Set<string>()
    for (const [id, preference] of Object.entries(this.networkPreferences)) {
      if (JSON.stringify(previous[id]?.proxy) !== JSON.stringify(preference.proxy)) changed.add(id)
    }
    for (const [id, preference] of Object.entries(previous)) {
      if (!this.networkPreferences[id] && preference.proxy) changed.add(id)
    }
    if (changed.size === 0) return
    for (const runtime of this.runtimes.values()) {
      if (runtime.state.status !== 'downloading') continue
      runtime.transfer.wake(
        (id) => changed.has(id),
        (id) => changed.has(id)
      )
    }
  }

  /** Auto sync (see fileSync.ts) is on: the finished downloads are checked now and then, and
   * the ones whose file has gone leave the list. Off: no checks. */
  private watchFinishedFiles(): void {
    if (this.prefs.autoSyncFiles) startFinishedSync(() => this.historyChanged())
    else stopFinishedSync()
  }

  /** The finished downloads' share of auto sync: gone files leave the history. */
  private async removeMissingFinished(): Promise<number> {
    if (!this.prefs.autoSyncFiles) return 0
    const count = await removeMissingFromHistory()
    if (count > 0)
      log.info('download', `removed ${count} finished from the list: their files are gone`)
    return count
  }

  /** "Use VPN for downloads" was switched on: every unfinished download gets the VPN tunnels
   * switched on, as one started now would. (Switching it off is handled by dropVpn.) */
  async enableVpn(): Promise<void> {
    for (const runtime of this.runtimes.values()) {
      const { status } = runtime.state
      if (status !== 'downloading' && status !== 'queued' && status !== 'paused') continue
      for (const network of runtime.state.networks) {
        if (network.kind === 'vpn' && !network.enabled && this.networks.find(network.id)) {
          await this.setNetworkEnabled(runtime.state.id, network.id, true).catch(() => {})
        }
      }
    }
  }

  /** A network ran out of data, or a limit changed: each download's networks are looked at
   * again, so one at its limit stops being used, and one no longer at it is used again. */
  async resetNetworkUsage(id: string): Promise<void> {
    await this.limits.resetUsage(id)
    this.limitsChanged()
  }

  private limitsChanged(): void {
    for (const runtime of this.runtimes.values()) {
      const { status } = runtime.state
      if (status !== 'downloading' && status !== 'paused' && status !== 'queued') continue
      this.reconcile(runtime)
      this.scheduleUpdate(runtime)
    }
  }

  /** Whether the group of this download already runs as many files as it may. `self` is not
   * counted: a download being resumed may be running already, in its own count. */
  private groupFull(groupId: string | undefined, self?: DownloadRuntime): boolean {
    if (!groupId) return false
    const limit = this.groupLimitOf?.(groupId)
    if (!limit) return false
    let running = 0
    for (const runtime of this.runtimes.values()) {
      if (
        runtime !== self &&
        runtime.state.status === 'downloading' &&
        runtime.state.groupId === groupId
      )
        running++
    }
    return running >= limit
  }

  /** Starts queued downloads that now have room, e.g. after a group's limit was raised. */
  rebalance(): void {
    this.pump()
  }

  /** Running downloads on Auto with `networkId` on: how many share its streams (see
   * concurrency.ts). One that can't split runs a single stream, and a picked count is kept, so
   * neither takes a share. */
  private httpDownloadsOn(networkId: string): number {
    let count = 0
    for (const runtime of this.runtimes.values()) {
      if (
        runtime.kind === 'http' &&
        runtime.state.status === 'downloading' &&
        splittable(runtime.requestPayload) &&
        pickedStreams(runtime.requestPayload) === undefined &&
        runtime.state.networks.some(
          (network) => network.id === networkId && network.status === 'on'
        )
      )
        count++
    }
    return count
  }

  private runningCount(): number {
    let running = 0
    for (const runtime of this.runtimes.values()) {
      // A group's lane runs beside the others, whatever the limit says (see groupLane).
      if (runtime.state.status === 'downloading' && !runtime.requestPayload.groupLane) running++
    }
    return running
  }

  /** The downloads of a group still in the list (finished ones are in history), as live state:
   * read it, don't change it. */
  groupDownloads(groupId: string): readonly DownloadState[] {
    return [...this.runtimes.values()]
      .map((runtime) => runtime.state)
      .filter((state) => state.groupId === groupId)
  }

  /** Every download still in the list, as live state: read it, don't change it. Finished ones
   * are in history. (For the Test lab.) */
  liveStates(): readonly DownloadState[] {
    return [...this.runtimes.values()].map((runtime) => runtime.state)
  }

  /** Every group id some download, finished or not, still belongs to. */
  async groupIdsInUse(): Promise<Set<string>> {
    await this.initialization
    const ids = new Set<string>()
    for (const runtime of this.runtimes.values()) {
      if (runtime.state.groupId) ids.add(runtime.state.groupId)
    }
    for (const entry of await listHistory()) if (entry.groupId) ids.add(entry.groupId)
    return ids
  }

  /** Ends a group's downloads. Finished ones leave the list (their files stay, unless
   * `trashFiles`). Unfinished ones are cancelled and their partial data deleted with
   * `deletePartial`; otherwise they are paused and let out of the group, partial data kept. */
  async removeGroupDownloads(
    groupId: string,
    options: { trashFiles?: boolean; deletePartial?: boolean } = {}
  ): Promise<void> {
    await this.initialization
    const trashFiles = options.trashFiles === true
    const ids = new Set(this.groupDownloads(groupId).map((state) => state.id))
    for (const entry of await listHistory()) if (entry.groupId === groupId) ids.add(entry.id)
    // The finished ones leave history together, in one write, once all are removed.
    const forgetLater: string[] = []
    try {
      for (const id of ids) {
        const runtime = this.runtimes.get(id)
        const unfinished = !!runtime && runtime.state.status !== 'completed'
        if (unfinished && options.deletePartial !== true) await this.detach(runtime)
        else await this.remove(id, trashFiles, false, forgetLater)
      }
    } finally {
      if (forgetLater.length > 0) await removeFromHistory(forgetLater)
    }
  }

  /** Lets an unfinished download out of its group, paused, with what it has downloaded. */
  private async detach(runtime: DownloadRuntime): Promise<void> {
    await this.pause(runtime.state.id)
    runtime.state.groupId = undefined
    runtime.requestPayload.groupId = undefined
    runtime.requestPayload.groupLane = false
    this.pushUpdate(runtime)
    await this.persistNow(runtime)
  }

  /** What duplicate checks compare a new link with: every download in the list and every
   * finished one (its file checked), as plain facts. */
  async knownDownloads(): Promise<KnownDownload[]> {
    await this.initialization
    const known: KnownDownload[] = []
    for (const { state } of this.runtimes.values()) {
      const total = state.totalBytes
      known.push({
        id: state.id,
        url: state.url,
        kind:
          state.status === 'downloading'
            ? 'downloading'
            : state.status === 'queued'
              ? 'queued'
              : state.status === 'completed'
                ? 'history'
                : 'paused',
        fileName: state.fileName,
        destinationPath: state.destinationPath,
        totalBytes: total,
        percent: total > 0 ? Math.min(100, Math.round((state.bytesDownloaded / total) * 100)) : 0,
        completedAt: state.completedAt
      })
    }
    for (const entry of await listHistory()) {
      known.push({
        id: entry.id,
        url: entry.url,
        kind: 'history',
        fileName: entry.fileName,
        destinationPath: entry.destinationPath,
        totalBytes: entry.totalBytes,
        completedAt: entry.completedAt,
        missing: entry.missing
      })
    }
    return known
  }

  /** Starts queued downloads, first queued first, while fewer than downloadsAtOnce run. Called
   * whenever one might have room: a run ended, a queued one went, the count went up. */
  private pump(): void {
    if (this.suspending || !this.scheduleAllows) return
    const queued = [...this.runtimes.values()]
      .filter((runtime) => runtime.state.status === 'queued')
      .sort((a, b) => (a.state.queuedAt ?? 0) - (b.state.queuedAt ?? 0))
    for (const runtime of queued) {
      if (!runtime.requestPayload.groupLane && this.runningCount() >= this.downloadsAtOnce) return
      // Its group is running all it may: it waits for one of them, and the next goes by.
      if (this.groupFull(runtime.state.groupId, runtime)) continue
      this.begin(runtime)
    }
  }

  /** Puts a download in the queue: at its end, or at its front when the user asked for it. */
  private enqueue(runtime: DownloadRuntime, front: boolean): void {
    const places = [...this.runtimes.values()]
      .filter((other) => other !== runtime && other.state.status === 'queued')
      .map((other) => other.state.queuedAt ?? 0)
    runtime.state.status = 'queued'
    // Time spent waiting isn't time spent downloading (begin adds it to totalPausedMs).
    runtime.state.pausedAt ??= Date.now()
    runtime.state.queuedAt = front
      ? Math.min(Date.now(), ...places) - 1
      : Math.max(Date.now(), ...places.map((place) => place + 1))
  }

  private downloadsRoot(): string {
    return join(app.getPath('userData'), 'downloads')
  }

  private downloadDir(id: string): string {
    return join(this.downloadsRoot(), id)
  }

  private manifestPath(id: string): string {
    return join(this.downloadDir(id), 'manifest.json')
  }

  /** Where a torrent download keeps its .torrent, beside its manifest. */
  private torrentFilePath(id: string): string {
    return join(this.downloadDir(id), 'metadata.torrent')
  }

  private runtimeFields(): RuntimeFields {
    return {
      publishing: false,
      pushScheduled: false,
      persistenceChain: Promise.resolve(),
      removed: false,
      sentUpdates: 0,
      sentUnits: [],
      speedSampledAt: 0,
      bestSpeedSeen: 0,
      fileChoices: 0
    }
  }

  private newHttpRuntime(
    state: HttpDownloadState,
    requestPayload: StartHttpDownloadRequest,
    file: DownloadFile,
    blocks: HttpBlockState[]
  ): HttpDownloadRuntime {
    const target: HttpTransferTarget = {
      state,
      requestPayload,
      stop: new AbortController(),
      file,
      blocks,
      meters: new Meters()
    }
    const host: TransferHost = {
      downloadsOn: (networkId) => this.httpDownloadsOn(networkId),
      networks: this.networks,
      limits: this.limits,
      reconcile: () => this.reconcile(runtime),
      failDownload: (message, discard) => this.failDownload(runtime, message, discard),
      failNetwork: (network, message) => this.failNetwork(runtime, network, message),
      scheduleUpdate: () => this.scheduleUpdate(runtime),
      resolveHost: (name) => this.resolverFor(runtime.state)(name),
      getProxyForInterface: (networkId) => this.proxyOf(networkId),
      refreshLink: () => this.refreshLink(runtime)
    }
    const runtime: HttpDownloadRuntime = Object.assign(target, this.runtimeFields(), {
      kind: 'http' as const,
      transfer: new HttpTransfer(target, host)
    })
    return runtime
  }

  private newTorrentRuntime(
    state: TorrentDownloadState,
    requestPayload: StartTorrentDownloadRequest,
    file: TorrentDestination,
    pieces: TorrentDownloadState['pieces'],
    torrentFile: Uint8Array,
    paths: readonly string[]
  ): TorrentDownloadRuntime {
    const target: TorrentTransferTarget = {
      state,
      requestPayload,
      stop: new AbortController(),
      file,
      pieces,
      meters: new Meters(),
      uploadMeters: new Meters()
    }
    const host: TransferHost = {
      downloadsOn: (networkId) => this.httpDownloadsOn(networkId),
      networks: this.networks,
      limits: this.limits,
      reconcile: () => this.reconcile(runtime),
      failDownload: (message, discard) => this.failDownload(runtime, message, discard),
      failNetwork: (network, message) => this.failNetwork(runtime, network, message),
      scheduleUpdate: () => this.scheduleUpdate(runtime),
      resolveHost: (name) => this.resolverFor(runtime.state)(name)
    }
    const runtime: TorrentDownloadRuntime = Object.assign(target, this.runtimeFields(), {
      kind: 'torrent' as const,
      transfer: new TorrentTransfer(target, host, torrentFile, file.path, paths)
    })
    return runtime
  }

  /** The saved manifest of download `id`. A crash can leave it missing, garbled or damaged into
   * something that still parses (`{}`) while the checkpoint that was about to replace it is whole:
   * that one then takes its place. Another version's manifest is not damage, and is returned as it
   * is, checkpoint or not. Throws when neither can be read. */
  private async readManifest(id: string): Promise<unknown> {
    const path = this.manifestPath(id)
    const temporaryPath = `${path}.tmp`
    let persisted: unknown
    let unreadable: unknown = null
    try {
      persisted = JSON.parse(await readFile(path, 'utf-8'))
    } catch (error) {
      if (!(error instanceof SyntaxError || isNotFound(error))) throw error
      unreadable = error
    }
    if (unreadable !== null || !(isCurrentManifest(persisted, id) || isOtherVersion(persisted))) {
      const checkpoint: unknown = await readFile(temporaryPath, 'utf-8')
        .then((text) => JSON.parse(text))
        .catch((error: unknown) => {
          // None left, which is the usual case, or one cut short: no checkpoint either way.
          if (isNotFound(error) || error instanceof SyntaxError) return undefined
          throw error
        })
      if (isCurrentManifest(checkpoint, id)) {
        await renameWithRetry(temporaryPath, path)
        return checkpoint
      }
      if (unreadable !== null) throw unreadable
    }
    await rm(temporaryPath, { force: true }).catch(() => {})
    return persisted
  }

  private async restorePersistedDownloads(): Promise<void> {
    let entries: string[]
    try {
      entries = await readdir(this.downloadsRoot())
    } catch {
      return
    }

    const restored: DownloadRuntime[] = []
    await Promise.all(
      entries.map(async (id) => {
        let persisted: unknown
        try {
          persisted = await this.readManifest(id)
        } catch (error) {
          // No manifest, or a garbled one: nothing can bring it back. Any other read error (a
          // drive not mounted, a permission) may pass, and is left for the next launch.
          if (error instanceof SyntaxError || isNotFound(error)) {
            await this.discardUnrestorable(id, undefined)
          }
          return
        }
        // Another version's, which this one doesn't read: rc.1–rc.9 kept parts in a folder of
        // their own (manifest version 2), later ones a different layout. Cleared, not kept forever.
        if (!isCurrentManifest(persisted, id)) return this.discardUnrestorable(id, persisted)
        try {
          const runtime = await this.restoreOne(id, persisted)
          if (runtime) restored.push(runtime)
          else await this.discardUnrestorable(id, persisted)
        } catch {
          // As above: left for a launch where it can be read.
        }
      })
    )

    // Two writing one partial file would scramble it: of any that share one, the newest is kept
    // and the others go, the file left to it.
    restored.sort((a, b) => b.state.startedAt - a.state.startedAt)
    const claimed = new Set<string>()
    const kept = restored.filter((runtime) => {
      if (claimed.has(runtime.file.path)) return false
      claimed.add(runtime.file.path)
      return true
    })
    const keptSet = new Set(kept)
    await Promise.all(
      restored
        .filter((runtime) => !keptSet.has(runtime))
        .map((runtime) => this.removePersistedDownload(runtime, false))
    )

    await Promise.all(
      kept.map(async (runtime) => {
        // One broken saved download (a missing .torrent, say) must not stop the rest, or every
        // launch would fail the same way.
        try {
          await this.settleRestored(runtime)
        } catch (error) {
          log.error('download', `restore failed ${runtime.state.fileName}`, error)
        }
      })
    )
  }

  private async settleRestored(runtime: DownloadRuntime): Promise<void> {
    if (runtime.state.status === 'completed' && runtime.publicationIdentity) {
      const published = await stat(runtime.state.destinationPath).catch(() => null)
      if (
        published?.dev === runtime.publicationIdentity.dev &&
        published.ino === runtime.publicationIdentity.ino
      ) {
        await runtime.file.discardLeftover().catch(() => {})
      }
    }
    this.runtimes.set(runtime.state.id, runtime)
    // Finished before the relaunch (or found to be): history keeps it from here.
    if (runtime.state.status === 'completed') await this.moveToHistory(runtime)
    else await this.persistNow(runtime)
  }

  /** A finished download leaves the list of running ones for history, with its work units: a
   * download that is done needs none of them. Its saved state goes only once history has it. */
  private async moveToHistory(runtime: DownloadRuntime): Promise<void> {
    // Removed meanwhile (or replaced): its files are gone or no longer its own to record.
    if (runtime.removed || this.runtimes.get(runtime.state.id) !== runtime) return
    let entry: FinishedDownload
    if (runtime.kind === 'http') {
      const { blocks: omittedBlocks, streams: omittedStreams, ...state } = runtime.state
      void omittedBlocks
      void omittedStreams
      entry = { ...state, unitsWritten: state.totalBlocks }
    } else {
      const { pieces, peers: omittedPeers, ...state } = runtime.state
      void omittedPeers
      const written = pieces.filter((piece) => piece.status !== 'skipped').length
      const files = await this.torrentFiles(state.id)
      entry = {
        ...state,
        unitsWritten: written,
        downloadedFiles: files
          .filter((file) => file.chosen)
          .map((file) =>
            state.folder ? file.path.split(/[\\/]/).slice(1).join(sep) : basename(file.path)
          )
      }
    }
    try {
      await addToHistory(structuredClone(entry))
    } catch {
      // Kept as it is, to be moved on the next launch.
      return
    }
    this.runtimes.delete(runtime.state.id)
    await this.removePersistedDownload(runtime, false)
    this.historyChanged()
  }

  private historyChanged(): void {
    const window = this.getWindow()
    if (window && !window.isDestroyed()) window.webContents.send(IpcChannels.historyChanged)
  }

  /** Forgets every finished download. Their files are the user's: they stay. */
  async clearHistory(): Promise<void> {
    await this.initialization
    await Promise.allSettled(
      [...this.runtimes.values()]
        .filter((runtime) => runtime.state.status === 'completed')
        .map((runtime) => runtime.runPromise)
    )
    await removeFromHistory()
    this.historyChanged()
  }

  /** Renames a finished download in the history, and the file or folder when it is still there. */
  async updateHistory(id: string, fileName: string): Promise<void> {
    await this.initialization
    // Still held by a run (just completed, not moved to the history yet): its file is in use.
    if (this.runtimes.has(id))
      throw new Error(t('That download is still finishing. Try again soon.'))
    await updateHistoryEntry(id, fileName)
    this.historyChanged()
  }

  /** A saved download as this version writes it, restored paused — or null when it never can
   * be: its progress doesn't fit its plan, or a torrent's .torrent is gone. */
  private async restoreOne(
    id: string,
    persisted: PersistedDownload
  ): Promise<DownloadRuntime | null> {
    // Still sealed: its sign-in is opened when it runs (see unsealInPlace), not while loading.
    const requestPayload = persisted.requestPayload
    const saved: SavedBlocks = { progress: persisted.progress, complete: persisted.complete }
    let state: DownloadState
    let runtime: DownloadRuntime
    if (persisted.state.kind === 'torrent' && requestPayload.kind === 'torrent') {
      const torrentFile = await readFile(this.torrentFilePath(id)).catch((error: unknown) => {
        if (isNotFound(error)) return null
        throw error
      })
      if (!torrentFile) return null
      const probe = await describeTorrent(torrentFile, requestPayload.url)
      if (probe.kind !== 'torrent') return null
      const { torrent } = probe
      const old = persisted.state
      const pieces = restorePieces(old, saved)
      if (!pieces) return null
      const chosen = chosenFiles(requestPayload.selectedFiles, torrent.files.length)
      state = {
        ...old,
        networks: old.networks.map((network) => ({ ...network, uploadSpeedBytesPerSec: 0 })),
        peers: [],
        pieces,
        totalPieces: pieces.length,
        pieceLength: torrent.pieceLength,
        files: choiceOf(chosen, torrent.files.length),
        // Its pieces no chosen file needs are skipped again.
        skippedBytes: choosePieces(pieces, torrent, chosen),
        uploadSpeedBytesPerSec: 0
      }
      runtime = this.newTorrentRuntime(
        state,
        requestPayload,
        new TorrentDestination(
          persisted.partialPath,
          state.totalBytes,
          unchosenPaths(torrent, chosen),
          torrent.files.map((file) => file.path)
        ),
        pieces,
        torrentFile,
        torrent.files.map((file) => file.path)
      )
    } else if (persisted.state.kind === 'http' && requestPayload.kind === 'http') {
      const old = persisted.state
      const blocks = restoreBlocks(old, saved)
      if (!blocks) return null
      state = { ...old, streams: [], blocks, totalBlocks: blocks.length }
      runtime = this.newHttpRuntime(
        state,
        requestPayload,
        new DownloadFile(persisted.partialPath),
        blocks
      )
    } else {
      return null
    }
    const units = unitsOf(runtime)
    // Nothing starts by itself after a relaunch: running or waiting, it comes back paused.
    if (state.status === 'downloading' || state.status === 'queued') {
      state.status = 'paused'
      state.pausedAt = persisted.savedAt || Date.now()
      state.queuedAt = undefined
    }
    clearSpeeds(state)
    state.retryAt = undefined
    for (const unit of units) {
      if (unit.status === 'downloading') unit.status = 'pending'
      if (unit.kind === 'torrent') unit.provisionalBytes = 0
    }

    const file = runtime.file
    if (state.status === 'paused') {
      const size = await file.size().catch(() => -1)
      const publishedPath = persisted.publicationPath ?? state.destinationPath
      const published = await stat(publishedPath).catch(() => null)
      // A torrent's folder of files: its identity below is what tells it's this download's.
      const publishedSize = published?.isDirectory() ? state.totalBytes : (published?.size ?? -1)
      const expected = state.totalBytes || state.bytesDownloaded
      const sameFile =
        !!published &&
        (size >= 0
          ? await stat(file.path)
              .then((partial) => partial.dev === published.dev && partial.ino === published.ino)
              .catch(() => false)
          : persisted.publicationIdentity?.dev === published.dev &&
            persisted.publicationIdentity?.ino === published.ino)
      if (units.every(isDone) && publishedSize === expected && sameFile) {
        state.status = 'completed'
        state.destinationPath = publishedPath
        state.fileName = basename(publishedPath)
        state.error = undefined
        state.completedAt ??= persisted.savedAt
        if (size >= 0) await file.discardLeftover()
      } else if (size < 0) {
        state.status = 'error'
        state.error = 'The partial download file is missing. Remove this download and start again.'
        state.resumable = false
      } else {
        for (const unit of units) {
          const length = unit.rangeEnd === null ? 0 : unit.rangeEnd - unit.rangeStart + 1
          if (
            unit.rangeStart + unit.bytesDownloaded > size ||
            (unit.status === 'completed' && unit.bytesDownloaded !== length)
          ) {
            unit.status = 'pending'
            unit.bytesDownloaded = 0
            unit.bytesByInterface = {}
          }
        }
        state.bytesDownloaded = units.reduce((sum, unit) => sum + unit.bytesDownloaded, 0)
      }
    }

    runtime.publicationPath = persisted.publicationPath
    runtime.publicationIdentity = persisted.publicationIdentity
    // A resumed download's last minute starts when it does, not where it stopped before the
    // relaunch; a finished one keeps its chart.
    if (state.status !== 'completed') state.speedHistory = undefined
    recomputeAggregates(state, units)
    return runtime
  }

  /**
   * Clears a saved download that can't be restored, rather than keep it forever: its folder here
   * (manifest, a saved .torrent, an old version's parts/ folder), and its partial data beside the
   * destination when that is unmistakably Lightning's (see partialLeftovers).
   */
  private async discardUnrestorable(id: string, persisted: unknown): Promise<void> {
    for (const path of await partialLeftovers(persisted)) {
      await rm(path, { recursive: true, force: true }).catch(() => {})
    }
    await rm(this.downloadDir(id), { recursive: true, force: true }).catch(() => {})
  }

  /** A snapshot of every download: updates with every work unit in them, oldest first. */
  async listDownloads(): Promise<DownloadUpdate[]> {
    await this.initialization
    return [...this.runtimes.values()]
      .sort((a, b) => a.state.startedAt - b.state.startedAt)
      .map((runtime) => {
        if (runtime.kind === 'http') {
          const { blocks, ...state } = runtime.state
          return { seq: runtime.sentUpdates, state, blocks }
        }
        const { pieces, ...state } = runtime.state
        return { seq: runtime.sentUpdates, state, pieces }
      })
  }

  async start(requestPayload: StartDownloadRequest): Promise<string> {
    // A request kept by a group while it waited for a network is still sealed.
    unsealInPlace(requestPayload)
    await this.initialization
    if (requestPayload.kind === 'http' && requestPayload.requestedUrl !== undefined) {
      requestPayload = { ...requestPayload, requestedUrl: webLink(requestPayload.requestedUrl) }
    }

    const available = await this.networks.refresh()
    const selected = selectableNetworks(available, this.networks.useVpn).filter((iface) =>
      requestPayload.interfaceIds.includes(iface.id)
    )
    if (selected.length === 0) {
      throw new Error(t('Select at least one network'))
    }
    await ensureDirectory(requestPayload.destinationDir)
    const id = randomUUID()
    this.onStart?.(requestPayload)
    let runtime: DownloadRuntime
    if (requestPayload.kind === 'torrent') {
      const torrentFile = probedTorrentFile(requestPayload.infoHash)
      if (!torrentFile) throw new Error(t('Add the torrent again to start downloading.'))
      const torrentProbe = await describeTorrent(torrentFile, requestPayload.url)
      if (torrentProbe.kind !== 'torrent') throw new Error('Invalid torrent metadata')
      const torrent = torrentProbe.torrent
      const totalBytes = torrent.files.reduce((sum, entry) => sum + entry.length, 0)
      const chosen = chosenFiles(requestPayload.selectedFiles, torrent.files.length)
      const pieces = planPieces(totalBytes, torrent.pieceLength)
      const skippedBytes = choosePieces(pieces, torrent, chosen)
      await ensureDiskSpace(requestPayload.destinationDir, totalBytes - skippedBytes)
      const folder = torrent.files[0].path.includes(sep)
      const file = await TorrentDestination.create(
        requestPayload.destinationDir,
        requestPayload.suggestedFileName,
        folder,
        totalBytes,
        unchosenPaths(torrent, chosen),
        torrent.files.map((file) => file.path)
      )
      const destinationPath = file.path
      try {
        await ensureDirectory(this.downloadDir(id))
        await writeFile(this.torrentFilePath(id), torrentFile)
      } catch (error) {
        // The name was claimed in the user's folder: give it back.
        await file.discard().catch(() => {})
        throw error
      }
      const state: TorrentDownloadState = {
        id,
        kind: 'torrent',
        files: choiceOf(chosen, torrent.files.length),
        folder,
        url: requestPayload.url,
        fileName: basename(destinationPath),
        destinationPath,
        totalBytes,
        skippedBytes,
        bytesDownloaded: 0,
        speedBytesPerSec: 0,
        bytesUploaded: 0,
        uploadSpeedBytesPerSec: 0,
        status: 'downloading',
        groupId: requestPayload.groupId,
        networks: available.map((iface) => newTorrentNetwork(iface, selected.includes(iface))),
        peers: [],
        peakPeers: 0,
        pieces,
        totalPieces: pieces.length,
        pieceLength: torrent.pieceLength,
        startedAt: Date.now()
      }
      runtime = this.newTorrentRuntime(
        state,
        requestPayload,
        file,
        pieces,
        torrentFile,
        torrent.files.map((entry) => entry.path)
      )
    } else {
      const target = new URL(requestPayload.url)
      const usable = compatibleInterfaces(
        selected,
        await resolveTargetWithin(
          targetHost(target),
          stallTimeoutMs(),
          undefined,
          this.resolverFor(requestPayload)
        )
      )
      if (usable.length === 0) throw new NoCompatibleRouteError(targetHost(target))
      const blockSizeBytes = planDownload({
        totalBytes: requestPayload.totalBytes,
        splittable: requestPayload.supportsRanges,
        networkCount: usable.length,
        maxBlockBytes: testKnobs.blockBytes
      }).blockSizeBytes
      const blocks = planBlocks(requestPayload.totalBytes, blockSizeBytes)
      await ensureDiskSpace(requestPayload.destinationDir, requestPayload.totalBytes)
      const destinationPath = await reserveDestinationPath(
        requestPayload.destinationDir,
        requestPayload.suggestedFileName
      )
      const networks = available.map((iface) => newHttpNetwork(iface, usable.includes(iface)))
      if (!splittable(requestPayload)) {
        for (const network of networks) network.enabled &&= network.id === usable[0].id
        for (const network of networks) network.status = network.enabled ? 'on' : 'off'
      }
      const state: HttpDownloadState = {
        id,
        kind: 'http',
        url: requestPayload.url,
        requestedUrl: requestPayload.requestedUrl,
        fileName: basename(destinationPath),
        destinationPath,
        totalBytes: requestPayload.totalBytes,
        bytesDownloaded: 0,
        speedBytesPerSec: 0,
        status: 'downloading',
        groupId: requestPayload.groupId,
        ...(requestPayload.dnsId ? { dnsId: requestPayload.dnsId } : {}),
        networks,
        streams: [],
        peakStreams: 0,
        blocks,
        totalBlocks: blocks.length,
        blockSizeBytes,
        startedAt: Date.now()
      }
      runtime = this.newHttpRuntime(
        state,
        requestPayload,
        new DownloadFile(`${destinationPath}.lightning`),
        blocks
      )
    }
    if (requestPayload.startPaused) {
      runtime.state.status = 'paused'
      runtime.state.pausedAt = Date.now()
      this.runtimes.set(id, runtime)
      log.info('download', `later ${runtime.state.fileName}`, { id })
      await this.persistNow(runtime)
      this.pushUpdate(runtime)
      this.notify(
        'added',
        t('Download added'),
        t('{name} is waiting for you to start it.', { name: runtime.state.fileName })
      )
      return id
    }
    this.notify('added', t('Download added'), runtime.state.fileName)
    // Decided only now: other starts may have taken the room while this one was set up.
    const room =
      this.scheduleAllows &&
      (requestPayload.groupLane === true || this.runningCount() < this.downloadsAtOnce) &&
      !this.groupFull(requestPayload.groupId)
    if (!room) this.enqueue(runtime, false)
    this.runtimes.set(id, runtime)
    log.info('download', `start ${runtime.state.fileName} (${room ? 'running' : 'queued'})`, {
      id,
      url: redactUrl(requestPayload.url),
      group: requestPayload.groupId,
      networks: runtime.state.networks.filter((n) => n.enabled).map((n) => n.id)
    })
    await this.persistNow(runtime)
    this.pushUpdate(runtime)
    if (room) this.launch(runtime)

    return id
  }

  /** Runs the download, and once the run ends makes room for the next one queued. */
  private launch(runtime: DownloadRuntime): void {
    runtime.runPromise = this.run(runtime)
      .catch((error: unknown) => {
        log.error(
          'download',
          `run of ${runtime.state.fileName} failed: ${error instanceof Error ? error.message : String(error)}`,
          { id: runtime.state.id }
        )
      })
      .finally(() => this.pump())
  }

  async pause(id: string): Promise<void> {
    const runtime = this.runtimes.get(id)
    if (runtime?.state.status === 'queued') {
      runtime.state.status = 'paused'
      runtime.state.queuedAt = undefined
      runtime.state.pausedAt ??= Date.now()
      this.pushUpdate(runtime)
      await this.persistNow(runtime)
      return
    }
    if (!runtime || runtime.state.status !== 'downloading' || runtime.publishing) return

    runtime.state.status = 'paused'
    runtime.state.pausedAt = Date.now()
    this.keepAwake()
    log.info('download', `pause ${runtime.state.fileName}`, { id })
    clearSpeeds(runtime.state)
    if (runtime.kind === 'http') {
      for (const stream of runtime.state.streams) {
        if (stream.status !== 'completed') {
          stream.status = 'paused'
        }
        stream.currentBlockIndex = undefined
        stream.hedge = undefined
        stream.split = undefined
      }
    }
    for (const unit of unitsOf(runtime)) {
      if (unit.status === 'downloading') {
        unit.status = 'pending'
      }
      if (unit.kind === 'torrent') unit.provisionalBytes = 0
    }
    runtime.transfer.reset()
    this.stopRun(runtime)
    this.pushUpdate(runtime)
    await runtime.runPromise
    await this.persistNow(runtime)
  }

  /** Gives a download whose link stopped working (a signed link ran out, say) a fresh link to the
   * same file, and resumes it from where it stopped. The file must be as big as before; whether
   * its bytes are the same is checked before the new link is used (see adoptLink).
   * `force`: the user vouches it's the same file. The bytes aren't compared, the new link's
   * ETag and date are taken, and the last blocks are downloaded again from it. A running or
   * queued download is paused first. */
  async relink(id: string, url: string, options?: { force?: boolean }): Promise<void> {
    const force = options?.force === true
    const runtime = this.runtimes.get(id)
    if (runtime?.kind !== 'http') throw new Error(t('Only web downloads support replacing a link.'))
    const replaceable = (): boolean =>
      runtime.state.status === 'error' || runtime.state.status === 'paused'
    const pauseFirst =
      force && (runtime.state.status === 'downloading' || runtime.state.status === 'queued')
    if (!replaceable() && !pauseFirst) {
      throw new Error(t('Pause the download before replacing its link.'))
    }
    if (runtime.state.resumable === false) {
      throw new Error(t('This download can’t resume. Start it again.'))
    }
    if (this.relinking.has(id)) throw new Error(t('A new link for this download is being checked.'))
    this.relinking.add(id)
    try {
      if (pauseFirst) {
        await this.pause(id)
        if (!replaceable()) {
          throw new Error(t('The download changed before its link could be replaced.'))
        }
      }
      // Sign-in details typed into the new link replace the saved ones; otherwise the saved ones carry on.
      const { url: link, auth } = splitUrlCredentials(url)
      await this.adoptLink(runtime, link, replaceable, auth, force)
    } finally {
      this.relinking.delete(id)
    }
    this.resume(id)
  }

  /** The server turned a running download's link away (see TransferHost.refreshLink): the link
   * it was given, checked as a link given to Fix is, takes its place. Undefined when there is no
   * other link, or Fix is checking one. */
  private refreshLink(runtime: HttpDownloadRuntime): Promise<boolean> | undefined {
    const { id } = runtime.state
    const { url, requestedUrl } = runtime.requestPayload
    if (!requestedUrl || requestedUrl === url || this.relinking.has(id)) return undefined
    const { signal } = runtime.stop
    const running = (): boolean =>
      this.runtimes.get(id) === runtime && !signal.aborted && runtime.state.status === 'downloading'
    this.relinking.add(id)
    return this.adoptLink(runtime, requestedUrl, running)
      .then(
        (adopted) => {
          // The same link again: it was the link that was turned away, not one that ran out.
          if (adopted === url) return false
          this.scheduleUpdate(runtime)
          return true
        },
        (error: unknown) => {
          // The link turned away stays, and fails the download as it would have.
          log.info('download', `link refresh failed ${runtime.state.fileName}`, {
            id,
            message: error instanceof Error ? error.message : String(error)
          })
          return false
        }
      )
      .finally(() => this.relinking.delete(id))
  }

  /** Makes `url` the download's link once it's checked to serve the file downloaded so far, while
   * `current` says the download is still as it was. A new sign-in replaces the saved one. The link
   * the download now fetches. */
  private async adoptLink(
    runtime: HttpDownloadRuntime,
    url: string,
    current: () => boolean,
    auth?: StartHttpDownloadRequest['auth'],
    force = false
  ): Promise<string> {
    unsealInPlace(runtime.requestPayload)
    const payload = auth ? { ...runtime.requestPayload, auth } : runtime.requestPayload
    const probe = await probeUrl(url, payload, () => this.networks.selectable())
    if (probe.kind !== 'http') throw new Error(t('That isn’t a link to a file'))
    const { totalBytes } = runtime.state
    if ((probe.totalBytes ?? 0) !== totalBytes) {
      throw new Error(
        `That link is to a different file: ${formatGigabytes(probe.totalBytes ?? 0)}, not ${formatGigabytes(totalBytes)}`
      )
    }
    if (splittable(runtime.requestPayload) && !probe.supportsRanges) {
      throw new Error(
        t('This server doesn’t support resuming downloads. Try another link to the same file.')
      )
    }
    // An ETag or date from another link proves nothing about its bytes: two different files can
    // share them, so they're compared now, before anything from the new link is written. A forced
    // link skips this: the user vouched for it, and the last blocks are fetched again instead.
    if (!force) {
      const verdict = await this.compareWithDisk(
        runtime,
        probe.finalUrl,
        headersForLink(payload, probe.requestedUrl, probe.finalUrl)
      )
      if (verdict === 'different') {
        throw new Error(
          t('That link is to a different file: its bytes don’t match what’s downloaded.')
        )
      }
      if (verdict === 'unknown') {
        throw new Error(t('Couldn’t check that link against what’s downloaded. Try again.'))
      }
    }
    if (!current()) throw new Error(t('The download changed while its new link was checked.'))
    // The link given is the one asked for a fresh link next time.
    const requestedUrl = webLink(probe.requestedUrl)
    runtime.requestPayload.url = probe.finalUrl
    runtime.requestPayload.requestedUrl = requestedUrl
    if (auth) runtime.requestPayload.auth = auth
    runtime.state.url = probe.finalUrl
    runtime.state.requestedUrl = requestedUrl
    if (force) {
      runtime.requestPayload.etag = probe.etag
      runtime.requestPayload.lastModified = probe.lastModified
      runtime.transfer.resetAcceptedVersion()
      if (splittable(runtime.requestPayload)) {
        rewindBlocks(runtime.blocks, FORCE_RELINK_REWIND_BLOCKS)
        recomputeAggregates(runtime.state, runtime.blocks)
      }
    }
    await this.persistNow(runtime)
    if (force) this.pushUpdate(runtime)
    return probe.finalUrl
  }

  /** Whether the bytes on disk are what `url` serves: 'same', 'different', or 'unknown' when
   * nothing could be compared. */
  private async compareWithDisk(
    runtime: HttpDownloadRuntime,
    url: string,
    headers: Record<string, string>
  ): Promise<'same' | 'different' | 'unknown'> {
    // Nothing downloaded, nothing a different file could spoil.
    if (!runtime.blocks.some((block) => block.bytesDownloaded > 0)) return 'same'
    const available = await this.networks.refresh()
    const enabled = (iface: NetworkInterfaceInfo): boolean =>
      runtime.state.networks.some((network) => network.id === iface.id && network.enabled)
    const network = available.find(enabled) ?? available[0]
    if (!network) return 'unknown'
    const connection = new StreamConnection(() => network, {
      timeoutMs: stallTimeoutMs(),
      proxy: () => this.proxyOf(network.id)
    })
    try {
      return await compareSamples(runtime, url, headers, connection)
    } finally {
      connection.close()
    }
  }

  /** For a failed download that can't continue (the file on the server changed, say): a fresh look
   * at its link, then the download is removed with what it had, and the request to start the same
   * file over is handed back. The size and validators come from the new look, not the old one. */
  async startOver(id: string): Promise<StartDownloadRequest> {
    const runtime = this.runtimes.get(id)
    if (runtime?.kind !== 'http') throw new Error(t('Only web downloads can be started over.'))
    unsealInPlace(runtime.requestPayload)
    const payload = runtime.requestPayload
    const probe = await probeUrl(payload.url, payload, () => this.networks.selectable())
    if (probe.kind !== 'http') throw new Error(t('That link is no longer a file.'))
    await this.remove(id)
    const { groupLane, startPaused, ...rest } = payload
    void groupLane
    void startPaused
    return {
      ...rest,
      url: probe.finalUrl,
      totalBytes: probe.totalBytes ?? 0,
      supportsRanges: probe.supportsRanges && probe.totalBytes !== null,
      etag: probe.etag,
      lastModified: probe.lastModified
    }
  }

  resume(id: string): void {
    const runtime = this.runtimes.get(id)
    if (!runtime || runtime.cancelPromise) return
    const { status, resumable } = runtime.state
    if (status !== 'paused' && !(status === 'error' && resumable !== false)) return
    // A resumed download on Auto DNS gets its site looked at too, as a new one does.
    this.onStart?.({ ...runtime.requestPayload, dnsId: runtime.state.dnsId })

    log.info('download', `resume ${runtime.state.fileName}`, { id })
    runtime.pausedBySchedule = undefined
    runtime.state.retryAttempt = undefined
    this.clearRetry(runtime)
    this.resumeAfterVerifying(runtime, false).catch((error: unknown) =>
      logBackgroundFailure(`resuming ${runtime.state.fileName}`, error)
    )
  }

  // A file that changed on the server while this download was paused is caught by the first
  // chunk request after resuming: its response is checked against the version the download
  // started on (see runWorker), which can tell a real change from a relabelled server. Whether a
  // network is there to resume on is the run's business: with none, it waits for one.
  // `byNetwork`: resumed by switching a network back on, rather than by Resume.
  private async resumeAfterVerifying(runtime: DownloadRuntime, byNetwork: boolean): Promise<void> {
    // The paused run can still be winding down: a writer closing, a sample check in flight. A new
    // one must not start beside it — both would go on to publish, and act on each other's streams.
    await runtime.runPromise
    // Just after launch the networks may not have been looked at yet.
    if (this.networks.current === null) await this.networks.refresh()
    else
      this.networks
        .refresh()
        .catch((error: unknown) => logBackgroundFailure('checking the networks', error))

    if ((await runtime.file.size().catch(() => -1)) < 0) {
      runtime.state.error =
        'The partial download file is unavailable. Reconnect the destination drive and try again.'
      this.pushUpdate(runtime)
      return
    }
    if (
      runtime.cancelPromise ||
      (runtime.state.status !== 'paused' && runtime.state.status !== 'error')
    )
      return
    const { networks } = runtime.state
    // Switched back on, then off again while the paused run wound down: it stays paused.
    if (byNetwork && !networks.some((network) => network.enabled)) return

    if (
      !this.scheduleAllows ||
      (!runtime.requestPayload.groupLane && this.runningCount() >= this.downloadsAtOnce) ||
      this.groupFull(runtime.state.groupId, runtime)
    ) {
      // Asked for by name, so it goes next.
      this.enqueue(runtime, true)
      runtime.state.error = undefined
      runtime.state.resumable = undefined
      runtime.pausedForNoNetwork = undefined
      this.pushUpdate(runtime)
      return
    }
    this.begin(runtime)
  }

  /** Starts a run of a paused, failed or queued download, from where it stopped. */
  private begin(runtime: DownloadRuntime): void {
    const { networks } = runtime.state
    this.clearRetry(runtime)
    runtime.state.status = 'downloading'
    this.keepAwake()
    runtime.state.queuedAt = undefined
    runtime.state.error = undefined
    runtime.state.resumable = undefined
    runtime.pausedForNoNetwork = undefined
    // Paused by switching off every network: resuming switches back on the one switched off
    // last if it is still there, or else the first one present.
    if (!networks.some((network) => network.enabled)) {
      const present = (network: { id: string }): boolean => !!this.networks.find(network.id)
      const allowed = (network: { kind: string }): boolean =>
        this.networks.useVpn || network.kind !== 'vpn'
      const again =
        networks.find(
          (network) =>
            network.id === runtime.lastSwitchedOff && present(network) && allowed(network)
        ) ??
        networks.find((network) => present(network) && allowed(network)) ??
        networks.find(present) ??
        networks.find((network) => network.id === runtime.lastSwitchedOff) ??
        networks[0]
      if (again) again.enabled = true
    }
    // A network that had failed, or couldn't get through, gets another go.
    for (const network of runtime.state.networks) {
      if (network.status === 'failed' || network.status === 'unreachable') {
        network.status = 'on'
        network.error = undefined
      }
    }
    if (runtime.state.pausedAt) {
      runtime.state.totalPausedMs =
        (runtime.state.totalPausedMs || 0) + (Date.now() - runtime.state.pausedAt)
      runtime.state.pausedAt = undefined
    }
    for (const unit of unitsOf(runtime)) {
      if (unit.status === 'downloading') {
        unit.status = 'pending'
      }
      if (unit.kind === 'torrent') unit.provisionalBytes = 0
    }
    if (runtime.kind === 'http') {
      for (const stream of runtime.state.streams) {
        if (stream.status !== 'completed') {
          stream.status = 'pending'
        }
        stream.speedBytesPerSec = 0
      }
    } else {
      runtime.state.peers.length = 0
    }
    runtime.transfer.reset()
    this.pushUpdate(runtime)

    this.launch(runtime)
  }

  /** Set by main: told of every download as it starts (the Auto DNS learns a new site then). */
  onStart: ((request: StartDownloadRequest) => void) | null = null

  /** Set by main: the lookup for a download's DNS choice (see DnsService.resolverFor). */
  dnsFor: ((dnsId: string | undefined, groupId: string | undefined) => ResolveHost) | null = null

  private resolverFor(source: { dnsId?: string; groupId?: string }): ResolveHost {
    return this.dnsFor ? this.dnsFor(source.dnsId, source.groupId) : systemResolve
  }

  /** Picks the DNS one download resolves names with; null follows its group, then the app. New
   * connections use it, the ones open now carry on. */
  setDnsFor(id: string, dnsId: string | null): void {
    const runtime = this.runtimes.get(id)
    if (!runtime) return
    if (dnsId) runtime.state.dnsId = dnsId
    else delete runtime.state.dnsId
    this.scheduleUpdate(runtime)
  }

  /** Switches one of a download's networks on or off, running or paused. Switching off the last
   * network in use pauses the download; switching one back on then resumes it. */
  async setNetworkEnabled(id: string, networkId: string, enabled: boolean): Promise<void> {
    const runtime = this.runtimes.get(id)
    const status = runtime?.state.status
    if (
      !runtime ||
      runtime.cancelPromise ||
      (status !== 'downloading' && status !== 'paused' && status !== 'queued')
    ) {
      return
    }
    const { networks } = runtime.state
    const network = networks.find((entry) => entry.id === networkId)
    if (!network || network.enabled === enabled) return
    const wasLast = !enabled && !networks.some((other) => other !== network && other.enabled)
    // A download that can't be split runs over one network: switching one on switches it over.
    if (enabled && runtime.kind === 'http' && !splittable(runtime.requestPayload)) {
      for (const other of networks) other.enabled = false
    }
    network.enabled = enabled
    log.info(
      'download',
      `${enabled ? 'enabled' : 'disabled'} ${networkId} for ${runtime.state.fileName}`
    )
    if (!enabled) runtime.lastSwitchedOff = network.id
    if (wasLast && status === 'downloading') {
      runtime.pausedForNoNetwork = true
      await this.pause(id)
      // Not paused after all (it was already publishing): nothing for a network to resume.
      if (runtime.state.status !== 'paused') runtime.pausedForNoNetwork = undefined
      return
    }
    this.reconcile(runtime)
    this.pushUpdate(runtime)
    // Switched back on while the pause is still winding down, it resumes once that is done.
    if (enabled && status === 'paused' && runtime.pausedForNoNetwork) {
      this.resumeAfterVerifying(runtime, true).catch((error: unknown) =>
        logBackgroundFailure(`resuming ${runtime.state.fileName}`, error)
      )
    }
  }

  /** The computer's networks changed (see NetworkMonitor). A network whose addresses changed
   * gets its streams going again at once: what they were waiting out may be what changed. One
   * that lost an address also drops its sockets, which may be bound to it. Chrome does the same
   * when its IP address changes (ERR_NETWORK_CHANGED). */
  networksChanged(): void {
    const changed = new Set<string>()
    const moved = new Set<string>()
    const seen = new Map<string, string[]>()
    for (const iface of this.networks.current ?? []) {
      const addresses = iface.addresses.map((entry) => entry.address)
      const before = this.seenAddresses.get(iface.id)
      seen.set(iface.id, addresses)
      if (before?.length === addresses.length && before.every((a) => addresses.includes(a))) {
        continue
      }
      changed.add(iface.id)
      if (before?.some((address) => !addresses.includes(address))) moved.add(iface.id)
    }
    this.seenAddresses = seen

    for (const runtime of this.runtimes.values()) {
      const { status } = runtime.state
      if (status !== 'downloading' && status !== 'paused' && status !== 'queued') continue
      this.reconcile(runtime)
      runtime.transfer.wake(
        (id) => changed.has(id),
        (id) => moved.has(id)
      )
      this.scheduleUpdate(runtime)
    }
  }

  /** The computer woke from sleep. Its sockets are likely dead, though nothing will say so until
   * a stall watchdog runs out, and every judgement made by the clock (a silent network, a
   * crawling connection) spans the sleep. All of it starts over. */
  systemResumed(): void {
    const now = Date.now()
    for (const runtime of this.runtimes.values()) {
      if (runtime.state.status !== 'downloading') continue
      runtime.transfer.systemResumed(now)
    }
  }

  /** Keeps the computer from sleeping while a download runs, which would stop it — as
   * qBittorrent and Transmission offer to. The display can still sleep. */
  private keepAwake(): void {
    let running = false
    for (const runtime of this.runtimes.values()) {
      if (runtime.state.status === 'downloading') {
        running = true
        break
      }
    }
    try {
      if (running && this.prefs.preventSleep && this.awakeBlocker === null) {
        this.awakeBlocker = powerSaveBlocker.start('prevent-app-suspension')
      } else if ((!running || !this.prefs.preventSleep) && this.awakeBlocker !== null) {
        powerSaveBlocker.stop(this.awakeBlocker)
        this.awakeBlocker = null
      }
    } catch {
      // Not every desktop can be kept awake; the download runs regardless.
    }
  }

  /** A torrent download's own .torrent, read: its files never change, so they're read when
   * needed rather than kept or sent with every update. */
  private async torrentInfo(id: string): Promise<TorrentInfo | null> {
    const request = this.runtimes.get(id)?.requestPayload
    if (request?.kind !== 'torrent') return null
    const probe = await describeTorrent(await readFile(this.torrentFilePath(id)), request.url)
    return probe.kind === 'torrent' ? probe.torrent : null
  }

  /** A torrent download's files, each marked by whether it's chosen. */
  async torrentFiles(id: string): Promise<TorrentFileEntry[]> {
    const torrent = await this.torrentInfo(id)
    const request = this.runtimes.get(id)?.requestPayload
    if (!torrent || request?.kind !== 'torrent') return []
    const chosen = chosenFiles(request.selectedFiles, torrent.files.length)
    return torrent.files.map((file, index) => ({ ...file, chosen: !chosen || chosen.has(index) }))
  }

  /** Changes which of a torrent download's files it fetches, running or not, as its choice
   * (requestPayload.selectedFiles) everything else follows from. What's in stays in: the pieces
   * a newly chosen file needs are fetched, those no chosen file needs any more aren't. A file
   * that's in can't be dropped: it's done, and dropping it would delete it once the download is. */
  async chooseTorrentFiles(id: string, selected: number[]): Promise<void> {
    const runtime = this.runtimes.get(id)
    if (runtime?.kind !== 'torrent') throw new Error(t('This download has no files to choose'))
    // Ticks come quicker than the disk answers: one overtaken by a later one gives way to it.
    const turn = ++runtime.fileChoices
    const torrent = await this.torrentInfo(id)
    if (!torrent) throw new Error(t('This download has no files to choose'))
    // Done or going: its files are what they are. Checked again after waiting on the disk.
    const settled = (): boolean =>
      runtime.publishing ||
      runtime.state.status === 'completed' ||
      runtime.state.status === 'cancelled' ||
      this.runtimes.get(id) !== runtime
    if (settled()) throw new Error(t('This download’s files can’t change now'))

    const chosen = chosenFiles(selected, torrent.files.length)
    const completed = runtime.pieces.map((piece) => piece.status === 'completed')
    const finished = finishedFiles(torrent.files, torrent.pieceLength, completed)
    if (chosen && [...finished].some((index) => !chosen.has(index))) {
      throw new Error(t('A file that’s already downloaded stays'))
    }
    const wanted = chosen && wantedPieces(torrent.files, torrent.pieceLength, chosen)
    let adding = 0
    for (const piece of runtime.pieces) {
      if (piece.status === 'skipped' && (!wanted || wanted[piece.index])) {
        adding += piece.rangeEnd! - piece.rangeStart + 1
      }
    }
    await ensureDiskSpace(runtime.requestPayload.destinationDir, adding)
    if (settled()) throw new Error(t('This download’s files can’t change now'))
    if (turn !== runtime.fileChoices) return

    runtime.state.files = choiceOf(chosen, torrent.files.length)
    runtime.requestPayload.selectedFiles = runtime.state.files.selected
    runtime.state.skippedBytes = choosePieces(runtime.pieces, torrent, chosen)
    runtime.file.unwanted = unchosenPaths(torrent, chosen)
    runtime.transfer.filesChosen()
    // Sent now, ahead of the answer: the window shows the choice from the state it's sent.
    this.pushUpdate(runtime)
  }

  async cancel(id: string): Promise<void> {
    const runtime = this.runtimes.get(id)
    if (runtime?.cancelPromise) return runtime.cancelPromise
    if (
      !runtime ||
      runtime.publishing ||
      (runtime.state.status !== 'downloading' &&
        runtime.state.status !== 'paused' &&
        runtime.state.status !== 'queued' &&
        runtime.state.status !== 'error')
    )
      return

    this.clearRetry(runtime)
    runtime.cancelPromise = this.cancelRuntime(runtime)
    try {
      await runtime.cancelPromise
    } finally {
      runtime.cancelPromise = undefined
    }
  }

  private async cancelRuntime(runtime: DownloadRuntime): Promise<void> {
    try {
      this.clearScheduledUpdate(runtime)
      // Stop writing first, but keep the item visible until its files and manifest are gone.
      await this.pause(runtime.state.id)
      if (runtime.state.status !== 'error') {
        runtime.state.status = 'paused'
        runtime.state.queuedAt = undefined
        runtime.state.pausedAt ??= Date.now()
      }
      clearSpeeds(runtime.state)
      this.stopRun(runtime)
      this.pushUpdate(runtime, false)
      await runtime.runPromise?.catch(() => {})
      this.clearScheduledUpdate(runtime)
      await runtime.file.discard()
      await this.removePersistedDownload(runtime, false)
      runtime.state.status = 'cancelled'
      if (runtime.kind === 'http') {
        for (const stream of runtime.state.streams) stream.status = 'cancelled'
      }
      this.pushUpdate(runtime, false)
    } catch (error) {
      runtime.removed = false
      runtime.state.status = 'error'
      runtime.state.error = error instanceof Error ? error.message : String(error)
      // Cleanup may have removed only some files: retry cancellation rather than resuming them.
      runtime.state.resumable = false
      this.pushUpdate(runtime, false)
      await this.persistNow(runtime)
      throw error
    } finally {
      // A queued one never ran, so no run's end makes room after it.
      this.pump()
    }
  }

  /** Removes a download, cancelling one under way. A finished one's file stays where it is,
   * unless `trashFile`: then it goes to the Trash, where the user can still get it back. The
   * path is the download's own, never one the window names. */
  async remove(
    id: string,
    trashFile = false,
    keepEntry = false,
    forgetLater?: string[]
  ): Promise<void> {
    await this.initialization
    let runtime = this.runtimes.get(id)
    if (runtime?.publishing) {
      // Its file is being published: let that finish before its partial files are touched.
      await runtime.runPromise?.catch(() => {})
      runtime = this.runtimes.get(id)
    }
    if (runtime?.state.status === 'completed') {
      // Completion is shown before history is saved. Let that move finish before choosing
      // whether to remove a live runtime or a history entry, including for torrent file removal.
      await runtime.runPromise?.catch(() => {})
      runtime = this.runtimes.get(id)
    }
    if (
      runtime &&
      (runtime.state.status === 'downloading' ||
        runtime.state.status === 'paused' ||
        runtime.state.status === 'queued' ||
        runtime.state.status === 'error')
    ) {
      await this.cancel(id)
    }
    if (runtime && keepEntry && runtime.state.status === 'completed') {
      // Still being filed in history: wait for that, then treat it as a finished entry.
      await runtime.runPromise?.catch(() => {})
      runtime = this.runtimes.get(id)
    }
    if (runtime) {
      if (trashFile && runtime.state.status === 'completed') {
        const owned =
          runtime.kind === 'torrent'
            ? (await this.torrentFiles(id))
                .filter((file) => file.chosen)
                .map((file) => file.path.split(/[\\/]/).slice(1).join(sep))
            : undefined
        await trashDownload(runtime.state, owned)
      }
      this.clearScheduledUpdate(runtime)
      this.runtimes.delete(id)
      await this.removePersistedDownload(runtime)
      if (runtime.state.status === 'completed') {
        if (forgetLater) forgetLater.push(id)
        else await removeFromHistory([id])
        this.historyChanged()
      }
      return
    }
    // A finished one, from history.
    // Marked before the file goes, so auto sync can't take the record out in between.
    if (keepEntry) await keepHistoryEntryWhenMissing(id)
    const entry = trashFile ? await findInHistory(id) : undefined
    if (entry && !entry.missing) await trashDownload(entry)
    log.info('download', `${keepEntry ? 'trashed file of' : 'removed'} ${entry?.fileName ?? id}`, {
      id
    })
    // Kept as a record whose file is now gone, when asked.
    if (!keepEntry) {
      if (forgetLater) forgetLater.push(id)
      else await removeFromHistory([id])
    }
    this.historyChanged()
  }

  /** Shows a download's file in its folder: by the download's own path, never one the window
   * names, and only once it's checked to be there — the window's view of that can be old (the
   * file moved or deleted since). When it isn't, the window is told to look again, and the
   * history it gets marks it missing. */
  async reveal(id: string): Promise<boolean> {
    const download = this.runtimes.get(id)?.state ?? (await findInHistory(id))
    const path = download?.destinationPath
    if (path && (await pathExists(path).catch(() => false))) {
      shell.showItemInFolder(path)
      return true
    }
    this.historyChanged()
    return false
  }

  async suspendAll(): Promise<void> {
    await this.initialization
    this.suspending = true
    for (const runtime of this.runtimes.values()) {
      this.clearRetry(runtime)
      this.clearScheduledUpdate(runtime)
    }
    await Promise.all(
      [...this.runtimes.values()].map(async (runtime) => {
        if (runtime.state.status === 'downloading') await this.pause(runtime.state.id)
        else await this.persistNow(runtime)
        this.clearScheduledUpdate(runtime)
      })
    )
    await this.limits.save()
  }

  /** Runs the download (see runSteps). Whatever goes wrong in it, a worker's error included, ends
   * the download in an error, once its streams have wound down: it never stops silently. */
  private async run(runtime: DownloadRuntime): Promise<void> {
    try {
      await this.runSteps(runtime)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      runtime.stop.abort()
      await Promise.allSettled(runtime.transfer.running())
      if (runtime.state.status === 'downloading') this.failDownload(runtime, message)
      else
        log.error('download', `error after ${runtime.state.fileName} ended: ${message}`, {
          id: runtime.state.id
        })
    }
  }

  /**
   * Runs the download until every block is in, or it is stopped. Each TICK_MS, and whenever a
   * stream ends, it takes stock: speeds, stuck connections, which networks run streams (see
   * reconcile) and how many (see concurrency.ts). With no network to use, it waits for one.
   */
  private async runSteps(runtime: DownloadRuntime): Promise<void> {
    unsealInPlace(runtime.requestPayload)
    if (runtime.stop.signal.aborted) runtime.stop = new AbortController()
    runtime.transfer.reset()
    // Speeds are this run's: nothing carries over from the last one.
    runtime.meters.clear()
    if (runtime.kind === 'torrent') runtime.uploadMeters.clear()
    const { signal } = runtime.stop
    this.reconcile(runtime)
    // One watcher per stream for its whole life. Racing every stream each tick would pile a
    // handler per tick onto each one still running, held until it ends.
    const watched = new WeakSet<Promise<void>>()
    let wake: { resolve: () => void; reject: (error: unknown) => void } | null = null
    let tickedAt = Date.now()

    while (
      runtime.state.status === 'downloading' &&
      unitsOf(runtime).some((unit) => !isDone(unit))
    ) {
      await new Promise<void>((resolve, reject) => {
        wake = { resolve, reject }
        for (const worker of runtime.transfer.running()) {
          if (watched.has(worker)) continue
          watched.add(worker)
          worker.then(
            () => wake?.resolve(),
            (error) => wake?.reject(error)
          )
        }
        void delay(TICK_MS, signal).then(resolve)
      })
      if ((runtime.state.status as DownloadStatus) !== 'downloading') break
      const now = Date.now()
      // The only place speeds are read: on this clock, never as bytes arrive (see Meter).
      const speedsChanged = updateSpeeds(runtime, now)
      const timeLeftChanged = updateTimeLeft(runtime.state, (now - tickedAt) / 1000)
      tickedAt = now
      if (speedsChanged || timeLeftChanged) this.scheduleUpdate(runtime)
      runtime.bestSpeedSeen = Math.max(runtime.bestSpeedSeen, runtime.state.speedBytesPerSec)
      if (now - runtime.speedSampledAt >= 1000) {
        runtime.speedSampledAt = now
        sampleSpeeds(runtime.state)
        this.scheduleUpdate(runtime)
      }
      runtime.transfer.tick(now)
    }
    // The last blocks are in, or the run was stopped: its streams wind down.
    runtime.stop.abort()
    await Promise.all(runtime.transfer.running())
    // However it ended — paused, failed, cancelled, done — nothing is moving now.
    clearSpeeds(runtime.state)

    if (runtime.state.status !== 'downloading') {
      // Paused, errored, or cancelled — nothing left to do right now. An error keeps what it has
      // unless it can't be resumed (see failDownload); cancel() discards it.
      if (runtime.state.status === 'error') {
        this.scheduleAutoRetry(runtime)
        this.pushUpdate(runtime)
        if (runtime.state.resumable === false) await runtime.file.discard()
      }
      return
    }

    runtime.publishing = true
    try {
      if (unitsOf(runtime).some((unit) => !isDone(unit))) {
        throw new Error('Download is incomplete — refusing to publish the file')
      }
      await this.persistNow(runtime)
      const publishedPath = await runtime.file.publish(
        runtime.state.destinationPath,
        runtime.state.totalBytes,
        async (candidate) => {
          runtime.publicationPath = candidate
          const partial = await stat(runtime.file.path)
          runtime.publicationIdentity = { dev: partial.dev, ino: partial.ino }
          await this.persistNow(runtime, true)
        }
      )
      runtime.state.destinationPath = publishedPath
      runtime.state.fileName = basename(publishedPath)
      runtime.state.status = 'completed'
      this.keepAwake()
      runtime.state.retryAttempt = undefined
      runtime.state.completedAt = Date.now()
      log.info('download', `complete ${runtime.state.fileName}`, { id: runtime.state.id })
      // Done before it held a speed for long: the best it showed.
      if (runtime.bestSpeedSeen > 0) runtime.state.peakSpeedBytesPerSec ??= runtime.bestSpeedSeen
      runtime.state.bytesDownloaded =
        runtime.state.totalBytes -
          (runtime.state.kind === 'torrent' ? runtime.state.skippedBytes : 0) ||
        runtime.state.bytesDownloaded
      await this.persistNow(runtime)
      await runtime.file.discardLeftover().catch(() => {})
      this.notify(
        'completed',
        t('Download complete'),
        t('{name} has finished downloading.', { name: runtime.state.fileName })
      )
      this.openWhenDone(runtime)
    } catch (error) {
      runtime.state.status = 'error'
      runtime.state.error = error instanceof Error ? error.message : String(error)
      this.keepAwake()
      log.error('download', `error ${runtime.state.fileName}: ${runtime.state.error}`)
      this.notify(
        'failed',
        t('Download failed'),
        `${runtime.state.fileName}: ${describeError(runtime.state.error)}`
      )
    }
    runtime.publishing = false

    this.pushUpdate(runtime)
    if (runtime.state.status === 'completed') {
      await this.verifyChecksum(runtime)
      await this.moveToHistory(runtime)
      this.completedSinceIdle++
      this.scheduleIdleCheck()
    }
  }

  /** What the schedule asks now (see shared/schedule.ts). Closed: what is running is paused, and
   * nothing starts until it opens. Open: what the closing paused resumes. `cap` limits the speed. */
  applySchedule(allow: boolean, cap: number | null): void {
    this.limits.setScheduleCap(cap)
    if (allow === this.scheduleAllows) return
    this.scheduleAllows = allow
    log.info('app', allow ? 'schedule: downloads may run' : 'schedule: downloads held')
    for (const [id, runtime] of this.runtimes) {
      if (!allow && runtime.state.status === 'downloading') {
        this.pause(id).catch((error: unknown) =>
          logBackgroundFailure('pausing for the schedule', error)
        )
        // Paused straight away, unless it was already publishing its finished file.
        if (this.statusOf(runtime) === 'paused') runtime.pausedBySchedule = true
      } else if (allow && runtime.pausedBySchedule) {
        if (runtime.state.status === 'paused') this.resume(id)
        runtime.pausedBySchedule = undefined
      }
    }
    this.pump()
  }

  private scheduleAllows = true

  /** A download's status as it is now: read through a call, so a check made after something that changed it is not narrowed away. */
  private statusOf(runtime: DownloadRuntime): DownloadStatus {
    return runtime.state.status
  }

  /** Told, once, when the last running or waiting download has finished: how many completed since
   * the downloads were last all idle. Set by the IPC layer; only fires while Settings asks for it. */
  onQueueFinished: ((completed: number) => void) | null = null
  /** Whether something outside the manager still has files to start (an auto group's waiting ones). */
  hasPendingWork: (() => boolean) | null = null
  private completedSinceIdle = 0
  private idleTimer: NodeJS.Timeout | undefined

  /** A moment after a download ends, looks at whether anything is left: the next of a group, or a
   * queued file, would start in that moment, and that is not the end. */
  private scheduleIdleCheck(): void {
    clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      if (this.suspending) return
      const busy =
        [...this.runtimes.values()].some(
          (runtime) => runtime.state.status === 'downloading' || runtime.state.status === 'queued'
        ) || this.hasPendingWork?.()
      if (busy) return
      const completed = this.completedSinceIdle
      this.completedSinceIdle = 0
      if (completed > 0 && this.prefs.askWhenFinished) this.onQueueFinished?.(completed)
    }, IDLE_CHECK_MS)
  }

  /** The per-download choice made when it was added: open the file, or show it in its folder. */
  private openWhenDone(runtime: DownloadRuntime): void {
    const { onComplete } = runtime.requestPayload
    const path = runtime.state.destinationPath
    if (onComplete === 'open') void shell.openPath(path)
    else if (onComplete === 'folder') shell.showItemInFolder(path)
  }

  /** Reads the finished file and compares it with the hash the download was started with. A mismatch
   * leaves the file where it is and says so: it is the user's to keep or delete. */
  private async verifyChecksum(runtime: DownloadRuntime): Promise<void> {
    const expected = runtime.requestPayload.checksum
    if (runtime.kind !== 'http' || !expected) return
    const { state } = runtime
    state.checksum = { algo: expected.algo, expected: expected.value, status: 'verifying' }
    this.pushUpdate(runtime)
    try {
      const actual = await hashFile(state.destinationPath, expected.algo)
      state.checksum = {
        algo: expected.algo,
        expected: expected.value,
        actual,
        status: actual === expected.value ? 'verified' : 'mismatch'
      }
    } catch (error) {
      log.warn('download', `could not verify ${state.fileName}`, error)
      state.checksum = { algo: expected.algo, expected: expected.value, status: 'unreadable' }
    }
    log.info('download', `checksum ${state.checksum.status} ${state.fileName}`, { id: state.id })
    if (state.checksum.status === 'mismatch') {
      this.notify(
        'failed',
        t('Checksum does not match'),
        t('{name} is not the file it should be. Download it again.', { name: state.fileName })
      )
    }
    this.pushUpdate(runtime)
  }

  /** A download that failed for a reason a later try may fix (the network, a busy server) is
   * tried again by itself, a little later each time, and the window shows when. What it has
   * downloaded is kept all along. A refused link or a full disk is the user's to deal with. */
  private scheduleAutoRetry(runtime: DownloadRuntime): void {
    const { state } = runtime
    const override = app.isPackaged ? undefined : process.env['LIGHTNING_E2E_AUTO_RETRY_MS']
    if (override === '0' || runtime.retryTimer || runtime.kind !== 'http') return
    if (state.resumable === false || !isTransientFailure(state.error)) return
    const attempt = (state.retryAttempt ?? 0) + 1
    if (attempt > AUTO_RETRY_ATTEMPTS) return
    const wait = override ? Number(override) : autoRetryDelaySeconds(attempt) * 1000
    state.retryAttempt = attempt
    state.retryAt = Date.now() + wait
    log.info('download', `retry ${attempt} of ${state.fileName} in ${Math.round(wait / 1000)} s`, {
      id: state.id
    })
    runtime.retryTimer = setTimeout(() => {
      runtime.retryTimer = undefined
      if (runtime.state.status === 'error' && !runtime.cancelPromise && !this.suspending) {
        this.resumeAfterVerifying(runtime, false).catch((error: unknown) =>
          logBackgroundFailure(`retrying ${runtime.state.fileName}`, error)
        )
      }
    }, wait)
  }

  private clearRetry(runtime: DownloadRuntime): void {
    clearTimeout(runtime.retryTimer)
    runtime.retryTimer = undefined
    runtime.state.retryAt = undefined
  }

  /** Stops the current run: every stream, and the run's own wait. */
  private stopRun(runtime: DownloadRuntime): void {
    runtime.stop.abort()
    runtime.transfer.abort()
  }

  /** Ends the download in an error. What it has downloaded stays for a resume, unless
   * `discard`: bytes that are no use any more. */
  private failDownload(runtime: DownloadRuntime, message: string, discard = false): void {
    if (runtime.state.status !== 'downloading') return
    runtime.state.status = 'error'
    runtime.state.error = message
    this.keepAwake()
    log.error('download', `error ${runtime.state.fileName}: ${message}`)
    runtime.state.resumable = !discard
    this.notify(
      'failed',
      t('Download failed'),
      `${runtime.state.fileName}: ${describeError(message)}`
    )
    this.stopRun(runtime)
  }

  /** The server keeps refusing requests over this network: it stops being used until the user
   * switches it off and on, it reconnects, or the download is resumed. */
  private failNetwork(runtime: DownloadRuntime, network: DownloadNetwork, message: string): void {
    network.status = 'failed'
    network.error = message
    this.reconcile(runtime)
  }

  /** With "Use VPN for downloads" off, a download doesn't use VPN tunnels: they are switched
   * off, and a real network is switched on if that leaves none. When a VPN is all there is, it
   * stays (see selectableNetworks). */
  private dropVpn(networks: DownloadNetwork[]): void {
    if (this.networks.useVpn || !networks.some((n) => n.kind === 'vpn' && n.enabled)) return
    const real = networks.find(
      (network) => network.kind !== 'vpn' && (network.enabled || this.networks.find(network.id))
    )
    if (!real) return
    real.enabled = true
    for (const network of networks) if (network.kind === 'vpn') network.enabled = false
  }

  /** A download started where it was and resumed somewhere else (a USB cable left behind, the
   * office Wi-Fi) has only networks that are not there: it would sit waiting for ever. After a few
   * seconds of that it switches on the real networks that are connected, and says so. Not for a
   * download an Auto group runs: its planner decides its networks. */
  private useWhatIsThere(runtime: DownloadRuntime): void {
    const { state } = runtime
    if (this.networks.current === null || runtime.requestPayload.groupLane) return
    if (state.status !== 'downloading' && state.status !== 'queued') return
    const enabled = state.networks.filter((network) => network.enabled)
    if (enabled.length === 0 || enabled.some((network) => this.networks.find(network.id))) {
      runtime.noNetworkSince = undefined
      return
    }
    const now = Date.now()
    runtime.noNetworkSince ??= now
    if (now - runtime.noNetworkSince < NO_NETWORK_GRACE_MS) return
    const there = this.networks
      .selectable()
      .filter((iface) => iface.kind !== 'vpn')
      .map((iface) => iface.id)
    const usable = state.networks.filter((network) => there.includes(network.id))
    if (usable.length === 0) return
    for (const network of usable) network.enabled = true
    runtime.noNetworkSince = undefined
    log.info(
      'download',
      `${enabled.map((n) => n.id).join(', ')} not connected, so ${usable.map((n) => n.id).join(', ')} switched on for ${state.fileName}`
    )
  }

  /**
   * Brings the download's networks up to date with the computer's, and each network's streams in
   * line with what it can do now. Runs every tick and whenever something changes — a network
   * came or went, the user switched one, one stopped getting through — and is safe to run any
   * time.
   *
   * Networks: every one on the computer is listed; one that turns up mid-download starts off,
   * for the user to switch on. A network the download never used is dropped once it goes.
   *
   * Streams, while the download runs, are the transfer's (see HttpTransfer.reconcile).
   */
  private reconcile(runtime: DownloadRuntime): void {
    const { state } = runtime
    const present = this.networks.current
    // Until the monitor has looked, nothing is known to be gone.
    const known = present !== null
    if (known) {
      if (state.kind === 'http') {
        state.networks = state.networks.filter(
          (network) =>
            network.enabled ||
            network.bytesDownloaded > 0 ||
            present.some((iface) => iface.id === network.id) ||
            state.streams.some((stream) => stream.interfaceId === network.id)
        )
      } else {
        state.networks = state.networks.filter(
          (network) =>
            network.enabled ||
            network.bytesDownloaded > 0 ||
            network.bytesUploaded > 0 ||
            present.some((iface) => iface.id === network.id) ||
            state.peers.some((peer) => peer.interfaceId === network.id)
        )
      }
      for (const iface of present) {
        if (!state.networks.some((network) => network.id === iface.id)) {
          if (state.kind === 'http') state.networks.push(newHttpNetwork(iface, false))
          else state.networks.push(newTorrentNetwork(iface, false))
        }
      }
    }

    for (const network of state.networks) {
      const iface = this.networks.find(network.id)
      if (iface) {
        network.label = iface.displayName
        network.kind = iface.kind
      }
    }
    this.dropVpn(state.networks)
    this.useWhatIsThere(runtime)
    for (const network of state.networks) {
      const iface = this.networks.find(network.id)
      const status: NetworkStatus = !network.enabled
        ? 'off'
        : !iface && known
          ? 'offline'
          : this.limits.limitReached(network.id)
            ? 'limit'
            : network.status === 'off' || network.status === 'offline' || network.status === 'limit'
              ? 'on'
              : network.status
      if (status !== network.status) {
        network.status = status
        network.error = undefined
      }
    }
    if (state.status !== 'downloading' || runtime.stop.signal.aborted) return

    const enabled = state.networks.filter((network) => network.enabled)
    if (enabled.length > 0 && enabled.every((network) => network.status === 'failed')) {
      this.failDownload(runtime, enabled[0].error ?? 'No network could reach the server')
      return
    }

    runtime.transfer.reconcile()
  }

  private notify(kind: 'added' | 'completed' | 'failed', title: string, body: string): void {
    const allowed =
      kind === 'added'
        ? this.prefs.notifyAdded
        : kind === 'completed'
          ? this.prefs.notifyCompleted
          : this.prefs.notifyFailed
    if (!allowed || testKnobs.userDataDir || !Notification.isSupported()) return
    if (this.prefs.notifyWhenInactive && this.getWindow()?.isFocused()) return
    try {
      const notification = new Notification({ title, body, silent: true })
      notification.on('click', () => {
        const window = this.getWindow()
        if (window && !window.isDestroyed()) {
          if (window.isMinimized()) window.restore()
          window.show()
          window.focus()
        }
      })
      notification.show()
    } catch {
      // Best-effort notification
    }
  }

  private clearScheduledUpdate(runtime: DownloadRuntime): void {
    if (runtime.updateTimer) {
      clearTimeout(runtime.updateTimer)
      runtime.updateTimer = undefined
    }
    runtime.pushScheduled = false
  }

  private scheduleUpdate(runtime: DownloadRuntime): void {
    if (this.suspending || runtime.removed || runtime.pushScheduled) return
    runtime.pushScheduled = true
    const window = this.getWindow()
    const delay =
      testKnobs.uiUpdateMs ||
      (window && !window.isDestroyed()
        ? uiUpdateDelay({
            visible: window.isVisible(),
            minimized: window.isMinimized(),
            focused: window.isFocused()
          })
        : UI_UPDATE_HIDDEN_MS)
    runtime.updateTimer = setTimeout(() => {
      runtime.updateTimer = undefined
      runtime.pushScheduled = false
      this.pushUpdate(runtime)
    }, delay)
  }

  private pushUpdate(runtime: DownloadRuntime, persist = true): void {
    this.clearScheduledUpdate(runtime)
    // A removed download can still be winding down (workers finishing, cleanup). Its updates
    // would put it back on screen after the renderer has already moved on.
    if (this.runtimes.get(runtime.state.id) !== runtime) return
    if (persist) this.schedulePersistence(runtime)
    const window = this.getWindow()
    if (!window || window.isDestroyed()) return
    if (runtime.state.status === 'paused' || runtime.state.status === 'cancelled') {
      clearSpeeds(runtime.state)
    }
    window.webContents.send(IpcChannels.downloadUpdated, this.takeUpdate(runtime))
  }

  /** What the window hasn't been sent yet: the download's state, and the work units that moved. */
  private takeUpdate(runtime: DownloadRuntime): DownloadUpdate {
    if (runtime.kind === 'http') {
      const changed = this.changedUnits(runtime, runtime.blocks)
      const { blocks: omittedBlocks, ...state } = runtime.state
      void omittedBlocks
      return { seq: ++runtime.sentUpdates, state, blocks: changed }
    }
    const changed = this.changedUnits(runtime, runtime.pieces)
    const { pieces: omittedPieces, ...state } = runtime.state
    void omittedPieces
    return { seq: ++runtime.sentUpdates, state, pieces: changed }
  }

  private changedUnits<T extends DownloadUnitState>(runtime: DownloadRuntime, units: T[]): T[] {
    const sent = runtime.sentUnits
    const changed: T[] = []
    for (const unit of units) {
      const last = sent[unit.index]
      if (
        last?.status === unit.status &&
        last.interfaceId === unit.interfaceId &&
        last.bytesDownloaded === unit.bytesDownloaded &&
        last.provisionalBytes === (unit.kind === 'torrent' ? unit.provisionalBytes : undefined)
      ) {
        continue
      }
      sent[unit.index] = {
        status: unit.status,
        interfaceId: unit.interfaceId,
        bytesDownloaded: unit.bytesDownloaded,
        provisionalBytes: unit.kind === 'torrent' ? unit.provisionalBytes : undefined
      }
      changed.push(unit)
    }
    return changed
  }

  private schedulePersistence(runtime: DownloadRuntime): void {
    if (this.suspending || runtime.removed || runtime.persistenceTimer || runtime.checkpointQueued)
      return
    runtime.persistenceTimer = setTimeout(() => {
      runtime.persistenceTimer = undefined
      // One running and one waiting at most, however slow the disk: the waiting one takes the
      // state when its turn comes, so nothing scheduled meanwhile is lost.
      runtime.checkpointQueued = true
      void this.persistNow(runtime, false, true)
    }, CHECKPOINT_INTERVAL_MS)
  }

  private persistNow(
    runtime: DownloadRuntime,
    required = false,
    routineCheckpoint = false
  ): Promise<void> {
    if (runtime.removed) return runtime.persistenceChain
    if (runtime.persistenceTimer) {
      clearTimeout(runtime.persistenceTimer)
      runtime.persistenceTimer = undefined
    }

    const operation = runtime.persistenceChain
      .catch(() => {})
      .then(async () => {
        // An explicit save can run ahead of a queued routine checkpoint. Only that
        // checkpoint owns the flag; other saves must leave its place reserved.
        if (routineCheckpoint) runtime.checkpointQueued = false
        if (runtime.removed) return
        const dir = this.downloadDir(runtime.state.id)
        const path = this.manifestPath(runtime.state.id)
        const temporaryPath = `${path}.tmp`
        let state: PersistedState
        if (runtime.kind === 'http') {
          const { blocks: omittedBlocks, streams: omittedStreams, ...rest } = runtime.state
          void omittedBlocks
          void omittedStreams
          state = rest
        } else {
          const { pieces: omittedPieces, peers: omittedPeers, ...rest } = runtime.state
          void omittedPieces
          void omittedPeers
          state = rest
        }
        const persisted: PersistedDownload = {
          version: 7,
          savedAt: Date.now(),
          state,
          ...saveBlocks(unitsOf(runtime)),
          partialPath: runtime.file.path,
          publicationPath: runtime.publicationPath,
          publicationIdentity: runtime.publicationIdentity,
          requestPayload: sealRequest(runtime.requestPayload)
        }
        const serialized = JSON.stringify(persisted)
        if (runtime.state.status === 'downloading' || runtime.state.status === 'paused') {
          await runtime.file.sync()
        }
        await ensureDirectory(dir)
        // Flushed before it takes the manifest's place: see writeDurably.
        await writeDurably(temporaryPath, serialized)
        await renameWithRetry(temporaryPath, path)
      })
    runtime.persistenceChain = operation.catch(() => {
      // Routine progress checkpoints are best-effort. Publication intent is required.
    })
    return required ? operation : runtime.persistenceChain
  }

  private async removePersistedDownload(
    runtime: DownloadRuntime,
    discardPartial = true
  ): Promise<void> {
    runtime.removed = true
    this.clearScheduledUpdate(runtime)
    if (runtime.persistenceTimer) clearTimeout(runtime.persistenceTimer)
    await runtime.persistenceChain.catch(() => {})
    // A finished download is the user's now: only what's left of it goes.
    if (discardPartial) {
      const file = runtime.file
      await (runtime.state.status === 'completed' ? file.discardLeftover() : file.discard()).catch(
        () => {}
      )
    }
    await rm(this.downloadDir(runtime.state.id), { recursive: true, force: true })
  }
}
