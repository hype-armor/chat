import { describe, expect, it, vi } from 'vitest'
import type { GroupCallStatus } from '../core/protocol'
import { groupCallStatusPoller } from './groupCallStatus'

const offer: GroupCallStatus = { callId: 'new', video: true, participants: 2 }

describe('group call status notice', () => {
  it.each(['empty', 'older call', 'failed'] as const)('ignores an older %s result that completes after the new offer', async (outcome) => {
    let complete!: () => void
    const first = new Promise<GroupCallStatus | undefined>((resolve, reject) => {
      complete = () => {
        if (outcome === 'failed') reject(new Error('superseded'))
        else resolve(outcome === 'empty' ? undefined : { ...offer, callId: 'old' })
      }
    })
    const publish = vi.fn()
    const { check } = groupCallStatusPoller(vi.fn().mockReturnValueOnce(first).mockResolvedValue(offer), publish)
    const old = check()
    await check()
    complete()
    await old
    expect(publish.mock.calls).toEqual([[offer]])
  })

  it.each(['pending', 'failed'] as const)('publishes a current success while a newer poll is %s', async (outcome) => {
    let succeed!: (call: GroupCallStatus) => void
    let fail!: (error: Error) => void
    const first = new Promise<GroupCallStatus>((resolve) => { succeed = resolve })
    const second = new Promise<GroupCallStatus>((_resolve, reject) => { fail = reject })
    const publish = vi.fn()
    const { check } = groupCallStatusPoller(vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second), publish)
    const older = check(), newer = check()
    if (outcome === 'failed') { fail(new Error('HTTP failed')); await newer }
    succeed(offer)
    await older
    expect(publish.mock.calls).toEqual([[offer]])
    if (outcome === 'pending') { fail(new Error('HTTP failed')); await newer }
    expect(publish.mock.calls).toEqual([[offer]])
  })

  it('does not restore an old call after a newer empty result', async () => {
    let complete!: (call: GroupCallStatus) => void
    const first = new Promise<GroupCallStatus>((resolve) => { complete = resolve })
    const publish = vi.fn()
    const { check } = groupCallStatusPoller(vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce(undefined), publish)
    const old = check()
    await check()
    complete(offer)
    await old
    expect(publish.mock.calls).toEqual([[undefined]])
  })

  it('recovers after an initial failure', async () => {
    const publish = vi.fn()
    const { check } = groupCallStatusPoller(vi.fn().mockRejectedValueOnce(new Error('network failure')).mockResolvedValueOnce(offer), publish)
    await check()
    await check()
    expect(publish.mock.calls).toEqual([[offer]])
  })

  it('keeps the notice on a failed poll, but clears it on a current empty result', async () => {
    const publish = vi.fn()
    const { check } = groupCallStatusPoller(vi.fn().mockResolvedValueOnce(offer)
      .mockRejectedValueOnce(new Error('network failure')).mockResolvedValueOnce(undefined), publish)
    await check()
    await check()
    await check()
    expect(publish.mock.calls).toEqual([[offer], [undefined]])
  })

  it('does not publish after stop or start a new poll', async () => {
    let complete!: (call: GroupCallStatus) => void
    const pending = new Promise<GroupCallStatus>((resolve) => { complete = resolve })
    const poll = vi.fn().mockReturnValue(pending)
    const publish = vi.fn()
    const { check, stop } = groupCallStatusPoller(poll, publish)
    const ongoing = check()
    stop()
    complete(offer)
    await ongoing
    await check()
    expect(publish).not.toHaveBeenCalled()
    expect(poll).toHaveBeenCalledTimes(1)
  })
})
