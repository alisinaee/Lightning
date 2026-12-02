import { readFile, statfs } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { app, dialog, net, safeStorage, shell, type BrowserWindow } from 'electron'
import { t } from '../../shared/i18n'
import { IpcChannels } from '../../shared/ipc-channels'
import {
  DEFAULT_SPOTIFY_OPTIONS,
  type SpotifyCollectionMeta,
  type SpotifyJobSummary,
  type SpotifyMetaErrorCode,
  SPOTIFY_MP3_BITRATES,
  SPOTIFY_QUALITY_RULES,
  type SpotifyMp3Bitrate,
  type SpotifyQualityRule,
  type SpotifyOptions,
  type SpotifyJobContainer,
  type SpotifyProbeProgress,
  type SpotifyProbeResult,
  type SpotifyTrackPatch,
  type SpotifyTrackState
} from '../../shared/spotify'
import { getDefaultDownloadsDir } from '../download/paths'
import { reportSpotify } from '../externalActivity'
import { loadSettings, prefsOf } from '../settings'
import { log } from '../logger'
import {
  collectionHead,
  fetchCollection,
  ProbeRegistry,
  SpotifyMetaError
} from '../spotify/metadata'
import { createSpotifyFetch, getBytes } from '../spotify/http'
import { coverFile } from '../spotify/covers'
import { resolveRef } from '../spotify/refs'
import { createSpotifyOptionsStore } from '../spotify/options'
import { createLibrary } from '../spotify/library'
import { findExisting } from '../spotify/existing'
import { startFromBrowser, type BrowserStartResult } from '../spotify/fromBrowser'
import { testSource } from '../spotify/sourceTest'
import { createSignInAssist } from '../spotify/signInAssist'
import { freshSignInBroker } from '../youtube/signInBroker'
import { jobDir } from '../spotify/paths'
import { createLocalLibrary } from '../spotify/localLibrary'
import { createLibraryProvider } from '../spotify/providers/library'
import { createServerProvider, testServer } from '../spotify/providers/server'
import { createToolProvider, parseToolPreset } from '../spotify/providers/tool'
import { createSoundcloudProvider } from '../spotify/providers/soundcloud'
import { createYoutubeProvider } from '../spotify/providers/youtube'
import { createTrackSearch } from '../spotify/trackSearch'
import { SpotifyJobManager } from '../spotify/jobs'
import {
  ffmpegExecutable,
  getYoutubeStatus,
  peekYoutubeStatus,
  proxyArg,
  runYtDlp,
  spawnYtDlp
} from '../youtube/binary'
import { loadYoutubeOptions, onYoutubeOptionsSaved } from '../youtube/options'
import { signInArgs } from '../youtube/cookies'
import { createJobThrottler, handle, sendToWindow, showAppNotification } from './ipcHelpers'

const PROGRESS_EVERY_MS = 150
const PATCH_EVERY_MS = 250
const ENGINE_CHECK_MS = 15_000
const MAX_IDS = 5000
const MAX_INDEXES = 100_000
const MAX_URL = 8192
const MAX_PATH = 4096
const MAX_SECRET = 4096
const KEY_TEST_TIMEOUT_MS = 15_000

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 200

function ids(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_IDS || !value.every(isId)) {
    throw new Error('Invalid job list.')
  }
  return value
}

/** A web link yt-dlp can be given for one track: http(s), a host, no spaces, not a local address. */
export function isOwnSourceUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2000) return false
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return false
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
  const host = url.hostname.toLowerCase()
  if (
    !host.includes('.') ||
    host === 'localhost' ||
    /^[\d.]+$/.test(host) ||
    host.startsWith('[')
  ) {
    return false
  }
  return true
}

function indexes(value: unknown): number[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_INDEXES ||
    !value.every((entry) => Number.isInteger(entry) && entry >= 0)
  ) {
    throw new Error('Invalid track list.')
  }
  return value
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Free bytes on the disk holding `dir` (or its nearest existing parent); undefined when unknown. */
async function freeBytes(dir: string): Promise<number | undefined> {
  let current = dir
  for (let hops = 0; hops < 32; hops++) {
    try {
      const stats = await statfs(current)
      return Number(stats.bavail) * Number(stats.bsize)
    } catch {
      const parent = dirname(current)
      if (parent === current) return undefined
      current = parent
    }
  }
  return undefined
}

