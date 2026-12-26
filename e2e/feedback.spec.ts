import { expect, test } from './fixtures'

// The ways to reach the project: Settings → General → Feedback and the Help menu. The browser is
// never opened here: shell.openExternal is replaced and what it was given is read back.

const REPO = 'https://github.com/alisinaee/Lightning'

test('feedback links open in the browser from Settings and the Help menu', async ({
  lightning
}) => {
  await lightning.evaluateMain(({ shell }) => {
    const opened: string[] = []
    ;(globalThis as unknown as { opened: string[] }).opened = opened
    shell.openExternal = async (url) => void opened.push(url)
  }, null)
  const opened = (): Promise<string[]> =>
    lightning.evaluateMain(
      () => (globalThis as unknown as { opened: string[] }).opened.splice(0),
      null
    )

  const settings = await lightning.openSettings('General')
  for (const name of [/^Report a problem/, /^Suggest a feature/, /^Star on GitHub/]) {
    await settings.getByRole('link', { name }).click()
  }
  const expectLinks = async (): Promise<void> => {
    const urls: string[] = []
    await expect
      .poll(async () => {
        urls.push(...(await opened()))
        return urls.length
      })
      .toBe(3)
    const report = new URL(urls[0])
    expect(report.origin + report.pathname).toBe(`${REPO}/issues/new`)
    expect([...report.searchParams.keys()].sort()).toEqual(['system', 'template', 'version'])
    expect(urls.slice(1)).toEqual([`${REPO}/issues/new?template=feature_request.yml`, REPO])
  }
  await expectLinks()
  if (process.env.FEEDBACK_SHOT) {
    await settings.getByRole('link', { name: /^Star on GitHub/ }).scrollIntoViewIfNeeded()
    await settings.screenshot({ path: process.env.FEEDBACK_SHOT })
  }

  await lightning.evaluateMain(({ Menu }) => {
    const labels = ['Report a Problem…', 'Suggest a Feature…', 'Star on GitHub']
    const items = Menu.getApplicationMenu()!.items.flatMap((item) => item.submenu?.items ?? [])
    for (const label of labels) items.find((item) => item.label === label)!.click()
  }, null)
  await expectLinks()
})
