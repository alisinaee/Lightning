import { useCallback, useEffect, useState } from 'react'

/** The extension answers within its half-minute poll, or at once when the page opens: past this
 * there is most likely no extension in that browser. */
const NO_ANSWER_MS = 20_000

export type BrowserSignInState = 'idle' | 'waiting' | 'no-answer'

/** The "Get sign-in from browser" flow: opens the browser, then waits for the extension's answer.
 * `onArrived` runs when the fresh sign-in is saved. */
export function useBrowserSignIn(onArrived?: () => void): {
  state: BrowserSignInState
  start: () => Promise<void>
} {
  const [state, setState] = useState<BrowserSignInState>('idle')

  useEffect(() => {
    if (state !== 'waiting') return
    const off = window.lightning.onYoutubeSignInArrived(() => {
      setState('idle')
      onArrived?.()
    })
    const timer = setTimeout(() => setState('no-answer'), NO_ANSWER_MS)
    return () => {
      off()
      clearTimeout(timer)
    }
  }, [state, onArrived])

  const start = useCallback(async (): Promise<void> => {
    setState('waiting')
    try {
      const { opened } = await window.lightning.youtubeGetBrowserSignIn()
      if (!opened) setState('no-answer')
    } catch {
      setState('no-answer')
    }
  }, [])
  return { state, start }
}
