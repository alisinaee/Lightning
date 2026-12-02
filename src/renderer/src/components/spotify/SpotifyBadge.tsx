import { t } from '@shared/i18n/react'
import { cn } from 'cn'
import type { SpotifyProviderId } from '@shared/spotify'
import { providerName } from './spotifyRowModel'

/** A track's quality, as a small badge: lossless in the accent colour, lossy in neutral. The
 * visible text is short; the label is said in full words for screen readers. */
export function SpotifyBadge({
  quality,
  lossless,
  provider
}: {
  /** e.g. 'OPUS 141k' or 'FLAC 24/96', from ffmpeg's stream information. */
  quality: string
  lossless?: boolean
  provider?: SpotifyProviderId
}): React.JSX.Element {
  const source = providerName(provider)
  const visible = lossless ? t('Lossless') : source
  const spoken = lossless
    ? t('{format}, lossless', { format: quality })
    : source
      ? t('{format}, lossy, from {source}', { format: quality, source })
      : t('{format}, lossy', { format: quality })
  return (
    <span
      dir="ltr"
      aria-label={spoken}
      className={cn(
        'inline-flex max-w-full items-center truncate rounded-sm px-1.5 py-px font-mono text-[10.5px] leading-4 font-medium',
        lossless
          ? 'border border-primary text-primary'
          : 'border border-border text-muted-foreground'
      )}
    >
      <span aria-hidden="true" className="truncate">
        {quality}
        {visible && ` · ${visible}`}
      </span>
    </span>
  )
}