/** An optional absolute folder from the renderer. */
function folderArg(value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined
  if (
    typeof value !== 'string' ||
    value.length > MAX_PATH ||
    value.includes('\0') ||
    !isAbsolute(value)
  ) {
    throw new Error('Invalid folder.')
  }
  return value
}

function metaErrorCode(error: unknown): { code: SpotifyMetaErrorCode; message?: string } {
  if (error instanceof SpotifyMetaError) return { code: error.code, message: error.message }
  return { code: 'network', message: error instanceof Error ? error.message : String(error) }
}

export interface SpotifyHandlers {
  /** The browser extension's "Download now": reads the link and starts a job with the saved options. */
  startFromLink(url: string, trackIds?: string[]): Promise<BrowserStartResult>
  /** Every job (for the extension's activity list). */
  jobList(): SpotifyJobSummary[]
  dispose(): Promise<void>
}

export async function registerSpotifyHandlers(
  getWindow: () => BrowserWindow | null
): Promise<SpotifyHandlers> {
  const dataDir = join(app.getPath('userData'), 'spotify')
  const fetchSpotify = createSpotifyFetch()
  const probes = new ProbeRegistry()
  const options = createSpotifyOptionsStore(dataDir, safeStorage)
  const library = createLibrary(join(dataDir, 'library.json'))
  await library.load().catch((error: unknown) => log.warn('spotify', 'library not read', error))

  // The provider reads these without waiting, so they are kept up to date as options change.
  let current: SpotifyOptions = await options.load().catch(() => DEFAULT_SPOTIFY_OPTIONS)
  const webPlayerBroken = { value: false }
  const apiStatus: { value: 'none' | 'ok' | 'bad-key' } = { value: 'none' }
  let webPlayerSeen = false

  const send = (channel: string, ...args: unknown[]): void =>
    sendToWindow(getWindow(), channel, ...args)

  // The same proxy and sign-in the YouTube section uses (see youtube/jobs.ts). The JavaScript
  // runtime and ffmpeg location are added by spawnYtDlp itself.
  const ytDlpArgs = async (): Promise<string[]> => {
    const args: string[] = []
    const proxy = proxyArg(prefsOf(await loadSettings()))
    if (proxy) args.push('--proxy', proxy)
    args.push(...signInArgs(await loadYoutubeOptions()))
    return args
  }
  // Searches go straight to YouTube's InnerTube endpoint through the same fetch as the other
  // Spotify requests (net.fetch, so the app's proxy applies); yt-dlp is only the last fallback.
  const search = createTrackSearch({
    fetch: fetchSpotify,
    run: runYtDlp,
    baseArgs: ytDlpArgs,
    strictness: () => current.matchStrictness,
    log: (level, message, data) => log[level]('spotify', message, data)
  })
  const youtubeDeps = {
    run: runYtDlp,
    spawn: (args: string[]) => spawnYtDlp(args),
    baseArgs: ytDlpArgs,
    strictness: () => current.matchStrictness,
    available: async () => (await getYoutubeStatus()).binary,
    search
  }
  const youtube = createYoutubeProvider(youtubeDeps)
  // SoundCloud needs no sign-in, so it gets the proxy only.
  const soundcloud = createSoundcloudProvider({
    run: runYtDlp,
    spawn: (args: string[]) => spawnYtDlp(args),
    baseArgs: async () => {
      const proxy = proxyArg(prefsOf(await loadSettings()))
      return proxy ? ['--proxy', proxy] : []
    },
    strictness: () => current.matchStrictness,
    available: async () => (await getYoutubeStatus()).binary,
    log: (level, message, data) => log[level]('spotify', message, data)
  })

  // Your own server, your own tool and your own music folders (D1: Lightning ships no addresses).
  const serverFetch = (
    url: string,
    init: { headers: Record<string, string>; signal: AbortSignal; redirect: 'manual' }
  ): Promise<Response> => net.fetch(url, init)
  const server = createServerProvider({
    baseUrl: () => current.server.baseUrl,
    key: () => options.getSecret('server').catch(() => undefined),
    fetch: serverFetch,
    log: (level, message, data) => log[level]('spotify', message, data)
  })
  const tool = createToolProvider({
    path: () => current.tool.path,
    args: () => current.tool.args,
    expects: () => current.tool.expects,
    quality: () => (current.hiresMode === '16-44' ? 'lossless' : 'hires'),
    log: (level, message, data) => log[level]('spotify', message, data)
  })
  const localLibrary = createLocalLibrary({
    file: join(dataDir, 'library-index.json'),
    ffmpegPath: () => ffmpegExecutable(),
    log: (message, data) => log.info('spotify', message, data)
  })
  await localLibrary.load().catch((error: unknown) => log.warn('spotify', 'index not read', error))
  const libraryProvider = createLibraryProvider({
    library: localLibrary,
    folders: () => current.libraryFolders
  })

  // Pushes
  const throttler = createJobThrottler<SpotifyJobSummary>({
    getWindow,
    channel: IpcChannels.spotifyJobUpdated,
    onReport: reportSpotify
  })

  const patches = new Map<string, Map<number, SpotifyTrackState>>()
  let patchTimer: NodeJS.Timeout | undefined
  const flushPatches = (): void => {
    if (patchTimer) clearTimeout(patchTimer)
    patchTimer = undefined
    for (const [jobId, states] of patches) {
      const patch: SpotifyTrackPatch = { jobId, states: [...states.values()] }
      send(IpcChannels.spotifyTrackPatch, patch)
    }
    patches.clear()
  }

  // A stale YouTube sign-in is mended by asking the browser extension for a fresh one.
  const signInAssist = createSignInAssist({
    broker: freshSignInBroker,
    releaseHold: (only) => jobs.releaseHold(only),
    manualCookies: async () => (await loadYoutubeOptions()).cookieMode === 'manual',
    push: (event) => send(IpcChannels.spotifySignInChanged, event),
    log: (message, data) => log.info('spotify', message, data)
  })

  const jobs = new SpotifyJobManager({
    dataDir,
    options,
    library,
    providers: [youtube, soundcloud, server, tool, libraryProvider],
    ffmpegPath: () => ffmpegExecutable(),
    log: (message, data) => log.info('spotify', message, data),
    coverFile: (url, signal) => coverFile(url, join(dataDir, 'covers'), signal, getBytes),
    defaultFolder: () => join(getDefaultDownloadsDir(), 'Spotify'),
    freeBytes,
    trash: (path) => shell.trashItem(path),
    onSummary: (job) => throttler.push(job),
    onPatch: (patch) => {
      let states = patches.get(patch.jobId)
      if (!states) patches.set(patch.jobId, (states = new Map()))
      for (const state of patch.states) states.set(state.i, state)
      patchTimer ??= setTimeout(flushPatches, PATCH_EVERY_MS)
    },
    onHold: (hold) => {
      send(IpcChannels.spotifyHoldChanged, hold)
      if (hold === 'youtube-signin') void signInAssist.signInNeeded('hold')
    },
    onRemoved: (id) => {
      patches.delete(id)
      send(IpcChannels.spotifyJobRemoved, id)
    },
    onFinished: (job) => {
      // Tracks still waiting to be sent reach the window before the job's final state.
      flushPatches()
      throttler.flush(job)
      void notifyFinished(job, current.notifyOnFinish, getWindow)
    }
  })
  await jobs.load()
  // The music library is indexed in the background at start; only changed files are read.
  if (current.libraryFolders.length > 0) {
    void localLibrary
      .refresh(current.libraryFolders)
      .catch((error: unknown) => log.warn('spotify', 'library scan failed', error))
  }

  // A hold lifts by itself when its cause is fixed: new YouTube sign-in options, or yt-dlp back.
  const offYoutubeOptions = onYoutubeOptionsSaved(() => jobs.releaseHold('youtube-signin'))
  const engineTimer = setInterval(() => {
    if (jobs.currentHold() !== 'engine') return
    void getYoutubeStatus().then(
      (status) => {
        if (status.binary) jobs.releaseHold('engine')
      },
      () => undefined
    )
  }, ENGINE_CHECK_MS)

  // ---- Reading a link ----

  const apiKey = async (): Promise<{ clientId: string; clientSecret: string } | undefined> => {
    const clientId = current.spotifyApp.clientId
    const clientSecret = await options.getSecret('spotifyApp').catch(() => undefined)
    return clientId && clientSecret ? { clientId, clientSecret } : undefined
  }

  const probeDone = (result: SpotifyProbeResult): void => send(IpcChannels.spotifyProbeDone, result)

  async function runProbe(probeId: string, url: string, signal: AbortSignal): Promise<void> {
    let lastSent = 0
    let loaded = 0
    try {
      const ref = await resolveRef(url, fetchSpotify, signal)
      if (signal.aborted) return
      if (!ref) {
        probes.discard(probeId)
        return probeDone({ probeId, ok: false, code: 'not-found' })
      }
      if ('unsupported' in ref) {
        probes.discard(probeId)
        return probeDone({ probeId, ok: false, code: 'unsupported-kind' })
      }
      const meta: SpotifyCollectionMeta = await fetchCollection(ref, {
        fetch: fetchSpotify,
        apiKey: await apiKey(),
        signal,
        webPlayerBroken,
        apiStatus,
        onPage: (tracks, total, title) => {
          // A source that fails part way is followed by the next one reading from the start.
          loaded = Math.min(loaded + tracks.length, Math.max(total, tracks.length))
          const now = Date.now()
          if (now - lastSent < PROGRESS_EVERY_MS) return
          lastSent = now
          const progress: SpotifyProbeProgress = { probeId, loaded, total, title }
          send(IpcChannels.spotifyProbeProgress, progress)
        }
      })
      if (meta.source === 'webplayer') webPlayerSeen = true
      if (!probes.complete(probeId, meta)) return
      const inLibrary: number[] = []
      meta.tracks.forEach((track, index) => {
        if (track.id && library.lookup(track.id)) inLibrary.push(index)
      })
      probeDone({ probeId, ok: true, head: collectionHead(meta), inLibrary })
    } catch (error) {
      if (signal.aborted) return
      probes.discard(probeId)
      const { code, message } = metaErrorCode(error)
      log.warn('spotify', 'could not read the link', { code, message })
      probeDone({ probeId, ok: false, code, message })
    }
  }

  // The yt-dlp check can take 15 s the first time (it starts the JavaScript runtime), so the
  // answer never waits for it: it is the last known value, and a check runs in the background.
  let statusCheck: Promise<unknown> | undefined
  handle('spotifyStatus', async () => {
    const youtubeStatus = peekYoutubeStatus()
    statusCheck ??= getYoutubeStatus()
      .catch(() => undefined)
      .finally(() => {
        statusCheck = undefined
      })
    return {
      ytDlp: youtubeStatus.binary,
      ffmpeg: youtubeStatus.ffmpeg,
      webplayer: webPlayerBroken.value ? 'broken' : webPlayerSeen ? 'ok' : 'untested',
      api: apiStatus.value,
      hold: jobs.currentHold(),
      signIn: jobs.currentHold() === 'youtube-signin' ? signInAssist.state() : undefined
    }
  })

  handle('spotifyProbe', async (_event, url) => {
    if (typeof url !== 'string' || url.length === 0 || url.length > MAX_URL) {
      throw new Error('Invalid link.')
    }
    const { probeId, signal } = probes.begin()
    void runProbe(probeId, url.trim(), signal)
    return { probeId }
  })
  handle('spotifyProbeCancel', async (_event, probeId) => {
    if (isId(probeId)) probes.cancel(probeId)
  })
  handle('spotifyProbeTracks', async (_event, probeId, from, count) => {
    if (!isId(probeId) || !Number.isInteger(from) || from < 0) throw new Error('Invalid range.')
    if (!Number.isInteger(count) || count < 0 || count > ProbeRegistry.MAX_PAGE) {
      throw new Error('Invalid range.')
    }
    return probes.tracks(probeId, from, count) ?? []
  })

  // ---- Jobs ----

  handle('spotifyStart', async (_event, request) => {
    if (!isObject(request) || !isId(request.probeId)) throw new Error('Invalid request.')
    const meta = probes.get(request.probeId)
    if (!meta) throw new Error(t('That link was read too long ago. Read it again.'))
    let selected: number[] | 'all'
    if (request.selected === 'all') selected = 'all'
    else {
      selected = indexes(request.selected)
      if (selected.some((index) => index >= meta.tracks.length)) {
        throw new Error('Invalid track list.')
      }
    }
    const dir = folderArg(request.dir)
    let container: SpotifyJobContainer | undefined
    if (request.container !== undefined) {
      if (!['auto', 'm4a', 'mp3', 'flac', 'alac'].includes(request.container)) {
        throw new Error('Invalid format.')
      }
      container = request.container
    }
    let qualityRule: SpotifyQualityRule | undefined
    if (request.qualityRule !== undefined) {
      if (!SPOTIFY_QUALITY_RULES.includes(request.qualityRule)) throw new Error('Invalid quality.')
      qualityRule = request.qualityRule
    }
    let mp3Bitrate: SpotifyMp3Bitrate | undefined
    if (request.mp3Bitrate !== undefined) {
      if (!SPOTIFY_MP3_BITRATES.includes(request.mp3Bitrate as SpotifyMp3Bitrate)) {
        throw new Error('Invalid quality.')
      }
      mp3Bitrate = request.mp3Bitrate as SpotifyMp3Bitrate
    }
    const started = await jobs.start(meta, selected, dir, { container, mp3Bitrate, qualityRule })
    probes.discard(request.probeId)
    return started
  })
  handle('spotifyCheckExisting', async (_event, probeId, dir) => {
    if (!isId(probeId)) throw new Error('Invalid request.')
    const meta = probes.get(probeId)
    if (!meta) throw new Error(t('That link was read too long ago. Read it again.'))
    const base = folderArg(dir) || current.folder || join(getDefaultDownloadsDir(), 'Spotify')
    const target = jobDir(base, meta.title, current.folderPerCollection, meta.ref.kind === 'track')
    return findExisting({
      tracks: meta.tracks,
      dir: target,
      namePattern: current.namePattern,
      lookup: (id) => library.lookup(id)
    })
  })
  handle('spotifyTestSource', async (_event, probeId, index) => {
    if (!isId(probeId) || (index !== undefined && (!Number.isInteger(index) || index < 0))) {
      throw new Error('Invalid request.')
    }
    const meta = probes.get(probeId)
    if (!meta) throw new Error(t('That link was read too long ago. Read it again.'))
    const result = await testSource(
      {
        ...youtubeDeps,
        log: (level, message, data) => log[level]('spotify', message, data)
      },
      meta.tracks,
      index
    )
    if (result.ok) signInAssist.signInWorks()
    else if (result.problem === 'signin') result.signIn = await signInAssist.signInNeeded('test')
    return result
  })
  handle('spotifyListJobs', async () => jobs.list())
  handle('spotifyWatchJob', async (_event, jobId) => {
    if (jobId !== null && !isId(jobId)) throw new Error('Invalid job.')
    // What was waiting for the previous job is not for this one.
    flushPatches()
    return jobs.watch(jobId)
  })
  handle('spotifyPause', async (_event, jobIds) => jobs.pause(ids(jobIds)))
  handle('spotifyResume', async (_event, jobIds) => jobs.resume(ids(jobIds)))
  handle('spotifyCancel', async (_event, jobIds) => jobs.cancel(ids(jobIds)))
  handle('spotifyRetry', async (_event, jobId, retryIndexes, rule) => {
    if (!isId(jobId)) throw new Error('Invalid job.')
    if (rule !== undefined && !SPOTIFY_QUALITY_RULES.includes(rule))
      throw new Error('Invalid quality.')
    jobs.retry(jobId, retryIndexes === undefined ? undefined : indexes(retryIndexes), rule)
  })
  handle('spotifySetSource', async (_event, jobId, index, url) => {
    if (!isId(jobId)) throw new Error('Invalid job.')
    if (!Number.isInteger(index) || index < 0) throw new Error('Invalid track.')
    if (url !== null && !isOwnSourceUrl(url)) throw new Error('Invalid link.')
    return jobs.setSource(jobId, index, url === null ? null : url.trim())
  })
  handle('spotifyRemove', async (_event, jobIds, removeOptions) => {
    const list = ids(jobIds)
    const trashFiles = isObject(removeOptions) && removeOptions.trashFiles === true
    await jobs.remove(list, { trashFiles })
  })
  handle('spotifyReveal', async (_event, jobId, index) => {
    if (!isId(jobId) || (index !== undefined && (!Number.isInteger(index) || index < 0))) {
      return false
    }
    const path = jobs.filePath(jobId, index)
    if (!path) return false
    if (index === undefined) return (await shell.openPath(path)) === ''
    shell.showItemInFolder(path)
    return true
  })
  handle('spotifyOpen', async (_event, jobId, index) => {
    if (!isId(jobId) || !Number.isInteger(index) || index < 0) return false
    const path = jobs.filePath(jobId, index)
    return path ? (await shell.openPath(path)) === '' : false
  })
  handle('spotifyExportM3u', async (_event, jobId) => (isId(jobId) ? jobs.exportM3u(jobId) : null))
  handle('spotifyReleaseHold', async () => jobs.releaseHold())

  // ---- Options ----

  handle('spotifyGetOptions', async () => (current = await options.load()))
  handle('spotifySetOptions', async (_event, patch) => {
    if (!isObject(patch)) throw new Error('Invalid options.')
    const before = current.libraryFolders.join('\0')
    current = await options.save(patch)
    if (current.libraryFolders.join('\0') !== before) {
      void localLibrary
        .refresh(current.libraryFolders)
        .catch((error: unknown) => log.warn('spotify', 'library scan failed', error))
    }
    return current
  })
  handle('spotifySetSecret', async (_event, which, value) => {
    if (which !== 'spotifyApp' && which !== 'server') throw new Error('Invalid key.')
    if (value !== null && (typeof value !== 'string' || value.length > MAX_SECRET)) {
      throw new Error('Invalid key.')
    }
    const secret = value?.trim() || null
    try {
      if (which === 'spotifyApp' && secret) {
        const failure = await testAppKey(current.spotifyApp.clientId, secret)
        if (failure) return { ok: false, error: failure }
      }
      await options.setSecret(which, secret)
      current = await options.load()
      if (which === 'spotifyApp') apiStatus.value = secret ? 'ok' : 'none'
      return { ok: true }
    } catch (error) {
      log.warn('spotify', 'could not store the key', error)
      return {
        ok: false,
        error: safeStorage.isEncryptionAvailable()
          ? t('The key could not be saved.')
          : t('This computer cannot store keys securely.')
      }
    }
  })
  handle('spotifyChooseFolder', async (_event, defaultPath) => {
    const window = getWindow()
    if (!window) return null
    const result = await dialog.showOpenDialog(window, {
      defaultPath: typeof defaultPath === 'string' ? defaultPath : undefined,
      properties: ['openDirectory', 'createDirectory']
    })
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
  })
  handle('spotifyPickTool', async () => {
    const window = getWindow()
    if (!window) return null
    const result = await dialog.showOpenDialog(window, { properties: ['openFile'] })
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
  })

  handle('spotifyTestServer', async () => {
    current = await options.load()
    return testServer({
      fetch: serverFetch,
      baseUrl: current.server.baseUrl,
      key: await options.getSecret('server').catch(() => undefined)
    })
  })
  handle('spotifyImportPreset', async () => {
    const window = getWindow()
    if (!window) return null
    const result = await dialog.showOpenDialog(window, {
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (result.canceled || result.filePaths.length === 0) return null
    try {
      const raw = await readFile(result.filePaths[0], 'utf-8')
      if (raw.length > 64 * 1024) throw new Error('large')
      const preset = parseToolPreset(JSON.parse(raw))
      return preset
        ? { ok: true as const, preset }
        : { ok: false as const, error: t('This is not a tool preset.') }
    } catch {
      return { ok: false as const, error: t('This file could not be read as a tool preset.') }
    }
  })
  handle('spotifyLibraryStatus', async () => ({
    indexed: localLibrary.count(),
    scanning: localLibrary.scanning()
  }))
  handle('spotifyLibraryScan', async () => {
    current = await options.load()
    await localLibrary
      .refresh(current.libraryFolders)
      .catch((error: unknown) => log.warn('spotify', 'library scan failed', error))
    return { indexed: localLibrary.count(), scanning: localLibrary.scanning() }
  })

  /** Asks Spotify for a client-credentials token. Null when the key works, else why not. */
  async function testAppKey(clientId: string, clientSecret: string): Promise<string | null> {
    if (!clientId) return t('Enter the client ID first.')
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), KEY_TEST_TIMEOUT_MS)
    try {
      const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
      const reply = await fetchSpotify('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: {
          authorization: `Basic ${basic}`,
          'content-type': 'application/x-www-form-urlencoded'
        },
        body: 'grant_type=client_credentials',
        signal: abort.signal
      })
      if (reply.status === 400 || reply.status === 401) {
        return t('Spotify did not accept this client ID and secret.')
      }
      if (reply.status < 200 || reply.status > 299) {
        return t('Spotify could not test the key right now.')
      }
      return null
    } catch {
      return t('Could not reach Spotify to test the key.')
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    startFromLink: (url, trackIds) =>
      startFromBrowser(
        {
          probe: async (link) => {
            const ref = await resolveRef(link, fetchSpotify)
            if (!ref) throw new SpotifyMetaError('not-found', 'Not a Spotify link.')
            if ('unsupported' in ref)
              throw new SpotifyMetaError('unsupported-kind', ref.unsupported)
            return fetchCollection(ref, {
              fetch: fetchSpotify,
              apiKey: await apiKey(),
              webPlayerBroken,
              apiStatus
            })
          },
          dedupe: async () => (current = await options.load()).dedupe,
          existing: (meta) => {
            const base = current.folder || join(getDefaultDownloadsDir(), 'Spotify')
            const target = jobDir(
              base,
              meta.title,
              current.folderPerCollection,
              meta.ref.kind === 'track'
            )
            return findExisting({
              tracks: meta.tracks,
              dir: target,
              namePattern: current.namePattern,
              lookup: (id) => library.lookup(id)
            })
          },
          start: (meta, selected) => jobs.start(meta, selected)
        },
        url,
        trackIds
      ),
    jobList: () => jobs.list(),
    async dispose() {
      clearInterval(engineTimer)
      offYoutubeOptions()
      signInAssist.dispose()
      if (patchTimer) clearTimeout(patchTimer)
      throttler.dispose()
      await jobs.suspendAll()
      await library.flush().catch(() => undefined)
    }
  }
}

async function notifyFinished(
  job: SpotifyJobSummary,
  enabled: boolean,
  getWindow: () => BrowserWindow | null
): Promise<void> {
  if (!enabled) return
  if (job.status !== 'completed' && job.status !== 'error') return
  const failed = job.status === 'error' || job.counts.failed > 0
  const title = failed ? t('Spotify download failed') : t('Spotify download finished')
  const body = failed
    ? job.error || job.title || t('The download could not be completed.')
    : `${job.title} · ${job.counts.done}/${job.total}`
  await showAppNotification({ getWindow, kind: failed ? 'error' : 'completed', title, body })
}
