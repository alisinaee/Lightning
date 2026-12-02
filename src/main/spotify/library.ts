// Spotify library: where each downloaded track went, by Spotify track id, so a track already
// downloaded can be copied, skipped or fetched again (the dedupe option). Entries whose file has
// gone are pruned. No Electron import, so the tests run it directly.

import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { volumeRootOf } from '../../shared/volumes'
import { readJson, updateJson } from '../jsonFile'

const SAVE_DELAY_MS = 2000

export interface SpotifyLibrary {
  /** Reads the file. Call it once at startup, before lookups; later calls merge. */
  load(): Promise<void>
  lookup(id: string): string | undefined
  record(id: string, absPath: string): void
  /** Drops entries whose file is certainly gone. Returns how many were dropped. */
  prune(): Promise<number>
  /** Writes now, instead of waiting for the 2 s timer. */
  flush(): Promise<void>
}

const absent = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** The same rule as fileSync's isFileGone (which imports the logger, and so Electron). Only a
 * path that does not exist, on a connected disk, in a readable folder counts as gone. */
async function isGone(path: string): Promise<boolean> {
  try {
    await stat(path)
    return false
  } catch (error) {
    if (!absent(error)) return false
  }
  const volume = await stat(volumeRootOf(path)).then(
    () => true,
    () => false
  )
  if (!volume) return false
  try {
    await access(dirname(path), constants.R_OK)
    return true
  } catch (error) {
    return absent(error)
  }
}

export function createLibrary(file: string): SpotifyLibrary {
  const entries = new Map<string, string>()
  let loaded = false
  let dirty = false
  let timer: ReturnType<typeof setTimeout> | undefined

  async function load(): Promise<void> {
    const raw = await readJson(file)
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      for (const [id, path] of Object.entries(raw)) {
        if (typeof path === 'string' && !entries.has(id)) entries.set(id, path)
      }
    }
    loaded = true
  }

  async function flush(): Promise<void> {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    // Load first, so a save never drops what is on disk and not yet in memory.
    if (!loaded) await load()
    if (!dirty) return
    dirty = false
    const snapshot = Object.fromEntries(entries)
    try {
      await updateJson(file, () => snapshot)
    } catch (error) {
      dirty = true
      throw error
    }
  }

  /** At most one save per 2 s: the first change starts the timer, and the save writes everything. */
  function schedule(): void {
    dirty = true
    if (timer) return
    timer = setTimeout(() => {
      timer = undefined
      flush().catch(() => schedule())
    }, SAVE_DELAY_MS)
    timer.unref?.()
  }

  return {
    load,

    lookup(id) {
      return entries.get(id)
    },

    record(id, absPath) {
      if (!id || !absPath || entries.get(id) === absPath) return
      entries.set(id, absPath)
      schedule()
    },

    async prune() {
      if (!loaded) await load()
      let removed = 0
      for (const [id, path] of [...entries]) {
        if (await isGone(path)) {
          entries.delete(id)
          removed++
        }
      }
      if (removed > 0) schedule()
      return removed
    },

    flush
  }
}
