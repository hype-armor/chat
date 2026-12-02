/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Engine } from './engine'
import { initSync } from './pkg/chat_core.js'

beforeAll(() => initSync({ module: readFileSync(new URL('./pkg/chat_core_bg.wasm', import.meta.url)) }))

class Socket {
  static OPEN = 1
  static instances: Socket[] = []
  readyState = Socket.OPEN
  binaryType = ''
  onopen?: () => void
  onmessage?: (event: { data: ArrayBuffer }) => void
  onclose?: () => void
  send = vi.fn()
  close = vi.fn(() => { this.readyState = 3; this.onclose?.() })
  constructor(_url: URL) { Socket.instances.push(this) }
}
const account = (id: string) => ({ accountId: id.repeat(16), deviceId: '22'.repeat(16), username: id, displayName: id, token: 'synthetic-' + id })
function setup() {
  const engine = new Engine(() => {})
  engine['account'] = account('11')
  engine['core'] = { snapshot: () => new Uint8Array([1]) } as unknown as NonNullable<Engine['core']>
  engine['store'] = { getJson: async () => undefined, putJson: vi.fn(async () => {}), putBytes: vi.fn(async () => {}), putBatch: vi.fn(async () => {}), clear: vi.fn(async () => {}) } as unknown as Engine['store']
  engine['replenishKeyPackages'] = vi.fn(async () => {})
  engine['resolvePendingCommit'] = vi.fn(async () => {})
  engine['commitDepartures'] = vi.fn()
  engine['scheduleSync'] = vi.fn()
  engine['resumeTransfers'] = vi.fn()
  return engine
}
function replacement(engine: Engine) {
  engine['draftEpoch']++
  engine['endingSession'] = false
  engine['account'] = account('99')
  engine['core'] = { snapshot: () => new Uint8Array([9]) } as unknown as NonNullable<Engine['core']>
  engine['connect']()
  return Socket.instances.at(-1)!
}
const emit = (socket: Socket, bytes: number[]) => socket.onmessage?.({ data: new Uint8Array(bytes).buffer })
const AUTH = [0x32, 0] // ServerFrame.auth_result, empty AuthResult.
const REVOKED = [0x2a, 3, 8, 0x91, 3] // ServerFrame.error, Error.code = 401.

