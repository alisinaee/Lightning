import { useEffect, useState } from 'react'
import { CaretDown, CaretUp, FolderOpen, Plus, X } from '@phosphor-icons/react'
import { t, tn } from '@shared/i18n/react'
import type {
  SpotifyLibraryStatus,
  SpotifyOptions,
  SpotifyProviderId,
  SpotifyServerTestResult
} from '@shared/spotify'
import { Button } from '../ui/button'
import { useSpotifyStore } from '../../store/useSpotifyStore'
import { Row, TextField, Toggle, type Change } from './spotifyOptionParts'
import { LISTED_SOURCES, sourceName } from './spotifyRowModel'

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

const hintFor = (id: SpotifyProviderId): string => {
  switch (id) {
    case 'youtube':
      return t('Finds each track and downloads its audio')
    case 'soundcloud':
      return t('Tried when the one above finds no match')
    case 'server':
      return t('A server you run or have a key for. Can give FLAC.')
    case 'tool':
      return t('A program you choose. Can give FLAC.')
    default:
      return t('Music you already own: copied, not downloaded.')
  }
}

/** A box under a source's row, with that source's own settings. */
function Detail({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="mb-2.5 flex flex-col gap-0.5 rounded-lg bg-muted/40 px-3 py-1 ps-4">
      {children}
    </div>
  )
}

const serverProblem = (problem: SpotifyServerTestResult['problem']): string => {
  switch (problem) {
    case 'url':
      return t('Use https, or http to an address on your own network.')
    case 'key':
      return t('Check the server key')
    case 'reply':
      return t('The server answered, but not in the form Lightning expects.')
    default:
      return t('Could not reach the server.')
  }
}

/** The server's address and key, and a Test button that reads its /v1/health. */
function ServerDetail({
  options,
  change
}: {
  options: SpotifyOptions
  change: Change
}): React.JSX.Element {
  const loadOptions = useSpotifyStore((store) => store.loadOptions)
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<SpotifyServerTestResult | null>(null)
  const { baseUrl, hasSecret } = options.server

  const applySecret = async (value: string | null): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const saved = await window.lightning.spotifySetSecret('server', value)
      if (saved.ok) {
        setSecret('')
        await loadOptions()
      } else {
        setError(saved.error ?? t("Couldn't save the key. Try again."))
      }
    } catch {
      setError(t("Couldn't save the key. Try again."))
    } finally {
      setBusy(false)
    }
  }

  const test = async (): Promise<void> => {
    setTesting(true)
    setResult(null)
    try {
      setResult(await window.lightning.spotifyTestServer())
    } catch {
      setResult({ ok: false, problem: 'network', ms: 0 })
    } finally {
      setTesting(false)
    }
  }

  return (
    <Detail>
      <Row title={t('Server address')} hint={t('https, or http on your own network')}>
        <TextField
          label={t('Server address')}
          value={baseUrl}
          placeholder="https://"
          width="w-56"
          onSave={(value) => {
            setResult(null)
            change({ server: { ...options.server, baseUrl: value.trim() } })
          }}
        />
      </Row>
      <Row title={t('Server key')} hint={hasSecret ? t('Saved') : t('Not set')}>
        <input
          aria-label={t('Server key')}
          type="password"
          dir="ltr"
          autoComplete="off"
          spellCheck={false}
          value={secret}
          placeholder={hasSecret ? t('Saved') : ''}
          onChange={(event) => setSecret(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && secret.trim()) void applySecret(secret.trim())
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
          disabled={!secret.trim() || busy}
          onClick={() => void applySecret(secret.trim())}
        >
          {t('Save key')}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={!baseUrl || testing}
          onClick={() => void test()}
        >
          {testing ? t('Checking…') : t('Test')}
        </Button>
      </div>
      {result && (
        <p
          role="status"
          className={
            result.ok
              ? 'pb-2 text-[12px] text-[var(--color-success)]'
              : 'pb-2 text-[12px] text-destructive'
          }
        >
          {result.ok ? (
            <>
              {t('Connected to {name}', { name: result.name ?? '' })}
              {result.qualities && result.qualities.length > 0 && (
                <>
                  {' · '}
                  {t('Offers')}: <span dir="ltr">{result.qualities.join(', ')}</span>
                </>
              )}
            </>
          ) : (
            serverProblem(result.problem)
          )}
        </p>
      )}
    </Detail>
  )
}

