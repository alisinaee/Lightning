import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { t, tn } from '@shared/i18n/react'
import {
  CircleNotch as Loader2,
  Clipboard as ClipboardPaste,
  DownloadSimple as Download,
  FolderOpen,
  MagnifyingGlass as Search,
  Sliders as SlidersHorizontal
} from '@phosphor-icons/react'
import {
  isSpotifyUrl,
  parseSpotifyRef,
  type SpotifyCollectionHead,
  type SpotifyKind,
  type SpotifyMetaErrorCode,
  type SpotifyProbeProgress,
  type SpotifyTrackMeta,
  type SpotifyUnavailable
} from '@shared/spotify'
import { Button } from '../ui/button'
import { Checkbox } from '../ui/checkbox'
import { Input } from '../ui/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../ui/dialog'
import { useAppStore } from '../../store/useAppStore'
import { useSpotifyStore } from '../../store/useSpotifyStore'
import { describeError, formatSeconds } from '../../utils/format'
import { cn } from 'cn'

/** Tracks are read and shown in pages of this many. */
const PAGE = 500
const ROW_HEIGHT = 40

type Step = 'link' | 'reading' | 'review'

interface Failure {
  text: string
  /** The fix is in Options: offer a button to open it. */
  options?: boolean
}

function failureFor(code: SpotifyMetaErrorCode, message?: string): Failure {
  switch (code) {
    case 'private':
      return {
        text: t(
          'Lightning can only read public playlists. Make this one public in Spotify, then try again.'
        )
      }
    case 'not-found':
      return {
        text: t("This link doesn't lead to a track, album or playlist. Check it and try again.")
      }
    case 'unsupported-kind':
      return {
        text: t(
          "Artist, podcast and profile links aren't supported. Open an album or playlist and copy its link."
        )
      }
    case 'schema':
      return {
        text: t(
          'Spotify changed how its web player works. Update Lightning, or add your own Spotify app key.'
        ),
        options: true
      }
    case 'bad-key':
      return {
        text: t("Spotify didn't accept your app key. Check it in Options."),
        options: true
      }
    case 'rate-limited': {
      const seconds = Number(message)
      return {
        text:
          Number.isFinite(seconds) && seconds > 0
            ? t('Spotify asked Lightning to slow down. Trying again in {seconds} s.', { seconds })
            : t('Spotify asked Lightning to slow down. Try again in a moment.')
      }
    }
    case 'network':
      return {
        text: t("Couldn't reach Spotify. Check your connection or proxy, then try again.")
      }
  }
}

function unavailableText(reason: SpotifyUnavailable): string {
  switch (reason) {
    case 'local':
      return t('Local file')
    case 'episode':
      return t('Podcast episode')
    case 'removed':
      return t('Removed from Spotify')
    case 'region':
      return t('Not in your region')
  }
}

const matches = (track: SpotifyTrackMeta, query: string): boolean =>
  track.title.toLocaleLowerCase().includes(query) ||
  track.album.toLocaleLowerCase().includes(query) ||
  track.artists.some((artist) => artist.toLocaleLowerCase().includes(query))

/** Paste a Spotify link, read it, pick the tracks, choose a folder, start. One dialog. */
export function SpotifyAddDialog(): React.JSX.Element {
  const open = useSpotifyStore((store) => store.addDialog.open)
  const url = useSpotifyStore((store) => store.addDialog.url)
  const closeAdd = useSpotifyStore((store) => store.closeAdd)

  return (
    <Dialog open={open} onOpenChange={(next) => !next && closeAdd()}>
      <DialogContent className="flex max-h-[calc(100%-2rem)] w-[560px] max-w-[calc(100%-2rem)] flex-col gap-0 p-0 sm:max-w-[calc(100%-2rem)]">
        {/* Mounted only while open, so each opening starts fresh. Closing stops a running read. */}
        {open && <SpotifyAddForm initialUrl={url ?? ''} />}
      </DialogContent>
    </Dialog>
  )
}

