import { expect, test, type Page } from './fixtures'

test.skip(!process.env.E2E_UI_FIXTURES, 'use playwright.fixtures.config.ts with isolated UI fixtures')

type PermissionFixture = {
  snapshot(): { requests: number; stops: number; recordings: number; sent: number }
  linkedSnapshot(): { requests: number; decodes: number; approvals: number; track?: MediaStreamTrackState }
  resolve(): void
  resolveCamera(): void
  resolveDecode(): void
  reject(): void
  failRecorder(): void
  locationRequests(): number
  resolveLocation(): void
  rejectLocation(): void
  restore(): void
}
async function snapshot(page: Page) {
  return page.evaluate(() => (window as unknown as { permissionFixture: PermissionFixture }).permissionFixture.snapshot())
}
async function action(page: Page, method: 'resolve' | 'resolveCamera' | 'resolveDecode' | 'reject' | 'failRecorder' | 'restore' | 'resolveLocation' | 'rejectLocation') {
  await page.evaluate((method) => (window as unknown as { permissionFixture: PermissionFixture }).permissionFixture[method](), method)
}

test.beforeEach(async ({ page }) => {
  await page.route('**/v1/**', (route) => route.abort('blockedbyclient'))
  await page.goto('/e2e/permissions-fixture.html')
  await expect(page.getByRole('button', { name: 'Record a voice note', exact: true })).toBeVisible()
  expect(await snapshot(page)).toEqual({ requests: 0, stops: 0, recordings: 0, sent: 0 })
})
test.afterEach(async ({ page }) => {
  // Each fixture restores every instrumented browser API, including on failure.
  await action(page, 'restore')
})

test('rapid recorder clicks request once and a late grant stops after removal', async ({ page }) => {
  await page.getByRole('button', { name: 'Record a voice note', exact: true }).evaluate((button: HTMLButtonElement) => {
    button.click()
    button.click()
  })
  expect((await snapshot(page)).requests).toBe(1)
  await expect(page.getByRole('button', { name: 'Record a voice note', exact: true })).toBeDisabled()
  await page.getByRole('button', { name: 'Remove recorder', exact: true }).click()
  await action(page, 'resolve')
  await expect.poll(() => snapshot(page)).toEqual({ requests: 1, stops: 1, recordings: 0, sent: 0 })
})

test('recorder startup failure releases the microphone', async ({ page }) => {
  await action(page, 'failRecorder')
  await page.getByRole('button', { name: 'Record a voice note', exact: true }).click()
  await action(page, 'resolve')
  await expect(page.getByRole('alert')).toHaveText('Recorder startup failed')
  await expect.poll(() => snapshot(page)).toEqual({ requests: 1, stops: 1, recordings: 0, sent: 0 })
})

