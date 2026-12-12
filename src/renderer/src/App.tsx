import { t } from '@shared/i18n/react'
import type { DownloadState, FinishedDownload, RequestExtras } from '@shared/types'
import { lazy, Suspense, useEffect } from 'react'
import { AppSidebar } from './components/AppSidebar'
import { FirstRunIntro } from './components/FirstRunIntro'
import { OnboardingTour } from './components/OnboardingTour'
import { SimBanner } from './components/lab/SimBanner'
import { NetworkBindingDialog } from './components/NetworkBindingDialog'
import { GroupDialog } from './components/GroupDialog'
import { MultiLinkDialog } from './components/MultiLinkDialog'
import { NewDownloadDialog } from './components/NewDownloadDialog'
import type { SettingsPage } from './components/SettingsDialog'
import { reloadSavedSettings } from './utils/syncSettings'
import { StatusBar } from './components/StatusBar'
import { TitleBar } from './components/TitleBar'
import { UpdateDialog } from './components/UpdateDialog'
import { TelegramAddDialog } from './components/telegram/TelegramAddDialog'
import { TelegramExportDialog } from './components/telegram/TelegramExportDialog'
import { TelegramLoginDialog } from './components/telegram/TelegramLoginDialog'
import { TooltipProvider } from './components/ui/tooltip'
import { useDownloadEvents } from './hooks/useDownloadEvents'
import { useLabEvents } from './hooks/useLabEvents'
import { useTelegramEvents } from './hooks/useTelegramEvents'
import { useYoutubeEvents } from './hooks/useYoutubeEvents'
import { useSpotifyEvents } from './hooks/useSpotifyEvents'
import { useNetworkEvents } from './hooks/useNetworks'
import { useNewDownloadShortcuts, useOpenedLinks } from './hooks/useOpenedLinks'
import { CompleteScreen } from './screens/CompleteScreen'
import { DownloadingScreen } from './screens/DownloadingScreen'
import { DownloadsScreen } from './screens/DownloadsScreen'
import { ErrorScreen } from './screens/ErrorScreen'
import { useYoutubeStore } from './store/useYoutubeStore'
import { useSpotifyStore } from './store/useSpotifyStore'
import { useTelegramStore } from './store/useTelegramStore'
import { useLogsStore } from './store/useLogsStore'
import { useAppStore } from './store/useAppStore'

// Rarely opened: loaded on first use, so the main screen starts without them.
const TestLab = lazy(() => import('./components/lab/TestLab').then((m) => ({ default: m.TestLab })))
const TelegramScreen = lazy(() =>
  import('./screens/TelegramScreen').then((m) => ({ default: m.TelegramScreen }))
)
const YouTubeScreen = lazy(() =>
  import('./screens/YouTubeScreen').then((m) => ({ default: m.YouTubeScreen }))
)
const SpotifyScreen = lazy(() =>
  import('./screens/SpotifyScreen').then((m) => ({ default: m.SpotifyScreen }))
)

function assertNever(status: never): never {
  throw new Error(`Unhandled download status: ${String(status)}`)
}

/** One screen per download.status — a switch with an assertNever default so a new
 * DownloadStatus value is a compile error here instead of silently falling into whichever branch
 * happened to be last. */
function renderDownload(download: DownloadState | FinishedDownload): React.JSX.Element {
  if ('unitsWritten' in download) return <CompleteScreen download={download} />
  switch (download.status) {
    case 'queued':
    case 'downloading':
    case 'paused':
      return <DownloadingScreen download={download} />
    case 'completed':
      return <CompleteScreen download={download} />
    case 'error':
    case 'cancelled':
      return <ErrorScreen download={download} />
    default:
      return assertNever(download.status)
  }
}

/** The download shown, or the list. Only this re-renders on a progress update: App, the title
 * bar, the status bar and the dialogs around it don't. */
function CurrentScreen({
  onOpenSettings
}: {
  onOpenSettings: (page?: SettingsPage) => void
}): React.JSX.Element {
  // Just the one shown: an update to any other download leaves this selector's result alone.
  // A download that's gone (removed, deleted) leaves the list showing.
  const shown = useAppStore((store) => {
    const { view } = store
    if (view.name !== 'download') return null
    return store.downloads[view.id] ?? store.history.find((entry) => entry.id === view.id) ?? null
  })
  const viewName = useAppStore((store) => store.view.name)

  if (viewName === 'telegram')
    return (
      <Suspense fallback={null}>
        <TelegramScreen onOpenSettings={onOpenSettings} />
      </Suspense>
    )
  if (viewName === 'youtube')
    return (
      <Suspense fallback={null}>
        <YouTubeScreen onOpenSettings={onOpenSettings} />
      </Suspense>
    )
  if (viewName === 'spotify')
    return (
      <Suspense fallback={null}>
        <SpotifyScreen onOpenSettings={onOpenSettings} />
      </Suspense>
    )

  const cancelled = shown && !('unitsWritten' in shown) && shown.status === 'cancelled'
  return shown && !cancelled ? (
    renderDownload(shown)
  ) : (
    <DownloadsScreen onOpenSettings={onOpenSettings} />
  )
}

