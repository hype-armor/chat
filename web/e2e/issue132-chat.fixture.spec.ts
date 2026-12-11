import { expect, test, type Page } from './fixtures'
import { fixtureAction, fixturePending, openFixture } from './interaction-fixture-support'

// These cases test UI state only. They use no server, database, or location service.
test.skip(!process.env.E2E_UI_FIXTURES, 'use playwright.fixtures.config.ts with the in-memory UI fixture')

const viewport = (page: Page) => page.locator('.messages-viewport')
const gap = (page: Page) => viewport(page).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)
const position = (page: Page) => page.getByTestId('message').nth(20).evaluate((el) =>
  el.getBoundingClientRect().top - el.closest('.messages-viewport')!.getBoundingClientRect().top)

async function selectChat(page: Page, title: RegExp) {
  const back = page.getByRole('button', { name: 'Back to conversations' })
  if (await back.isVisible()) await back.click()
  await page.getByRole('navigation', { name: 'Conversations', exact: true }).getByRole('button', { name: title }).click()
}

async function readHistory(page: Page) {
  await fixtureAction(page, 'seed', 60)
  await expect(page.getByTestId('message')).toHaveCount(60)
  await expect.poll(() => gap(page)).toBeLessThanOrEqual(1)
  await viewport(page).evaluate((el) => {
    const message = el.querySelectorAll('[data-testid="message"]')[20]
    el.scrollTop += message.getBoundingClientRect().top - el.getBoundingClientRect().top - 18
  })
  await expect(page.getByRole('button', { name: 'Scroll to bottom', exact: true })).toBeVisible()
  return position(page)
}

