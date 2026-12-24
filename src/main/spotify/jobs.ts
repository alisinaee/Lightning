// Spotify job manager. Electron-free: everything it touches is injected, so the tests run it in
// plain Node. One job per collection; the unit of work is the track. See the plan, 2.3 and 3.

import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  access,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile
} from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import {
  DEFAULT_SPOTIFY_OPTIONS,
  canonicalSpotifyUrl,
  emptyCounts,
  type SpotifyCollectionHead,
  type SpotifyCollectionMeta,
  type SpotifyCounts,
  type SpotifyHold,
  type SpotifyJobContainer,
  type SpotifyJobStatus,
  type SpotifyJobSummary,
  type SpotifyMp3Bitrate,
  type SpotifyOptions,
  type SpotifyProviderId,
  type SpotifyQualityRule,
  type SpotifyTrackMeta,
  type SpotifyTrackPatch,
  type SpotifyTrackState,
  type SpotifyTrackStatus,
  type SpotifyWatchResult
} from '../../shared/spotify'
import { readJson, removeStaleTemps, updateJson } from '../jsonFile'
import type { SpotifyLibrary } from './library'
import type { SpotifyOptionsStore } from './options'
import { assertInside, collectionFolderName, fitWindowsPath, jobDir, trackFileName } from './paths'
import type { AudioProvider, ProviderContext } from './providers/types'
import { isLosslessCapable, isTopQuality, planOutput, qualityRank } from './quality'
import { tagFile } from './tagger'
import { verifyAudio, type AudioInfo } from './verify'

export interface SpotifyJobManagerDeps {
  /** userData/spotify */
  dataDir: string
  options: SpotifyOptionsStore
  library: SpotifyLibrary
  providers: AudioProvider[]
  ffmpegPath: () => string | undefined
  /** One line per source that couldn't give a track its file, for the app log. */
  log?: (message: string, data: Record<string, unknown>) => void
  coverFile: (url: string, signal?: AbortSignal) => Promise<string | null>
  /** Used when options.folder is ''. */
  defaultFolder: () => string
  freeBytes?: (dir: string) => Promise<number | undefined>
  trash: (path: string) => Promise<void>
  onSummary: (job: SpotifyJobSummary) => void
  onPatch: (patch: SpotifyTrackPatch) => void
  onHold: (hold: SpotifyHold | null) => void
  onRemoved: (jobId: string) => void
  onFinished: (job: SpotifyJobSummary) => void
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

const STATE_WRITE_MS = 2000
const JOBS_WRITE_MS = 1000
const PATCH_MS = 250
const SUMMARY_MS = 250
const SPEED_SMOOTH_MS = 3000
const OPTIONS_STALE_MS = 2000
const TRACK_ESTIMATE_BYTES = 4.5 * 1024 * 1024
const FREE_SPACE_MARGIN = 1.2
const MAX_TRIES = 3
const RETRY_WAITS_MS = [2000, 8000, 20000]
const OFFLINE_RELEASE_MS = [30_000, 60_000, 120_000]
const OFFLINE_TRIP = 3
const TMP_MARK = '.lightning-tmp'
const IN_FLIGHT: ReadonlySet<SpotifyTrackStatus> = new Set(['searching', 'downloading', 'tagging'])
const TERMINAL: ReadonlySet<SpotifyTrackStatus> = new Set([
  'done',
  'skipped',
  'no-match',
  'no-lossless',
  'failed'
])
const UNAVAILABLE_TEXT = {
  local: 'Local file',
  episode: 'Podcast episode',
  removed: 'No longer on Spotify',
  region: 'Not available in your region'
} as const

/** What a retried track forgets about its last attempt (its own `rule` is set after). */
const RESET_KEYS = [
  'err',
  'tries',
  'match',
  'file',
  'bytes',
  'q',
  'lossless',
  'bits',
  'rate',
  'fake',
  'note',
  'rule',
  'p',
  'matchOffset',
  'alt'
] as const
const DUP_KEYS = [
  'err',
  'file',
  'q',
  'lossless',
  'bits',
  'rate',
  'fake',
  'note',
  'p',
  'alt'
] as const

type AbortReason = 'hold' | 'pause' | 'cancel' | 'remove' | 'suspend'
type Outcome = 'requeue' | 'done' | 'net-fail' | 'other'

interface StoredMeta {
  head: SpotifyCollectionHead
  tracks: SpotifyTrackMeta[]
  selected: number[]
  /** This job's format; a job saved before it existed has none and follows the options. */
  container?: SpotifyJobFormat['container']
  mp3Bitrate?: SpotifyMp3Bitrate
  qualityRule?: SpotifyQualityRule
}

export interface SpotifyJobFormat {
  container?: SpotifyJobContainer
  mp3Bitrate?: SpotifyMp3Bitrate
  /** Omitted (a job from before the rule existed): the options' rule. */
  qualityRule?: SpotifyQualityRule
}

/** The container a job can ask for, from the options' wider choice ('opus' is 'auto'). */
const jobContainerOf = (container: SpotifyOptions['container']): SpotifyJobContainer =>
  container === 'mp3' || container === 'm4a' || container === 'flac' || container === 'alac'
    ? container
    : 'auto'

/** A verified file kept while the other sources are still being tried ("best"). */
interface Candidate {
  file: string
  info: AudioInfo
  provider: SpotifyProviderId
  match?: string
  /** Another version of the song: seconds longer (+) or shorter (-). */
  offset?: number
}

interface Job {
  summary: SpotifyJobSummary
  tracks: SpotifyTrackMeta[]
  /** One per selected track, in collection order; state.i indexes `tracks`. */
  states: SpotifyTrackState[]
  pos: Map<number, number>
  counts: SpotifyCounts
  bytes: number
  bytesTracks: number
  cursor: number
  multiDisc: boolean
  format: SpotifyJobFormat
  inflight: number
  removed: boolean
  stateDirty: boolean
  lastStateWrite: number
  stateTimer?: ReturnType<typeof setTimeout>
  summaryTimer?: ReturnType<typeof setTimeout>
  speed: number
  speedAt: number
}

interface Worker {
  job: Job
  state: SpotifyTrackState
  ctrl: AbortController
  reason?: AbortReason
  received: number
  promise: Promise<void>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms)
    timer.unref?.()
  })

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException)?.code
const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)
const isDiskFull = (error: unknown): boolean =>
  errorCode(error) === 'ENOSPC' || /ENOSPC|No space left|disk full/i.test(errorText(error))

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** True when the file carries this track's Spotify link in its comment tag (the tagger writes
 * it), so a leftover from a crash can be told from a different track with the same name. */
