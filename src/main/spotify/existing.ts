// The duplicate check behind the add dialog: which tracks of a probed collection are already on
// this computer. Electron-free, so the tests run it with a temp folder.

import { readdir, stat } from 'node:fs/promises'
import { basename, isAbsolute, relative } from 'node:path'
import type {
  SpotifyExistingResult,
  SpotifyNamePattern,
  SpotifyTrackMeta
} from '../../shared/spotify'
import { fitWindowsPath, trackFileName } from './paths'

/** Extensions a finished track can have (the container decides which one it gets). */
export const TRACK_EXTENSIONS = ['.opus', '.m4a', '.mp3', '.flac', '.ogg'] as const

const STAT_BATCH = 64

export interface ExistingQuery {
  tracks: SpotifyTrackMeta[]
  /** The folder the job would write into (already resolved with jobDir). */
  dir: string
  namePattern: SpotifyNamePattern
  /** The library's file for a Spotify track id. */
  lookup: (id: string) => string | undefined
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

const isInside = (dir: string, file: string): boolean => {
  const rel = relative(dir, file)
  return rel !== '' && rel !== '..' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * `inLibrary`: tracks whose Spotify id is in the library and whose file still exists.
 * `inFolder`: tracks whose expected file name is already in `dir` (one readdir, compared in a
 * Set, case-insensitively), plus library tracks whose file lies inside `dir`.
 */
export async function findExisting(query: ExistingQuery): Promise<SpotifyExistingResult> {
  const { tracks, dir, namePattern, lookup } = query
  const inLibrary: number[] = []
  const inFolder = new Set<number>()

  let names = new Set<string>()
  try {
    names = new Set((await readdir(dir)).map((name) => name.toLowerCase()))
  } catch {
    // The folder does not exist yet: nothing is in it.
  }

  // Library hits, checked for a surviving file a batch at a time.
  const known: Array<{ index: number; path: string }> = []
  tracks.forEach((track, index) => {
    if (track.unavailable || !track.id) return
    const path = lookup(track.id)
    if (path) known.push({ index, path })
  })
  for (let from = 0; from < known.length; from += STAT_BATCH) {
    const batch = known.slice(from, from + STAT_BATCH)
    const present = await Promise.all(batch.map((item) => isFile(item.path)))
    batch.forEach((item, k) => {
      if (!present[k]) return
      inLibrary.push(item.index)
      if (isInside(dir, item.path)) inFolder.add(item.index)
    })
  }

  if (names.size > 0) {
    const multiDisc = tracks.some((track) => (track.discNumber ?? 1) > 1)
    tracks.forEach((track, index) => {
      if (track.unavailable || inFolder.has(index)) return
      for (const ext of TRACK_EXTENSIONS) {
        let name = trackFileName(namePattern, track, index + 1, tracks.length, multiDisc, ext)
        try {
          // The job shortens a name that would not fit a Windows path; so does the check.
          name = basename(fitWindowsPath(dir, name))
        } catch {
          // Keep the unshortened name.
        }
        if (names.has(name.toLowerCase())) {
          inFolder.add(index)
          return
        }
      }
    })
  }

  inLibrary.sort((a, b) => a - b)
  return { inLibrary, inFolder: [...inFolder].sort((a, b) => a - b) }
}
