import { useContext, useEffect, useState, type ReactNode } from 'react'
import {
  CaretDown,
  CaretUp,
  ArrowCounterClockwise as RotateCcw,
  FolderOpen
} from '@phosphor-icons/react'
import { Button } from '../ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible'
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group'
import { Input } from '../ui/input'
import { Switch } from '../ui/switch'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../ui/sheet'
import { SettingsStyle } from '../settings/settingsStyle'
import { useSpotifyStore } from '../../store/useSpotifyStore'
import { cn } from 'cn'
import { t } from '@shared/i18n/react'
import {
  SPOTIFY_MP3_BITRATES,
  type SpotifyMp3Bitrate,
  type SpotifyNamePattern,
  type SpotifyOptions,
  type SpotifyProviderId
} from '@shared/spotify'
import { LISTED_SOURCES, sourceName } from './spotifyRowModel'

const SELECT =
  'h-8 min-w-44 rounded-md border-[0.5px] border-input bg-[var(--input-bg)] px-2 text-[12.5px] outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50'

type Change = (patch: Partial<SpotifyOptions>) => void

function Section({ title, children }: { title: string; children: ReactNode }): React.JSX.Element {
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
function Row({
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

function Choice<T extends string>({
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

function Toggle({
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
function TextField({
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

/** Swaps a source with its neighbour among the listed ones; the unlisted slots keep their places. */
function moved(
  order: SpotifyOptions['providerOrder'],
  id: SpotifyProviderId,
  direction: -1 | 1
): SpotifyOptions['providerOrder'] {
  const listed = order
    .map((slot, at) => ({ slot, at }))
    .filter((x) => LISTED_SOURCES.includes(x.slot.id))
  const from = listed.findIndex((x) => x.slot.id === id)
  const to = from + direction
  if (from < 0 || to < 0 || to >= listed.length) return order
  const next = [...order]
  next[listed[from].at] = listed[to].slot
  next[listed[to].at] = listed[from].slot
  return next
}

/** YouTube Music and SoundCloud, tried in this order for each track. */
function Sources({
  options,
  change
}: {
  options: SpotifyOptions
  change: Change
}): React.JSX.Element {
  const listed = options.providerOrder.filter((slot) => LISTED_SOURCES.includes(slot.id))
  const toggle = (id: SpotifyProviderId, enabled: boolean): void =>
    change({
      providerOrder: options.providerOrder.map((slot) =>
        slot.id === id ? { ...slot, enabled } : slot
      )
    })
  return (
    <>
      {listed.map((slot, index) => (
        <Row
          key={slot.id}
          title={sourceName(slot.id)}
          hint={
            slot.id === 'youtube'
              ? t('Finds each track and downloads its audio')
              : t('Tried when the one above finds no match')
          }
        >
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t('Move {source} up', { source: sourceName(slot.id) })}
            disabled={index === 0}
            onClick={() => change({ providerOrder: moved(options.providerOrder, slot.id, -1) })}
          >
            <CaretUp aria-hidden />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t('Move {source} down', { source: sourceName(slot.id) })}
            disabled={index === listed.length - 1}
            onClick={() => change({ providerOrder: moved(options.providerOrder, slot.id, 1) })}
          >
            <CaretDown aria-hidden />
          </Button>
          <Toggle
            label={sourceName(slot.id)}
            checked={slot.enabled}
            onChange={(enabled) => toggle(slot.id, enabled)}
          />
        </Row>
      ))}
      <p className="py-2.5 text-[11.5px] text-muted-foreground">
        {t('More sources are coming: your own server or tool.')}
      </p>
    </>
  )
}

const containerFormat = (container: SpotifyOptions['container']): 'original' | 'm4a' | 'mp3' =>
  container === 'm4a' ? 'm4a' : container === 'mp3' ? 'mp3' : 'original'

/** The Client ID is stored as-is; the secret is write-only: it is sent to main and never read back. */
function SpotifyAppKey({
  options,
  change
}: {
  options: SpotifyOptions
  change: Change
}): React.JSX.Element {
  const loadOptions = useSpotifyStore((store) => store.loadOptions)
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { clientId, hasSecret } = options.spotifyApp

  const applySecret = async (value: string | null): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const result = await window.lightning.spotifySetSecret('spotifyApp', value)
      if (result.ok) {
        setSecret('')
        await loadOptions()
      } else {
        setError(result.error ?? t("Spotify didn't accept this key."))
      }
    } catch {
      setError(t("Couldn't save the key. Try again."))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Row title={t('Client ID')} hint={t('From your app in the Spotify developer dashboard')}>
        <TextField
          label={t('Client ID')}
          value={clientId}
          placeholder={t('Paste your Client ID')}
          width="w-56"
          onSave={(value) =>
            change({ spotifyApp: { ...options.spotifyApp, clientId: value.trim() } })
          }
        />
      </Row>
      <Row title={t('Client secret')} hint={hasSecret ? t('Saved') : t('Not set')}>
        <input
          aria-label={t('Client secret')}
          type="password"
          dir="ltr"
          autoComplete="off"
          spellCheck={false}
          value={secret}
          placeholder={hasSecret ? t('Saved') : ''}
          onChange={(event) => setSecret(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && secret.trim() && clientId) void applySecret(secret.trim())
          }}
          className="ios-input w-44 font-mono"
        />
      </Row>
      <div className="flex flex-wrap items-center justify-end gap-2 py-2">
        {error && (
          <span role="alert" className="me-auto text-[12px] text-destructive">
            {error}
          </span>
        )}
        <Button
          variant="ghost"
          size="sm"
          disabled={!hasSecret || busy}
          onClick={() => void applySecret(null)}
        >
          {t('Forget')}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={!secret.trim() || !clientId || busy}
          onClick={() => void applySecret(secret.trim())}
        >
          {busy ? t('Checking…') : t('Test and save')}
        </Button>
      </div>
      <div className="flex flex-col gap-1 pb-1 text-[11.5px] text-muted-foreground">
        <a
          href="https://developer.spotify.com/dashboard"
          target="_blank"
          rel="noreferrer"
          className="font-medium text-primary underline underline-offset-2"
        >
          {t('Open the Spotify developer dashboard')}
        </a>
        <span>{t('1. Create an app there. Any name works.')}</span>
        <span>{t('2. Copy its Client ID and Client secret into the fields above.')}</span>
      </div>
    </>
  )
}

/** The Spotify downloader's settings. Shown in the Spotify options sheet and on the Spotify page of Settings. */
export function SpotifyOptionsPanel({
  settings = false
}: {
  settings?: boolean
}): React.JSX.Element {
  const options = useSpotifyStore((store) => store.options)
  const loadOptions = useSpotifyStore((store) => store.loadOptions)
  const saveOptions = useSpotifyStore((store) => store.saveOptions)
  useEffect(() => {
    if (!options) void loadOptions()
  }, [options, loadOptions])

  const change: Change = (patch) => void saveOptions(patch)
  const chooseFolder = async (): Promise<void> => {
    const folder = await window.lightning.spotifyChooseFolder(options?.folder || undefined)
    if (folder) change({ folder })
  }

  const body = options ? (
    <div className="flex flex-col gap-5">
      <Section title={t('Format & quality')}>
        <Row
          title={t('Default format')}
          hint={t('The add dialog starts with this and lets you change it for each download.')}
        >
          <ToggleGroup
            aria-label={t('Default format')}
            value={[containerFormat(options.container)]}
            onValueChange={(values) => {
              const value = values[0]
              if (value)
                change({ container: value === 'original' ? 'auto' : (value as 'm4a' | 'mp3') })
            }}
            size="sm"
            spacing={0.5}
            className="bg-secondary p-0.5"
          >
            <ToggleGroupItem value="original">{t('Original')}</ToggleGroupItem>
            <ToggleGroupItem value="m4a">M4A</ToggleGroupItem>
            <ToggleGroupItem value="mp3">MP3</ToggleGroupItem>
          </ToggleGroup>
        </Row>
        {options.container === 'mp3' && (
          <Row title={t('MP3 quality')} hint={t('Re-encoded from the original, for older players')}>
            <Choice<string>
              label={t('MP3 quality')}
              value={String(options.mp3Bitrate)}
              choices={SPOTIFY_MP3_BITRATES.map((kbps) => ({
                value: String(kbps),
                label: t('{kbps} kb/s', { kbps })
              }))}
              onChange={(value) => change({ mp3Bitrate: Number(value) as SpotifyMp3Bitrate })}
            />
          </Row>
        )}
      </Section>

      <Section title={t('Saving')}>
        <Row
          title={t('Download folder')}
          hint={options.folder || t('Your Downloads folder, in a Spotify folder')}
        >
          <Button variant="secondary" size="sm" onClick={() => void chooseFolder()}>
            <FolderOpen />
            {t('Choose')}
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t('Use the default folder')}
            disabled={!options.folder}
            onClick={() => change({ folder: '' })}
          >
            <RotateCcw />
          </Button>
        </Row>
        <Row
          title={t('Folder per playlist or album')}
          hint={t('A single track never gets a folder')}
        >
          <Toggle
            label={t('Folder per playlist or album')}
            checked={options.folderPerCollection}
            onChange={(folderPerCollection) => change({ folderPerCollection })}
          />
        </Row>
        <Row title={t('File name')} hint={<NameExample pattern={options.namePattern} />}>
          <Choice<SpotifyNamePattern>
            label={t('File name')}
            value={options.namePattern}
            choices={[
              { value: '{artist} - {title}', label: '{artist} - {title}' },
              { value: '{n} - {artist} - {title}', label: '{n} - {artist} - {title}' },
              { value: '{title}', label: '{title}' }
            ]}
            onChange={(namePattern) => change({ namePattern })}
          />
        </Row>
        <Row title={t('Embed cover')} hint={t('Put the album picture inside each file')}>
          <Toggle
            label={t('Embed cover')}
            checked={options.embedCover}
            onChange={(embedCover) => change({ embedCover })}
          />
        </Row>
        <Row title={t('Playlist file (.m3u8)')} hint={t('Write a list of the tracks next to them')}>
          <Toggle
            label={t('Playlist file (.m3u8)')}
            checked={options.writeM3u}
            onChange={(writeM3u) => change({ writeM3u })}
          />
        </Row>
      </Section>

      <Section title={t('Duplicates')}>
        <Row
          title={t('Track already downloaded')}
          hint={t('What to do when a track was downloaded before')}
        >
          <Choice<SpotifyOptions['dedupe']>
            label={t('Track already downloaded')}
            value={options.dedupe}
            choices={[
              { value: 'skip', label: t('Skip it (recommended)') },
              { value: 'copy', label: t('Save another copy') },
              { value: 'download', label: t('Download again') }
            ]}
            onChange={(dedupe) => change({ dedupe })}
          />
        </Row>
      </Section>

      <Section title={t('Speed')}>
        <Row title={t('Tracks at once')} hint={t('How many tracks download together (1-4)')}>
          <Choice<string>
            label={t('Tracks at once')}
            value={String(options.concurrency)}
            choices={['1', '2', '3', '4'].map((value) => ({ value, label: value }))}
            onChange={(value) =>
              change({ concurrency: Number(value) as SpotifyOptions['concurrency'] })
            }
          />
        </Row>
      </Section>

      <Section title={t('Matching')}>
        <Row
          title={t('Match strictness')}
          hint={t('Strict accepts only close matches. Others are listed as no match.')}
        >
          <Choice<SpotifyOptions['matchStrictness']>
            label={t('Match strictness')}
            value={options.matchStrictness}
            choices={[
              { value: 'normal', label: t('Normal') },
              { value: 'strict', label: t('Strict') }
            ]}
            onChange={(matchStrictness) => change({ matchStrictness })}
          />
        </Row>
      </Section>

      <Section title={t('Sources')}>
        <Sources options={options} change={change} />
      </Section>

      <Collapsible>
        <CollapsibleTrigger className="group/advanced flex w-full items-center justify-between rounded-md px-1 py-1.5 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
          {t('Advanced')}
          <CaretDown
            aria-hidden
            className="size-3.5 transition-transform group-data-[panel-open]/advanced:rotate-180"
          />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="pt-1">
            <Section title={t('Spotify app key')}>
              <p className="py-2.5 text-[11.5px] text-muted-foreground">
                {t(
                  "Optional. Adds ISRC codes for exact matches and reads Spotify's own playlists."
                )}
              </p>
              <SpotifyAppKey options={options} change={change} />
            </Section>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  ) : (
    <div className="text-[13px] text-muted-foreground">{t('Loading…')}</div>
  )

  return (
    <SettingsStyle.Provider value={settings}>
      <div className={settings ? 'pt-3' : 'px-4 py-4'}>{body}</div>
    </SettingsStyle.Provider>
  )
}

/** The file name the current pattern gives for a sample track. */
function NameExample({ pattern }: { pattern: SpotifyNamePattern }): React.JSX.Element {
  const example = pattern
    .replace(/\{n\}/g, '1')
    .replace(/\{artist\}/g, 'Daft Punk')
    .replace(/\{title\}/g, 'One More Time')
  return (
    <span>
      {t('Example')}: <span dir="ltr">{example}</span>
    </span>
  )
}

/** The Spotify options as a side sheet, opened from the Spotify section's settings button. */
export function SpotifyOptionsSheet(): React.JSX.Element {
  const open = useSpotifyStore((store) => store.optionsOpen)
  const setOptionsOpen = useSpotifyStore((store) => store.setOptionsOpen)
  return (
    <Sheet open={open} onOpenChange={setOptionsOpen}>
      <SheetContent className="w-[440px] max-w-full gap-0 overflow-y-auto">
        <SheetHeader className="border-b-[0.5px] border-border">
          <SheetTitle>{t('Spotify options')}</SheetTitle>
          <SheetDescription>{t('Used by every new Spotify download.')}</SheetDescription>
        </SheetHeader>
        <SpotifyOptionsPanel />
      </SheetContent>
    </Sheet>
  )
}
