import { t } from '@shared/i18n/react'
import { memo, useState, type CSSProperties, type KeyboardEvent } from 'react'
import {
  CaretDown as ChevronDown,
  CaretRight as ChevronRight,
  Copy,
  DownloadSimple as ArrowDown,
  FolderOpen,
  ListBullets,
  Pause,
  Play,
  ArrowClockwise as RotateCw,
  Trash as Trash2,
  X,
  type Icon
} from '@phosphor-icons/react'
import { canonicalSpotifyUrl, type SpotifyJobSummary } from '@shared/spotify'
import { Button } from '../ui/button'
import { Checkbox } from '../ui/checkbox'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { RowActionsMenu, RowContextMenu, type RowAction } from '../downloads/rowMenu'
import { onControl, ROW_CLASS, stateEdge } from '../downloads/rowHelpers'
import { RowProgressLine } from '../downloads/RowProgressLine'
import {
  AddedCell,
  ClippedText,
  EtaCell,
  SizeCell,
  SpeedCell,
  StatusCell,
  cellClass
} from '../downloads/cells'
import { useSpotifyStore } from '../../store/useSpotifyStore'
import { describeSpotifyJob, useSpotifyColumns } from './spotifyRowModel'
import { SpotifyIcon } from './SpotifyIcon'
import { cn } from 'cn'

/** A row's main action as an icon, the same look as the Downloads rows. */
export function PrimaryAction({
  label,
  icon: Icon,
  onClick
}: {
  label: string
  icon: Icon
  onClick: () => void
}): React.JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={label}
            onClick={onClick}
            className="text-muted-foreground hover:text-foreground"
          >
            <Icon />
          </Button>
        }
      />
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

const formatCount = (value: number): string => value.toLocaleString()

/** A collection's row: its cover, title and counts, with overall progress. Its tracks open under it
 * when its chevron is pressed. */
