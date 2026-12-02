import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { expect, test } from '@playwright/test'

// extension/background.js run in a bare Node context with a stubbed `chrome` and `fetch`: the Spotify
// route contract (POST /v1/spotify), the activity read, and the right-click items. No browser, no app.

const EXTENSION = join(__dirname, '..', 'extension')
const KEY = 'a'.repeat(64)
const PLAYLIST = 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'

interface Call {
  method: string
  path: string
  body: Record<string, unknown> | null
  auth: string | null
}

interface Harness {
  calls: Call[]
  notes: string[]
  /** Sends a message to the background's listener; resolves what it responded (undefined when it did not). */
  message: (message: Record<string, unknown>) => Promise<unknown>
  menu: (info: Record<string, unknown>, tab?: Record<string, unknown>) => Promise<void>
  created: Record<string, unknown>[]
  /** Runs the extension's install handlers (which create the right-click items). */
  install: () => Promise<void>
}

type Answer = { status: number; json?: unknown }

function load(
  answers: { spotify?: Answer; activity?: Answer },
  stored: Record<string, unknown> = {}
): Harness {
  const calls: Call[] = []
  const notes: string[] = []
  const created: Record<string, unknown>[] = []
  const store: Record<string, unknown> = { key: KEY, ...stored }
  const installed: ((details: { reason: string }) => Promise<void>)[] = []
  let onMessage: (...args: unknown[]) => unknown = () => false
  let onMenu: (...args: unknown[]) => Promise<void> = async () => {}

  const anything = (): unknown =>
    new Proxy(() => Promise.resolve(), {
      get: (_target, prop) => (prop === 'then' ? undefined : anything()),
      apply: () => Promise.resolve([])
    })
  const chrome = new Proxy(
    {
      runtime: {
        getManifest: () => JSON.parse(readFileSync(join(EXTENSION, 'manifest.json'), 'utf8')),
        getURL: (path: string) => `chrome-extension://test/${path}`,
        onMessage: { addListener: (fn: typeof onMessage) => (onMessage = fn) },
        onStartup: { addListener: () => {} },
        onInstalled: { addListener: (fn: (typeof installed)[number]) => installed.push(fn) },
        reload: () => {}
      },
      i18n: { getUILanguage: () => 'en' },
      storage: {
        local: {
          get: async (defaults: Record<string, unknown>) =>
            Object.fromEntries(
              Object.entries(defaults).map(([k, v]) => [k, k in store ? store[k] : v])
            ),
          set: async (values: Record<string, unknown>) => void Object.assign(store, values)
        }
      },
      contextMenus: {
        create: (item: Record<string, unknown>) => void created.push(item),
        update: async () => {},
        removeAll: (done: () => void) => done(),
        onClicked: { addListener: (fn: typeof onMenu) => (onMenu = fn) }
      },
      notifications: { create: (item: { message: string }) => void notes.push(item.message) },
      alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
      downloads: { onCreated: { addListener: () => {} } },
      tabs: { onRemoved: { addListener: () => {} }, query: async () => [] }
    },
    { get: (target, prop) => (prop in target ? (target as never)[prop] : anything()) }
  )

  const fetchStub = async (
    url: string,
    init?: { method?: string; body?: string; headers?: Record<string, string> }
  ): Promise<unknown> => {
    const path = new URL(url).pathname
    calls.push({
      method: init?.method ?? 'GET',
      path,
      body: init?.body ? JSON.parse(init.body) : null,
      auth: init?.headers?.Authorization ?? null
    })
    const reply = (answer: Answer): unknown => ({
      ok: answer.status >= 200 && answer.status < 300,
      status: answer.status,
      json: async () => answer.json ?? {}
    })
    if (path === '/v1/ping')
      return reply({
        status: 200,
        json: { app: 'Lightning', version: '1.0.0-rc.55', extensionVersion: '1.1.0' }
      })
    if (path === '/v1/config') return reply({ status: 200, json: { language: 'en' } })
    if (path === '/v1/spotify')
      return reply(answers.spotify ?? { status: 200, json: { ok: true, route: 'spotify' } })
    if (path === '/v1/activity') return reply(answers.activity ?? { status: 404 })
    return reply({ status: 404 })
  }

  const context: Record<string, unknown> = {
    chrome,
    fetch: fetchStub,
    console,
    URL,
    setTimeout,
    clearTimeout,
    AbortSignal,
    navigator: { userAgent: 'test', language: 'en' }
  }
  context.self = context
  vm.createContext(context)
  context.importScripts = (...files: string[]) => {
    for (const file of files)
      vm.runInContext(readFileSync(join(EXTENSION, file), 'utf8'), context as never, {
        filename: file
      })
  }
  vm.runInContext(readFileSync(join(EXTENSION, 'background.js'), 'utf8'), context as never, {
    filename: 'background.js'
  })

  return {
    calls,
    notes,
    created,
    install: async () => {
      for (const listener of installed) await listener({ reason: 'install' })
    },
    message: (message) =>
      new Promise((resolve) => {
        const keep = onMessage(message, { tab: { url: PLAYLIST } }, resolve)
        if (!keep) setTimeout(() => resolve(undefined), 50)
      }),
    menu: (info, tab = { id: 1, url: 'https://example.com/' }) => onMenu(info, tab)
  }
}

