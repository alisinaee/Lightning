import { t } from '@shared/i18n/react'
import { cn } from 'cn'
import { isHiRes, type SpotifyProviderId } from '@shared/spotify'
import { providerName } from './spotifyRowModel'

/** A track's quality, as a small badge: lossless in the accent colour, lossy in neutral. The
 * visible text is short ('FLAC 16/44.1 · Lossless', 'FLAC 24/96 · Hi-Res', 'FLAC · lossy source',
 * 'OPUS 140k · YouTube'); the label is said in full words for screen readers. */
export function SpotifyBadge({
  quality,
  lossless,
  fake,
  bits,
  rate,
  provider
}: {
  /** e.g. 'OPUS 141k' or 'FLAC 24/96', from ffmpeg's stream information. */
  quality: string
  lossless?: boolean
  /** A lossless container with a lossy source: not lossless, and the badge says so. */
  fake?: boolean
  bits?: number
  rate?: number
  provider?: SpotifyProviderId
}): React.JSX.Element {
  const source = providerName(provider)
  const hiRes = lossless === true && isHiRes(bits, rate)
  const visible = fake ? t('lossy source') : hiRes ? t('Hi-Res') : lossless ? t('Lossless') : source
  const spoken = fake
    ? t('{format}, lossy source in a lossless file', { format: quality })
    : hiRes
      ? t('{format}, hi-res lossless', { format: quality })
      : lossless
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
