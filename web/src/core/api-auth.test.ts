import { afterEach, describe, expect, it, vi } from 'vitest'
import { acceptCredential, api, CredentialRejectedError, rejectCredential } from './api'

const token = 'synthetic-http-token'
afterEach(() => { acceptCredential(token); vi.unstubAllGlobals(); vi.useRealTimers() })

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

  it('blocks an already cancelled backup setup without making a request', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const caller = new AbortController()
    const error = new DOMException('Setup ended', 'AbortError')
    caller.abort(error)
    await expect(api.createBackupKey(token, 'synthetic-verifier', caller.signal)).rejects.toBe(error)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['caller cancellation', 'credential rejection'] as const)('discards an interrupted first backup acknowledgement: %s', async (cause) => {
    let finish!: (response: Response) => void
    const fetch = vi.fn((_path: string, _init?: RequestInit) => new Promise<Response>((resolve) => { finish = resolve }))
    vi.stubGlobal('fetch', fetch)
    const caller = new AbortController()
    const pending = api.uploadFirstBackup(token, 'synthetic-verifier', new Uint8Array([1]), caller.signal)
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/v1/backup/first', expect.objectContaining({ method: 'PUT', redirect: 'error' }))
    const reason = new DOMException('Setup ended', 'AbortError')
    if (cause === 'credential rejection') {
      rejectCredential(token)
      acceptCredential(token)
    } else caller.abort(reason)
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true)
    finish(new Response(null, { status: 204 }))
    if (cause === 'credential rejection') await expect(pending).rejects.toBeInstanceOf(CredentialRejectedError)
    else await expect(pending).rejects.toBe(reason)
  })

  it('keeps the timed key-package upload timeout through body consumption', async () => {
    vi.useFakeTimers()
    let finish!: (text: string) => void
    const text = vi.fn(() => new Promise<string>((resolve) => { finish = resolve }))
    const fetch = vi.fn(async (_path: string, _init?: RequestInit) => ({ ok: true, status: 204, text }) as unknown as Response)
    vi.stubGlobal('fetch', fetch)
    const pending = api.uploadKeyPackages(token, ['synthetic-key-package'], 20)
    await Promise.resolve()
    expect(text).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(20)
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true)
    finish('')
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })
})
