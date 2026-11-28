import { type Page, expect, test } from './fixtures'
import { compose, conversationAction, createGroup, memberAction, messages, openChat, randomUsername, signUp, startChat } from './support'

test.skip(!process.env.E2E_SERVER, 'needs chat-server and PostgreSQL (set E2E_SERVER=1 and DATABASE_URL)')


test('two people exchange encrypted messages, and history survives a reload', async ({ browser }) => {
  const aliceUsername = randomUsername()
  const bobUsername = randomUsername()
  const alice = await signUp(browser, 'Alice', aliceUsername)
  const bob = await signUp(browser, 'Bob', bobUsername)

  await startChat(alice, bobUsername)
  await alice.getByRole('textbox', { name: 'Message', exact: true }).fill('Hello Bob')
  await alice.getByRole('button', { name: 'Send' }).click()
  await expect(messages(alice).filter({ hasText: 'Hello Bob' }).getByRole('img', { name: /^(Sent|Delivered|Read)$/ })).toBeVisible()
  // Bob's profile arrives once he joins, replacing the username.
  await expect(alice.getByRole('heading', { name: 'Bob' })).toBeVisible()

  await openChat(bob, /Alice/)
  await expect(messages(bob)).toHaveText([/Hello Bob/])
  await bob.getByRole('textbox', { name: 'Message', exact: true }).fill('Hi Alice')
  await bob.getByRole('button', { name: 'Send' }).click()
  await expect(messages(alice)).toHaveText([/Hello Bob/, /Hi Alice/])

  // Keys and history are restored from encrypted storage after a reload.
  await bob.reload()
  await expect(bob.getByRole('status')).toHaveText('Connected')
  await bob.getByRole('button', { name: /Alice/ }).click()
  await expect(messages(bob)).toHaveText([/Hello Bob/, /Hi Alice/])
  await alice.getByRole('textbox', { name: 'Message', exact: true }).fill('Still there?')
  await alice.getByRole('button', { name: 'Send' }).click()
  await expect(messages(bob)).toHaveText([/Hello Bob/, /Hi Alice/, /Still there\?/])
})

test('unknown usernames are reported', async ({ browser }) => {
  const page = await signUp(browser, 'Carol', randomUsername())
  await startChat(page, randomUsername())
  await expect(page.getByRole('alert')).toHaveText('no one has that username')
})

test('composer leaves room for text and supports keyboard menus and multiline drafts', async ({ browser }) => {
  const bobUsername = randomUsername()
  const alice = await signUp(browser, 'Alice', randomUsername())
  await signUp(browser, 'Bob', bobUsername)
  await alice.setViewportSize({ width: 360, height: 720 })
  await startChat(alice, bobUsername)
  const input = alice.getByRole('textbox', { name: 'Message', exact: true })
  const add = alice.getByRole('button', { name: 'Add attachment' })
  const mic = alice.getByRole('button', { name: 'Record a voice note' })
  const send = alice.getByRole('button', { name: 'Send', exact: true })
  await expect(input).toHaveJSProperty('tagName', 'TEXTAREA')
  await expect(mic).toBeVisible()
  await expect(send).toHaveCount(0)
  expect((await input.boundingBox())!.width).toBeGreaterThan(180)

  await add.focus()
  await add.press('ArrowDown')
  await expect(add).toHaveAttribute('aria-expanded', 'true')
  await expect(alice.getByRole('menuitem', { name: 'Photo or file' })).toBeFocused()
  await alice.keyboard.press('ArrowDown')
  await expect(alice.getByRole('menuitem', { name: 'Location', exact: true })).toBeFocused()
  await alice.keyboard.press('Escape')
  await expect(add).toHaveAttribute('aria-expanded', 'false')
  await expect(add).toBeFocused()

  const initialHeight = (await input.boundingBox())!.height
  await input.fill('First line')
  await expect(mic).toBeHidden()
  await expect(send).toBeEnabled()
  expect((await input.boundingBox())!.width).toBeGreaterThan(180)
  await input.press('Shift+Enter')
  await input.press('L')
  await expect(input).toHaveValue('First line\nL')
  expect((await input.boundingBox())!.height).toBeGreaterThan(initialHeight)
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
  await input.dispatchEvent('keydown', { key: 'Enter', keyCode: 229 })
  await expect(messages(alice)).toHaveCount(0)
  await input.press('Enter')
  await expect(messages(alice).filter({ hasText: 'First line' }).getByRole('img', { name: /^(Sent|Delivered|Read)$/ })).toBeVisible()
  await expect(input).toHaveValue('')
  await expect(input).toBeFocused()
  await expect(mic).toBeVisible()
  expect((await input.boundingBox())!.height).toBe(initialHeight)

  await input.fill('line\n'.repeat(10))
  const cappedHeight = (await input.boundingBox())!.height
  expect(cappedHeight).toBeLessThan(initialHeight * 4)
  await input.fill('line\n'.repeat(20))
  expect((await input.boundingBox())!.height).toBe(cappedHeight)
  await input.evaluate((input) => {
    input.addEventListener('blur', () => { input.dataset.blurred = 'true' }, { once: true })
  })
  await send.click()
  await expect(input).toBeFocused()
  await expect(input).not.toHaveAttribute('data-blurred')
  await expect(input).toHaveValue('')
  expect((await input.boundingBox())!.height).toBe(initialHeight)
  for (const key of ['Enter', 'Space']) {
    await input.fill(`Send with ${key}`)
    await input.press('Tab')
    await expect(send).toBeFocused()
    await send.press(key)
    await expect(messages(alice).filter({ hasText: `Send with ${key}` }).getByRole('img', { name: /^(Sent|Delivered|Read)$/ })).toBeVisible()
    await expect(input).toHaveValue('')
    await expect(input).toBeFocused()
  }
  await input.fill(' ')
  await expect(send).toBeDisabled()
  await input.press('Enter')
  await expect(input).toHaveValue(' ')
})

