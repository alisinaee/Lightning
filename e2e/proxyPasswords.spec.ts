import { expect, test } from '@playwright/test'
import {
  hasClearPassword,
  keepSavedPasswords,
  preferencesForWindow,
  ProxyPasswords,
  type Keychain
} from '../src/main/proxyPasswords'
import type { NetworkPreferences, ProxyConfig } from '../src/shared/types'

// How a network's proxy password is kept (main/proxyPasswords.ts), on a stand-in keychain.

const SECRET = 'proxy-secret-4f1c'
const proxy: ProxyConfig = {
  enabled: true,
  type: 'http',
  host: 'proxy.example',
  port: 8080,
  username: 'reader'
}
const on = (change: object): NetworkPreferences => ({ a: { proxy: { ...proxy, ...change } } })

function keychain(available = true): Keychain & { asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    isEncryptionAvailable: () => {
      asked.push('available')
      return available
    },
    encryptString: (text) => {
      asked.push('seal')
      return Buffer.from([...text].reverse().join(''))
    },
    decryptString: (sealed) => {
      asked.push('open')
      if (sealed.toString() === 'foreign') throw new Error('another keychain')
      return [...sealed.toString()].reverse().join('')
    }
  }
}

test.describe('proxy passwords @smoke', () => {
  test('are sealed for the file and opened to connect', () => {
    const keys = keychain()
    const sealed = new ProxyPasswords(() => keys).seal({ ...on({ password: SECRET }), b: {} })
    expect(JSON.stringify(sealed)).not.toContain(SECRET)
    expect(hasClearPassword(sealed)).toBe(false)
    // As after a relaunch: opened once, however many connections go through it.
    const later = new ProxyPasswords(() => keys)
    expect(later.open(sealed.a.proxy)).toEqual({ ...proxy, password: SECRET })
    expect(later.open(sealed.a.proxy)).toEqual({ ...proxy, password: SECRET })
    expect(keys.asked.filter((what) => what === 'open')).toHaveLength(1)
  })

  test('leave the keychain alone when there is nothing to seal or open', () => {
    const keys = keychain()
    const passwords = new ProxyPasswords(() => keys)
    passwords.seal(on({}))
    passwords.seal(on({ sealedPassword: 'c2VhbGVk' }))
    passwords.open(undefined)
    passwords.open(proxy)
    passwords.open({ ...proxy, enabled: false, sealedPassword: 'c2VhbGVk' })
    expect(keys.asked).toEqual([])
  })

  test('without a keychain stay usable, and it is asked only once', () => {
    const keys = keychain(false)
    const passwords = new ProxyPasswords(() => keys)
    const kept = passwords.seal({ ...on({ password: SECRET }), b: { proxy: { ...proxy } } })
    expect(passwords.open(kept.a.proxy)?.password).toBe(SECRET)
    passwords.seal(kept)
    expect(keys.asked).toEqual(['available'])
  })

  test('one another keychain sealed is left out, and asked for once', () => {
    const keys = keychain()
    const passwords = new ProxyPasswords(() => keys)
    const foreign = { ...proxy, sealedPassword: Buffer.from('foreign').toString('base64') }
    expect(passwords.open(foreign)).toEqual(proxy)
    expect(passwords.open(foreign)).toEqual(proxy)
    expect(keys.asked).toEqual(['open'])
  })

  test('a window is told only that there is one', () => {
    for (const saved of [{ password: SECRET }, { sealedPassword: 'c2VhbGVk' }]) {
      expect(preferencesForWindow({ ...on(saved), b: { off: true } })).toEqual({
        a: { proxy: { ...proxy, hasPassword: true } },
        b: { off: true }
      })
    }
    expect(preferencesForWindow(on({}))).toEqual(on({}))
    expect(preferencesForWindow(undefined)).toEqual({})
  })

  test('one saved is kept only for the proxy and username it was typed for', () => {
    const saved = on({ sealedPassword: 'c2VhbGVk' })
    const keptFor = (change: object): string | undefined =>
      (keepSavedPasswords(on(change), saved) as NetworkPreferences).a.proxy?.sealedPassword
    expect(keptFor({ hasPassword: true })).toBe('c2VhbGVk')
    expect(keptFor({ enabled: false })).toBe('c2VhbGVk')
    expect(keptFor({ host: ' PROXY.example ' })).toBe('c2VhbGVk')
    for (const change of [
      { host: 'evil.example' },
      { port: 8081 },
      { type: 'socks5' },
      { username: 'someone' },
      { username: undefined },
      { password: '' },
      { password: 'new' },
      // A window can't put a sealed one in either, or send what isn't a proxy.
      { host: 'evil.example', sealedPassword: 'c2VhbGVk' },
      { host: 5 },
      { username: 5 }
    ]) {
      expect(keptFor(change), JSON.stringify(change)).toBeUndefined()
    }
    expect(keepSavedPasswords('nonsense', saved)).toBe('nonsense')
  })
})
