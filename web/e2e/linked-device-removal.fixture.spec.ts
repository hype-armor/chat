import { type Locator, type Page, expect, test } from './fixtures'

test.skip(!process.env.E2E_UI_FIXTURES, 'requires the isolated UI fixture config')
test.use({ serviceWorkers: 'block' })
// Pin one locale for the page and for the expected text built here.
test.use({ locale: 'en-US' })

type Device = { id: string; addedOn: string; lastSeenOn?: string; current: boolean }
type Fixture = { setDevices(items: Device[]): void; calls(): string[]; finishRemoval(): void }
declare global { interface Window { linkedDeviceFixture: Fixture } }

const current = { id: '11'.repeat(16), addedOn: '2026-11-01', current: true }
// The linked devices share both dates and the final 8 digits of their IDs.
const first = { id: 'aa'.repeat(12) + '11223344', addedOn: '2026-11-03', lastSeenOn: '2026-11-30', current: false }
const second = { ...first, id: 'bb'.repeat(12) + '11223344' }
/** The panel shows a locale date for the server's calendar text. */
const localeDate = (value: string) => {
  const [year, month, day] = value.split('-').map(Number)
  // The page runs with the locale pinned above, so both sides format the same way.
  return new Date(year, month - 1, day).toLocaleDateString('en-US')
}
const name = (id: string) => `Device added ${localeDate(first.addedOn)} · ID ${id} · last active ${localeDate(first.lastSeenOn)}`

async function prompt(page: Page, button: Locator, accept: boolean) {
  const event = page.waitForEvent('dialog')
  const click = button.click()
  const dialog = await event
  const message = dialog.message()
  const type = dialog.type()
  if (accept) await dialog.accept()
  else await dialog.dismiss()
  await click
  expect(type).toBe('confirm')
  return message
}

for (const width of [320, 900]) {
  test(`confirms the named device, not the row position, at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 640 })
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url())
      return url.hostname === '127.0.0.1' && !url.pathname.startsWith('/v1/') ? route.continue() : route.abort()
    })
    await page.goto('/e2e/linked-device-removal-fixture.html')
    await page.waitForFunction(() => !!window.linkedDeviceFixture)
    await page.evaluate((items) => window.linkedDeviceFixture.setDevices(items), [current, first, second])
    const summary = page.getByText('Linked devices', { exact: true })
    await summary.click()
    const rows = page.getByRole('list', { name: 'Devices' }).getByRole('listitem')
    await expect(rows).toHaveCount(3)
    await expect(rows.first().getByRole('button')).toHaveCount(0)
    const removeFirst = page.getByRole('button', { name: `Remove ${name(first.id)}`, exact: true })
    const removeSecond = page.getByRole('button', { name: `Remove ${name(second.id)}`, exact: true })
    await expect(rows.nth(1)).toContainText(name(first.id))
    expect(await prompt(page, removeFirst, false)).toBe(`Remove ${name(first.id)}?\n\nThis will sign out that device and can erase its local message history.`)
    expect(await page.evaluate(() => window.linkedDeviceFixture.calls())).toEqual([])

    await summary.click()
    await page.evaluate((items) => window.linkedDeviceFixture.setDevices(items), [current, second, first])
    await summary.click()
    await expect(rows.nth(1)).toContainText(name(second.id))
    await expect(rows.nth(2)).toContainText(name(first.id))
    expect(await prompt(page, removeFirst, true)).toContain(`Remove ${name(first.id)}?`)
    await expect(summary).toBeFocused()
    await expect(removeFirst).toBeDisabled()
    await expect(removeSecond).toBeDisabled()
    expect(await page.evaluate(() => window.linkedDeviceFixture.calls())).toEqual([first.id])
    await page.evaluate(() => window.linkedDeviceFixture.finishRemoval())
    await expect(rows).toHaveCount(2)
    await expect(rows.nth(1)).toContainText(name(second.id))
    await expect(summary).toBeFocused()
    expect(await page.evaluate(() => window.linkedDeviceFixture.calls())).toEqual([first.id])
  })
}
