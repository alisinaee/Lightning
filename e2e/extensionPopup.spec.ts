import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test, type Page } from '@playwright/test'
import { plainBrowser } from './extensionBrowser'

// The popup and the options page, loaded from the extension folder in a plain Chromium page with a
// stubbed `chrome` API (no extension install, no Electron). Each test renders one state.

test.use(plainBrowser())

const ROOT = join(__dirname, '..')
const EXTENSION = join(ROOT, 'extension')

interface Tab {
  url: string
  title?: string
  id?: number
}

interface Stub {
  tab?: Tab | null
  /** Replies by message type (the first matching one wins). */
  replies?: Record<string, unknown>
  stored?: Record<string, unknown>
  /** What the Spotify page script says when asked (none = no script in the tab). */
  spotifyInfo?: unknown
  ui?: string
  version?: string
}

const CONNECTED = {
  status: {
    port: 17891,
    paired: true,
    version: '1.0.0-rc.55',
    bundledVersion: '1.1.0',
    language: ''
  },
  test: { result: 'ok' },
  videos: { videos: [] },
  activity: { result: 'unavailable' }
}

async function open(
  page: Page,
  file: 'popup.html' | 'options.html',
  stub: Stub = {}
): Promise<void> {
  await page.addInitScript((s) => {
    const w = window as unknown as Record<string, unknown>
    const calls: Record<string, unknown>[] = []
    const writes: Record<string, unknown>[] = []
    const store: Record<string, unknown> = { ...(s.stored ?? {}) }
    w.__calls = calls
    w.__writes = writes
    w.chrome = {
      runtime: {
        id: 'test-extension',
        getManifest: () => ({ version: s.version ?? '1.1.0' }),
        openOptionsPage: () => calls.push({ type: 'options-page' }),
        sendMessage: async (message: { type: string }) => {
          calls.push(message)
          return (s.replies ?? {})[message.type] ?? {}
        }
      },
      storage: {
        local: {
          get: async (defaults: Record<string, unknown>) => {
            const out: Record<string, unknown> = {}
            for (const key of Object.keys(defaults))
              out[key] = key in store ? store[key] : defaults[key]
            return out
          },
          set: async (values: Record<string, unknown>) => {
            writes.push(values)
            Object.assign(store, values)
          }
        },
        onChanged: { addListener: () => {} }
      },
      tabs: {
        query: async () => (s.tab === null ? [] : [{ id: 7, title: 'A page', ...s.tab }]),
        sendMessage: async () => {
          if (s.spotifyInfo === undefined) throw new Error('no script in this tab')
          return s.spotifyInfo
        }
      },
      i18n: { getUILanguage: () => s.ui ?? 'en' }
    }
  }, stub)
  await page.goto(pathToFileURL(join(EXTENSION, file)).href)
}

const calls = (page: Page): Promise<Record<string, unknown>[]> =>
  page.evaluate(() => (window as unknown as { __calls: Record<string, unknown>[] }).__calls)
const writes = (page: Page): Promise<Record<string, unknown>[]> =>
  page.evaluate(() => (window as unknown as { __writes: Record<string, unknown>[] }).__writes)
const typesOf = async (page: Page): Promise<string[]> =>
  (await calls(page)).map((c) => c.type as string)

