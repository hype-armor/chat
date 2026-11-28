import { expect, test } from './fixtures'

test('the opt-in app waits for its same-context tab and starts only after handoff', async ({ page, context, baseURL }) => {
  if (!baseURL) throw new Error('An isolated fixture origin is required')
  const origin = new URL(baseURL)
  const unexpected: string[] = []
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin === origin.origin && !url.pathname.startsWith('/v1/')) return route.continue()
    unexpected.push(url.href)
    return route.abort()
  })
  await context.routeWebSocket('**/*', (socket) => {
    const url = new URL(socket.url())
    // Vite's development channel is permitted; relay and external sockets are not.
    if (url.host === origin.host && url.pathname === '/') {
      socket.connectToServer()
      return
    }
    unexpected.push(url.href)
    void socket.close()
  })
  const signUp = { name: 'Sign up', exact: true }
  await page.goto('/')
  await expect(page.getByRole('button', signUp)).toBeVisible()

  const waiting = await context.newPage()
  await waiting.goto('/#diagnostics')
  await expect(waiting.getByRole('status')).toHaveText('Another Chat tab is open. Close it to continue here.')
  await expect(waiting.getByRole('button', signUp)).toBeHidden()
  await expect.poll(() => waiting.evaluate(async () => {
    const { held, pending } = await navigator.locks.query()
    const owners = (held ?? []).filter((lock) => lock.name === 'chat:storage-owner')
    const waiters = (pending ?? []).filter((lock) => lock.name === 'chat:storage-owner')
    return { held: owners.map((lock) => lock.mode), pending: waiters.map((lock) => lock.mode) }
  })).toEqual({ held: ['exclusive'], pending: ['exclusive'] })

  await page.close()
  await expect(waiting.getByRole('button', { name: '← Back', exact: true })).toBeVisible()
  await waiting.getByRole('button', { name: '← Back', exact: true }).click()
  await expect(waiting.getByRole('button', signUp)).toBeVisible()
  await expect(waiting.getByRole('status').filter({ hasText: 'Another Chat tab is open.' })).toBeHidden()
  await waiting.reload()
  await expect(waiting.getByRole('button', signUp)).toBeVisible()
  expect(unexpected).toEqual([])
})