const spotifyCall = (h: Harness): Call | undefined => h.calls.find((c) => c.path === '/v1/spotify')

test.describe('background: Spotify route', () => {
  test('sends the canonical address and the picked track ids with the key', async () => {
    const h = load({})
    const reply = (await h.message({
      type: 'spotify-send',
      url: `${PLAYLIST}?si=abc`,
      trackIds: ['4uLU6hMCjMI75M1A2tKUQC', 'not an id', '7qiZfU4dY1lWllzX7mPBI3']
    })) as Record<string, unknown>
    const call = spotifyCall(h)!
    expect(call.method).toBe('POST')
    expect(call.auth).toBe(`Bearer ${KEY}`)
    expect(call.body).toEqual({
      url: PLAYLIST,
      trackIds: ['4uLU6hMCjMI75M1A2tKUQC', '7qiZfU4dY1lWllzX7mPBI3']
    })
    // The app only opened its dialog: no counts.
    expect(reply).toEqual({ result: 'ok', message: 'Opened in Lightning' })
  })

  test('with "Download right away" on it asks the app to start, and shows its counts', async () => {
    const h = load(
      {
        spotify: {
          status: 200,
          json: { ok: true, route: 'spotify', started: { jobId: 'j1', queued: 37, skipped: 5 } }
        }
      },
      { spotifyStart: true }
    )
    const reply = (await h.message({ type: 'spotify-send', url: PLAYLIST })) as Record<
      string,
      unknown
    >
    expect(spotifyCall(h)!.body).toEqual({ url: PLAYLIST, start: true })
    expect(reply.message).toBe('Sent 37 tracks · 5 already downloaded, skipped')
    expect(reply.started).toEqual({ jobId: 'j1', queued: 37, skipped: 5 })
  })

  test('no skipped tracks, one track', async () => {
    const h = load({
      spotify: { status: 200, json: { ok: true, started: { jobId: 'j', queued: 1, skipped: 0 } } }
    })
    const reply = (await h.message({ type: 'spotify-send', url: PLAYLIST, start: true })) as Record<
      string,
      unknown
    >
    expect(reply.message).toBe('Sent 1 track')
    const more = load({
      spotify: { status: 200, json: { ok: true, started: { jobId: 'j', queued: 12, skipped: 0 } } }
    })
    expect(
      (
        (await more.message({ type: 'spotify-send', url: PLAYLIST, start: true })) as Record<
          string,
          unknown
        >
      ).message
    ).toBe('Sent 12 tracks')
  })

  test('says why when the app refuses: switched off, bad address', async () => {
    const off = load({ spotify: { status: 403, json: { error: 'off' } } })
    const reply = (await off.message({ type: 'spotify-send', url: PLAYLIST })) as Record<
      string,
      unknown
    >
    expect(reply.result).toBe('off')
    expect(reply.message).toBe('Turn on browser downloads in Lightning: Settings → Browser.')
    const bad = load({ spotify: { status: 400, json: { error: 'url' } } })
    expect(
      ((await bad.message({ type: 'spotify-send', url: PLAYLIST })) as Record<string, unknown>)
        .result
    ).toBe('error')
  })

  test('an address that is not a track, album or playlist is not sent', async () => {
    const h = load({})
    expect(
      await h.message({
        type: 'spotify-send',
        url: 'https://open.spotify.com/artist/0gxyHStUsqpMadRV0Di1Qt'
      })
    ).toBeUndefined()
    expect(spotifyCall(h)).toBeUndefined()
  })
})