test.describe('popup states', () => {
  test('connected: chip with the app version, no pairing card, no Recent card on an older app', async ({
    page
  }) => {
    await open(page, 'popup.html', {
      tab: { url: 'https://example.com/video' },
      replies: CONNECTED
    })
    await expect(page.locator('#chip')).toHaveText('Connected · Lightning 1.0.0-rc.55')
    await expect(page.locator('#chip')).toHaveAttribute('data-state', 'ok')
    await expect(page.locator('#conn')).toBeHidden()
    // GET /v1/activity answered 404: the Recent card stays hidden.
    await expect(page.locator('#recent')).toBeHidden()
    await expect(page.locator('#ver')).toHaveText('v1.1.0')
  })

  test('connected: the Recent card shows the last jobs with progress', async ({ page }) => {
    await open(page, 'popup.html', {
      tab: { url: 'https://example.com/' },
      replies: {
        ...CONNECTED,
        activity: {
          result: 'ok',
          jobs: [
            {
              id: 'a',
              kind: 'spotify',
              title: 'Road Trip',
              status: 'downloading',
              progress: 0.4,
              done: 12,
              total: 30
            },
            { id: 'b', kind: 'download', title: 'ubuntu.iso', status: 'completed', progress: 1 }
          ]
        }
      }
    })
    const rows = page.locator('#recent-list .job')
    await expect(rows).toHaveCount(2)
    await expect(rows.first()).toContainText('Road Trip')
    await expect(rows.first()).toContainText('12 of 30')
    await expect(rows.first().getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40')
    await expect(rows.nth(1).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100')
  })

  test('not running: "Open Lightning" starts the app, then checks again', async ({ page }) => {
    await open(page, 'popup.html', {
      tab: { url: 'https://example.com/' },
      replies: { status: { port: null, paired: false, version: null }, launch: { port: null } }
    })
    await expect(page.locator('#chip')).toHaveText('Not running')
    await expect(page.locator('#conn')).toBeVisible()
    await expect(page.locator('#conn-title')).toHaveText("Lightning isn't running")
    await expect(page.locator('#pair')).toBeHidden()
    await page.getByRole('button', { name: 'Open Lightning' }).click()
    await expect.poll(() => typesOf(page)).toContain('launch')
    // It checks the state again after the start.
    await expect
      .poll(async () => (await typesOf(page)).filter((t) => t === 'status').length)
      .toBe(2)
  })

  test('pairing needed: a Pair button, and a way to paste the key by hand', async ({ page }) => {
    await open(page, 'popup.html', {
      tab: { url: 'https://example.com/' },
      replies: {
        status: { port: 17891, paired: false, version: '1.0.0' },
        repair: { changed: false }
      }
    })
    await expect(page.locator('#chip')).toHaveText('Pairing needed')
    await expect(page.locator('#conn-title')).toHaveText('Not paired yet')
    await page.getByRole('button', { name: 'Pair', exact: true }).click()
    await expect(page.locator('#conn-msg')).toContainText('No new key found')
    await page.getByRole('button', { name: 'Paste the key manually' }).click()
    expect(await typesOf(page)).toContain('options-page')
  })

  test('wrong key: says so and offers Pair', async ({ page }) => {
    await open(page, 'popup.html', {
      tab: { url: 'https://example.com/' },
      replies: { ...CONNECTED, test: { result: 'key' } }
    })
    await expect(page.locator('#chip')).toHaveText('Wrong key')
    await expect(page.locator('#conn-title')).toHaveText('Wrong pairing key')
    await expect(page.getByRole('button', { name: 'Pair', exact: true })).toBeVisible()
  })

  test('a newer extension in Lightning’s folder shows the reload notice; an update shows a toast once', async ({
    page
  }) => {
    await open(page, 'popup.html', {
      tab: { url: 'https://example.com/' },
      stored: { updatedTo: '1.1.0' },
      replies: { ...CONNECTED, status: { ...CONNECTED.status, bundledVersion: '1.2.0' } }
    })
    await expect(page.locator('#update')).toBeVisible()
    await expect(page.locator('#toast')).toHaveText('Updated to 1.1.0')
    expect(await writes(page)).toContainEqual({ updatedTo: '' })
  })
})

test.describe('popup "This page" card', () => {
  test('any page: find media, scan, and the files found with a Download each', async ({ page }) => {
    await open(page, 'popup.html', {
      tab: { url: 'https://example.com/watch', title: 'Example' },
      replies: {
        ...CONNECTED,
        videos: {
          videos: [
            {
              name: 'clip.mp4',
              format: 'MP4',
              size: 5242880,
              url: 'https://cdn.example.com/clip.mp4'
            }
          ]
        },
        'video-find': { result: 'ok', message: 'Sent to Lightning.' },
        'video-send': { result: 'ok', message: 'Sent to Lightning.' }
      }
    })
    await expect(page.locator('#page-actions')).toContainText('Find media on this page')
    await expect(page.getByRole('button', { name: /Scan this page/ })).toBeEnabled()
    await expect(page.locator('#page-actions').getByRole('button')).toHaveCount(2)
    await expect(page.locator('.video-row')).toContainText('clip.mp4')
    await expect(page.locator('.video-row')).toContainText('MP4 · 5.0 MB')

    await page.getByRole('button', { name: /Find media on this page/ }).click()
    await expect(page.locator('#page-msg')).toHaveText('Sent to Lightning.')
    await page.locator('.video-row').getByRole('button', { name: 'Download' }).click()
    expect(await calls(page)).toContainEqual(
      expect.objectContaining({ type: 'video-send', pageUrl: 'https://example.com/watch' })
    )
  })

  test('YouTube watch page: Download video and Select videos', async ({ page }) => {
    await open(page, 'popup.html', {
      tab: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'A video' },
      replies: { ...CONNECTED, 'page-download': { result: 'ok', message: 'Sent to Lightning.' } }
    })
    await expect(page.locator('body')).toHaveAttribute('data-site', 'youtube')
    await page.getByRole('button', { name: /Download video/ }).click()
    expect(await calls(page)).toContainEqual({
      type: 'page-download',
      pageUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      title: 'A video'
    })
    await expect(page.getByRole('button', { name: /Select videos/ })).toBeEnabled()
    await page.getByRole('button', { name: /Select videos/ }).click()
    expect(await calls(page)).toContainEqual({ type: 'youtube-select-tab', tabId: 7 })
  })

  test('YouTube home page: no Download video, a hint instead', async ({ page }) => {
    await open(page, 'popup.html', { tab: { url: 'https://www.youtube.com/' }, replies: CONNECTED })
    await expect(page.getByRole('button', { name: /Download video/ })).toHaveCount(0)
    await expect(page.locator('#page-hint')).toContainText('Open a video')
    await expect(page.getByRole('button', { name: /Select videos/ })).toBeVisible()
  })

  test('TikTok video: accent follows the site', async ({ page }) => {
    await open(page, 'popup.html', {
      tab: { url: 'https://www.tiktok.com/@someone/video/7234567890123456789' },
      replies: CONNECTED
    })
    await expect(page.locator('body')).toHaveAttribute('data-site', 'tiktok')
    await expect(page.getByRole('button', { name: /Download video/ })).toBeVisible()
  })

  test('Spotify playlist: Download this playlist (with the track count) and Select tracks…', async ({
    page
  }) => {
    await open(page, 'popup.html', {
      tab: { url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=x' },
      spotifyInfo: { kind: 'playlist', count: 50 },
      replies: {
        ...CONNECTED,
        'spotify-send': { result: 'ok', message: 'Sent 37 tracks · 5 already downloaded, skipped' }
      }
    })
    await expect(page.locator('body')).toHaveAttribute('data-site', 'spotify')
    const download = page.getByRole('button', { name: /Download this playlist/ })
    await expect(download).toContainText('50 tracks')
    await download.click()
    await expect(page.locator('#page-msg')).toHaveText(
      'Sent 37 tracks · 5 already downloaded, skipped'
    )
    expect(await calls(page)).toContainEqual({
      type: 'spotify-send',
      url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'
    })
    await page.getByRole('button', { name: /Select tracks/ }).click()
    expect(await calls(page)).toContainEqual({ type: 'spotify-select-tab', tabId: 7 })
  })

  test('Spotify album and track: the label follows, a track has no Select', async ({ page }) => {
    await open(page, 'popup.html', {
      tab: { url: 'https://open.spotify.com/album/4LH4d3cOWNNsVw41Gqt2kv' },
      replies: CONNECTED
    })
    await expect(page.getByRole('button', { name: /Download this album/ })).toBeVisible()
    await expect(page.getByRole('button', { name: /Select tracks/ })).toBeVisible()

    const track = await page.context().newPage()
    await open(track, 'popup.html', {
      tab: { url: 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC' },
      replies: CONNECTED
    })
    await expect(track.getByRole('button', { name: /Download this track/ })).toBeVisible()
    await expect(track.getByRole('button', { name: /Select tracks/ })).toHaveCount(0)
  })

  test('a browser page (no web address): just a hint', async ({ page }) => {
    await open(page, 'popup.html', { tab: { url: 'chrome://extensions' }, replies: CONNECTED })
    await expect(page.locator('#page-hint')).toHaveText('Open a web page to download from it.')
    await expect(page.locator('#page-actions button')).toHaveCount(0)
  })
})

test.describe('popup: sign-in, switch, settings, language, theme', () => {
  test('Send fresh sign-in reuses the background action and shows the answer', async ({ page }) => {
    await open(page, 'popup.html', {
      tab: { url: 'https://example.com/' },
      stored: { signInAt: Date.now() - 2 * 60000 },
      replies: { ...CONNECTED, 'youtube-sign-in': { signedIn: true, sent: true } }
    })
    await expect(page.locator('#signin-when')).toHaveText('Saved in Lightning · 2 min ago')
    await page.getByRole('button', { name: 'Send fresh sign-in' }).click()
    await expect(page.locator('#signin-msg')).toHaveText('Sent to Lightning.')
    await expect(page.locator('#signin-when')).toHaveText('Saved in Lightning · just now')
    expect(await typesOf(page)).toContain('youtube-sign-in')
  })

  test('not signed in to YouTube in this browser: says to sign in first', async ({ page }) => {
    await open(page, 'popup.html', {
      tab: { url: 'https://example.com/' },
      replies: { ...CONNECTED, 'youtube-sign-in': { signedIn: false } }
    })
    await expect(page.locator('#signin-when')).toHaveText('Not sent to Lightning yet')
    await page.getByRole('button', { name: 'Send fresh sign-in' }).click()
    await expect(page.locator('#signin-msg')).toHaveText(
      'Sign in to YouTube in this browser first.'
    )
  })

  test('the take-over switch saves, the gear opens the options page', async ({ page }) => {
    await open(page, 'popup.html', { tab: { url: 'https://example.com/' }, replies: CONNECTED })
    await page.locator('.switch').click()
    await expect.poll(() => writes(page)).toContainEqual({ enabled: false })
    await page.getByRole('button', { name: 'Settings' }).click()
    expect(await typesOf(page)).toContain('options-page')
  })

  test('Persian: right to left, in Persian, nothing wider than the popup', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 900 })
    await open(page, 'popup.html', {
      tab: { url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' },
      replies: { ...CONNECTED, status: { ...CONNECTED.status, language: 'fa' } }
    })
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl')
    await expect(page.locator('#chip-text')).toContainText('متصل')
    await expect(page.getByRole('button', { name: /دانلود این پلی‌لیست/ })).toBeVisible()
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - 360)
    expect(overflow).toBeLessThanOrEqual(0)
  })

  test('Russian text fits too', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 900 })
    await open(page, 'popup.html', {
      tab: { url: 'https://example.com/' },
      ui: 'ru-RU',
      replies: CONNECTED
    })
    await expect(page.locator('#page-actions')).toContainText('Найти медиа на странице')
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - 360)
    ).toBeLessThanOrEqual(0)
  })

  test('dark follows the browser, and Lightning’s own theme wins when it said one', async ({
    page
  }) => {
    await page.emulateMedia({ colorScheme: 'dark' })
    await open(page, 'popup.html', { tab: { url: 'https://example.com/' }, replies: CONNECTED })
    // The app's dark background (#1b1e20), from tokens.css.
    expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
      'rgb(27, 30, 32)'
    )

    const light = await page.context().newPage()
    await light.emulateMedia({ colorScheme: 'dark' })
    await open(light, 'popup.html', {
      tab: { url: 'https://example.com/' },
      stored: { theme: 'light' },
      replies: CONNECTED
    })
    expect(await light.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
      'rgb(255, 255, 255)'
    )
  })

  test('keyboard: Tab reaches the chip, the gear, then every action; Enter activates', async ({
    page
  }) => {
    await open(page, 'popup.html', {
      tab: { url: 'https://example.com/' },
      replies: { ...CONNECTED, 'video-find': { result: 'ok', message: 'Sent to Lightning.' } }
    })
    await expect(page.locator('#find')).toBeVisible()
    await page.keyboard.press('Tab')
    await expect(page.locator('#chip')).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(page.locator('#gear')).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(page.locator('#find')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.locator('#page-msg')).toHaveText('Sent to Lightning.')
    // Status text is announced: the message and connection cards are live regions.
    await expect(page.locator('#page-msg')).toHaveAttribute('aria-live', 'polite')
    await expect(page.locator('#conn')).toHaveAttribute('aria-live', 'polite')
  })

  test('the spinner shows at once: busy is set before the answer comes back', async ({ page }) => {
    await page.addInitScript(() => {
      // A slow background: the answer takes a second.
      const w = window as unknown as { __slow: boolean }
      w.__slow = true
    })
    await open(page, 'popup.html', {
      tab: { url: 'https://example.com/' },
      replies: { ...CONNECTED }
    })
    await page.evaluate(() => {
      const chrome = (
        window as unknown as {
          chrome: { runtime: { sendMessage: (m: { type: string }) => Promise<unknown> } }
        }
      ).chrome
      const original = chrome.runtime.sendMessage
      chrome.runtime.sendMessage = (m) =>
        m.type === 'video-find'
          ? new Promise((resolve) =>
              setTimeout(() => resolve({ result: 'ok', message: 'Sent' }), 1000)
            )
          : original(m)
    })
    const started = Date.now()
    await page.locator('#find').click()
    await expect(page.locator('#find')).toHaveAttribute('aria-busy', 'true')
    expect(Date.now() - started).toBeLessThan(500)
    await expect(page.locator('#find .spin')).toBeVisible()
    await expect(page.locator('#find')).toHaveAttribute('data-state', 'ok', { timeout: 3000 })
  })
})

