import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { plainBrowser } from './extensionBrowser'

// The YouTube/TikTok select mode (youtube-select.js) and the any-site select mode (page-select.js),
// re-based on ui-kit.js: same behaviour, same message to the background, Lightning's look.

test.use(plainBrowser())

const EXTENSION = join(__dirname, '..', 'extension')

const YOUTUBE = `<!doctype html><html><head><meta charset="utf-8"><title>results</title>
<style>ytd-video-renderer{display:block;margin:12px;width:220px}a#thumbnail{display:block;width:220px;height:110px;background:#444}</style></head>
<body><ytd-masthead></ytd-masthead>
${['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc']
  .map(
    (id, i) =>
      `<ytd-video-renderer><a id="thumbnail" href="/watch?v=${id}"></a><h3><a id="video-title" href="/watch?v=${id}">Video ${i + 1}</a></h3></ytd-video-renderer>`
  )
  .join('')}</body></html>`

const LINKS = `<!doctype html><html><head><meta charset="utf-8"><title>files</title></head>
<body><ul><li><a id="one" href="https://example.com/a.zip">a.zip</a></li><li><a id="two" href="https://example.com/b.zip">b.zip</a></li></ul></body></html>`

async function open(
  page: Page,
  url: string,
  html: string,
  scripts: string[],
  reply: Record<string, unknown>,
  stored: Record<string, unknown> = {}
): Promise<void> {
  await page.route(`${new URL(url).origin}/**`, (route) =>
    route.fulfill({ contentType: 'text/html', body: html })
  )
  await page.addInitScript(
    ({ reply, stored }) => {
      const w = window as unknown as Record<string, unknown>
      w.__sent = []
      w.chrome = {
        runtime: {
          id: 'test-extension',
          sendMessage: async (message: unknown) => {
            ;(w.__sent as unknown[]).push(message)
            return reply
          },
          onMessage: { addListener: () => {} }
        },
        storage: { local: { get: async () => stored }, onChanged: { addListener: () => {} } },
        i18n: { getUILanguage: () => 'en' }
      }
    },
    { reply, stored }
  )
  await page.goto(url)
  for (const file of scripts) await page.addScriptTag({ path: join(EXTENSION, file) })
}

const sent = (page: Page): Promise<Record<string, unknown>[]> =>
  page.evaluate(() => (window as unknown as { __sent: Record<string, unknown>[] }).__sent)

const YT_SCRIPTS = ['i18n.js', 'tokens.js', 'ui-kit.js', 'youtube-select.js']