beforeEach(() => {
  vi.useFakeTimers()
  Socket.instances = []
  vi.stubGlobal('WebSocket', Socket)
  vi.stubGlobal('self', { location: { href: 'https://socket-fixture.invalid/' } })
})
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('socket and account session isolation', () => {
  it('does not stage a second removal after an earlier reply is lost', async () => {
    const engine = setup()
    engine['connection'] = 'online'
    const member = 'aa'.repeat(16)
    const first = '44'.repeat(16)
    const second = '55'.repeat(16)
    engine['requireAdmin'] = vi.fn(() => ({ peers: [member] })) as unknown as Engine['requireAdmin']
    const removeMembers = vi.fn(() => ({ commitHash: new Uint8Array([1]), commit: new Uint8Array([2]) }))
    engine['core'] = { removeMembers } as unknown as NonNullable<Engine['core']>
    engine['recipients'] = vi.fn(() => [])
    engine['withoutAccounts'] = vi.fn(() => [])
    let release!: () => void
    const barrier = new Promise<void>((resolve) => { release = resolve })
    engine['flushOutbox'] = vi.fn(async () => { await barrier })
    engine['sendCommit'] = vi.fn(async (pending) => {
      engine['state'].pendingCommit = pending
      return 'lost' as const
    })
    const one = engine.removeMember(first, member)
    const two = engine.removeMember(second, member)
    const oneResult = expect(one).rejects.toThrow('Connection lost')
    const twoResult = expect(two).rejects.toThrow('Still finishing an earlier group change')
    release()
    await Promise.all([oneResult, twoResult])
    expect(removeMembers).toHaveBeenCalledOnce()
    expect(engine['sendCommit']).toHaveBeenCalledOnce()
    expect(engine['state'].pendingCommit?.conversationId).toBe(first)
  })

  it('does not stage a removal when the session ends during its flush', async () => {
    const engine = setup()
    engine['connection'] = 'online'
    const member = 'aa'.repeat(16)
    engine['requireAdmin'] = vi.fn(() => ({ peers: [member] })) as unknown as Engine['requireAdmin']
    const removeMembers = vi.fn()
    engine['core'] = { removeMembers } as unknown as NonNullable<Engine['core']>
    let release!: () => void
    let entered!: () => void
    const barrier = new Promise<void>((resolve) => { release = resolve })
    const flushing = new Promise<void>((resolve) => { entered = resolve })
    engine['flushOutbox'] = vi.fn(async () => { entered(); await barrier })
    const removal = engine.removeMember('44'.repeat(16), member)
    const rejected = expect(removal).rejects.toThrow('The account session ended')
    await flushing
    engine['endingSession'] = true
    release()
    await rejected
    expect(removeMembers).not.toHaveBeenCalled()
  })

  it('checks current group authorization again before staging a removal', async () => {
    const engine = setup()
    engine['connection'] = 'online'
    const member = 'aa'.repeat(16)
    engine['requireAdmin'] = vi.fn()
      .mockReturnValueOnce({ peers: [member] })
      .mockImplementationOnce(() => { throw new Error('Only group admins can do that') })
    const removeMembers = vi.fn()
    engine['core'] = { removeMembers } as unknown as NonNullable<Engine['core']>
    engine['flushOutbox'] = vi.fn(async () => {})
    await expect(engine.removeMember('44'.repeat(16), member)).rejects.toThrow('Only group admins')
    expect(removeMembers).not.toHaveBeenCalled()
  })

  it('preserves the account on an authentication timeout and retries the socket', async () => {
    const engine = setup()
    engine['connect']()
    const socket = Socket.instances[0]
    socket.onopen?.()
    // The server sends request ID 0 for its authentication deadline, not a token refusal.
    emit(socket, REVOKED)
    await engine['lock']
    expect(engine['account']?.token).toBe('synthetic-11')
    expect(engine['store'].clear).not.toHaveBeenCalled()
    socket.onclose?.()
    await vi.advanceTimersByTimeAsync(1000)
    expect(Socket.instances).toHaveLength(2)
    expect(engine['connection']).toBe('connecting')
    Socket.instances[1].onopen?.()
    emit(Socket.instances[1], AUTH)
    expect(engine['connection']).toBe('online')
    expect(engine['account']?.token).toBe('synthetic-11')
  })

  it('still signs out when the authentication request itself is rejected', async () => {
    const engine = setup()
    engine['requestId'] = () => 17
    engine['connect']()
    const socket = Socket.instances[0]
    socket.onopen?.()
    // ServerFrame.request_id = 17; error.code = 401.
    emit(socket, [0x08, 17, ...REVOKED])
    await engine['lock']
    expect(engine['account']).toBeUndefined()
    expect(engine['store'].clear).toHaveBeenCalledOnce()
  })

  it('resolves old waiters at sign-out without waiting for onclose or the request timeout', async () => {
    const engine = setup()
    engine['connect']()
    const old = Socket.instances[0]
    const pending = engine['request'](() => new Uint8Array([1]))
    expect(engine['waiters'].size).toBe(1)
    const reset = engine['signOut']('Reset')
    await expect(pending).resolves.toBeUndefined()
    await reset
    expect(engine['waiters'].size).toBe(0)
    expect(old.close).toHaveBeenCalledOnce()
    expect(engine['connection']).toBe('offline')
  })

  it('unblocks a lock-held flush immediately when sign-out starts', async () => {
    const engine = setup()
    engine['connect']()
    engine['connection'] = 'online'
    engine['state'].outbox.push({ messageId: '33'.repeat(16), conversationId: '44'.repeat(16), envelope: '', recipients: [] })
    let started!: () => void
    const waiting = new Promise<void>((resolve) => { started = resolve })
    const request = engine['request'].bind(engine)
    engine['request'] = (encode) => { const pending = request(encode); started(); return pending }
    const sending = engine['exclusive'](() => engine['flushOutbox'](true))
    await waiting
    const reset = engine['signOut']('Reset')
    await sending
    await reset
    expect(engine['flushing']).toBe(false)
    expect(engine['state'].outbox).toEqual([])
    expect(engine['waiters'].size).toBe(0)
  })

  it('ignores old open/auth/revocation/close callbacks and preserves replacement waiters', async () => {
    const engine = setup()
    engine['connect']()
    const old = Socket.instances[0]
    await engine['signOut']('Reset')
    const current = replacement(engine)
    const seen = vi.fn<Engine['onFrame']>()
    engine['onFrame'] = seen
    const pending = engine['request'](() => new Uint8Array([1]))
    const newRequest = [...engine['waiters'].keys()][0]
    const sentBefore = old.send.mock.calls.length
    old.onopen?.()
    emit(old, AUTH)
    emit(old, REVOKED)
    // A malformed stale frame must not reach the decoder either.
    expect(() => emit(old, [255])).not.toThrow()
    old.onclose?.()
    expect(seen).not.toHaveBeenCalled()
    expect(old.send).toHaveBeenCalledTimes(sentBefore)
    expect(engine['ws']).toBe(current)
    expect(engine['connection']).toBe('connecting')
    expect(engine['account']?.accountId).toBe('99'.repeat(16))
    expect(engine['waiters'].has(newRequest)).toBe(true)
    emit(current, AUTH)
    expect(seen).toHaveBeenCalledOnce()
    expect(seen.mock.calls[0][0].kind).toBe('auth')
    seen.mock.calls[0][0].free()
    await engine['signOut']('Reset again')
    await expect(pending).resolves.toBeUndefined()
  })

  it('does not run queued authentication work after its socket session ends', async () => {
    const engine = setup()
    const keyPackages = vi.fn(() => [])
    engine['core'] = { ...engine['core'], keyPackages } as unknown as NonNullable<Engine['core']>
    engine['replenishKeyPackages'] = Engine.prototype['replenishKeyPackages'].bind(engine)
    engine['connect']()
    const old = Socket.instances[0]
    let release!: () => void
    let entered!: () => void
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    const holding = engine['exclusive'](async () => { entered(); await gate })
    await enteredPromise
    emit(old, AUTH)
    const reset = engine['signOut']('Reset')
    release()
    await holding
    await reset
    await engine['lock']
    expect(keyPackages).not.toHaveBeenCalled()
    expect(engine['resolvePendingCommit']).not.toHaveBeenCalled()
    expect(engine['commitDepartures']).not.toHaveBeenCalled()
    expect(engine['scheduleSync']).not.toHaveBeenCalled()
    expect(engine['resumeTransfers']).not.toHaveBeenCalled()
  })

  it('does not queue profile refreshes when authentication ends during pending-commit recovery', async () => {
    const engine = setup()
    let current = true
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    engine['resolvePendingCommit'] = vi.fn(async () => { entered(); await gate })
    const refresh = vi.fn()
    const persist = vi.fn(async () => {})
    engine['queueProfileRefreshes'] = refresh
    engine['persist'] = persist
    engine['onFrame']({ kind: 'auth', keyPackages: 0 } as Parameters<Engine['onFrame']>[0], () => current)
    await started
    current = false
    release()
    await engine['lock']
    expect(refresh).not.toHaveBeenCalled()
    expect(persist).not.toHaveBeenCalled()
    expect(engine['commitDepartures']).not.toHaveBeenCalled()
    expect(engine['scheduleSync']).not.toHaveBeenCalled()
    expect(engine['resumeTransfers']).not.toHaveBeenCalled()
  })

  it('does not process or acknowledge a queued delivery from an ended socket session', async () => {
    const engine = setup()
    engine['connect']()
    const old = Socket.instances[0]
    let release!: () => void
    let entered!: () => void
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    const holding = engine['exclusive'](async () => { entered(); await gate })
    await enteredPromise
    const delivery = engine['onDeliver']({ envelope: new Uint8Array(), messageId: new Uint8Array(16), conversationId: new Uint8Array(16) } as Parameters<Engine['onDeliver']>[0], () => engine['ws'] === old as unknown as WebSocket && !engine['endingSession'])
    const reset = engine['signOut']('Reset')
    release()
    await holding
    await delivery
    await reset
    const current = replacement(engine)
    expect(old.send).not.toHaveBeenCalled()
    expect(current.send).not.toHaveBeenCalled()
    expect(engine['store'].putBytes).not.toHaveBeenCalled()
    expect(engine['commitDepartures']).not.toHaveBeenCalled()
  })
})
