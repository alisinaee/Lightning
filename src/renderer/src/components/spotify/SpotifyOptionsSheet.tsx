import { useEffect, useState } from 'react'
import { CaretDown, ArrowCounterClockwise as RotateCcw, FolderOpen } from '@phosphor-icons/react'
import { Button } from '../ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible'
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../ui/sheet'
import { SettingsStyle } from '../settings/settingsStyle'
import { useSpotifyStore } from '../../store/useSpotifyStore'
import { t } from '@shared/i18n/react'
import {
  LOSSLESS_CAPABLE_PROVIDERS,
  SPOTIFY_MP3_BITRATES,
  type SpotifyHiresMode,
  type SpotifyMp3Bitrate,
  type SpotifyNamePattern,
  type SpotifyOptions,
  type SpotifyQualityRule
} from '@shared/spotify'
import { Choice, Row, Section, TextField, Toggle, type Change } from './spotifyOptionParts'
import { Sources } from './SpotifySources'

const containerFormat = (
  container: SpotifyOptions['container']
): 'original' | 'm4a' | 'mp3' | 'flac' | 'alac' =>
  container === 'm4a' || container === 'mp3' || container === 'flac' || container === 'alac'
    ? container
    : 'original'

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
  // FLAC, ALAC and "lossless only" make sense once a source that can give lossless is on.
  const losslessSource =
    options?.providerOrder.some(
      (slot) => slot.enabled && LOSSLESS_CAPABLE_PROVIDERS.includes(slot.id)
    ) ?? false
  const chooseFolder = async (): Promise<void> => {
    const folder = await window.lightning.spotifyChooseFolder(options?.folder || undefined)
    if (folder) change({ folder })
  }

  const body = options ? (
    <div className="flex flex-col gap-5">
      <Section title={t('Quality')}>
        <Row
          title={t('Default quality')}
          hint={t(
            'Fastest takes the first source that works. You can change it for each download.'
          )}
        >
          <Choice<SpotifyQualityRule>
            label={t('Default quality')}
            value={options.qualityRule}
            choices={[
              { value: 'fastest', label: t('Fastest') },
              { value: 'best', label: t('Best available') },
              { value: 'lossless-only', label: t('Lossless only'), disabled: !losslessSource }
            ]}
            onChange={(qualityRule) => change({ qualityRule })}
          />
        </Row>
        <Row
          title={t('Hi-Res files')}
          hint={t(
            'Make 24-bit or high sample rate files 16-bit / 44.1 kHz, for players that cannot play them'
          )}
        >
          <Choice<SpotifyHiresMode>
            label={t('Hi-Res files')}
            value={options.hiresMode}
            choices={[
              { value: 'keep', label: t('Keep as they are') },
              { value: '16-44', label: t('Make 16-bit / 44.1 kHz') }
            ]}
            onChange={(hiresMode) => change({ hiresMode })}
          />
        </Row>
        <Row
          title={t('Default format')}
          hint={
            losslessSource
              ? t('The add dialog starts with this and lets you change it for each download.')
              : t('FLAC and ALAC need a lossless source: your server, tool or music library.')
          }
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
            <ToggleGroupItem value="flac" disabled={!losslessSource}>
              FLAC
            </ToggleGroupItem>
            <ToggleGroupItem value="alac" disabled={!losslessSource}>
              ALAC
            </ToggleGroupItem>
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
