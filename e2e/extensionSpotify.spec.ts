import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { plainBrowser } from './extensionBrowser'

// extension/spotify-page.js against saved HTML fixtures of Spotify's track, album and playlist pages.
// No extension install and no Electron window: the page is served by Playwright's router at the real
// open.spotify.com address, the content scripts are added in the order the manifest loads them, and
// `chrome` is a stub that records what the page script sends to the background.

const EXTENSION = join(__dirname, '..', 'extension')
const FIXTURES = join(__dirname, 'fixtures', 'extension')
const SCRIPTS = ['i18n.js', 'tokens.js', 'ui-kit.js', 'spotify-ref.js', 'spotify-page.js']

const PLAYLIST = 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'
const ALBUM = 'https://open.spotify.com/album/4LH4d3cOWNNsVw41Gqt2kv'
const TRACK = 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC'
const IDS = [
  '4uLU6hMCjMI75M1A2tKUQC',
  '7qiZfU4dY1lWllzX7mPBI3',
  '0VjIjW4GlUZAMYd2vXMi3b',
  '3n3Ppam7vgaVa1iaRUc9Lp',
  '2takcwOaAZWiXQijPHIx7B'
]

test.use(plainBrowser())

const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8')

interface Sent {
  type: string
  url?: string
  trackIds?: string[]
}

interface Options {
  /** The page's HTML (default: the playlist fixture). */
  html?: string
  reply?: Record<string, unknown>
  stored?: Record<string, unknown>
}

async function open(page: Page, url: string, options: Options = {}): Promise<void> {
  const file = url.includes('/album/')
    ? 'spotify-album.html'
    : url.includes('/track/')
      ? 'spotify-track.html'
      : 'spotify-playlist.html'
  const html = options.html ?? fixture(file)
  await page.route('https://open.spotify.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: html })
  )
  await page.addInitScript(
    ({ reply, stored }) => {
      const w = window as unknown as Record<string, unknown>
      w.__sent = []
      w.__listeners = []
      w.chrome = {
        runtime: {
          id: 'test-extension',
          sendMessage: async (message: unknown) => {
            ;(w.__sent as unknown[]).push(message)
            return reply
          },
          onMessage: { addListener: (fn: unknown) => (w.__listeners as unknown[]).push(fn) }
        },
        storage: {
          local: { get: async () => stored },
          onChanged: { addListener: () => {} }
        },
        i18n: { getUILanguage: () => 'en' }
      }
    },
    {
      reply: options.reply ?? { result: 'ok', message: 'Opened in Lightning' },
      stored: options.stored ?? {}
    }
  )
  await page.goto(url)
  for (const file of SCRIPTS) await page.addScriptTag({ path: join(EXTENSION, file) })
}

const sent = (page: Page): Promise<Sent[]> =>
  page.evaluate(() => (window as unknown as { __sent: Sent[] }).__sent)

/** What the page's popup/background messages would reach: calls the script's runtime listener. */
const fromBackground = (page: Page, message: unknown): Promise<unknown> =>
  page.evaluate(
    (m) =>
      new Promise((resolve) => {
        const listeners = (window as unknown as { __listeners: ((...a: unknown[]) => void)[] })
          .__listeners
        for (const listener of listeners) listener(m, {}, resolve)
      }),
    message
  )

const header = (page: Page): Locator => page.locator('#lightning-spotify-header')
const bar = (page: Page): Locator => page.locator('#lightning-spotify-bar')
const boxes = (page: Page): Locator => page.locator('[data-lightning-box]')