export const SpotifyGroupRow = memo(function SpotifyGroupRow({
  job,
  expanded,
  selected,
  tabIndex,
  onToggle,
  onSelect
}: {
  job: SpotifyJobSummary
  expanded: boolean
  selected: boolean
  tabIndex: number
  onToggle: (id: string) => void
  onSelect: (id: string, on: boolean) => void
}): React.JSX.Element {
  const pause = useSpotifyStore((store) => store.pause)
  const resume = useSpotifyStore((store) => store.resume)
  const retry = useSpotifyStore((store) => store.retry)
  const cancel = useSpotifyStore((store) => store.cancel)
  const remove = useSpotifyStore((store) => store.remove)
  const columns = useSpotifyColumns()
  const [coverFailed, setCoverFailed] = useState(false)
  const info = describeSpotifyJob(job)
  const running = job.status === 'running' || job.status === 'queued'
  const finished = job.status === 'completed'
  // Failed tracks and tracks with no match can both be tried again (matching improves over time).
  const failed =
    job.counts.failed + job.counts['no-match'] + job.counts['no-lossless'] > 0 ||
    job.status === 'error'
  const Chevron = expanded ? ChevronDown : ChevronRight
  const title = job.title
  const detail = [
    `${formatCount(job.counts.done + job.counts.skipped)} / ${formatCount(job.total)}`,
    job.counts['no-match'] > 0 && t('{count} no match', { count: job.counts['no-match'] }),
    job.counts['no-lossless'] > 0 &&
      t('{count} no lossless source', { count: job.counts['no-lossless'] }),
    job.counts.skipped > 0 && t('{count} skipped', { count: job.counts.skipped }),
    job.partial && t('Partial list')
  ]
    .filter(Boolean)
    .join(' · ')

  // The main action: open the folder when done, retry when failed, pause or resume otherwise.
  const primary: { label: string; icon: Icon; run: () => void } | null =
    finished && !failed
      ? {
          label: t('Show in Folder'),
          icon: FolderOpen,
          run: () => void window.lightning.spotifyReveal(job.id)
        }
      : running
        ? { label: t('Pause'), icon: Pause, run: () => void pause([job.id]) }
        : job.status === 'paused' || job.status === 'held'
          ? { label: t('Resume'), icon: Play, run: () => void resume([job.id]) }
          : failed
            ? { label: t('Try again'), icon: RotateCw, run: () => void retry(job.id) }
            : null

  const actions: RowAction[] = [
    {
      id: 'reveal',
      label: t('Show in Folder'),
      icon: FolderOpen,
      run: () => void window.lightning.spotifyReveal(job.id)
    },
    ...(running
      ? [{ id: 'pause', label: t('Pause'), icon: Pause, run: () => void pause([job.id]) }]
      : []),
    ...(job.status === 'paused' || job.status === 'held'
      ? [{ id: 'resume', label: t('Resume'), icon: Play, run: () => void resume([job.id]) }]
      : []),
    ...(failed
      ? [{ id: 'retry', label: t('Try again'), icon: RotateCw, run: () => void retry(job.id) }]
      : []),
    ...(job.counts['no-lossless'] > 0
      ? [
          {
            id: 'lossy',
            label: t('Download these lossy'),
            icon: ArrowDown,
            run: () => void retry(job.id, undefined, 'fastest')
          }
        ]
      : []),
    {
      id: 'export',
      label: t('Export playlist (.m3u8)'),
      icon: ListBullets,
      run: () => void window.lightning.spotifyExportM3u(job.id)
    },
    {
      id: 'copy',
      label: t('Copy Spotify link'),
      icon: Copy,
      run: () => void navigator.clipboard.writeText(canonicalSpotifyUrl(job.ref))
    },
    ...(running
      ? [
          {
            id: 'cancel',
            label: t('Cancel'),
            icon: X,
            danger: true,
            divider: true,
            run: () => void cancel([job.id])
          }
        ]
      : []),
    {
      id: 'remove',
      label: t('Remove from list'),
      icon: Trash2,
      danger: true,
      divider: !running,
      run: () => void remove([job.id], false)
    }
  ]

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    // Enter on the row itself (not a control in it) opens or closes its tracks.
    if (event.target === event.currentTarget && event.key === 'Enter') {
      event.preventDefault()
      onToggle(job.id)
    }
  }

  const row = (
    <div
      role="row"
      tabIndex={tabIndex}
      aria-level={1}
      aria-expanded={expanded}
      aria-selected={selected}
      data-row-entry={job.id}
      data-status={info.status}
      onKeyDown={onKeyDown}
      onClick={(event) => {
        if (!onControl(event.target)) onToggle(job.id)
      }}
      className={cn(
        ROW_CLASS,
        'font-medium',
        selected ? 'bg-primary/10 hover:bg-primary/15' : 'bg-muted/30'
      )}
      style={{ '--cols': columns.template, ...stateEdge(info.status) } as CSSProperties}
    >
      <RowProgressLine info={info} />
      <div role="cell" className="flex items-center justify-center">
        <Checkbox
          aria-label={t('Select {title}', { title })}
          checked={selected}
          onCheckedChange={(on) => onSelect(job.id, on)}
        />
      </div>
      <div role="cell" className={cn(cellClass, 'gap-2 ps-0')}>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-expanded={expanded}
          aria-label={
            expanded
              ? t('Hide tracks of {title}', { title })
              : t('Show tracks of {title}', { title })
          }
          onClick={() => onToggle(job.id)}
        >
          <Chevron className={expanded ? '' : 'rtl:-scale-x-100'} />
        </Button>
        {job.coverUrl && !coverFailed ? (
          <img
            src={job.coverUrl}
            alt=""
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setCoverFailed(true)}
            className="size-8 shrink-0 rounded-md object-cover"
          />
        ) : (
          <span
            aria-hidden
            className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
          >
            <SpotifyIcon className="size-4" />
          </span>
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-1" data-title>
          <ClippedText text={title} className="text-[13px] leading-none font-semibold" />
          <span dir="auto" className="truncate text-[11px] leading-none text-muted-foreground">
            {detail || ' '}
          </span>
        </div>
      </div>
      <SizeCell received={info.received} total={info.total} running={!finished} done={finished} />
      <StatusCell info={info} />
      <SpeedCell speed={info.speed} />
      {columns.eta && <EtaCell seconds={info.etaSeconds} />}
      {columns.added && <AddedCell at={info.addedAt} />}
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