test('cancel recording releases active tracks and never sends', async ({ page }) => {
  await page.getByRole('button', { name: 'Record a voice note', exact: true }).click()
  await action(page, 'resolve')
  await expect(page.getByRole('status', { name: 'Recording a voice note', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Record a voice note', exact: true })).toBeEnabled()
  await expect.poll(() => snapshot(page)).toEqual({ requests: 1, stops: 1, recordings: 1, sent: 0 })
})

test('StrictMode scanner mount and callback changes do not repeat requests', async ({ page }) => {
  await page.getByRole('button', { name: 'Open scanner', exact: true }).click()
  await expect.poll(async () => (await snapshot(page)).requests).toBe(1)
  await page.getByRole('button', { name: 'Render again', exact: true }).click()
  await expect(page.getByRole('status', { name: 'Revision', exact: true })).toHaveText('1')
  expect((await snapshot(page)).requests).toBe(1)
  await page.getByRole('button', { name: 'Remove scanner', exact: true }).click()
  await action(page, 'resolve')
  await expect.poll(() => snapshot(page)).toEqual({ requests: 1, stops: 1, recordings: 0, sent: 0 })
})

test('scanner stops its active camera on removal', async ({ page }) => {
  await page.getByRole('button', { name: 'Open scanner', exact: true }).click()
  await expect.poll(async () => (await snapshot(page)).requests).toBe(1)
  await action(page, 'resolve')
  await page.getByRole('button', { name: 'Remove scanner', exact: true }).click()
  await expect.poll(() => snapshot(page)).toEqual({ requests: 1, stops: 1, recordings: 0, sent: 0 })
})

async function startLinkedScanner(page: Page) {
  await page.goto('/e2e/permissions-fixture.html?linkedScanner=1')
  await page.clock.install()
  const summary = page.getByText('Linked devices', { exact: true })
  await summary.click()
  await page.getByRole('button', { name: 'Link a new device', exact: true }).click()
  const scan = page.getByRole('button', { name: 'Scan QR code', exact: true })
  const manual = page.getByRole('textbox', { name: 'Or type the code shown on the new device', exact: true })
  await manual.fill('partial code')
  await scan.click()
  await expect.poll(async () => (await snapshot(page)).requests).toBe(1)
  return { summary, scan, manual }
}

async function linkedSnapshot(page: Page) {
  return page.evaluate(() => (window as unknown as { permissionFixture: PermissionFixture }).permissionFixture.linkedSnapshot())
}

test('collapsing Linked devices ends camera capture and frame decoding', async ({ page }) => {
  const { summary, scan, manual } = await startLinkedScanner(page)
  await action(page, 'resolveCamera')
  await expect.poll(async () => (await linkedSnapshot(page)).decodes).toBeGreaterThan(0)
  await summary.click()
  await expect.poll(async () => (await linkedSnapshot(page)).track).toBe('ended')
  const afterClose = await linkedSnapshot(page)
  await action(page, 'resolveDecode')
  await page.clock.runFor(1_000)
  expect(await linkedSnapshot(page)).toEqual({ ...afterClose, requests: 1, approvals: 0 })
  await summary.click()
  await expect(scan).toBeEnabled()
  await expect(manual).toHaveValue('partial code')
  expect((await linkedSnapshot(page)).requests).toBe(1)
  await scan.click()
  await expect.poll(async () => (await linkedSnapshot(page)).requests).toBe(2)
})

test('a quick close and reopen stops scanning despite a queued decode result', async ({ page }) => {
  const { summary, scan, manual } = await startLinkedScanner(page)
  await action(page, 'resolveCamera')
  await expect.poll(async () => (await linkedSnapshot(page)).decodes).toBeGreaterThan(0)
  await summary.evaluate((element) => {
    const details = element.parentElement as HTMLDetailsElement
    const fixture = (window as unknown as { permissionFixture: PermissionFixture }).permissionFixture
    fixture.resolveDecode()
    // The browser can combine these native toggle events into one open event.
    details.open = false
    details.open = true
  })
  await expect.poll(async () => (await linkedSnapshot(page)).track).toBe('ended')
  await expect(scan).toBeEnabled()
  await expect(manual).toHaveValue('partial code')
  await page.clock.runFor(1_000)
  expect(await linkedSnapshot(page)).toEqual({ requests: 1, decodes: 1, approvals: 0, track: 'ended' })
})

test('collapsing Linked devices stops a late camera grant without decoding', async ({ page }) => {
  const { summary, scan } = await startLinkedScanner(page)
  await summary.click()
  await expect(page.locator('video[aria-label="Camera"]')).toHaveCount(0)
  await action(page, 'resolveCamera')
  await expect.poll(() => linkedSnapshot(page)).toEqual({ requests: 1, decodes: 0, approvals: 0, track: 'ended' })
  await summary.click()
  await expect(scan).toBeEnabled()
  expect((await linkedSnapshot(page)).requests).toBe(1)
})

test('denial explains browser settings and does not retry automatically', async ({ page }) => {
  await page.getByRole('button', { name: 'Record a voice note', exact: true }).click()
  await action(page, 'reject')
  await expect(page.getByRole('alert')).toContainText("this site's browser settings")
  await expect(page.getByRole('alert')).toContainText('temporary grants or private browsing')
  expect((await snapshot(page)).requests).toBe(1)
})

async function locationRequests(page: Page) {
  return page.evaluate(() => (window as unknown as { permissionFixture: PermissionFixture }).permissionFixture.locationRequests())
}

test('rapid location actions request once and denial explains browser settings', async ({ page }) => {
  expect(await locationRequests(page)).toBe(0)
  await page.getByRole('button', { name: 'Find location', exact: true }).evaluate((button: HTMLButtonElement) => {
    button.click()
    button.click()
  })
  expect(await locationRequests(page)).toBe(1)
  await action(page, 'rejectLocation')
  await expect(page.getByRole('alert')).toContainText('Cannot access your location.')
  await expect(page.getByRole('alert')).toContainText("this site's browser settings")
  expect(await locationRequests(page)).toBe(1)
})

test('a late location result cannot open a dialog after removal', async ({ page }) => {
  await page.getByRole('button', { name: 'Find location', exact: true }).click()
  expect(await locationRequests(page)).toBe(1)
  await page.getByRole('button', { name: 'Remove location', exact: true }).click()
  await action(page, 'resolveLocation')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('alert')).toHaveCount(0)
})