test.describe('Spotify page script (extension/spotify-page.js)', () => {
  test('a playlist page gets the header button inside the action bar, and sends the canonical address', async ({
    page
  }) => {
    await open(page, `${PLAYLIST}?si=abc123`)
    const button = header(page).getByRole('button', { name: 'Download with Lightning' })
    await expect(button).toBeVisible()
    // It sits in Spotify's own action row, not floating.
    await expect(
      page.locator('[data-testid="action-bar-row"] #lightning-spotify-header')
    ).toHaveCount(1)
    await expect(page.locator('#lightning-spotify-pill')).toHaveCount(0)

    await button.click()
    await expect(page.getByRole('status').filter({ hasText: 'Opened in Lightning' })).toBeVisible()
    expect(await sent(page)).toEqual([{ type: 'spotify-send', url: PLAYLIST }])
  })

  test('shows the app’s answer: counts when it started the download itself', async ({ page }) => {
    await open(page, PLAYLIST, {
      reply: {
        result: 'ok',
        message: 'Sent 37 tracks · 5 already downloaded, skipped',
        started: { jobId: 'j1', queued: 37, skipped: 5 }
      }
    })
    await header(page).getByRole('button', { name: 'Download with Lightning' }).click()
    await expect(page.getByRole('status')).toContainText(
      'Sent 37 tracks · 5 already downloaded, skipped'
    )
  })

  test('says what went wrong when Lightning is not running', async ({ page }) => {
    await open(page, PLAYLIST, { reply: { result: 'down', message: 'Lightning is not running.' } })
    await header(page).getByRole('button', { name: 'Download with Lightning' }).click()
    await expect(page.getByRole('alert')).toContainText('Lightning is not running.')
  })

  test('select mode: a checkbox per row, a sticky bar, and the picked track ids go out', async ({
    page
  }) => {
    await open(page, PLAYLIST)
    await expect(boxes(page)).toHaveCount(0)
    await header(page).getByRole('button', { name: 'Select tracks' }).click()

    await expect(boxes(page)).toHaveCount(5)
    await expect(bar(page)).toContainText('No tracks selected')
    await expect(bar(page).getByRole('button', { name: 'Download' })).toBeDisabled()

    await boxes(page).nth(1).click()
    await boxes(page).nth(3).click()
    await boxes(page).nth(0).click()
    await expect(bar(page)).toContainText('3 selected')
    await expect(boxes(page).nth(1)).toHaveAttribute('aria-checked', 'true')
    await expect(boxes(page).nth(2)).toHaveAttribute('aria-checked', 'false')

    await bar(page).getByRole('button', { name: 'Download 3' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Opened in Lightning' })).toBeVisible()
    const messages = await sent(page)
    expect(messages).toHaveLength(1)
    expect(messages[0].type).toBe('spotify-send')
    expect(messages[0].url).toBe(PLAYLIST)
    // No other rows leak in; the order is the order of the clicks.
    expect(messages[0].trackIds).toEqual([IDS[1], IDS[3], IDS[0]])
    // After a send the picks are cleared.
    await expect(bar(page)).toContainText('No tracks selected')
  })

  test('Select all, Clear, Done and Esc', async ({ page }) => {
    await open(page, PLAYLIST)
    await header(page).getByRole('button', { name: 'Select tracks' }).click()
    await bar(page).getByRole('button', { name: 'Select all' }).click()
    await expect(bar(page)).toContainText('5 selected')
    await bar(page).getByRole('button', { name: 'Clear' }).click()
    await expect(bar(page)).toContainText('No tracks selected')
    await boxes(page).first().focus()
    await page.keyboard.press('Space')
    await expect(bar(page)).toContainText('1 selected')
    // Esc clears first, then leaves select mode.
    await page.keyboard.press('Escape')
    await expect(bar(page)).toContainText('No tracks selected')
    await page.keyboard.press('Escape')
    await expect(bar(page)).toHaveCount(0)
    await expect(boxes(page)).toHaveCount(0)
  })

  test('a row’s hover icon downloads just that track', async ({ page }) => {
    await open(page, PLAYLIST)
    const row = page.locator('[data-testid="tracklist-row"]').nth(2)
    const icon = row.locator('.lightning-row-dl button')
    await expect(icon).toHaveCount(1)
    await row.hover()
    await expect(icon).toBeVisible()
    await icon.click()
    await expect.poll(async () => (await sent(page)).length).toBe(1)
    expect(await sent(page)).toEqual([
      { type: 'spotify-send', url: `https://open.spotify.com/track/${IDS[2]}` }
    ])
  })

  test('an album works like a playlist', async ({ page }) => {
    await open(page, ALBUM)
    await header(page).getByRole('button', { name: 'Select tracks' }).click()
    await expect(boxes(page)).toHaveCount(3)
    await boxes(page).nth(2).click()
    await bar(page).getByRole('button', { name: 'Download 1' }).click()
    await expect.poll(async () => (await sent(page)).length).toBe(1)
    expect(await sent(page)).toEqual([{ type: 'spotify-send', url: ALBUM, trackIds: [IDS[2]] }])
  })

  test('a track page has the header button but no select mode', async ({ page }) => {
    await open(page, TRACK)
    await expect(
      header(page).getByRole('button', { name: 'Download with Lightning' })
    ).toBeVisible()
    await expect(header(page).getByRole('button', { name: 'Select tracks' })).toBeHidden()
    await header(page).getByRole('button', { name: 'Download with Lightning' }).click()
    await expect.poll(async () => (await sent(page)).length).toBe(1)
    expect(await sent(page)).toEqual([{ type: 'spotify-send', url: TRACK }])
  })

  test('falls back to a floating pill when Spotify’s action bar selector misses', async ({
    page
  }) => {
    const html = fixture('spotify-playlist.html').replace(
      /<div data-testid="action-bar-row">[\s\S]*?<\/div>\s*<div data-testid="playlist-tracklist"/,
      '<div data-testid="playlist-tracklist"'
    )
    expect(html).not.toContain('<div data-testid="action-bar-row">')
    await open(page, PLAYLIST, { html })
    await expect(page.locator('#lightning-spotify-pill button')).toBeVisible()
    await expect(header(page)).toHaveCount(0)
    await page.locator('#lightning-spotify-pill button').click()
    await expect.poll(async () => (await sent(page)).length).toBe(1)
  })

  test('follows the single-page app: leaves a supported route, comes back to another', async ({
    page
  }) => {
    await open(page, PLAYLIST)
    await header(page).getByRole('button', { name: 'Select tracks' }).click()
    await boxes(page).first().click()
    await expect(bar(page)).toContainText('1 selected')

    // Spotify navigates without a reload: to a page that is not a track, album or playlist ...
    await page.evaluate(() => {
      history.pushState({}, '', '/search/lofi')
      document.querySelector('main')!.innerHTML = '<h1>Search</h1>'
    })
    await expect(header(page)).toHaveCount(0, { timeout: 3000 })
    await expect(bar(page)).toHaveCount(0)
    await expect(page.locator('#lightning-spotify-pill')).toHaveCount(0)

    // ... and on to an album. The old picks are gone with the old page.
    const album = fixture('spotify-album.html')
    await page.evaluate((markup) => {
      history.pushState({}, '', '/album/4LH4d3cOWNNsVw41Gqt2kv')
      const doc = new DOMParser().parseFromString(markup, 'text/html')
      document.querySelector('main')!.innerHTML = doc.querySelector('main')!.innerHTML
    }, album)
    await expect(header(page).getByRole('button', { name: 'Download with Lightning' })).toBeVisible(
      {
        timeout: 3000
      }
    )
    await header(page).getByRole('button', { name: 'Download with Lightning' }).click()
    await expect.poll(async () => (await sent(page)).length).toBe(1)
    expect((await sent(page))[0]).toEqual({ type: 'spotify-send', url: ALBUM })
  })

  test('the popup can turn select mode on and ask about the page', async ({ page }) => {
    await open(page, PLAYLIST)
    expect(await fromBackground(page, { type: 'spotify-page-info' })).toEqual({
      kind: 'playlist',
      url: PLAYLIST,
      count: 50,
      active: false,
      selected: 0
    })
    expect(await fromBackground(page, { type: 'spotify-select', on: true })).toEqual({
      active: true
    })
    await expect(bar(page).locator('.lx-bar')).toBeVisible()
    await expect(boxes(page)).toHaveCount(5)
  })

  test('Persian: right to left, in Persian, on the bar and the button', async ({ page }) => {
    await open(page, PLAYLIST, { stored: { lang: 'fa' } })
    await expect(header(page).getByRole('button', { name: 'دانلود با Lightning' })).toBeVisible()
    await header(page).getByRole('button', { name: 'انتخاب آهنگ‌ها' }).click()
    await expect(bar(page)).toHaveAttribute('dir', 'rtl')
    await expect(bar(page)).toContainText('آهنگی انتخاب نشده')
  })

  test('the bar stays inside a phone-width window and uses the Spotify accent', async ({
    page
  }) => {
    await page.setViewportSize({ width: 360, height: 640 })
    await open(page, PLAYLIST)
    await header(page).getByRole('button', { name: 'Select tracks' }).click()
    const box = await bar(page).locator('.lx-bar').boundingBox()
    expect(box!.x).toBeGreaterThanOrEqual(0)
    expect(box!.x + box!.width).toBeLessThanOrEqual(360)
    const solid = await bar(page)
      .getByRole('button', { name: 'Download' })
      .evaluate((el) => getComputedStyle(el).backgroundColor)
    // --site-solid for Spotify (#15853c): the brand green, darkened for white text.
    expect(solid).toBe('rgb(21, 133, 60)')
  })
})
