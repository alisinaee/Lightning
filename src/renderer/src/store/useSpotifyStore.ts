import { create } from 'zustand'
import {
  isActiveSpotifyJob,
  isFailedSpotifyJob,
  isFinishedSpotifyJob,
  needsAttention,
  type SpotifyHold,
  type SpotifyJobSummary,
  type SpotifyOptions,
  type SpotifyQualityRule,
  type SpotifySignIn,
  type SpotifySignInEvent,
  type SpotifyStatus,
  type SpotifyTrackMeta,
  type SpotifyTrackPatch,
  type SpotifyTrackState
} from '@shared/spotify'

export type SpotifyJobFilter = 'all' | 'active' | 'finished' | 'failed' | 'attention'

export interface SpotifyWatched {
  jobId: string
  tracks: SpotifyTrackMeta[]
  states: SpotifyTrackState[]
  /** state index (SpotifyTrackState.i) → position in `states`, for patches. */
  position: Map<number, number>
}

export interface SpotifyLinkTarget {
  jobId: string
  index: number
  title: string
  artists: string
  /** The link the track already has, if any. */
  current?: string
}

interface SpotifyStore {
  status: SpotifyStatus | null
  summaries: Record<string, SpotifyJobSummary>
  /** Job ids, newest first. */
  order: string[]
  /** The one expanded job, with its tracks. */
  watched: SpotifyWatched | null
  hold: SpotifyHold | null
  /** With the 'youtube-signin' hold: asking the browser, or the person must fix it. */
  signIn: SpotifySignIn | null
  /** Counts the fresh sign-ins that arrived: the add dialog tests its source again on each. */
  signInArrivals: number
  filter: SpotifyJobFilter
  search: string
  selected: Set<string>
  options: SpotifyOptions | null
  addDialog: { open: boolean; url?: string; preselect?: string[] }
  /** The track the "Use my own link" dialog is open for. */
  linkTarget: SpotifyLinkTarget | null
  optionsOpen: boolean

  refreshStatus: () => Promise<void>
  loadJobs: () => Promise<void>
  setSummary: (job: SpotifyJobSummary) => void
  dropJob: (jobId: string) => void
  /** Expands a job (null collapses): its tracks load, and patches for it start. */
  watch: (jobId: string | null) => Promise<void>
  applyPatch: (patch: SpotifyTrackPatch) => void
  setHold: (hold: SpotifyHold | null) => void
  applySignIn: (event: SpotifySignInEvent) => void
  setFilter: (filter: SpotifyJobFilter) => void
  setSearch: (search: string) => void
  setSelected: (next: Set<string>) => void
  loadOptions: () => Promise<void>
  saveOptions: (patch: Partial<SpotifyOptions>) => Promise<void>
  /** `preselect`: Spotify track ids the dialog ticks (and only those) once it has read the link. */
  openAdd: (url?: string, preselect?: string[]) => void
  closeAdd: () => void
  setLinkTarget: (target: SpotifyLinkTarget | null) => void
  setSource: (jobId: string, index: number, url: string | null) => Promise<boolean>
  setOptionsOpen: (open: boolean) => void

  pause: (jobIds: string[]) => Promise<void>
  resume: (jobIds: string[]) => Promise<void>
  cancel: (jobIds: string[]) => Promise<void>
  /** `rule` 'fastest' without indexes: "download these lossy" for the tracks with no lossless. */
  retry: (jobId: string, indexes?: number[], rule?: SpotifyQualityRule) => Promise<void>
  remove: (jobIds: string[], trashFiles: boolean) => Promise<void>
  releaseHold: () => Promise<void>
}

const positions = (states: SpotifyTrackState[]): Map<number, number> =>
  new Map(states.map((state, at) => [state.i, at]))

const sortOrder = (summaries: Record<string, SpotifyJobSummary>): string[] =>
  Object.values(summaries)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((job) => job.id)

