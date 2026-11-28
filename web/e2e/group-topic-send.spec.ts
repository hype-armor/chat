import { expect, test, type Page } from './fixtures'
import { closeDetails, conversationAction, conversationDetails, createGroup, messages, openChat, randomUsername, signUp } from './support'

test.skip(process.env.E2E_SERVER !== '1' || process.env.E2E_GROUP_TOPICS !== '1',
  'needs a disposable chat-server and a web build with VITE_EXPERIMENTAL_GROUP_TOPICS=true')

async function groupTopic(page: Page) {
  await conversationAction(page, 'Group info')
  return conversationDetails(page).getByRole('region', { name: 'Group topic', exact: true })
}

async function editTopic(page: Page, text: string) {
  const topic = await groupTopic(page)
  await topic.getByRole('button', { name: 'Edit topic', exact: true }).click()
  await topic.getByRole('textbox', { name: 'Group topic', exact: true }).fill(text)
  await topic.getByRole('button', { name: 'Queue topic update', exact: true }).click()
  await expect(topic.getByText(/Topic update queued\./)).toBeVisible()
}

test('private group members edit, clear and recover an encrypted topic across tab handoff', async ({ browser }) => {
  test.setTimeout(120_000)
  const [benName, catName] = [randomUsername(), randomUsername()]
  const ann = await signUp(browser, 'Ann', randomUsername())
  let ben = await signUp(browser, 'Ben', benName)
  const cat = await signUp(browser, 'Cat', catName)
  await createGroup(ann, 'Topic test', [benName, catName])
  await ann.getByLabel('Message', { exact: true }).fill('Hello group')
  await ann.getByRole('button', { name: 'Send', exact: true }).click()
  for (const page of [ben, cat]) {
    await openChat(page, /Topic test/)
    await expect(page.getByRole('heading', { name: 'Topic test', exact: true })).toBeVisible()
    await expect(messages(page).filter({ hasText: 'Hello group' })).toHaveCount(1)
  }

  const text = 'Meet at the library'
  await editTopic(ann, text)
  for (const page of [ben, cat]) {
    const topic = await groupTopic(page)
    await expect(topic.getByText(text, { exact: true })).toBeVisible()
    await expect(messages(page)).toHaveCount(1)
  }

  // The second tab uses the first tab's IndexedDB and must not start its
  // Engine until the first tab closes.
  const waiting = await ben.context().newPage()
  await waiting.goto(ben.url())
  await expect(waiting.getByRole('status').filter({ hasText: 'Another Chat tab is open.' })).toBeVisible()
  await ben.close()
  ben = waiting
  await openChat(ben, /Topic test/)
  await expect(messages(ben).filter({ hasText: 'Hello group' })).toHaveCount(1)
  await expect((await groupTopic(ben)).getByText(text, { exact: true })).toBeVisible()
  await editTopic(ben, '')
  for (const page of [ann, cat]) {
    await expect(conversationDetails(page).getByText('No topic.', { exact: true })).toBeVisible()
    await expect(messages(page)).toHaveCount(1)
  }

  // A late member sees neither earlier topic text nor ordinary chat history.
  await expect(conversationDetails(ben).getByText('No topic.', { exact: true })).toBeVisible()
  const deeName = randomUsername()
  const dee = await signUp(browser, 'Dee', deeName)
  await closeDetails(ann)
  await conversationAction(ann, 'Add people')
  await ann.getByLabel('Usernames to add').fill(deeName)
  await ann.getByRole('button', { name: 'Add', exact: true }).click()
  await openChat(dee, /Topic test/)
  const lateTopic = await groupTopic(dee)
  await expect(lateTopic.getByText('Topic not known on this device.', { exact: true })).toBeVisible()
  await lateTopic.getByRole('button', { name: 'Fetch current topic', exact: true }).click()
  await expect(lateTopic.getByText('No topic.', { exact: true })).toBeVisible()
  await expect(messages(dee)).toHaveCount(0)

  const nextTopic = 'Topic received after handoff'
  await editTopic(ann, nextTopic)
  await expect(conversationDetails(ben).getByText(nextTopic, { exact: true })).toBeVisible()
  await expect(messages(ben)).toHaveCount(1)

  await closeDetails(ann)
  const later = 'Ordinary message after handoff'
  await ann.getByRole('textbox', { name: 'Message', exact: true }).fill(later)
  await ann.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(messages(ben).filter({ hasText: later })).toHaveCount(1)
  await expect(messages(ben)).toHaveCount(2)
})
