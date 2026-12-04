import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api, type Registered } from './api'
import { Engine } from './engine'
import { KEY_PACKAGE_LOW } from './keys'
import { SecureStore } from './storage'

vi.mock('./pkg/chat_core.js', () => ({
  default: async () => {},
  PendingClient: class {
    publicKey() { return new Uint8Array([1]) }
    intoClient() {
      return { keyPackages: () => [new Uint8Array([2])], snapshot: () => new Uint8Array([3]) }
    }
  },
  encodeQr: () => ({ size: 1, modules: [1], free() {} }),
}))

const code = 'AAAAAAAAAAAAAAAAAAAAAA'
const registration: Registered = {
  account_id: '10000000-0000-0000-0000-000000000001', device_id: '20000000-0000-0000-0000-000000000002',
  token: 'token', username: 'a.01',
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function worker(mockRegister = true, mockConnection = true) {
  const emit = vi.fn()
  const engine = new Engine(emit)
  const register = vi.fn(async () => {})
  if (mockRegister) engine['register'] = register
  const connect = vi.fn()
  if (mockConnection) engine['connect'] = connect
  const putBatch = vi.fn<Engine['store']['putBatch']>().mockResolvedValue(undefined)
  engine['store'] = {
    putBatch, putJson: vi.fn(async () => {}), getJson: async () => undefined, getBytes: async () => undefined,
  } as unknown as Engine['store']
  const complete = deferred<Registered>()
  const cancel = deferred<'completed' | 'cancelled' | 'unknown'>()
  const poll = vi.spyOn(api, 'linkComplete').mockReturnValue(complete.promise)
  const cancelRequest = vi.spyOn(api, 'linkCancel').mockReturnValue(cancel.promise)
  return { engine, emit, register, complete, cancel, poll, cancelRequest, connect, putBatch }
}

async function linkedWithKeyWarning() {
  const setup = worker(false)
  const upload = vi.spyOn(api, 'uploadKeyPackages').mockRejectedValueOnce(new Error('upload failed')).mockResolvedValue(undefined)
  await setup.engine.startLink()
  await vi.advanceTimersByTimeAsync(2_000)
  setup.complete.resolve(registration)
  await vi.advanceTimersByTimeAsync(0)
  return { ...setup, upload }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(api, 'linkStart').mockResolvedValue({ code })
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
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
    const leave = engine.leaveLink()
    complete.resolve(registration)
    await expect(leave).resolves.toBe(false)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(register).toHaveBeenCalledExactlyOnceWith(registration, '', undefined, expect.any(Object))
    expect(poll).toHaveBeenCalledOnce()
    await expect(engine.cancelLink()).resolves.toBe('completed')
  })

  it('discloses a late commit in the signed-in view even when the cancel reply is lost', async () => {
    const { engine, emit, register, complete, cancel } = worker()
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

  it('waits for the local completion request before leaving a committed link with a lost token', async () => {
    const { engine, register, complete, cancel } = worker()
    await engine.startLink()
    await vi.advanceTimersByTimeAsync(2_000)
    const result = engine.cancelLink()
    cancel.resolve('completed')
    await expect(result).resolves.toBe('completed')
    const left = vi.fn()
    const leave = engine.leaveLink().then(left)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(left).not.toHaveBeenCalled()
    await expect(engine.startLink()).rejects.toThrow('current device link')
    complete.reject(new TypeError('completion reply lost'))
    await leave
    expect(left).toHaveBeenCalledWith(true)
    expect(register).not.toHaveBeenCalled()
    expect(engine.view()).toMatchObject({ phase: 'signed-out', notice: expect.stringContaining('Leaving did not cancel') })
    expect(engine['pending']).toBeUndefined()
    await expect(engine.startLink()).resolves.toMatchObject({ code })
  })

  it('exposes unknown after a lost completion reply and a later 404, without auto-cancelling', async () => {
    const { engine, poll, complete, cancelRequest, register } = worker()
    await engine.startLink()
    await vi.advanceTimersByTimeAsync(2_000)
    poll.mockRejectedValueOnce(new ApiError(404, 'link code not found'))
    complete.reject(new TypeError('completion reply lost'))
    await vi.advanceTimersByTimeAsync(6_000)
    expect(poll).toHaveBeenCalledTimes(2)
    expect(engine.view()).toMatchObject({ phase: 'signed-out', linkOutcomeUnknown: true })
    expect(cancelRequest).not.toHaveBeenCalled()
    await expect(engine.leaveLink()).resolves.toBe(true)
    expect(engine.view()).toMatchObject({ phase: 'signed-out', notice: expect.stringContaining('outcome is unknown') })
    expect(engine.view()).not.toHaveProperty('linkOutcomeUnknown')
    expect(register).not.toHaveBeenCalled()
    expect(cancelRequest).not.toHaveBeenCalled()
  })

  it('checks a missing offer only on request and clears unknown after confirmed cancellation', async () => {
    const { engine, complete, cancel, cancelRequest } = worker()
    await engine.startLink()
    await vi.advanceTimersByTimeAsync(2_000)
    complete.reject(new ApiError(404, 'link code not found'))
    await vi.advanceTimersByTimeAsync(0)
    expect(engine.view()).toHaveProperty('linkOutcomeUnknown', true)
    const check = engine.cancelLink()
    expect(cancelRequest).toHaveBeenCalledOnce()
    cancel.resolve('cancelled')
    await expect(check).resolves.toBe('cancelled')
    expect(engine.view()).not.toHaveProperty('linkOutcomeUnknown')
  })

  it('reports an unknown relay outcome when polling reaches the local deadline', async () => {
    const { engine, poll, cancelRequest } = worker()
    poll.mockRejectedValue(new ApiError(409, 'not yet approved'))
    await engine.startLink()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(engine.view()).toMatchObject({ phase: 'signed-out', linkOutcomeUnknown: true })
    expect(cancelRequest).not.toHaveBeenCalled()
    await expect(engine.leaveLink()).resolves.toBe(true)
  })

  it('can leave an expired link with no outcome record without asserting cancellation', async () => {
    const { engine, cancel } = worker()
    await engine.startLink()
    const result = engine.cancelLink()
    cancel.resolve('unknown')
    await expect(result).resolves.toBe('checking')
    await expect(engine.leaveLink()).resolves.toBe(true)
    expect(engine.view()).toMatchObject({ phase: 'signed-out', notice: expect.stringContaining('The link outcome is unknown') })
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

  it('reports persistence failure after assigning the account, then retries the same identity', async () => {
    const { engine, complete, connect, emit, poll, putBatch } = worker(false)
    const upload = vi.spyOn(api, 'uploadKeyPackages').mockResolvedValue(undefined)
    putBatch.mockRejectedValueOnce(new Error('storage unavailable'))
    await engine.startLink()
    await vi.advanceTimersByTimeAsync(2_000)
    complete.resolve(registration)
    await vi.advanceTimersByTimeAsync(0)
    expect(engine['account']?.deviceId).toBe(registration.device_id)
    expect(emit).toHaveBeenCalledWith({ type: 'view', view: expect.objectContaining({ phase: 'signed-out', linkSetupError: 'retryable' }) })
    expect(connect).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
    await engine.retryLinkSetup()
    expect(poll).toHaveBeenCalledOnce()
    const [first, retry] = putBatch.mock.calls.map(([entries]) => entries)
    expect(retry).toEqual(first)
    expect(retry.map(([name]) => name)).toEqual(['core', 'app', 'account'])
    expect(upload).toHaveBeenCalledOnce()
    expect(connect).toHaveBeenCalledOnce()
    expect(engine.view().phase).toBe('ready')
  })

  it('does not activate an unsaved link on network changes or block a later sign-up', async () => {
    const { engine, complete, putBatch } = worker(false, false)
    vi.spyOn(SecureStore, 'open').mockResolvedValue(engine['store'])
    const refresh = vi.spyOn(api, 'currentAccount').mockResolvedValue({ account_id: registration.account_id, username: 'renamed.01' })
    const upload = vi.spyOn(api, 'uploadKeyPackages').mockResolvedValue(undefined)
    const browser = Object.assign(new EventTarget(), { location: { href: 'https://link-fixture.invalid/' } })
    const sockets: object[] = []
    vi.stubGlobal('self', browser)
    vi.stubGlobal('WebSocket', class { constructor() { sockets.push(this) } })
    const saved = deferred<void>()
    putBatch.mockReturnValueOnce(saved.promise)
    await engine.start()
    await engine.startLink()
    await vi.advanceTimersByTimeAsync(2_000)
    complete.resolve(registration)
    await vi.advanceTimersByTimeAsync(0)
    expect(putBatch).toHaveBeenCalledOnce()
    expect(engine['account']?.deviceId).toBe(registration.device_id)

    async function expectInactiveAfterOnline() {
      browser.dispatchEvent(new Event('online'))
      // Direct callers must also respect the activation fence.
      engine['connect']()
      engine['syncUsername']()
      await vi.advanceTimersByTimeAsync(0)
      expect(sockets).toHaveLength(0)
      expect(engine['ws']).toBeUndefined()
      expect(refresh).not.toHaveBeenCalled()
      expect(upload).not.toHaveBeenCalled()
    }
    await expectInactiveAfterOnline()
    saved.reject(new Error('storage unavailable'))
    await vi.advanceTimersByTimeAsync(0)
    expect(engine.view()).toMatchObject({ phase: 'signed-out', linkSetupError: 'retryable' })
    await expectInactiveAfterOnline()

    await expect(engine.leaveLink()).resolves.toBe(true)
    const later = { ...registration, account_id: '30000000-0000-0000-0000-000000000003', token: 'later', username: 'later.01' }
    vi.spyOn(api, 'register').mockResolvedValue(later)
    await engine.signUp(later.username, 'Later')
    expect(sockets).toHaveLength(1)
    expect(engine['ws']).toBe(sockets[0])
    expect(upload).toHaveBeenCalledExactlyOnceWith(later.token, ['Ag=='])
    expect(engine.view()).toMatchObject({ phase: 'ready', me: { username: later.username }, connection: 'connecting' })
  })

  it('keeps a durable linked session and publishes a warning if key upload fails', async () => {
    const { engine, connect, emit, putBatch } = await linkedWithKeyWarning()
    expect(putBatch).toHaveBeenCalledOnce()
    expect(connect).toHaveBeenCalledOnce()
    expect(emit).toHaveBeenCalledWith({ type: 'view', view: expect.objectContaining({
      phase: 'ready', alerts: [expect.objectContaining({ text: expect.stringContaining('Key upload was not confirmed'), dismissible: false })],
    }) })
    await expect(engine.cancelLink()).resolves.toBe('completed')
    await expect(engine.leaveLink()).resolves.toBe(false)
  })

  it('does not let manual dismissal clear the key warning or write a new snapshot', async () => {
    const { engine, putBatch } = await linkedWithKeyWarning()
    const writes = putBatch.mock.calls.length
    await engine.dismissAlert('link-key-packages')
    expect(putBatch).toHaveBeenCalledTimes(writes)
    expect(engine.view()).toMatchObject({ phase: 'ready', alerts: [{ id: 'link-key-packages', dismissible: false }] })
  })

  it.each(['confirmed count', 'successful upload'] as const)('clears and saves the key warning after a %s', async (confirmation) => {
    const { engine, emit, upload, putBatch } = await linkedWithKeyWarning()
    engine['state'].alerts.push({ id: 'unrelated', text: 'Unrelated alert' })
    const count = vi.spyOn(api, 'keyCount').mockResolvedValue({ available: KEY_PACKAGE_LOW })
    upload.mockClear()
    emit.mockClear()
    await engine['replenishKeyPackages'](confirmation === 'confirmed count' ? undefined : 0)
    if (confirmation === 'confirmed count') {
      expect(count).toHaveBeenCalledWith(registration.token)
      expect(upload).not.toHaveBeenCalled()
    } else {
      expect(upload).toHaveBeenCalledExactlyOnceWith(registration.token, ['Ag=='])
    }
    const alerts = [{ id: 'unrelated', text: 'Unrelated alert' }]
    expect(engine['state'].alerts).toEqual(alerts)
    const stored = putBatch.mock.lastCall?.[0].find(([name]) => name === 'app')?.[1]
    expect(JSON.parse(new TextDecoder().decode(stored)).alerts).toEqual(alerts)
    expect(emit).toHaveBeenCalledWith({ type: 'view', view: expect.objectContaining({ phase: 'ready', alerts }) })
  })

  it('retries a failed save of the key warning removal without hiding it early', async () => {
    const { engine, emit, upload, putBatch } = await linkedWithKeyWarning()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const warning = expect.objectContaining({ id: 'link-key-packages' })
    let durableAlerts: unknown[] = []
    putBatch.mockImplementation(async (entries) => {
      const app = entries.find(([name]) => name === 'app')?.[1]
      durableAlerts = JSON.parse(new TextDecoder().decode(app)).alerts
    })
    // Simulate a reloadable snapshot that already contains the warning.
    await engine['persist']()
    expect(durableAlerts).toContainEqual(warning)
    const entered = deferred<void>()
    const write = deferred<void>()
    putBatch.mockImplementationOnce(() => { entered.resolve(); return write.promise })
    emit.mockClear()
    upload.mockClear()

    const clearing = engine['replenishKeyPackages'](KEY_PACKAGE_LOW)
    await entered.promise
    expect(engine.view()).toMatchObject({ phase: 'ready', alerts: [warning] })
    write.reject(new Error('storage unavailable'))
    await clearing
    expect(durableAlerts).toContainEqual(warning)
    expect(engine.view()).toMatchObject({ phase: 'ready', alerts: [warning] })
    expect(emit).not.toHaveBeenCalled()

    await engine['replenishKeyPackages'](KEY_PACKAGE_LOW)
    expect(upload).not.toHaveBeenCalled()
    expect(durableAlerts).toEqual([])
    expect(emit).toHaveBeenCalledWith({ type: 'view', view: expect.objectContaining({ phase: 'ready', alerts: [] }) })
  })

  it('keeps the key warning after a failed retry or a reply from a stale socket', async () => {
    const { engine, upload } = await linkedWithKeyWarning()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    upload.mockRejectedValueOnce(new Error('retry failed'))
    await engine['replenishKeyPackages'](0)
    expect(engine['state'].alerts).toContainEqual(expect.objectContaining({ id: 'link-key-packages' }))

    const reply = deferred<void>()
    const started = deferred<void>()
    upload.mockImplementationOnce(() => { started.resolve(); return reply.promise })
    let current = true
    const replenishing = engine['replenishKeyPackages'](0, () => current)
    await started.promise
    current = false
    reply.resolve()
    await replenishing
    expect(engine['state'].alerts).toContainEqual(expect.objectContaining({ id: 'link-key-packages' }))
  })
})
