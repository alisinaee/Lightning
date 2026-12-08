import type { StartDownloadRequest } from '../src/shared/types'
import { BLOCK, expect, test } from './fixtures'

// One press of a group's Pause all stops the whole group: the files still waiting don't take the
// places the paused ones free up.

test('pause all stops a group in one press, its waiting files included @smoke', async ({
  lightning,
  serve
}) => {
  const requests: StartDownloadRequest[] = []
  for (const name of ['one.bin', 'two.bin', 'three.bin', 'four.bin']) {
    // Slow, so the first two are still running when Pause all is pressed.
    const origin = await serve({ size: 16 * BLOCK, bytesPerSecond: 64 * 1024 })
    const probe = await lightning.api.probeUrl(origin.url())
    requests.push({
      kind: 'http',
      url: probe.finalUrl,
      destinationDir: lightning.dirs.dest,
      suggestedFileName: name,
      totalBytes: probe.totalBytes ?? 0,
      supportsRanges: probe.supportsRanges,
      interfaceIds: ['a'],
      etag: probe.etag,
      lastModified: probe.lastModified
    })
  }
  const { group } = await lightning.api.createGroup({
    name: 'Halt',
    destinationDir: lightning.dirs.dest,
    mode: 'auto',
    interfaceIds: ['a'],
    maxAtOnce: 2,
    requests
  })

  const running = async (): Promise<number> =>
    (await lightning.all()).filter((s) => s.status === 'downloading' || s.status === 'queued')
      .length
  await expect.poll(running, { timeout: 15_000 }).toBe(2)

  await lightning.page.getByRole('button', { name: `Pause all in ${group.name}` }).click()

  await expect.poll(running).toBe(0)
  // Several scheduler ticks later, still nothing has started.
  await lightning.page.waitForTimeout(3000)
  expect(await running()).toBe(0)
  const all = await lightning.all()
  expect(all).toHaveLength(2)
  expect(all.every((state) => state.status === 'paused')).toBe(true)
  const pending = (await lightning.api.listGroups()).find((g) => g.id === group.id)?.pending
  expect(pending).toHaveLength(2)
  await expect(
    lightning.page.getByRole('button', { name: `Resume all in ${group.name}` })
  ).toBeVisible()
})
