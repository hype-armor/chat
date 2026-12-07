import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from './api'
import { Engine } from './engine'
import { makeIdentity } from './ids'

const actor = '11111111-1111-1111-1111-111111111111'
const peer = '22222222-2222-2222-2222-222222222222'
const replacement = '33333333-3333-3333-3333-333333333333'
const linked = '44444444444444444444444444444444'
const peerHex = peer.replaceAll('-', '')
const linkedIdentity = makeIdentity(actor, linked)
const peerIdentity = makeIdentity(peer, peer)
const conversationId = '55'.repeat(16)
const lookupResult = { account_id: peer, device_ids: [peer] }
const peerClaim = { key_packages: { [peer]: 'AQ==' } }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function setup(accountId = actor, token = 'original') {
  const engine = new Engine(() => {})
  const core = {
    keyPackageIdentity: vi.fn((bytes: Uint8Array) => bytes[0] === 1 ? peerIdentity : linkedIdentity),
    startConversation: vi.fn(() => ({ conversationId: new Uint8Array(16).fill(0x55), welcome: new Uint8Array([3]) })),
    memberKeys: vi.fn(() => [[peerIdentity, new Uint8Array([1])]]),
    snapshot: vi.fn(() => new Uint8Array([4])),
    isActive: vi.fn((_id: Uint8Array) => true),
  }
  const store = { putBatch: vi.fn(async () => {}), clear: vi.fn(async () => {}) }
  engine['account'] = { accountId, deviceId: accountId, token, username: 'owner.01', displayName: 'Owner' }
  engine['core'] = core as unknown as Engine['core']
  engine['store'] = store as unknown as Engine['store']
  const internals = engine as unknown as { queueProfile: (id: string) => void; flushOutbox: () => Promise<void> }
  const profile = vi.spyOn(internals, 'queueProfile').mockImplementation(() => {})
  const flush = vi.spyOn(internals, 'flushOutbox').mockResolvedValue(undefined)
  return { engine, core, store, profile, flush }
}

function replaceSession(engine: Engine, fresh: Engine) {
  engine['draftEpoch']++
  engine['account'] = fresh['account']
  engine['core'] = fresh['core']
  engine['state'] = fresh['state']
  engine['store'] = fresh['store']
}

const ended = 'The account session ended'
afterEach(() => vi.restoreAllMocks())