test.describe('background: right-click menu', () => {
  test('items for Spotify links and pages, with match patterns for the three routes', async () => {
    const h = load({})
    await h.install()
    const link = h.created.find((item) => item.id === 'lightning-spotify')!
    const page = h.created.find((item) => item.id === 'lightning-spotify-page')!
    expect(link.contexts).toEqual(['link'])
    expect(page.contexts).toEqual(['page'])
    for (const kind of ['track', 'album', 'playlist']) {
      expect(link.targetUrlPatterns).toContain(`https://open.spotify.com/${kind}/*`)
      expect(page.documentUrlPatterns).toContain(`https://open.spotify.com/intl-*/${kind}/*`)
    }
  })

  test('a Spotify link, the page itself and a spotify: URI all go to /v1/spotify', async () => {
    for (const [info, expected] of [
      [
        {
          menuItemId: 'lightning-spotify',
          linkUrl: 'https://open.spotify.com/album/4LH4d3cOWNNsVw41Gqt2kv?si=x'
        },
        'https://open.spotify.com/album/4LH4d3cOWNNsVw41Gqt2kv'
      ],
      [{ menuItemId: 'lightning-spotify-page', pageUrl: PLAYLIST }, PLAYLIST],
      // The generic "Download with Lightning" on a link also recognises a spotify: URI.
      [
        { menuItemId: 'lightning-download', linkUrl: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC' },
        'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC'
      ]
    ] as const) {
      const h = load({})
      await h.menu(info)
      expect(spotifyCall(h)!.body).toEqual({ url: expected })
      expect(h.notes).toEqual(['Opened in Lightning'])
    }
  })
})

test.describe('background: activity', () => {
  test('returns at most five jobs; an older app without the route says unavailable', async () => {
    const jobs = Array.from({ length: 7 }, (_, i) => ({
      id: `j${i}`,
      kind: 'download',
      title: `T${i}`,
      status: 'downloading',
      progress: 0.1
    }))
    const h = load({ activity: { status: 200, json: { jobs } } })
    const reply = (await h.message({ type: 'activity' })) as { result: string; jobs: unknown[] }
    expect(reply.result).toBe('ok')
    expect(reply.jobs).toHaveLength(5)
    expect(h.calls.find((c) => c.path === '/v1/activity')!.auth).toBe(`Bearer ${KEY}`)
    expect(await load({}).message({ type: 'activity' })).toEqual({ result: 'unavailable' })
  })
})

test.describe('manifest', () => {
  const manifest = JSON.parse(readFileSync(join(EXTENSION, 'manifest.json'), 'utf8'))

  test('version 1.1.0, an options page, the Spotify content script, host permissions unchanged', () => {
    expect(manifest.version).toBe('1.1.0')
    expect(manifest.options_ui.page).toBe('options.html')
    expect(manifest.host_permissions).toEqual(['http://*/*', 'https://*/*'])
    const spotify = manifest.content_scripts.find((c: { matches: string[] }) =>
      c.matches.includes('https://open.spotify.com/*')
    )
    expect(spotify.run_at).toBe('document_idle')
    expect(spotify.js).toEqual([
      'i18n.js',
      'tokens.js',
      'ui-kit.js',
      'spotify-ref.js',
      'spotify-page.js'
    ])
  })

  test('every file the manifest names exists', () => {
    const files: string[] = [
      manifest.action.default_popup,
      manifest.options_ui.page,
      manifest.background.service_worker,
      ...manifest.background.scripts,
      ...manifest.content_scripts.flatMap((c: { js: string[] }) => c.js)
    ]
    for (const file of files) expect(existsSync(join(EXTENSION, file)), file).toBe(true)
  })
})
