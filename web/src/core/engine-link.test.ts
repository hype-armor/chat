import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api, type Registered } from './api'
import { Engine } from './engine'

vi.mock('./pkg/chat_core.js', () => ({
  PendingClient: class { publicKey() { return new Uint8Array([1]) } },
  encodeQr: () => ({ size: 1, modules: [1], free() {} }),
}))

const code = 'AAAAAAAAAAAAAAAAAAAAAA'
const registration: Registered = { account_id: 'account', device_id: 'device', token: 'token', username: 'a.01' }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function worker() {
  const emit = vi.fn()
  const engine = new Engine(emit)
  const register = vi.fn(async () => {})
  engine['register'] = register
  const complete = deferred<Registered>()
  const cancel = deferred<'completed' | 'cancelled' | 'unknown'>()
  const poll = vi.spyOn(api, 'linkComplete').mockReturnValue(complete.promise)
  const cancelRequest = vi.spyOn(api, 'linkCancel').mockReturnValue(cancel.promise)
  return { engine, emit, register, complete, cancel, poll, cancelRequest }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(api, 'linkStart').mockResolvedValue({ code })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('device link cancellation', () => {
  it('does not start polling when Cancel wins while the code is being created', async () => {
    const { engine, poll, cancelRequest } = worker()
    const start = deferred<{ code: string }>()
    vi.mocked(api.linkStart).mockReturnValueOnce(start.promise)
    const old = engine.startLink()
    const cancelled = expect(old).rejects.toThrow('Device link cancelled')
    await expect(engine.cancelLink()).resolves.toBe('cancelled')
    start.resolve({ code })
    await cancelled
    await vi.advanceTimersByTimeAsync(4_000)
    expect(poll).not.toHaveBeenCalled()
    expect(cancelRequest).not.toHaveBeenCalled()
  })

  it('cancels before the relay commits an in-flight completion', async () => {
    const { engine, register, complete, cancel, poll, cancelRequest } = worker()
    await engine.startLink()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(poll).toHaveBeenCalledOnce()
    const outcome = engine.cancelLink()
    expect(cancelRequest).toHaveBeenCalledWith(code)
    await expect(engine.startLink()).rejects.toThrow('current device link')
    await expect(engine.signUp('other.01', 'Other')).rejects.toThrow('current device link')
    cancel.resolve('cancelled')
    await expect(outcome).resolves.toBe('cancelled')
    complete.reject(new ApiError(404, 'cancelled link code'))
    await vi.advanceTimersByTimeAsync(4_000)
    expect(register).not.toHaveBeenCalled()
    expect(poll).toHaveBeenCalledOnce()
  })

  it('reports completion while the commit reply is delayed and registers it exactly once', async () => {
    const { engine, register, complete, cancel, poll } = worker()
    await engine.startLink()
    await vi.advanceTimersByTimeAsync(2_000)
    const outcome = engine.cancelLink()
    cancel.resolve('completed')
    await expect(outcome).resolves.toBe('completed')
    expect(register).not.toHaveBeenCalled()
    complete.resolve(registration)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(register).toHaveBeenCalledExactlyOnceWith(registration, '')
    expect(poll).toHaveBeenCalledOnce()
    await expect(engine.cancelLink()).resolves.toBe('completed')
  })

  it('discloses a late commit in the signed-in view even when the cancel reply is lost', async () => {
    const { engine, emit, register, complete, cancel } = worker()
    engine['store'] = {} as Engine['store']
    register.mockImplementation(async () => {
      engine['account'] = {
        accountId: '10000000-0000-0000-0000-000000000001', deviceId: '20000000-0000-0000-0000-000000000002',
        token: registration.token, username: registration.username, displayName: '',
      }
    })
    await engine.startLink()
    await vi.advanceTimersByTimeAsync(2_000)
    const outcome = engine.cancelLink()
    cancel.reject(new TypeError('cancellation connection lost'))
    await expect(outcome).resolves.toBe('checking')
    complete.resolve(registration)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      type: 'view', view: expect.objectContaining({
        phase: 'ready', alerts: [expect.objectContaining({ text: expect.stringContaining('finished linking before cancellation') })],
      }),
    }))
  })

  it('does not confirm cancellation of a published code without a relay reply', async () => {
    const { engine, cancel, cancelRequest, poll } = worker()
    await engine.startLink()
    const outcome = engine.cancelLink()
    cancel.reject(new TypeError('cancellation connection lost'))
    await expect(outcome).resolves.toBe('checking')
    await vi.advanceTimersByTimeAsync(4_000)
    expect(poll).not.toHaveBeenCalled()
    cancelRequest.mockResolvedValueOnce('cancelled')
    await expect(engine.cancelLink()).resolves.toBe('cancelled')
  })

  it('keeps checking after lost replies, then discloses a committed relay-only link', async () => {
    const { engine, register, complete, cancel, poll, cancelRequest } = worker()
    await engine.startLink()
    await vi.advanceTimersByTimeAsync(2_000)
    const outcome = engine.cancelLink()
    complete.reject(new TypeError('completion connection lost'))
    cancel.reject(new TypeError('cancellation connection lost'))
    await expect(outcome).resolves.toBe('checking')
    await expect(engine.restore('other.01', 'key')).rejects.toThrow('current device link')
    await vi.advanceTimersByTimeAsync(4_000)
    expect(poll).toHaveBeenCalledOnce()
    cancelRequest.mockResolvedValueOnce('unknown')
    await expect(engine.cancelLink()).resolves.toBe('checking')
    cancelRequest.mockResolvedValueOnce('completed')
    await expect(engine.cancelLink()).resolves.toBe('completed')
    expect(register).not.toHaveBeenCalled()
  })
})
