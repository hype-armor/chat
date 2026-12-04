import { describe, expect, it, vi } from 'vitest'
import { Engine } from './engine'

const conversation = '33'.repeat(16)

describe('call authentication fence', () => {
  it.each([false, true])('does not encode an old queued offer after rejection and recovery (group=%s)', async (group) => {
    const engine = new Engine(() => {})
    engine['account'] = { accountId: '11'.repeat(16), deviceId: '22'.repeat(16), token: 'synthetic', username: 'test.01', displayName: 'Test' }
    const sendCall = vi.fn()
    engine['core'] = { sendCall } as unknown as NonNullable<Engine['core']>
    engine['state'].conversations[conversation] = { id: conversation, peers: ['44'.repeat(16)], lastAt: 0, ...(group ? { name: 'Group' } : {}) }
    engine['connection'] = 'online'
    let release!: () => void, entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started = new Promise<void>((resolve) => { entered = resolve })
    const holding = engine['exclusive'](async () => { entered(); await gate })
    await started
    const pending = engine.callSignal(conversation, { callId: '55'.repeat(16), kind: 'offer', group })
    const failed = expect(pending).rejects.toThrow('call connection ended')
    engine['transportEpoch']++
    engine['connection'] = 'online'
    release()
    await holding
    await failed
    expect(sendCall).not.toHaveBeenCalled()
    expect(engine['state'].outbox).toEqual([])
  })
})
