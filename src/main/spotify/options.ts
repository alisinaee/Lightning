// Spotify options: <dataDir>/options.json (never holds secrets) and <dataDir>/secrets.bin (the
// keys, encrypted). The crypto is passed in, so this module has no Electron import.

import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import {
  DEFAULT_SPOTIFY_OPTIONS,
  SPOTIFY_MP3_BITRATES,
  SPOTIFY_QUALITY_RULES,
  type SpotifyOptions,
  type SpotifyProviderId
} from '../../shared/spotify'
import { readJson, updateJson } from '../jsonFile'

export interface SpotifyCrypto {
  isEncryptionAvailable(): boolean
  encryptString(text: string): Buffer
  decryptString(bytes: Buffer): string
}

export type SpotifySecretName = 'spotifyApp' | 'server'

export interface SpotifyOptionsStore {
  load(): Promise<SpotifyOptions>
  /** Applies a partial change. `hasSecret` fields in the patch are ignored. */
  save(patch: Partial<SpotifyOptions>): Promise<SpotifyOptions>
  /** A null or empty value removes the secret. Refused when encryption is unavailable. */
  setSecret(which: SpotifySecretName, value: string | null): Promise<void>
  /** Main process only. */
  getSecret(which: SpotifySecretName): Promise<string | undefined>
}

type Secrets = Partial<Record<SpotifySecretName, string>>

/** What options.json holds: the options with no secrets, only their non-secret fields. */
type Stored = Omit<SpotifyOptions, 'spotifyApp' | 'server'> & {
  spotifyApp: { clientId: string }
  server: { baseUrl: string }
}

const PROVIDER_IDS: readonly SpotifyProviderId[] = [
  'youtube',
  'soundcloud',
  'server',
  'tool',
  'library'
]
const CONTAINERS = ['auto', 'opus', 'm4a', 'mp3', 'flac', 'alac'] as const
const HIRES_MODES = ['keep', '16-44'] as const
const MAX_FOLDERS = 50
const MAX_EXPECTS = 8
const PATTERNS = ['{artist} - {title}', '{n} - {artist} - {title}', '{title}'] as const
const LYRICS = ['off', 'lrc', 'embed'] as const
const DEDUPE = ['copy', 'skip', 'download'] as const
const STRICTNESS = ['normal', 'strict'] as const
const MAX_TEXT = 1000
const MAX_ARGS = 32
const MAX_SECRET = 4096

const d = DEFAULT_SPOTIFY_OPTIONS

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const pick = <T>(value: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? (value as T) : fallback

const flag = (value: unknown, fallback: boolean): boolean =>
  typeof value === 'boolean' ? value : fallback

/** Trimmed text, or the fallback when it is not a string, too long or holds a NUL. */
function text(value: unknown, fallback: string, max = MAX_TEXT): string {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) return fallback
  return value.trim()
}

function cleanProviders(value: unknown): Stored['providerOrder'] {
  const slots: Stored['providerOrder'] = []
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!isObject(item)) continue
      const id = item.id as SpotifyProviderId
      if (!PROVIDER_IDS.includes(id) || typeof item.enabled !== 'boolean') continue
      if (slots.some((slot) => slot.id === id)) continue
      slots.push({ id, enabled: item.enabled })
    }
  }
  // Every provider is always listed, so the order can always be shown in full.
  // One that is missing (saved before it existed) goes after the last provider that precedes it by
  // default, so SoundCloud lands, enabled, after YouTube.
  d.providerOrder.forEach((fallback, at) => {
    if (slots.some((slot) => slot.id === fallback.id)) return
    const earlier = new Set(d.providerOrder.slice(0, at).map((slot) => slot.id))
    const after = slots.reduce((last, slot, i) => (earlier.has(slot.id) ? i : last), -1)
    slots.splice(after + 1, 0, { ...fallback })
  })
  return slots
}

function cleanConcurrency(value: unknown): Stored['concurrency'] {
  if (typeof value !== 'number' || !Number.isFinite(value)) return d.concurrency
  return Math.min(4, Math.max(1, Math.round(value))) as Stored['concurrency']
}

