import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { t, tn } from '@shared/i18n/react'
import {
  CircleNotch as Loader2,
  Clipboard as ClipboardPaste,
  DownloadSimple as Download,
  FolderOpen,
  Info,
  MagnifyingGlass as Search,
  Sliders as SlidersHorizontal,
  WarningCircle
} from '@phosphor-icons/react'
import {
  isSpotifyUrl,
  parseSpotifyRef,
  SPOTIFY_MP3_BITRATES,
  type SpotifyCollectionHead,
  type SpotifyExistingResult,
  type SpotifyKind,
  type SpotifyMetaErrorCode,
  type SpotifyMp3Bitrate,
  type SpotifyProbeProgress,
  type SpotifyQualityRule,
  type SpotifyTestResult,
  type SpotifyTrackMeta,
  type SpotifyUnavailable
} from '@shared/spotify'
import { LOSSLESS_CAPABLE_PROVIDERS } from '@shared/spotify'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Checkbox } from '../ui/checkbox'
import { Input } from '../ui/input'
import { Progress } from '../ui/progress'
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../ui/dialog'
import { SourceSignIn } from './SpotifySignInNotice'
import { SourceChip } from './SpotifySourceChip'
import { useAppStore } from '../../store/useAppStore'
import { useSpotifyStore } from '../../store/useSpotifyStore'
import { sourcesLine } from './spotifyRowModel'
import { describeError, formatSeconds } from '../../utils/format'
import { cn } from 'cn'

/** Tracks are read and shown in pages of this many. */
const PAGE = 500
const ROW_HEIGHT = 52
const SELECT =
  'h-7 rounded-md border-[0.5px] border-input bg-[var(--input-bg)] px-2 text-[12px] outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50'
const STEP_IN = 'animate-in fade-in-0 slide-in-from-bottom-1 duration-200 ease-out'

type Format = 'original' | 'm4a' | 'mp3' | 'flac' | 'alac'
type Filter = 'all' | 'new' | 'downloaded'
type DupAction = 'skip' | 'again'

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

/** A long path cut in its middle, so both the start and the folder name stay visible. */
function middle(path: string, max = 46): string {
  if (path.length <= max) return path
  const keep = max - 1
  const head = Math.ceil(keep * 0.4)
  return `${path.slice(0, head)}…${path.slice(path.length - (keep - head))}`
}

const formatOf = (container: string | undefined): Format =>
  container === 'm4a' || container === 'mp3' || container === 'flac' || container === 'alac'
    ? container
    : 'original'

/** Paste a Spotify link, read it, pick the tracks, choose a folder, start. One dialog. */
export function SpotifyAddDialog(): React.JSX.Element {
  const open = useSpotifyStore((store) => store.addDialog.open)
  const url = useSpotifyStore((store) => store.addDialog.url)
  const preselect = useSpotifyStore((store) => store.addDialog.preselect)
  const closeAdd = useSpotifyStore((store) => store.closeAdd)

  return (
    <Dialog open={open} onOpenChange={(next) => !next && closeAdd()}>
      <DialogContent className="flex max-h-[calc(100%-2rem)] w-[600px] max-w-[calc(100%-2rem)] flex-col gap-0 p-0 sm:max-w-[calc(100%-2rem)]">
        {/* Mounted only while open, so each opening starts fresh. Closing stops a running read. */}
        {open && <SpotifyAddForm initialUrl={url ?? ''} preselect={preselect} />}
      </DialogContent>
    </Dialog>
  )
}

