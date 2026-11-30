import { afterEach, describe, expect, it, vi } from 'vitest'
import { acceptCredential, api, rejectCredential } from './api'

const token = 'synthetic-http-token'
afterEach(() => { acceptCredential(token); vi.unstubAllGlobals() })

describe('rejected credential request fence', () => {
  it('rejects a late response body even after authentication recovers', async () => {
    let finish!: (body: unknown) => void
    const json = vi.fn(() => new Promise((resolve) => { finish = resolve }))
    const fetch = vi.fn(async (_path: string, _init?: RequestInit) => ({ ok: true, status: 200, json }) as unknown as Response)
    vi.stubGlobal('fetch', fetch)
    const pending = api.currentAccount(token)
    await vi.waitFor(() => expect(json).toHaveBeenCalledOnce())
    rejectCredential(token)
    acceptCredential(token)
    finish({ account_id: 'synthetic', username: 'late.01' })
    await expect(pending).rejects.toThrow('Retry sign-in')
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true)
  })
})
