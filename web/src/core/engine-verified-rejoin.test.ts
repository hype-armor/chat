/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { api, fromBase64, toBase64 } from './api'
import * as attachments from './attachments'
import { hexToUuid } from './attachments'
import { Engine } from './engine'
import { fromHex, makeIdentity, randomId, toHex } from './ids'
import { CoreClient, PendingClient, decodeQr, initSync } from './pkg/chat_core.js'
import { encodeRejoinApproval, encodeRejoinRequest, parseRejoinApproval, parseRejoinRequest, rejoinHash, type RejoinRequest } from './rejoin'

// The synthetic bundle uses only protobuf varints and byte fields.
function byteFields(bytes: Uint8Array) {
  const fields = new Map<number, Uint8Array[]>()
  let i = 0
  const uint = () => {
    let n = 0, mul = 1
    for (; i < bytes.length && mul < 2 ** 53; mul *= 128) {
      const b = bytes[i++]
      n += (b & 127) * mul
      if (b < 128) return n
    }
    throw new Error('invalid synthetic protobuf varint')
  }
  while (i < bytes.length) {
    const tag = uint()
    if (tag % 8 === 0) { uint(); continue }
    if (tag % 8 !== 2) throw new Error('unexpected synthetic protobuf field')
    const length = uint()
    const field = tag >>> 3
    fields.set(field, [...(fields.get(field) ?? []), bytes.slice(i, i + length)])
    i += length
  }
  return fields
}

function scanQr({ qrSize, qrModules }: { qrSize: number; qrModules: number[] }) {
  const scale = 3, quiet = 4
  const side = (qrSize + quiet * 2) * scale
  const rgba = new Uint8Array(side * side * 4).fill(255)
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    const row = Math.floor(y / scale) - quiet, col = Math.floor(x / scale) - quiet
    if (row < 0 || row >= qrSize || col < 0 || col >= qrSize || !qrModules[row * qrSize + col]) continue
    const i = (y * side + x) * 4
    rgba.fill(0, i, i + 3)
  }
  const decoded = decodeQr(rgba, side, side)
  if (!decoded) throw new Error('Synthetic scan did not decode')
  return decoded
}

beforeAll(() => initSync({ module: readFileSync(new URL('./pkg/chat_core_bg.wasm', import.meta.url)) }))
afterEach(() => vi.restoreAllMocks())

async function fixture(remover: 'alice' | 'carol' = 'alice') {
  const create = (account: number, device: number) => {
    const accountHex = account.toString(16).padStart(2, '0').repeat(16)
    const deviceHex = device.toString(16).padStart(2, '0').repeat(16)
    return { accountHex, deviceHex, core: new PendingClient().intoClient(makeIdentity(accountHex, deviceHex)) }
  }
  const alice = create(1, 2), bob = create(3, 4), carol = create(5, 6)
  const started = alice.core.startConversation([bob.core.identity(), carol.core.identity()],
    [bob.core.keyPackages(1)[0], carol.core.keyPackages(1)[0]], randomId())
  const id = started.conversationId
  bob.core.receive(started.welcome)
  carol.core.receive(started.welcome)
  const [kp] = bob.core.keyPackages(1) as Uint8Array[]
  const beforeRemoval = bob.core.snapshot()
  const aliceBeforeRemoval = alice.core.snapshot()
  const delayedGrantId = randomId()
  const delayedGrant = carol.core.sendGroupInfo(id, 'Old explicit grant', [alice.accountHex, carol.accountHex, bob.accountHex].map(fromHex),
    Date.now(), delayedGrantId, fromHex(bob.accountHex))
  const removing = remover === 'alice' ? alice : carol
  const other = remover === 'alice' ? carol : alice
  const removal = removing.core.removeMembers(id, [bob.core.identity()], randomId())
  removing.core.confirmCommit(id)
  bob.core.receive(removal.commit)
  other.core.receive(removal.commit)
  const engine = new Engine(() => {}, { exclusiveStorage: true })
  engine['account'] = { accountId: alice.accountHex, deviceId: alice.deviceHex, username: 'alice', displayName: 'Alice', token: 'synthetic' }
  engine['core'] = alice.core
  engine['connection'] = 'online'
  engine['ws'] = { readyState: 1, close: vi.fn() } as unknown as Engine['ws']
  const group = toHex(id)
  engine['state'].conversations[group] = { id: group, name: 'Night shift', peers: [carol.accountHex], admins: [alice.accountHex], lastAt: 1 }
  const writes: { core: Uint8Array; state: Engine['state'] }[] = []
  const putBatch = async (batch: [string, Uint8Array][]) => {
    const values = new Map(batch)
    writes.push({ core: values.get('core')!, state: JSON.parse(new TextDecoder().decode(values.get('app')!)) })
  }
  engine['store'] = { putBatch, getJson: vi.fn().mockResolvedValue(undefined) } as unknown as Engine['store']
  vi.spyOn(engine as unknown as { flushOutbox: Engine['flushOutbox'] }, 'flushOutbox').mockResolvedValue(undefined)
  const claim = vi.spyOn(api, 'claim').mockResolvedValue({ key_packages: { [hexToUuid(bob.deviceHex)]: toBase64(kp) } })
  const request: RejoinRequest = { group, recipient: toHex(bob.core.identity()), nonce: '13'.repeat(32),
    recipientKey: await rejoinHash(bob.core.publicSigningKey()), expires: Math.floor(Date.now() / 1000) + 550 }
  const code = vi.spyOn(engine as unknown as { rejoinCode: Engine['rejoinCode'] }, 'rejoinCode')
  return { request, alice, bob, carol, engine, id, claim, code, writes, kp, removal, beforeRemoval, aliceBeforeRemoval, delayedGrant, delayedGrantId }
}