test.describe('touch composer', () => {
  test.skip(({ browserName }) => browserName === 'firefox', 'Firefox does not emulate touch contexts')
  test.use({ hasTouch: true, viewport: { width: 360, height: 720 } })

  test('Enter inserts a newline and tapping Send never blurs the composer', async ({ page, browser }) => {
    const bobUsername = randomUsername()
    await signUp(browser, 'Bob', bobUsername)
    await page.goto('/')
    await page.getByLabel('Username').fill(randomUsername())
    await page.getByLabel('Your name').fill('Alice')
    await page.getByRole('button', { name: 'Sign up' }).click()
    await expect(page.getByRole('status')).toHaveText('Connected')
    await startChat(page, bobUsername)
    const input = page.getByLabel('Message', { exact: true })
    await input.fill('Touch draft')
    await input.press('Enter')
    await input.press('L')
    await expect(input).toHaveValue('Touch draft\nL')
    await expect(messages(page)).toHaveCount(0)
    await expect(input).toBeFocused()
    // A final focus assertion alone misses blur followed by programmatic re-focus.
    await input.evaluate((input) => {
      input.dataset.blurs = '0'
      input.addEventListener('blur', () => {
        input.dataset.blurs = String(Number(input.dataset.blurs) + 1)
      })
    })
    await page.getByRole('button', { name: 'Send', exact: true }).tap()
    await expect(messages(page).filter({ hasText: 'Touch draft' }).getByRole('img', { name: /^(Sent|Delivered|Read)$/ })).toBeVisible()
    await expect(input).toHaveValue('')
    await expect(input).toBeFocused()
    await expect(input).toHaveAttribute('data-blurs', '0')
    // Approximate the space left by an on-screen keyboard; emulation has no OS keyboard.
    await page.setViewportSize({ width: 360, height: 400 })
    for (let i = 0; i < 6; i++) {
      await page.keyboard.type(`Next message ${i}`)
      await expect(input).toHaveValue(`Next message ${i}`)
      await page.getByRole('button', { name: 'Send', exact: true }).tap()
      await expect(input).toBeFocused()
      await expect(input).toHaveAttribute('data-blurs', '0')
      const sent = messages(page).last()
      await expect(sent).toContainText(`Next message ${i}`)
      await expect(sent.getByRole('img', { name: /^(Sent|Delivered|Read)$/ })).toBeVisible()
      await expect(sent).toBeInViewport({ ratio: 1 })
      const bounds = (await sent.boundingBox())!
      expect(bounds.y + bounds.height)
        .toBeLessThanOrEqual((await page.locator('form.composer').boundingBox())!.y)
    }
  })
})