async function carriesTrackLink(path: string, id: string): Promise<boolean> {
  if (!id) return false
  try {
    const info = await stat(path)
    if (info.size > 200 * 1024 * 1024) return false
    const needle = Buffer.from(`open.spotify.com/track/${id}`)
    return (await readFile(path)).includes(needle)
  } catch {
    return false
  }
}

export class SpotifyJobManager {
  private readonly deps: SpotifyJobManagerDeps
  private readonly jobs = new Map<string, Job>()
  private readonly active = new Set<Worker>()
  private readonly claimed = new Set<string>()
  private readonly disabled = new Set<SpotifyProviderId>()
  private readonly forceDownload = new Set<string>()
  private readonly patchDirty = new Set<SpotifyTrackState>()
  private opts: SpotifyOptions = DEFAULT_SPOTIFY_OPTIONS
  private optsAt = 0
  private optsLoading = false
  private watched: string | null = null
  private patchTimer?: ReturnType<typeof setTimeout>
  private jobsTimer?: ReturnType<typeof setTimeout>
  private holdState: SpotifyHold | null = null
  private holdGen = 0
  private offlineReleases = 0
  private netFails: Array<{ job: Job; state: SpotifyTrackState }> = []
  private suspended = false

  constructor(deps: SpotifyJobManagerDeps) {
    this.deps = deps
  }

  // ---- Time and files ----

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private sleep(ms: number): Promise<void> {
    return (this.deps.sleep ?? defaultSleep)(ms)
  }

  private get jobsFile(): string {
    return join(this.deps.dataDir, 'jobs.json')
  }

  private metaFile(id: string): string {
    return join(this.deps.dataDir, 'collections', `${id}.meta.json`)
  }

  private stateFile(id: string): string {
    return join(this.deps.dataDir, 'collections', `${id}.state.json`)
  }

  /** The job's own format; a job from before formats existed follows the options. */
  private formatOf(job: Job): {
    container: SpotifyJobContainer
    mp3Bitrate: SpotifyMp3Bitrate
    qualityRule: SpotifyQualityRule
  } {
    return {
      container: job.format.container ?? jobContainerOf(this.opts.container),
      mp3Bitrate: job.format.mp3Bitrate ?? this.opts.mp3Bitrate,
      qualityRule: job.format.qualityRule ?? this.opts.qualityRule
    }
  }

  // ---- Options (cached; pump is synchronous) ----

  private async refreshOptions(): Promise<void> {
    try {
      this.opts = await this.deps.options.load()
      this.optsAt = this.now()
    } catch {
      // Keep the last good options.
    }
  }

  private maybeRefreshOptions(): void {
    if (this.optsLoading || this.now() - this.optsAt < OPTIONS_STALE_MS) return
    this.optsLoading = true
    void this.refreshOptions().finally(() => {
      this.optsLoading = false
    })
  }

  // ---- Load and crash recovery ----

  async load(): Promise<void> {
    await this.refreshOptions()
    await this.deps.library.load().catch(() => {})
    await removeStaleTemps(this.deps.dataDir)
    await removeStaleTemps(join(this.deps.dataDir, 'collections'))
    const raw = await readJson(this.jobsFile)
    const list = Array.isArray(raw) ? raw : []
    for (const item of list) {
      if (!isRecord(item) || typeof item.id !== 'string' || this.jobs.has(item.id)) continue
      const job = await this.loadJob(item as unknown as SpotifyJobSummary)
      if (job) this.jobs.set(job.summary.id, job)
    }
    this.scheduleJobsWrite()
    this.pump()
  }

  private async loadJob(saved: SpotifyJobSummary): Promise<Job | null> {
    const meta = (await readJson(this.metaFile(saved.id)).catch(() => undefined)) as
      StoredMeta | undefined
    const summary: SpotifyJobSummary = { ...saved, speed: 0, eta: undefined }
    const unfinished =
      summary.status === 'queued' || summary.status === 'running' || summary.status === 'held'
    if (!meta || !Array.isArray(meta.tracks) || !Array.isArray(meta.selected)) {
      if (unfinished) {
        summary.status = 'error'
        summary.error = 'The collection data is missing.'
      }
      return this.buildJob(summary, [], [])
    }
    const stored = (await readJson(this.stateFile(saved.id)).catch(() => undefined)) as unknown
    let states: SpotifyTrackState[]
    if (Array.isArray(stored) && stored.length === meta.selected.length) {
      states = stored.filter(isRecord) as unknown as SpotifyTrackState[]
    } else {
      states = this.initialStates(meta.tracks, meta.selected)
    }
    if (unfinished) {
      summary.status = 'queued'
      for (const state of states) {
        if (IN_FLIGHT.has(state.s)) state.s = 'queued'
        delete state.pct
        delete state.speed
      }
      await this.deleteTemps(summary.dir)
    }
    return this.buildJob(summary, meta.tracks, states, {
      container: meta.container,
      mp3Bitrate: meta.mp3Bitrate,
      qualityRule: meta.qualityRule
    })
  }

  private buildJob(
    summary: SpotifyJobSummary,
    tracks: SpotifyTrackMeta[],
    states: SpotifyTrackState[],
    format: SpotifyJobFormat = {}
  ): Job {
    const job: Job = {
      summary,
      tracks,
      states,
      pos: new Map(states.map((state, k) => [state.i, k])),
      counts: emptyCounts(),
      bytes: 0,
      bytesTracks: 0,
      cursor: 0,
      multiDisc: tracks.some((t) => (t.discNumber ?? 1) > 1),
      format,
      inflight: 0,
      removed: false,
      stateDirty: false,
      lastStateWrite: 0,
      speed: 0,
      speedAt: 0
    }
    for (const state of states) {
      job.counts[state.s]++
      if (state.bytes) {
        job.bytes += state.bytes
        job.bytesTracks++
      }
    }
    return job
  }

