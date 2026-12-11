import { type Page, expect, test } from './fixtures'
import { openSetting } from './support'

// This exercises the real Settings view with a synthetic worker boundary.
test.skip(!process.env.E2E_UI_FIXTURES, 'run with playwright.fixtures.config.ts')
test.use({ locale: 'en-US', timezoneId: 'UTC' })

async function load(page: Page, variant: string, width: number) {
  await page.setViewportSize({ width, height: 720 })
  await page.route('**/v1/**', (route) => route.abort('blockedbyclient'))
  await page.goto(`/e2e/interactions-fixture.html?blockedPeople=${variant}`)
  const section = await openSetting(page, 'Blocked people')
  const list = section.getByRole('list', { name: 'Blocked people' })
  await expect(list.getByRole('listitem')).toHaveCount(3)
  return { section, list }
}

function unblockCalls(page: Page) {
  return page.evaluate(() => (window as unknown as {
    interactionFixture: { unblockCalls: string[] }
  }).interactionFixture.unblockCalls)
}

for (const width of [320, 1280]) {
  test(`same-name contacts have distinct chat context and exact unblock targets at ${width}px`, async ({ page }) => {
    const { list } = await load(page, 'distinct', width)
    for (const date of ['Jan 5', 'Feb 6']) {
      const row = list.getByRole('listitem').filter({ hasText: date })
      await expect(row.getByText(`In chat list: ${date}`, { exact: true })).toBeVisible()
      await expect(row.getByRole('button', { name: `Unblock Sam, in chat list: ${date}`, exact: true })).toBeVisible()
      expect(await row.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
    }
    await expect(list.getByRole('button', { name: 'Unblock Taylor', exact: true })).toBeVisible()
    const privateData = /fixture-account|fixture-message-preview|Mar 7|Apr 8|May 9/
    await expect(list).not.toContainText(privateData)
    expect(await list.ariaSnapshot()).not.toMatch(privateData)
    await list.getByRole('button', { name: 'Unblock Sam, in chat list: Feb 6', exact: true }).press('Enter')
    await expect(list.getByRole('listitem')).toHaveCount(2)
    await expect(list.getByRole('button', { name: 'Unblock Sam', exact: true })).toBeVisible()
    await expect(list.getByRole('button', { name: 'Unblock Taylor', exact: true })).toBeVisible()
    expect(await unblockCalls(page)).toEqual(['fixture-account-two'])
    await expect(page.getByTestId('fixture-error')).toHaveCount(0)
  })
}

test('does not use finer time precision to distinguish equal chat dates', async ({ page }) => {
  const { section, list } = await load(page, 'same-date', 320)
  await expect(list.getByRole('button', { name: 'Unblock Sam, in chat list: Jan 5', exact: true })).toHaveCount(2)
  await expect(section.getByText('The chat list cannot distinguish some people with the same name.')).toBeVisible()
  expect(await unblockCalls(page)).toEqual([])
})

test('requests, restoring chats, groups, and other accounts do not supply context', async ({ page }) => {
  const { section, list } = await load(page, 'excluded', 320)
  await expect(list.getByRole('button', { name: 'Unblock Sam, in chat list: Jan 5', exact: true })).toBeVisible()
  await expect(list.getByRole('button', { name: 'Unblock Sam', exact: true })).toBeVisible()
  await expect(list).not.toContainText(/Feb 6|Mar 7|Apr 8|May 9|fixture-account/)
  await expect(section.getByText('The chat list cannot distinguish some people with the same name.')).toBeVisible()
  expect(await unblockCalls(page)).toEqual([])
})