for (const width of [1280, 390]) {
  test(`conversation scrolling stays pinned unless reading history (${width}px)`, async ({ browser }) => {
    test.setTimeout(90_000)
    const bobUsername = randomUsername()
    const alice = await signUp(browser, 'Alice', randomUsername())
    const bob = await signUp(browser, 'Bob', bobUsername)
    const height = width === 390 ? 740 : 800
    await alice.setViewportSize({ width, height })
    await bob.setViewportSize({ width, height })
    const viewport = alice.locator('.messages-viewport')
    const pill = alice.getByRole('button', { name: '↓ New messages' })
    const send = async (page: Page, text: string) => {
      await page.getByLabel('Message', { exact: true }).fill(text)
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      // By its text: a message from the other side (e.g. a file still
      // uploading when this one was sent) may arrive after it.
      const sent = messages(page).filter({ hasText: text }).last()
      await expect(sent).toBeVisible()
      await expect(sent.getByRole('img', { name: /^(Sent|Delivered|Read)$/ })).toBeVisible()
    }
    const expectBottom = async () => {
      await expect.poll(() => viewport.evaluate(
        (list) => list.scrollHeight - list.scrollTop - list.clientHeight,
      )).toBeLessThanOrEqual(1)
      await expect(messages(alice).last()).toBeInViewport({ ratio: 1 })
      await expect(pill).toHaveCount(0)
    }
    const expectPageFits = async () => {
      await expect.poll(() => alice.locator('html').evaluate((root) => {
        const scroller = root.ownerDocument.scrollingElement!
        return {
          height: scroller.scrollHeight,
          width: scroller.scrollWidth,
          top: scroller.scrollTop,
          left: scroller.scrollLeft,
        }
      })).toEqual({ height, width, top: 0, left: 0 })
    }
    const scrollUp = async () => {
      await viewport.evaluate((list) => { list.scrollTop = 0 })
      await alice.evaluate('new Promise(requestAnimationFrame)')
      await alice.evaluate('new Promise(requestAnimationFrame)')
      await expect(messages(alice).first()).toBeInViewport()
    }

    await startChat(alice, bobUsername)
    for (let i = 0; i < 24; i++) await send(alice, `History ${i}`)
    await expect.poll(() => viewport.evaluate(
      (list) => list.scrollHeight - list.clientHeight,
    )).toBeGreaterThan(300)
    await expectBottom()
    await expectPageFits()
    for (const selector of ['.conversation-bar', '.composer']) {
      await alice.locator(selector).hover()
      await alice.mouse.wheel(0, 1000)
      await alice.evaluate('new Promise(requestAnimationFrame)')
      await alice.evaluate('new Promise(requestAnimationFrame)')
      await expectPageFits()
      await expectBottom()
    }
    const bottom = await viewport.evaluate((list) => list.scrollTop)
    await viewport.hover()
    await alice.mouse.wheel(0, -500)
    await expect.poll(() => viewport.evaluate((list) => list.scrollTop)).toBeLessThan(bottom)
    await expectPageFits()
    await viewport.evaluate((list) => { list.scrollTop = list.scrollHeight })
    await expectBottom()

    await openChat(bob, /Alice/)
    await send(bob, 'Arrived at the bottom')
    await expect(messages(alice).last()).toContainText('Arrived at the bottom')
    await expectBottom()

    // Delayed content growth must pin even without a new message or core event.
    await messages(alice).last().evaluate((message) => { message.style.paddingBottom = '240px' })
    await expectBottom()

    // A resize before the user's queued scroll event must not pull them back down.
    await alice.evaluate(`(() => {
      document.querySelector('.messages-viewport').scrollTop = 0
      document.querySelector('.messages li:last-child').style.paddingBottom = '280px'
    })()`)
    await expect(messages(alice).first()).toBeInViewport()
    const position = await viewport.evaluate((list) => list.scrollTop)
    await send(bob, 'Arrived while reading history')
    await expect(pill).toBeVisible()
    await expectPageFits()
    await expect.poll(() => viewport.evaluate((list) => list.scrollTop)).toBe(position)
    await expect(messages(alice).last()).not.toBeInViewport()
    await messages(alice).last().evaluate((message) => { message.style.paddingBottom = '240px' })
    await alice.evaluate('new Promise(requestAnimationFrame)')
    expect(await viewport.evaluate((list) => list.scrollTop)).toBe(position)
    await pill.click()
    await expectBottom()

    await scrollUp()
    await send(bob, 'Growth during a pending scroll')
    await expect(pill).toBeVisible()
    await pill.evaluate((button) => {
      if (!(button instanceof HTMLButtonElement)) throw new Error('Expected the scroll-to-bottom button')
      button.click()
      document.querySelector<HTMLElement>('.messages li:last-child')!.style.paddingBottom = '320px'
    })
    await expectBottom()

    await scrollUp()
    await send(alice, 'Sending from history')
    await expectBottom()
    await scrollUp()
    await alice.getByTestId('attach-input').setInputFiles({
      name: 'scroll.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Scroll on file send'),
    })
    await expect(messages(alice).last()).toContainText('scroll.txt')
    await expectBottom()

    // Being close to the bottom counts as pinned.
    await viewport.evaluate((list) => {
      list.scrollTop = list.scrollHeight - list.clientHeight - 60
    })
    await alice.evaluate('new Promise(requestAnimationFrame)')
    await alice.evaluate('new Promise(requestAnimationFrame)')
    await send(bob, 'Arrived near the bottom')
    await expect(messages(alice).last()).toContainText('Arrived near the bottom')
    await expectBottom()

    await scrollUp()
    await send(bob, 'Unread before switching')
    await expect(pill).toBeVisible()
    const savedHistoryTop = await viewport.evaluate((list) => list.scrollTop)
    if (width <= 640) await alice.getByRole('button', { name: 'Back to conversations' }).click()
    await createGroup(alice, 'Scroll reset', [bobUsername])
    await expect(alice.getByRole('heading', { name: 'Scroll reset' })).toBeVisible()
    await expect(pill).toHaveCount(0)
    if (width <= 640) await alice.getByRole('button', { name: 'Back to conversations' }).click()
    await openChat(alice, /Bob/)
    await expect(messages(alice).last()).toContainText('Unread before switching')
    // Returning preserves the reader's saved history position, not the bottom.
    await expect.poll(() => viewport.evaluate((list) => list.scrollTop)).toBeCloseTo(savedHistoryTop, 0)
    await expect(messages(alice).first()).toBeInViewport()
    await expect(messages(alice).last()).not.toBeInViewport()
    await expect(pill).toBeVisible()
    await pill.click()
    await expectBottom()

    // Scroll memory is account-scoped transient UI state, not browser storage.
    await alice.reload()
    await expect(alice.getByRole('status')).toHaveText('Connected')
    await openChat(alice, /Bob/)
    await expect(messages(alice).last()).toContainText('Unread before switching')
    await expectBottom()
    await expectPageFits()
    if (width <= 640) await alice.getByRole('button', { name: 'Back to conversations' }).click()
    await expectPageFits()
    await alice.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(alice.getByRole('navigation', { name: 'Settings', exact: true })).toBeVisible()
    await expectPageFits()
    await alice.context().close()
    await bob.context().close()
  })
}