function App(): React.JSX.Element {
  useDownloadEvents()
  useOpenedLinks()
  useNewDownloadShortcuts()
  useNetworkEvents()
  useLabEvents()
  useTelegramEvents()
  useYoutubeEvents()
  useSpotifyEvents()

  const checkForUpdate = useAppStore((store) => store.checkForUpdate)
  const sidebarHidden = useAppStore((store) => store.sidebarHidden)
  const sectionName = useAppStore((store) => store.view.name)
  // Telegram, YouTube and Spotify each take their own brand accent inside their tab. It is set on
  // the root so dialogs, which render outside this tree, pick it up too.
  const sectionAccent =
    sectionName === 'telegram'
      ? '#229ed9'
      : sectionName === 'youtube'
        ? '#e53935'
        : sectionName === 'spotify'
          ? '#1db954'
          : undefined
  // Black text on Spotify's green (white on it is 2.0:1; black is 10.3:1).
  const sectionOnAccent = sectionName === 'spotify' ? '#000000' : '#ffffff'
  useEffect(() => {
    const root = document.documentElement.style
    if (!sectionAccent) return
    root.setProperty('--color-accent', sectionAccent)
    root.setProperty('--color-accent-onsolid', sectionOnAccent)
    return () => {
      root.removeProperty('--color-accent')
      root.removeProperty('--color-accent-onsolid')
    }
  }, [sectionAccent, sectionOnAccent])
  const openSettings = (page?: SettingsPage): void => {
    void window.lightning.openSettingsWindow(page)
  }

  // Settings saved in its window: read them again.
  useEffect(() => window.lightning.onSettingsRefresh(reloadSavedSettings), [])

  useEffect(() => {
    window.lightning.setZoom(window.lightning.initialState.prefs.uiScale)
    document.documentElement.dataset.accent = window.lightning.initialState.prefs.accent
    checkForUpdate()
  }, [checkForUpdate])

  useEffect(() => {
    return window.lightning.onAppCommand((command, argument) => {
      const store = useAppStore.getState()
      if (command === 'new-download') store.openNewDownload()
      else if (command === 'youtube-link') {
        // From the clipboard: a YouTube link to choose a quality for in the add dialog.
        store.setView({ name: 'youtube' })
        if (argument) useYoutubeStore.getState().openLink(argument)
      } else if (command === 'youtube-offer') {
        // From the browser extension: a video to confirm in the YouTube add dialog before it downloads.
        store.setView({ name: 'youtube' })
        try {
          const parsed = JSON.parse(argument ?? '') as {
            id?: unknown
            url?: unknown
            title?: unknown
          }
          if (typeof parsed.id === 'string' && typeof parsed.url === 'string') {
            useYoutubeStore.getState().openOffer({
              id: parsed.id,
              url: parsed.url,
              title: typeof parsed.title === 'string' ? parsed.title : parsed.url
            })
          }
        } catch {
          // A malformed offer is ignored; the person can still paste the link.
        }
      } else if (command === 'several-links') {
        // From the browser extension: the links it found on the page, with its cookies.
        let seed: { links: string[]; extras?: RequestExtras } | undefined
        let fromClipboard = false
        try {
          const parsed: unknown = argument ? JSON.parse(argument) : null
          if (
            parsed &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as { links?: unknown }).links)
          ) {
            seed = parsed as { links: string[]; extras?: RequestExtras }
            fromClipboard = (parsed as { fromClipboard?: unknown }).fromClipboard === true
          }
        } catch {
          seed = undefined
        }
        store.openMultiLinks(seed, fromClipboard)
      } else if (command === 'spotify-link') {
        // A Spotify link for the add dialog to read: plain text (the clipboard), or JSON with the
        // Spotify track ids the browser extension picked.
        store.setView({ name: 'spotify' })
        let url = argument ?? undefined
        let preselect: string[] | undefined
        if (url?.startsWith('{')) {
          try {
            const parsed = JSON.parse(url) as { url?: unknown; preselect?: unknown }
            if (typeof parsed.url === 'string') {
              url = parsed.url
              if (Array.isArray(parsed.preselect)) {
                preselect = parsed.preselect.filter((id): id is string => typeof id === 'string')
              }
            }
          } catch {
            // Not JSON after all: it is taken as the link.
          }
        }
        useSpotifyStore.getState().openAdd(url, preselect)
      } else if (command === 'focus-job') {
        // A row of the browser extension's Recent list: that section, and the job for Spotify.
        try {
          const parsed = JSON.parse(argument ?? '') as { kind?: unknown; id?: unknown }
          if (parsed.kind === 'spotify') {
            store.setView({ name: 'spotify' })
            if (typeof parsed.id === 'string') void useSpotifyStore.getState().watch(parsed.id)
          } else if (parsed.kind === 'youtube') store.setView({ name: 'youtube' })
          else if (parsed.kind === 'telegram') store.setView({ name: 'telegram', kind: null })
          else if (parsed.kind === 'download' && typeof parsed.id === 'string')
            store.setView({ name: 'download', id: parsed.id })
          else store.setView({ name: 'list' })
        } catch {
          // A malformed command is ignored.
        }
      } else if (command === 'telegram-links') {
        // From the clipboard: the Telegram message links that were copied.
        let links: string[] = []
        let fromClipboard = false
        try {
          const parsed: unknown = argument ? JSON.parse(argument) : null
          const found = (parsed as { links?: unknown } | null)?.links
          if (Array.isArray(found)) links = found.filter((link) => typeof link === 'string')
          fromClipboard = (parsed as { fromClipboard?: unknown } | null)?.fromClipboard === true
        } catch {
          links = []
        }
        store.setView({ name: 'telegram', kind: null })
        useTelegramStore.getState().openAdd(links, fromClipboard)
      } else if (command === 'open-telegram') store.setView({ name: 'telegram', kind: null })
      else if (command === 'open-youtube') store.setView({ name: 'youtube' })
      else if (command === 'open-spotify') store.setView({ name: 'spotify' })
      else if (command === 'settings') openSettings()
      else if (command === 'limits') store.openLimitsDialog()
      else if (command === 'tour') window.dispatchEvent(new Event('lightning:start-tour'))
      else if (command === 'intro') window.dispatchEvent(new Event('lightning:start-intro'))
      else if (command === 'open-download' && argument)
        store.setView({ name: 'download', id: argument })
      else if (command === 'check-update') {
        // A check the person asked for from the menu: it says what it found.
        void store.checkForUpdateNow().then((result) => {
          if (result === 'available') {
            useAppStore.setState((state) => ({
              availableUpdate: state.availableUpdate && {
                ...state.availableUpdate,
                dismissed: false
              }
            }))
          } else {
            window.alert(
              result === 'current'
                ? t('You have the latest version ({version}).', {
                    version: window.lightning.initialState.version
                  })
                : t('Couldn’t reach GitHub. Check your connection and try again.')
            )
          }
        })
      } else if (command === 'logs') useLogsStore.getState().setOpen(true)
      else if (command === 'pause-all' || command === 'resume-all') {
        for (const download of Object.values(store.downloads)) {
          if (
            command === 'pause-all' &&
            (download.status === 'downloading' || download.status === 'queued')
          ) {
            void window.lightning.pauseDownload(download.id)
          }
          if (command === 'resume-all' && download.status === 'paused') {
            void window.lightning.resumeDownload(download.id)
          }
        }
      }
    })
  }, [])

  return (
    <TooltipProvider>
      <div className="flex h-full flex-col">
        <TitleBar />
        <FirstRunIntro />
        <OnboardingTour />
        <SimBanner />
        <div className="flex min-h-0 flex-1">
          {!sidebarHidden && <AppSidebar />}
          <div
            key={
              sectionName === 'telegram' || sectionName === 'youtube' || sectionName === 'spotify'
                ? sectionName
                : 'downloads'
            }
            className="lightning-screen min-h-0 min-w-0 flex-1"
          >
            <CurrentScreen onOpenSettings={openSettings} />
          </div>
        </div>
        <StatusBar />
        <NewDownloadDialog />
        <MultiLinkDialog />
        <GroupDialog />
        <TelegramAddDialog />
        <TelegramExportDialog />
        <TelegramLoginDialog />
        <UpdateDialog />
        <NetworkBindingDialog />
        {window.lightning.initialState.labEnabled && (
          <Suspense fallback={null}>
            <TestLab />
          </Suspense>
        )}
      </div>
    </TooltipProvider>
  )
}

export default App
