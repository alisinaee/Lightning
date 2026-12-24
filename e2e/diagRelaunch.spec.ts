import { test } from './fixtures'
import { BLOCK } from './fixtures'
for (let n = 0; n < 4; n++) {
  test(`diag relaunch ${n}`, async ({ lightning, serve }) => {
    test.setTimeout(120_000)
    const frames = await lightning.page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          let count = 0
          const step = (): void => {
            count++
            requestAnimationFrame(step)
          }
          requestAnimationFrame(step)
          setTimeout(() => resolve(count), 3000)
        })
    )
    const origin = await serve({ size: 64 * BLOCK, bytesPerSecond: 100_000 })
    await lightning.start(origin.url(), origin.sha256, { connections: 2 })
    await lightning.waitUntil((state) => state.bytesDownloaded > 0)
    await lightning.kill()
    const killed = Date.now()
    const tries: string[] = []
    for (;;) {
      const at = Date.now() - killed
      try {
        await lightning.launch()
        tries.push(`${at}ms ok`)
        break
      } catch (error) {
        tries.push(`${at}ms ${String(error).slice(0, 60)}`)
        if (at > 60_000) break
      }
    }
    console.log(`DIAG frames/3s=${frames} relaunch: ${tries.join(' | ')}`)
    await lightning.quit()
  })
}