for (const width of [390, 1280]) {
  test(`restores history across navigation and keeps a bottom-right chevron (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    await openFixture(page)
    const original = await readHistory(page)
    const chevron = page.locator('.issue132-scroll-bottom')
    const box = await chevron.boundingBox()
    const area = await viewport(page).boundingBox()
    expect(box).not.toBeNull()
    expect(area).not.toBeNull()
    expect(Math.abs(area!.x + area!.width - box!.x - box!.width)).toBeLessThan(25)
    expect(Math.abs(area!.y + area!.height - box!.y - box!.height)).toBeLessThan(25)

    await fixtureAction(page, 'addChat')
    await selectChat(page, /Other chat/)
    await expect(page.getByRole('region', { name: 'Conversation with Other chat', exact: true })).toBeVisible()
    await expect(page.getByTestId('message')).toHaveCount(0)
    await fixtureAction(page, 'incoming', 'Received while reading another conversation')
    await selectChat(page, /Bob/)
    await expect(page.getByTestId('message')).toHaveCount(61)
    await expect.poll(() => position(page)).toBeCloseTo(original, 0)
    await expect(chevron).toBeVisible()
    await expect(chevron).toHaveAccessibleName('↓ New messages')

    await chevron.click()
    await expect.poll(() => gap(page)).toBeLessThanOrEqual(1)
    await expect(chevron).toHaveCount(0)
    await selectChat(page, /Other chat/)
    await fixtureAction(page, 'incoming', 'Received while the saved position was bottom')
    await selectChat(page, /Bob/)
    await expect(page.getByTestId('message')).toHaveCount(62)
    await expect.poll(() => gap(page)).toBeLessThanOrEqual(1)

    // A small gap still needs a chevron, although auto-follow uses an 80px threshold.
    await viewport(page).evaluate((el) => { el.scrollTop = el.scrollHeight - el.clientHeight - 30 })
    await expect(chevron).toBeVisible()
    await chevron.focus()
    await chevron.press('Enter')
    await expect.poll(() => gap(page)).toBeLessThanOrEqual(1)
    await expect(chevron).toHaveCount(0)

    await readHistory(page)
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('My send returns to the bottom')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(page.getByTestId('message').last()).toContainText('My send returns to the bottom')
    await expect.poll(() => gap(page)).toBeLessThanOrEqual(1)
  })
}

test('attachment sends keep the reading position until local acceptance', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openFixture(page)
  const original = await readHistory(page)
  const input = page.getByRole('textbox', { name: 'Message', exact: true })
  const caption = 'Caption for the synthetic attachment'
  const attach = () => page.getByTestId('attach-input').setInputFiles({
    name: 'fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('Synthetic attachment'),
  })
  const sending = () => fixturePending(page, 'send')
  const rows = page.getByTestId('message')

  await input.fill(caption)
  await fixtureAction(page, 'holdNextSend')
  await attach()
  await expect.poll(sending).toBe(true)
  await expect(rows).toHaveCount(60)
  await expect.poll(() => position(page)).toBeCloseTo(original, 0)

  await fixtureAction(page, 'incoming', 'Arrived while the attachment was pending')
  await expect(rows).toHaveCount(61)
  const chevron = page.locator('.issue132-scroll-bottom')
  await expect(chevron).toHaveAccessibleName('↓ New messages')
  await fixtureAction(page, 'rejectSend')
  await expect(page.getByRole('alert')).toContainText('Fixture send failed')
  await expect(input).toHaveValue(caption)
  await expect(rows).toHaveCount(61)
  await expect(chevron).toHaveAccessibleName('↓ New messages')
  await expect.poll(() => position(page)).toBeCloseTo(original, 0)

  await fixtureAction(page, 'holdNextSend')
  await attach()
  await expect.poll(sending).toBe(true)
  await expect.poll(() => position(page)).toBeCloseTo(original, 0)
  await fixtureAction(page, 'acceptSend')
  // The fixture represents the accepted file with its caption in a message row.
  await expect(rows).toHaveCount(62)
  await expect(rows.last()).toContainText(caption)
  await expect(input).toHaveValue('')
  await expect.poll(() => gap(page)).toBeLessThanOrEqual(1)
})

test('direct details and menu retain recipient context as locality changes', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openFixture(page)
  const header = page.locator('.conversation-bar')
  const name = header.getByRole('button', { name: 'Contact details', exact: true })
  const trigger = header.getByRole('button', { name: 'Conversation menu', exact: true })
  await expect(name).toHaveAccessibleName('Contact details')
  await expect(trigger).toHaveAccessibleName('Conversation menu')
  await expect(name).toHaveAccessibleDescription('Bob')
  await expect(trigger).toHaveAccessibleDescription('Bob')
  for (const [mode, description] of [[1, 'Bob Near Austin, TX'], [2, 'Bob Near Paris, FR'], [0, 'Bob']] as const) {
    await page.evaluate((mode) => (window as unknown as {
      interactionFixture: { peerLocality(mode: number): void }
    }).interactionFixture.peerLocality(mode), mode)
    await expect(name).toHaveAccessibleDescription(description)
    await expect(trigger).toHaveAccessibleDescription(description)
  }
  await name.click()
  const details = page.getByRole('dialog', { name: 'Conversation details', exact: true })
  await expect(details).toBeVisible()
  await expect(page.getByRole('menu', { name: 'Conversation menu', exact: true })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(details).toBeHidden()
  await expect(name).toBeFocused()
})

test('recipient name opens details while the separate menu keeps keyboard actions', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.route('**/v1/**', (route) => route.abort('blockedbyclient'))
  await page.goto('/e2e/interactions-fixture.html?group=1')
  await page.getByRole('navigation', { name: 'Conversations', exact: true }).getByRole('button', { name: /Bob/ }).click()
  await page.evaluate(() => (window as unknown as {
    interactionFixture: { peerLocality(mode: number): void }
  }).interactionFixture.peerLocality(1))
  await expect(page.locator('.conversation-bar .issue132-recipient-locality')).toHaveCount(0)
  const name = page.getByRole('button', { name: 'Group info', exact: true })
  await expect(name).toContainText('Bob')
  await expect(name).toHaveAccessibleName('Group info')
  await expect(name).toHaveAccessibleDescription('Bob 2 people')
  await name.click()
  const details = page.getByRole('dialog', { name: 'Conversation details', exact: true })
  await expect(details).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(details).toBeHidden()
  await expect(name).toBeFocused()
  const trigger = page.getByRole('button', { name: 'Conversation menu', exact: true })
  await expect(trigger).not.toContainText('Bob')
  await expect(trigger).toHaveAccessibleName('Conversation menu')
  await expect(trigger).toHaveAccessibleDescription('Bob 2 people')
  await expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
  await trigger.focus()
  await trigger.press('ArrowDown')
  const menu = page.getByRole('menu', { name: 'Conversation menu', exact: true })
  await expect(menu.getByRole('menuitemcheckbox', { name: 'Typing indicators' })).toBeFocused()
  await menu.getByRole('menuitem', { name: 'Group info', exact: true }).click()
  await expect(details).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(details).toBeHidden()
  await expect(trigger).toBeFocused()
  await trigger.click()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(trigger).toBeFocused()
})

test('opening a conversation does not request location or invent an unavailable city', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { issue132LocationRequests: 0 })
    const record = () => { (window as unknown as { issue132LocationRequests: number }).issue132LocationRequests++ }
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: { getCurrentPosition: record, watchPosition: record, clearWatch() {} } })
  })
  await openFixture(page)
  await fixtureAction(page, 'incoming', 'No structured city or state is available')
  const header = page.locator('.conversation-bar')
  await expect(header.getByRole('heading', { name: 'Bob', exact: true })).toBeVisible()
  await expect(header).not.toContainText(/latitude|longitude|city unavailable/i)
  expect(await page.evaluate(() => (window as unknown as { issue132LocationRequests: number }).issue132LocationRequests)).toBe(0)
})

test('keeps the reading position while a send is pending and after a refusal', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openFixture(page)
  const input = page.getByRole('textbox', { name: 'Message', exact: true })
  const readsAt = async () => {
    await fixtureAction(page, 'seed', 60)
    await expect(page.getByTestId('message')).toHaveCount(60)
    await expect.poll(() => gap(page)).toBeLessThanOrEqual(1)
    await viewport(page).evaluate((el) => {
      const message = el.querySelectorAll('[data-testid="message"]')[20]
      el.scrollTop += message.getBoundingClientRect().top - el.getBoundingClientRect().top - 18
    })
    await expect(page.getByRole('button', { name: 'Scroll to bottom', exact: true })).toBeVisible()
    return position(page)
  }
  const original = await readsAt()

  await input.fill('A send the fixture will refuse')
  await fixtureAction(page, 'holdNextSend')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect.poll(() => fixturePending(page, 'send')).toBe(true)
  // Pending: the transcript must not jump to the bottom.
  await expect.poll(() => position(page)).toBeCloseTo(original, 0)

  await fixtureAction(page, 'rejectSend')
  await expect(page.getByRole('alert')).toContainText('Fixture send failed')
  await expect(input).toHaveValue('A send the fixture will refuse')
  await expect(page.getByTestId('message')).toHaveCount(60)
  await expect.poll(() => position(page)).toBeCloseTo(original, 0)

  // An accepted send still follows the new row.
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByTestId('message')).toHaveCount(61)
  await expect.poll(() => gap(page)).toBeLessThanOrEqual(1)
})

test('keeps the new-message marker when a send is refused while a message arrives', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openFixture(page)
  const input = page.getByRole('textbox', { name: 'Message', exact: true })
  const original = await readHistory(page)
  const chevron = page.locator('.issue132-scroll-bottom')

  await input.fill('A send the fixture will refuse')
  await fixtureAction(page, 'holdNextSend')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect.poll(() => fixturePending(page, 'send')).toBe(true)
  await fixtureAction(page, 'incoming', 'Arrived while the send was pending')
  await expect(chevron).toHaveAccessibleName('↓ New messages')
  await expect.poll(() => position(page)).toBeCloseTo(original, 0)

  await fixtureAction(page, 'rejectSend')
  await expect(page.getByRole('alert')).toContainText('Fixture send failed')
  await expect(input).toHaveValue('A send the fixture will refuse')
  // The refusal adds no row and must not clear the marker or move the reader.
  await expect(chevron).toHaveAccessibleName('↓ New messages')
  await expect.poll(() => position(page)).toBeCloseTo(original, 0)
})