export const useSpotifyStore = create<SpotifyStore>((set, get) => ({
  status: null,
  summaries: {},
  order: [],
  watched: null,
  hold: null,
  signIn: null,
  signInArrivals: 0,
  filter: 'all',
  search: '',
  selected: new Set(),
  options: null,
  addDialog: { open: false },
  linkTarget: null,
  optionsOpen: false,

  refreshStatus: async () => {
    const status = await window.lightning.spotifyStatus()
    set({ status, hold: status.hold, signIn: status.signIn ?? null })
  },

  loadJobs: async () => {
    const jobs = await window.lightning.spotifyListJobs()
    const summaries = Object.fromEntries(jobs.map((job) => [job.id, job]))
    const selected = new Set([...get().selected].filter((id) => id in summaries))
    const watched = get().watched
    set({
      summaries,
      order: sortOrder(summaries),
      selected,
      watched: watched && watched.jobId in summaries ? watched : null
    })
  },

  setSummary: (job) => {
    const known = job.id in get().summaries
    const summaries = { ...get().summaries, [job.id]: job }
    set(known ? { summaries } : { summaries, order: sortOrder(summaries) })
  },

  dropJob: (jobId) => {
    if (!(jobId in get().summaries)) return
    const summaries = { ...get().summaries }
    delete summaries[jobId]
    const selected = new Set(get().selected)
    selected.delete(jobId)
    const watched = get().watched?.jobId === jobId ? null : get().watched
    set({ summaries, order: get().order.filter((id) => id !== jobId), selected, watched })
  },

  watch: async (jobId) => {
    if (jobId === null) {
      set({ watched: null })
      await window.lightning.spotifyWatchJob(null)
      return
    }
    const result = await window.lightning.spotifyWatchJob(jobId)
    if (!result) return set({ watched: null })
    set({
      watched: {
        jobId,
        tracks: result.tracks,
        states: result.states,
        position: positions(result.states)
      }
    })
  },

  applyPatch: (patch) => {
    const watched = get().watched
    if (!watched || watched.jobId !== patch.jobId || patch.states.length === 0) return
    const states = watched.states.slice()
    for (const state of patch.states) {
      const at = watched.position.get(state.i)
      if (at !== undefined) states[at] = state
    }
    set({ watched: { ...watched, states } })
  },

  setHold: (hold) => set(hold === 'youtube-signin' ? { hold } : { hold, signIn: null }),
  applySignIn: (event) =>
    set((store) => ({
      signIn: event.signIn ?? store.signIn,
      signInArrivals: store.signInArrivals + (event.arrived ? 1 : 0)
    })),
  setFilter: (filter) => set({ filter, selected: new Set() }),
  setSearch: (search) => set({ search }),
  setSelected: (selected) => set({ selected }),

  loadOptions: async () => set({ options: await window.lightning.spotifyGetOptions() }),
  saveOptions: async (patch) => set({ options: await window.lightning.spotifySetOptions(patch) }),

  openAdd: (url, preselect) =>
    set({ addDialog: { open: true, url, ...(preselect?.length ? { preselect } : {}) } }),
  closeAdd: () => set({ addDialog: { open: false } }),
  setLinkTarget: (linkTarget) => set({ linkTarget }),
  setSource: (jobId, index, url) => window.lightning.spotifySetSource(jobId, index, url),
  setOptionsOpen: (optionsOpen) => set({ optionsOpen }),

  pause: (jobIds) => window.lightning.spotifyPause(jobIds),
  resume: (jobIds) => window.lightning.spotifyResume(jobIds),
  cancel: (jobIds) => window.lightning.spotifyCancel(jobIds),
  retry: (jobId, indexes, rule) => window.lightning.spotifyRetry(jobId, indexes, rule),
  remove: async (jobIds, trashFiles) => {
    await window.lightning.spotifyRemove(jobIds, { trashFiles })
    for (const id of jobIds) get().dropJob(id)
  },
  releaseHold: () => window.lightning.spotifyReleaseHold()
}))

const FILTERS: Record<SpotifyJobFilter, (job: SpotifyJobSummary) => boolean> = {
  all: () => true,
  active: isActiveSpotifyJob,
  finished: isFinishedSpotifyJob,
  failed: isFailedSpotifyJob,
  attention: needsAttention
}

/** The jobs the list shows: the filter, then the search (title or owner), newest first. */
export function visibleSpotifyJobs(
  state: Pick<SpotifyStore, 'summaries' | 'order' | 'filter' | 'search'>
): SpotifyJobSummary[] {
  const query = state.search.trim().toLocaleLowerCase()
  const test = FILTERS[state.filter]
  return state.order
    .map((id) => state.summaries[id])
    .filter(
      (job) =>
        job &&
        test(job) &&
        (!query ||
          job.title.toLocaleLowerCase().includes(query) ||
          (job.owner ?? '').toLocaleLowerCase().includes(query))
    )
}

export function spotifyFilterCounts(
  summaries: Record<string, SpotifyJobSummary>
): Record<SpotifyJobFilter, number> {
  const jobs = Object.values(summaries)
  return {
    all: jobs.length,
    active: jobs.filter(isActiveSpotifyJob).length,
    finished: jobs.filter(isFinishedSpotifyJob).length,
    failed: jobs.filter(isFailedSpotifyJob).length,
    attention: jobs.filter(needsAttention).length
  }
}
