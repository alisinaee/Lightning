import { test } from './fixtures'

// Temporary: what happens to the pointer while a hint should open.
for (const through of [false, true]) {
  test.describe(`hint, through=${through}`, () => {
    test.use({
      appEnv: {
        LIGHTNING_E2E_INTERFACES: 'a=127.0.0.1,v=127.0.0.2=255.0.0.0=vpn=Fake VPN',
        LIGHTNING_E2E_DRAW_WINDOW: '1'
      }
    })
    for (let run = 1; run <= 6; run++) {
      test(`run ${run}`, async ({ lightning }) => {
        const page = lightning.page
        const vpn = page.getByRole('switch', { name: 'Use VPN for downloads' })
        await vpn.waitFor()
        if (through)
          await lightning.electronApp.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows()[0].setIgnoreMouseEvents(true)
          )
        await page.evaluate(() => {
          const w = window as unknown as { diag: string[] }
          w.diag = []
          const t0 = performance.now()
          const note = (text: string): void => {
            w.diag.push(`${Math.round(performance.now() - t0)} ${text}`)
          }
          const name = (el: EventTarget | null): string =>
            el instanceof Element
              ? `${el.tagName}.${el.getAttribute('data-slot') ?? el.getAttribute('aria-label') ?? ''}`
              : String(el)
          for (const type of [
            'mousemove',
            'mouseover',
            'mouseout',
            'pointerover',
            'scroll',
            'keydown'
          ])
            document.addEventListener(
              type,
              (e) => {
                const m = e as MouseEvent
                note(
                  `${type} ${m.clientX},${m.clientY} mv ${m.movementX},${m.movementY} ${name(e.target)}`
                )
              },
              true
            )
          document.documentElement.addEventListener('mouseleave', () => note('left the page'))
          for (const type of ['blur', 'focus', 'resize'])
            window.addEventListener(type, () => note(`window ${type}`))
          const label = document.querySelector('[role=switch]')?.closest('label')
          new MutationObserver((records) => {
            for (const r of records)
              for (const n of Array.from(r.addedNodes))
                if (
                  n instanceof Element &&
                  (n.matches('[data-slot^=tooltip]') ||
                    n.querySelector('[data-slot=tooltip-content]'))
                )
                  note('HINT OPEN')
            if (label && !label.isConnected) note('label replaced')
          }).observe(document.body, { childList: true, subtree: true })
        })
        const box = await vpn.boundingBox()
        for (let i = 0; i < 3; i++) {
          await page.mouse.move(0, 0)
          await vpn.hover()
          await page.waitForTimeout(3000)
        }
        const after = await vpn.boundingBox()
        const where = await lightning.electronApp.evaluate(({ screen, BrowserWindow }) => ({
          cursor: screen.getCursorScreenPoint(),
          window: BrowserWindow.getAllWindows()[0].getBounds(),
          focused: BrowserWindow.getAllWindows()[0].isFocused()
        }))
        const diag = await page.evaluate(() => (window as unknown as { diag: string[] }).diag)
        const opened = diag.filter((line) => line.includes('HINT OPEN')).length
        console.log(
          `DIAG ${process.platform} through=${through} run=${run} opened=${opened} ${JSON.stringify({ box, after, where })}\n` +
            diag
              .slice(0, 45)
              .map((line) => `DIAG   ${line}`)
              .join('\n')
        )
      })
      for (let n = 1; n <= 4; n++) {
        test(`neighbour ${run}.${n}`, async ({ lightning }) => {
          await lightning.page.getByRole('switch', { name: 'Use VPN for downloads' }).waitFor()
        })
      }
    }
  })
}
