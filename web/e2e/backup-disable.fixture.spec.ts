import { type Locator, type Page, expect, test } from './fixtures'

test.skip(!process.env.E2E_UI_FIXTURES, 'requires the isolated UI fixture config')
test.use({ serviceWorkers: 'block' })

declare global {
  interface Window {
    backupDisableFixture: { calls(): number; settle(succeeded: boolean): void }
  }
}

async function confirmTurnOff(page: Page, button: Locator, confirmed: boolean) {
  const event = page.waitForEvent('dialog')
  const click = button.click()
  const dialog = await event
  const text = dialog.message()
  const type = dialog.type()
  if (confirmed) await dialog.accept()
  else await dialog.dismiss()
  await click
  expect(type).toBe('confirm')
  expect(text).toContain('permanently deletes your account’s recovery copy')
  expect(text).toContain('Your saved recovery key will stop working.')
}

test('cancel keeps the recovery copy and only confirmed turn-off reaches the worker', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    return url.origin === baseURL && !/^\/v1(?:\/|$)/.test(url.pathname) ? route.continue() : route.abort()
  })
  await page.goto('/e2e/backup-disable-fixture.html')
  const summary = page.locator('summary').filter({ hasText: /Backup/ })
  await summary.click()
  const turnOff = page.getByRole('button', { name: 'Turn off backup', exact: true })
  await confirmTurnOff(page, turnOff, false)
  expect(await page.evaluate(() => window.backupDisableFixture.calls())).toBe(0)
  await expect(page.getByTestId('backup-status')).toContainText('Last backup:')

  await confirmTurnOff(page, turnOff, true)
  await expect(summary).toBeFocused()
  await expect(turnOff).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Back up now' })).toBeDisabled()
  expect(await page.evaluate(() => window.backupDisableFixture.calls())).toBe(1)
  await page.evaluate(() => window.backupDisableFixture.settle(false))
  await expect(page.getByRole('alert')).toHaveText('Backup could not be turned off.')
  await expect(page.getByTestId('backup-status')).toContainText('Last backup:')
  await expect(turnOff).toBeEnabled()

  await confirmTurnOff(page, turnOff, true)
  await page.evaluate(() => window.backupDisableFixture.settle(true))
  await expect(summary).toContainText('Account backup off')
  await expect(page.getByRole('button', { name: 'Turn on backup' })).toBeVisible()
  await expect(summary).toBeFocused()
  expect(await page.evaluate(() => window.backupDisableFixture.calls())).toBe(2)
})
