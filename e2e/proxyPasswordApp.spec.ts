import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { NetworkPreferences } from '../src/shared/types'
import { BLOCK, expect, test, type LightningApp } from './fixtures'

// A proxy password from the form to the proxy and back (main/proxyPasswords.ts has its own spec).

const SECRET = 'proxy-secret-4f1c'

/** An HTTP proxy that tunnels only for reader:SECRET, answering 407 to anything else. */
async function authProxy(): Promise<{
  port: number
  seen: { accepted: number; refused: number }
  close: () => void
}> {
  const seen = { accepted: 0, refused: 0 }
  const expected = `Basic ${Buffer.from(`reader:${SECRET}`).toString('base64')}`
  const server = createServer()
  server.on('connect', (request, client, head) => {
    client.on('error', () => {})
    if (request.headers['proxy-authorization'] !== expected) {
      seen.refused++
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      return
    }
    seen.accepted++
    const [host, port] = request.url!.split(':')
    const target = connect(Number(port), host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) target.write(head)
      target.pipe(client)
      client.pipe(target)
    })
    target.on('error', () => client.destroy())
    client.on('close', () => target.destroy())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    seen,
    close: () => {
      server.closeAllConnections()
      server.close()
    }
  }
}

/** The real keychain would stop the run on a macOS prompt. */
const useFakeKeychain = (lightning: LightningApp): Promise<void> =>
  lightning.electronApp.evaluate(({ safeStorage }) => {
    const flip = (text: string): string => [...text].reverse().join('')
    safeStorage.isEncryptionAvailable = () => true
    safeStorage.encryptString = (text) => Buffer.from(flip(text))
    safeStorage.decryptString = (sealed) => flip(sealed.toString())
  })

test('a proxy password is encrypted, used, and never sent to the window', async ({
  lightning,
  serve
}) => {
  const origin = await serve({ size: 4 * BLOCK })
  const proxy = await authProxy()
  const page = (): typeof lightning.page => lightning.page
  const file = (): Promise<string> =>
    readFile(join(lightning.dirs.userData, 'app-settings.json'), 'utf-8').catch(() => '')
  const field = (name: string): ReturnType<typeof lightning.page.locator> =>
    page().locator(`#proxy-${name}-a`)
  const openForm = async (): Promise<void> => {
    await page()
      .getByRole('button', { name: /^\d+ of \d+ networks? on$/ })
      .click()
    await page().getByRole('button', { name: 'Edit network' }).first().click()
  }
  try {
    await useFakeKeychain(lightning)
    await openForm()
    await page().getByText('Enable proxy').click()
    await field('host').fill('127.0.0.1')
    await field('port').fill(String(proxy.port))
    await field('user').fill('reader')
    await field('pass').fill(SECRET)
    await page().getByRole('button', { name: 'Done' }).click()
    await expect.poll(file).toContain('sealedPassword')
    expect(await file()).not.toContain(SECRET)

    await lightning.start(origin.url(), origin.sha256)
    await lightning.waitForStatus('completed')
    expect(proxy.seen.accepted).toBeGreaterThan(0)
    expect(proxy.seen.refused).toBe(0)

    await lightning.relaunch()
    await useFakeKeychain(lightning)
    const given = await page().evaluate(
      () => window.lightning.initialState.networkPreferences as NetworkPreferences
    )
    expect(given.a.proxy).toMatchObject({ host: '127.0.0.1', hasPassword: true })
    expect(JSON.stringify(given)).not.toMatch(/proxy-secret|sealedPassword/)

    // Another host: the saved password doesn't follow it.
    await openForm()
    await expect(field('pass')).toHaveValue('')
    await expect(field('pass')).toHaveAttribute('placeholder', 'Saved password')
    if (process.env.SHOTS) await page().screenshot({ path: `${process.env.SHOTS}/saved.png` })
    await field('host').fill('other.example')
    await expect(page().getByText('Enter the password again.')).toBeVisible()
    if (process.env.SHOTS) await page().screenshot({ path: `${process.env.SHOTS}/again.png` })
    await field('host').fill('127.0.0.1')

    await page().getByRole('button', { name: 'Clear saved password' }).click()
    await page().getByRole('button', { name: 'Done' }).click()
    await expect.poll(file).not.toContain('sealedPassword')
    expect(await file()).toContain('127.0.0.1')
  } finally {
    proxy.close()
  }
})