function cleanClientId(value: unknown): string {
  const id = text(value, '', 200)
  return /^[A-Za-z0-9]*$/.test(id) ? id : ''
}

function cleanBaseUrl(value: unknown): string {
  const url = text(value, '', 500)
  if (url === '') return ''
  try {
    const { protocol } = new URL(url)
    return protocol === 'https:' || protocol === 'http:' ? url : ''
  } catch {
    return ''
  }
}

function cleanArgs(value: unknown): string[] {
  if (!Array.isArray(value)) return [...d.tool.args]
  return value
    .filter((arg): arg is string => typeof arg === 'string' && arg.length <= MAX_TEXT)
    .filter((arg) => !arg.includes('\0'))
    .slice(0, MAX_ARGS)
}

/** File extensions without dots, lower case: 'FLAC', '.m4a' -> 'flac', 'm4a'. */
export function cleanExpects(value: unknown): string[] {
  const list = typeof value === 'string' ? value.split(/[\s,;]+/) : value
  if (!Array.isArray(list)) return []
  const out: string[] = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const ext = item.trim().replace(/^\./, '').toLowerCase()
    if (/^[a-z0-9]{1,8}$/.test(ext) && !out.includes(ext)) out.push(ext)
  }
  return out.slice(0, MAX_EXPECTS)
}

function cleanFolders(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    const folder = text(item, '', 4096)
    if (folder && isAbsolute(folder) && !out.includes(folder)) out.push(folder)
  }
  return out.slice(0, MAX_FOLDERS)
}

/** Keeps only known, in-range values. Anything damaged or unknown falls back to the defaults. */
function clean(raw: unknown): Stored {
  const input = isObject(raw) ? raw : {}
  const app = isObject(input.spotifyApp) ? input.spotifyApp : {}
  const server = isObject(input.server) ? input.server : {}
  const tool = isObject(input.tool) ? input.tool : {}
  return {
    folder: text(input.folder, d.folder),
    providerOrder: cleanProviders(input.providerOrder),
    container: pick(input.container, CONTAINERS, d.container),
    mp3Bitrate: pick(input.mp3Bitrate, SPOTIFY_MP3_BITRATES, d.mp3Bitrate),
    namePattern: pick(input.namePattern, PATTERNS, d.namePattern),
    folderPerCollection: flag(input.folderPerCollection, d.folderPerCollection),
    embedCover: flag(input.embedCover, d.embedCover),
    lyrics: pick(input.lyrics, LYRICS, d.lyrics),
    writeM3u: flag(input.writeM3u, d.writeM3u),
    dedupe: pick(input.dedupe, DEDUPE, d.dedupe),
    concurrency: cleanConcurrency(input.concurrency),
    matchStrictness: pick(input.matchStrictness, STRICTNESS, d.matchStrictness),
    notifyOnFinish: flag(input.notifyOnFinish, d.notifyOnFinish),
    spotifyApp: { clientId: cleanClientId(app.clientId) },
    server: { baseUrl: cleanBaseUrl(server.baseUrl) },
    tool: {
      path: text(tool.path, d.tool.path),
      args: cleanArgs(tool.args),
      expects: cleanExpects(tool.expects),
      presetName: text(tool.presetName, '', 80)
    },
    libraryFolders: cleanFolders(input.libraryFolders),
    qualityRule: pick(input.qualityRule, SPOTIFY_QUALITY_RULES, d.qualityRule),
    hiresMode: pick(input.hiresMode, HIRES_MODES, d.hiresMode)
  }
}

/** The stored options with a patch laid over them. Nested objects are merged, not replaced. */
function merge(base: Stored, patch: unknown): unknown {
  const change = isObject(patch) ? patch : {}
  const part = (key: string): Record<string, unknown> =>
    isObject(change[key]) ? (change[key] as Record<string, unknown>) : {}
  return {
    ...base,
    ...change,
    spotifyApp: { ...base.spotifyApp, ...part('spotifyApp') },
    server: { ...base.server, ...part('server') },
    tool: { ...base.tool, ...part('tool') }
  }
}

