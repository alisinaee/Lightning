import { t } from '@shared/i18n/react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Plus, SlidersHorizontal, X } from '@phosphor-icons/react'
import type { SpotifyJobSummary, SpotifyTrackMeta, SpotifyTrackState } from '@shared/spotify'
import { EmptyStatusIcon } from '../components/EmptyIcon'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Checkbox } from '../components/ui/checkbox'
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip'
import { SpotifyAddDialog } from '../components/spotify/SpotifyAddDialog'
import { SpotifyOptionsSheet } from '../components/spotify/SpotifyOptionsSheet'
import { SpotifyGroupRow } from '../components/spotify/SpotifyGroupRow'
import { SpotifyTrackRow } from '../components/spotify/SpotifyTrackRow'
import { SpotifyHoldBanner } from '../components/spotify/SpotifyHoldBanner'
import { SpotifyLinkDialog } from '../components/spotify/SpotifyLinkDialog'
import { SpotifyIcon } from '../components/spotify/SpotifyIcon'
import { VirtualRows } from '../components/spotify/VirtualRows'
import { SpotifyColumnsContext, spotifyColumnsFor } from '../components/spotify/spotifyRowModel'
import type { SettingsPage } from '../components/SettingsDialog'
import { NetworksMenu } from '../components/NetworksMenu'
import { VpnControl } from '../components/VpnControl'
import { NewMenu, PauseAllButton, SearchField } from '../components/ListTopBar'
import { useLimitsDialog } from '../hooks/useLimitsDialog'
import { useSelectionShortcuts } from '../hooks/useSelectionShortcuts'
import { useSpotifyStore, visibleSpotifyJobs } from '../store/useSpotifyStore'
import { cn } from 'cn'

/** A row of the list: a collection, or one track of the expanded collection. */
type Row =
  | { kind: 'job'; job: SpotifyJobSummary }
  | {
      kind: 'track'
      jobId: string
      state: SpotifyTrackState
      meta: SpotifyTrackMeta | undefined
      dupOf?: number
    }

const rowKey = (row: Row): string =>
  row.kind === 'job' ? `job:${row.job.id}` : `track:${row.jobId}:${row.state.i}`

/** Adds or removes one collection from the selection. */
const setJobSelected = (id: string, on: boolean): void => {
  const next = new Set(useSpotifyStore.getState().selected)
  if (on) next.add(id)
  else next.delete(id)
  useSpotifyStore.getState().setSelected(next)
}