describe('startChat account lifecycle', () => {
  it.each([false, true])('ignores an old lookup after account replacement (existing chat: %s)', async (existing) => {
    const { engine, core, profile, flush } = setup()
    const fresh = setup(replacement, 'new')
    if (existing) fresh.engine['state'].conversations[conversationId] = { id: conversationId, peers: [peerHex], lastAt: 0 }
    const before = structuredClone(fresh.engine['state'])
    const lookup = deferred<typeof lookupResult>()
    vi.spyOn(api, 'lookup').mockReturnValue(lookup.promise)
    const claim = vi.spyOn(api, 'claim').mockResolvedValue(peerClaim)

    const pending = engine.startChat('peer.01')
    await engine['signOut']('Signed out')
    replaceSession(engine, fresh.engine)
    engine['endingSession'] = false
    lookup.resolve(lookupResult)

    await expect(pending).rejects.toThrow(ended)
    expect(engine['state']).toEqual(before)
    expect(claim).not.toHaveBeenCalled()
    expect(core.startConversation).not.toHaveBeenCalled()
    expect(fresh.core.startConversation).not.toHaveBeenCalled()
    expect(fresh.store.putBatch).not.toHaveBeenCalled()
    expect(profile).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
  })

  it.each(['peer', 'linked'] as const)('stops after a stale %s key-package claim', async (request) => {
    const { engine, core, flush } = setup()
    const fresh = setup(replacement, 'new')
    engine['state'].myDevices = [linked]
    vi.spyOn(api, 'lookup').mockResolvedValue(lookupResult)
    const started = deferred<void>()
    const claim = deferred<Awaited<ReturnType<typeof api.claim>>>()
    const directory = vi.spyOn(api, 'claim').mockImplementation((_token, devices) => {
      if (request === 'peer' || devices[0] === linked) {
        started.resolve()
        return claim.promise
      }
      return Promise.resolve(peerClaim)
    })

    const pending = engine.startChat('peer.01')
    await started.promise
    replaceSession(engine, fresh.engine)
    claim.resolve(request === 'peer' ? peerClaim : { key_packages: { [linked]: 'Ag==' } })

    await expect(pending).rejects.toThrow(ended)
    expect(directory.mock.calls).toEqual(request === 'peer' ? [['original', [peer]]] : [['original', [peer]], ['original', [linked]]])
    expect(core.startConversation).not.toHaveBeenCalled()
    expect(fresh.core.keyPackageIdentity).not.toHaveBeenCalled()
    expect(fresh.engine['state'].conversations).toEqual({})
    expect(fresh.engine['state'].outbox).toEqual([])
    expect(flush).not.toHaveBeenCalled()
  })

  it('rechecks the lifecycle epoch under the mutation lock', async () => {
    const { engine, core, store } = setup()
    vi.spyOn(api, 'lookup').mockResolvedValue(lookupResult)
    const claimStarted = deferred<void>()
    const claim = deferred<typeof peerClaim>()
    vi.spyOn(api, 'claim').mockImplementation(() => {
      claimStarted.resolve()
      return claim.promise
    })
    const pending = engine.startChat('peer.01')
    await claimStarted.promise
    const held = deferred<void>()
    const holding = engine['exclusive'](() => held.promise)
    const queued = deferred<void>()
    const exclusive = engine['exclusive'].bind(engine)
    const signalExclusive: Engine['exclusive'] = (fn) => {
      queued.resolve()
      return exclusive(fn)
    }
    engine['exclusive'] = signalExclusive

    claim.resolve(peerClaim)
    await queued.promise
    // The epoch must also fence an operation when the account and core still match.
    engine['draftEpoch']++
    held.resolve()
    await holding

    await expect(pending).rejects.toThrow(ended)
    expect(core.startConversation).not.toHaveBeenCalled()
    expect(engine['state'].conversations).toEqual({})
    expect(engine['state'].outbox).toEqual([])
    expect(store.putBatch).not.toHaveBeenCalled()
  })

  it('does not queue or publish an invitation if sign-out starts during key observation', async () => {
    const { engine, core, store, profile, flush } = setup()
    engine['state'].keys[actor.replaceAll('-', '')] = ['01']
    engine['approving'] = 'test-code'
    core.memberKeys.mockReturnValue([[linkedIdentity, new Uint8Array([2])]])
    vi.spyOn(api, 'lookup').mockResolvedValue(lookupResult)
    vi.spyOn(api, 'claim').mockResolvedValue(peerClaim)
    const started = deferred<void>()
    const status = deferred<{ device_id: string | null }>()
    vi.spyOn(api, 'linkStatus').mockImplementation(() => {
      started.resolve()
      return status.promise
    })

    const pending = engine.startChat('peer.01')
    await started.promise
    const oldOutbox = engine['state'].outbox
    const signingOut = engine['signOut']('Signed out')
    status.resolve({ device_id: linked })

    await expect(pending).rejects.toThrow(ended)
    await signingOut
    expect(oldOutbox).toEqual([])
    expect(store.putBatch).not.toHaveBeenCalled()
    expect(profile).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
  })

  it('persists a welcome for a current session and still reuses the existing chat', async () => {
    const { engine, core, store, flush } = setup()
    vi.spyOn(api, 'lookup').mockResolvedValue(lookupResult)
    const claim = vi.spyOn(api, 'claim').mockResolvedValue(peerClaim)

    await expect(engine.startChat('peer.01')).resolves.toBe(conversationId)
    await expect(engine.startChat('peer.01')).resolves.toBe(conversationId)

    expect(claim).toHaveBeenCalledTimes(1)
    expect(core.startConversation).toHaveBeenCalledTimes(1)
    expect(engine['state'].conversations[conversationId]?.peers).toEqual([peerHex])
    expect(engine['state'].outbox).toEqual([expect.objectContaining({ conversationId, recipients: [peerHex] })])
    expect(store.putBatch).toHaveBeenCalledTimes(1)
    expect(engine.view()).toMatchObject({ conversations: [expect.objectContaining({ id: conversationId })] })
    expect(store.putBatch.mock.invocationCallOrder[0]).toBeLessThan(flush.mock.invocationCallOrder[0])
  })

  it('reuses only the active direct chat, not an earlier group, inactive record, or missing MLS state', async () => {
    const { engine, core } = setup()
    const chats = engine['state'].conversations
    const firstByte = (byte: string) => byte.repeat(16)
    const entry = (byte: string) => ({ id: firstByte(byte), peers: [peerHex], lastAt: 0 })
    chats[firstByte('aa')] = { ...entry('aa'), name: 'Two-person group', admins: [actor] }
    chats[firstByte('bb')] = { ...entry('bb'), status: 'removed' }
    chats[firstByte('cc')] = { ...entry('cc'), status: 'restoring' }
    chats[firstByte('dd')] = entry('dd')
    chats[firstByte('ee')] = entry('ee')
    chats[conversationId] = { id: conversationId, peers: [peerHex], lastAt: 0 }
    core.isActive.mockImplementation((id) => {
      if (id[0] === 0xdd) return false
      if (id[0] === 0xee) throw new Error('unknown conversation')
      return true
    })
    vi.spyOn(api, 'lookup').mockResolvedValue(lookupResult)
    const claim = vi.spyOn(api, 'claim').mockResolvedValue(peerClaim)

    await expect(engine.startChat('peer.01')).resolves.toBe(conversationId)
    expect(claim).not.toHaveBeenCalled()
    expect(core.startConversation).not.toHaveBeenCalled()
  })

  it('shares one claim and one invitation between concurrent starts for the same peer', async () => {
    const { engine, core, store } = setup()
    const groupId = 'aa'.repeat(16)
    engine['state'].conversations[groupId] = { id: groupId, peers: [peerHex], lastAt: 0, name: 'Group', admins: [actor] }
    const lookup = deferred<typeof lookupResult>()
    vi.spyOn(api, 'lookup').mockReturnValue(lookup.promise)
    const claim = deferred<typeof peerClaim>()
    const started = deferred<void>()
    const directory = vi.spyOn(api, 'claim').mockImplementation(() => {
      started.resolve()
      return claim.promise
    })
    const first = engine.startChat('peer.01')
    const second = engine.startChat('peer-alias.01')
    lookup.resolve(lookupResult)
    await started.promise
    claim.resolve(peerClaim)

    await expect(Promise.all([first, second])).resolves.toEqual([conversationId, conversationId])
    expect(directory).toHaveBeenCalledTimes(1)
    expect(core.startConversation).toHaveBeenCalledTimes(1)
    expect(store.putBatch).toHaveBeenCalledTimes(1)
    expect(engine['state'].outbox).toEqual([expect.objectContaining({ conversationId })])
  })

  it.each(['empty', 'rejected'])('reuses a direct conversation established during a %s key claim', async (failure) => {
    const { engine, core } = setup()
    vi.spyOn(api, 'lookup').mockResolvedValue(lookupResult)
    const claim = deferred<void>()
    const started = deferred<void>()
    vi.spyOn(api, 'claim').mockImplementation(async () => {
      started.resolve()
      await claim.promise
      if (failure === 'rejected') throw new Error('directory unavailable')
      return { key_packages: {} }
    })
    const pending = engine.startChat('peer.01')
    await started.promise
    const persist = deferred<void>()
    const delivery = engine['exclusive'](async () => {
      await persist.promise
      engine['state'].conversations[conversationId] = { id: conversationId, peers: [peerHex], lastAt: 0 }
    })
    const queued = deferred<void>()
    const exclusive = engine['exclusive'].bind(engine)
    engine['exclusive'] = (fn) => {
      queued.resolve()
      return exclusive(fn)
    }
    claim.resolve()
    await queued.promise
    persist.resolve()
    await delivery

    await expect(pending).resolves.toBe(conversationId)
    expect(core.startConversation).not.toHaveBeenCalled()
    expect(engine['state'].outbox).toEqual([])
  })

  it('does not reuse an incoming conversation whose persistence failed', async () => {
    const { engine, core } = setup()
    const writing = deferred<void>()
    const persist = deferred<void>()
    const delivery = engine['exclusive'](async () => {
      engine['state'].conversations[conversationId] = { id: conversationId, peers: [peerHex], lastAt: 0 }
      writing.resolve()
      await persist.promise
      engine['deliveryFenced'] = true
    })
    await writing.promise
    const lookedUp = deferred<void>()
    vi.spyOn(api, 'lookup').mockImplementation(async () => {
      lookedUp.resolve()
      return lookupResult
    })
    const claim = vi.spyOn(api, 'claim')
    const pending = engine.startChat('peer.01')
    await lookedUp.promise
    persist.resolve()
    await delivery

    await expect(pending).rejects.toThrow('Delivery failed')
    expect(claim).not.toHaveBeenCalled()
    expect(core.isActive).not.toHaveBeenCalled()
  })

  it('fences the engine instead of reusing an outgoing chat after its durable write fails', async () => {
    const { engine, core, store, flush } = setup()
    vi.spyOn(api, 'lookup').mockResolvedValue(lookupResult)
    const claim = vi.spyOn(api, 'claim').mockResolvedValue(peerClaim)
    const writing = deferred<void>()
    const persist = deferred<void>()
    store.putBatch.mockImplementationOnce(async () => {
      writing.resolve()
      await persist.promise
      throw new Error('snapshot failed')
    })
    const close = vi.fn()
    engine['ws'] = { close } as unknown as WebSocket
    engine['connection'] = 'online'
    const transport = engine as unknown as { request: () => Promise<undefined> }
    const request = vi.spyOn(transport, 'request').mockResolvedValue(undefined)
    flush.mockRestore()

    const pending = engine.startChat('peer.01')
    await writing.promise
    await engine['flushOutbox']()
    expect(request).not.toHaveBeenCalled()
    expect(engine.view()).toMatchObject({ conversations: [] })
    persist.resolve()

    await expect(pending).rejects.toThrow('snapshot failed')
    await expect(engine.startChat('peer.01')).rejects.toThrow('Delivery failed')
    expect(engine.view()).toMatchObject({ conversations: [] })
    expect(close).toHaveBeenCalledOnce()
    expect(claim).toHaveBeenCalledOnce()
    expect(core.startConversation).toHaveBeenCalledOnce()
    expect(request).not.toHaveBeenCalled()
  })
})
