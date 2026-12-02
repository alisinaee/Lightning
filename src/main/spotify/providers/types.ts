import type {
  SpotifyHold,
  SpotifyProviderId,
  SpotifyTrackMeta,
  SpotifyTrackState
} from '../../../shared/spotify'

export interface ProviderContext {
  track: SpotifyTrackMeta
  /** Read state.match to reuse a cached match. */
  state: SpotifyTrackState
  /** The source format wanted for this track ('auto' and 'opus' are the original). */
  container: 'opus' | 'm4a' | 'auto'
  /** Empty folder inside the job folder, deleted afterwards. */
  tmpDir: string
  signal: AbortSignal
  onPhase(phase: 'searching' | 'downloading'): void
  onProgress(received: number, total?: number, speed?: number): void
}

export type ProviderResult =
  | { ok: true; file: string; match?: string }
  | { ok: false; kind: 'no-match' | 'unavailable' }
  | { ok: false; kind: 'transient'; message: string }
  | { ok: false; kind: 'hold'; hold: SpotifyHold; message: string }
  | { ok: false; kind: 'fatal'; message: string }

export interface AudioProvider {
  id: SpotifyProviderId
  available(): Promise<boolean>
  fetch(ctx: ProviderContext): Promise<ProviderResult>
}
