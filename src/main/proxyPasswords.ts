import { safeStorage } from 'electron'
import { sameProxyEndpoint } from '../shared/proxy'
import type { NetworkPreferences, ProxyConfig } from '../shared/types'
import { log } from './logger'

// Each network's proxy password. app-settings.json keeps it sealed by the OS keychain, the windows
// are only told that there is one, and it is opened when a connection goes through that proxy.
//
// Reaching the keychain can stop the main thread on a macOS prompt (see secrets.ts), so it is left
// alone unless a password is being saved or used: loading the settings never opens one.

/** The part of Electron's safeStorage used here; tests pass their own. */
export type Keychain = Pick<
  typeof safeStorage,
  'isEncryptionAvailable' | 'encryptString' | 'decryptString'
>

function mapProxies(
  preferences: NetworkPreferences,
  change: (proxy: ProxyConfig) => ProxyConfig
): NetworkPreferences {
  return Object.fromEntries(
    Object.entries(preferences).map(([id, preference]) => [
      id,
      preference.proxy ? { ...preference, proxy: change(preference.proxy) } : preference
    ])
  )
}

/** Whether a password is saved in the clear, as versions before this did. */
export const hasClearPassword = (preferences: NetworkPreferences = {}): boolean =>
  Object.values(preferences).some((preference) => Boolean(preference.proxy?.password))

/** What a window may see: whether a proxy has a password, never the password, sealed or not. */
export function preferencesForWindow(preferences: NetworkPreferences = {}): NetworkPreferences {
  return mapProxies(preferences, ({ password, sealedPassword, ...proxy }) => ({
    ...proxy,
    ...((password || sealedPassword) && { hasPassword: true })
  }))
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The preferences as a window sent them, with the saved passwords put back: a window never has
 * one to send. A password it sends is a new one, '' clears the saved one, and none keeps it, as
 * long as it is for the same proxy and username: a password never goes to a proxy it wasn't typed
 * for.
 */
export function keepSavedPasswords(sent: unknown, saved: NetworkPreferences): unknown {
  if (!isRecord(sent)) return sent
  return Object.fromEntries(
    Object.entries(sent).map(([id, preference]) => {
      if (!isRecord(preference) || !isRecord(preference.proxy)) return [id, preference]
      // Nothing sealed comes from a window.
      const proxy: Record<string, unknown> = { ...preference.proxy, sealedPassword: undefined }
      const kept = saved[id]?.proxy
      if (
        proxy.password === undefined &&
        kept &&
        typeof proxy.host === 'string' &&
        (proxy.username === undefined || typeof proxy.username === 'string') &&
        sameProxyEndpoint(kept, proxy as unknown as ProxyConfig)
      ) {
        proxy.password = kept.password
        proxy.sealedPassword = kept.sealedPassword
      }
      return [id, { ...preference, proxy }]
    })
  )
}

export class ProxyPasswords {
  /** Passwords by their sealed text; null for one the keychain couldn't open. Each is asked for
   * once, not on every connection. */
  private readonly opened = new Map<string, string | null>()
  /** The keychain said no: not asked to seal again until the next launch. */
  private refused = false

  constructor(private readonly keychain: () => Keychain) {}

  /** `preferences` as the file keeps them: no password in the clear. Where there is no keychain,
   * or it refuses, they stay as they are, like a download's sign-in (see sealRequest). */
  seal(preferences: NetworkPreferences): NetworkPreferences {
    if (this.refused || !hasClearPassword(preferences)) return preferences
    return mapProxies(preferences, (proxy) => {
      const { password, ...rest } = proxy
      const sealedPassword = password && this.sealOne(password)
      return sealedPassword ? { ...rest, sealedPassword } : proxy
    })
  }

  private sealOne(password: string): string | undefined {
    if (this.refused) return undefined
    try {
      if (!this.keychain().isEncryptionAvailable()) throw new Error('no keychain')
      const sealed = this.keychain().encryptString(password).toString('base64')
      this.opened.set(sealed, password)
      return sealed
    } catch (error) {
      this.refused = true
      log.warn('settings', 'a proxy password could not be encrypted', { error: String(error) })
      return undefined
    }
  }

  /** `proxy` ready to connect through, its password opened. One that can't be opened (sealed on
   * another Mac, or refused at the prompt) is left out, and the proxy answers for itself. */
  open(proxy: ProxyConfig | undefined): ProxyConfig | undefined {
    if (!proxy?.enabled || !proxy.sealedPassword) return proxy
    const { sealedPassword, ...rest } = proxy
    let password = this.opened.get(sealedPassword)
    if (password === undefined) {
      try {
        password = this.keychain().decryptString(Buffer.from(sealedPassword, 'base64'))
      } catch (error) {
        password = null
        log.warn('settings', 'a proxy password could not be opened', { error: String(error) })
      }
      this.opened.set(sealedPassword, password)
    }
    return password === null ? rest : { ...rest, password }
  }
}

/** The app's own, on the OS keychain. */
export const proxyPasswords = new ProxyPasswords(() => safeStorage)
