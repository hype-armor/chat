import { expect, test } from './fixtures'

test.skip(!process.env.E2E_UI_FIXTURES, 'use playwright.fixtures.config.ts with isolated UI fixtures')

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    class FakeWorker extends EventTarget {
      postMessage() {
        ;(window as unknown as { fixtureWorker: FakeWorker }).fixtureWorker = this
        ;(window as unknown as { requestSent: boolean }).requestSent = true
      }
    }
    window.Worker = FakeWorker as unknown as typeof Worker
  })
  await page.goto('/')
  await page.waitForFunction(() => (window as unknown as { requestSent?: boolean }).requestSent === true)
})

test('worker failure replaces loading and ignores a late view', async ({ page }) => {
  await expect(page.getByText('Loading…')).toBeVisible()
  await page.evaluate(() => {
    const worker = (window as unknown as { fixtureWorker: EventTarget }).fixtureWorker
    worker.dispatchEvent(new Event('error'))
    worker.dispatchEvent(new MessageEvent('message', { data: { id: 1, body: { type: 'view', view: { phase: 'signed-out' } } } }))
    worker.dispatchEvent(new MessageEvent('message', { data: { id: 0, event: { type: 'view', view: { phase: 'signed-out' } } } }))
  })
  await expect(page.getByRole('alert')).toContainText('lost contact with its chat worker')
  await expect(page.getByText('Loading…')).toHaveCount(0)
})

test('worker failure replaces the ready view', async ({ page }) => {
  await page.evaluate(() => {
    const worker = (window as unknown as { fixtureWorker: EventTarget }).fixtureWorker
    const view = {
      phase: 'ready', me: { account: 'account', username: 'alex.27', displayName: 'Alex' },
      connection: 'online', conversations: [], alerts: [], readReceipts: false,
      typingIndicators: false, relayCalls: false, callStats: false, liveSharing: [],
      media: { photos: 'never', audio: 'never', video: 'never', files: 'never' },
    }
    worker.dispatchEvent(new MessageEvent('message', { data: { id: 1, body: { type: 'view', view } } }))
  })
  await expect(page.getByText('Alex', { exact: true }).first()).toBeVisible()
  await page.evaluate(() => {
    const worker = (window as unknown as { fixtureWorker: EventTarget }).fixtureWorker
    worker.dispatchEvent(new Event('messageerror'))
  })
  await expect(page.getByRole('alert')).toContainText('lost contact with its chat worker')
  await expect(page.getByText('Alex', { exact: true })).toHaveCount(0)
})