  private async deleteTemps(dir: string): Promise<void> {
    let names: string[]
    try {
      names = await readdir(dir)
    } catch {
      return
    }
    for (const name of names) {
      if (name.includes(TMP_MARK)) await rm(join(dir, name), { recursive: true, force: true })
    }
  }

  // ---- Reads ----

  list(): SpotifyJobSummary[] {
    return [...this.jobs.values()]
      .sort((a, b) => a.summary.createdAt - b.summary.createdAt)
      .map((job) => this.refreshSummary(job))
  }

  watch(jobId: string | null): SpotifyWatchResult | null {
    this.watched = jobId
    this.patchDirty.clear()
    if (jobId === null) return null
    const job = this.jobs.get(jobId)
    if (!job) return null
    return { tracks: job.tracks, states: job.states.map((state) => ({ ...state })) }
  }

  currentHold(): SpotifyHold | null {
    return this.holdState
  }

  filePath(jobId: string, index?: number): string | undefined {
    const job = this.jobs.get(jobId)
    if (!job) return undefined
    if (index === undefined) return job.summary.dir
    const k = job.pos.get(index)
    const file = k === undefined ? undefined : job.states[k].file
    return file ? join(job.summary.dir, file) : undefined
  }

  // ---- Summary maths and change routing ----

  private refreshSummary(job: Job): SpotifyJobSummary {
    const now = this.now()
    const summary = job.summary
    let raw = 0
    let received = 0
    for (const worker of this.active) {
      if (worker.job !== job) continue
      raw += worker.state.speed ?? 0
      received += worker.received
    }
    if (job.inflight === 0) {
      job.speed = 0
    } else {
      const dt = job.speedAt ? Math.max(0, now - job.speedAt) : SPEED_SMOOTH_MS
      const alpha = 1 - Math.exp(-dt / SPEED_SMOOTH_MS)
      job.speed = job.speed + (raw - job.speed) * (job.speedAt ? alpha : 1)
    }
    job.speedAt = now
    summary.counts = { ...job.counts }
    summary.bytes = job.bytes + received
    summary.speed = Math.round(job.speed)
    const remaining =
      job.counts.queued + job.counts.searching + job.counts.downloading + job.counts.tagging
    if (job.bytesTracks > 0 && job.speed > 0 && remaining > 0) {
      summary.eta = Math.round(((job.bytes / job.bytesTracks) * remaining) / job.speed)
    } else {
      summary.eta = undefined
    }
    return { ...summary, counts: { ...summary.counts } }
  }

  /** Queues a summary push (250 ms) and a jobs.json save (1 s). `now` pushes immediately. */
  private touch(job: Job, immediate = false): void {
    this.scheduleJobsWrite()
    if (immediate) {
      if (job.summaryTimer) clearTimeout(job.summaryTimer)
      job.summaryTimer = undefined
      this.deps.onSummary(this.refreshSummary(job))
      return
    }
    if (job.summaryTimer) return
    job.summaryTimer = setTimeout(() => {
      job.summaryTimer = undefined
      if (!job.removed) this.deps.onSummary(this.refreshSummary(job))
    }, SUMMARY_MS)
    job.summaryTimer.unref?.()
  }

  private markPatch(job: Job, state: SpotifyTrackState): void {
    if (this.watched !== job.summary.id) return
    this.patchDirty.add(state)
    if (this.patchTimer) return
    this.patchTimer = setTimeout(() => {
      this.patchTimer = undefined
      const job2 = this.watched ? this.jobs.get(this.watched) : undefined
      const states = [...this.patchDirty].map((s) => ({ ...s }))
      this.patchDirty.clear()
      if (job2 && states.length > 0) this.deps.onPatch({ jobId: job2.summary.id, states })
    }, PATCH_MS)
    this.patchTimer.unref?.()
  }

  private setStatus(job: Job, state: SpotifyTrackState, status: SpotifyTrackStatus): void {
    if (state.s === status) return
    job.counts[state.s]--
    job.counts[status]++
    state.s = status
    if (status === 'queued') {
      const k = job.pos.get(state.i)
      if (k !== undefined) job.cursor = Math.min(job.cursor, k)
    }
    this.markStateDirty(job)
    this.markPatch(job, state)
    this.touch(job)
  }

  private setJobStatus(job: Job, status: SpotifyJobStatus): void {
    if (job.summary.status === status) return
    job.summary.status = status
    this.touch(job, true)
  }

  // ---- Persistence ----

  private markStateDirty(job: Job): void {
    job.stateDirty = true
    if (job.stateTimer) return
    const wait = Math.max(0, STATE_WRITE_MS - (this.now() - job.lastStateWrite))
    job.stateTimer = setTimeout(() => {
      job.stateTimer = undefined
      // A failed write keeps the state dirty: try again later, or the last states are lost.
      void this.flushState(job).catch(() => {
        if (!job.removed) this.markStateDirty(job)
      })
    }, wait)
    job.stateTimer.unref?.()
  }

  private async flushState(job: Job): Promise<void> {
    if (job.stateTimer) clearTimeout(job.stateTimer)
    job.stateTimer = undefined
    if (!job.stateDirty || job.removed) return
    job.stateDirty = false
    job.lastStateWrite = this.now()
    const snapshot = job.states.map((state) => ({ ...state }))
    try {
      await updateJson(this.stateFile(job.summary.id), () => snapshot)
    } catch (error) {
      job.stateDirty = true
      throw error
    }
  }

  private scheduleJobsWrite(): void {
    if (this.jobsTimer) return
    this.jobsTimer = setTimeout(() => {
      this.jobsTimer = undefined
      void this.saveJobs().catch(() => this.scheduleJobsWrite())
    }, JOBS_WRITE_MS)
    this.jobsTimer.unref?.()
  }

  private async saveJobs(): Promise<void> {
    if (this.jobsTimer) clearTimeout(this.jobsTimer)
    this.jobsTimer = undefined
    const summaries = this.list()
    await updateJson(this.jobsFile, () => summaries)
  }

  // ---- Start ----

