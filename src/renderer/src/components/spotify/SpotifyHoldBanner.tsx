import { t } from '@shared/i18n/react'
import { CircleNotch, HardDrives, WifiSlash } from '@phosphor-icons/react'
import type { SpotifyHold } from '@shared/spotify'
import { Button } from '../ui/button'
import type { SettingsPage } from '../SettingsDialog'
import { AskingBrowserLine } from './SpotifySignInNotice'
import { YoutubeSignInFix } from '../youtube/YoutubeSignInFix'
import { useSpotifyStore } from '../../store/useSpotifyStore'

/** Above the list while the whole queue is held: why, and what the person can do about it. One
 * banner for the queue, not one per track. */
export function SpotifyHoldBanner({
  hold,
  onOpenSettings
}: {
  hold: SpotifyHold
  onOpenSettings?: (page?: SettingsPage) => void
}): React.JSX.Element {
  const releaseHold = useSpotifyStore((store) => store.releaseHold)
  const signIn = useSpotifyStore((store) => store.signIn)
  if (hold === 'youtube-signin') {
    if (signIn === 'asking-browser') {
      return (
        <div className="border-b-[0.5px] border-border px-3 py-2.5">
          <AskingBrowserLine />
        </div>
      )
    }
    return (
      <div className="border-b-[0.5px] border-border px-3 pb-3">
        <YoutubeSignInFix onFixed={() => releaseHold()} onOpenSettings={onOpenSettings} />
      </div>
    )
  }
  const content =
    hold === 'offline'
      ? {
          icon: WifiSlash,
          title: t('Spotify is unreachable'),
          text: t('Lightning tries again by itself. You can also try now.'),
          action: t('Try now')
        }
      : hold === 'disk-full'
        ? {
            icon: HardDrives,
            title: t('The disk is full'),
            text: t('Free some space, then Resume.'),
            action: t('Resume')
          }
        : {
            icon: CircleNotch,
            title: t('Waiting for the YouTube engine'),
            text: t('The downloads start as soon as it is ready.'),
            action: null
          }
  const Icon = hold === 'engine' ? CircleNotch : content.icon
  return (
    <div className="border-b-[0.5px] border-border px-3 pb-3">
      <div
        role={hold === 'engine' ? 'status' : 'alert'}
        className="mt-2 flex items-center gap-2.5 rounded-xl border-[0.5px] border-border bg-card p-3.5 text-foreground"
      >
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <Icon
            className={hold === 'engine' ? 'size-[18px] motion-safe:animate-spin' : 'size-[18px]'}
          />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold">{content.title}</div>
          <div className="text-[12px] leading-snug text-muted-foreground">{content.text}</div>
        </div>
        {content.action && (
          <Button type="button" size="sm" variant="secondary" onClick={() => void releaseHold()}>
            {content.action}
          </Button>
        )}
      </div>
    </div>
  )
}
