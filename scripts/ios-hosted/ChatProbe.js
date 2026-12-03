// DOM-only test automation. The built web app, worker, IndexedDB and transport are unchanged.
if (location.origin !== 'https://localhost:9443' || !isSecureContext) throw new Error('test-origin')
const query = (selector) => document.querySelector(selector)
const text = (element) => element?.textContent?.trim()
const deadline = Date.now() + 30000
const wait = async (predicate, stage) => {
  const end = Math.min(deadline, Date.now() + 18000)
  do {
    const value = predicate()
    if (value) return value
    await new Promise((done) => setTimeout(done, 100))
  } while (Date.now() < end)
  throw new Error(stage)
}
const field = async (selector, value) => {
  const element = await wait(() => query(selector), 'field')
  const type = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement
  Object.getOwnPropertyDescriptor(type.prototype, 'value').set.call(element, value)
  element.dispatchEvent(new Event('input', { bubbles: true }))
}
const click = async (selector) => (await wait(() => {
  const element = query(selector)
  return element && !element.disabled && element
}, 'button')).click()
const connectedAs = (name) => wait(() =>
  text(query('[aria-label="Connection status"]')) === 'Connected' &&
  text(query('header.me .who strong')) === name, 'connected-identity')
const signUp = async (name, username) => {
  await field('#signup-username', username)
  await field('#signup-name', name)
  await click('form[aria-label="Sign up"] button[type="submit"]')
  await connectedAs(name)
}
const send = async (message) => {
  await field('form.composer textarea', message)
  await click('form.composer button[aria-label="Send"]')
}
const openChat = async (name) => {
  const button = await wait(() => Array.from(document.querySelectorAll('.conversations button'))
    .find((row) => row.querySelector('.title')?.firstChild?.textContent === name), 'chat-row')
  const request = button.closest('details.message-requests')
  if (request) request.open = true
  button.click()
  if (request) {
    const accept = await wait(() => Array.from(document.querySelectorAll('.conversation button'))
      .find((candidate) => text(candidate) === 'Accept'), 'accept-request')
    accept.click()
  }
  await wait(() => query('form.composer textarea'), 'composer')
}
const received = (message) => wait(() => Array.from(document.querySelectorAll('[data-testid="message"]'))
  .some((row) => row.textContent.includes(message)), 'received-message')

switch (step) {
  case 'signup-a': await signUp('Simulator Alice', 'aliceci.10'); break
  case 'signup-b': await signUp('Simulator Bob', 'bobci.20'); break
  case 'send-first':
    await connectedAs('Simulator Alice')
    await click('button[aria-label="New chat"]')
    const selfChat = await wait(() => Array.from(document.querySelectorAll('[role="menuitem"]'))
      .find((item) => text(item) === 'New chat'), 'menu')
    selfChat.click()
    await field('.new-chat input', 'bobci.20')
    await click('.new-chat button[type="submit"]')
    await send('Synthetic text one')
    break
  case 'reply':
    await connectedAs('Simulator Bob')
    await openChat('Simulator Alice')
    await received('Synthetic text one')
    await send('Synthetic text two')
    break
  case 'verify-reply': await received('Synthetic text two'); break
  case 'restored-a':
    await connectedAs('Simulator Alice')
    await openChat('Simulator Bob')
    await received('Synthetic text two')
    break
  case 'restored-b':
    await connectedAs('Simulator Bob')
    await openChat('Simulator Alice')
    await received('Synthetic text one')
    await send('Synthetic text three after relaunch')
    break
  case 'verify-relaunch': await received('Synthetic text three after relaunch'); break
  default: throw new Error('invalid-test-step')
}
return true