  async start(
    meta: SpotifyCollectionMeta,
    selected: number[] | 'all',
    dir?: string,
    format: SpotifyJobFormat = {}
  ): Promise<{ jobId: string; warning?: string }> {
    await this.refreshOptions()
    const opts = this.opts
    const base = dir || opts.folder || this.deps.defaultFolder()
    const single = meta.ref.kind === 'track'
    const target = jobDir(base, meta.title, opts.folderPerCollection, single)

    const wanted =
      selected === 'all'
        ? meta.tracks.map((_, i) => i)
        : [...new Set(selected)].filter(
            (i) => Number.isInteger(i) && i >= 0 && i < meta.tracks.length
          )
    wanted.sort((a, b) => a - b)
    if (wanted.length === 0) throw new Error('No tracks are selected.')

    try {
      await mkdir(target, { recursive: true })
      await access(target, constants.W_OK)
    } catch {
      throw new Error(`The folder can't be written to: ${target}`)
    }
    let warning: string | undefined
    const free = await this.deps.freeBytes?.(target).catch(() => undefined)
    const needed = wanted.length * TRACK_ESTIMATE_BYTES
    if (free !== undefined && free < needed * FREE_SPACE_MARGIN) {
      warning = `Only ${Math.floor(free / 1048576)} MB is free, and about ${Math.ceil(
        needed / 1048576
      )} MB may be needed.`
    }

    const id = randomUUID()
    const head: SpotifyCollectionHead = {
      ref: meta.ref,
      title: meta.title,
      owner: meta.owner,
      coverUrl: meta.coverUrl,
      total: meta.total,
      source: meta.source,
      partial: meta.partial,
      read: meta.tracks.length
    }
    const states = this.initialStates(meta.tracks, wanted)
    const summary: SpotifyJobSummary = {
      id,
      ref: meta.ref,
      title: meta.title,
      owner: meta.owner,
      coverUrl: meta.coverUrl,
      dir: target,
      status: this.holdState ? 'held' : 'queued',
      counts: emptyCounts(),
      total: wanted.length,
      bytes: 0,
      speed: 0,
      partial: meta.partial,
      metaSource: meta.source,
      createdAt: this.now()
    }
    const jobFormat: SpotifyJobFormat = {
      container: format.container ?? jobContainerOf(opts.container),
      mp3Bitrate: format.mp3Bitrate ?? opts.mp3Bitrate,
      qualityRule: format.qualityRule ?? opts.qualityRule
    }
    const stored: StoredMeta = { head, tracks: meta.tracks, selected: wanted, ...jobFormat }
    await updateJson(this.metaFile(id), () => stored)
    await updateJson(this.stateFile(id), () => states)
    const job = this.buildJob(summary, meta.tracks, states, jobFormat)
    job.lastStateWrite = this.now()
    this.jobs.set(id, job)
    await this.saveJobs()
    this.touch(job, true)
    this.pump()
    return { jobId: id, warning }
  }

  /** Unavailable tracks are skipped; a track id seen earlier in the selection points at it. */
  private initialStates(tracks: SpotifyTrackMeta[], selected: number[]): SpotifyTrackState[] {
    const first = new Map<string, number>()
    return selected.map((i) => {
      const track = tracks[i]
      if (track.unavailable) {
        return { i, s: 'skipped', err: UNAVAILABLE_TEXT[track.unavailable] }
      }
      const state: SpotifyTrackState = { i, s: 'queued' }
      if (track.id) {
        const earlier = first.get(track.id)
        if (earlier === undefined) first.set(track.id, i)
        else state.dupOf = earlier
      }
      return state
    })
  }

  // ---- Controls ----

  pause(jobIds: string[]): void {
    for (const id of jobIds) {
      const job = this.jobs.get(id)
      if (!job || !this.isOpen(job)) continue
      this.setJobStatus(job, 'paused')
      void this.abortThen(job, 'pause')
    }
  }

  resume(jobIds: string[]): void {
    for (const id of jobIds) {
      const job = this.jobs.get(id)
      if (!job || job.summary.status !== 'paused') continue
      this.setJobStatus(job, this.holdState ? 'held' : 'queued')
    }
    this.pump()
  }

  cancel(jobIds: string[]): void {
    for (const id of jobIds) {
      const job = this.jobs.get(id)
      if (!job || !this.isOpen(job)) continue
      job.summary.finishedAt = this.now()
      this.setJobStatus(job, 'cancelled')
      void this.abortThen(job, 'cancel')
    }
  }

  /**
   * Gives one track a link of the user's own (or takes it away with null) and downloads it again.
   * A finished track is replaced.
   */
  async setSource(jobId: string, index: number, url: string | null): Promise<boolean> {
    const job = this.jobs.get(jobId)
    const state = job?.states.find((s) => s.i === index)
    if (!job || !state || IN_FLIGHT.has(state.s)) return false
    // The file it replaces goes, so the new one takes its name.
    if (state.s === 'done' && state.file && state.dupOf === undefined) {
      await unlink(join(job.summary.dir, state.file)).catch(() => {})
    }
    if (url) state.src = url
    else delete state.src
    this.retry(jobId, [index])
    return true
  }

  /** `rule` applies to the retried tracks alone: 'fastest' is "download these lossy". */
  retry(jobId: string, indexes?: number[], rule?: SpotifyQualityRule): void {
    const job = this.jobs.get(jobId)
    if (!job) return
    const targets = new Set(indexes)
    const reset = new Set<number>()
    for (const state of job.states) {
      if (IN_FLIGHT.has(state.s)) continue
      const track = job.tracks[state.i]
      // With a rule and no indexes ("download these lossy"): only the tracks that had no lossless.
      const wanted = indexes
        ? targets.has(state.i)
        : rule
          ? state.s === 'no-lossless'
          : state.s === 'failed' || state.s === 'no-match' || state.s === 'no-lossless'
      if (!wanted || track?.unavailable || state.s === 'queued') continue
      if (state.bytes) {
        job.bytes -= state.bytes
        job.bytesTracks--
      }
      for (const key of RESET_KEYS) delete state[key]
      if (rule) state.rule = rule
      this.setStatus(job, state, 'queued')
      if (indexes) this.forceDownload.add(`${jobId}:${state.i}`)
      reset.add(state.i)
    }
    // Same-as rows follow their original.
    for (const state of job.states) {
      if (state.dupOf !== undefined && reset.has(state.dupOf) && state.s !== 'queued') {
        for (const key of DUP_KEYS) delete state[key]
        this.setStatus(job, state, 'queued')
      }
    }
    delete job.summary.finishedAt
    delete job.summary.error
    if (job.summary.status !== 'running') {
      this.setJobStatus(job, this.holdState ? 'held' : 'queued')
    }
    this.touch(job, true)
    this.pump()
  }

