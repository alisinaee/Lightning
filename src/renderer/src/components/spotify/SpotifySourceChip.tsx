import { t } from '@shared/i18n/react'
import { CheckCircle, CircleNotch, Warning } from '@phosphor-icons/react'
import type { SpotifyTestResult } from '@shared/spotify'
import { Badge } from '../ui/badge'
import { cn } from 'cn'

/** The status of the download source: checking, working, or what is wrong. */
export function SourceChip({
  result,
  checking
}: {
  result: SpotifyTestResult | null
  checking: boolean
}): React.JSX.Element | null {
  if (checking) {
    return (
      <Badge variant="secondary" role="status">
        <CircleNotch aria-hidden className="animate-spin" />
        {t('Checking…')}
      </Badge>
    )
  }
  if (!result) return null
  if (result.ok) {
    return (
      <Badge variant="secondary" className="text-[var(--color-success)]">
        <CheckCircle aria-hidden weight="fill" />
        {t('Works')}
      </Badge>
    )
  }
  const text =
    result.problem === 'signin'
      ? t('Needs YouTube sign-in')
      : result.problem === 'no-match'
        ? t('No match for the test track')
        : result.problem === 'engine'
          ? t('Engine missing')
          : t('Can’t reach YouTube')
  return (
    <Badge variant="outline" className={cn('text-[var(--color-danger)]')}>
      <Warning aria-hidden weight="fill" />
      {text}
    </Badge>
  )
}
