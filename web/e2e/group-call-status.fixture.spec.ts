import { expect, test } from './fixtures'

test.skip(!process.env.E2E_UI_FIXTURES, 'requires the isolated fixture origin; never use a live deployment')

type StatusFixture = {
  statusPollCount(): number
  triggerStatusPoll(): void
  resolveStatusPoll(index: number, call?: { callId: string; video: boolean; participants: number }): void
  rejectStatusPoll(index: number): void
  restartUI(): void
}

async function settleUI(page: import('@playwright/test').Page) {
  await page.evaluate(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })
}

test('group call notice ignores older results and preserves the notice on a failed refresh', async ({ page }) => {
  await page.route('**/v1/**', (route) => route.abort('blockedbyclient'))
  await page.goto('/e2e/interactions-fixture.html?group=1&statusPoll=1&title=Status%20test')
  await page.getByRole('button', { name: /Status test/ }).click()
  const count = () => page.evaluate(() => (window as unknown as { interactionFixture: StatusFixture }).interactionFixture.statusPollCount())
  await expect.poll(count).toBe(1)
  await page.evaluate(() => (window as unknown as { interactionFixture: StatusFixture }).interactionFixture.triggerStatusPoll())
  await expect.poll(count).toBe(2)
  await page.evaluate(() => (window as unknown as { interactionFixture: StatusFixture }).interactionFixture.resolveStatusPoll(1, { callId: 'new', video: true, participants: 2 }))
  const notice = page.getByRole('note').filter({ hasText: 'Call in progress' })
  await expect(notice).toContainText('2 people')
  await page.evaluate(() => (window as unknown as { interactionFixture: StatusFixture }).interactionFixture.resolveStatusPoll(0))
  await settleUI(page)
  await expect(notice).toContainText('2 people')
  await page.evaluate(() => (window as unknown as { interactionFixture: StatusFixture }).interactionFixture.triggerStatusPoll())
  await expect.poll(count).toBe(3)
  await page.evaluate(() => (window as unknown as { interactionFixture: StatusFixture }).interactionFixture.rejectStatusPoll(2))
  await settleUI(page)
  await expect(notice).toContainText('2 people')
  await page.evaluate(() => (window as unknown as { interactionFixture: StatusFixture }).interactionFixture.triggerStatusPoll())
  await expect.poll(count).toBe(4)
  await page.evaluate(() => (window as unknown as { interactionFixture: StatusFixture }).interactionFixture.resolveStatusPoll(3))
  await expect(notice).toHaveCount(0)

  // A pending response from the old mount must not affect a new mount.
  await page.evaluate(() => (window as unknown as { interactionFixture: StatusFixture }).interactionFixture.triggerStatusPoll())
  await expect.poll(count).toBe(5)
  await page.evaluate(() => (window as unknown as { interactionFixture: StatusFixture }).interactionFixture.restartUI())
  await page.getByRole('button', { name: /Status test/ }).click()
  await expect.poll(count).toBe(6)
  await page.evaluate(() => (window as unknown as { interactionFixture: StatusFixture }).interactionFixture.resolveStatusPoll(4, { callId: 'old', video: false, participants: 1 }))
  await settleUI(page)
  await expect(notice).toHaveCount(0)
  await page.evaluate(() => (window as unknown as { interactionFixture: StatusFixture }).interactionFixture.resolveStatusPoll(5, { callId: 'current', video: true, participants: 3 }))
  await expect(notice).toContainText('3 people')
})

test('a late poll cannot show a group call in another conversation', async ({ page }) => {
  await page.route('**/v1/**', (route) => route.abort('blockedbyclient'))
  await page.goto('/e2e/interactions-fixture.html?group=1&statusPoll=1&statusSecond=1&title=First%20status%20test')
  await page.getByRole('button', { name: /First status test/ }).click()
  const count = () => page.evaluate(() => (window as unknown as { interactionFixture: StatusFixture }).interactionFixture.statusPollCount())
  await expect.poll(count).toBe(1)
  await page.getByRole('button', { name: /Second status test/ }).click()
  await expect.poll(count).toBe(2)
  await page.evaluate(() => (window as unknown as { interactionFixture: StatusFixture }).interactionFixture.resolveStatusPoll(0, { callId: 'first', video: false, participants: 1 }))
  await settleUI(page)
  const notice = page.getByRole('note').filter({ hasText: 'Call in progress' })
  await expect(notice).toHaveCount(0)
  await page.evaluate(() => (window as unknown as { interactionFixture: StatusFixture }).interactionFixture.resolveStatusPoll(1, { callId: 'second', video: true, participants: 3 }))
  await expect(notice).toContainText('3 people')
})
