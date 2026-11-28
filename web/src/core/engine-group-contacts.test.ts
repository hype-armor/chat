import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, toBase64 } from './api'
import { Engine } from './engine'
import { fromHex, makeIdentity, toHex } from './ids'

const me = '11'.repeat(16), myDevice = '22'.repeat(16)
const peer = '33'.repeat(16), peerDevice = '44'.repeat(16), room = '55'.repeat(16)
const key = toBase64(new Uint8Array([1]))

function setup() {
  const engine = new Engine(() => {})
  const startConversation = vi.fn((_identities: Uint8Array[]) => ({ conversationId: fromHex(room), welcome: new Uint8Array([1]) }))
  const addMembers = vi.fn()
  engine['account'] = { accountId: me, deviceId: myDevice, username: 'me', displayName: 'Me', token: 'token' }
  engine['core'] = {
    identity: () => makeIdentity(me, myDevice),
    keyPackageIdentity: () => makeIdentity(peer, peerDevice),
    members: () => [makeIdentity(me, myDevice), makeIdentity('99'.repeat(16), peerDevice)],
    startConversation, addMembers,
  } as unknown as NonNullable<Engine['core']>
  engine['state'].conversations[room] = { id: room, peers: [peer], lastAt: 0 }
  engine['connection'] = 'online'
  engine['otherOwnDevices'] = vi.fn(async () => undefined)
  engine['observeKeysIn'] = vi.fn(async () => {})
  engine['queueGroupInfo'] = vi.fn()
  engine['queueProfile'] = vi.fn()
  engine['persist'] = vi.fn(async () => {})
  engine['flushOutbox'] = vi.fn(async () => {})
  vi.spyOn(api, 'devicesOf').mockResolvedValue({ devices: { [peer]: [peerDevice] } })
  vi.spyOn(api, 'claim').mockResolvedValue({ key_packages: { [peerDevice]: key } })
  vi.spyOn(api, 'lookup').mockResolvedValue({ account_id: peer, device_ids: [peerDevice] })
  return { engine, startConversation, addMembers }
}

afterEach(() => vi.restoreAllMocks())