/** Adds the hasSecret flags, which say whether a secret is stored, never its value. */
function toPublic(stored: Stored, secrets: Secrets): SpotifyOptions {
  return {
    ...stored,
    spotifyApp: { clientId: stored.spotifyApp.clientId, hasSecret: !!secrets.spotifyApp },
    server: { baseUrl: stored.server.baseUrl, hasSecret: !!secrets.server }
  }
}

const ignoreMissing = (error: unknown): void => {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
}

export function createSpotifyOptionsStore(
  dataDir: string,
  crypto: SpotifyCrypto
): SpotifyOptionsStore {
  const optionsFile = join(dataDir, 'options.json')
  const secretsFile = join(dataDir, 'secrets.bin')
  // Which secrets are saved, in the clear (names only), so loading the options never reads the
  // keychain: on macOS that can stop the app on a prompt before its window opens.
  const namesFile = join(dataDir, 'secrets.names.json')
  // Secret writes are read-modify-write, so they run one at a time.
  let secretsQueue: Promise<unknown> = Promise.resolve()

  /** Empty when encryption is unavailable or the file cannot be read back (for example after the
   * keychain changed). Only a missing file or a permission error throws. */
  async function readSecrets(): Promise<Secrets> {
    // The file first: with no secrets saved, the keychain is never asked.
    let bytes: Buffer
    try {
      bytes = await readFile(secretsFile)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw error
    }
    if (!crypto.isEncryptionAvailable()) return {}
    try {
      const parsed: unknown = JSON.parse(crypto.decryptString(bytes))
      const out: Secrets = {}
      if (isObject(parsed)) {
        for (const which of ['spotifyApp', 'server'] as const) {
          const value = parsed[which]
          if (typeof value === 'string' && value !== '') out[which] = value
        }
      }
      return out
    } catch {
      return {}
    }
  }

  /** Which secrets are saved, without decrypting them. An install from before the names file
   * reads the secrets once and writes it. */
  async function savedNames(): Promise<Secrets> {
    try {
      await stat(secretsFile)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw error
    }
    const names = await readJson(namesFile).catch(() => undefined)
    if (Array.isArray(names)) {
      const out: Secrets = {}
      for (const which of ['spotifyApp', 'server'] as const)
        if (names.includes(which)) out[which] = '•'
      return out
    }
    const secrets = await readSecrets()
    await updateJson(namesFile, () => Object.keys(secrets)).catch(() => {})
    return secrets
  }

  async function writeSecrets(secrets: Secrets): Promise<void> {
    if (Object.keys(secrets).length === 0) {
      await unlink(secretsFile).catch(ignoreMissing)
      await unlink(namesFile).catch(ignoreMissing)
      return
    }
    const bytes = crypto.encryptString(JSON.stringify(secrets))
    await mkdir(dirname(secretsFile), { recursive: true })
    // A temp name per process, as in jsonFile, so a second instance cannot truncate it.
    const temporary = `${secretsFile}.${process.pid}.tmp`
    await writeFile(temporary, bytes)
    await rename(temporary, secretsFile)
    await updateJson(namesFile, () => Object.keys(secrets))
  }

  return {
    async load() {
      const stored = clean(await readJson(optionsFile))
      await secretsQueue.catch(() => {})
      return toPublic(stored, await savedNames())
    },

    async save(patch) {
      let stored = clean(undefined)
      await updateJson(optionsFile, (current) => {
        stored = clean(merge(clean(current), patch))
        return stored
      })
      await secretsQueue.catch(() => {})
      return toPublic(stored, await savedNames())
    },

    setSecret(which, value) {
      if (!crypto.isEncryptionAvailable()) {
        return Promise.reject(
          new Error('Secure storage is not available on this computer, so the key was not saved.')
        )
      }
      const trimmed = value?.trim() ?? ''
      if (trimmed.length > MAX_SECRET || trimmed.includes('\0')) {
        return Promise.reject(new Error('The key is not valid.'))
      }
      const run = secretsQueue
        .catch(() => {})
        .then(async () => {
          const secrets = await readSecrets()
          if (trimmed) secrets[which] = trimmed
          else delete secrets[which]
          await writeSecrets(secrets)
        })
      secretsQueue = run
      return run
    },

    async getSecret(which) {
      await secretsQueue.catch(() => {})
      return (await readSecrets())[which]
    }
  }
}