test.describe('YouTube select mode on ui-kit', () => {
  test('toggle, a checkbox per card, picking by pressing the card, one batch to the background', async ({
    page
  }) => {
    await open(page, 'https://www.youtube.com/results?search_query=x', YOUTUBE, YT_SCRIPTS, {
      result: 'ok',
      started: 2
    })
    const boxes = page.locator('[data-lightning-box]')
    await expect(boxes).toHaveCount(0)
    await page
      .locator('#lightning-select-toggle')
      .getByRole('button', { name: 'Select videos' })
      .click()

    const bar = page.locator('#lightning-select-bar')
    await expect(bar).toContainText('No videos picked')
    await expect(boxes).toHaveCount(3)
    // The toggle steps aside while the bar is up.
    await expect(page.locator('#lightning-select-toggle button')).toBeHidden()
    // The checkbox is a real checkbox for assistive tech, on its host.
    await expect(boxes.first()).toHaveAttribute('role', 'checkbox')
    await expect(boxes.first()).toHaveAttribute('aria-label', 'Select Video 1')

    // A press on the card ticks it (and the link underneath does not navigate).
    await page
      .locator('a#thumbnail')
      .nth(0)
      .click({ position: { x: 100, y: 60 } })
    await page
      .locator('a#thumbnail')
      .nth(2)
      .click({ position: { x: 100, y: 60 } })
    await expect(bar).toContainText('2 selected')
    await expect(boxes.nth(0)).toHaveAttribute('aria-checked', 'true')
    expect(page.url()).toContain('/results')

    await bar.getByRole('button', { name: 'Download 2' }).click()
    await expect(bar).toContainText('Sent 2 to Lightning')
    expect(await sent(page)).toEqual([
      {
        type: 'youtube-batch',
        videos: [
          { url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'Video 1' },
          { url: 'https://www.youtube.com/watch?v=ccccccccccc', title: 'Video 3' }
        ]
      }
    ])
  })

  test('select all, invert, clear, keyboard (Space on the box) and Esc', async ({ page }) => {
    await open(page, 'https://www.youtube.com/results?search_query=x', YOUTUBE, YT_SCRIPTS, {
      result: 'ok'
    })
    await page
      .locator('#lightning-select-toggle')
      .getByRole('button', { name: 'Select videos' })
      .click()
    const bar = page.locator('#lightning-select-bar')
    await bar.getByRole('button', { name: 'Select all' }).click()
    await expect(bar).toContainText('3 selected')
    await bar.getByRole('button', { name: 'Invert' }).click()
    await expect(bar).toContainText('No videos picked')
    await page.locator('[data-lightning-box]').nth(1).focus()
    await page.keyboard.press('Space')
    await expect(bar).toContainText('1 selected')
    await page.keyboard.press('Escape')
    await expect(bar).toContainText('No videos picked')
    await page.keyboard.press('Escape')
    await expect(bar).toHaveCount(0)
    await expect(page.locator('[data-lightning-box]')).toHaveCount(0)
    await expect(page.locator('#lightning-select-toggle button')).toBeVisible()
  })

  test('the "#lightning-sign-in" flow still hands the sign-in over and says so', async ({
    page
  }) => {
    await open(page, 'https://www.youtube.com/#lightning-sign-in', YOUTUBE, YT_SCRIPTS, {
      signedIn: true,
      sent: true
    })
    await expect(page.getByRole('status')).toContainText(
      'Lightning has your YouTube sign-in. You can close this tab.'
    )
    expect(await sent(page)).toContainEqual({ type: 'youtube-sign-in' })
    // The hash is dropped.
    expect(await page.evaluate(() => location.hash)).toBe('')
  })

  test('the sign-in flow says to sign in when the browser has none', async ({ page }) => {
    await open(page, 'https://www.youtube.com/#lightning-sign-in', YOUTUBE, YT_SCRIPTS, {
      signedIn: false
    })
    await expect(page.getByRole('status')).toContainText('Sign in to YouTube on this page')
  })

  test('uses the YouTube accent, and TikTok’s on TikTok', async ({ page }) => {
    await open(page, 'https://www.youtube.com/results?search_query=x', YOUTUBE, YT_SCRIPTS, {
      result: 'ok'
    })
    const solid = (): Promise<string> =>
      page
        .locator('#lightning-select-toggle button')
        .evaluate((el) => getComputedStyle(el).backgroundColor)
    // #dc3733: the YouTube red, darkened until white text reads at 4.5:1.
    expect(await solid()).toBe('rgb(220, 55, 51)')

    const tiktok = await page.context().newPage()
    await open(tiktok, 'https://www.tiktok.com/@a', YOUTUBE, YT_SCRIPTS, { result: 'ok' })
    expect(
      await tiktok
        .locator('#lightning-select-toggle button')
        .evaluate((el) => getComputedStyle(el).backgroundColor)
    ).toBe('rgb(224, 39, 75)')
  })
})

test.describe('any-site select mode on ui-kit', () => {
  const SCRIPTS = ['i18n.js', 'tokens.js', 'ui-kit.js', 'page-select.js']

  test('hover and pick links, send them, Cancel removes everything', async ({ page }) => {
    await open(page, 'https://example.com/files', LINKS, SCRIPTS, { result: 'ok' })
    const bar = page.locator('#lightning-pick-bar')
    await expect(bar).toContainText('0 selected')
    await expect(bar.getByRole('button', { name: 'Send to Lightning' })).toBeDisabled()

    await page.locator('#one').click()
    await expect(page.locator('#one')).toHaveClass(/lightning-pick-on/)
    await expect(bar).toContainText('1 selected')
    expect(page.url()).toBe('https://example.com/files')

    await bar.getByRole('button', { name: 'Select all' }).click()
    await expect(bar).toContainText('2 selected')
    await bar.getByRole('button', { name: 'Send to Lightning' }).click()
    await expect(bar).toContainText('Sent 2 to Lightning.')
    expect(await sent(page)).toEqual([
      { type: 'send-links', links: ['https://example.com/a.zip', 'https://example.com/b.zip'] }
    ])
  })

  test('Esc and Cancel leave the mode', async ({ page }) => {
    await open(page, 'https://example.com/files', LINKS, SCRIPTS, { result: 'ok' })
    await page.keyboard.press('Escape')
    await expect(page.locator('#lightning-pick-bar')).toHaveCount(0)

    const again = await page.context().newPage()
    await open(again, 'https://example.com/files', LINKS, SCRIPTS, { result: 'ok' })
    await again.locator('#lightning-pick-bar').getByRole('button', { name: 'Cancel' }).click()
    await expect(again.locator('#lightning-pick-bar')).toHaveCount(0)
  })

  test('a problem from Lightning is shown in the bar', async ({ page }) => {
    await open(page, 'https://example.com/files', LINKS, SCRIPTS, {
      result: 'down',
      message: 'Lightning is not running.'
    })
    await page.locator('#one').click()
    await page
      .locator('#lightning-pick-bar')
      .getByRole('button', { name: 'Send to Lightning' })
      .click()
    await expect(page.locator('#lightning-pick-bar')).toContainText('Lightning is not running.')
  })
})
