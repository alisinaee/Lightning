import type { SpotifyCollectionMeta, SpotifyExistingResult } from '../../shared/spotify'

// "Download now" from the browser extension: read the link, pick the tracks, skip what is already
// downloaded, start a job with the saved options. Electron-free, so the tests run it with fakes.

export const MAX_TRACK_IDS = 10_000
const TRACK_ID = /^[A-Za-z0-9]{22}$/

/** The track ids of a request: undefined when absent, null when not valid (too many, or not a
 * base62 id of 22 characters). */
export function parseTrackIds(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > MAX_TRACK_IDS) return null
  return value.every((id) => typeof id === 'string' && TRACK_ID.test(id))
    ? (value as string[])
    : null
}

export interface BrowserStartDeps {
  /** Reads the link (a short link too); throws a SpotifyMetaError when it cannot. */
  probe: (url: string) => Promise<SpotifyCollectionMeta>
  /** Which tracks are already downloaded, for the folder the job would use. */
  existing: (meta: SpotifyCollectionMeta) => Promise<SpotifyExistingResult>
  /** What the saved options do with a track that is already downloaded. */
  dedupe: () => Promise<'copy' | 'skip' | 'download'>
  start: (meta: SpotifyCollectionMeta, selected: number[]) => Promise<{ jobId: string }>
}

export interface BrowserStartResult {
  jobId: string
  queued: number
  skipped: number
}

export async function startFromBrowser(
  deps: BrowserStartDeps,
  url: string,
  trackIds?: string[]
): Promise<BrowserStartResult> {
  const meta = await deps.probe(url)
  const wanted = trackIds ? new Set(trackIds) : null
  const candidates: number[] = []
  meta.tracks.forEach((track, index) => {
    if (track.unavailable) return
    if (wanted ? track.id && wanted.has(track.id) : true) candidates.push(index)
  })
  let skipped = 0
  let selected = candidates
  if (candidates.length > 0 && (await deps.dedupe()) === 'skip') {
    const found = await deps.existing(meta).catch(() => ({ inLibrary: [], inFolder: [] }))
    const have = new Set([...found.inLibrary, ...found.inFolder])
    selected = candidates.filter((index) => !have.has(index))
    skipped = candidates.length - selected.length
  }
  if (selected.length === 0) return { jobId: '', queued: 0, skipped }
  const { jobId } = await deps.start(meta, selected)
  return { jobId, queued: selected.length, skipped }
}