test.describe('options page', () => {
  test('shows the saved values and saves live, with no Save button', async ({ page }) => {
    await open(page, 'options.html', {
      stored: { minSizeMB: 5, excluded: 'a.example', videoCookies: 'none', spotifyStart: false }
    })
    await expect(page.locator('#minSizeMB')).toHaveValue('5')
    await expect(page.locator('#excluded')).toHaveValue('a.example')
    await expect(page.locator('#videoCookies')).toHaveValue('none')
    await expect(page.getByRole('button', { name: /^Save$/ })).toHaveCount(0)

    await page.locator('#videoCookies').selectOption('saved')
    await expect.poll(() => writes(page)).toContainEqual({ videoCookies: 'saved' })
    await expect(page.locator('#state')).toHaveText('Saved')

    await page.locator('#spotifyStart').evaluate((el: HTMLInputElement) => el.click())
    await expect.poll(() => writes(page)).toContainEqual({ spotifyStart: true })

    await page.locator('#minSizeMB').fill('12')
    // A typed field is saved a moment after typing stops, without leaving the field.
    await expect.poll(() => writes(page), { timeout: 3000 }).toContainEqual({ minSizeMB: 12 })
    await page.locator('#excluded').fill('x.example\ny.example')
    await expect
      .poll(() => writes(page), { timeout: 3000 })
      .toContainEqual({ excluded: 'x.example\ny.example' })
  })

  test('the pairing key can still be pasted, and is checked', async ({ page }) => {
    await open(page, 'options.html', { replies: { test: { result: 'ok' } } })
    await page.locator('#key').fill(`  ${'a'.repeat(64)}  `)
    await page.locator('#key').blur()
    await expect.poll(() => writes(page)).toContainEqual({ key: 'a'.repeat(64) })
    await expect(page.locator('#state')).toHaveText('Key saved.')
  })

  test('Persian options page is right to left', async ({ page }) => {
    await open(page, 'options.html', { stored: { lang: 'fa' } })
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl')
    await expect(page.locator('h1')).toHaveText('گزینه‌های Lightning')
  })
})

test('extension/tokens.css and tokens.js match the app’s stylesheet', () => {
  // The generator reads src/renderer/src/assets/main.css; a drift fails here with the fix in the message.
  expect(() =>
    execFileSync('node', [join(ROOT, 'scripts', 'extension-tokens.mjs'), '--check'], {
      stdio: 'pipe'
    })
  ).not.toThrow()
})