for (const colorScheme of ['light', 'dark'] as const) {
  for (const width of [1280, 390]) {
    test(`message runs keep accessible metadata (${colorScheme}, ${width}px)`, async ({ browser }) => {
      const bobUsername = randomUsername()
      const alice = await signUp(browser, 'Alice', randomUsername())
      const bob = await signUp(browser, 'Bob', bobUsername)
      for (const page of [alice, bob]) {
        await page.setViewportSize({ width, height: 720 })
        await page.emulateMedia({ colorScheme })
      }
      await createGroup(alice, 'Message polish', [bobUsername])
      await openChat(bob, /Message polish/)
      for (const text of ['First in run', 'Last in run']) {
        await alice.getByLabel('Message', { exact: true }).fill(text)
        await alice.getByRole('button', { name: 'Send', exact: true }).click()
        await expect(messages(bob).filter({ hasText: text })).toBeVisible()
      }

      for (const page of [alice, bob]) {
        const bubbles = messages(page)
        await expect(bubbles).toHaveCount(2)
        await expect(page.getByRole('separator', { name: 'Today' })).toHaveCount(1)
        await expect(page.getByRole('separator')).not.toHaveAttribute('data-testid', 'message')
        await expect(bubbles.first()).toHaveClass(/run-first/)
        await expect(bubbles.first()).not.toHaveClass(/run-last/)
        await expect(bubbles.last()).not.toHaveClass(/run-first/)
        await expect(bubbles.last()).toHaveClass(/run-last/)
        await expect(bubbles.locator('time:not(.visually-hidden)')).toHaveCount(1)
        const sender = page === alice ? 'You' : 'Alice'
        for (const bubble of await bubbles.all()) {
          expect(await bubble.ariaSnapshot()).toContain(sender)
          await expect(bubble.locator('time')).toHaveAttribute('datetime', /T/)
          await expect(bubble.locator('time')).toHaveAttribute('aria-label', /\d/)
          await expect(bubble).toHaveAttribute('title', /\d/)
          await expect(bubble.getByRole('img')).toHaveAccessibleName(
            page === alice ? /^(Sent|Delivered|Read)$/ : 'Received',
          )
        }
        // Joined bubbles stay inside the viewport, including on mobile.
        const bounds = await bubbles.last().boundingBox()
        expect(bounds!.x).toBeGreaterThanOrEqual(0)
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width)
        await expect(bubbles.last()).toBeInViewport({ ratio: 1 })
      }
      await expect(messages(bob).locator('.sender')).toHaveCount(1)
      await expect(messages(bob).first().locator('.sender')).toHaveText('Alice')
      await expect(messages(alice).locator('.message-status')).toHaveCount(1)
      await expect(messages(alice).last().locator('.message-status')).toBeVisible()
      await expect(messages(bob).locator('.message-status')).toHaveCount(0)
      await alice.context().close()
      await bob.context().close()
    })
  }
}