describe('settled verified group invitation', () => {
  it('claims only the requested device and attests only after durable acceptance', async () => {
    const { engine, request, id, alice, bob, carol, claim, code, writes, kp } = await fixture()
    let bundle: ReturnType<typeof byteFields> | undefined
    const socket = engine['ws']
    const send = vi.spyOn(engine as unknown as { request: Engine['request'] }, 'request').mockImplementation(async (encode, expectedSocket) => {
      expect(writes).toHaveLength(1)
      expect(writes[0].state.pendingCommit?.verifiedRejoin).toBe(true)
      expect(CoreClient.restore(writes[0].core).members(id).map(toHex)).not.toContain(request.recipient)
      expect(expectedSocket).toBe(socket)
      bundle = byteFields(byteFields(encode(1)).get(2)![0])
      expect(bundle.get(2)?.map(toHex)).toEqual([carol.deviceHex])
      expect(bundle.get(4)?.map(toHex)).toEqual([bob.deviceHex])
      expect(bundle.get(8)?.map(toHex).sort()).toEqual([alice.deviceHex, bob.deviceHex, carol.deviceHex].sort())
      return { kind: 'send_result', accepted: true } as Awaited<ReturnType<Engine['request']>>
    })
    const qr = await engine.issueVerifiedRejoin(request.group, encodeRejoinRequest(request))
    expect(qr.qrSize).toBeGreaterThan(0)
    expect(claim).toHaveBeenCalledExactlyOnceWith('synthetic', [hexToUuid(bob.deviceHex)])
    expect(send).toHaveBeenCalledOnce()
    expect(writes).toHaveLength(2)
    expect(writes[1].state.pendingCommit).toBeUndefined()
    expect(CoreClient.restore(writes[1].core).members(id).map(toHex)).toContain(request.recipient)
    const approval = await parseRejoinApproval(code.mock.calls[0][0])
    const commit = bundle!.get(1)![0], welcome = bundle!.get(3)![0]
    expect(approval).toMatchObject({ ...request, verifier: toHex(alice.core.identity()), epoch: alice.core.membershipEpoch(id),
      keyPackage: await rejoinHash(kp), commit: await rejoinHash(commit), welcome: await rejoinHash(welcome),
      commitId: toHex(byteFields(commit).get(6)![0]), welcomeId: toHex(byteFields(welcome).get(6)![0]) })
    await expect(engine.issueVerifiedRejoin(request.group, encodeRejoinRequest(request))).rejects.toThrow()
    expect(claim).toHaveBeenCalledOnce()
  })

  it('accepts the issuer’s real approval once, and ACKs only the exact replay on a new socket', async () => {
    const { engine, id, bob, alice, carol, request, code, removal, beforeRemoval, delayedGrant, delayedGrantId } = await fixture('carol')
    // The verifier and the admin who removed Bob are different people.
    engine['state'].conversations[request.group].admins!.push(carol.accountHex, bob.accountHex)
    const returning = new Engine(() => {}, { exclusiveStorage: true })
    const receivingCore = CoreClient.restore(beforeRemoval)
    returning['core'] = receivingCore
    returning['account'] = { accountId: bob.accountHex, deviceId: bob.deviceHex, username: 'bob', displayName: 'Bob', token: 'synthetic' }
    const conversation = { id: request.group, name: 'Saved name', peers: [alice.accountHex, carol.accountHex], admins: [bob.accountHex], lastAt: 1 }
    returning['state'].conversations[request.group] = conversation
    const seal = attachments.sealFile
    let resumeSeal: (() => void) | undefined
    vi.spyOn(attachments, 'sealFile').mockImplementation(async (...args) => {
      await new Promise<void>((resolve) => { resumeSeal = resolve })
      return seal(...args)
    })
    const pendingFile = returning.sendFile(request.group, new File(['synthetic'], 'note.txt', { type: 'text/plain' }), 'before removal')
    void pendingFile.catch(() => undefined)
    await vi.waitFor(() => expect(resumeSeal).toBeDefined())
    receivingCore.receive(removal.commit)
    returning['state'].conversations[request.group].status = 'removed'
    const socket = () => ({ readyState: 1, send: vi.fn(), close: vi.fn() }) as unknown as NonNullable<Engine['ws']>
    const original = socket(), replacement = socket()
    returning['ws'] = original
    const returningCode = vi.spyOn(returning as unknown as { rejoinCode: Engine['rejoinCode'] }, 'rejoinCode')
    const old = await returning.beginVerifiedRejoin(request.group)
    const current = await returning.beginVerifiedRejoin(request.group)
    // Closing an old panel cannot cancel the newer request.
    await returning.cancelVerifiedRejoin(request.group, old.requestId)
    const raw = scanQr(current)
    expect(raw).toBe(returningCode.mock.calls[1][0])
    const live = parseRejoinRequest(raw)
    expect(live.nonce).not.toBe(old.requestId)
    let welcome: Uint8Array | undefined
    vi.spyOn(engine as unknown as { request: Engine['request'] }, 'request').mockImplementation(async (encode) => {
      const bundle = byteFields(byteFields(encode(1)).get(2)![0])
      carol.core.receive(bundle.get(1)![0])
      welcome = bundle.get(3)![0]
      return { kind: 'send_result', accepted: true } as Awaited<ReturnType<Engine['request']>>
    })
    const approvalText = scanQr(await engine.issueVerifiedRejoin(request.group, raw))
    expect(approvalText).toBe(code.mock.calls[0][0])
    const approval = await parseRejoinApproval(approvalText)
    const messageId = byteFields(welcome!).get(6)![0]
    expect(approval.nonce).toBe(live.nonce)
    const frame = { conversationId: id, messageId, envelope: welcome!, welcome: true }
    const binding = approval.verifier + approval.verifierKey
    const stage = (bindingHex: string, packageHex = approval.keyPackage) =>
      receivingCore.stageVerifiedRejoin(id, messageId, welcome!, approval.epoch, fromHex(packageHex), fromHex(bindingHex))
    const removedSnapshot = receivingCore.snapshot()
    for (const invalid of ['', binding.slice(0, 62), binding.slice(0, 64), binding.slice(2), binding + '00']) {
      expect(() => stage(invalid)).toThrow('invalid rejoin proof field')
    }
    for (const invalid of [approval.keyPackage.slice(2), approval.keyPackage + '00']) {
      expect(() => stage(binding, invalid)).toThrow('invalid rejoin proof field')
    }
    const flipFirstByte = (hex: string) => (parseInt(hex.slice(0, 2), 16) ^ 1).toString(16).padStart(2, '0') + hex.slice(2)
    for (const invalid of [approval.verifierKey + approval.verifier,
      flipFirstByte(approval.verifier) + approval.verifierKey, approval.verifier + flipFirstByte(approval.verifierKey)]) {
      expect(() => stage(invalid)).toThrow('verified welcome does not match')
    }
    expect(receivingCore.snapshot()).toEqual(removedSnapshot)
    const store = new Map<string, Uint8Array>()
    const putBatch = vi.fn(async (batch: [string, Uint8Array][]) => {
      for (const [key, data] of batch) store.set(key, data)
      returning['ws'] = replacement // ACK cannot move to another socket.
    }).mockRejectedValueOnce(new DOMException('synthetic transaction abort', 'AbortError'))
    returning['store'] = { getJson: vi.fn().mockResolvedValue(undefined), putBatch } as unknown as Engine['store']
    await returning['onDeliver'](frame, () => returning['ws'] === original)
    expect(putBatch).not.toHaveBeenCalled()
    await expect(returning.confirmVerifiedRejoin(request.group, await encodeRejoinApproval({ ...approval, nonce: old.requestId }))).rejects.toThrow('does not match')
    await returning.confirmVerifiedRejoin(request.group, approvalText)
    await returning['onDeliver'](frame, () => returning['ws'] === original)
    expect(returning['rejoinRequest']?.storageRetry).toBe(true)
    expect(returning['deliveryFenced']).toBe(false)
    expect(receivingCore.isActive(id)).toBe(false)
    expect(store.size).toBe(0)
    await returning.confirmVerifiedRejoin(request.group, approvalText)
    await returning['onDeliver'](frame, () => returning['ws'] === original)
    expect(original.send).not.toHaveBeenCalled()
    expect(replacement.send).not.toHaveBeenCalled()
    expect(returning['core']).toBe(receivingCore)
    resumeSeal!()
    await expect(pendingFile).rejects.toThrow('Group membership changed while preparing this file')
    expect(returning['state'].transfers).toEqual([])
    // The UI may reach the worker only after its own media probe finishes.
    await expect(returning.sendFile(request.group, new File(['synthetic'], 'note.txt'), '', undefined, undefined, ''))
      .rejects.toThrow('Group membership changed while preparing this file')
    expect(attachments.sealFile).toHaveBeenCalledOnce()
    expect(putBatch).toHaveBeenCalledTimes(2)
    expect(CoreClient.restore(store.get('core')!).members(id).map(toHex)).toContain(live.recipient)
    expect(returning['state'].conversations[request.group]).toMatchObject({ name: 'Saved name', admins: undefined, status: undefined })
    expect(returning['rejoinRequest']).toBeUndefined()
    const changed = welcome!.slice()
    changed[changed.length - 1] ^= 1
    await returning['onDeliver']({ ...frame, envelope: changed }, () => returning['ws'] === replacement)
    expect(replacement.send).not.toHaveBeenCalled()
    await returning['onDeliver'](frame, () => returning['ws'] === replacement)
    expect(replacement.send).toHaveBeenCalledOnce()
    expect(putBatch).toHaveBeenCalledTimes(2)
    returning['applyMeta'](returning['state'].conversations[request.group], { admins: [bob.accountHex] })
    expect(returning['state'].conversations[request.group].admins).toBeUndefined()
    const metadata = engine['state'].outbox.find((item) => item.conversationId === request.group)!
    await returning['process'](fromBase64(metadata.envelope), metadata.messageId, request.group)
    await engine['process'](delayedGrant, toHex(delayedGrantId), request.group)
    expect(engine['state'].conversations[request.group]).toMatchObject({ name: 'Night shift', admins: [alice.accountHex, carol.accountHex] })

    // A first GroupInfo with zero current admins also completes bootstrap.
    const adminless = new Engine(() => {})
    adminless['account'] = returning['account']
    adminless['core'] = CoreClient.restore(store.get('core')!)
    adminless['state'] = JSON.parse(new TextDecoder().decode(store.get('app')!))
    const emptyId = randomId(), laterId = randomId()
    await adminless['process'](alice.core.sendGroupInfo(id, 'Known empty', [], Date.now(), emptyId), toHex(emptyId), request.group)
    expect(adminless['state'].conversations[request.group].admins).toEqual([])
    expect(adminless['state'].rejoinAccepted?.[request.group].awaitingMetadataFrom).toBeUndefined()
    await adminless['process'](alice.core.sendGroupInfo(id, 'Not a second bootstrap', [fromHex(alice.accountHex)], Date.now(), laterId), toHex(laterId), request.group)
    expect(adminless['state'].conversations[request.group]).toMatchObject({ name: 'Known empty', admins: [] })
    expect(returning['state'].conversations[request.group]).toMatchObject({ name: 'Night shift', admins: [alice.accountHex, carol.accountHex] })
    const stale = randomId()
    const cachedAdmins = [alice.accountHex, carol.accountHex, bob.accountHex].map(fromHex)
    const cachedRename = carol.core.sendGroupInfo(id, 'Renamed by an older client', cachedAdmins, Date.now(), stale)
    await returning['process'](cachedRename, toHex(stale), request.group)
    await engine['process'](cachedRename, toHex(stale), request.group)
    for (const device of [returning, engine]) {
      expect(device['state'].conversations[request.group]).toMatchObject({ name: 'Renamed by an older client', admins: [alice.accountHex, carol.accountHex] })
    }
    expect(() => returning['requireAdmin'](request.group)).toThrow()
    const currentAdmin = new Engine(() => {})
    currentAdmin['core'] = carol.core
    currentAdmin['account'] = { accountId: carol.accountHex, deviceId: carol.deviceHex, username: 'carol', displayName: 'Carol', token: 'synthetic' }
    currentAdmin['state'].conversations[request.group] = { id: request.group, name: 'Renamed by an older client',
      peers: [alice.accountHex, bob.accountHex], admins: [alice.accountHex, carol.accountHex], adminGrantRequired: [bob.accountHex], lastAt: 1 }
    currentAdmin['store'] = { putBatch: vi.fn().mockResolvedValue(undefined) } as unknown as Engine['store']
    await currentAdmin.makeAdmin(request.group, bob.accountHex)
    expect(currentAdmin.members(request.group).find((member) => member.account === bob.accountHex)?.isAdmin).toBe(true)
    // A current admin can repeat this action even when their list already
    // shows this account, for example because a sibling leaf stayed active.
    await currentAdmin.makeAdmin(request.group, bob.accountHex)
    const grant = currentAdmin['state'].outbox[1]
    await returning['process'](fromBase64(grant.envelope), grant.messageId, request.group)
    await engine['process'](fromBase64(grant.envelope), grant.messageId, request.group)
    expect(returning['requireAdmin'](request.group).admins).toContain(bob.accountHex)
    expect(engine['requireAdmin'](request.group).admins).toContain(bob.accountHex)
  })

  it('still allows a verified invite after the last admin leaves a three-account group', async () => {
    const { engine, request, bob, carol, id, removal, aliceBeforeRemoval } = await fixture('carol')
    engine['core'] = CoreClient.restore(aliceBeforeRemoval)
    const conv = engine['state'].conversations[request.group]
    conv.peers = [bob.accountHex, carol.accountHex]
    conv.admins = [bob.accountHex]
    await engine['process'](removal.commit, toHex(byteFields(removal.commit).get(6)![0]), toHex(id))
    expect(conv).toMatchObject({ ordinaryGroup: true, admins: [], peers: [carol.accountHex] })
    const metadataId = randomId()
    const cached = carol.core.sendGroupInfo(id, 'Do not re-bootstrap', [fromHex(carol.accountHex)], Date.now(), metadataId)
    await engine['process'](cached, toHex(metadataId), request.group)
    engine['applyMeta'](conv, { admins: [carol.accountHex] })
    expect(conv.admins).toEqual([])
    vi.spyOn(engine as unknown as { request: Engine['request'] }, 'request').mockResolvedValue(
      { kind: 'send_result', accepted: true } as Awaited<ReturnType<Engine['request']>>,
    )
    expect((await engine.issueVerifiedRejoin(request.group, encodeRejoinRequest(request))).qrSize).toBeGreaterThan(0)
  })

  it('does not create an approval after an ambiguous send', async () => {
    const { engine, request, code, writes } = await fixture()
    vi.spyOn(engine as unknown as { request: Engine['request'] }, 'request').mockResolvedValue(undefined)
    await expect(engine.issueVerifiedRejoin(request.group, encodeRejoinRequest(request))).rejects.toThrow()
    expect(code).not.toHaveBeenCalled()
    expect(writes.at(-1)?.state.pendingCommit?.verifiedRejoin).toBe(true)
  })

  it('discards unsent staged state if the socket changes during the durable write', async () => {
    const { engine, request, code, writes, id } = await fixture()
    const putBatch = engine['store'].putBatch.bind(engine['store'])
    vi.spyOn(engine['store'], 'putBatch').mockImplementation(async (batch) => {
      await putBatch(batch)
      if (writes.length === 1) engine['ws'] = { readyState: 1, close: vi.fn() } as unknown as Engine['ws']
    })
    const send = vi.spyOn(engine as unknown as { request: Engine['request'] }, 'request')
    await expect(engine.issueVerifiedRejoin(request.group, encodeRejoinRequest(request))).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
    expect(code).not.toHaveBeenCalled()
    expect(writes).toHaveLength(2)
    expect(writes[1].state.pendingCommit).toBeUndefined()
    expect(CoreClient.restore(writes[1].core).members(id).map(toHex)).not.toContain(request.recipient)
  })

  it('does not return a code when the socket changes during the final digest', async () => {
    const { engine, request, code, writes } = await fixture()
    const digest = crypto.subtle.digest.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (algorithm, bytes) => {
      const label = 'hype-armor/chat ordinary-rejoin verification v1\0'
      const input = new Uint8Array(bytes instanceof ArrayBuffer ? bytes : bytes.buffer, 'byteOffset' in bytes ? bytes.byteOffset : 0, bytes.byteLength)
      if (new TextDecoder().decode(input.subarray(0, label.length)) === label) {
        expect(writes).toHaveLength(2)
        engine['ws'] = { readyState: 1, close: vi.fn() } as unknown as Engine['ws']
      }
      return digest(algorithm, bytes)
    })
    vi.spyOn(engine as unknown as { request: Engine['request'] }, 'request').mockResolvedValue(
      { kind: 'send_result', accepted: true } as Awaited<ReturnType<Engine['request']>>,
    )
    await expect(engine.issueVerifiedRejoin(request.group, encodeRejoinRequest(request))).rejects.toThrow('verification connection changed')
    expect(code).not.toHaveBeenCalled()
    expect(writes[1].state.pendingCommit).toBeUndefined()
  })

  it('cannot publish a verification code when durable settlement fails', async () => {
    const { engine, request, code, writes } = await fixture()
    const putBatch = engine['store'].putBatch.bind(engine['store'])
    vi.spyOn(engine['store'], 'putBatch').mockImplementation(async (batch) => {
      if (writes.length === 1) throw new Error('synthetic settlement failure')
      await putBatch(batch)
    })
    vi.spyOn(engine as unknown as { request: Engine['request'] }, 'request').mockResolvedValue(
      { kind: 'send_result', accepted: true } as Awaited<ReturnType<Engine['request']>>,
    )
    await expect(engine.issueVerifiedRejoin(request.group, encodeRejoinRequest(request))).rejects.toThrow('synthetic settlement failure')
    expect(writes).toHaveLength(1)
    expect(writes[0].state.pendingCommit?.verifiedRejoin).toBe(true)
    expect(engine['deliveryFenced']).toBe(true)
    expect(code).not.toHaveBeenCalled()
  })

  it('does not claim a key or construct a stale relay roster while a departure is pending', async () => {
    const { engine, request, claim, alice, carol, id } = await fixture()
    alice.core.receive(carol.core.leave(id, randomId()))
    expect(alice.core.hasPendingProposals(id)).toBe(true)
    await expect(engine.issueVerifiedRejoin(request.group, encodeRejoinRequest(request))).rejects.toThrow('earlier membership changes')
    expect(claim).not.toHaveBeenCalled()
  })

  it('rejects requests outside the time window without claiming a package', async () => {
    const { engine, request, claim } = await fixture()
    for (const offset of [-1, 900]) {
      const expires = Math.floor(Date.now() / 1000) + offset
      await expect(engine.issueVerifiedRejoin(request.group, encodeRejoinRequest({ ...request, expires }))).rejects.toThrow()
    }
    expect(claim).not.toHaveBeenCalled()
  })

  it('cannot stage an Add for a claimed key with a different in-person fingerprint', async () => {
    const { engine, request, code, writes } = await fixture()
    const send = vi.spyOn(engine as unknown as { request: Engine['request'] }, 'request')
    await expect(engine.issueVerifiedRejoin(request.group, encodeRejoinRequest({ ...request, recipientKey: '00'.repeat(32) }))).rejects.toThrow('does not match')
    expect(send).not.toHaveBeenCalled()
    expect(code).not.toHaveBeenCalled()
    expect(writes).toHaveLength(0)
  })
})
