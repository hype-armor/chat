import type { BrowserContext, Page } from '@playwright/test'
import { expect, test } from './fixtures'

type Command = 'seed' | 'observe' | 'future' | 'welcome' | 'direct' | 'removal' | 'seed-rejoin' | 'rejoin-bad' | 'rejoin-abort' | 'rejoin-ok' | 'replay-bad' | 'previous' | 'later' | 'later-commit'

test.use({ serviceWorkers: 'block' })

async function offlineFixture(page: Page, context: BrowserContext, baseURL?: string) {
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
  return { command, prohibited }
}

test('deferred group traffic stays isolated after reload and the delayed removal still commits', async ({ page, context, baseURL }) => {
  test.setTimeout(90_000)
  const { command, prohibited } = await offlineFixture(page, context, baseURL)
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

test('a verified rejoin retains history and one exact durable replay across worker restarts', async ({ page, context, baseURL }) => {
  test.setTimeout(90_000)
  const { command, prohibited } = await offlineFixture(page, context, baseURL)
  await command('seed-rejoin')
  await expect(command('rejoin-ok')).rejects.toThrow('has not verified its removal')
  expect(await command('removal')).toMatchObject({ acknowledgements: 1, active: false })
  const unchanged = { acknowledgements: 0, active: false, coreUnchanged: true, appUnchanged: true,
    oldOutbox: true, oldUpload: true, savedHistoryStatus: 'sending', groupHistory: ['saved history'] }
  expect(await command('welcome')).toMatchObject({ ...unchanged, fenced: false })
  expect(await command('rejoin-bad')).toMatchObject({ ...unchanged, fenced: false, ciphertextUnchanged: true })
  expect(await command('rejoin-abort')).toMatchObject({
    nativeAbort: { acknowledgements: 0, closes: 0, order: [], fenced: false, retry: true, coreUnchanged: true,
      appUnchanged: true, ciphertextUnchanged: true, liveCoreUnchanged: true, liveAppUnchanged: true,
      savedHistoryStatus: 'sending', groupHistory: ['saved history'] },
    active: true, acknowledgements: 1, exactAck: true, order: ['core/app/history commit', 'ack'],
    oldOutbox: false, oldUpload: false, savedHistoryStatus: 'failed', exactReplayRecord: true,
    groupHistory: ['saved history'], seenAtAck: true,
  })
  await page.reload()
  expect(await command('welcome')).toMatchObject({ active: true, acknowledgements: 1, exactAck: true, exactReplayRecord: true,
    coreUnchanged: true, appUnchanged: true, groupHistory: ['saved history'] })
  expect(await command('replay-bad')).toMatchObject({ active: true, acknowledgements: 0, coreUnchanged: true, appUnchanged: true, fenced: false })
  expect(await command('previous')).toMatchObject({ active: true, acknowledgements: 0, coreUnchanged: true, appUnchanged: true, fenced: false })
  expect(await command('future')).toMatchObject({ active: true, acknowledgements: 1, groupHistory: ['saved history', 'deferred synthetic text'] })
  expect(await command('later')).toMatchObject({ active: true, acknowledgements: 0, coreUnchanged: true, appUnchanged: true, fenced: false })
  expect(await command('direct')).toMatchObject({ active: true, acknowledgements: 1, unrelated: ['unrelated synthetic text'], fenced: false })
  expect(await command('later-commit')).toMatchObject({ active: true, acknowledgements: 1, fenced: false })
  expect(await command('later')).toMatchObject({ active: true, acknowledgements: 1, groupHistory: ['saved history', 'deferred synthetic text', 'later authenticated epoch'] })
  expect(prohibited).toEqual([])
})

test('a second default app worker cannot open the same browser storage until the first ends', async ({ page, context, baseURL }) => {
  const { prohibited } = await offlineFixture(page, context, baseURL)
  const create = (tab: Page) => tab.evaluate(async () => {
    const worker = new Worker('/src/test-fixtures/rejoin-ownership.worker.ts', { type: 'module' })
    Object.assign(window, { storageFixtureWorker: worker })
    await new Promise<void>((resolve, reject) => {
      worker.onerror = (event) => reject(new Error(event.message))
      worker.onmessage = ({ data }) => { if (data.fixtureReady) resolve() }
    })
  })
  type FixtureWindow = Window & { storageFixtureWorker?: Worker }
  type FixtureRequest = { type: 'view' } | { type: 'beginVerifiedRejoin'; conversationId: string }
  const askWorker = (tab: Page, request: FixtureRequest) => tab.evaluate(async (request) => {
    const worker = (window as FixtureWindow).storageFixtureWorker!
    return new Promise<unknown>((resolve) => {
      const receive = ({ data }: MessageEvent<{ id: number }>) => {
        if (data.id !== 7) return
        worker.removeEventListener('message', receive)
        resolve(data)
      }
      worker.addEventListener('message', receive)
      worker.postMessage({ id: 7, request })
    })
  }, request)
  await create(page)
  await expect.poll(() => askWorker(page, { type: 'view' })).toMatchObject({ body: { type: 'view', view: { phase: 'signed-out' } } })
  const second = await context.newPage()
  await second.goto('/e2e/departed-group-delivery-fixture.html')
  await create(second)
  expect(await askWorker(second, { type: 'view' })).toMatchObject({ body: { type: 'view', view: { phase: 'waiting-for-tab' } } })
  expect(await askWorker(second, { type: 'beginVerifiedRejoin', conversationId: '00'.repeat(16) })).toMatchObject({ body: { type: 'error' } })
  await page.close()
  await expect.poll(() => askWorker(second, { type: 'view' })).toMatchObject({ body: { type: 'view', view: { phase: 'signed-out' } } })
  expect(prohibited).toEqual([])
})