test('groups: select existing contacts without knowing their usernames', async ({ browser }) => {
  test.setTimeout(60_000)
  const annUsername = randomUsername()
  const ann = await signUp(browser, 'Ann', annUsername)
  const ben = await signUp(browser, 'Ben', randomUsername())
  const cat = await signUp(browser, 'Cat', randomUsername())
  for (const [page, name] of [[ben, 'Ben'], [cat, 'Cat']] as const) {
    await startChat(page, annUsername)
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill(`Hello from ${name}`)
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await openChat(ann, new RegExp(name))
  }
  await compose(ann, 'New group')
  await ann.getByLabel('Group name', { exact: true }).fill('Contacts')
  await ann.getByRole('checkbox', { name: /^Ben · / }).check()
  await ann.getByRole('button', { name: 'Create group', exact: true }).click()
  await expect(ann.getByRole('heading', { name: 'Contacts', exact: true })).toBeVisible()
  await openChat(ben, /Contacts/)
  await conversationAction(ann, 'Add people')
  await expect(ann.getByRole('checkbox', { name: /^Ben · / })).toHaveCount(0)
  await ann.getByRole('checkbox', { name: /^Cat · / }).check()
  await ann.getByRole('button', { name: 'Add', exact: true }).click()
  await openChat(cat, /Contacts/)
  await ann.getByRole('textbox', { name: 'Message', exact: true }).fill('Hello everyone')
  await ann.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(messages(ben).last()).toContainText('Hello everyone')
  await expect(messages(cat).last()).toContainText('Hello everyone')
})

