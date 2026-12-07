import { expect, test } from './fixtures'
import { closeSettings, linkDevice, messages, openChat, openSetting, openSettings, randomUsername, signUp, startChat } from './support'

test.skip(!process.env.E2E_SERVER, 'needs chat-server and PostgreSQL (set E2E_SERVER=1 and DATABASE_URL)')

test('linking a second device by code, then removing it (ADR-0019)', async ({ browser }) => {
  const aliceUsername = randomUsername()
  const bobUsername = randomUsername()
  const alice = await signUp(browser, 'Alice', aliceUsername)
  const bob = await signUp(browser, 'Bob', bobUsername)
  await startChat(alice, bobUsername)
  await alice.getByRole('textbox', { name: 'Message', exact: true }).fill('Before linking')
  await alice.getByRole('button', { name: 'Send' }).click()
  await expect(alice.getByRole('heading', { name: 'Bob' })).toBeVisible()

  // The new device shows a code; the first device approves it.
  const laptop = await linkDevice(browser, alice)
  await openSetting(alice, 'Linked devices')
  await expect(alice.getByRole('list', { name: 'Devices' }).getByRole('listitem')).toHaveCount(2)

  // The laptop is signed in as Alice, in her conversation with Bob.
  await openSettings(laptop)
  await expect(laptop.getByText(`Your username: ${aliceUsername}`, { exact: true })).toBeVisible()
  await closeSettings(laptop)
  await expect(laptop.getByRole('button', { name: /Bob/ })).toBeVisible({ timeout: 15_000 })
  // Her name arrives from the first device over the self conversation.
  await expect(laptop.locator('header strong')).toHaveText('Alice')

  // No history moves, but new messages reach both of Alice's devices.
  await openChat(bob, /Alice/)
  await bob.getByRole('textbox', { name: 'Message', exact: true }).fill('Hello both')
  await bob.getByRole('button', { name: 'Send' }).click()
  await laptop.getByRole('button', { name: /Bob/ }).click()
  await expect(messages(laptop)).toHaveText([/Hello both/])

  // What Alice sends from one device shows as hers on the other.
  await alice.getByRole('textbox', { name: 'Message', exact: true }).fill('From the username')
  await alice.getByRole('button', { name: 'Send' }).click()
  await expect(messages(laptop).filter({ hasText: 'From the username' })).toHaveClass(/mine/)
  await laptop.getByRole('textbox', { name: 'Message', exact: true }).fill('From the laptop')
  await laptop.getByRole('button', { name: 'Send' }).click()
  await expect(messages(bob).filter({ hasText: 'From the laptop' })).toHaveClass(/theirs/)
  await expect(messages(alice).filter({ hasText: 'From the laptop' })).toHaveClass(/mine/)

  // Confirmed removal revokes network access. The generic rejection does not
  // explain why the token was rejected, so the laptop retains local history.
  const removal = alice.waitForEvent('dialog')
  const click = alice.getByRole('button', { name: /^Remove Device / }).click()
  await (await removal).accept()
  await click
  await expect(laptop.getByRole('status', { name: 'Connection status' })).toHaveText('Sign-in rejected', { timeout: 15_000 })
  await expect(messages(laptop).filter({ hasText: 'Hello both' })).toBeVisible()
  await expect(alice.getByRole('list', { name: 'Devices' }).getByRole('listitem')).toHaveCount(1)
  await bob.getByRole('textbox', { name: 'Message', exact: true }).fill('Just you now')
  await bob.getByRole('button', { name: 'Send' }).click()
  await expect(messages(bob).filter({ hasText: 'Just you now' }).getByRole('img', { name: /^(Sent|Delivered|Read)$/ })).toBeVisible()
  await expect(messages(alice).filter({ hasText: 'Just you now' })).toBeVisible()
})
