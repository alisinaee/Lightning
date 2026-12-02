import { useContext, useState, type ReactNode } from 'react'
import { Input } from '../ui/input'
import { Switch } from '../ui/switch'
import { SettingsStyle } from '../settings/settingsStyle'
import { cn } from 'cn'
import type { SpotifyOptions } from '@shared/spotify'

// The building blocks of the Spotify options: a titled card, a row with its control on the end
// side, a select, a switch and a text field that saves when you leave it.

const SELECT =
  'h-8 min-w-44 rounded-md border-[0.5px] border-input bg-[var(--input-bg)] px-2 text-[12.5px] outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50'

export type Change = (patch: Partial<SpotifyOptions>) => void

export function Section({
  title,
  children
}: {
  title: string
  children: ReactNode
}): React.JSX.Element {
  const settings = useContext(SettingsStyle)
  if (settings) {
    return (
      <section className="flex flex-col">
        <div className="ios-title">{title}</div>
        <div className="flex flex-col">{children}</div>
      </section>
    )
  }
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="ps-1 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
        {title}
      </h3>
      <div className="divide-y-[0.5px] divide-border rounded-xl border-[0.5px] border-border px-3">
        {children}
      </div>
    </section>
  )
}

/** One setting: its name and hint on the start side, the control on the end side. */
export function Row({
  title,
  hint,
  children
}: {
  title: string
  hint?: ReactNode
  children: ReactNode
}): React.JSX.Element {
  const settings = useContext(SettingsStyle)
  if (settings) {
    return (
      <div className="ios-row !mt-0 !py-2.5">
        <div className="ios-label">
          <div className="font-medium">{title}</div>
          {hint && <div className="ios-hint">{hint}</div>}
        </div>
        <div className="flex shrink-0 items-center gap-2">{children}</div>
      </div>
    )
  }
  return (
    <div className="flex items-center justify-between gap-4 py-2.5">
      <div className="min-w-0">
        <div className="text-[13px] font-medium">{title}</div>
        {hint && <div className="text-[11.5px] text-muted-foreground">{hint}</div>}
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  )
}

export function Choice<T extends string>({
  label,
  value,
  choices,
  onChange
}: {
  label: string
  value: T
  choices: { value: T; label: string; disabled?: boolean }[]
  onChange: (value: T) => void
}): React.JSX.Element {
  const settings = useContext(SettingsStyle)
  return (
    <select
      aria-label={label}
      className={settings ? 'ios-input w-44' : SELECT}
      value={value}
      onChange={(event) => onChange(event.target.value as T)}
    >
      {choices.map((choice) => (
        <option key={choice.value} value={choice.value} disabled={choice.disabled}>
          {choice.label}
        </option>
      ))}
    </select>
  )
}

export function Toggle({
  label,
  checked,
  onChange
}: {
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
}): React.JSX.Element {
  return <Switch aria-label={label} checked={checked} onCheckedChange={onChange} />
}

/** A text field that saves when you leave it or press Enter, so a half-typed value is never sent. */
export function TextField({
  label,
  value,
  placeholder,
  width = 'w-56',
  onSave
}: {
  label: string
  value: string
  placeholder?: string
  width?: string
  onSave: (value: string) => void
}): React.JSX.Element {
  const [draft, setDraft] = useState(value)
  const settings = useContext(SettingsStyle)
  const commit = (): void => {
    if (draft !== value) onSave(draft)
  }
  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') event.currentTarget.blur()
  }
  if (settings) {
    return (
      <input
        aria-label={label}
        type="text"
        dir="ltr"
        value={draft}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={onKeyDown}
        className={cn('ios-input font-mono', width)}
      />
    )
  }
  return (
    <Input
      aria-label={label}
      type="text"
      dir="ltr"
      value={draft}
      placeholder={placeholder}
      spellCheck={false}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={onKeyDown}
      className={cn('h-8 font-mono text-[12.5px]', width)}
    />
  )
}
