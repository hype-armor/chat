import { expect, test } from './fixtures'

type Command = 'seed' | 'observe' | 'future' | 'welcome' | 'direct' | 'removal'

test.use({ serviceWorkers: 'block' })

test('deferred group traffic stays isolated after reload and the delayed removal still commits', async ({ page, context, baseURL }) => {
  test.setTimeout(90_000)
  if (!baseURL) throw new Error('No isolated fixture origin')
  const origin = new URL(baseURL).origin
  const fixturePath = '/e2e/departed-group-delivery-fixture.html'
  const prohibited: string[] = []
  await context.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin || url.pathname === '/v1' || url.pathname.startsWith('/v1/')) {
      prohibited.push(url.origin + url.pathname)
      await route.abort('blockedbyclient')
    } else if (url.pathname === fixturePath && route.request().isNavigationRequest()) {
      // Use the Vite origin for its source modules without loading its live-reload client.
      await route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Isolated delivery fixture</title>' })
    } else await route.continue()
  })
  await context.routeWebSocket('**/*', async socket => {
    const url = new URL(socket.url())
    prohibited.push(url.origin + url.pathname)
    await socket.close()
  })
  await page.goto(fixturePath)

  // Each command restores a fresh Engine from the same encrypted IndexedDB.
  const command = (name: Command) => page.evaluate(async name => {
    const worker = new Worker('/src/test-fixtures/departed-group-delivery.worker.ts', { type: 'module' })
    try {
      return await new Promise<unknown>((resolve, reject) => {
        worker.onerror = event => reject(new Error(event.message))
        worker.onmessageerror = () => reject(new Error('Synthetic fixture could not return an observation'))
        worker.onmessage = event => event.data.error ? reject(new Error(event.data.error)) : resolve(event.data.result)
        worker.postMessage(name)
      })
    } finally { worker.terminate() }
  }, name)

  await command('seed')
  const deferred = {
    acknowledgements: 0, closes: 0, events: [], order: [], fenced: false,
    status: 'left', coreUnchanged: true, appUnchanged: true, ciphertextUnchanged: true,
    liveCoreUnchanged: true, liveAppUnchanged: true, deferredSeen: false, noGroupHistory: true,
  }
  const deferredPackets = ['future', 'welcome'] as const
  for (const packet of deferredPackets) expect(await command(packet)).toMatchObject({ ...deferred, active: true })
  await page.reload()
  for (const packet of deferredPackets) expect(await command(packet)).toMatchObject({ ...deferred, active: true })

  const accepted = {
    acknowledgements: 1, exactAck: true, ackReadback: true,
    deferredSeen: false, fenced: false, closes: 0, unrelated: ['unrelated synthetic text'], seenAtAck: true,
  }
  expect(await command('direct')).toMatchObject({ ...accepted, active: true, order: ['history commit', 'core/app commit', 'ack'] })
  expect(await command('removal')).toMatchObject({ ...accepted, active: false, status: 'left', order: ['core/app commit', 'ack'] })
  await page.reload()
  const inactive = { ...deferred, active: false, unrelated: ['unrelated synthetic text'] }
  expect(await command('observe')).toMatchObject(inactive)
  for (const packet of deferredPackets) expect(await command(packet)).toMatchObject(inactive)
  expect(prohibited).toEqual([])
})
