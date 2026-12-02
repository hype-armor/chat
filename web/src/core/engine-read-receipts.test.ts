import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Engine } from './engine'
import { fromHex, makeIdentity, toHex } from './ids'

// These tests exercise receipt scheduling and storage, not MLS or transport.
vi.mock('./pkg/chat_core.js', () => ({}))

const account = '11'.repeat(16)
const device = '22'.repeat(16)
const peer = '33'.repeat(16)
const peerDevice = '44'.repeat(16)
const conversationId = '55'.repeat(16)
const first = '66'.repeat(16)
const second = '77'.repeat(16)
const delivered = '88'.repeat(16)

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

function setup() {
  const engine = new Engine(() => {})
  const messages = [{ id: first, from: peer, text: 'First', sentAt: 1, status: 'received', seen: false }]
  const values = new Map<string, unknown>([['messages:' + conversationId, messages]])
  const sendReceipt = vi.fn((_conversation: Uint8Array, read: boolean, _ids: Uint8Array[], _time: number, _message: Uint8Array) => new Uint8Array([read ? 1 : 2]))
  const me = makeIdentity(account, device)
  const sender = makeIdentity(peer, peerDevice)
  engine['account'] = { accountId: account, deviceId: device, username: 'me', displayName: 'Me', token: '' }
  engine['core'] = { identity: () => me, members: () => [me, sender], sendReceipt, snapshot: () => new Uint8Array([3]) } as unknown as NonNullable<Engine['core']>
  engine['state'].conversations[conversationId] = { id: conversationId, peers: [peer], lastAt: 0, unread: 1 }
  engine['store'] = {
    getJson: vi.fn(async (key: string) => structuredClone(values.get(key))),
    putJson: vi.fn(async (key: string, value: unknown) => { values.set(key, structuredClone(value)) }),
    putBatch: vi.fn(async (entries: readonly (readonly [string, Uint8Array])[]) => {
      for (const [key, value] of entries) values.set(key, key === 'app' ? JSON.parse(new TextDecoder().decode(value)) : value.slice())
    }),
  } as unknown as Engine['store']
  engine['emitView'] = vi.fn()
  engine['flushOutbox'] = vi.fn(async () => {})
  return { engine, values, sendReceipt }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks() })

