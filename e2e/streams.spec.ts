import { BLOCK, expect, test } from './fixtures'
import type { DownloadState } from '../src/shared/types'
import { isProbe } from './origin'

// N. How many streams a download runs, decided while it runs (see concurrency.ts), against a
// server that limits it in each of the ways that matter.

test.describe('automatic stream count', () => {
  const peakStreams = (lightning: { sessions: DownloadState[][] }): number =>
    Math.max(
      ...lightning.sessions
        .at(-1)!
        .map((state) => (state.kind === 'http' ? state.streams.length : 0))
    )

  test('a server that turns extra connections away keeps the ones it accepted', async ({
    lightning,
    serve
  }) => {
    const origin = await serve({ size: 96 * BLOCK, bytesPerSecond: 256 * 1024 })
    const accepted = new Set<number>()
    origin.setRule(({ connection, range }) => {
      if (isProbe(range)) return undefined // the probe
      if (accepted.has(connection) || accepted.size < 4) {
        accepted.add(connection)
        return undefined
      }
      return { status: 503 }
    })

    await lightning.start(origin.url(), origin.sha256, { connections: 'auto' })
    const state = await lightning.waitForHttpStatus('completed', 40_000)
    expect(peakStreams(lightning), 'more streams were tried').toBe(8)
    expect(state.streams).toHaveLength(4)
    expect(origin.log.some((request) => request.status === 503)).toBe(true)
  })

  test.describe('left unanswered', () => {
    // As in the app, a request with no answer is noticed as silent before it times out.
    test.use({ appEnv: { LIGHTNING_E2E_STALL_MS: '20000' } })

    test('a server that leaves extra connections unanswered keeps the ones it answers', async ({
      lightning,
      serve
    }) => {
      // The download alone may take 40 s here; the end-of-test checks come after it.
      test.setTimeout(120_000)
      const origin = await serve({ size: 256 * BLOCK, bytesPerSecond: 256 * 1024 })
      const accepted = new Set<number>()
      origin.setRule(({ connection, range }) => {
        if (isProbe(range)) return undefined // the probe
        if (accepted.has(connection) || accepted.size < 4) {
          accepted.add(connection)
          return undefined
        }
        return 'stallHeaders'
      })

      await lightning.start(origin.url(), origin.sha256, { connections: 'auto' })
      const state = await lightning.waitForHttpStatus('completed', 40_000)
      expect(peakStreams(lightning), 'more streams were tried').toBe(8)
      expect(state.streams).toHaveLength(4)
    })
  })

  test.describe('waited out', () => {
    test.use({ appEnv: { LIGHTNING_E2E_SERVER_BUSY_MS: '60000' } })

    test('a server busy for everyone at first is waited out, not taken as a connection limit', async ({
      lightning,
      serve
    }) => {
      const origin = await serve({ size: 96 * BLOCK, bytesPerSecond: 256 * 1024 })
      let busyUntil = 0
      origin.setRule(({ range }) => {
        if (isProbe(range)) return undefined // the probe
        busyUntil ||= Date.now() + 1500
        return Date.now() < busyUntil ? { status: 503 } : undefined
      })

      await lightning.start(origin.url(), origin.sha256, { connections: 'auto' })
      const state = await lightning.waitForHttpStatus('completed', 40_000)
      expect(origin.log.some((request) => request.status === 503)).toBe(true)
      // Every stream was turned away alike, so none was closed for it, and the count still grew.
      expect(peakStreams(lightning), 'the count grew once the server served').toBeGreaterThan(8)
      expect(state.streams.length).toBeGreaterThan(8)
    })
  })

  test('a count picked on the start screen is kept rather than grown', async ({
    lightning,
    serve
  }) => {
    const origin = await serve({ size: 96 * BLOCK, bytesPerSecond: 256 * 1024 })
    await lightning.start(origin.url(), origin.sha256, {
      connections: 'auto',
      streamsPerNetwork: 4
    })
    await lightning.waitForHttpStatus('completed', 40_000)
    expect(peakStreams(lightning), 'Auto would have doubled to 8 and on').toBe(4)
  })
})
