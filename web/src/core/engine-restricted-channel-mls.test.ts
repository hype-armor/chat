/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { api, fromBase64, toBase64 } from './api'
import { Engine } from './engine'
import { fromHex, makeIdentity, randomId, toHex } from './ids'
import { CoreClient, PendingClient, initSync } from './pkg/chat_core.js'

beforeAll(() => initSync({ module: readFileSync(new URL('./pkg/chat_core_bg.wasm', import.meta.url)) }))
afterEach(() => vi.restoreAllMocks())

const hex = (value: string) => value.repeat(16)
const people = {
  alice: { account: hex('11'), device: hex('aa') }, bob: { account: hex('22'), device: hex('bb') },
  cathy: { account: hex('33'), device: hex('cc') }, outsider: { account: hex('44'), device: hex('dd') },
}
const identity = ({ account, device }: typeof people.alice) => makeIdentity(account, device)
const uuid = (id: string) => `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`

function setup() {
  const cores = Object.fromEntries(Object.entries(people).map(([name, person]) =>
    [name, new PendingClient().intoClient(identity(person))])) as Record<keyof typeof people, CoreClient>
  const group = cores.alice.startConversation([identity(people.bob), identity(people.cathy)],
    [...cores.bob.keyPackages(1), ...cores.cathy.keyPackages(1)], randomId())
  cores.bob.receive(group.welcome)
  cores.cathy.receive(group.welcome)
  const parentId = toHex(group.conversationId)
  const lookup = vi.spyOn(api, 'lookup').mockImplementation(async (_, name) => {
    const person = people[name as keyof typeof people]
    return { account_id: uuid(person.account), device_ids: [uuid(person.device)] }
  })
  const claim = vi.spyOn(api, 'claim').mockImplementation(async (_, devices) => ({ key_packages: Object.fromEntries(devices.map((device) => {
    const who = (Object.keys(people) as (keyof typeof people)[]).find((name) => uuid(people[name].device) === device)!
    return [device, toBase64(cores[who].keyPackages(1)[0])]
  })) }))

  function worker(who: keyof typeof people, enabled = true, replacement?: { core: CoreClient; device: string }) {
    const core = replacement?.core ?? cores[who]
    const person = replacement ? { account: people[who].account, device: replacement.device } : people[who]
    const engine = new Engine(() => {}, { restrictedChannels: enabled })
    const values = new Map<string, unknown>()
    const send = vi.fn()
    engine['account'] = { accountId: person.account, deviceId: person.device, username: who, displayName: who, token: '' }
    engine['core'] = core
    engine['connection'] = 'online'
    engine['ws'] = { close: vi.fn(), send, readyState: WebSocket.OPEN } as unknown as Engine['ws']
    engine['topicReady'] = { socket: engine['ws']!, epoch: engine['draftEpoch'], accountId: person.account }
    engine['request'] = vi.fn(async () => undefined)
    engine['replenishKeyPackages'] = vi.fn(async () => undefined)
    engine['scheduleSync'] = vi.fn()
    engine['store'] = {
      getJson: vi.fn(async (key: string) => structuredClone(values.get(key))),
      putJson: vi.fn(async (key: string, value: unknown) => { values.set(key, structuredClone(value)) }),
      putBatch: vi.fn(async (entries: [string, Uint8Array][]) => { for (const [key, value] of entries) values.set(key, value.slice()) }),
    } as unknown as Engine['store']
    if (who !== 'outsider') engine['state'].conversations[parentId] = {
      id: parentId, name: 'Main group', admins: [people.alice.account], lastAt: 1,
      peers: [people.alice, people.bob, people.cathy].filter((peer) => peer.account !== person.account).map((peer) => peer.account),
    }
    const deliver = (conversationId: string, envelope: Uint8Array, welcome = false, messageId = randomId()) =>
      engine['onDeliver']({ conversationId: fromHex(conversationId), envelope, messageId, welcome } as Parameters<Engine['onDeliver']>[0])
    const summary = (id: string) => { const view = engine.view(); return view.phase === 'ready' ? view.conversations.find((c) => c.id === id) : undefined }
    return { core, engine, values, deliver, summary, send }
  }
  return { parentId, lookup, claim, worker }
}

