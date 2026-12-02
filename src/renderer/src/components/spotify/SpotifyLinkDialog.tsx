import { t } from '@shared/i18n/react'
import { useState } from 'react'
import { MagnifyingGlass } from '@phosphor-icons/react'
import { describeError } from '../../utils/format'
import { Button } from '../ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../ui/dialog'
import { Input } from '../ui/input'
import { useSpotifyStore } from '../../store/useSpotifyStore'

const looksLikeLink = (value: string): boolean => /^https?:\/\/[^\s/]+\.[^\s]+$/i.test(value.trim())

/** For a track no source found (or found wrong): the user pastes a YouTube, SoundCloud or other
 * page link, and the track downloads from it. Open while the store's `linkTarget` is set. */
export function SpotifyLinkDialog(): React.JSX.Element {
  const target = useSpotifyStore((store) => store.linkTarget)
  const setTarget = useSpotifyStore((store) => store.setLinkTarget)
  const setSource = useSpotifyStore((store) => store.setSource)
  const [url, setUrl] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // A new track starts from its own link (or an empty field), set while rendering.
  const [shownFor, setShownFor] = useState(target)
  if (shownFor !== target) {
    setShownFor(target)
    setUrl(target?.current ?? '')
    setError(null)
  }

  const close = (): void => setTarget(null)
  const query = target ? `${target.artists} ${target.title}`.trim() : ''

  const submit = async (link: string | null): Promise<void> => {
    if (!target) return
    setBusy(true)
    setError(null)
    try {
      const ok = await setSource(target.jobId, target.index, link)
      if (!ok) setError(t('This track is downloading. Try again when it stops.'))
      else close()
    } catch (failure) {
      setError(describeError(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('Use my own link')}</DialogTitle>
          <DialogDescription>
            {target &&
              t(
                'Paste a YouTube or SoundCloud link for {track}. Lightning downloads it as this track, with its name, cover and tags.',
                { track: `⁨${target.title}⁩` }
              )}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            if (looksLikeLink(url)) void submit(url.trim())
          }}
        >
          <Input
            autoFocus
            aria-label={t('Link')}
            placeholder="https://www.youtube.com/watch?v=…"
            dir="ltr"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            className="font-mono"
          />
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
            <a
              href={`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-[var(--color-accent)] hover:underline"
            >
              <MagnifyingGlass size={13} />
              {t('Search YouTube')}
            </a>
            <a
              href={`https://soundcloud.com/search/sounds?q=${encodeURIComponent(query)}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-[var(--color-accent)] hover:underline"
            >
              <MagnifyingGlass size={13} />
              {t('Search SoundCloud')}
            </a>
          </div>
          {error && <div className="text-[12px] text-[var(--color-danger)]">{error}</div>}
          <DialogFooter>
            {target?.current && (
              <Button
                type="button"
                variant="ghost"
                className="me-auto"
                disabled={busy}
                onClick={() => void submit(null)}
              >
                {t('Search again instead')}
              </Button>
            )}
            <Button type="button" variant="secondary" onClick={close}>
              {t('Cancel')}
            </Button>
            <Button type="submit" disabled={busy || !looksLikeLink(url)}>
              {t('Download from this link')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
