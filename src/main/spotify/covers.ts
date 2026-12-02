import { createHash } from 'node:crypto'
import { mkdir, readdir, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isSpotifyImageHost } from '../../shared/spotify'
import type { BytesGetter } from './fetchTypes'

const MAX_COVER_BYTES = 2 * 1024 * 1024
const CACHE_CAP_BYTES = 200 * 1024 * 1024
/** The cache is measured every this many new covers (and on the first one), not on every write. */
const PRUNE_EVERY = 25

let writesSincePrune = PRUNE_EVERY
const inFlight = new Map<string, Promise<string | null>>()

function isImage(bytes: Uint8Array): boolean {
  const jpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  const png =
    bytes.length > 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  return jpeg || png
}

async function prune(cacheDir: string): Promise<void> {
  const names = await readdir(cacheDir)
  const files: { path: string; size: number; mtime: number }[] = []
  let total = 0
  for (const name of names) {
    if (!name.endsWith('.jpg')) continue
    const path = join(cacheDir, name)
    try {
      const s = await stat(path)
      files.push({ path, size: s.size, mtime: s.mtimeMs })
      total += s.size
    } catch {
      // gone already
    }
  }
  files.sort((a, b) => a.mtime - b.mtime)
  for (const file of files) {
    if (total <= CACHE_CAP_BYTES) break
    await unlink(file.path).catch(() => undefined)
    total -= file.size
  }
}

async function load(
  url: string,
  cacheDir: string,
  signal: AbortSignal | undefined,
  get?: BytesGetter
): Promise<string | null> {
  let host: string
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return null
    host = parsed.hostname
  } catch {
    return null
  }
  if (!isSpotifyImageHost(host)) return null
  const file = join(cacheDir, `${createHash('sha1').update(url).digest('hex')}.jpg`)
  try {
    await stat(file)
    const now = new Date()
    await utimes(file, now, now).catch(() => undefined) // recently used = youngest
    return file
  } catch {
    // not cached yet
  }
  try {
    const fetchBytes = get ?? (await import('./http')).getBytes
    const bytes = await fetchBytes(url, { maxBytes: MAX_COVER_BYTES, signal })
    if (bytes.length === 0 || bytes.length > MAX_COVER_BYTES || !isImage(bytes)) return null
    await mkdir(cacheDir, { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    await writeFile(temp, bytes)
    await rename(temp, file)
    if (++writesSincePrune >= PRUNE_EVERY) {
      writesSincePrune = 0
      await prune(cacheDir).catch(() => undefined)
    }
    return file
  } catch {
    return null
  }
}

/**
 * A local copy of a Spotify cover, or null (wrong host, not a JPEG/PNG, over 2 MB, offline).
 * Cached as <sha1(url)>.jpg in `cacheDir`, which is trimmed to 200 MB, oldest first.
 * `get` is for tests; main uses the net.fetch based getter.
 */
export function coverFile(
  url: string,
  cacheDir: string,
  signal?: AbortSignal,
  get?: BytesGetter
): Promise<string | null> {
  const key = `${cacheDir}\0${url}`
  const running = inFlight.get(key)
  if (running) return running
  const promise = load(url, cacheDir, signal, get).finally(() => inFlight.delete(key))
  inFlight.set(key, promise)
  return promise
}