/** The Spotify downloader: a list of collections, each of which opens to show its tracks. */
export function SpotifyScreen({
  onOpenSettings
}: {
  onOpenSettings: (page?: SettingsPage) => void
}): React.JSX.Element {
  const summaries = useSpotifyStore((store) => store.summaries)
  const order = useSpotifyStore((store) => store.order)
  const filter = useSpotifyStore((store) => store.filter)
  const search = useSpotifyStore((store) => store.search)
  const selected = useSpotifyStore((store) => store.selected)
  const status = useSpotifyStore((store) => store.status)
  const hold = useSpotifyStore((store) => store.hold)
  const watched = useSpotifyStore((store) => store.watched)
  const setSearch = useSpotifyStore((store) => store.setSearch)
  const setSelected = useSpotifyStore((store) => store.setSelected)
  const refreshStatus = useSpotifyStore((store) => store.refreshStatus)
  const loadJobs = useSpotifyStore((store) => store.loadJobs)
  const loadOptions = useSpotifyStore((store) => store.loadOptions)
  const watch = useSpotifyStore((store) => store.watch)
  const openAdd = useSpotifyStore((store) => store.openAdd)
  const setOptionsOpen = useSpotifyStore((store) => store.setOptionsOpen)
  const pause = useSpotifyStore((store) => store.pause)
  const resume = useSpotifyStore((store) => store.resume)
  const cancel = useSpotifyStore((store) => store.cancel)
  const retry = useSpotifyStore((store) => store.retry)
  const remove = useSpotifyStore((store) => store.remove)

  const [width, setWidth] = useState(1000)
  const screenRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = screenRef.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const columns = useMemo(() => spotifyColumnsFor(width), [width])
  const { openLimits, limitsDialog } = useLimitsDialog()

  // The one expanded collection. Its tracks are loaded in main (watch), so only one is open.
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const expandedRef = useRef<string | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const toggleGroup = useCallback(
    (id: string): void => {
      const next = expandedRef.current === id ? null : id
      expandedRef.current = next
      setExpandedId(next)
      void watch(next)
    },
    [watch]
  )
  // Leaving the screen closes the tracks, so main stops sending their updates.
  useEffect(() => {
    return () => {
      expandedRef.current = null
      void useSpotifyStore.getState().watch(null)
    }
  }, [])

  useEffect(() => {
    void loadJobs()
    void refreshStatus()
    void loadOptions()
  }, [loadJobs, refreshStatus, loadOptions])

  const all = useMemo(() => Object.values(summaries), [summaries])
  const visible = useMemo(
    () => visibleSpotifyJobs({ summaries, order, filter, search }),
    [summaries, order, filter, search]
  )
  const openId = expandedId && summaries[expandedId] ? expandedId : null

  // Collections, each followed by its tracks when it is the open one. Newest first, as the jobs.
  const rows = useMemo<Row[]>(() => {
    const out: Row[] = []
    for (const job of visible) {
      out.push({ kind: 'job', job })
      if (job.id === openId && watched?.jobId === job.id) {
        for (const state of watched.states) {
          out.push({
            kind: 'track',
            jobId: job.id,
            state,
            meta: watched.tracks[state.i],
            dupOf: state.dupOf
          })
        }
      }
    }
    return out
  }, [visible, openId, watched])

  const listedIds = useMemo(() => visible.map((job) => job.id), [visible])
  const chosen = visible.filter((job) => selected.has(job.id))
  const allListedChosen = visible.length > 0 && chosen.length === visible.length
  const pausable = chosen.filter((job) => job.status === 'running' || job.status === 'queued')
  const resumable = chosen.filter((job) => job.status === 'paused' || job.status === 'held')
  const retryable = chosen.filter(
    (job) =>
      job.counts.failed + job.counts['no-match'] + job.counts['no-lossless'] > 0 ||
      job.status === 'error'
  )
  const cancellable = pausable

  // Keyboard, as on the other lists: Esc clears, Ctrl/⌘+A takes every collection listed.
  useSelectionShortcuts({ ids: listedIds, selectedCount: chosen.length, setSelected })
  // Space pauses or resumes the chosen collections, Delete takes them off the list (files stay).
  // Not while typing, in a button, or with a dialog open.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target
      if (chosen.length === 0) return
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          ['INPUT', 'TEXTAREA', 'BUTTON', 'SELECT'].includes(target.tagName))
      )
        return
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return
      if (event.key === ' ') {
        event.preventDefault()
        if (pausable.length > 0) void pause(pausable.map((job) => job.id))
        else if (resumable.length > 0) void resume(resumable.map((job) => job.id))
      } else if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault()
        void remove(
          chosen.map((job) => job.id),
          false
        )
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [chosen, pausable, resumable, pause, resume, remove])

  // Running, paused and failed collections among those listed: what the top bar acts on.
  const running = visible.filter((job) => job.status === 'running' || job.status === 'queued')
  const pausedAll = visible.filter((job) => job.status === 'paused')
  const failedAll = visible.filter(
    (job) =>
      job.counts.failed + job.counts['no-match'] + job.counts['no-lossless'] > 0 ||
      job.status === 'error'
  )

  const toggleAll = (on: boolean): void => setSelected(on ? new Set(listedIds) : new Set())

  const activeRow = Math.min(activeIndex, Math.max(rows.length - 1, 0))

  return (
    <div className="flex h-full min-w-0 flex-1 bg-background">
      <div ref={screenRef} className="@container flex min-w-0 flex-1 flex-col">
        {limitsDialog}
        {chosen.length === 0 ? (
          <div className="flex h-12 shrink-0 items-center gap-2 overflow-hidden border-b-[0.5px] border-border px-3">
            <h1 className="sr-only">Spotify</h1>
            <PauseAllButton
              pausing={running.length > 0}
              resumeLabel={pausedAll.length > 0 ? t('Resume all') : t('Try again all')}
              resumeIcon={pausedAll.length > 0 ? 'play' : 'retry'}
              disabled={running.length === 0 && pausedAll.length + failedAll.length === 0}
              onPause={() => void pause(running.map((job) => job.id))}
              onResume={() =>
                pausedAll.length > 0
                  ? void resume(pausedAll.map((job) => job.id))
                  : failedAll.forEach((job) => void retry(job.id))
              }
            />
            <NetworksMenu onOpenLimits={openLimits} />
            <NewMenu
              label={t('Add link')}
              items={[{ label: t('Spotify link'), icon: Plus, run: () => openAdd() }]}
            />
            {/* After the + button, so a VPN turning up doesn't move it. */}
            <VpnControl />
            {status && !status.ytDlp && (
              <Badge variant="destructive" className="shrink-0">
                {t('yt-dlp missing')}
              </Badge>
            )}
            {status && !status.ffmpeg && (
              <Badge variant="destructive" className="shrink-0">
                {t('ffmpeg missing')}
              </Badge>
            )}
            <div className="flex-1" />
            <SearchField
              label={t('Search Spotify downloads')}
              value={search}
              onChange={setSearch}
            />
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label={t('Spotify options')}
                    onClick={() => setOptionsOpen(true)}
                  >
                    <SlidersHorizontal />
                  </Button>
                }
              />
              <TooltipContent>{t('Spotify options')}</TooltipContent>
            </Tooltip>
          </div>
        ) : (
          <div
            role="toolbar"
            aria-label={t('Selected Spotify downloads')}
            className="flex h-12 shrink-0 items-center gap-2 overflow-hidden border-b-[0.5px] border-border px-3"
          >
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={t('Deselect all')}
              onClick={() => setSelected(new Set())}
            >
              <X />
            </Button>
            <span className="shrink-0 text-[13px] font-semibold whitespace-nowrap">
              {t('{count} selected', { count: chosen.length })}
            </span>
            <div className="flex-1" />
            {pausable.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => void pause(pausable.map((job) => job.id))}
              >
                {t('Pause ({count})', { count: pausable.length })}
              </Button>
            )}
            {resumable.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => void resume(resumable.map((job) => job.id))}
              >
                {t('Resume ({count})', { count: resumable.length })}
              </Button>
            )}
            {retryable.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => retryable.forEach((job) => void retry(job.id))}
              >
                {t('Try again ({count})', { count: retryable.length })}
              </Button>
            )}
            {cancellable.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => void cancel(cancellable.map((job) => job.id))}
              >
                {t('Cancel ({count})', { count: cancellable.length })}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="secondary"
              title={t('Takes them off the list; the files stay on your computer')}
              onClick={() =>
                void remove(
                  chosen.map((job) => job.id),
                  false
                )
              }
            >
              {t('Remove from list ({count})', { count: chosen.length })}
            </Button>
          </div>
        )}

        {hold && <SpotifyHoldBanner hold={hold} onOpenSettings={onOpenSettings} />}
        <SpotifyLinkDialog />

        {all.length > 0 && (
          <div
            role="row"
            className="grid h-8 shrink-0 items-center border-b-[0.5px] border-border bg-background text-[11px] font-medium text-muted-foreground [grid-template-columns:var(--cols)]"
            style={{ '--cols': columns.template } as React.CSSProperties}
          >
            <div role="columnheader" className="flex items-center justify-center">
              <Checkbox
                aria-label={t('Select all Spotify downloads')}
                checked={allListedChosen}
                indeterminate={chosen.length > 0 && !allListedChosen}
                disabled={visible.length === 0}
                onCheckedChange={toggleAll}
              />
            </div>
            <div role="columnheader" className="px-2">
              {t('Name')}
            </div>
            <div role="columnheader" className="px-2 text-end">
              {t('Size')}
            </div>
            <div role="columnheader" className="px-2">
              {t('Status')}
            </div>
            <div role="columnheader" className="px-2 text-end">
              {t('Speed')}
            </div>
            {columns.eta && (
              <div role="columnheader" className="px-2 text-end">
                {t('Time left')}
              </div>
            )}
            {columns.added && (
              <div role="columnheader" className="px-2">
                {t('Added')}
              </div>
            )}
            <div role="columnheader" />
          </div>
        )}

        <div className={cn('flex min-h-0 flex-1 flex-col', rows.length === 0 && 'overflow-y-auto')}>
          {rows.length > 0 ? (
            <SpotifyColumnsContext.Provider value={columns}>
              <VirtualRows
                label={t('Spotify downloads')}
                count={rows.length}
                keyOf={(index) => rowKey(rows[index])}
                activeIndex={activeRow}
                onActiveChange={setActiveIndex}
                renderRow={(index, tabIndex) => {
                  const row = rows[index]
                  if (row.kind === 'job')
                    return (
                      <SpotifyGroupRow
                        job={row.job}
                        expanded={row.job.id === openId}
                        selected={selected.has(row.job.id)}
                        tabIndex={tabIndex}
                        onToggle={toggleGroup}
                        onSelect={setJobSelected}
                      />
                    )
                  return (
                    <SpotifyTrackRow
                      jobId={row.jobId}
                      state={row.state}
                      meta={row.meta}
                      dupOf={row.dupOf}
                      tabIndex={tabIndex}
                    />
                  )
                }}
              />
            </SpotifyColumnsContext.Provider>
          ) : all.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
              <div className="flex size-12 items-center justify-center rounded-full bg-muted">
                <SpotifyIcon className="size-5 text-muted-foreground" />
              </div>
              <div className="text-[14px] font-medium">{t('No Spotify downloads yet')}</div>
              <div className="max-w-sm text-[12.5px] text-muted-foreground">
                {t('Paste a link to a Spotify track, album or playlist.')}
              </div>
              <Button type="button" variant="secondary" onClick={() => openAdd()}>
                <Plus />
                {t('Add link')}
              </Button>
            </div>
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-[12.5px] text-muted-foreground">
              <EmptyStatusIcon
                searching={search.trim() !== ''}
                status={
                  filter === 'active'
                    ? 'downloading'
                    : filter === 'finished'
                      ? 'completed'
                      : filter === 'failed'
                        ? 'failed'
                        : 'all'
                }
              />
              {t('Nothing matches this filter.')}
            </div>
          )}
        </div>

        <SpotifyAddDialog />
        <SpotifyOptionsSheet />
      </div>
    </div>
  )
}