test('groups: create, talk, and add someone later', async ({ browser }) => {
  const [annUsername, benUsername, catUsername, danUsername] = [randomUsername(), randomUsername(), randomUsername(), randomUsername()]
  const ann = await signUp(browser, 'Ann', annUsername)
  const ben = await signUp(browser, 'Ben', benUsername)
  const cat = await signUp(browser, 'Cat', catUsername)
  const dan = await signUp(browser, 'Dan', danUsername)

  await createGroup(ann, 'Trip', [benUsername, catUsername])
  await expect(ann.getByRole('heading', { name: 'Trip' })).toBeVisible()
  await ann.getByRole('textbox', { name: 'Message', exact: true }).fill('Hi team')
  await ann.getByRole('button', { name: 'Send' }).click()
  await expect(messages(ann).filter({ hasText: 'Hi team' }).getByRole('img', { name: /^(Sent|Delivered|Read)$/ })).toBeVisible()

  for (const page of [ben, cat]) {
    await openChat(page, /Trip/)
    await expect(messages(page)).toHaveText([/Ann\s*Hi team/])
  }
  await cat.getByRole('textbox', { name: 'Message', exact: true }).fill('Hello from Cat')
  await cat.getByRole('button', { name: 'Send' }).click()
  await expect(messages(ann)).toHaveText([/Hi team/, /Cat\s*Hello from Cat/])
  await expect(messages(ben)).toHaveText([/Hi team/, /Hello from Cat/])

  // Adding Dan needs a commit the server orders; he sees only later messages.
  await conversationAction(ann, 'Add people')
  await ann.getByLabel('Usernames to add').fill(danUsername)
  await ann.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(ann.locator('.conversation-bar').getByText('4 people', { exact: true })).toBeVisible()
  await openChat(dan, /Trip/)
  await expect(ben.locator('.conversation-bar').getByText('4 people', { exact: true })).toBeVisible()
  await ben.getByRole('textbox', { name: 'Message', exact: true }).fill('Welcome Dan')
  await ben.getByRole('button', { name: 'Send' }).click()
  await expect(messages(dan)).toHaveText([/Ben\s*Welcome Dan/])
  for (const page of [ann, cat]) await expect(messages(page).last()).toContainText('Welcome Dan')
})

test('group admin: rename, promote, remove, and members leaving', async ({ browser }) => {
  test.setTimeout(60_000) // four sign-ups plus several server round trips
  const usernames = [randomUsername(), randomUsername(), randomUsername(), randomUsername()]
  const [ann, ben, cat, dee] = [
    await signUp(browser, 'Ann', usernames[0]),
    await signUp(browser, 'Ben', usernames[1]),
    await signUp(browser, 'Cat', usernames[2]),
    await signUp(browser, 'Dee', usernames[3]),
  ]
  await createGroup(ann, 'Club', usernames.slice(1))
  await expect(ann.getByRole('heading', { name: 'Club' })).toBeVisible()
  for (const page of [ben, cat, dee]) await openChat(page, /Club/)

  // Only admins can rename.
  await conversationAction(ben, 'Group info')
  await expect(ben.getByRole('button', { name: 'Edit group name' })).toHaveCount(0)
  await conversationAction(ann, 'Group info')
  await ann.getByRole('button', { name: 'Edit group name' }).click()
  await ann.getByLabel('Group name', { exact: true }).last().fill('Book club')
  await ann.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(ben.getByRole('heading', { name: 'Book club' })).toBeVisible()

  // Promote Ben; he can now rename.
  await memberAction(ann, 'Ben', 'Make admin')
  await expect(ben.getByRole('button', { name: 'Edit group name' })).toBeVisible()

  // Remove Cat.
  await memberAction(ann, 'Cat', 'Remove')
  await expect(cat.getByText('You were removed from this group.')).toBeVisible()
  await expect(ann.locator('.conversation-title')).toContainText('3 people')

  // Dee leaves; Ann (first admin) commits it.
  await conversationAction(dee, 'Group info')
  await dee.getByRole('button', { name: 'Leave group' }).click()
  await expect(dee.getByText('You left this group.')).toBeVisible()
  await expect(ann.locator('.conversation-title')).toContainText('2 people')
  await expect(ben.locator('.conversation-title')).toContainText('2 people')

  // Only the remaining members get new messages.
  await ben.getByRole('textbox', { name: 'Message', exact: true }).fill('Just us now')
  await ben.getByRole('button', { name: 'Send' }).click()
  await expect(messages(ann).last()).toContainText('Just us now')
  for (const page of [cat, dee]) await expect(messages(page).filter({ hasText: 'Just us now' })).toHaveCount(0)
})
