import { t } from '@shared/i18n/react'
import { memo, type CSSProperties } from 'react'
import {
  Copy,
  DownloadSimple as ArrowDown,
  FolderOpen,
  ArrowClockwise as RotateCw,
  ArrowSquareOut as ExternalLink,
  LinkSimple
} from '@phosphor-icons/react'
import { canonicalSpotifyUrl, type SpotifyTrackMeta, type SpotifyTrackState } from '@shared/spotify'
import { RowActionsMenu, RowContextMenu, type RowAction } from '../downloads/rowMenu'
import { ROW_CLASS, stateEdge } from '../downloads/rowHelpers'
import { RowProgressLine } from '../downloads/RowProgressLine'
import {
  ClippedText,
  EtaCell,
  SizeCell,
  SpeedCell,
  StatusCell,
  cellClass
} from '../downloads/cells'
import { useSpotifyStore } from '../../store/useSpotifyStore'
import { describeSpotifyTrack, useSpotifyColumns } from './spotifyRowModel'
import { SpotifyBadge } from './SpotifyBadge'
import { PrimaryAction } from './SpotifyGroupRow'
import { cn } from 'cn'
import type { Icon } from '@phosphor-icons/react'

/** One track under an open collection: its number, title and artists, quality, status and
 * progress. Its actions are the track's own (open, reveal, retry, copy its link). */
export const SpotifyTrackRow = memo(function SpotifyTrackRow({
  jobId,
  state,
  meta,
  dupOf,
  tabIndex
}: {
  jobId: string
  state: SpotifyTrackState
  meta: SpotifyTrackMeta | undefined
  /** The index of the same track earlier in the collection: the row says "Same as #n". */
  dupOf?: number
  tabIndex: number
}): React.JSX.Element {
  const retry = useSpotifyStore((store) => store.retry)
  const setLinkTarget = useSpotifyStore((store) => store.setLinkTarget)
  const columns = useSpotifyColumns()
  // A duplicate says where its earlier copy is, in the Status cell's note under the word.
  const base = describeSpotifyTrack(state)
  const info =
    dupOf !== undefined && !base.reason
      ? {
          ...base,
          reason: t('Same as #{number}', { number: dupOf + 1 }),
          reasonFull: t('Same as #{number}', { number: dupOf + 1 })
        }
      : base
  const done = state.s === 'done'
  const failed = state.s === 'failed' || state.s === 'no-match' || state.s === 'no-lossless'
  const noLossless = state.s === 'no-lossless'
  const number = state.i + 1
  const title = meta?.title ?? t('Track {number}', { number })
  const artists = meta?.artists.join(', ') ?? ''
  const label = `${number}. ${title}`
  const trackLink = meta?.id ? canonicalSpotifyUrl({ kind: 'track', id: meta.id }) : null

  const primary: { label: string; icon: Icon; run: () => void } | null = done
    ? {
        label: t('Open'),
        icon: ExternalLink,
        run: () => void window.lightning.spotifyOpen(jobId, state.i)
      }
    : state.s === 'no-match'
      ? {
          label: t('Use my own link…'),
          icon: LinkSimple,
          run: () => setLinkTarget({ jobId, index: state.i, title, artists })
        }
      : failed
        ? { label: t('Try again'), icon: RotateCw, run: () => void retry(jobId, [state.i]) }
        : null

  const actions: RowAction[] = [
    ...(done
      ? [
          {
            id: 'open',
            label: t('Open'),
            icon: ExternalLink,
            run: () => void window.lightning.spotifyOpen(jobId, state.i)
          }
        ]
      : []),
    {
      id: 'reveal',
      label: t('Show in Folder'),
      icon: FolderOpen,
      run: () => void window.lightning.spotifyReveal(jobId, state.i)
    },
    ...(failed
      ? [
          {
            id: 'retry',
            label: t('Try again'),
            icon: RotateCw,
            run: () => void retry(jobId, [state.i])
          }
        ]
      : []),
    {
      id: 'own-link',
      label: state.src ? t('Change my link…') : t('Use my own link…'),
      icon: LinkSimple,
      run: () =>
        setLinkTarget({
          jobId,
          index: state.i,
          title,
          artists,
          ...(state.src ? { current: state.src } : {})
        })
    },
    ...(noLossless
      ? [
          {
            id: 'lossy',
            label: t('Download this lossy'),
            icon: ArrowDown,
            run: () => void retry(jobId, [state.i], 'fastest')
          }
        ]
      : []),
    ...(trackLink
      ? [
          {
            id: 'copy',
            label: t('Copy Spotify link'),
            icon: Copy,
            divider: true,
            run: () => void navigator.clipboard.writeText(trackLink)
          }
        ]
      : [])
  ]

  const row = (
    <div
      role="row"
      tabIndex={tabIndex}
      aria-level={2}
      aria-label={label}
      data-row-entry={`${jobId}:${state.i}`}
      data-status={info.status}
      className={ROW_CLASS}
      style={{ '--cols': columns.template, ...stateEdge(info.status) } as CSSProperties}
    >
      <RowProgressLine info={info} />
      <div
        role="cell"
        className="flex items-center justify-center font-mono text-[11px] text-muted-foreground tabular-nums"
      >
        <span dir="ltr">{number}</span>
      </div>
      <div role="cell" className={cn(cellClass, 'gap-2.5 ps-0')}>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <ClippedText
            text={title}
            className={cn(
              'font-sans text-[13px] leading-none font-medium',
              done && 'text-[var(--text-secondary)]'
            )}
          />
          <div className="flex min-w-0 items-center gap-1.5">
            {state.q && (
              <SpotifyBadge
                quality={state.q}
                lossless={state.lossless}
                fake={state.fake}
                bits={state.bits}
                rate={state.rate}
                provider={state.p}
              />
            )}
            <span dir="auto" className="truncate text-[11px] leading-none text-muted-foreground">
              {artists || ' '}
            </span>
          </div>
        </div>
      </div>
      {!done && !info.bar && !info.received ? (
        <div role="cell" className={cn(cellClass, 'justify-end text-muted-foreground')}>
          –
        </div>
      ) : (
        <SizeCell received={info.received} total={info.total} running={info.bar} done={done} />
      )}
      <StatusCell info={info} />
      <SpeedCell speed={info.speed} />
      {columns.eta && <EtaCell seconds={null} />}
      {columns.added && <div role="cell" />}
      <div role="cell" className="flex items-center justify-end gap-0.5 ps-1.5 pe-4">
        {primary && (
          <PrimaryAction label={primary.label} icon={primary.icon} onClick={primary.run} />
        )}
        <RowActionsMenu label={title} actions={actions} />
      </div>
    </div>
  )

  return <RowContextMenu actions={actions} row={row} />
})