describe('buffered read receipt preference', () => {
  it('clears buffered reads on Off while the timer still sends delivery receipts', async () => {
    const { engine, values, sendReceipt } = setup()
    const legacy = [
      { conversationId, messageId: '99'.repeat(16), envelope: 'AQ==', recipients: [peerDevice], silent: true },
      { conversationId, messageId: 'aa'.repeat(16), envelope: 'Ag==', recipients: [peerDevice] },
    ]
    engine['state'].outbox.push(...structuredClone(legacy))
    await engine.markRead(conversationId)
    engine['queueReceipt'](conversationId, 'delivered', delivered)
    await engine.setReadReceipts(false)

    expect(engine['receipts'].get(conversationId)?.read ?? []).toEqual([])
    expect(engine['state'].outbox).toEqual(legacy)
    await vi.advanceTimersByTimeAsync(300)
    await engine['lock']

    expect(sendReceipt).toHaveBeenCalledTimes(1)
    expect(sendReceipt.mock.calls[0][1]).toBe(false)
    expect(sendReceipt.mock.calls[0][2].map(toHex)).toEqual([delivered])
    expect(engine['state'].outbox.slice(0, legacy.length)).toEqual(legacy)
    expect(engine['state'].outbox).toHaveLength(legacy.length + 1)
    expect(engine['flushOutbox']).toHaveBeenCalledTimes(1)
    expect(values.get('app')).toMatchObject({ readReceipts: false, outbox: engine['state'].outbox })
  })

  it('does not restore old buffered reads on Off then On, but sends newly read messages', async () => {
    const { engine, values, sendReceipt } = setup()
    await engine.markRead(conversationId)
    await engine.setReadReceipts(false)
    await engine.setReadReceipts(true)
    await vi.advanceTimersByTimeAsync(300)
    await engine['lock']
    expect(sendReceipt).not.toHaveBeenCalled()

    values.set('messages:' + conversationId, [
      { id: first, from: peer, text: 'First', sentAt: 1, status: 'received', seen: true },
      { id: second, from: peer, text: 'Second', sentAt: 2, status: 'received', seen: false },
    ])
    await engine.markRead(conversationId)
    await vi.advanceTimersByTimeAsync(300)
    await engine['lock']
    expect(sendReceipt).toHaveBeenCalledTimes(1)
    expect(sendReceipt.mock.calls[0][1]).toBe(true)
    expect(sendReceipt.mock.calls[0][2].map(toHex)).toEqual([second])
  })

  it('does not buffer messages marked read while Off', async () => {
    const { engine, sendReceipt } = setup()
    await engine.setReadReceipts(false)
    await engine.markRead(conversationId)
    await engine.setReadReceipts(true)
    await vi.advanceTimersByTimeAsync(300)
    await engine['lock']
    expect(engine['receipts'].size).toBe(0)
    expect(sendReceipt).not.toHaveBeenCalled()
  })

  it.each([false, true])('clears buffered reads before a later batch, including an immediate On=%s', async (reenable) => {
    const { engine, sendReceipt } = setup()
    await engine.markRead(conversationId)
    engine['queueReceipt'](conversationId, 'delivered', delivered)
    clearTimeout(engine['receiptTimer'])

    const gate = deferred()
    const held = engine['exclusive'](async () => gate.promise)
    const off = engine.setReadReceipts(false)
    const on = reenable ? engine.setReadReceipts(true) : undefined
    const batch = engine['sendReceipts']()
    expect(engine['receipts'].size).toBe(0)
    gate.resolve()
    await held
    await off
    await on
    await batch

    expect(engine['state'].readReceipts).toBe(reenable)
    expect(sendReceipt).toHaveBeenCalledTimes(1)
    expect(sendReceipt.mock.calls[0][1]).toBe(false)
    expect(sendReceipt.mock.calls[0][2]).toEqual([fromHex(delivered)])
  })

  it.each([false, true])('fences a copied batch ahead of Off in the lock queue, including On=%s', async (reenable) => {
    const { engine, sendReceipt } = setup()
    await engine.markRead(conversationId)
    engine['queueReceipt'](conversationId, 'delivered', delivered)
    clearTimeout(engine['receiptTimer'])

    const gate = deferred()
    const held = engine['exclusive'](async () => gate.promise)
    const batch = engine['sendReceipts']()
    expect(engine['receipts'].size).toBe(0)
    const off = engine.setReadReceipts(false)
    const on = reenable ? engine.setReadReceipts(true) : undefined
    gate.resolve()
    await held
    await batch
    await off
    await on

    expect(sendReceipt).toHaveBeenCalledTimes(1)
    expect(sendReceipt.mock.calls[0][1]).toBe(false)
    expect(sendReceipt.mock.calls[0][2]).toEqual([fromHex(delivered)])
    expect(engine['state'].readReceipts).toBe(reenable)
  })

  it('does not buffer a read whose storage write was in flight when Off was requested', async () => {
    const { engine, sendReceipt } = setup()
    const entered = deferred(), gate = deferred()
    const putBatch = vi.mocked(engine['store'].putBatch).getMockImplementation()!
    vi.mocked(engine['store'].putBatch).mockImplementation(async (entries) => {
      entered.resolve()
      await gate.promise
      await putBatch(entries)
    })

    const reading = engine.markRead(conversationId)
    await entered.promise
    const off = engine.setReadReceipts(false)
    const on = engine.setReadReceipts(true)
    gate.resolve()
    await reading
    await off
    await on
    await vi.advanceTimersByTimeAsync(300)
    await engine['lock']
    expect(engine['receipts'].size).toBe(0)
    expect(sendReceipt).not.toHaveBeenCalled()
  })

  it('invalidates a copied read even when persisting Off fails', async () => {
    const { engine, sendReceipt } = setup()
    await engine.markRead(conversationId)
    engine['queueReceipt'](conversationId, 'delivered', delivered)
    clearTimeout(engine['receiptTimer'])
    const putBatch = vi.mocked(engine['store'].putBatch).getMockImplementation()!
    vi.mocked(engine['store'].putBatch).mockImplementation(async (entries) => {
      const app = entries.find(([key]) => key === 'app')![1]
      if (!JSON.parse(new TextDecoder().decode(app)).readReceipts) throw new Error('storage failure')
      await putBatch(entries)
    })

    const gate = deferred()
    const held = engine['exclusive'](async () => gate.promise)
    const batch = engine['sendReceipts']()
    const off = engine.setReadReceipts(false)
    const rejected = expect(off).rejects.toThrow('storage failure')
    gate.resolve()
    await held
    await batch
    await rejected

    expect(engine['state'].readReceipts).toBe(false)
    expect(sendReceipt).toHaveBeenCalledTimes(1)
    expect(sendReceipt.mock.calls[0][1]).toBe(false)
    expect(sendReceipt.mock.calls[0][2]).toEqual([fromHex(delivered)])
  })
})
