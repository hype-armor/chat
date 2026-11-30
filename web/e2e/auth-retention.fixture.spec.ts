import { expect, test } from './fixtures'

test.skip(!process.env.E2E_UI_FIXTURES, 'requires an isolated fixture origin; never use a live deployment')

test('rejected authentication retains encrypted IndexedDB across a worker restart', async ({ page, context, baseURL }) => {
  if (!baseURL) throw new Error('The isolated fixture origin is required')
  const origin = new URL(baseURL).origin
  const prohibited: string[] = []
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== origin || url.pathname.startsWith('/v1/')) {
      prohibited.push(url.href)
      await route.abort('blockedbyclient')
    } else await route.continue()
  })
  const harness = '/e2e/auth-retention-harness.html'
  await context.route(`**${harness}`, (route) => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><html><head><meta charset="UTF-8"><title>Authentication retention fixture</title></head><body>Synthetic worker fixture</body></html>',
  }))
  await page.goto(harness)
  const result = await page.evaluate(async () => {
    const policyModule = '/src/trusted-types.ts'
    const workerModule = '/src/test-fixtures/auth-retention.worker.ts?worker&url'
    const { scriptUrl } = await import(policyModule)
    const { default: workerUrl } = await import(workerModule)
    const run = (mode: 'seed' | 'restart') => new Promise<unknown>((resolve, reject) => {
      const worker = new Worker(scriptUrl(workerUrl), { type: 'module' })
      worker.onerror = (event) => { worker.terminate(); reject(new Error(event.message || 'Fixture worker failed')) }
      worker.onmessageerror = () => { worker.terminate(); reject(new Error('Fixture response could not be cloned')) }
      worker.onmessage = ({ data }) => { worker.terminate(); resolve(data) }
      worker.postMessage({ mode })
    })
    return { rejected: await run('seed'), restarted: await run('restart') }
  })
  const retained = {
    phase: 'ready', history: ['Synthetic retained history'], tokenRetained: true,
    snapshotRetained: true, backupKeyRetained: true, file: 'synthetic sealed attachment', sent: 1, restCalls: 0,
  }
  expect(result.rejected).toEqual({ ...retained, connection: 'auth-rejected', socketClosed: true })
  expect(result.restarted).toEqual({ ...retained, connection: 'online', socketClosed: false })
  expect(prohibited).toEqual([])
})
