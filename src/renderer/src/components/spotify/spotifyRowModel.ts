import { t } from '@shared/i18n'
import { createContext, useContext } from 'react'
import { ACTIONS_WIDTH, SELECT_WIDTH } from '../downloads/columns'
import type { SpotifyJobSummary, SpotifyProviderId, SpotifyTrackState } from '@shared/spotify'
import type { RowInfo, StatusKey } from '../../utils/status'

/** A Spotify collection (album or playlist) as the Downloads row description: its tracks' counts,
 * bytes and speed added up. Same status words and progress line as the other lists. */
export function describeSpotifyJob(job: SpotifyJobSummary): RowInfo {
  const finished = job.counts.done + job.counts.skipped
  const percent = job.total > 0 ? Math.min(100, (finished / job.total) * 100) : 0
  const base = {
    percent,
    received: job.bytes,
    total: job.status === 'completed' ? job.bytes : 0,
    speed: job.status === 'running' ? job.speed : 0,
    etaSeconds: job.status === 'running' && job.eta !== undefined ? job.eta : null,
    addedAt: job.createdAt,
    completedAt: job.finishedAt,
    missing: false
  }
  const firstLine = job.error?.split('\n')[0]
  switch (job.status) {
    case 'completed':
      return {
        ...base,
        status: 'completed',
        label: t('Completed'),
        bar: false,
        speed: 0,
        etaSeconds: null
      }
    case 'running':
      return {
        ...base,
        status: 'downloading',
        label: t('{done} of {total} done', { done: job.counts.done, total: job.total }),
        bar: true
      }
    case 'held':
      return { ...base, status: 'attention', label: t('Waiting'), bar: true, etaSeconds: null }
    case 'paused':
      return { ...base, status: 'paused', label: t('Paused'), bar: true, etaSeconds: null }
    case 'cancelled':
      return { ...base, status: 'paused', label: t('Cancelled'), bar: false, etaSeconds: null }
    case 'error':
      return {
        ...base,
        status: 'failed',
        label: t('Failed'),
        reason: firstLine,
        reasonFull: job.error,
        bar: false,
        speed: 0,
        etaSeconds: null
      }
    case 'queued':
    default:
      return {
        ...base,
        status: 'queued',
        label: t('Queued'),
        bar: false,
        speed: 0,
        etaSeconds: null
      }
  }
}

/** One track of a collection, from its state. `dupOf` is said in the status word by the row. */
export function describeSpotifyTrack(state: SpotifyTrackState): RowInfo {
  const done = state.s === 'done'
  const moving = state.s === 'searching' || state.s === 'downloading' || state.s === 'tagging'
  const percent = done ? 100 : (state.pct ?? 0)
  const statusKey: StatusKey = done
    ? 'completed'
    : moving
      ? 'downloading'
      : state.s === 'failed'
        ? 'failed'
        : state.s === 'no-match' || state.s === 'no-lossless' || state.s === 'skipped'
          ? 'attention'
          : 'queued'
  const label = (() => {
    switch (state.s) {
      case 'queued':
        return t('Queued')
      case 'searching':
        return t('Searching')
      case 'downloading':
        return t('Downloading {percent}%', { percent: Math.round(percent) })
      case 'tagging':
        return t('Tagging')
      case 'done':
        return t('Completed')
      case 'skipped':
        return t('Skipped')
      case 'no-match':
        return t('No match')
      case 'no-lossless':
        return t('No lossless source')
      case 'failed':
        return t('Failed')
    }
  })()
  const errorText = state.err ? t(state.err) : undefined
  // A finished track says why it is not in the format asked for (a lossy source kept as it is).
  const versionText =
    done && state.alt
      ? state.alt > 0
        ? t('A version {seconds} s longer than on Spotify', { seconds: state.alt })
        : t('A version {seconds} s shorter than on Spotify', { seconds: -state.alt })
      : undefined
  const noteText =
    state.s === 'no-match'
      ? t('Not found on YouTube or SoundCloud. Use your own link from the menu.')
      : done
        ? [state.src ? t('From your link') : undefined, versionText, state.note && t(state.note)]
            .filter(Boolean)
            .join(' · ') || undefined
        : undefined
  return {
    status: statusKey,
    label,
    reason: state.s === 'failed' ? errorText?.split('\n')[0] : noteText,
    reasonFull: state.s === 'failed' ? errorText : noteText,
    percent,
    bar: moving,
    received: state.bytes ?? 0,
    total: done ? (state.bytes ?? 0) : 0,
    speed: state.s === 'downloading' ? (state.speed ?? 0) : 0,
    etaSeconds: null,
    addedAt: 0,
    missing: false
  }
}

/** The provider's name, as the quality badge says where a track came from. */
export function providerName(id: SpotifyProviderId | undefined): string {
  switch (id) {
    case 'youtube':
      return 'YouTube'
    case 'soundcloud':
      return 'SoundCloud'
    case 'server':
      return t('Your server')
    case 'tool':
      return t('Your tool')
    case 'library':
      return t('My music library')
    default:
      return ''
  }
}

/** The sources a person can switch on and order in the options. */
export const LISTED_SOURCES: readonly SpotifyProviderId[] = [
  'youtube',
  'soundcloud',
  'server',
  'tool',
  'library'
]

/** A source's name where sources are listed, as the options and the add dialog say it. */
export function sourceName(id: SpotifyProviderId): string {
  return id === 'youtube' ? t('YouTube Music') : providerName(id)
}

/** The enabled listed sources, in order, as one line: "YouTube Music, then SoundCloud". */
export function sourcesLine(order: readonly { id: SpotifyProviderId; enabled: boolean }[]): string {
  const names = order
    .filter((slot) => slot.enabled && LISTED_SOURCES.includes(slot.id))
    .map((slot) => sourceName(slot.id))
  if (names.length === 0) return t('No source is switched on')
  return names.reduce((line, name) => t('{sources}, then {next}', { sources: line, next: name }))
}

interface SpotifyColumns {
  /** The time-left and added columns drop out of a narrow window, as on the YouTube list. */
  eta: boolean
  added: boolean
  template: string
}

export function spotifyColumnsFor(width: number): SpotifyColumns {
  const eta = width >= 820
  const added = width >= 940
  return {
    eta,
    added,
    template: `${SELECT_WIDTH}px minmax(220px,1fr) 124px 112px 96px${eta ? ' 92px' : ''}${added ? ' 112px' : ''} ${ACTIONS_WIDTH}px`
  }
}

export const SpotifyColumnsContext = createContext<SpotifyColumns>(spotifyColumnsFor(1000))
export const useSpotifyColumns = (): SpotifyColumns => useContext(SpotifyColumnsContext)
