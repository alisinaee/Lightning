// The "Get sign-in from browser" button: Lightning opens youtube.com in the person's default
// browser; the extension there sees the #lightning-sign-in mark and sends the browser's YouTube
// cookies (a browser never lets an app open an extension's popup). Electron-free: the opener
// comes in as a parameter.

import type { SignInBroker } from './signInBroker'

export const BROWSER_SIGN_IN_URL = 'https://www.youtube.com/#lightning-sign-in'

export async function getBrowserSignIn(
  broker: SignInBroker,
  openExternal: (url: string) => Promise<void>
): Promise<{ opened: boolean }> {
  // Asked before the page opens, so the extension's answer is wanted when it comes.
  broker.requestFreshSignIn('button')
  try {
    await openExternal(BROWSER_SIGN_IN_URL)
    return { opened: true }
  } catch {
    return { opened: false }
  }
}