/** The program, its argument list (JSON) and a preset file. */
function ToolDetail({
  options,
  change
}: {
  options: SpotifyOptions
  change: Change
}): React.JSX.Element {
  const [error, setError] = useState<string | null>(null)
  const { tool } = options

  const choose = async (): Promise<void> => {
    const path = await window.lightning.spotifyPickTool()
    if (path) change({ tool: { ...tool, path } })
  }

  const importPreset = async (): Promise<void> => {
    setError(null)
    const imported = await window.lightning.spotifyImportPreset()
    if (!imported) return
    if (!imported.ok) {
      setError(imported.error)
      return
    }
    const { preset } = imported
    change({
      tool: { ...tool, args: preset.args, expects: preset.expects, presetName: preset.name }
    })
  }

  const saveArgs = (text: string): void => {
    try {
      const parsed: unknown = JSON.parse(text)
      if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
        throw new Error('not a list of text')
      }
      setError(null)
      change({ tool: { ...tool, args: parsed as string[], presetName: '' } })
    } catch {
      setError(t('Enter a JSON list of text items, like ["{spotifyUrl}", "{outDir}"].'))
    }
  }

  return (
    <Detail>
      <Row
        title={t('Program')}
        hint={
          tool.path ? (
            <span dir="ltr" className="break-all">
              {tool.path}
            </span>
          ) : (
            t('Not chosen')
          )
        }
      >
        <Button variant="secondary" size="sm" onClick={() => void choose()}>
          <FolderOpen />
          {t('Choose')}
        </Button>
      </Row>
      <Row
        title={t('Arguments')}
        hint={t(
          'A JSON list. {spotifyUrl}, {isrc}, {outDir} and {quality} work only as a whole item.'
        )}
      >
        <TextField
          key={JSON.stringify(tool.args)}
          label={t('Arguments')}
          value={JSON.stringify(tool.args)}
          width="w-56"
          onSave={saveArgs}
        />
      </Row>
      <Row
        title={t('Preset')}
        hint={
          tool.presetName
            ? t('Imported: {name}', { name: tool.presetName })
            : t('A JSON file with a name, args and expects')
        }
      >
        <Button variant="secondary" size="sm" onClick={() => void importPreset()}>
          {t('Import preset')}
        </Button>
      </Row>
      {tool.expects.length > 0 && (
        <p className="pb-2 text-[11.5px] text-muted-foreground">
          {t('Expects')}: <span dir="ltr">{tool.expects.join(', ')}</span>
        </p>
      )}
      {error && (
        <p role="alert" className="pb-2 text-[12px] text-destructive">
          {error}
        </p>
      )}
    </Detail>
  )
}

/** The folders of music you own, and how many files the index holds. */
function LibraryDetail({
  options,
  change
}: {
  options: SpotifyOptions
  change: Change
}): React.JSX.Element {
  const [status, setStatus] = useState<SpotifyLibraryStatus | null>(null)
  const [scanning, setScanning] = useState(false)
  const folders = options.libraryFolders

  useEffect(() => {
    let alive = true
    void window.lightning
      .spotifyLibraryStatus()
      .then((next) => {
        if (alive) setStatus(next)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [folders])

  const add = async (): Promise<void> => {
    const folder = await window.lightning.spotifyChooseFolder(folders[0])
    if (folder && !folders.includes(folder)) change({ libraryFolders: [...folders, folder] })
  }

  const scan = async (): Promise<void> => {
    setScanning(true)
    try {
      setStatus(await window.lightning.spotifyLibraryScan())
    } catch {
      // The count stays as it was.
    } finally {
      setScanning(false)
    }
  }

  const busy = scanning || status?.scanning === true
  return (
    <Detail>
      {folders.length === 0 && (
        <p className="py-2.5 text-[11.5px] text-muted-foreground">
          {t('Add the folders your music is in, for example a FLAC collection.')}
        </p>
      )}
      {folders.map((folder) => (
        <div key={folder} className="flex items-center justify-between gap-2 py-1.5">
          <span dir="ltr" className="min-w-0 flex-1 truncate text-[12px]" title={folder}>
            {folder}
          </span>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t('Remove {folder}', { folder })}
            onClick={() => change({ libraryFolders: folders.filter((f) => f !== folder) })}
          >
            <X aria-hidden />
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2 py-2">
        <span role="status" className="me-auto text-[11.5px] text-muted-foreground tabular-nums">
          {busy
            ? t('Scanning…')
            : status
              ? tn(status.indexed, '{count} file indexed', '{count} files indexed')
              : ''}
        </span>
        <Button variant="secondary" size="sm" onClick={() => void add()}>
          <Plus />
          {t('Add folder')}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={folders.length === 0 || busy}
          onClick={() => void scan()}
        >
          {t('Scan now')}
        </Button>
      </div>
    </Detail>
  )
}

/** The sources, tried in this order for each track: YouTube Music, SoundCloud, your server, your
 * tool and your music library. Each one has a switch and its place in the order. */
export function Sources({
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
        <div key={slot.id}>
          <Row title={sourceName(slot.id)} hint={hintFor(slot.id)}>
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
          {slot.enabled && slot.id === 'server' && (
            <ServerDetail options={options} change={change} />
          )}
          {slot.enabled && slot.id === 'tool' && <ToolDetail options={options} change={change} />}
          {slot.enabled && slot.id === 'library' && (
            <LibraryDetail options={options} change={change} />
          )}
        </div>
      ))}
      <p className="py-2.5 text-[11.5px] text-muted-foreground">
        {t('Lightning provides no lossless source. Your server, tool and music library are yours.')}
      </p>
    </>
  )
}
