// Who wants a fresh YouTube sign-in from the browser extension. The YouTube section asks for
// itself (see ipc/youtubeHandlers.ts); other sections, like Spotify, ask here. Electron-free.

/** How long a request stays open before the usual manual fix shows. */
export const ASK_BROWSER_MS = 90_000
/** The extension counts as there when it asked for requests this recently. */
export const EXTENSION_SEEN_MS = 2 * 60_000

export interface SignInBroker {
  /** Asks for a fresh sign-in until `untilMs` (a timestamp; default: now + ASK_BROWSER_MS). */
  requestFreshSignIn(reason: string, untilMs?: number): void
  /** True while a request is open: the extension's poll then answers "send the cookies". */
  wantsFreshSignIn(): boolean
  /** The reason of the open request, if any. */
  reason(): string | undefined
  /** The extension polled for requests: it is there. */
  markExtensionSeen(): void
  /** The extension polled within EXTENSION_SEEN_MS. */
  extensionSeenRecently(): boolean
  /** Calls `listener` when a fresh sign-in was delivered. Returns a function that stops it. */
  onFreshSignIn(listener: () => void): () => void
  /** Clears the request and tells the listeners the sign-in is saved. */
  deliverFreshSignIn(): void
}

export function createSignInBroker(now: () => number = Date.now): SignInBroker {
  let until = 0
  let why: string | undefined
  let seenAt = -Infinity
  const listeners = new Set<() => void>()
  const open = (): boolean => until > now()
  return {
    requestFreshSignIn(reason, untilMs) {
      why = reason
      until = untilMs ?? now() + ASK_BROWSER_MS
    },
    wantsFreshSignIn: open,
    reason: () => (open() ? why : undefined),
    markExtensionSeen() {
      seenAt = now()
    },
    extensionSeenRecently: () => now() - seenAt <= EXTENSION_SEEN_MS,
    onFreshSignIn(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    deliverFreshSignIn() {
      until = 0
      why = undefined
      for (const listener of [...listeners]) {
        try {
          listener()
        } catch {
          // A listener must never break the delivery.
        }
      }
    }
  }
}

const shared = createSignInBroker()
export const requestFreshSignIn = shared.requestFreshSignIn
export const wantsFreshSignIn = shared.wantsFreshSignIn
export const markExtensionSeen = shared.markExtensionSeen
export const extensionSeenRecently = shared.extensionSeenRecently
export const onFreshSignIn = shared.onFreshSignIn
export const deliverFreshSignIn = shared.deliverFreshSignIn
export const freshSignInBroker: SignInBroker = shared
