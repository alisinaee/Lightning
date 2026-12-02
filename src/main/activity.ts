import type { DownloadState, DownloadStatus } from '../shared/types'
import type { SpotifyJobSummary } from '../shared/spotify'

// What the browser extension's popup lists as "Recent": a few jobs from every section, built from
// what the main process already knows. Electron-free, so the tests run it with fakes.

export type ActivityKind = 'download' | 'youtube' | 'telegram' | 'spotify'

export interface ActivityJob {
  /** The job's own id in its section (for a YouTube or Telegram job, without the internal prefix). */
  id: string
  kind: ActivityKind
  title: string
  status: DownloadStatus
  /** 0 to 1. */
  progress: number
  /** Bytes a second, while it moves. */
  speed?: number
  /** Bytes done and in all; for a Spotify job, tracks done and in all. Unset when not known. */
  done?: number
  total?: number
}

export const ACTIVITY_LIMIT = 5
export const ACTIVITY_KINDS: readonly ActivityKind[] = [
  'download',
  'youtube',
  'telegram',
  'spotify'
]

const clamp = (value: number): number =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0

const isActive = (status: DownloadStatus): boolean =>
  status === 'downloading' || status === 'queued' || status === 'paused'

function fromState(state: DownloadState): (ActivityJob & { at: number }) | null {
  let kind: ActivityKind = 'download'
  let id = state.id
  if (state.id.startsWith('yt:')) {
    kind = 'youtube'
    id = state.id.slice(3)
  } else if (state.id.startsWith('tg:')) {
    kind = 'telegram'
    id = state.id.slice(3)
  } else if (state.id.startsWith('sp:')) return null // Spotify comes from its own jobs, below.
  const total = state.totalBytes > 0 ? state.totalBytes : undefined
  const done = state.bytesDownloaded
  return {
    id,
    kind,
    title: state.fileName || state.url,
    status: state.status,
    progress: state.status === 'completed' ? 1 : total ? clamp(done / total) : 0,
    ...(state.speedBytesPerSec > 0 ? { speed: state.speedBytesPerSec } : {}),
    done,
    ...(total ? { total } : {}),
    at: state.completedAt ?? state.startedAt
  }
}

function fromSpotify(job: SpotifyJobSummary): ActivityJob & { at: number } {
  const status: DownloadStatus =
    job.status === 'running'
      ? 'downloading'
      : job.status === 'queued' || job.status === 'held'
        ? 'queued'
        : job.status
  const settled = job.counts.done + job.counts.skipped + job.counts.failed + job.counts['no-match']
  return {
    id: job.id,
    kind: 'spotify',
    title: job.title,
    status,
    progress: status === 'completed' ? 1 : job.total > 0 ? clamp(settled / job.total) : 0,
    ...(status === 'downloading' && job.speed > 0 ? { speed: job.speed } : {}),
    done: settled,
    total: job.total,
    at: job.finishedAt ?? job.createdAt
  }
}

/** At most `limit` jobs, the running and waiting ones first, then the others; newest first in each. */
export function buildActivity(
  sources: { states: readonly DownloadState[]; spotify: readonly SpotifyJobSummary[] },
  limit = ACTIVITY_LIMIT
): ActivityJob[] {
  const all = [
    ...sources.states.map(fromState).filter((job) => job !== null),
    ...sources.spotify.map(fromSpotify)
  ]
  all.sort((a, b) => Number(isActive(b.status)) - Number(isActive(a.status)) || b.at - a.at)
  return all.slice(0, limit).map((job) => ({
    id: job.id,
    kind: job.kind,
    title: job.title,
    status: job.status,
    progress: job.progress,
    ...(job.speed !== undefined ? { speed: job.speed } : {}),
    ...(job.done !== undefined ? { done: job.done } : {}),
    ...(job.total !== undefined ? { total: job.total } : {})
  }))
}
