import { _electron as electron, expect, test } from '@playwright/test'

// The installed app, not the sources: it opens, and the programs it runs came with it and run.
// The release build sets LIGHTNING_E2E_PACKAGED to the installed executable; elsewhere this skips.
// A packaged app takes no test settings, so this uses the machine's real Lightning folder: only on
// a machine made for the check.

const executablePath = process.env.LIGHTNING_E2E_PACKAGED

test('the installed app opens and has its programs', async () => {
  test.skip(!executablePath, 'needs an installed Lightning')
  test.setTimeout(120_000)
  const app = await electron.launch({
    executablePath,
    args: process.platform === 'linux' ? ['--no-sandbox'] : []
  })
  try {
    const page = await app.firstWindow()
    await page.waitForFunction(() => 'lightning' in window)
    await expect(page.locator('#root > *').first()).toBeAttached()
    expect(await app.evaluate(({ app }) => app.isPackaged)).toBe(true)

    const video = await page.evaluate(() => window.lightning.youtubeStatus())
    expect(video).toMatchObject({ binary: true, ffmpeg: true })
    expect(video.version, 'yt-dlp answers').toMatch(/^\d{4}\./)
    const telegram = await page.evaluate(() => window.lightning.tdlStatus())
    expect(JSON.stringify(telegram)).toContain('"binary":true')
    // Each download is tied to its network, which on Linux takes a library that must be packed.
    expect((await page.evaluate(() => window.lightning.listInterfaces())).length).toBeGreaterThan(0)
  } finally {
    await app.close()
  }
})