describe('restricted channels with real MLS', () => {
  it('creates a separate encrypted conversation visible only to its invitee, then invites another parent member', async () => {
    const { parentId, claim, worker } = setup()
    const alice = worker('alice'), bob = worker('bob'), cathy = worker('cathy')
    const channelId = await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob'])
    expect(claim).toHaveBeenCalledWith('', [uuid(people.bob.device)])
    const initial = alice.engine['state'].outbox.slice()
    expect(initial).toHaveLength(2)
    expect(initial.every((item) => item.conversationId === channelId && item.silent && item.recipients.join() === people.bob.device)).toBe(true)
    expect(new TextDecoder().decode(fromBase64(initial[1].envelope))).not.toContain('Private channel')
    expect(() => cathy.core.receive(fromBase64(initial[0].envelope))).toThrow()
    expect(cathy.summary(channelId)).toBeUndefined()
    await bob.deliver(channelId, fromBase64(initial[0].envelope), true)
    await bob.deliver(channelId, fromBase64(initial[1].envelope))
    expect(bob.summary(channelId)).toMatchObject({ title: 'Private channel', channelParentId: parentId, channelSendPaused: false, canInviteToRestrictedChannel: false })
    expect(alice.summary(channelId)).toMatchObject({ canInviteToRestrictedChannel: true })
    const otherCommit = { conversationId: hex('ff'), commitHash: 'unresolved' }
    alice.engine['state'].pendingCommit = otherCommit
    await expect(alice.engine.inviteToRestrictedChannel(channelId, ['cathy'])).rejects.toThrow('membership is unavailable')
    expect(alice.engine['state'].pendingCommit).toBe(otherCommit)
    alice.engine['state'].pendingCommit = undefined
    const existing = new Set(bob.engine['state'].outbox)
    await bob.engine.sendText(channelId, 'Only here')
    const item = bob.engine['state'].outbox.find((entry) => entry.conversationId === channelId && !existing.has(entry))!
    expect(item.recipients).toEqual([people.alice.device])
    const text = fromBase64(item.envelope)
    expect(alice.core.receive(text).text).toBe('Only here')
    expect(() => cathy.core.receive(text)).toThrow()

    await alice.engine.renameGroup(channelId, 'Intermediate name')
    await bob.deliver(channelId, fromBase64(alice.engine['state'].outbox.at(-1)!.envelope))
    await alice.engine.renameGroup(channelId, 'Current private name')
    await bob.deliver(channelId, fromBase64(alice.engine['state'].outbox.at(-1)!.envelope))
    alice.engine['state'].outbox = []
    const sendCommit = alice.engine['sendCommit'].bind(alice.engine)
    alice.engine['sendCommit'] = vi.fn(async (pending, commit, recipients, welcome, members) => {
      expect(recipients).toEqual([people.bob.device])
      expect(welcome?.recipients).toEqual([people.cathy.device])
      alice.engine['request'] = vi.fn(async () => {
        const app = JSON.parse(new TextDecoder().decode(alice.values.get('app') as Uint8Array))
        expect(app.pendingCommit?.commitHash).toBe(pending.commitHash)
        await bob.deliver(channelId, commit)
        await cathy.deliver(channelId, welcome!.envelope, true)
        alice.engine['request'] = vi.fn(async () => undefined)
        return { kind: 'send_result', accepted: true } as Awaited<ReturnType<Engine['request']>>
      })
      return sendCommit(pending, commit, recipients, welcome, members)
    })
    await alice.engine.inviteToRestrictedChannel(channelId, ['cathy'])
    expect(cathy.summary(channelId)?.channelParentId).toBeUndefined()
    const info = alice.engine['state'].outbox.find((item) => item.conversationId === channelId)!
    await cathy.deliver(channelId, fromBase64(info.envelope))
    expect(cathy.summary(channelId)).toMatchObject({ title: 'Current private name', channelParentId: parentId })
    expect(cathy.engine['state'].conversations[channelId].channelNameRevision).toBe(2)
    expect(() => cathy.core.receive(text)).toThrow()
  })

  it('quarantines a marked Welcome across reload and blocks ordinary group traffic until binding', async () => {
    const { parentId, claim, worker } = setup()
    const alice = worker('alice'), bob = worker('bob'), cathy = worker('cathy')
    const id = await alice.engine.createRestrictedChannel(parentId, 'Bound title', ['bob'])
    const [welcome, binding] = alice.engine['state'].outbox
    const disabled = worker('bob', false, { core: CoreClient.restore(bob.core.snapshot()), device: people.bob.device })
    await disabled.deliver(id, fromBase64(welcome.envelope), true)
    await disabled.deliver(id, fromBase64(binding.envelope))
    expect(disabled.summary(id)).toBeUndefined()
    expect(disabled.engine['state'].outbox).toEqual([])
    expect(disabled.send).toHaveBeenCalledTimes(2)
    const disabledSaved = JSON.parse(new TextDecoder().decode(disabled.values.get('app') as Uint8Array)) as Engine['state']
    expect(disabledSaved.conversations[id].channelInfoCandidate).toMatchObject({ parentId, name: 'Bound title' })
    const enabled = worker('bob', true, { core: CoreClient.restore(disabled.core.snapshot()), device: people.bob.device })
    enabled.engine['state'] = disabledSaved
    enabled.engine['topicReady'] = undefined
    enabled.engine['request'] = vi.fn(async () => ({ kind: 'pong' }) as Awaited<ReturnType<Engine['request']>>)
    expect(enabled.summary(id)).toBeUndefined()
    await enabled.engine['finishTopicCatchup'](() => true)
    expect(enabled.summary(id)).toMatchObject({ title: 'Bound title', channelParentId: parentId, channelSendPaused: false })

    bob.engine['state'].syncedMeta[id] = { name: 'Untrusted directory title', admins: [people.bob.account] }
    await bob.deliver(id, fromBase64(welcome.envelope), true)
    expect(bob.summary(id)).toBeUndefined()
    expect(bob.engine['state'].outbox).toEqual([])
    expect(bob.engine['scheduleSync']).not.toHaveBeenCalled()
    await expect(bob.engine.sendText(id, 'Do not send')).rejects.toThrow('Channel membership is not verified')
    await expect(bob.engine.addMembers(id, ['cathy'])).rejects.toThrow('private channel invite')
    expect(claim).toHaveBeenCalledTimes(1)
    const idBytes = fromHex(id)
    const ordinary = alice.core.sendGroupInfo(idBytes, 'Untrusted group title', [fromHex(people.alice.account)], Date.now(), randomId())
    await bob.deliver(id, ordinary)
    const saved = JSON.parse(new TextDecoder().decode(bob.values.get('app') as Uint8Array)) as Engine['state']
    expect(saved.conversations[id]).toMatchObject({ channelMarked: true })
    expect(saved.conversations[id].name).toBeUndefined()
    expect(saved.conversations[id].admins).toBeUndefined()
    expect(bob.engine['directorySyncEligible'](saved.conversations[id])).toBe(false)
    const reloaded = worker('bob', true, { core: CoreClient.restore(bob.core.snapshot()), device: people.bob.device })
    reloaded.engine['state'] = structuredClone(saved)
    expect(reloaded.summary(id)).toBeUndefined()
    await reloaded.deliver(id, fromBase64(binding.envelope))
    expect(reloaded.summary(id)).toMatchObject({ title: 'Bound title', channelParentId: parentId, channelSendPaused: false })
    expect(cathy.summary(id)).toBeUndefined()
  })

  it('never sends a binding before its initial Welcome when a parent delivery pauses setup', async () => {
    const { parentId, worker } = setup()
    const alice = worker('alice')
    await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob'])
    const [welcome, binding] = alice.engine['state'].outbox
    const delivered: string[] = []
    alice.engine['request'] = vi.fn(async () => {
      delivered.push(alice.engine['sendingOutboxId']!)
      return { kind: 'send_result', accepted: true } as Awaited<ReturnType<Engine['request']>>
    })
    alice.engine['restrictedDeliveries'].set(parentId, 1)
    await alice.engine['flushOutbox']()
    expect(delivered).toEqual([])
    expect(alice.engine['state'].outbox).toEqual([welcome, binding])
    alice.engine['restrictedDeliveries'].delete(parentId)
    await alice.engine['flushOutbox']()
    expect(delivered).toEqual([welcome.messageId, binding.messageId])
    expect(alice.engine['state'].outbox).toEqual([])
  })

  it('settles only the original Welcome while an added parent device keeps channel traffic paused', async () => {
    const { parentId, claim, worker } = setup()
    const alice = worker('alice'), cathy = worker('cathy')
    const linkedDevice = hex('bd')
    const linked = new PendingClient().intoClient(makeIdentity(people.bob.account, linkedDevice))
    const id = await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob'])
    const [welcome, binding] = alice.engine['state'].outbox
    await alice.engine['lock']
    const parent = fromHex(parentId)
    const add = cathy.core.addMembers(parent, [linked.identity()], linked.keyPackages(1), randomId(), randomId())
    cathy.core.confirmCommit(parent)
    const ready = alice.engine['topicReady']
    alice.engine['topicReady'] = undefined
    await alice.deliver(parentId, add.commit)
    alice.engine['topicReady'] = ready
    expect(alice.summary(id)).toMatchObject({ channelSendPaused: true, canAddRestrictedChannelDevices: false })
    expect(welcome.recipients).toEqual([people.bob.device])
    let sends = 0
    alice.engine['request'] = vi.fn(async () => {
      sends++
      return { kind: 'send_result', accepted: true } as Awaited<ReturnType<Engine['request']>>
    })
    await alice.engine['flushOutbox']()
    expect(sends).toBe(1)
    expect(alice.engine['state'].outbox).toEqual([binding])
    expect(alice.summary(id)).toMatchObject({ channelSendPaused: true, canAddRestrictedChannelDevices: true })
    claim.mockResolvedValueOnce({ key_packages: { [uuid(linkedDevice)]: toBase64(linked.keyPackages(1)[0]) } })
    await alice.engine.addRestrictedChannelDevices(id)
    expect(alice.summary(id)).toMatchObject({ channelSendPaused: false, canAddRestrictedChannelDevices: false })
    expect(alice.engine['state'].outbox).not.toContain(binding)
  })

  it('leases large rosters in bounded requests and aborts on an incomplete batch', async () => {
    const { claim, worker } = setup()
    const alice = worker('alice')
    const devices = Array.from({ length: 201 }, (_, i) => ({ account: people.bob.account, device: i.toString(16).padStart(32, '0') }))
    const peopleToAdd = [{ username: 'bob', account: people.bob.account }]
    alice.engine['checkIdentities'] = vi.fn()
    const complete = Object.fromEntries(devices.slice(0, 200).map(({ device }) => [uuid(device), 'AA==']))
    claim.mockResolvedValueOnce({ key_packages: complete }).mockResolvedValueOnce({ key_packages: {} })
    await expect(alice.engine['claimRestrictedInvitees'](devices, peopleToAdd)).rejects.toThrow('Its keys may be unavailable, or this device may have reached its claim limit')
    expect(claim.mock.calls.map(([, batch]) => batch.length)).toEqual([200, 1])
    await expect(alice.engine['claimRestrictedInvitees']([devices[0], devices[0]], peopleToAdd)).rejects.toThrow('Invalid parent group device roster')
    expect(claim).toHaveBeenCalledTimes(2)
    expect(alice.engine['state'].pendingCommit).toBeUndefined()
  })

  it('explicitly admits linked devices of current channel members without transferring earlier history', async () => {
    const { parentId, claim, worker } = setup()
    const alice = worker('alice'), bob = worker('bob'), cathy = worker('cathy')
    const bobDevice = hex('be'), cathyDevice = hex('ce')
    const bobLinked = worker('bob', true, { core: new PendingClient().intoClient(makeIdentity(people.bob.account, bobDevice)), device: bobDevice })
    const cathyLinked = worker('cathy', true, { core: new PendingClient().intoClient(makeIdentity(people.cathy.account, cathyDevice)), device: cathyDevice })
    const id = await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob'])
    const [welcome, binding] = alice.engine['state'].outbox
    await bob.deliver(id, fromBase64(welcome.envelope), true)
    await bob.deliver(id, fromBase64(binding.envelope))
    alice.engine['state'].outbox = []
    await alice.engine.sendText(id, 'Queued before admission')
    const oldText = alice.engine['state'].outbox.at(-1)!
    const parent = fromHex(parentId)
    const parentAdd = alice.core.addMembers(parent, [bobLinked.core.identity(), cathyLinked.core.identity()],
      [...bobLinked.core.keyPackages(1), ...cathyLinked.core.keyPackages(1)], randomId(), randomId())
    alice.core.confirmCommit(parent)
    await bob.deliver(parentId, parentAdd.commit)
    await cathy.deliver(parentId, parentAdd.commit)
    bobLinked.core.receive(parentAdd.welcome)
    cathyLinked.core.receive(parentAdd.welcome)

    expect(alice.summary(id)).toMatchObject({ channelSendPaused: true, canAddRestrictedChannelDevices: true, canInviteToRestrictedChannel: false })
    expect(bob.summary(id)).toMatchObject({ channelSendPaused: true, canAddRestrictedChannelDevices: false })
    const disabled = worker('alice', false)
    disabled.engine['state'].conversations[id] = structuredClone(alice.engine['state'].conversations[id])
    expect(disabled.summary(id)).toBeUndefined()
    await expect(disabled.engine.addRestrictedChannelDevices(id)).rejects.toThrow('No eligible')
    await expect(bob.engine.addRestrictedChannelDevices(id)).rejects.toThrow('No eligible')
    await expect(alice.engine.sendText(id, 'Not yet')).rejects.toThrow('Channel sends are paused')
    expect(bobLinked.summary(id)).toBeUndefined()
    expect(cathyLinked.summary(id)).toBeUndefined()

    claim.mockClear()
    const ready = alice.engine['topicReady']
    claim.mockImplementationOnce(async () => {
      alice.engine['topicReady'] = undefined
      return { key_packages: { [uuid(bobDevice)]: toBase64(bobLinked.core.keyPackages(1)[0]) } }
    })
    await expect(alice.engine.addRestrictedChannelDevices(id)).rejects.toThrow('Channel membership changed')
    expect(alice.engine['state'].outbox).toContain(oldText)
    alice.engine['topicReady'] = ready

    const claimLinkedKey = async () => ({ key_packages: { [uuid(bobDevice)]: toBase64(bobLinked.core.keyPackages(1)[0]) } })
    const persisted = () => JSON.parse(new TextDecoder().decode(alice.values.get('app') as Uint8Array)) as Engine['state']
    const oldRequest = vi.mocked(alice.engine['request'])
    oldRequest.mockClear()
    const socket = alice.engine['ws']
    const cancel = alice.engine['cancelRestrictedOutbox'].bind(alice.engine)
    alice.engine['cancelRestrictedOutbox'] = async (channel) => {
      await cancel(channel)
      alice.engine['ws'] = undefined
    }
    claim.mockImplementationOnce(claimLinkedKey)
    await expect(alice.engine.addRestrictedChannelDevices(id)).rejects.toThrow('Channel membership changed')
    expect(oldRequest).not.toHaveBeenCalled()
    expect(persisted().outbox.some((item) => item.messageId === oldText.messageId)).toBe(false)
    expect(persisted().pendingCommit).toBeUndefined()
    alice.engine['cancelRestrictedOutbox'] = cancel
    alice.engine['ws'] = socket

    claim.mockImplementationOnce(claimLinkedKey)
    const persistAdmission = alice.engine['persistRestrictedMembership'].bind(alice.engine)
    const saved: Array<string | undefined> = []
    let waiting: Promise<void> | undefined
    alice.engine['persistRestrictedMembership'] = vi.fn(async () => {
      if (!waiting && alice.engine['state'].pendingCommit?.invitees) {
        waiting = alice.deliver(parentId, cathy.core.sendText(parent, 'Delivery during admission', Date.now(), randomId()))
      }
      await persistAdmission()
      saved.push(persisted().pendingCommit?.commitHash)
    })
    await expect(alice.engine.addRestrictedChannelDevices(id)).rejects.toThrow('Channel membership changed')
    expect(saved).toEqual([expect.any(String), undefined])
    await waiting
    expect(oldRequest).not.toHaveBeenCalled()
    expect(alice.engine['state'].pendingCommit).toBeUndefined()

    claim.mockImplementationOnce(claimLinkedKey)
    const commit = alice.engine['sendCommit'].bind(alice.engine)
    alice.engine['sendCommit'] = vi.fn(async (pending, staged, recipients, admission, members, canSend) => {
      expect(recipients).toEqual([people.bob.device])
      expect(admission?.recipients).toEqual([bobDevice])
      expect(members).toEqual(expect.arrayContaining([people.alice.device, people.bob.device, bobDevice]))
      expect(members).toHaveLength(3)
      alice.engine['request'] = vi.fn(async () => {
        await bob.deliver(id, staged)
        await bobLinked.deliver(id, admission!.envelope, true)
        expect(() => cathyLinked.core.receive(admission!.envelope)).toThrow()
        alice.engine['request'] = vi.fn(async () => undefined)
        return { kind: 'send_result', accepted: true } as Awaited<ReturnType<Engine['request']>>
      })
      return commit(pending, staged, recipients, admission, members, canSend)
    })
    await alice.engine.addRestrictedChannelDevices(id)
    expect(claim.mock.calls).toEqual(Array.from({ length: 4 }, () => ['', [uuid(bobDevice)]]))
    expect(alice.engine['state'].outbox).not.toContain(oldText)
    const nextBinding = alice.engine['state'].outbox.find((item) => item.restrictedChannelSetup === 'binding')!
    await bobLinked.deliver(id, fromBase64(nextBinding.envelope))
    expect(bobLinked.summary(id)).toMatchObject({ title: 'Private channel', channelParentId: parentId, channelSendPaused: false })
    expect(() => bobLinked.core.receive(fromBase64(oldText.envelope))).toThrow()
    await alice.engine.sendText(id, 'After explicit admission')
    const newText = fromBase64(alice.engine['state'].outbox.at(-1)!.envelope)
    expect(bobLinked.core.receive(newText).text).toBe('After explicit admission')
    expect(() => cathyLinked.core.receive(newText)).toThrow()
  })

  it('applies a parent removal during a key claim before it can admit a device', async () => {
    const { parentId, claim, worker } = setup()
    const alice = worker('alice'), cathy = worker('cathy')
    const linkedDevice = hex('bd')
    const linked = new PendingClient().intoClient(makeIdentity(people.bob.account, linkedDevice))
    const id = await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob'])
    alice.engine['state'].outbox = []
    vi.mocked(alice.engine['request']).mockClear()
    const parent = fromHex(parentId)
    const add = cathy.core.addMembers(parent, [linked.identity()], linked.keyPackages(1), randomId(), randomId())
    cathy.core.confirmCommit(parent)
    await alice.deliver(parentId, add.commit)
    expect(alice.summary(id)?.canAddRestrictedChannelDevices).toBe(true)
    claim.mockImplementationOnce(async () => {
      const removed = cathy.core.removeMembers(parent, [linked.identity()], randomId())
      cathy.core.confirmCommit(parent)
      await alice.deliver(parentId, removed.commit)
      return { key_packages: { [uuid(linkedDevice)]: toBase64(linked.keyPackages(1)[0]) } }
    })
    await expect(alice.engine.addRestrictedChannelDevices(id)).rejects.toThrow('Channel membership changed')
    expect(alice.engine['request']).not.toHaveBeenCalled()
    expect(alice.engine['state'].pendingCommit).toBeUndefined()
    expect(alice.summary(id)).toMatchObject({ channelSendPaused: false, canAddRestrictedChannelDevices: false })
  })

  it('retries confirmed-unsent invitations after two queued parent messages without claiming again', async () => {
    const { parentId, claim, worker } = setup()
    const alice = worker('alice'), cathy = worker('cathy')
    const id = await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob'])
    alice.engine['state'].outbox = []
    claim.mockClear()
    const original = alice.engine['persistRestrictedMembership'].bind(alice.engine)
    const incoming: Promise<void>[] = []
    const staged: (string | undefined)[] = []
    alice.engine['persistRestrictedMembership'] = async () => {
      const hash = alice.engine['state'].pendingCommit?.commitHash
      if (hash && incoming.length < 2) {
        incoming.push(alice.deliver(parentId, cathy.core.sendText(fromHex(parentId), 'Parent message', Date.now(), randomId())))
      }
      await original()
      staged.push(hash)
    }
    let admissionRequests = 0
    const request = vi.fn(async () => {
      if (alice.engine['state'].pendingCommit?.conversationId === id) admissionRequests++
      return { kind: 'send_result', accepted: true } as Awaited<ReturnType<Engine['request']>>
    })
    alice.engine['request'] = request
    await alice.engine.inviteToRestrictedChannel(id, ['cathy'])
    await Promise.all(incoming)
    expect(claim).toHaveBeenCalledExactlyOnceWith('', [uuid(people.cathy.device)])
    expect(staged).toEqual([expect.any(String), undefined, expect.any(String), undefined, expect.any(String)])
    expect((alice.core.members(fromHex(id)) as Uint8Array[]).map(toHex)).toContain(toHex(identity(people.cathy)))
    expect(admissionRequests).toBe(1)
  })

  it('keeps an ambiguous final send pending instead of retrying it', async () => {
    const { parentId, claim, worker } = setup()
    const alice = worker('alice'), cathy = worker('cathy')
    const id = await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob'])
    alice.engine['state'].outbox = []
    claim.mockClear()
    const original = alice.engine['persistRestrictedMembership'].bind(alice.engine)
    const incoming: Promise<void>[] = []
    alice.engine['persistRestrictedMembership'] = async () => {
      if (alice.engine['state'].pendingCommit?.commitHash && incoming.length < 2) {
        incoming.push(alice.deliver(parentId, cathy.core.sendText(fromHex(parentId), 'Parent message', Date.now(), randomId())))
      }
      await original()
    }
    const request = vi.fn(async () => undefined)
    alice.engine['request'] = request
    await expect(alice.engine.inviteToRestrictedChannel(id, ['cathy'])).rejects.toThrow()
    await Promise.all(incoming)
    expect(claim).toHaveBeenCalledExactlyOnceWith('', [uuid(people.cathy.device)])
    expect(request).toHaveBeenCalledTimes(1)
    expect(alice.engine['state'].pendingCommit?.conversationId).toBe(id)
  })

  it('reports a busy channel after three unsent attempts without sending', async () => {
    const { parentId, claim, worker } = setup()
    const alice = worker('alice'), cathy = worker('cathy')
    const id = await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob'])
    alice.engine['state'].outbox = []
    claim.mockClear()
    const original = alice.engine['persistRestrictedMembership'].bind(alice.engine)
    const incoming: Promise<void>[] = []
    alice.engine['persistRestrictedMembership'] = async () => {
      if (alice.engine['state'].pendingCommit?.commitHash && incoming.length < 3) {
        incoming.push(alice.deliver(parentId, cathy.core.sendText(fromHex(parentId), 'Parent message', Date.now(), randomId())))
      }
      await original()
    }
    const request = vi.fn()
    alice.engine['request'] = request
    await expect(alice.engine.inviteToRestrictedChannel(id, ['cathy'])).rejects.toThrow('The channel is busy')
    await Promise.all(incoming)
    expect(incoming).toHaveLength(3)
    expect(claim).toHaveBeenCalledExactlyOnceWith('', [uuid(people.cathy.device)])
    expect(request).not.toHaveBeenCalled()
    expect(alice.engine['state'].pendingCommit).toBeUndefined()
  })

  it('stops a retry when a parent removal arrives during the second staging write', async () => {
    const { parentId, claim, worker } = setup()
    const alice = worker('alice'), cathy = worker('cathy')
    const id = await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob'])
    alice.engine['state'].outbox = []
    claim.mockClear()
    const original = alice.engine['persistRestrictedMembership'].bind(alice.engine)
    const incoming: Promise<void>[] = []
    alice.engine['persistRestrictedMembership'] = async () => {
      if (alice.engine['state'].pendingCommit?.commitHash && incoming.length < 2) {
        const parent = fromHex(parentId)
        if (!incoming.length) {
          incoming.push(alice.deliver(parentId, cathy.core.sendText(parent, 'Parent message', Date.now(), randomId())))
        } else {
          const removed = cathy.core.removeMembers(parent, [identity(people.alice)], randomId())
          cathy.core.confirmCommit(parent)
          incoming.push(alice.deliver(parentId, removed.commit))
        }
      }
      await original()
    }
    const request = vi.fn()
    alice.engine['request'] = request
    await expect(alice.engine.inviteToRestrictedChannel(id, ['cathy'])).rejects.toThrow('Channel membership changed')
    await Promise.all(incoming)
    expect(claim).toHaveBeenCalledExactlyOnceWith('', [uuid(people.cathy.device)])
    expect(request).not.toHaveBeenCalled()
    expect(alice.engine['state'].pendingCommit).toBeUndefined()
  })

  it('does not send a regular channel invitation if a parent removal arrives during the claim', async () => {
    const { parentId, claim, worker } = setup()
    const alice = worker('alice'), cathy = worker('cathy')
    const id = await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob'])
    alice.engine['state'].outbox = []
    vi.mocked(alice.engine['request']).mockClear()
    claim.mockImplementationOnce(async () => {
      const keys = cathy.core.keyPackages(1)
      const parent = fromHex(parentId)
      // Alice gets an authenticated self-removal commit from Cathy.
      const removed = cathy.core.removeMembers(parent, [identity(people.alice)], randomId())
      cathy.core.confirmCommit(parent)
      await alice.deliver(parentId, removed.commit)
      return { key_packages: { [uuid(people.cathy.device)]: toBase64(keys[0]) } }
    })
    await expect(alice.engine.inviteToRestrictedChannel(id, ['cathy'])).rejects.toThrow('Channel membership changed')
    expect(alice.engine['request']).not.toHaveBeenCalled()
    expect(alice.engine['state'].pendingCommit).toBeUndefined()
  })

  it.each(['stored', 'write failed'])('hands off device reconciliation after a restored parent Welcome (%s)', async (storage) => {
    const { parentId, worker } = setup()
    const alice = worker('alice')
    const replacementDevice = hex('bf')
    const replacementCore = new PendingClient().intoClient(makeIdentity(people.bob.account, replacementDevice))
    const restored = worker('bob', true, { device: replacementDevice, core: replacementCore })
    const parent = fromHex(parentId)
    restored.engine['state'].conversations[parentId].status = 'restoring'
    const directory = vi.spyOn(api, 'devicesOf').mockResolvedValue({ devices: {
      [uuid(people.alice.account)]: [uuid(people.alice.device)],
      [uuid(people.cathy.account)]: [uuid(people.cathy.device)],
    } })
    vi.spyOn(api, 'devices').mockResolvedValue({ devices: [{
      device_id: uuid(replacementDevice), current: true, added_on: '', last_seen_on: null,
    }] })
    await restored.engine['syncOwnDevices']()
    expect(directory).not.toHaveBeenCalled()
    expect(restored.engine['scheduleSync']).not.toHaveBeenCalled()

    const add = alice.core.addMembers(parent, [replacementCore.identity()], replacementCore.keyPackages(1), randomId(), randomId())
    alice.core.confirmCommit(parent)
    restored.send.mockClear()
    if (storage === 'write failed') {
      vi.mocked(restored.engine['store']!.putBatch).mockRejectedValueOnce(new Error('write failed'))
      await expect(restored.deliver(parentId, add.welcome, true)).rejects.toThrow('write failed')
      expect(restored.engine['deliveryFenced']).toBe(true)
      expect(restored.engine['scheduleSync']).not.toHaveBeenCalled()
      expect(restored.send).not.toHaveBeenCalled()
      return
    }
    await restored.deliver(parentId, add.welcome, true)
    expect(restored.core.isActive(parent)).toBe(true)
    expect(restored.engine['scheduleSync']).toHaveBeenCalledTimes(1)
    expect(restored.engine['restrictedRoster'](parentId)).toContainEqual(people.bob)

    // Exercise the pass queued by the Welcome. The restored device now owns
    // reconciliation of its account and must remove the old leaf from the parent.
    restored.engine['request'] = vi.fn(async () => ({ kind: 'send_result', accepted: true }) as Awaited<ReturnType<Engine['request']>>)
    await restored.engine['syncOwnDevices']()
    expect(restored.engine['restrictedRoster'](parentId)).not.toContainEqual(people.bob)
    expect(restored.engine['restrictedRoster'](parentId)).toContainEqual({ account: people.bob.account, device: replacementDevice })
  })

  it('requires a fresh invitation after restore replaces every old child leaf of an account', async () => {
    const { parentId, claim, worker } = setup()
    const alice = worker('alice'), bob = worker('bob'), cathy = worker('cathy')
    const restoredDevice = hex('bf')
    const restored = worker('bob', true, { device: restoredDevice, core: new PendingClient().intoClient(makeIdentity(people.bob.account, restoredDevice)) })
    const id = await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob'])
    const [welcome, binding] = alice.engine['state'].outbox
    await bob.deliver(id, fromBase64(welcome.envelope), true)
    await bob.deliver(id, fromBase64(binding.envelope))
    alice.engine['state'].outbox = []
    const oldText = alice.core.sendText(fromHex(id), 'From the old child epoch', Date.now(), randomId())
    const ready = alice.engine['topicReady']
    alice.engine['topicReady'] = undefined
    const parent = fromHex(parentId)
    const add = cathy.core.addMembers(parent, [restored.core.identity()], restored.core.keyPackages(1), randomId(), randomId())
    cathy.core.confirmCommit(parent)
    await alice.deliver(parentId, add.commit)
    restored.core.receive(add.welcome)
    const revoke = cathy.core.removeMembers(parent, [bob.core.identity()], randomId())
    cathy.core.confirmCommit(parent)
    await alice.deliver(parentId, revoke.commit)
    restored.core.receive(revoke.commit)
    expect(alice.summary(id)).toMatchObject({ channelSendPaused: true, canAddRestrictedChannelDevices: false })
    expect(restored.summary(id)).toBeUndefined()

    alice.engine['topicReady'] = ready
    const relay = () => ({ kind: 'send_result', accepted: true } as Awaited<ReturnType<Engine['request']>>)
    const commit = alice.engine['sendCommit'].bind(alice.engine)
    alice.engine['sendCommit'] = vi.fn(async (pending, staged, recipients, admission, members) => {
      expect(admission).toBeUndefined()
      expect(members).toEqual([people.alice.device])
      alice.engine['request'] = vi.fn(async () => {
        await bob.deliver(id, staged)
        alice.engine['request'] = vi.fn(async () => undefined)
        return relay()
      })
      return commit(pending, staged, recipients, admission, members)
    })
    await alice.engine['repairRestrictedChannels']()
    expect(alice.summary(id)).toMatchObject({ channelSendPaused: false, canAddRestrictedChannelDevices: false, canInviteToRestrictedChannel: true })
    expect(bob.summary(id)).toMatchObject({ status: 'removed', channelSendPaused: true })
    await expect(alice.engine.addRestrictedChannelDevices(id)).rejects.toThrow('No eligible')
    expect(restored.summary(id)).toBeUndefined()

    claim.mockClear()
    claim.mockImplementationOnce(async () => ({ key_packages: { [uuid(restoredDevice)]: toBase64(restored.core.keyPackages(1)[0]) } }))
    alice.engine['sendCommit'] = vi.fn(async (pending, staged, recipients, admission, members) => {
      expect(admission?.recipients).toEqual([restoredDevice])
      alice.engine['request'] = vi.fn(async () => {
        await restored.deliver(id, admission!.envelope, true)
        alice.engine['request'] = vi.fn(async () => undefined)
        return relay()
      })
      return commit(pending, staged, recipients, admission, members)
    })
    await alice.engine.inviteToRestrictedChannel(id, ['bob'])
    expect(claim).toHaveBeenCalledExactlyOnceWith('', [uuid(restoredDevice)])
    await restored.deliver(id, fromBase64(alice.engine['state'].outbox.at(-1)!.envelope))
    expect(restored.summary(id)).toMatchObject({ title: 'Private channel', channelSendPaused: false })
    expect(() => restored.core.receive(oldText)).toThrow()
    const next = alice.core.sendText(fromHex(id), 'After the fresh invitation', Date.now(), randomId())
    expect(restored.core.receive(next).text).toBe('After the fresh invitation')
    expect(() => bob.core.receive(next)).toThrow()
  })

  it('renames in the child only using current parent authority and ignores stale or unauthorized names', async () => {
    const { parentId, worker } = setup()
    const alice = worker('alice'), bob = worker('bob'), cathy = worker('cathy')
    const id = await alice.engine.createRestrictedChannel(parentId, 'Original', ['bob'])
    const [welcome, binding] = alice.engine['state'].outbox
    await bob.deliver(id, fromBase64(welcome.envelope), true)
    await bob.deliver(id, fromBase64(binding.envelope))
    const childRoster = bob.engine['restrictedRoster'](id)
    const roles = [...bob.engine['state'].conversations[id].admins!]
    expect(bob.summary(id)?.canRenameRestrictedChannel).toBe(false)
    await expect(bob.engine.renameGroup(id, 'Unauthorized')).rejects.toThrow('Channel renaming is unavailable')
    await expect(alice.engine.renameGroup(id, 'é'.repeat(257))).rejects.toThrow('512 UTF-8 bytes')
    await alice.engine.renameGroup(id, '  Updated  ')
    const renamed = alice.engine['state'].outbox.at(-1)!
    expect(renamed).toMatchObject({ conversationId: id, recipients: [people.bob.device], silent: true })
    expect(() => cathy.core.receive(fromBase64(renamed.envelope))).toThrow()
    expect(cathy.summary(id)).toBeUndefined()
    await bob.deliver(id, fromBase64(renamed.envelope))
    expect(bob.summary(id)).toMatchObject({ id, title: 'Updated', channelParentId: parentId })
    const info = (core: CoreClient, name: string, revision: number) => core.sendRestrictedChannelInfo(
      fromHex(id), fromHex(parentId), name, revision, Date.now(), randomId())
    await bob.deliver(id, info(alice.core, 'Legacy snapshot', 0))
    await bob.deliver(id, info(alice.core, 'A stale tie', 1))
    await bob.deliver(parentId, info(alice.core, 'Incorrect outer route', 99))
    await bob.deliver(id, alice.core.sendRestrictedChannelInfo(fromHex(id), fromHex(hex('ff')), 'Incorrect parent', 99, Date.now(), randomId()))
    expect(bob.summary(id)?.title).toBe('Updated')
    const outboxLength = alice.engine['state'].outbox.length
    await alice.engine.renameGroup(id, ' Updated ')
    expect(alice.engine['state'].outbox).toHaveLength(outboxLength)

    // The new parent admin is not the creator or a child-local admin.
    for (const member of [alice, bob, cathy]) member.engine['state'].conversations[parentId].admins = [people.bob.account, people.cathy.account]
    await expect(alice.engine.renameGroup(id, 'Demoted creator')).rejects.toThrow('Channel renaming is unavailable')
    await expect(cathy.engine.renameGroup(id, 'Parent only')).rejects.toThrow()
    await bob.deliver(id, info(alice.core, 'Forged after demotion', 99))
    expect(bob.summary(id)?.title).toBe('Updated')
    expect(bob.summary(id)?.canRenameRestrictedChannel).toBe(true)
    await bob.engine.renameGroup(id, 'Renamed by parent admin')
    await alice.deliver(id, fromBase64(bob.engine['state'].outbox.at(-1)!.envelope))
    expect(alice.summary(id)?.title).toBe('Renamed by parent admin')
    await bob.engine.renameGroup(id, 'é'.repeat(256))
    await alice.deliver(id, fromBase64(bob.engine['state'].outbox.at(-1)!.envelope))
    expect(alice.summary(id)?.title).toBe('é'.repeat(256))
    expect(bob.engine['restrictedRoster'](id)).toEqual(childRoster)
    expect(bob.engine['state'].conversations[id].admins).toEqual(roles)
  })

  it('reconciles a deferred name when a local membership commit settles', async () => {
    const { parentId, worker } = setup()
    const alice = worker('alice'), bob = worker('bob'), cathy = worker('cathy')
    const id = await alice.engine.createRestrictedChannel(parentId, 'Original', ['bob'])
    const [welcome, binding] = alice.engine['state'].outbox
    await bob.deliver(id, fromBase64(welcome.envelope), true)
    await bob.deliver(id, fromBase64(binding.envelope))
    bob.core.removeMembers(fromHex(parentId), [identity(people.cathy)], randomId())
    const pending = { conversationId: parentId, commitHash: 'accepted' }
    bob.engine['state'].pendingCommit = pending
    await alice.engine.renameGroup(id, 'Deferred name')
    await bob.deliver(id, fromBase64(alice.engine['state'].outbox.at(-1)!.envelope))
    expect(bob.summary(id)?.title).toBe('Original')
    expect(bob.engine['state'].conversations[id].channelRenameCandidate).toMatchObject({ name: 'Deferred name' })
    await bob.engine['finishCommit'](pending)
    expect(bob.summary(id)?.title).toBe('Deferred name')
    const persisted = JSON.parse(new TextDecoder().decode(bob.values.get('app') as Uint8Array))
    expect(persisted.conversations[id]).toMatchObject({ name: 'Deferred name', channelNameRevision: 1 })
    expect(cathy.summary(id)).toBeUndefined()
  })

  it('resolves equal rename revisions the same way in either delivery order', async () => {
    const { parentId, worker } = setup()
    const alice = worker('alice'), bob = worker('bob'), cathy = worker('cathy')
    const id = await alice.engine.createRestrictedChannel(parentId, 'Original', ['bob', 'cathy'])
    const [welcome, binding] = alice.engine['state'].outbox
    for (const member of [bob, cathy]) {
      await member.deliver(id, fromBase64(welcome.envelope), true)
      await member.deliver(id, fromBase64(binding.envelope))
    }
    const info = (name: string) => alice.core.sendRestrictedChannelInfo(fromHex(id), fromHex(parentId), name, 1, Date.now(), randomId())
    const a = info('Alpha'), z = info('Zulu')
    await bob.deliver(id, a)
    await bob.deliver(id, z)
    await cathy.deliver(id, z)
    await cathy.deliver(id, a)
    expect(bob.summary(id)?.title).toBe('Zulu')
    expect(cathy.summary(id)?.title).toBe('Zulu')
  })

  it('does not expose queued name metadata to another outbox flush before persistence', async () => {
    const { parentId, worker } = setup()
    const alice = worker('alice')
    const id = await alice.engine.createRestrictedChannel(parentId, 'Original', ['bob'])
    await vi.waitFor(() => expect(alice.engine['flushing']).toBe(false))
    alice.engine['state'].outbox = []
    const request = vi.mocked(alice.engine['request'])
    request.mockClear()
    let release!: () => void
    const writing = new Promise<void>((resolve) => { release = resolve })
    vi.mocked(alice.engine['store']!.putBatch).mockImplementationOnce(() => writing)
    const rename = alice.engine.renameGroup(id, 'Persist first')
    try {
      await vi.waitFor(() => expect(alice.engine['state'].outbox).toHaveLength(1))
      await alice.engine['flushOutbox']()
      expect(request).not.toHaveBeenCalled()
      expect(alice.summary(id)?.title).toBe('Original')
    } finally {
      release()
      await rename
    }
    expect(alice.summary(id)?.title).toBe('Persist first')
  })

  it('does not publish or send a local rename if encrypted state persistence fails', async () => {
    const { parentId, worker } = setup()
    const alice = worker('alice')
    const id = await alice.engine.createRestrictedChannel(parentId, 'Original', ['bob'])
    alice.send.mockClear()
    vi.mocked(alice.engine['store']!.putBatch).mockRejectedValueOnce(new Error('write failed'))
    await expect(alice.engine.renameGroup(id, 'Not durable')).rejects.toThrow('write failed')
    expect(alice.summary(id)?.title).toBe('Original')
    expect(alice.engine['deliveryFenced']).toBe(true)
    expect(alice.send).not.toHaveBeenCalled()
  })

  it('does not publish or acknowledge a rename if encrypted state persistence fails', async () => {
    const { parentId, worker } = setup()
    const alice = worker('alice'), bob = worker('bob')
    const id = await alice.engine.createRestrictedChannel(parentId, 'Original', ['bob'])
    const [welcome, binding] = alice.engine['state'].outbox
    await bob.deliver(id, fromBase64(welcome.envelope), true)
    await bob.deliver(id, fromBase64(binding.envelope))
    await alice.engine.renameGroup(id, 'New name')
    const update = alice.engine['state'].outbox.at(-1)!
    bob.send.mockClear()
    vi.mocked(bob.engine['store']!.putBatch).mockRejectedValueOnce(new Error('write failed'))
    await expect(bob.deliver(id, fromBase64(update.envelope))).rejects.toThrow('write failed')
    expect(bob.summary(id)?.title).toBe('Original')
    expect(bob.engine['deliveryFenced']).toBe(true)
    expect(bob.send).not.toHaveBeenCalled()
  })

  it('keeps a revocation through parent rejoin, then repairs exact child membership with no admin in the child', async () => {
    const { parentId, worker } = setup()
    const alice = worker('alice'), bob = worker('bob'), cathy = worker('cathy')
    const channelId = await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob', 'cathy'])
    const [welcome, info] = alice.engine['state'].outbox
    for (const member of [bob, cathy]) {
      await member.deliver(channelId, fromBase64(welcome.envelope), true)
      await member.deliver(channelId, fromBase64(info.envelope))
    }
    // Model the creator leaving the child and a parent-only admin managing the parent.
    const child = fromHex(channelId), parent = fromHex(parentId)
    const leaveChild = bob.core.removeMembers(child, [identity(people.alice)], randomId())
    bob.core.confirmCommit(child)
    alice.core.receive(leaveChild.commit)
    await cathy.deliver(channelId, leaveChild.commit)
    await bob.engine.sendText(channelId, 'Queued before removal')
    const queued = bob.engine['state'].outbox.find((item) => item.conversationId === channelId && !item.silent)!
    expect(queued).toBeDefined()

    bob.engine['topicReady'] = undefined
    const removal = alice.core.removeMembers(parent, [identity(people.cathy)], randomId())
    alice.core.confirmCommit(parent)
    await bob.deliver(parentId, removal.commit)
    await cathy.deliver(parentId, removal.commit)
    const persisted = JSON.parse(new TextDecoder().decode(bob.values.get('app') as Uint8Array))
    expect(persisted.conversations[channelId].channelRevokedDevices).toEqual([people.cathy.device])
    expect(bob.engine['state'].outbox).not.toContain(queued)
    const rejoin = alice.core.addMembers(parent, [identity(people.cathy)], cathy.core.keyPackages(1), randomId(), randomId())
    alice.core.confirmCommit(parent)
    await bob.deliver(parentId, rejoin.commit)
    expect(bob.engine['restrictedRoster'](parentId)).toContainEqual(people.cathy)
    expect(bob.summary(channelId)?.channelSendPaused).toBe(true)
    expect(cathy.summary(channelId)?.channelSendPaused).toBe(true)

    const sendCommit = bob.engine['sendCommit'].bind(bob.engine)
    bob.engine['sendCommit'] = vi.fn(async (pending, commit, recipients, welcome, members) => {
      expect(pending.conversationId).toBe(channelId)
      expect(new Set(recipients)).toEqual(new Set([people.bob.device, people.cathy.device]))
      expect(members).toEqual([people.bob.device])
      expect(welcome).toBeUndefined()
      await cathy.deliver(channelId, commit)
      bob.engine['request'] = vi.fn(async () => ({ kind: 'send_result', accepted: true }) as Awaited<ReturnType<Engine['request']>>)
      return sendCommit(pending, commit, recipients, welcome, members)
    })
    await bob.engine['repairRestrictedChannels']()
    expect(bob.engine['sendCommit']).not.toHaveBeenCalled()
    bob.engine['topicReady'] = { socket: bob.engine['ws']!, epoch: bob.engine['draftEpoch'], accountId: people.bob.account }
    await bob.engine['repairRestrictedChannels']()
    expect(bob.engine['sendCommit']).toHaveBeenCalledTimes(1)
    expect(bob.summary(channelId)?.channelSendPaused).toBe(false)
    expect(cathy.summary(channelId)).toMatchObject({ status: 'removed', channelSendPaused: true })
    expect(() => cathy.core.receive(bob.core.sendText(child, 'After repair', Date.now(), randomId()))).toThrow()
  })

  it('repairs a revoked linked device without removing the retained device of the same account', async () => {
    const { parentId, claim, worker } = setup()
    const alice = worker('alice'), bob = worker('bob'), cathy = worker('cathy')
    const tabletId = hex('bc')
    const tabletIdentity = makeIdentity(people.bob.account, tabletId)
    const tablet = new PendingClient().intoClient(tabletIdentity)
    const parent = fromHex(parentId)
    const link = alice.core.addMembers(parent, [tabletIdentity], tablet.keyPackages(1), randomId(), randomId())
    alice.core.confirmCommit(parent)
    await bob.deliver(parentId, link.commit)
    tablet.receive(link.welcome)
    claim.mockImplementation(async (_, devices) => ({ key_packages: Object.fromEntries(devices.map((device) => [
      device, toBase64((device === uuid(tabletId) ? tablet : bob.core).keyPackages(1)[0]),
    ])) }))
    const channelId = await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob'])
    const child = fromHex(channelId)
    const [welcome, info] = alice.engine['state'].outbox
    expect(new Set(welcome.recipients)).toEqual(new Set([people.bob.device, tabletId]))
    tablet.receive(fromBase64(welcome.envelope))
    await bob.deliver(channelId, fromBase64(welcome.envelope), true)
    await bob.deliver(channelId, fromBase64(info.envelope))
    // The relay accepted the delivered Welcome. Keep only its binding queued
    // to exercise replacement of the binding after the linked device is removed.
    vi.mocked(alice.engine['request']).mockResolvedValueOnce(
      { kind: 'send_result', accepted: true } as Awaited<ReturnType<Engine['request']>>,
    )
    await alice.engine['flushOutbox']()
    expect(alice.engine['state'].outbox).toEqual([info])

    alice.engine['topicReady'] = undefined
    const revoke = bob.core.removeMembers(parent, [tabletIdentity], randomId())
    bob.core.confirmCommit(parent)
    await alice.deliver(parentId, revoke.commit)
    expect(alice.summary(channelId)?.channelSendPaused).toBe(true)
    const sendCommit = alice.engine['sendCommit'].bind(alice.engine)
    alice.engine['sendCommit'] = vi.fn(async (pending, commit, recipients, welcome, members) => {
      expect(new Set(recipients)).toEqual(new Set([people.alice.device, people.bob.device, tabletId]))
      expect(new Set(members)).toEqual(new Set([people.alice.device, people.bob.device]))
      expect(welcome).toBeUndefined()
      tablet.receive(commit)
      await bob.deliver(channelId, commit)
      // The relay accepted it, but this request lost its reply.
      alice.engine['request'] = vi.fn(async () => undefined)
      return sendCommit(pending, commit, recipients, welcome, members)
    })
    alice.engine['topicReady'] = { socket: alice.engine['ws']!, epoch: alice.engine['draftEpoch'], accountId: people.alice.account }
    await alice.engine['repairRestrictedChannels']()
    expect(alice.engine['sendCommit']).toHaveBeenCalledTimes(1)
    const receipt = alice.engine['state'].pendingCommit?.repairReceipt
    expect(receipt).toBeDefined()
    const successor = bob.core.addMembers(child, [identity(people.cathy)], cathy.core.keyPackages(1), randomId(), randomId())
    bob.core.confirmCommit(child)
    vi.spyOn(api, 'groupEpoch').mockResolvedValue({ last_commit_hash: toBase64(successor.commitHash), epoch: 2 })
    await alice.engine['resolvePendingCommit']()
    expect(alice.engine['state'].pendingCommit?.repairReceipt).toEqual(receipt)
    alice.engine['topicReady'] = undefined
    alice.engine['request'] = vi.fn(async () => ({ kind: 'pong' }) as Awaited<ReturnType<Engine['request']>>)
    await alice.engine['finishTopicCatchup'](() => true)
    expect(alice.engine['hasAppliedSocketBacklog']()).toBe(true)
    expect(alice.summary(channelId)?.channelSendPaused).toBe(true)
    alice.engine['request'] = vi.fn(async () => undefined)
    await alice.deliver(channelId, fromBase64(receipt!.envelope), false, fromHex(receipt!.messageId))
    await alice.deliver(channelId, successor.commit)
    expect(alice.engine['state'].pendingCommit).toBeUndefined()
    expect(alice.summary(channelId)?.channelSendPaused).toBe(false)
    expect(alice.engine['state'].outbox).not.toContain(welcome)
    expect(alice.engine['state'].outbox).not.toContain(info)
    const renewed = alice.engine['state'].outbox.find((item) => item.restrictedChannelSetup === 'binding')
    expect(new Set(renewed?.recipients)).toEqual(new Set([people.bob.device, people.cathy.device]))
    const next = alice.core.sendText(child, 'Only current devices', Date.now(), randomId())
    expect(bob.core.receive(next).text).toBe('Only current devices')
    expect(() => tablet.receive(next)).toThrow()
  })

  it('settles a lost repair request when a competing authenticated child commit won the epoch', async () => {
    const { parentId, worker } = setup()
    const alice = worker('alice'), bob = worker('bob')
    const channelId = await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob', 'cathy'])
    const [welcome, info] = alice.engine['state'].outbox
    await bob.deliver(channelId, fromBase64(welcome.envelope), true)
    await bob.deliver(channelId, fromBase64(info.envelope))
    alice.engine['state'].outbox = [] // Both simulated initial deliveries settled.
    alice.engine['topicReady'] = undefined
    bob.engine['topicReady'] = undefined // Drive Bob's competing commit explicitly.
    const parent = fromHex(parentId), child = fromHex(channelId)
    const removed = bob.core.removeMembers(parent, [identity(people.cathy)], randomId())
    bob.core.confirmCommit(parent)
    await alice.deliver(parentId, removed.commit)
    alice.engine['topicReady'] = { socket: alice.engine['ws']!, epoch: alice.engine['draftEpoch'], accountId: people.alice.account }
    const original = vi.fn<Engine['request']>(async () => undefined)
    alice.engine['request'] = original
    await alice.engine['repairRestrictedChannels']()
    const pending = alice.engine['state'].pendingCommit
    expect(pending?.repairReceipt).toBeDefined()
    const socket = { close: vi.fn(), send: vi.fn(), readyState: WebSocket.OPEN } as unknown as Engine['ws']
    alice.engine['ws'] = socket
    alice.engine['topicReady'] = { socket: socket!, epoch: alice.engine['draftEpoch'], accountId: people.alice.account }
    const retry = vi.fn<Engine['request']>(async () => ({ kind: 'send_result', epochConflict: true }) as Awaited<ReturnType<Engine['request']>>)
    alice.engine['request'] = retry
    await alice.engine['repairRestrictedChannels']()
    await alice.engine['repairRestrictedChannels']()
    expect(retry).toHaveBeenCalledOnce()
    expect(retry.mock.calls[0][0](7)).toEqual(original.mock.calls[0][0](7))
    expect(alice.engine['state'].pendingCommit).toBe(pending)
    const competing = bob.core.removeMembers(child, [identity(people.cathy)], randomId())
    bob.core.confirmCommit(child)
    await alice.deliver(channelId, competing.commit)
    expect(alice.engine['state'].pendingCommit).toBeUndefined()
    expect(alice.summary(channelId)?.channelSendPaused).toBe(false)
    expect(bob.core.receive(alice.core.sendText(child, 'After conflict', Date.now(), randomId())).text).toBe('After conflict')
  })

  it('discards a known-unsent repair if the socket closes during staging', async () => {
    const { parentId, worker } = setup()
    const alice = worker('alice'), cathy = worker('cathy')
    const channelId = await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob'])
    alice.engine['state'].outbox = [] // The initial Welcome settled before removal.
    alice.engine['topicReady'] = undefined
    const removeBob = cathy.core.removeMembers(fromHex(parentId), [identity(people.bob)], randomId())
    await alice.deliver(parentId, removeBob.commit)
    const socket = alice.engine['ws']!
    const request = vi.fn<Engine['request']>(async () => undefined)
    alice.engine['request'] = request
    vi.mocked(alice.engine['store'].putBatch).mockImplementationOnce(async () => { Object.assign(socket, { readyState: WebSocket.CLOSED }) })
    alice.engine['topicReady'] = { socket, epoch: alice.engine['draftEpoch'], accountId: people.alice.account }
    await alice.engine['repairRestrictedChannels']()
    expect(request).not.toHaveBeenCalled()
    expect(alice.engine['state'].pendingCommit).toBeUndefined()
    expect(alice.summary(channelId)?.channelSendPaused).toBe(true)
    expect(JSON.parse(new TextDecoder().decode(alice.values.get('app') as Uint8Array)).pendingCommit).toBeUndefined()
  })

  it('persists an authenticated notice while the parent is unstable and checks it after a commit', async () => {
    const { parentId, worker } = setup()
    const alice = worker('alice'), bob = worker('bob'), cathy = worker('cathy')
    const channelId = await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob'])
    const [welcome, info] = alice.engine['state'].outbox
    const proposal = cathy.core.leave(fromHex(parentId), randomId())
    alice.core.receive(proposal)
    await bob.deliver(parentId, proposal)
    await bob.deliver(channelId, fromBase64(welcome.envelope), true)
    await bob.deliver(channelId, fromBase64(info.envelope))
    const app = JSON.parse(new TextDecoder().decode(bob.values.get('app') as Uint8Array))
    expect(app.conversations[channelId].channelInfoCandidate).toMatchObject({ parentId, name: 'Private channel' })
    const candidate = bob.engine['state'].conversations[channelId]
    expect(bob.engine['directorySyncEligible'](candidate)).toBe(false)
    expect(bob.engine['syncRosterMatches'](channelId, { conversation: candidate, members: [] })).toBe(false)
    expect(bob.summary(channelId)).toBeUndefined()
    const commit = alice.core.commitProposals(fromHex(parentId), randomId())
    alice.core.confirmCommit(fromHex(parentId))
    await bob.deliver(parentId, commit.commit)
    expect(bob.summary(channelId)).toMatchObject({ channelParentId: parentId, title: 'Private channel' })
  })

  it('does not disclose a local channel or send its welcome when create persistence fails', async () => {
    const { parentId, worker } = setup()
    const alice = worker('alice')
    vi.mocked(alice.engine['store'].putBatch).mockRejectedValueOnce(new Error('write failed'))
    await expect(alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob'])).rejects.toThrow('write failed')
    const welcome = alice.engine['state'].outbox[0]
    expect(alice.summary(welcome.conversationId)).toBeUndefined()
    await alice.engine['flushOutbox']()
    expect(alice.engine['request']).not.toHaveBeenCalled()
  })

  it('does not publish or acknowledge a received binding if the storage batch fails', async () => {
    const { parentId, worker } = setup()
    const alice = worker('alice'), bob = worker('bob')
    const channelId = await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob'])
    const [welcome, info] = alice.engine['state'].outbox
    await bob.deliver(channelId, fromBase64(welcome.envelope), true)
    expect(bob.send).toHaveBeenCalledOnce()
    vi.mocked(bob.engine['store'].putBatch).mockRejectedValueOnce(new Error('write failed'))
    await expect(bob.deliver(channelId, fromBase64(info.envelope))).rejects.toThrow('write failed')
    expect(bob.send).toHaveBeenCalledOnce()
    expect(bob.summary(channelId)).toBeUndefined()
  })

  it('rejects outsiders before claiming keys and pauses sends if a parent member is removed', async () => {
    const { parentId, claim, worker } = setup()
    const alice = worker('alice'), bob = worker('bob'), cathy = worker('cathy')
    await expect(bob.engine.createRestrictedChannel(parentId, 'Not allowed', ['cathy'])).rejects.toThrow('cannot create')
    await expect(alice.engine.createRestrictedChannel(parentId, 'Private channel', ['outsider'])).rejects.toThrow('Only current parent group members')
    expect(claim).not.toHaveBeenCalled()
    const channelId = await alice.engine.createRestrictedChannel(parentId, 'Private channel', ['bob'])
    const [welcome, info] = alice.engine['state'].outbox
    await bob.deliver(channelId, fromBase64(welcome.envelope), true)
    await bob.deliver(channelId, fromBase64(info.envelope))
    const remove = cathy.core.removeMembers(fromHex(parentId), [fromHex(people.bob.account)], randomId())
    cathy.core.confirmCommit(fromHex(parentId))
    vi.spyOn(alice.engine as unknown as { repairRestrictedChannels(): Promise<void> }, 'repairRestrictedChannels').mockResolvedValue(undefined)
    vi.mocked(alice.engine['request']).mockClear()
    await alice.deliver(parentId, remove.commit)
    expect(alice.engine['state'].outbox).not.toContain(welcome)
    expect(alice.engine['request']).not.toHaveBeenCalled()
    expect(alice.summary(channelId)).toMatchObject({ channelSendPaused: true, canAddRestrictedChannelDevices: false })
    await expect(alice.engine.sendText(channelId, 'Must not send')).rejects.toThrow('paused')
    await expect(alice.engine.inviteToRestrictedChannel(channelId, ['cathy'])).rejects.toThrow('membership is unavailable')
  })
})