function SpotifyAddForm({ initialUrl }: { initialUrl: string }): React.JSX.Element {
  const closeAdd = useSpotifyStore((store) => store.closeAdd)
  const setOptionsOpen = useSpotifyStore((store) => store.setOptionsOpen)
  const options = useSpotifyStore((store) => store.options)
  const loadOptions = useSpotifyStore((store) => store.loadOptions)
  const clipboardTrack = useAppStore((store) => store.prefsSnapshot.clipboardTrack)

  const [link, setLink] = useState(initialUrl)
  const [step, setStep] = useState<Step>('link')
  const [kind, setKind] = useState<SpotifyKind | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [progress, setProgress] = useState<SpotifyProbeProgress | null>(null)
  const [head, setHead] = useState<SpotifyCollectionHead | null>(null)
  const [inLibrary, setInLibrary] = useState<Set<number>>(() => new Set())
  // The tracks read so far, by index; holes are pages not read yet.
  const [tracks, setTracks] = useState<(SpotifyTrackMeta | undefined)[]>([])
  const [selected, setSelected] = useState<Set<number>>(() => new Set())
  const [search, setSearch] = useState('')
  const [folderPick, setFolderPick] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState<string | null>(null)
  const [warning, setWarning] = useState<string | null>(null)

  // The probe the events are matched against; kept after a read finishes, for tracks and Start.
  const probeRef = useRef<string | null>(null)
  // A read is in flight: closing the dialog then cancels it.
  const runningRef = useRef(false)
  const pagesRef = useRef(new Map<number, Promise<SpotifyTrackMeta[]>>())
  const autoRan = useRef(false)

  const folder = folderPick ?? options?.folder ?? ''
  const read = head?.read ?? 0
  const single = head?.ref.kind === 'track'

  useEffect(() => {
    if (!options) void loadOptions().catch(() => {})
  }, [options, loadOptions])

  // With the clipboard tracking on, a Spotify link on it fills the field (never over what's typed).
  useEffect(() => {
    if (initialUrl || !clipboardTrack) return
    let alive = true
    void window.lightning
      .readClipboardText()
      .then((text) => {
        if (alive && isSpotifyUrl(text)) setLink((current) => current || text.trim())
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [initialUrl, clipboardTrack])

  useEffect(() => {
    const offProgress = window.lightning.onSpotifyProbeProgress((event) => {
      if (event.probeId === probeRef.current) setProgress(event)
    })
    const offDone = window.lightning.onSpotifyProbeDone((result) => {
      if (result.probeId !== probeRef.current) return
      runningRef.current = false
      if (result.ok) {
        setHead(result.head)
        setInLibrary(new Set(result.inLibrary))
        setStep('review')
      } else {
        setStep('link')
        setFailure(failureFor(result.code, result.message))
      }
    })
    return () => {
      offProgress()
      offDone()
    }
  }, [])

  // Closing (or leaving the form) while a read runs cancels it.
  useEffect(
    () => () => {
      if (runningRef.current && probeRef.current) {
        void window.lightning.spotifyProbeCancel(probeRef.current)
      }
    },
    []
  )

  const fetchPage = useCallback((start: number, count: number): Promise<SpotifyTrackMeta[]> => {
    const id = probeRef.current
    if (!id) return Promise.resolve([])
    const known = pagesRef.current.get(start)
    if (known) return known
    const job = window.lightning
      .spotifyProbeTracks(id, start, count)
      .then((rows) => {
        if (probeRef.current !== id) return []
        setTracks((prev) => {
          const next = prev.slice()
          rows.forEach((row, at) => {
            next[start + at] = row
          })
          return next
        })
        return rows
      })
      .catch(() => {
        // Forget the page so scrolling to it asks again.
        pagesRef.current.delete(start)
        return []
      })
    pagesRef.current.set(start, job)
    return job
  }, [])

  // Pulls every page and returns all the tracks: needed for select-all and search, which look at
  // every track.
  const loadAll = useCallback(async (): Promise<(SpotifyTrackMeta | undefined)[]> => {
    const starts: number[] = []
    for (let start = 0; start < read; start += PAGE) starts.push(start)
    const pages = await Promise.all(
      starts.map((start) => fetchPage(start, Math.min(PAGE, read - start)))
    )
    const all: (SpotifyTrackMeta | undefined)[] = new Array(read)
    pages.forEach((rows, page) => {
      rows.forEach((row, at) => {
        all[starts[page] + at] = row
      })
    })
    return all
  }, [read, fetchPage])

  // The picker reports the rows on screen; their pages load as they come into view.
  const onVisible = useCallback(
    (first: number, last: number) => {
      for (
        let start = Math.floor(first / PAGE) * PAGE;
        start <= last && start < read;
        start += PAGE
      ) {
        void fetchPage(start, Math.min(PAGE, read - start))
      }
    },
    [read, fetchPage]
  )

  useEffect(() => {
    if (step === 'review' && single) void fetchPage(0, read)
  }, [step, single, read, fetchPage])

  useEffect(() => {
    if (step === 'review' && !single && search.trim()) void loadAll()
  }, [step, single, search, loadAll])

  const rows = useMemo<number[] | null>(() => {
    const query = search.trim().toLocaleLowerCase()
    if (!query) return null
    const hits: number[] = []
    tracks.forEach((track, index) => {
      if (track && matches(track, query)) hits.push(index)
    })
    return hits
  }, [search, tracks])

  const stats = useMemo(() => {
    let loaded = 0
    let unavailable = 0
    for (const track of tracks) {
      if (track) {
        loaded++
        if (track.unavailable) unavailable++
      }
    }
    return { loaded, unavailable }
  }, [tracks])
  // "Can't be downloaded" is only counted once every track has been read.
  const allLoaded = stats.loaded >= read

  const selectMany = async (onlyNew: boolean): Promise<void> => {
    const all = await loadAll()
    const next = new Set<number>()
    for (let index = 0; index < read; index++) {
      const track = all[index]
      if (track && !track.unavailable && (!onlyNew || !inLibrary.has(index))) next.add(index)
    }
    setSelected(next)
  }

  const toggle = (index: number): void =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })

  const run = async (value: string): Promise<void> => {
    const text = value.trim()
    if (!text) return
    const ref = parseSpotifyRef(text)
    if (ref && 'unsupported' in ref) {
      setFailure(failureFor('unsupported-kind'))
      return
    }
    if (!isSpotifyUrl(text)) {
      setFailure({
        text: t('That isn’t a Spotify link. Paste a link to a track, album or playlist.')
      })
      return
    }
    setFailure(null)
    setKind(ref?.kind ?? null)
    setProgress(null)
    setHead(null)
    setInLibrary(new Set())
    setSelected(new Set())
    setSearch('')
    setTracks([])
    pagesRef.current.clear()
    probeRef.current = null
    runningRef.current = true
    setStep('reading')
    try {
      const { probeId } = await window.lightning.spotifyProbe(text)
      probeRef.current = probeId
    } catch (error) {
      runningRef.current = false
      setStep('link')
      setFailure({ text: describeError(error) })
    }
  }

  // Opened with a link (a Spotify URL in another dialog): read it straight away.
  useEffect(() => {
    if (!initialUrl || autoRan.current) return
    autoRan.current = true
    void run(initialUrl)
    // Runs once per opening, with the link the dialog opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const cancelReading = (): void => {
    const id = probeRef.current
    probeRef.current = null
    runningRef.current = false
    setProgress(null)
    setStep('link')
    if (id) void window.lightning.spotifyProbeCancel(id)
  }

  const paste = async (): Promise<void> => {
    const text = await window.lightning.readClipboardText()
    if (!text) return
    if (isSpotifyUrl(text)) void run(text)
    else setLink(text.trim())
  }

  const chooseFolder = async (): Promise<void> => {
    const chosen = await window.lightning.chooseDestinationFolder(folder)
    if (chosen) setFolderPick(chosen)
  }

  const start = async (): Promise<void> => {
    const id = probeRef.current
    if (!id || starting) return
    setStarting(true)
    setStartError(null)
    try {
      const picked = single ? [0] : [...selected].sort((a, b) => a - b)
      const result = await window.lightning.spotifyStart({
        probeId: id,
        selected: picked,
        dir: folder || undefined
      })
      if (result.warning) {
        // Shown here, so the warning is read before the dialog goes away.
        setWarning(t(result.warning))
        setStarting(false)
        return
      }
      closeAdd()
    } catch (error) {
      setStartError(describeError(error))
      setStarting(false)
    }
  }

  const provider = options?.providerOrder.find((slot) => slot.enabled)?.id
  const providerText =
    provider === 'youtube'
      ? t('YouTube Music · lossy (Opus ~130 kb/s)')
      : provider === 'server'
        ? t('Your server')
        : provider === 'tool'
          ? t('Your tool')
          : t('No source turned on')

  const countsLine = head
    ? [
        single ? '' : tn(head.total, '{count} track', '{count} tracks'),
        allLoaded && stats.unavailable > 0
          ? t('{count} can’t be downloaded', { count: stats.unavailable })
          : '',
        inLibrary.size > 0 ? t('{count} already downloaded', { count: inLibrary.size }) : ''
      ]
        .filter(Boolean)
        .join(' · ')
    : ''

  const readingText = (): string => {
    const album = kind === 'album'
    if (kind === 'track') return t('Reading track…')
    if (!progress || progress.total === 0)
      return album ? t('Reading album…') : t('Reading playlist…')
    const counts = { loaded: progress.loaded, total: progress.total }
    return album
      ? t('Reading album… {loaded} / {total}', counts)
      : t('Reading playlist… {loaded} / {total}', counts)
  }

  const title = t('Add from Spotify')
  const description =
    step === 'review'
      ? t('Choose the tracks to download, then start.')
      : step === 'reading'
        ? t('Reading the link. A long playlist takes a little while.')
        : t('Paste a link to a track, album or playlist. Lightning does the rest.')

  return (
    <>
      <DialogHeader className="border-b-[0.5px] border-border px-5 py-4">
        <DialogTitle className="text-[16px] font-semibold">{title}</DialogTitle>
        <DialogDescription className="text-[12.5px]">{description}</DialogDescription>
      </DialogHeader>

      <form
        className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4"
        onSubmit={(event) => {
          event.preventDefault()
          if (step === 'link') void run(link)
        }}
      >
        {step === 'link' && (
          <div className="flex gap-2">
            <div className="relative flex-1">
              <Search
                aria-hidden
                className="pointer-events-none absolute top-1/2 start-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                autoFocus
                type="url"
                dir="ltr"
                aria-label={t('Spotify link')}
                placeholder="https://open.spotify.com/playlist/…"
                value={link}
                onChange={(event) => setLink(event.target.value)}
                className="h-9 ps-8 text-[12.5px]"
              />
            </div>
            <Button type="button" variant="secondary" onClick={() => void paste()}>
              <ClipboardPaste />
              {t('Paste')}
            </Button>
          </div>
        )}

        {step === 'link' && failure && (
          <div
            role="alert"
            className="flex flex-col items-start gap-2 text-[12.5px] text-[var(--color-danger)]"
          >
            <span>{failure.text}</span>
            {failure.options && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setOptionsOpen(true)}
              >
                {t('Open Options')}
              </Button>
            )}
          </div>
        )}

        {step === 'reading' && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-2 rounded-[9px] border-[0.5px] border-border p-3 text-[12.5px] text-muted-foreground"
          >
            <Loader2 aria-hidden className="size-4 shrink-0 animate-spin" />
            <span>{readingText()}</span>
          </div>
        )}

        {step === 'review' && head && (
          <>
            <div className="flex gap-3 rounded-[9px] border-[0.5px] border-border p-3">
              {head.coverUrl ? (
                <img
                  src={head.coverUrl}
                  alt=""
                  className="size-16 shrink-0 rounded-md bg-muted object-cover"
                />
              ) : (
                <div className="size-16 shrink-0 rounded-md bg-muted" />
              )}
              <div className="flex min-w-0 flex-col gap-1">
                <span dir="auto" className="line-clamp-2 text-[13px] font-medium">
                  {head.title}
                </span>
                {head.owner && (
                  <span dir="auto" className="truncate text-[12px] text-muted-foreground">
                    {head.owner}
                  </span>
                )}
                {countsLine && (
                  <span className="text-[12px] text-muted-foreground">{countsLine}</span>
                )}
                {head.partial && (
                  <span className="text-[11.5px] text-muted-foreground">
                    {t(
                      'Spotify returned only {read} of {total} tracks. Lightning can’t read the rest.',
                      {
                        read: head.read,
                        total: head.total
                      }
                    )}
                  </span>
                )}
                {head.source !== 'api' && (
                  <span className="text-[11.5px] text-muted-foreground">
                    {t('Read from Spotify’s web player, so some details may be missing.')}
                  </span>
                )}
              </div>
            </div>

            {!single && (
              <div className="flex flex-col gap-2">
                <div className="relative">
                  <Search
                    aria-hidden
                    className="pointer-events-none absolute top-1/2 start-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                  />
                  <Input
                    type="search"
                    aria-label={t('Search tracks')}
                    placeholder={t('Search tracks')}
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    className="h-9 ps-8 text-[12.5px]"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-1 text-[12px]">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void selectMany(false)}
                  >
                    {t('Select all')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setSelected(new Set())}
                  >
                    {t('None')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void selectMany(true)}
                  >
                    {t('Not yet downloaded')}
                  </Button>
                  <span className="ms-auto text-muted-foreground">
                    {t('{count} selected', { count: selected.size })}
                  </span>
                </div>
                <TrackPicker
                  rows={rows}
                  count={rows ? rows.length : read}
                  tracks={tracks}
                  selected={selected}
                  inLibrary={inLibrary}
                  onToggle={toggle}
                  onVisible={onVisible}
                />
              </div>
            )}

            <div className="flex items-center gap-2 rounded-[9px] bg-muted/50 px-3 py-2 text-[12px] text-muted-foreground">
              <span className="min-w-0 flex-1 truncate">
                {t('Saving to')}{' '}
                <span className="text-foreground" dir="ltr">
                  {folder || t('Downloads')}
                </span>
              </span>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void chooseFolder()}
              >
                <FolderOpen />
                {t('Change')}
              </Button>
            </div>

            <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
              <span className="min-w-0 flex-1 truncate">{providerText}</span>
              <Button type="button" variant="ghost" size="sm" onClick={() => setOptionsOpen(true)}>
                <SlidersHorizontal />
                {t('Options')}
              </Button>
            </div>

            {startError && (
              <p role="alert" className="text-[12.5px] text-[var(--color-danger)]">
                {startError}
              </p>
            )}
            {warning && (
              <p role="status" className="text-[12.5px] text-muted-foreground">
                {warning}
              </p>
            )}
          </>
        )}
      </form>

      <DialogFooter className="mx-0 mb-0 flex-row justify-end gap-2 border-t-[0.5px] border-border px-5 py-3">
        {step === 'reading' && (
          <Button type="button" variant="secondary" onClick={cancelReading}>
            {t('Cancel')}
          </Button>
        )}
        {step === 'link' && (
          <>
            <Button type="button" variant="secondary" onClick={closeAdd}>
              {t('Cancel')}
            </Button>
            <Button type="button" disabled={!link.trim()} onClick={() => void run(link)}>
              {t('Read link')}
            </Button>
          </>
        )}
        {step === 'review' && !warning && (
          <>
            <Button type="button" variant="secondary" onClick={closeAdd}>
              {t('Cancel')}
            </Button>
            <Button
              type="button"
              disabled={starting || (!single && selected.size === 0)}
              onClick={() => void start()}
            >
              <Download />
              {t('Start')}
            </Button>
          </>
        )}
        {step === 'review' && warning && (
          <Button type="button" onClick={closeAdd}>
            {t('Done')}
          </Button>
        )}
      </DialogFooter>
    </>
  )
}

