import { afterEach, expect, it, vi } from 'vitest'
import { acceptCredential, rejectCredential } from './api'

const fixture = vi.hoisted(() => ({ header: vi.fn() }))
vi.mock('pmtiles', () => ({ PMTiles: class { getHeader = fixture.header } }))
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('does not reuse an old map discovery after rejection and recovery', async () => {
  vi.stubGlobal('self', { location: { href: 'https://fixture.invalid/' } })
  let failOld!: (error: Error) => void, started!: () => void
  const entered = new Promise<void>((resolve) => { started = resolve })
  fixture.header.mockImplementationOnce(() => { started(); return new Promise((_resolve, reject) => { failOld = reject }) })
  fixture.header.mockRejectedValueOnce(new Error('no archive'))
  const fetch = vi.fn(async (_url: RequestInfo | URL) => new Response(JSON.stringify({ on_demand: true, max_zoom: 15 })))
  vi.stubGlobal('fetch', fetch)
  const { mapInfo, prepareArea } = await import('./maps')
  const token = 'synthetic-map-token'
  const old = mapInfo(token)
  await entered
  rejectCredential(token)
  acceptCredential(token)
  const fresh = mapInfo(token)
  await expect(fresh).resolves.toEqual({ available: true, minZoom: 0, maxZoom: 15 })
  failOld(new Error('old archive probe failed'))
  await expect(old).resolves.toEqual({ available: false })
  expect(fetch).toHaveBeenCalledOnce()
  // A tokenless attempt must not suppress a later authenticated prefetch.
  prepareArea(1, 1, undefined)
  prepareArea(1, 1, token)
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  expect(String(fetch.mock.calls[1][0])).toContain('/v1/tiles/10/')
})