function SpotifyAddForm({
  initialUrl,
  preselect
}: {
  initialUrl: string
  /** Spotify track ids to tick (and only those), from the browser extension. */
  preselect?: string[]
}): React.JSX.Element {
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
  const [existing, setExisting] = useState<SpotifyExistingResult | null>(null)
  const [dupAction, setDupAction] = useState<DupAction>('skip')
  // The tracks read so far, by index; holes are pages not read yet.
  const [tracks, setTracks] = useState<(SpotifyTrackMeta | undefined)[]>([])
  const [selected, setSelected] = useState<Set<number>>(() => new Set())
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [folderPick, setFolderPick] = useState<string | null>(null)
  const [format, setFormat] = useState<Format>('original')
  const [bitrate, setBitrate] = useState<SpotifyMp3Bitrate>(320)
  const [quality, setQuality] = useState<SpotifyQualityRule>('fastest')
  const [test, setTest] = useState<SpotifyTestResult | null>(null)
  const [testing, setTesting] = useState(false)
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState<string | null>(null)
  const [warning, setWarning] = useState<string | null>(null)

  // The probe the events are matched against; kept after a read finishes, for tracks and Start.
  const probeRef = useRef<string | null>(null)
  // A read is in flight: closing the dialog then cancels it.
  const runningRef = useRef(false)
  const pagesRef = useRef(new Map<number, Promise<SpotifyTrackMeta[]>>())
  const autoRan = useRef(false)
  // The first duplicate check of a read also makes the first selection.
  const selectedOnce = useRef(false)
  // The rows the browser extension picked: they keep their tick when duplicates are unticked.
  const pickedRows = useRef(new Set<number>())
  const dupActionRef = useRef<DupAction>('skip')
  // Format: set from the options once, then by the suggestion until the person picks one.
  const formatTouched = useRef(false)
  const formatInit = useRef(false)
  const optionsRef = useRef(options)
  useEffect(() => {
    optionsRef.current = options
  }, [options])
  const testedFor = useRef<string | null>(null)
  // Lightning may be asking the browser extension for a fresh sign-in; when one arrives the
  // source is tested again by itself.
  const signInPushed = useSpotifyStore((store) => store.signIn)
  const signInArrivals = useSpotifyStore((store) => store.signInArrivals)
  const seenArrivals = useRef(signInArrivals)
  const signInNow =
    test?.problem === 'signin'
      ? test.signIn === 'asking-browser' && signInPushed !== 'needs-user'
        ? 'asking-browser'
        : 'needs-user'
      : undefined

  const folder = folderPick ?? options?.folder ?? ''
  const read = head?.read ?? 0
  const single = head?.ref.kind === 'track'

  useEffect(() => {
    if (!options) void loadOptions().catch(() => {})
  }, [options, loadOptions])

  useEffect(() => {
    if (!options || formatInit.current) return
    formatInit.current = true
    if (!formatTouched.current) setFormat(formatOf(options.container))
    setBitrate(options.mp3Bitrate)
    setQuality(options.qualityRule)
  }, [options])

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

  // Tracks already downloaded: in the library, or in the folder this job would write to.
  const dups = useMemo(
    () => new Set([...(existing?.inLibrary ?? []), ...(existing?.inFolder ?? [])]),
    [existing]
  )
  const inFolder = useMemo(() => new Set(existing?.inFolder ?? []), [existing])
  const elsewhere = useMemo(
    () => [...dups].filter((i) => !inFolder.has(i)).length,
    [dups, inFolder]
  )

  // The first check selects everything that can be downloaded (skipping duplicates when asked);
  // a later one (the folder changed) only untick duplicates that newly appeared.
  useEffect(() => {
    if (step !== 'review') return
    const id = probeRef.current
    if (!id) return
    let alive = true
    const apply = async (found: SpotifyExistingResult): Promise<void> => {
      if (!alive) return
      setExisting(found)
      const skip = new Set([...found.inLibrary, ...found.inFolder])
      if (!selectedOnce.current) {
        const all = await loadAll()
        if (!alive) return
        selectedOnce.current = true
        const next = new Set<number>()
        const wanted = preselect?.length ? new Set(preselect) : null
        for (let index = 0; index < read; index++) {
          const track = all[index]
          if (!track || track.unavailable) continue
          if (wanted) {
            // Exactly the rows the browser picked, whether or not they are downloaded already.
            if (track.id && wanted.has(track.id)) {
              next.add(index)
              pickedRows.current.add(index)
            }
          } else if (dupActionRef.current === 'again' || !skip.has(index)) next.add(index)
        }
        setSelected(next)
      } else if (dupActionRef.current === 'skip') {
        setSelected(
          (prev) =>
            new Set([...prev].filter((index) => !skip.has(index) || pickedRows.current.has(index)))
        )
      }
    }
    void window.lightning
      .spotifyCheckExisting(id, folder || undefined)
      .then(apply, () => apply({ inLibrary: [], inFolder: [] }))
    return () => {
      alive = false
    }
  }, [step, folder, read, loadAll, preselect])

  const rows = useMemo<number[] | null>(() => {
    const query = search.trim().toLocaleLowerCase()
    if (!query && filter === 'all') return null
    const hits: number[] = []
    for (let index = 0; index < read; index++) {
      if (filter === 'new' && dups.has(index)) continue
      if (filter === 'downloaded' && !dups.has(index)) continue
      if (query) {
        const track = tracks[index]
        if (!track || !matches(track, query)) continue
      }
      hits.push(index)
    }
    return hits
  }, [search, filter, tracks, read, dups])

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

  const selectAll = async (): Promise<void> => {
    const all = await loadAll()
    const next = new Set<number>()
    for (let index = 0; index < read; index++) {
      const track = all[index]
      if (track && !track.unavailable && (dupAction === 'again' || !dups.has(index))) {
        next.add(index)
      }
    }
    setSelected(next)
  }

  const chooseDupAction = async (value: DupAction): Promise<void> => {
    setDupAction(value)
    dupActionRef.current = value
    if (value === 'skip') {
      setSelected((prev) => new Set([...prev].filter((index) => !dups.has(index))))
      return
    }
    const all = await loadAll()
    setSelected((prev) => {
      const next = new Set(prev)
      for (const index of dups) if (all[index] && !all[index]?.unavailable) next.add(index)
      return next
    })
  }

  const toggle = (index: number): void =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })

  const runTest = useCallback(async (index?: number): Promise<void> => {
    const id = probeRef.current
    if (!id) return
    setTesting(true)
    try {
      const result = await window.lightning.spotifyTestSource(id, index)
      if (probeRef.current !== id) return
      setTest(result)
      // Until the person picks a format, the best one this source offers is chosen, unless
      // their saved default is already something other than the original.
      const saved = formatOf(optionsRef.current?.container)
      if (result.ok && !formatTouched.current && saved === 'original') {
        setFormat(result.suggested === 'm4a' ? 'm4a' : 'original')
      }
    } catch {
      if (probeRef.current === id) {
        setTest({ provider: 'youtube', ok: false, problem: 'network', suggested: 'auto', ms: 0 })
      }
    } finally {
      setTesting(false)
    }
  }, [])

  useEffect(() => {
    if (seenArrivals.current === signInArrivals) return
    seenArrivals.current = signInArrivals
    if (testedFor.current && probeRef.current === testedFor.current) void runTest()
  }, [signInArrivals, runTest])

  // One check of the source as soon as the link is read.
  useEffect(() => {
    if (step !== 'review') return
    const id = probeRef.current
    if (!id || testedFor.current === id) return
    testedFor.current = id
    void runTest()
  }, [step, runTest])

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
    setExisting(null)
    setTest(null)
    setSelected(new Set())
    setSearch('')
    setFilter('all')
    setTracks([])
    selectedOnce.current = false
    testedFor.current = null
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

  const pickFormat = (value: Format): void => {
    formatTouched.current = true
    setFormat(value)
  }

  const start = async (): Promise<void> => {
    const id = probeRef.current
    if (!id || starting || selected.size === 0) return
    setStarting(true)
    setStartError(null)
    try {
      const result = await window.lightning.spotifyStart({
        probeId: id,
        selected: [...selected].sort((a, b) => a - b),
        dir: folder || undefined,
        container: format === 'original' ? 'auto' : format,
        mp3Bitrate: format === 'mp3' ? bitrate : undefined,
        qualityRule: quality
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

  const testTrackIndex = (): number | undefined =>
    selected.size > 0 ? Math.min(...selected) : undefined

  const countsLine = head
    ? [
        head.owner ?? '',
        single ? '' : tn(head.total, '{count} track', '{count} tracks'),
        allLoaded && stats.unavailable > 0
          ? t('{count} can’t be downloaded', { count: stats.unavailable })
          : ''
      ]
        .filter(Boolean)
        .join(' · ')
    : ''

  const total = progress?.total ?? 0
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

  const formatHint =
    format === 'original'
      ? t('Opus, about 130–160 kb/s (best, no re-encoding)')
      : format === 'm4a'
        ? test?.formats?.premium
          ? t('M4A 256 kb/s — your YouTube Music Premium sign-in allows it')
          : t('AAC, 128 kb/s (256 kb/s with YouTube Music Premium)')
        : format === 'flac' || format === 'alac'
          ? t('Lossless sources only. A lossy source is kept as it is.')
          : t('Re-encoded from the original, for older players')

  const formatChoices: Array<[Format, string]> = [
    ['original', t('Original')],
    ['m4a', 'M4A'],
    ['mp3', 'MP3']
  ]
  if (
    options?.providerOrder.some(
      (slot) => slot.enabled && LOSSLESS_CAPABLE_PROVIDERS.includes(slot.id)
    ) ||
    format === 'flac' ||
    format === 'alac'
  ) {
    formatChoices.push(['flac', 'FLAC'], ['alac', 'ALAC'])
  }

  // FLAC and ALAC are offered once a source that can give lossless is switched on.
  const losslessSource =
    options?.providerOrder.some(
      (slot) => slot.enabled && LOSSLESS_CAPABLE_PROVIDERS.includes(slot.id)
    ) ?? false

  const matchLine = (): string => {
    if (!test?.ok || !test.match || !test.track) return ''
    const values = {
      title: test.track.title,
      artist: test.track.artists[0] ?? '',
      seconds: test.match.deltaSec
    }
    const matched = test.match.topic
      ? t('Matched “{title}” by {artist} on the Topic channel, {seconds} s apart', values)
      : t('Matched “{title}” by {artist}, {seconds} s apart', values)
    const formats = [
      test.formats?.opusKbps ? t('Opus {kbps} kb/s', { kbps: test.formats.opusKbps }) : '',
      test.formats?.aacKbps ? t('AAC {kbps} kb/s', { kbps: test.formats.aacKbps }) : ''
    ].filter(Boolean)
    return [matched, ...formats].join(' · ')
  }

  const submit = (): void => {
    if (step === 'link') void run(link)
    else if (step === 'review' && !warning) void start()
  }

  return (
    <>
      <DialogHeader className="shrink-0 border-b-[0.5px] border-border px-5 py-4">
        <DialogTitle className="text-[16px] font-semibold">{title}</DialogTitle>
        <DialogDescription className="text-[12.5px]">{description}</DialogDescription>
      </DialogHeader>

      <form
        id="spotify-add-form"
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        {step === 'link' && (
          <div className={cn('flex flex-col gap-4', STEP_IN)}>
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
            {failure && (
              <div
                role="alert"
                className="flex flex-col items-center gap-2 rounded-xl border-[0.5px] border-border px-4 py-6 text-center"
              >
                <WarningCircle aria-hidden className="size-6 text-[var(--color-danger)]" />
                <p className="max-w-sm text-[12.5px] text-muted-foreground">{failure.text}</p>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={!link.trim()}
                    onClick={() => void run(link)}
                  >
                    {t('Try again')}
                  </Button>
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
              </div>
            )}
          </div>
        )}

        {step === 'reading' && (
          <div className={cn('flex flex-col gap-3', STEP_IN)} aria-busy="true">
            <div role="status" aria-live="polite" className="flex flex-col gap-2">
              <div className="flex items-center gap-2 text-[12.5px] text-muted-foreground">
                <Loader2 aria-hidden className="size-4 shrink-0 animate-spin" />
                <span className="tabular-nums">{readingText()}</span>
              </div>
              <Progress
                value={total > 0 ? Math.min(100, ((progress?.loaded ?? 0) / total) * 100) : null}
                aria-label={t('Reading progress')}
                className="gap-0"
              />
            </div>
            <div aria-hidden className="flex gap-3 rounded-xl border-[0.5px] border-border p-3">
              <div className="size-16 shrink-0 animate-pulse rounded-lg bg-muted" />
              <div className="flex flex-1 flex-col gap-2 pt-1">
                <div className="h-3.5 w-2/3 animate-pulse rounded bg-muted" />
                <div className="h-3 w-1/3 animate-pulse rounded bg-muted" />
                <div className="h-3 w-1/2 animate-pulse rounded bg-muted" />
              </div>
            </div>
            <div aria-hidden className="flex flex-col rounded-xl border-[0.5px] border-border">
              {Array.from({ length: 6 }, (_, k) => (
                <div key={k} className="flex h-[52px] items-center gap-3 px-3">
                  <div className="size-4 animate-pulse rounded bg-muted" />
                  <div className="flex flex-1 flex-col gap-1.5">
                    <div
                      className="h-3 animate-pulse rounded bg-muted"
                      style={{ width: `${55 + ((k * 13) % 30)}%` }}
                    />
                    <div className="h-2.5 w-1/4 animate-pulse rounded bg-muted" />
                  </div>
                  <div className="h-3 w-8 animate-pulse rounded bg-muted" />
                </div>
              ))}
            </div>
          </div>
        )}

        {step === 'review' && head && (
          // The body scrolls as a whole; nothing in it shrinks, and the track list takes what is left.
          <div className={cn('flex flex-auto shrink-0 flex-col gap-3 [&>*]:shrink-0', STEP_IN)}>
            <div className="flex gap-3 rounded-xl border-[0.5px] border-border p-3">
              {head.coverUrl ? (
                <img
                  src={head.coverUrl}
                  alt=""
                  className="size-16 shrink-0 rounded-lg bg-muted object-cover"
                />
              ) : (
                <div className="size-16 shrink-0 rounded-lg bg-muted" />
              )}
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <span dir="auto" className="line-clamp-2 text-[13.5px] font-medium">
                  {head.title}
                </span>
                {countsLine && (
                  <span dir="auto" className="truncate text-[12px] text-muted-foreground">
                    {countsLine}
                  </span>
                )}
                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  <SourceChip result={test} checking={testing} />
                  {head.partial && (
                    <Tooltip>
                      <TooltipTrigger render={<span />}>
                        <Badge variant="outline">
                          {t('Partial (first {read})', { read: head.read })}
                        </Badge>
                      </TooltipTrigger>
                      <TooltipContent>
                        {t(
                          'Spotify returned only {read} of {total} tracks. Lightning can’t read the rest.',
                          { read: head.read, total: head.total }
                        )}
                      </TooltipContent>
                    </Tooltip>
                  )}
                  {head.source !== 'api' && (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-label={t('Read without a Spotify key')}
                            className="rounded-full text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
                          />
                        }
                      >
                        <Info aria-hidden className="size-3.5" />
                      </TooltipTrigger>
                      <TooltipContent>
                        {t('Read from Spotify’s web player, so some details may be missing.')}
                      </TooltipContent>
                    </Tooltip>
                  )}
                </div>
              </div>
            </div>

            {dups.size > 0 && (
              <div
                role="status"
                className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border-[0.5px] border-[color-mix(in_oklch,var(--color-accent)_45%,transparent)] bg-[color-mix(in_oklch,var(--color-accent)_10%,transparent)] px-3 py-2"
              >
                <div className="flex min-w-0 flex-1 basis-56 flex-col text-[12.5px]">
                  <span className="font-medium">
                    {tn(
                      dups.size,
                      '{count} track is already downloaded',
                      '{count} tracks are already downloaded'
                    )}
                  </span>
                  <span className="text-[11.5px] text-muted-foreground">
                    {t('{n} in this folder · {m} elsewhere in your Spotify downloads', {
                      n: inFolder.size,
                      m: elsewhere
                    })}
                  </span>
                </div>
                <ToggleGroup
                  aria-label={t('Tracks that are already downloaded')}
                  value={[dupAction]}
                  onValueChange={(values) => {
                    if (values[0]) void chooseDupAction(values[0] as DupAction)
                  }}
                  size="sm"
                  spacing={0.5}
                  className="bg-secondary p-0.5"
                >
                  <ToggleGroupItem value="skip">{t('Skip them')}</ToggleGroupItem>
                  <ToggleGroupItem value="again">{t('Download again')}</ToggleGroupItem>
                </ToggleGroup>
              </div>
            )}

            {!single && (
              <div className="flex grow flex-col gap-2">
                <div className="flex flex-col gap-2 bg-background">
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
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') event.preventDefault()
                      }}
                      className="h-9 ps-8 text-[12.5px]"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
                    <ToggleGroup
                      aria-label={t('Show')}
                      value={[filter]}
                      onValueChange={(values) => {
                        if (values[0]) setFilter(values[0] as Filter)
                      }}
                      size="sm"
                      spacing={0.5}
                      className="bg-secondary p-0.5"
                    >
                      <ToggleGroupItem value="all">{t('All')}</ToggleGroupItem>
                      <ToggleGroupItem value="new">{t('New')}</ToggleGroupItem>
                      <ToggleGroupItem value="downloaded">
                        {t('Already downloaded')}
                      </ToggleGroupItem>
                    </ToggleGroup>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => void selectAll()}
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
                    <span aria-live="polite" className="ms-auto tabular-nums text-muted-foreground">
                      {t('{count} selected', { count: selected.size })}
                    </span>
                  </div>
                </div>
                <TrackPicker
                  rows={rows}
                  count={rows ? rows.length : read}
                  tracks={tracks}
                  selected={selected}
                  dups={dups}
                  inFolder={inFolder}
                  onToggle={toggle}
                  onVisible={onVisible}
                />
              </div>
            )}

            <div className="flex flex-col divide-y-[0.5px] divide-border rounded-xl border-[0.5px] border-border text-[12.5px]">
              <div className="flex items-center gap-3 px-3 py-2.5">
                <span className="w-16 shrink-0 text-muted-foreground">{t('Save to')}</span>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <span dir="ltr" className="min-w-0 flex-1 truncate text-start">
                        {folder ? middle(folder) : t('Downloads')}
                      </span>
                    }
                  />
                  {folder && <TooltipContent>{folder}</TooltipContent>}
                </Tooltip>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => void chooseFolder()}
                >
                  <FolderOpen />
                  {t('Change')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('Options')}
                  onClick={() => setOptionsOpen(true)}
                >
                  <SlidersHorizontal />
                </Button>
              </div>

              <div className="flex flex-col gap-1.5 px-3 py-2.5">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="w-16 shrink-0 text-muted-foreground">{t('Format')}</span>
                  <ToggleGroup
                    aria-label={t('Format')}
                    value={[format]}
                    onValueChange={(values) => {
                      if (values[0]) pickFormat(values[0] as Format)
                    }}
                    size="sm"
                    spacing={0.5}
                    className="bg-secondary p-0.5"
                  >
                    {formatChoices.map(([value, label]) => {
                      const suggested =
                        test?.ok === true &&
                        (test.suggested === 'm4a' ? value === 'm4a' : value === 'original')
                      return (
                        <ToggleGroupItem key={value} value={value}>
                          {label}
                          {suggested && (
                            <>
                              <span
                                aria-hidden
                                title={t('Suggested')}
                                className="size-1.5 rounded-full bg-[var(--color-success)]"
                              />
                              <span className="sr-only">{t('Suggested')}</span>
                            </>
                          )}
                        </ToggleGroupItem>
                      )
                    })}
                  </ToggleGroup>
                  {format === 'mp3' && (
                    <label className="flex items-center gap-1.5 text-muted-foreground">
                      {t('MP3 quality')}
                      <select
                        className={SELECT}
                        value={bitrate}
                        onChange={(event) =>
                          setBitrate(Number(event.target.value) as SpotifyMp3Bitrate)
                        }
                      >
                        {SPOTIFY_MP3_BITRATES.map((kbps) => (
                          <option key={kbps} value={kbps}>
                            {t('{kbps} kb/s', { kbps })}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <label className="flex items-center gap-1.5 text-muted-foreground">
                    {t('Quality')}
                    <select
                      className={SELECT}
                      value={quality}
                      onChange={(event) => setQuality(event.target.value as SpotifyQualityRule)}
                    >
                      <option value="fastest">{t('Fastest')}</option>
                      <option value="best">{t('Best available')}</option>
                      <option value="lossless-only" disabled={!losslessSource}>
                        {t('Lossless only')}
                      </option>
                    </select>
                  </label>
                </div>
                <p className="ps-[calc(4rem+0.75rem)] text-[11.5px] text-muted-foreground">
                  {formatHint}
                </p>
              </div>

              <div className="flex flex-col gap-1.5 px-3 py-2.5">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="w-16 shrink-0 text-muted-foreground">{t('Source')}</span>
                  <span className="font-medium">
                    {options ? sourcesLine(options.providerOrder) : t('YouTube Music')}
                  </span>
                  <SourceChip result={test} checking={testing} />
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="ms-auto"
                    disabled={testing}
                    onClick={() => void runTest(testTrackIndex())}
                  >
                    {t('Test')}
                  </Button>
                </div>
                {matchLine() && (
                  <p
                    dir="auto"
                    className="ps-[calc(4rem+0.75rem)] text-[11.5px] text-muted-foreground"
                  >
                    {matchLine()}
                  </p>
                )}
                {test?.problem === 'signin' && (
                  <div className="flex flex-col gap-2 ps-[calc(4rem+0.75rem)]">
                    <p role="status" className="text-[11.5px] text-muted-foreground">
                      {t('You can start now. Downloads will wait until you sign in to YouTube.')}
                    </p>
                    <SourceSignIn signIn={signInNow} onFixed={() => runTest(testTrackIndex())} />
                  </div>
                )}
                <p className="ps-[calc(4rem+0.75rem)] text-[11.5px] text-muted-foreground">
                  {t('More sources are coming: your own server or tool.')}
                </p>
              </div>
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
          </div>
        )}
      </form>

      <DialogFooter className="mx-0 mb-0 shrink-0 flex-row justify-end gap-2 border-t-[0.5px] border-border px-5 py-3">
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
            <Button type="submit" form="spotify-add-form" disabled={!link.trim()}>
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
              type="submit"
              form="spotify-add-form"
              disabled={starting || selected.size === 0}
            >
              <Download />
              {single
                ? t('Download track')
                : tn(selected.size, 'Download {count} track', 'Download {count} tracks')}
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
  dups: Set<number>
  inFolder: Set<number>
  onToggle: (index: number) => void
  onVisible: (first: number, last: number) => void
}

/** The virtual list of tracks; only the rows on screen are in the DOM. */
function TrackPicker({
  rows,
  count,
  tracks,
  selected,
  dups,
  inFolder,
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
      <div className="flex min-h-60 grow basis-72 items-center justify-center rounded-xl border-[0.5px] border-border text-[12.5px] text-muted-foreground">
        {t('No tracks match.')}
      </div>
    )
  }

  return (
    <div
      ref={scroller}
      role="group"
      aria-label={t('Tracks')}
      className="relative min-h-60 shrink-0 grow basis-72 overflow-y-auto rounded-xl border-[0.5px] border-border"
    >
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
        {items.map((item) => {
          const index = rows ? rows[item.index] : item.index
          const track = tracks[index]
          const unavailable = track?.unavailable
          const downloaded = dups.has(index)
          return (
            <div
              key={item.key}
              onClick={() => track && !unavailable && onToggle(index)}
              className={cn(
                'absolute inset-x-0 top-0 flex items-center gap-3 px-3 text-[12.5px] transition-colors',
                track && !unavailable && 'cursor-pointer hover:bg-muted/60',
                unavailable && 'opacity-60'
              )}
              style={{ height: ROW_HEIGHT, transform: `translateY(${item.start}px)` }}
            >
              <Checkbox
                checked={selected.has(index)}
                disabled={!track || !!unavailable}
                onClick={(event) => event.stopPropagation()}
                onCheckedChange={() => onToggle(index)}
                aria-label={track?.title ?? t('Track {number}', { number: index + 1 })}
              />
              <span dir="ltr" className="w-8 shrink-0 text-end tabular-nums text-muted-foreground">
                {index + 1}
              </span>
              <div className="flex min-w-0 flex-1 flex-col">
                <span dir="auto" className="truncate">
                  {track?.title ?? '…'}
                </span>
                {track && (
                  <span dir="auto" className="truncate text-[11.5px] text-muted-foreground">
                    {track.artists.join(', ')}
                  </span>
                )}
              </div>
              {unavailable ? (
                <Tooltip>
                  <TooltipTrigger render={<span className="shrink-0" />}>
                    <Badge variant="outline">{unavailableText(unavailable)}</Badge>
                  </TooltipTrigger>
                  <TooltipContent>{unavailableText(unavailable)}</TooltipContent>
                </Tooltip>
              ) : downloaded ? (
                <Badge variant="secondary">
                  {inFolder.has(index) ? t('In this folder') : t('Downloaded before')}
                </Badge>
              ) : null}
              {track && (
                <span
                  dir="ltr"
                  className="w-10 shrink-0 text-end tabular-nums text-[11.5px] text-muted-foreground"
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
