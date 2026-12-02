import { useVirtualizer } from '@tanstack/react-virtual'
import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'

/** A row's height in px. Every row of the Spotify list is this tall (the Downloads row height), so
 * the virtualizer can place them without measuring. */
export const VIRTUAL_ROW_HEIGHT = 52

/**
 * A long list drawn only where it is on screen. Rows are fixed-height; `renderRow` is called for
 * the visible indexes (plus a few either side). Keyboard focus follows `activeIndex` (a roving
 * tabindex): arrows, Home and End move it through `onActiveChange`.
 */
export function VirtualRows({
  label,
  count,
  keyOf,
  renderRow,
  activeIndex,
  onActiveChange,
  rowHeight = VIRTUAL_ROW_HEIGHT
}: {
  label: string
  count: number
  keyOf: (index: number) => string
  renderRow: (index: number, tabIndex: number) => ReactNode
  activeIndex: number
  onActiveChange: (index: number) => void
  rowHeight?: number
}): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null)
  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 10,
    getItemKey: (index) => keyOf(index)
  })
  const items = virtualizer.getVirtualItems()

  // Keep the active row on screen, so arrow keys never move focus into nothing.
  useEffect(() => {
    if (count > 0) virtualizer.scrollToIndex(Math.min(activeIndex, count - 1), { align: 'auto' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIndex, count])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (count === 0) return
    const last = count - 1
    let next: number | null = null
    if (event.key === 'ArrowDown') next = Math.min(activeIndex + 1, last)
    else if (event.key === 'ArrowUp') next = Math.max(activeIndex - 1, 0)
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = last
    if (next === null) return
    event.preventDefault()
    onActiveChange(next)
    // The row may not be rendered yet: focus it once it is.
    requestAnimationFrame(() => {
      scrollRef.current
        ?.querySelector<HTMLElement>(`[data-vindex="${next}"] [role="row"]`)
        ?.focus({ preventScroll: true })
    })
  }

  return (
    <div
      ref={scrollRef}
      role="treegrid"
      aria-label={label}
      aria-rowcount={count}
      onKeyDown={onKeyDown}
      className="min-h-0 flex-1 overflow-y-auto"
    >
      <div
        role="rowgroup"
        className="relative w-full"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {items.map((item) => (
          <div
            key={item.key}
            data-vindex={item.index}
            aria-rowindex={item.index + 1}
            className="absolute start-0 top-0 w-full"
            style={{ height: item.size, transform: `translateY(${item.start}px)` }}
          >
            {renderRow(item.index, item.index === activeIndex ? 0 : -1)}
          </div>
        ))}
      </div>
    </div>
  )
}
