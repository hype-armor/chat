import { expect, test } from './fixtures'

test.skip(!process.env.E2E_UI_FIXTURES, 'requires the isolated UI fixture config')
test.use({ serviceWorkers: 'block' })

test.beforeEach(async ({ page, baseURL }) => {
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    return url.origin === baseURL && !/^\/v1(?:\/|$)/.test(url.pathname) ? route.continue() : route.abort()
  })
})

for (const [mode, label] of [
  ['snapshot', 'Account backup recorded'],
  ['empty', 'Account key set; no backup yet'],
  ['unknown', 'Account status unknown'],
] as const) {
  test(`blocks setup when account status is ${mode}`, async ({ page }) => {
    await page.goto(`/e2e/backup-status-fixture.html?mode=${mode}`)
    await expect(page.locator('summary')).toContainText(label)
    await page.locator('summary').click()
    await expect(page.getByRole('button', { name: 'Turn on backup' })).toBeDisabled()
    await expect(page.getByText('Backups are not configured on this device.')).toBeVisible()
  })
}

test('allows setup only when the server reports an unconfigured account', async ({ page }) => {
  await page.goto('/e2e/backup-status-fixture.html?mode=off')
  await page.locator('summary').click()
  await expect(page.getByRole('button', { name: 'Turn on backup' })).toBeEnabled()
})

test('does not confirm setup before the key is saved and Cancel does not confirm', async ({ page }) => {
  await page.goto('/e2e/backup-status-fixture.html?mode=off')
  await page.locator('summary').click()
  const start = page.getByRole('button', { name: 'Turn on backup' })
  await start.click()
  await expect(page.getByTestId('recovery-key')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Done' })).toBeDisabled()
  await page.getByLabel("I've stored my recovery key somewhere safe").check()
  await page.getByRole('button', { name: 'Cancel setup' }).click()
  await expect(page.getByTestId('recovery-key')).toHaveCount(0)
  await expect.poll(() => page.evaluate('window.backupSetupTrace()')).toEqual(['offer', 'cancelled'])
  await start.click()
  await expect(page.getByRole('button', { name: 'Done' })).toBeDisabled()
  await page.getByLabel("I've stored my recovery key somewhere safe").check()
  await page.getByRole('button', { name: 'Done' }).click()
  await expect.poll(() => page.evaluate('window.backupSetupTrace()')).toEqual(['offer', 'cancelled', 'offer', 'confirmed'])
})

test('only offers resume for a pending setup with no recorded copy', async ({ page }) => {
  await page.goto('/e2e/backup-status-fixture.html?mode=resume')
  await page.locator('summary').click()
  const entry = page.getByLabel('Saved recovery key')
  await expect(entry).toBeVisible()
  await expect(entry).toHaveAttribute('type', 'password')
  await expect(page.getByRole('button', { name: 'Resume backup setup' })).toBeDisabled()
  await entry.fill('AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AA')
  await page.getByRole('button', { name: 'Resume backup setup' }).click()
  await expect.poll(() => page.evaluate('window.backupSetupTrace()')).toEqual(['resumed'])
  await page.goto('/e2e/backup-status-fixture.html?mode=unconfirmed')
  await page.locator('summary').click()
  await expect(page.getByText('A backup is recorded, but this device could not confirm', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Resume backup setup' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Turn on backup' })).toBeDisabled()
})
