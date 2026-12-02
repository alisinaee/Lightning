import { t } from '@shared/i18n/react'
import { CaretDown, CircleNotch } from '@phosphor-icons/react'
import { useState } from 'react'
import type { SpotifySignIn } from '@shared/spotify'
import { cn } from 'cn'
import type { SettingsPage } from '../SettingsDialog'
import { YoutubeSignInFix } from '../youtube/YoutubeSignInFix'
import {
  BrowserSignInButton,
  BrowserSignInNoAnswer,
  BrowserSignInWaiting
} from '../youtube/BrowserSignIn'
import { useBrowserSignIn } from '../youtube/useBrowserSignIn'

/** Calm one-liner while Lightning gets fresh YouTube cookies from the browser extension. */
export function AskingBrowserLine({ className }: { className?: string }): React.JSX.Element {
  return (
    <p
      role="status"
      className={cn('flex items-center gap-2 text-[11.5px] text-muted-foreground', className)}
    >
      <CircleNotch aria-hidden className="size-3.5 shrink-0 motion-safe:animate-spin" />
      {t('Getting a fresh sign-in from your browser…')}
    </p>
  )
}

/** Inside the add dialog's Source row: the browser is asked first; the fix, when it is needed, is
 * one line until the person opens it, so it never pushes the track list out of view. */
export function SourceSignIn({
  signIn,
  onFixed,
  onOpenSettings
}: {
  signIn: SpotifySignIn | undefined
  onFixed: () => void | Promise<void>
  onOpenSettings?: (page?: SettingsPage) => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const fromBrowser = useBrowserSignIn()
  if (signIn === 'asking-browser' || fromBrowser.state === 'waiting') {
    return fromBrowser.state === 'waiting' ? <BrowserSignInWaiting /> : <AskingBrowserLine />
  }
  const showFix = open || fromBrowser.state === 'no-answer'
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <BrowserSignInButton state={fromBrowser.state} start={fromBrowser.start} />
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="flex w-fit items-center gap-1.5 rounded-md text-start text-[11.5px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <CaretDown
            aria-hidden
            className={cn('size-3 shrink-0', !open && '-rotate-90 rtl:rotate-90')}
          />
          <span>{t('YouTube needs a sign-in')}</span>
          <span aria-hidden>·</span>
          <span className="font-medium text-foreground underline-offset-2 hover:underline">
            {t('Fix…')}
          </span>
        </button>
      </div>
      {fromBrowser.state === 'no-answer' && <BrowserSignInNoAnswer />}
      {showFix && <YoutubeSignInFix onFixed={onFixed} onOpenSettings={onOpenSettings} />}
    </div>
  )
}
