import { t } from '@shared/i18n/react'
import { CircleNotch, Globe } from '@phosphor-icons/react'
import type { BrowserSignInState } from './useBrowserSignIn'
import { Button } from '../ui/button'

export function BrowserSignInWaiting(): React.JSX.Element {
  return (
    <p role="status" className="flex items-center gap-2 text-[11.5px] text-muted-foreground">
      <CircleNotch aria-hidden className="size-3.5 shrink-0 motion-safe:animate-spin" />
      {t('Getting a fresh sign-in from your browser…')}
    </p>
  )
}

export function BrowserSignInNoAnswer(): React.JSX.Element {
  return (
    <p role="status" className="text-[11.5px] leading-snug text-muted-foreground">
      {t('No answer from the Lightning extension. Is it installed and turned on in this browser?')}
    </p>
  )
}

export function BrowserSignInButton({
  state,
  start,
  size = 'sm'
}: {
  state: BrowserSignInState
  start: () => Promise<void>
  size?: 'sm' | 'default'
}): React.JSX.Element {
  return (
    <Button
      type="button"
      size={size}
      disabled={state === 'waiting'}
      onClick={() => void start()}
      className="w-fit"
    >
      <Globe />
      {t('Get sign-in from browser')}
    </Button>
  )
}
