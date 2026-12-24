import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { t } from '@shared/i18n/react'
import type { RowInfo } from '../../utils/status'
import { statusStyle } from '../../utils/status'
import { useAppStore } from '../../store/useAppStore'
import { SELECT_WIDTH } from './columns'

/** Where the row's title text starts, measured from the row's left edge: the element marked
 * `data-title` (after the file-kind icon, or after a group's chevron and folder icon). Until it
 * is measured, or when a row has no such element, the select column's width. Re-measured when
 * the row or the title resizes, and when the window does. Only while `active`. */
function useTitleLeft(anchor: RefObject<HTMLElement | null>, active: boolean): number {
  const [left, setLeft] = useState(SELECT_WIDTH)
  useLayoutEffect(() => {
    const row = anchor.current?.parentElement
    if (!active || !row) return
    const measure = (): void => {
      const title = row.querySelector<HTMLElement>('[data-title]')
      const rtl = getComputedStyle(row).direction === 'rtl'
      const titleBox = title?.getBoundingClientRect()
      const rowBox = row.getBoundingClientRect()
      // Measured from the row's start edge (left, or right in a right-to-left language).
      const next = titleBox
        ? rtl
          ? rowBox.right - titleBox.right - row.clientLeft
          : titleBox.left - rowBox.left - row.clientLeft
        : SELECT_WIDTH
      // Only a real move is worth a render.
      setLeft((prev) => (Math.abs(prev - next) > 0.5 ? next : prev))
    }
    // Measured here and now, so the line's first paint is already in place; the observer's own
    // first report comes a frame later, which is long in a window that draws rarely.
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    const title = row.querySelector<HTMLElement>('[data-title]')
    if (title) observer.observe(title)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [anchor, active])
  return left
}

/** A thin line along the bottom of a row that fills as the download goes, in its status colour:
 * progress down a whole list at a glance. Not drawn for a finished row, one with nothing to
 * measure, or when Settings → Interface has it off. Laid over the row's own bottom edge, so it
 * never changes the row's height. It starts exactly where the row's title text starts and runs
 * to the row's right edge. */
export function RowProgressLine({ info }: { info: RowInfo }): React.JSX.Element | null {
  const on = useAppStore((store) => store.progressLine)
  const shown = Boolean(on && info.bar && info.status !== 'completed')
  const anchor = useRef<HTMLSpanElement>(null)
  const left = useTitleLeft(anchor, shown)
  if (!shown) return null
  const color = statusStyle(info.missing ? 'attention' : info.status).color
  const running = info.status === 'downloading'
  return (
    <span
      ref={anchor}
      role="progressbar"
      aria-label={t('Progress')}
      aria-valuenow={Math.round(info.percent)}
      aria-valuemin={0}
      aria-valuemax={100}
      className="pointer-events-none absolute end-0 bottom-0 z-[1] h-[4px] overflow-hidden rounded-s-full bg-[color-mix(in_srgb,var(--text-secondary)_14%,transparent)]"
      style={{ insetInlineStart: left }}
    >
      <span
        className="relative block h-full overflow-hidden rounded-e-full transition-[width] duration-500"
        style={{
          width: `${Math.max(1, info.percent)}%`,
          background: color,
          opacity: running ? 1 : 0.6
        }}
      >
        {/* A soft light sweeps along a moving download, so it reads as alive. */}
        {running && <span className="lightning-shimmer absolute inset-y-0 w-[60%]" />}
      </span>
    </span>
  )
}
