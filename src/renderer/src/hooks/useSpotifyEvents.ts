import { useEffect } from 'react'
import { useSpotifyStore } from '../store/useSpotifyStore'

/** Keeps the Spotify store in step with main: job summaries, the open job's tracks, the hold. */
export function useSpotifyEvents(): void {
  useEffect(() => {
    const store = useSpotifyStore.getState()
    void store.refreshStatus()
    void store.loadJobs()
    void store.loadOptions()
    const offs = [
      window.lightning.onSpotifyJobUpdated((job) => useSpotifyStore.getState().setSummary(job)),
      window.lightning.onSpotifyTrackPatch((patch) => useSpotifyStore.getState().applyPatch(patch)),
      window.lightning.onSpotifyHoldChanged((hold) => useSpotifyStore.getState().setHold(hold)),
      window.lightning.onSpotifySignInChanged((event) =>
        useSpotifyStore.getState().applySignIn(event)
      ),
      window.lightning.onSpotifyJobRemoved((id) => useSpotifyStore.getState().dropJob(id)),
      // Auto sync takes finished files that are gone out of the lists: read the jobs again.
      window.lightning.onHistoryChanged(() => void useSpotifyStore.getState().loadJobs())
    ]
    return () => {
      for (const off of offs) off()
    }
  }, [])
}