  async remove(jobIds: string[], options: { trashFiles: boolean }): Promise<void> {
    for (const id of jobIds) {
      const job = this.jobs.get(id)
      if (!job) continue
      job.removed = true
      await this.abortThen(job, 'remove')
      if (job.stateTimer) clearTimeout(job.stateTimer)
      if (job.summaryTimer) clearTimeout(job.summaryTimer)
      this.jobs.delete(id)
      if (this.watched === id) this.watched = null
      if (options.trashFiles) await this.trashJobFiles(job)
      await Promise.all([
        unlink(this.metaFile(id)).catch(() => {}),
        unlink(this.stateFile(id)).catch(() => {})
      ])
      this.deps.onRemoved(id)
    }
    await this.saveJobs().catch(() => {})
    this.pump()
  }

  private async trashJobFiles(job: Job): Promise<void> {
    const dir = job.summary.dir
    const paths = new Set<string>()
    for (const state of job.states) if (state.file) paths.add(join(dir, state.file))
    paths.add(join(dir, `${collectionFolderName(job.summary.title)}.m3u8`))
    for (const path of paths) {
      try {
        assertInside(dir, path)
        if (await exists(path)) await this.deps.trash(path)
      } catch {
        // A file that can't be trashed is left where it is.
      }
    }
    const dedicated =
      job.summary.ref.kind !== 'track' && basename(dir) === collectionFolderName(job.summary.title)
    if (dedicated) await rmdir(dir).catch(() => {})
  }

  hold(hold: SpotifyHold): void {
    if (this.holdState !== null) return
    this.holdState = hold
    this.holdGen++
    for (const worker of this.active) this.abortWorker(worker, 'hold')
    for (const job of this.jobs.values()) {
      if (job.summary.status === 'queued' || job.summary.status === 'running') {
        this.setJobStatus(job, 'held')
        void this.flushState(job).catch(() => {})
      }
    }
    this.deps.onHold(hold)
    if (hold === 'offline') this.scheduleOfflineRelease()
  }

  releaseHold(only?: SpotifyHold): void {
    if (this.holdState === null || (only !== undefined && only !== this.holdState)) return
    this.holdState = null
    this.holdGen++
    for (const job of this.jobs.values()) {
      if (job.summary.status === 'held') this.setJobStatus(job, 'queued')
    }
    this.deps.onHold(null)
    this.pump()
  }

  private scheduleOfflineRelease(): void {
    if (this.offlineReleases >= OFFLINE_RELEASE_MS.length) return
    const wait = OFFLINE_RELEASE_MS[this.offlineReleases++]
    const gen = this.holdGen
    void this.sleep(wait).then(() => {
      if (!this.suspended && this.holdState === 'offline' && this.holdGen === gen) {
        this.releaseHold('offline')
      }
    })
  }

