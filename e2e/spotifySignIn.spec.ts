import { expect, test } from '@playwright/test'
import { getBrowserSignIn, BROWSER_SIGN_IN_URL } from '../src/main/youtube/browserSignIn'
import { createSignInBroker, ASK_BROWSER_MS } from '../src/main/youtube/signInBroker'
import { createSignInAssist, type SignInAssistDeps } from '../src/main/spotify/signInAssist'
import type { SpotifyHold, SpotifySignInEvent } from '../src/shared/spotify'

// Spotify asking the browser extension for a fresh YouTube sign-in. Node only, all fakes.

interface Harness {
  c: { now: () => number; advance: (ms: number) => void }
  broker: ReturnType<typeof createSignInBroker>
  assist: ReturnType<typeof createSignInAssist>
  released: SpotifyHold[]
  pushed: SpotifySignInEvent[]
  logs: string[]
  timers: Array<() => void>
}

function clock(): { now: () => number; advance: (ms: number) => void } {
  let at = 1_000_000
  return { now: () => at, advance: (ms) => (at += ms) }
}

function setup(over: Partial<SignInAssistDeps> = {}): Harness {
  return build(over)
}

function build(over: Partial<SignInAssistDeps>): Harness {
  const c = clock()
  const broker = createSignInBroker(c.now)
  const released: SpotifyHold[] = []
  const pushed: SpotifySignInEvent[] = []
  const logs: string[] = []
  const timers: Array<() => void> = []
  const assist = createSignInAssist({
    broker,
    releaseHold: (only) => released.push(only),
    manualCookies: async () => false,
    push: (event) => pushed.push(event),
    log: (message) => logs.push(message),
    now: c.now,
    setTimer: (fn) => {
      timers.push(fn)
      return () => undefined
    },
    ...over
  })
  return { c, broker, assist, released, pushed, logs, timers }
}

test('broker: a request lasts until its deadline; delivery clears it and tells listeners', () => {
  const c = clock()
  const broker = createSignInBroker(c.now)
  expect(broker.wantsFreshSignIn()).toBe(false)
  broker.requestFreshSignIn('spotify')
  expect(broker.wantsFreshSignIn()).toBe(true)
  expect(broker.reason()).toBe('spotify')
  c.advance(ASK_BROWSER_MS + 1)
  expect(broker.wantsFreshSignIn()).toBe(false)

  broker.requestFreshSignIn('spotify', c.now() + 5)
  let heard = 0
  const off = broker.onFreshSignIn(() => heard++)
  broker.deliverFreshSignIn()
  expect(heard).toBe(1)
  expect(broker.wantsFreshSignIn()).toBe(false)
  off()
  broker.deliverFreshSignIn()
  expect(heard).toBe(1)

  expect(broker.extensionSeenRecently()).toBe(false)
  broker.markExtensionSeen()
  expect(broker.extensionSeenRecently()).toBe(true)
  c.advance(3 * 60_000)
  expect(broker.extensionSeenRecently()).toBe(false)
})

test('hold -> request -> deliver -> releaseHold', async () => {
  const s = setup()
  s.broker.markExtensionSeen()
  expect(await s.assist.signInNeeded('hold')).toBe('asking-browser')
  expect(s.broker.wantsFreshSignIn()).toBe(true)
  expect(s.logs.filter((l) => /asks the browser/.test(l))).toHaveLength(1)
  // A second need while the request is open does not log or ask again.
  await s.assist.signInNeeded('test')
  expect(s.logs.filter((l) => /asks the browser/.test(l))).toHaveLength(1)

  s.broker.deliverFreshSignIn()
  expect(s.released).toEqual(['youtube-signin'])
  expect(s.pushed.at(-1)).toEqual({ arrived: true })
  expect(s.logs.some((l) => /arrived/.test(l))).toBe(true)
})

test('without the extension the person is told to fix it, but the request stays open', async () => {
  const s = setup()
  expect(await s.assist.signInNeeded('test')).toBe('needs-user')
  expect(s.broker.wantsFreshSignIn()).toBe(true)
})

test('gives up after two fresh sign-ins in a row fail', async () => {
  const s = setup()
  s.broker.markExtensionSeen()
  await s.assist.signInNeeded('hold')
  s.broker.deliverFreshSignIn() // attempt 1
  s.c.advance(10_000)
  expect(await s.assist.signInNeeded('hold')).toBe('asking-browser') // failed once: asks again
  s.broker.deliverFreshSignIn() // attempt 2
  s.c.advance(10_000)
  expect(await s.assist.signInNeeded('hold')).toBe('needs-user') // failed twice: stays held
  expect(s.broker.wantsFreshSignIn()).toBe(false)
  expect(s.logs.some((l) => /gave up/.test(l))).toBe(true)
  expect(s.released).toHaveLength(2)
  // It stays given up for a while, and tries again afterwards.
  expect(await s.assist.signInNeeded('test')).toBe('needs-user')
  s.c.advance(6 * 60_000)
  s.broker.markExtensionSeen()
  expect(await s.assist.signInNeeded('hold')).toBe('asking-browser')
})

test('a wall long after a fresh sign-in is a new problem, not a failed attempt', async () => {
  const s = setup()
  s.broker.markExtensionSeen()
  await s.assist.signInNeeded('hold')
  s.broker.deliverFreshSignIn()
  s.c.advance(10 * 60_000)
  s.broker.markExtensionSeen()
  expect(await s.assist.signInNeeded('hold')).toBe('asking-browser')
})

test('the browser not answering in time gives up', async () => {
  const s = setup()
  s.broker.markExtensionSeen()
  await s.assist.signInNeeded('hold')
  s.c.advance(ASK_BROWSER_MS + 1000)
  s.timers[0]()
  expect(s.assist.state()).toBe('needs-user')
  expect(s.pushed.at(-1)).toEqual({ signIn: 'needs-user' })
  expect(s.logs.some((l) => /gave up/.test(l))).toBe(true)
})

test('a chosen cookies.txt is never asked over', async () => {
  const s = setup({ manualCookies: async () => true })
  s.broker.markExtensionSeen()
  expect(await s.assist.signInNeeded('hold')).toBe('needs-user')
  expect(s.broker.wantsFreshSignIn()).toBe(false)
})

test('the get-sign-in button asks the broker and opens the browser', async () => {
  const broker = createSignInBroker()
  const opened: string[] = []
  const result = await getBrowserSignIn(broker, async (url) => void opened.push(url))
  expect(result).toEqual({ opened: true })
  expect(opened).toEqual([BROWSER_SIGN_IN_URL])
  expect(broker.wantsFreshSignIn()).toBe(true)
  expect(broker.reason()).toBe('button')

  const failing = await getBrowserSignIn(createSignInBroker(), async () => {
    throw new Error('no browser')
  })
  expect(failing).toEqual({ opened: false })
})
