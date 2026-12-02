// Spotify's part of "ask the browser for a fresh YouTube sign-in". The saved cookies go stale
// (YouTube rotates them), so when the queue or the source test hits a sign-in wall Lightning asks
// the browser extension for fresh ones through the sign-in broker, and lifts the hold when they
// arrive. Pure Node: the window, the broker and the job manager come in through `deps`.

import type { SpotifyHold, SpotifySignIn, SpotifySignInEvent } from '../../shared/spotify'
import type { SignInBroker } from '../youtube/signInBroker'

/** A hold again within this long of a fresh sign-in means the fresh sign-in did not help. */
export const FAILED_WITHIN_MS = 60_000
/** Fresh sign-ins that may fail in a row before the manual fix is all that is offered. */
export const MAX_FAILED_ATTEMPTS = 2
/** After giving up, the next hold may ask the browser again once this long has passed. */
export const GIVE_UP_FOR_MS = 5 * 60_000
const REASON = 'spotify'

export interface SignInAssistDeps {
  broker: SignInBroker
  releaseHold: (only: SpotifyHold) => void
  /** True when the person chose a cookies.txt: the browser's sign-in never replaces it. */
  manualCookies: () => Promise<boolean>
  push: (event: SpotifySignInEvent) => void
  log: (message: string, data?: Record<string, unknown>) => void
  now?: () => number
  /** Runs `fn` after `ms`; returns a function that cancels it. */
  setTimer?: (fn: () => void, ms: number) => () => void
  /** How long a request stays open (the broker's default when omitted). */
  askMs?: number
}

export interface SignInAssist {
  /** The queue or the source test hit a sign-in wall: ask the browser (unless that is pointless)
   * and say what the person should see. */
  signInNeeded(source: 'hold' | 'test'): Promise<SpotifySignIn>
  /** The source test worked: the sign-in is good, so past failures are forgotten. */
  signInWorks(): void
  /** What the person should see now. */
  state(): SpotifySignIn
  dispose(): void
}

export function createSignInAssist(deps: SignInAssistDeps): SignInAssist {
  const now = deps.now ?? Date.now
  const setTimer =
    deps.setTimer ??
    ((fn, ms) => {
      const timer = setTimeout(fn, ms)
      timer.unref?.()
      return () => clearTimeout(timer)
    })
  let failures = 0
  let deliveredAt: number | undefined
  let gaveUpAt: number | undefined
  let manual = false
  let cancelTimer: (() => void) | undefined

  const gaveUp = (): boolean => gaveUpAt !== undefined && now() - gaveUpAt < GIVE_UP_FOR_MS
  const state = (): SpotifySignIn =>
    !manual && !gaveUp() && deps.broker.wantsFreshSignIn() && deps.broker.extensionSeenRecently()
      ? 'asking-browser'
      : 'needs-user'

  const giveUp = (why: string): void => {
    gaveUpAt = now()
    cancelTimer?.()
    cancelTimer = undefined
    deps.log('Spotify gave up asking the browser for a fresh YouTube sign-in', { why, failures })
    deps.push({ signIn: 'needs-user' })
  }

  const off = deps.broker.onFreshSignIn(() => {
    cancelTimer?.()
    cancelTimer = undefined
    deliveredAt = now()
    deps.log('fresh YouTube sign-in arrived for Spotify: trying again')
    deps.releaseHold('youtube-signin')
    deps.push({ arrived: true })
  })

  return {
    async signInNeeded() {
      manual = await deps.manualCookies().catch(() => false)
      if (deliveredAt !== undefined) {
        // A sign-in just came and the wall is back: that attempt failed.
        failures = now() - deliveredAt <= FAILED_WITHIN_MS ? failures + 1 : 0
        deliveredAt = undefined
        if (failures >= MAX_FAILED_ATTEMPTS) giveUp('fresh sign-ins did not help')
      }
      if (gaveUpAt !== undefined && !gaveUp()) {
        gaveUpAt = undefined
        failures = 0
      }
      if (manual || gaveUp()) {
        const signIn = 'needs-user'
        deps.push({ signIn })
        return signIn
      }
      // One request at a time: the poll answers it, and an open one is not asked again.
      if (!deps.broker.wantsFreshSignIn()) {
        const ms = deps.askMs
        deps.broker.requestFreshSignIn(REASON, ms === undefined ? undefined : now() + ms)
        deps.log('Spotify asks the browser extension for a fresh YouTube sign-in', {
          extension: deps.broker.extensionSeenRecently()
        })
        cancelTimer?.()
        cancelTimer = setTimer(
          () => {
            cancelTimer = undefined
            if (deps.broker.wantsFreshSignIn()) return
            failures++
            giveUp('the browser did not answer')
          },
          (ms ?? 90_000) + 500
        )
      }
      const signIn = state()
      deps.push({ signIn })
      return signIn
    },
    signInWorks() {
      failures = 0
      gaveUpAt = undefined
      deliveredAt = undefined
    },
    state,
    dispose() {
      cancelTimer?.()
      off()
    }
  }
}