  async exportM3u(jobId: string): Promise<string | null> {
    const job = this.jobs.get(jobId)
    if (!job) return null
    const lines = ['#EXTM3U']
    const seen = new Set<string>()
    for (const state of job.states) {
      if (state.s !== 'done' || !state.file || seen.has(state.file)) continue
      seen.add(state.file)
      const track = job.tracks[state.i]
      const seconds = Math.max(0, Math.round((track?.durationMs ?? 0) / 1000))
      const artist = track?.artists[0] ? `${track.artists[0]} - ` : ''
      lines.push(`#EXTINF:${seconds},${artist}${track?.title ?? ''}`)
      lines.push(state.file.split('\\').join('/'))
    }
    if (lines.length === 1) return null
    const path = join(job.summary.dir, `${collectionFolderName(job.summary.title)}.m3u8`)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, `${lines.join('\n')}\n`, 'utf-8')
    return path
  }

  /** Before quit: abort in place (statuses stay, so a relaunch continues), then flush. */
  async suspendAll(): Promise<void> {
    this.suspended = true
    if (this.patchTimer) clearTimeout(this.patchTimer)
    this.patchTimer = undefined
    const running = [...this.active]
    for (const worker of running) this.abortWorker(worker, 'suspend')
    await Promise.allSettled(running.map((worker) => worker.promise))
    for (const job of this.jobs.values()) {
      if (job.summaryTimer) clearTimeout(job.summaryTimer)
      job.summaryTimer = undefined
      job.stateDirty = true
      await this.flushState(job).catch(() => {})
    }
    await this.saveJobs().catch(() => {})
    await this.deps.library.flush().catch(() => {})
  }

  private isOpen(job: Job): boolean {
    const status = job.summary.status
    return status === 'queued' || status === 'running' || status === 'held' || status === 'paused'
  }

  private abortWorker(worker: Worker, reason: AbortReason): void {
    worker.reason = reason
    worker.ctrl.abort()
  }

  /** Aborts the job's in-flight tracks, waits until they are back to queued, flushes state. */
  private async abortThen(job: Job, reason: AbortReason): Promise<void> {
    const mine = [...this.active].filter((worker) => worker.job === job)
    for (const worker of mine) this.abortWorker(worker, reason)
    await Promise.allSettled(mine.map((worker) => worker.promise))
    job.stateDirty = true
    await this.flushState(job).catch(() => {})
  }

  // ---- The worker pool ----

  private pump(): void {
    if (this.suspended || this.holdState !== null) return
    this.maybeRefreshOptions()
    const limit = this.opts.concurrency
    const order = [...this.jobs.values()].sort(
      (a, b) => a.summary.createdAt - b.summary.createdAt || (a.summary.id < b.summary.id ? -1 : 1)
    )
    for (const job of order) {
      if (job.summary.status !== 'queued' && job.summary.status !== 'running') continue
      while (this.active.size < limit) {
        const state = this.nextQueued(job)
        if (!state) break
        this.startWorker(job, state)
      }
      this.checkFinished(job)
      if (this.active.size >= limit) break
    }
  }

  private nextQueued(job: Job): SpotifyTrackState | undefined {
    for (let k = job.cursor; k < job.states.length; k++) {
      const state = job.states[k]
      if (state.s !== 'queued') {
        if (k === job.cursor) job.cursor++
        continue
      }
      if (state.dupOf !== undefined) {
        const original = job.states[job.pos.get(state.dupOf) ?? -1]
        if (original) {
          if (TERMINAL.has(original.s)) this.resolveDup(job, state, original)
          continue
        }
      }
      return state
    }
    return undefined
  }

  private resolveDup(job: Job, state: SpotifyTrackState, original: SpotifyTrackState): void {
    if (original.s === 'done') {
      state.file = original.file
      state.q = original.q
      state.p = original.p
      state.lossless = original.lossless
      state.bits = original.bits
      state.rate = original.rate
      state.fake = original.fake
      state.note = original.note
    } else {
      state.err = original.err
    }
    this.setStatus(job, state, original.s)
  }

  private startWorker(job: Job, state: SpotifyTrackState): void {
    const worker: Worker = {
      job,
      state,
      ctrl: new AbortController(),
      received: 0,
      promise: Promise.resolve()
    }
    this.active.add(worker)
    job.inflight++
    this.setStatus(job, state, 'searching')
    this.setJobStatus(job, 'running')
    worker.promise = this.runWorker(worker)
  }

  private async runWorker(worker: Worker): Promise<void> {
    const { job, state } = worker
    let outcome: Outcome = 'other'
    try {
      outcome = await this.runTrack(worker)
    } catch (error) {
      if (worker.reason) outcome = 'requeue'
      else {
        state.err = errorText(error)
        this.setStatus(job, state, 'failed')
      }
    }
    // Temp files go before the track returns to the queue, so "queued" means "clean".
    await rm(this.tmpDir(job, state.i), { recursive: true, force: true }).catch(() => {})
    await rm(`${this.tmpDir(job, state.i)}-keep`, { recursive: true, force: true }).catch(() => {})
    if (outcome === 'requeue' || (worker.reason && !TERMINAL.has(state.s))) {
      this.requeue(job, state)
    }
    delete state.speed
    delete state.pct
    this.active.delete(worker)
    job.inflight--
    job.stateDirty = true
    if (outcome === 'net-fail') this.noteNetworkFailure(job, state)
    else if (outcome !== 'requeue') this.netFails = []
    if (outcome === 'done') this.offlineReleases = 0
    this.markPatch(job, state)
    this.touch(job)
    this.pump()
  }

  /** What ffmpeg found out about the file, onto the track. A fake lossless file is not lossless. */
  private applyInfo(state: SpotifyTrackState, info: AudioInfo): void {
    state.q = info.badge
    state.lossless = info.lossless
    if (info.lossless || info.fake) {
      state.bits = info.bits
      state.rate = info.rate
    } else {
      delete state.bits
      delete state.rate
    }
    if (info.fake) state.fake = true
    else delete state.fake
  }

  private requeue(job: Job, state: SpotifyTrackState): void {
    delete state.pct
    delete state.speed
    delete state.err
    this.setStatus(job, state, 'queued')
  }

  private noteNetworkFailure(job: Job, state: SpotifyTrackState): void {
    this.netFails.push({ job, state })
    if (this.netFails.length < OFFLINE_TRIP) return
    for (const item of this.netFails) {
      if (item.state.s !== 'failed') continue
      delete item.state.tries
      this.requeue(item.job, item.state)
    }
    this.netFails = []
    this.hold('offline')
  }

  private checkFinished(job: Job): void {
    if (job.summary.status !== 'running' && job.summary.status !== 'queued') return
    if (job.inflight > 0 || this.nextQueued(job)) return
    const { queued, searching, downloading, tagging } = job.counts
    if (queued + searching + downloading + tagging > 0) return
    void this.finish(job)
  }

  private async finish(job: Job): Promise<void> {
    const summary = job.summary
    summary.finishedAt = this.now()
    if (job.counts.done === 0 && job.counts.failed > 0) {
      summary.error = 'No track could be downloaded.'
      this.setJobStatus(job, 'error')
    } else {
      this.setJobStatus(job, 'completed')
    }
    job.stateDirty = true
    await this.flushState(job).catch(() => {})
    const opts = this.opts
    if (opts.writeM3u && summary.ref.kind !== 'track' && job.counts.done > 0) {
      await this.exportM3u(summary.id).catch(() => null)
    }
    await this.deps.library.flush().catch(() => {})
    await this.saveJobs().catch(() => {})
    if (opts.notifyOnFinish && !job.removed) this.deps.onFinished(this.refreshSummary(job))
  }

  // ---- One track (plan 2.3) ----

  private tmpDir(job: Job, index: number): string {
    return join(job.summary.dir, `${TMP_MARK}-${job.summary.id.slice(0, 8)}-${index}`)
  }

  private abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve()
    return new Promise((resolveWait) => {
      const done = (): void => {
        signal.removeEventListener('abort', done)
        resolveWait()
      }
      signal.addEventListener('abort', done, { once: true })
      void this.sleep(ms).then(done)
    })
  }

  private async runTrack(worker: Worker): Promise<Outcome> {
    const { job, state, ctrl } = worker
    const signal = ctrl.signal
    const meta = job.tracks[state.i]
    const opts = this.opts
    const ffmpeg = this.deps.ffmpegPath()
    const tmpDir = this.tmpDir(job, state.i)
    delete state.err
    delete state.tries

    if (!ffmpeg) {
      this.requeue(job, state)
      this.hold('engine')
      return 'requeue'
    }
    await mkdir(tmpDir, { recursive: true })

    try {
      // Already downloaded by another job: copy or skip.
      const key = `${job.summary.id}:${state.i}`
      const forced = this.forceDownload.delete(key)
      const known = meta.id && !forced ? this.deps.library.lookup(meta.id) : undefined
      if (known && opts.dedupe !== 'download' && (await exists(known))) {
        if (opts.dedupe === 'skip') {
          state.err = 'Already in your library'
          this.setStatus(job, state, 'skipped')
          return 'other'
        }
        return (await this.commit(worker, known, tmpDir, { kind: 'copy' })) ? 'done' : 'requeue'
      }

      // A link the user gave the track is downloaded as it is: any quality, any length.
      const rule = state.src ? 'fastest' : (state.rule ?? this.formatOf(job).qualityRule)
      const results: Array<'nomatch' | 'transient' | 'fatal' | 'failed' | 'lossy'> = []
      let lastMessage = ''
      let unavailable = false
      let eligible = false
      let best: Candidate | undefined
      const keepDir = `${tmpDir}-keep`

      /** Gives the track the file and what is known about it, then tags and saves it. */
      const finish = async (c: Candidate): Promise<Outcome> => {
        state.p = c.provider
        if (c.match) state.match = c.match
        if (c.offset) state.alt = c.offset
        else delete state.alt
        this.applyInfo(state, c.info)
        return (await this.commit(worker, c.file, tmpDir, { kind: 'download', info: c.info }))
          ? 'done'
          : 'requeue'
      }

      // The user's own link goes through the yt-dlp downloader (the YouTube source) alone.
      const order = state.src ? [{ id: 'youtube' as const, enabled: true }] : opts.providerOrder
      providers: for (const slot of order) {
        if (!slot.enabled || this.disabled.has(slot.id)) continue
        // "Lossless only" never asks a source that cannot give lossless (YouTube, SoundCloud).
        if (rule === 'lossless-only' && !isLosslessCapable(slot.id)) continue
        const provider = this.deps.providers.find((p) => p.id === slot.id)
        if (!provider) continue
        if (!(await provider.available().catch(() => false))) {
          // Only the yt-dlp sources are "the engine is missing"; your server, tool or library not
          // being set up just means they are skipped.
          if (slot.id === 'youtube' || slot.id === 'soundcloud') unavailable = true
          continue
        }
        if (signal.aborted) return 'requeue'
        eligible = true
        for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
          if (signal.aborted) return 'requeue'
          if (attempt > 1) state.tries = attempt
          const result = await this.fetchOnce(worker, provider, tmpDir)
          if (signal.aborted) return 'requeue'

          if (result.ok) {
            // Up to 15 s: an official video on the artist's own channel may start with an intro.
            const tolerance =
              provider.id === 'youtube' || provider.id === 'soundcloud' ? 15000 : 3000
            // Another version is checked against its own length; the user's link is not checked.
            const expected = result.own ? 0 : meta.durationMs + (result.offset ?? 0) * 1000
            const verdict = await verifyAudio(result.file, ffmpeg, expected, tolerance)
            if (signal.aborted) return 'requeue'
            if (!verdict.ok) {
              this.deps.log?.('file rejected', {
                track: `${meta.artists[0] ?? ''} - ${meta.title}`,
                source: provider.id,
                reason: verdict.reason
              })
              await unlink(result.file).catch(() => {})
              if (provider.id === 'youtube') delete state.match
              results.push('nomatch')
              lastMessage = `The file was rejected (${verdict.reason})`
              break
            }
            const candidate: Candidate = {
              file: result.file,
              info: verdict.info,
              provider: provider.id,
              match: result.match,
              offset: result.offset
            }
            if (rule === 'lossless-only' && !verdict.info.lossless) {
              this.deps.log?.('file is not lossless', {
                track: `${meta.artists[0] ?? ''} - ${meta.title}`,
                source: provider.id,
                badge: verdict.info.badge,
                fake: verdict.info.fake === true
              })
              await unlink(result.file).catch(() => {})
              results.push('lossy')
              break
            }
            if (rule !== 'best') return finish(candidate)
            // "Best": keep the better of what the sources gave so far; the rest is thrown away.
            if (!best || qualityRank(candidate.info) > qualityRank(best.info)) {
              await mkdir(keepDir, { recursive: true })
              const kept = join(keepDir, `best${extname(result.file)}`)
              if (best) await unlink(best.file).catch(() => {})
              await rename(result.file, kept)
              best = { ...candidate, file: kept }
            } else {
              await unlink(result.file).catch(() => {})
            }
            // Nothing beats hi-res lossless, so the other sources are not asked.
            if (isTopQuality(best.info)) break providers
            break
          }
          this.deps.log?.('source gave no file', {
            track: `${meta.artists[0] ?? ''} - ${meta.title}`,
            source: provider.id,
            result: result.kind,
            attempt,
            message: 'message' in result ? result.message.slice(0, 200) : undefined
          })
          if (result.kind === 'hold') {
            this.requeue(job, state)
            this.hold(result.hold)
            return 'requeue'
          }
          if (result.kind === 'no-match' || result.kind === 'unavailable') {
            results.push('nomatch')
            break
          }
          if (result.kind === 'fatal') {
            this.disabled.add(provider.id)
            results.push('fatal')
            lastMessage = result.message
            break
          }
          if (result.kind === 'failed') {
            results.push('failed')
            lastMessage = result.message
            break
          }
          results.push('transient')
          lastMessage = 'message' in result ? result.message : lastMessage
          if (attempt < MAX_TRIES) {
            const wait = RETRY_WAITS_MS[attempt - 1] * (0.7 + Math.random() * 0.6)
            await this.abortableSleep(wait, signal)
          }
        }
      }
      if (signal.aborted) return 'requeue'
      if (best) return finish(best)

      if (rule === 'lossless-only') {
        // A source that failed outright is a failure; otherwise there simply is no lossless file.
        if (results.some((r) => r === 'transient' || r === 'fatal' || r === 'failed')) {
          state.err = lastMessage || 'The download failed'
          this.setStatus(job, state, 'failed')
          return results[results.length - 1] === 'transient' ? 'net-fail' : 'other'
        }
        this.setStatus(job, state, 'no-lossless')
        return 'other'
      }
      if (!eligible) {
        if (unavailable) {
          this.requeue(job, state)
          this.hold('engine')
          return 'requeue'
        }
        state.err = 'No download source is enabled'
        this.setStatus(job, state, 'failed')
        return 'other'
      }
      if (results.every((r) => r === 'nomatch')) {
        this.setStatus(job, state, 'no-match')
        return 'other'
      }
      state.err = lastMessage || 'The download failed'
      this.setStatus(job, state, 'failed')
      return results[results.length - 1] === 'transient' ? 'net-fail' : 'other'
    } catch (error) {
      if (signal.aborted) return 'requeue'
      if (isDiskFull(error)) {
        this.requeue(job, state)
        this.hold('disk-full')
        return 'requeue'
      }
      state.err = errorText(error)
      this.setStatus(job, state, 'failed')
      return 'other'
    }
  }

  private async fetchOnce(
    worker: Worker,
    provider: AudioProvider,
    tmpDir: string
  ): Promise<Awaited<ReturnType<AudioProvider['fetch']>>> {
    const { job, state, ctrl } = worker
    const ctx: ProviderContext = {
      track: job.tracks[state.i],
      state,
      container: this.formatOf(job).container === 'm4a' ? 'm4a' : 'auto',
      tmpDir,
      signal: ctrl.signal,
      onPhase: (phase) => {
        if (ctrl.signal.aborted) return
        this.setStatus(job, state, phase)
      },
      onProgress: (received, total, speed) => {
        if (ctrl.signal.aborted) return
        worker.received = received
        state.pct =
          total && total > 0 ? Math.min(100, Math.round((received / total) * 100)) : undefined
        state.speed = speed
        this.markPatch(job, state)
        this.touch(job)
      }
    }
    try {
      await rm(tmpDir, { recursive: true, force: true })
      await mkdir(tmpDir, { recursive: true })
      worker.received = 0
      // Stopped while the folder was made: a source that only listens for the stop would miss it.
      if (ctrl.signal.aborted) return { ok: false, kind: 'transient', message: 'Cancelled' }
      return await provider.fetch(ctx)
    } catch (error) {
      if (isDiskFull(error)) throw error
      return { ok: false, kind: 'transient', message: errorText(error) }
    }
  }

  /**
   * Tags (or copies) into the temp folder, then claims the final name and renames. The last two
   * steps have no abort check between them, so a track is either done or leaves nothing behind.
   */
  private async commit(
    worker: Worker,
    source: string,
    tmpDir: string,
    mode: { kind: 'download' | 'copy'; info?: AudioInfo }
  ): Promise<boolean> {
    const { job, state, ctrl } = worker
    const signal = ctrl.signal
    const meta = job.tracks[state.i]
    const opts = this.opts
    const ffmpeg = this.deps.ffmpegPath() as string
    const format = this.formatOf(job)
    const sourceExt = extname(source).toLowerCase()
    // What to write: FLAC and ALAC only from a genuinely lossless source (D9), never a transcode
    // of a lossy one; such a job keeps the original and says so.
    const plan =
      mode.kind === 'download' && mode.info
        ? planOutput(format.container, mode.info, opts.hiresMode, sourceExt)
        : {
            ext: sourceExt === '.webm' || !sourceExt ? '.opus' : sourceExt,
            codec: 'keep' as const,
            to1644: false,
            note: undefined
          }
    const ext = plan.ext
    const stage = join(tmpDir, `out${ext}`)

    if (mode.kind === 'copy') {
      await copyFile(source, stage, constants.COPYFILE_FICLONE)
    } else {
      this.setStatus(job, state, 'tagging')
      worker.received = 0
      let cover: string | undefined
      if (opts.embedCover && meta.coverUrl) {
        cover = (await this.deps.coverFile(meta.coverUrl, signal).catch(() => null)) ?? undefined
      }
      if (signal.aborted) return false
      await tagFile({
        ffmpegPath: ffmpeg,
        input: source,
        finalPath: stage,
        meta,
        trackTotal: job.tracks.length,
        coverFile: cover,
        container: plan.codec,
        to1644: plan.to1644,
        mp3Bitrate: format.mp3Bitrate,
        comment: meta.id ? canonicalSpotifyUrl({ kind: 'track', id: meta.id }) : '',
        signal
      })
      if (plan.note) state.note = plan.note
      else delete state.note
      if (plan.codec !== 'keep') {
        // Re-encoded: the badge describes the file that was written (no spectral pass again).
        const again = await verifyAudio(stage, ffmpeg, 0, 0, { spectral: false })
        if (again.ok) this.applyInfo(state, again.info)
      }
    }
    if (signal.aborted) return false

    const size = (await stat(stage)).size
    const dir = job.summary.dir
    const name = trackFileName(
      opts.namePattern,
      meta,
      state.i + 1,
      job.tracks.length,
      job.multiDisc,
      ext
    )
    const base = fitWindowsPath(dir, name)
    const final = await this.claim(base, meta.id, mode.kind === 'copy' ? source : undefined)
    try {
      assertInside(dir, final)
      if (signal.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORT' })
      if (resolve(final) !== resolve(source)) await rename(stage, final)
      else await unlink(stage).catch(() => {})
    } catch (error) {
      this.claimed.delete(final.toLowerCase())
      if (errorCode(error) === 'ABORT') return false
      throw error
    }
    this.claimed.delete(final.toLowerCase())

    state.file = relative(dir, final)
    state.bytes = size
    state.pct = 100
    job.bytes += size
    job.bytesTracks++
    this.setStatus(job, state, 'done')
    if (mode.kind === 'download') this.deps.library.record(meta.id, final)
    return true
  }

  /**
   * Reserves a final path. A name that is taken gets " (2)", " (3)"... unless the file on disk
   * already is this very track (a leftover of a crash, or the dedupe source itself), which is
   * then reused. `alsoOurs` is a path that counts as this track's file.
   */
  private async claim(path: string, id: string, alsoOurs?: string): Promise<string> {
    const dot = path.lastIndexOf('.')
    const stem =
      dot > path.lastIndexOf('/') && dot > path.lastIndexOf('\\') ? path.slice(0, dot) : path
    const ext = path.slice(stem.length)
    for (let n = 1; ; n++) {
      const candidate = n === 1 ? path : `${stem} (${n})${ext}`
      const key = candidate.toLowerCase()
      if (this.claimed.has(key)) continue
      this.claimed.add(key)
      if (!(await exists(candidate))) return candidate
      if (
        (alsoOurs && resolve(alsoOurs) === resolve(candidate)) ||
        (await carriesTrackLink(candidate, id))
      ) {
        return candidate
      }
      this.claimed.delete(key)
    }
  }
}
