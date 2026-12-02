import { existsSync } from 'node:fs'
import { chromium } from '@playwright/test'

/** The browser launch options for the extension specs, which only need a plain Chromium page (no
 * extension install, no Electron). The Playwright-managed Chromium when it is installed; otherwise the
 * machine's own Google Chrome, so the specs still run where `npx playwright install` was not run. */
export function plainBrowser(): { channel?: string } {
  let managed = ''
  try {
    managed = chromium.executablePath()
  } catch {
    // No managed browser known.
  }
  if (managed && existsSync(managed)) return {}
  return { channel: 'chrome' }
}