interface PickerProps {
  /** Track indexes to show, in order; null shows every track. */
  rows: number[] | null
  count: number
  tracks: (SpotifyTrackMeta | undefined)[]
  selected: Set<number>
  inLibrary: Set<number>
  onToggle: (index: number) => void
  onVisible: (first: number, last: number) => void
}

/** The virtual list of tracks; only the rows on screen are in the DOM. */
function TrackPicker({
  rows,
  count,
  tracks,
  selected,
  inLibrary,
  onToggle,
  onVisible
}: PickerProps): React.JSX.Element {
  const scroller = useRef<HTMLDivElement>(null)
  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8
  })
  const items = virtualizer.getVirtualItems()
  const first = items[0]?.index
  const last = items[items.length - 1]?.index

  useEffect(() => {
    if (first !== undefined && last !== undefined) onVisible(first, last)
  }, [first, last, onVisible])

  if (count === 0) {
    return (
      <div className="flex h-64 items-center justify-center rounded-[9px] border-[0.5px] border-border text-[12.5px] text-muted-foreground">
        {t('No tracks match.')}
      </div>
    )
  }

  return (
    <div
      ref={scroller}
      role="group"
      aria-label={t('Tracks')}
      className="relative h-64 overflow-y-auto rounded-[9px] border-[0.5px] border-border"
    >
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
        {items.map((item) => {
          const index = rows ? rows[item.index] : item.index
          const track = tracks[index]
          const unavailable = track?.unavailable
          const downloaded = inLibrary.has(index)
          return (
            <div
              key={item.key}
              className="absolute inset-x-0 top-0 flex items-center gap-3 px-3 text-[12.5px]"
              style={{ height: ROW_HEIGHT, transform: `translateY(${item.start}px)` }}
            >
              <Checkbox
                checked={selected.has(index)}
                disabled={!track || !!unavailable}
                onCheckedChange={() => onToggle(index)}
                aria-label={track?.title ?? t('Track {number}', { number: index + 1 })}
              />
              <span dir="ltr" className="w-8 shrink-0 text-end tabular-nums text-muted-foreground">
                {index + 1}
              </span>
              <div className="flex min-w-0 flex-1 flex-col">
                <span dir="auto" className={cn('truncate', unavailable && 'text-muted-foreground')}>
                  {track?.title ?? '…'}
                </span>
                {track && (
                  <span dir="auto" className="truncate text-[11.5px] text-muted-foreground">
                    {track.artists.join(', ')}
                  </span>
                )}
              </div>
              {unavailable ? (
                <span className="shrink-0 text-[11.5px] text-muted-foreground">
                  {unavailableText(unavailable)}
                </span>
              ) : downloaded ? (
                <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-[11px] text-secondary-foreground">
                  {t('Downloaded')}
                </span>
              ) : null}
              {track && (
                <span
                  dir="ltr"
                  className="shrink-0 tabular-nums text-[11.5px] text-muted-foreground"
                >
                  {formatSeconds(Math.round(track.durationMs / 1000))}
                </span>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