describe('group selected contacts', () => {
  it('resolves current devices, deduplicates IDs and usernames, and keeps an absent username absent', async () => {
    const { engine, startConversation } = setup()
    await engine.createGroup('Friends', ['bob.01', 'bob.01'], [peer.toUpperCase(), peer])
    expect(api.devicesOf).toHaveBeenCalledWith('token', [peer])
    expect(api.claim).toHaveBeenCalledWith('token', [peerDevice])
    expect(startConversation.mock.calls[0][0]).toEqual([makeIdentity(peer, peerDevice)])
    expect(engine['state'].conversations[room].peers).toEqual([peer])
    expect(engine['state'].usernames[peer]).toBe('bob.01')

    const second = setup()
    await second.engine.createGroup('Friends', [], [peer])
    expect(second.engine['state'].usernames[peer]).toBeUndefined()
  })

  it.each(['unknown', 'blocked', 'request', 'left', 'group', 'channel', 'candidate', 'self', 'invalid'] as const)(
    'rejects %s selected IDs before directory access', async (reason) => {
      const { engine } = setup()
      const conv = engine['state'].conversations[room]
      if (reason === 'unknown') conv.peers = ['66'.repeat(16)]
      if (reason === 'blocked') engine['state'].blocked = [peer]
      if (reason === 'request') conv.request = true
      if (reason === 'left') conv.status = 'left'
      if (reason === 'group') { conv.name = 'Group'; conv.admins = [me] }
      if (reason === 'channel') conv.channelParentId = 'aa'.repeat(16)
      if (reason === 'candidate') conv.channelInfoCandidate = { parentId: 'aa'.repeat(16), name: 'Private', sender: '' }
      const id = reason === 'self' ? me : reason === 'invalid' ? 'bad' : peer
      await expect(engine.createGroup('Friends', [], [id])).rejects.toThrow(/selected contact/)
      expect(api.devicesOf).not.toHaveBeenCalled()
    },
  )

  it('rejects missing keys and mismatched package identities', async () => {
    const { engine } = setup()
    vi.mocked(api.devicesOf).mockResolvedValueOnce({ devices: {} })
    await expect(engine.createGroup('Friends', [], [peer])).rejects.toThrow(/no keys/)
    vi.mocked(api.claim).mockResolvedValueOnce({ key_packages: {} })
    await expect(engine.createGroup('Friends', [], [peer])).rejects.toThrow(/no keys/)
    engine['core']!.keyPackageIdentity = () => makeIdentity(me, myDevice)
    await expect(engine.createGroup('Friends', [], [peer])).rejects.toThrow(/another account/)
  })

  it('rechecks contact eligibility after directory and claim waits', async () => {
    const { engine, startConversation } = setup()
    vi.mocked(api.claim).mockImplementationOnce(async () => {
      engine['state'].blocked.push(peer)
      return { key_packages: { [peerDevice]: key } }
    })
    await expect(engine.createGroup('Friends', [], [peer])).rejects.toThrow(/selected contact/)
    expect(startConversation).not.toHaveBeenCalled()
  })

  it('rechecks whether a contact became a channel binding candidate during lookup', async () => {
    const { engine, startConversation } = setup()
    vi.mocked(api.devicesOf).mockImplementationOnce(async () => {
      engine['state'].conversations[room].channelInfoCandidate = { parentId: 'aa'.repeat(16), name: 'Private', sender: '' }
      return { devices: { [peer]: [peerDevice] } }
    })
    await expect(engine.createGroup('Friends', [], [peer])).rejects.toThrow(/selected contact/)
    expect(api.claim).not.toHaveBeenCalled()
    expect(startConversation).not.toHaveBeenCalled()
  })

  it('adds a selected contact through the normal commit path', async () => {
    const { engine } = setup()
    const destination = '77'.repeat(16)
    engine['state'].conversations[destination] = { id: destination, peers: [], name: 'Group', lastAt: 0 }
    const added = vi.fn(() => ({ commit: new Uint8Array([1]), commitHash: new Uint8Array([2]), welcome: new Uint8Array([3]) }))
    engine['core']!.addMembers = added as unknown as NonNullable<Engine['core']>['addMembers']
    engine['sendCommit'] = vi.fn<Engine['sendCommit']>(async () => 'accepted')
    await engine.addMembers(destination, [], [peer])
    expect(added.mock.calls).toHaveLength(1)
    expect(engine['sendCommit']).toHaveBeenCalledOnce()
  })

  it('rejects the private self conversation before any network request', async () => {
    const { engine } = setup()
    engine['state'].conversations[room].self = true
    await expect(engine.addMembers(room, ['bob.01'])).rejects.toThrow(/conversation/)
    expect(api.lookup).not.toHaveBeenCalled()
    expect(api.devicesOf).not.toHaveBeenCalled()
    expect(api.claim).not.toHaveBeenCalled()
  })

  it('rejects an unmarked own-device destination using the authenticated roster', async () => {
    const { engine, addMembers } = setup()
    engine['core']!.members = () => [makeIdentity(me, myDevice), makeIdentity(me, '66'.repeat(16))]
    engine['state'].conversations[room].peers = []
    await expect(engine.addMembers(room, ['bob.01'], [peer])).rejects.toThrow(/private device/)
    expect(api.lookup).not.toHaveBeenCalled()
    expect(api.devicesOf).not.toHaveBeenCalled()
    expect(api.claim).not.toHaveBeenCalled()
    expect(addMembers).not.toHaveBeenCalled()
  })

  it('allows adding to a named group after its last peer leaves', async () => {
    const { engine } = setup()
    const destination = '77'.repeat(16)
    engine['state'].conversations[destination] = { id: destination, peers: [], name: 'Group', admins: [me], lastAt: 0 }
    engine['core']!.members = () => [makeIdentity(me, myDevice), makeIdentity(me, '66'.repeat(16))]
    const added = vi.fn(() => ({ commit: new Uint8Array([1]), commitHash: new Uint8Array([2]), welcome: new Uint8Array([3]) }))
    engine['core']!.addMembers = added as unknown as NonNullable<Engine['core']>['addMembers']
    engine['sendCommit'] = vi.fn<Engine['sendCommit']>(async () => 'accepted')
    await engine.addMembers(destination, [], [peer])
    expect(added).toHaveBeenCalledOnce()
  })

  it('does not claim keys for existing accounts, including username aliases', async () => {
    const { engine } = setup()
    const destination = '77'.repeat(16), existing = '88'.repeat(16)
    engine['state'].conversations[destination] = { id: destination, peers: [], name: 'Group', lastAt: 0 }
    engine['core']!.members = () => [makeIdentity(me, myDevice), makeIdentity(existing, '66'.repeat(16))]
    vi.mocked(api.lookup).mockResolvedValueOnce({ account_id: existing, device_ids: [] })
    const added = vi.fn(() => ({ commit: new Uint8Array([1]), commitHash: new Uint8Array([2]), welcome: new Uint8Array([3]) }))
    engine['core']!.addMembers = added as unknown as NonNullable<Engine['core']>['addMembers']
    engine['sendCommit'] = vi.fn<Engine['sendCommit']>(async () => 'accepted')
    await engine.addMembers(destination, ['existing.01'], [peer])
    expect(api.claim).toHaveBeenCalledWith('token', [peerDevice])
    expect(added).toHaveBeenCalledOnce()
  })

  it('does not query or claim a selected existing contact', async () => {
    const { engine } = setup()
    const destination = '77'.repeat(16)
    engine['state'].conversations[destination] = { id: destination, peers: [], name: 'Group', lastAt: 0 }
    engine['core']!.members = () => [makeIdentity(me, myDevice), makeIdentity(peer, peerDevice)]
    await expect(engine.addMembers(destination, ['bob.01'], [peer])).rejects.toThrow(/already/)
    expect(api.devicesOf).not.toHaveBeenCalled()
    expect(api.claim).not.toHaveBeenCalled()
  })

  it('enforces the person limit before directory key claims for create and add', async () => {
    const { engine } = setup()
    const ids = Array.from({ length: 50 }, (_, i) => (i + 100).toString(16).padStart(32, '0'))
    vi.mocked(api.lookup).mockImplementation(async (_token, name) => ({ account_id: ids[Number(name)], device_ids: [peerDevice] }))
    await expect(engine.createGroup('Full', ids.map((_, i) => String(i)))).rejects.toThrow(/limited/)
    expect(api.claim).not.toHaveBeenCalled()
    const destination = '77'.repeat(16)
    engine['state'].conversations[destination] = { id: destination, peers: [], name: 'Group', lastAt: 0 }
    engine['core']!.members = () => [makeIdentity(me, myDevice), ...ids.slice(0, 49).map((id) => makeIdentity(id, peerDevice))]
    await expect(engine.addMembers(destination, [], [peer])).rejects.toThrow(/limited/)
    expect(api.devicesOf).not.toHaveBeenCalled()
    expect(api.claim).not.toHaveBeenCalled()
  })

  it('counts unique roster accounts rather than stale peers or multiple devices', async () => {
    const { engine } = setup()
    const destination = '77'.repeat(16), existing = '88'.repeat(16)
    const stale = Array.from({ length: 49 }, (_, i) => (i + 100).toString(16).padStart(32, '0'))
    engine['state'].conversations[destination] = { id: destination, peers: stale, name: 'Group', lastAt: 0 }
    engine['core']!.members = () => [makeIdentity(me, myDevice), makeIdentity(existing, '66'.repeat(16)), makeIdentity(existing, '67'.repeat(16))]
    const added = vi.fn(() => ({ commit: new Uint8Array([1]), commitHash: new Uint8Array([2]), welcome: new Uint8Array([3]) }))
    engine['core']!.addMembers = added as unknown as NonNullable<Engine['core']>['addMembers']
    engine['sendCommit'] = vi.fn<Engine['sendCommit']>(async () => 'accepted')
    await engine.addMembers(destination, [], [peer])
    expect(added).toHaveBeenCalledOnce()
  })

  it('claims at most 200 devices per request and verifies every package', async () => {
    const { engine, startConversation } = setup()
    const devices = Array.from({ length: 201 }, (_, i) => (i + 1).toString(16).padStart(32, '0'))
    vi.mocked(api.devicesOf).mockResolvedValue({ devices: { [peer]: devices } })
    vi.mocked(api.claim).mockImplementation(async (_token, ids) => ({
      key_packages: Object.fromEntries(ids.map((id) => [id, toBase64(fromHex(id))])),
    }))
    engine['core']!.keyPackageIdentity = (bytes) => makeIdentity(peer, toHex(bytes))
    await engine.createGroup('Many devices', [], [peer])
    expect(vi.mocked(api.claim).mock.calls.map(([, ids]) => ids.length)).toEqual([200, 1])
    expect(startConversation.mock.calls[0][0]).toHaveLength(201)
  })

  it('stops between claim batches if contact eligibility changes', async () => {
    const { engine, startConversation } = setup()
    const devices = Array.from({ length: 201 }, (_, i) => (i + 1).toString(16).padStart(32, '0'))
    vi.mocked(api.devicesOf).mockResolvedValue({ devices: { [peer]: devices } })
    vi.mocked(api.claim).mockImplementation(async () => {
      engine['state'].blocked.push(peer)
      return { key_packages: {} }
    })
    await expect(engine.createGroup('Many devices', [], [peer])).rejects.toThrow(/selected contact/)
    expect(api.claim).toHaveBeenCalledOnce()
    expect(startConversation).not.toHaveBeenCalled()
  })

  it('aborts an add if the destination roster changes during lookup', async () => {
    const { engine, addMembers } = setup()
    const destination = '77'.repeat(16)
    engine['state'].conversations[destination] = { id: destination, peers: [], name: 'Group', lastAt: 0 }
    let changed = false
    engine['core']!.members = () => changed ? [makeIdentity(me, myDevice), makeIdentity(peer, peerDevice)] : [makeIdentity(me, myDevice), makeIdentity('99'.repeat(16), peerDevice)]
    vi.mocked(api.devicesOf).mockImplementationOnce(async () => {
      changed = true
      return { devices: { [peer]: [peerDevice] } }
    })
    await expect(engine.addMembers(destination, [], [peer])).rejects.toThrow(/membership changed/)
    expect(addMembers).not.toHaveBeenCalled()
  })
})
