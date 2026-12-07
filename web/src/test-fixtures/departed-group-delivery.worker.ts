// Test-only worker. Real MLS, Engine, WebCrypto, and IndexedDB without a service.
import init, { CoreClient, PendingClient, encodeAck } from '../core/pkg/chat_core.js'
import { Engine } from '../core/engine'
import { SecureStore } from '../core/storage'
import { RecentIds, makeIdentity, randomId, toHex } from '../core/ids'
import { encodeRejoinApproval, rejoinHash } from '../core/rejoin'

type Frame = Parameters<Engine['onDeliver']>[0]
type Packet = { conversation: number[]; id: number[]; data: number[]; welcome: boolean }
type Delivery = 'future' | 'welcome' | 'direct' | 'removal' | 'previous' | 'later' | 'later-commit'
type Command = Delivery | 'seed' | 'seed-rejoin' | 'observe' | 'rejoin-bad' | 'rejoin-abort' | 'rejoin-ok' | 'replay-bad'
type Fixture = Record<Delivery, Packet> & { proof: { verifier: string; verifierKey: string; keyPackage: string; epoch: string; commitId: string; commit: string; welcomeId: string; welcome: string } }
const aliceAccount = '11'.repeat(16)
const bobAccount = '33'.repeat(16)
const bobDevice = '44'.repeat(16)

// Playwright's page socket interception does not cover dedicated workers.
const prohibitedNetwork: string[] = []
function blockNetwork(kind: string): never {
  prohibitedNetwork.push(kind)
  throw new Error(`Unexpected worker network request: ${kind}`)
}
globalThis.WebSocket = new Proxy(globalThis.WebSocket, { construct: () => blockNetwork('WebSocket') })
const fetchLocal = globalThis.fetch.bind(globalThis)
globalThis.fetch = async (input, options) => {
  const url = new URL(input instanceof Request ? input.url : input, self.location.href)
  if (url.origin !== self.location.origin || url.pathname === '/v1' || url.pathname.startsWith('/v1/')) blockNetwork('fetch')
  return fetchLocal(input, options)
}
const initialized = init()

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Synthetic fixture record is missing')
  return value
}
function equal(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((v, i) => v === b[i])
}
function frameFor(packet: Packet): Frame {
  return {
    conversationId: new Uint8Array(packet.conversation), messageId: new Uint8Array(packet.id),
    envelope: new Uint8Array(packet.data), welcome: packet.welcome,
  }
}
async function encryptedSnapshots() {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('chat', 2)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  try {
    const store = db.transaction('kv').objectStore('kv')
    return await Promise.all(['core', 'app'].map(name => new Promise<Uint8Array>((resolve, reject) => {
      const request = store.get(name)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })))
  } finally { db.close() }
}
async function seed(store: SecureStore, rejoinFlow: boolean) {
  const bobIdentity = makeIdentity(bobAccount, bobDevice)
  const alice = new PendingClient().intoClient(makeIdentity(aliceAccount, '22'.repeat(16)))
  const bob = new PendingClient().intoClient(bobIdentity)
  const group = alice.startConversation([bobIdentity], bob.keyPackages(1), randomId())
  const direct = alice.startConversation([bobIdentity], bob.keyPackages(1), randomId())
  bob.receive(group.welcome)
  bob.receive(direct.welcome)
  const previousId = randomId()
  const previous = alice.sendText(group.conversationId, 'old epoch late replay', Date.now(), previousId)
  const removalId = randomId()
  const removal = alice.removeMembers(group.conversationId, [bobIdentity], removalId)
  alice.confirmCommit(group.conversationId)
  const welcomeId = randomId(), commitId = randomId()
  const packages = bob.keyPackages(1) as Uint8Array[]
  const rejoin = alice.addMembers(group.conversationId, [bobIdentity], packages, commitId, welcomeId)
  alice.confirmCommit(group.conversationId)
  const futureId = randomId(), directId = randomId()
  const packet = (conversation: Uint8Array, id: Uint8Array, data: Uint8Array, welcome = false): Packet => ({
    conversation: Array.from(conversation), id: Array.from(id), data: Array.from(data), welcome,
  })
  const fixture: Fixture = {
    future: packet(group.conversationId, futureId, alice.sendText(group.conversationId, 'deferred synthetic text', Date.now(), futureId)),
    welcome: packet(group.conversationId, welcomeId, rejoin.welcome, true),
    'later-commit': packet(group.conversationId, removalId, removal.commit),
    later: packet(group.conversationId, futureId, new Uint8Array()),
    direct: packet(direct.conversationId, directId, alice.sendText(direct.conversationId, 'unrelated synthetic text', Date.now(), directId)),
    removal: packet(group.conversationId, removalId, removal.commit),
    previous: packet(group.conversationId, previousId, previous),
    proof: { verifier: toHex(alice.identity()), verifierKey: await rejoinHash(alice.publicSigningKey()), keyPackage: await rejoinHash(packages[0]),
      epoch: String(alice.membershipEpoch(group.conversationId)), commitId: toHex(commitId), commit: await rejoinHash(rejoin.commit),
      welcomeId: toHex(welcomeId), welcome: await rejoinHash(rejoin.welcome) },
  }
  if (rejoinFlow) {
    const carolIdentity = makeIdentity('55'.repeat(16), '66'.repeat(16))
    const carol = new PendingClient().intoClient(carolIdentity)
    const laterCommitId = randomId(), laterId = randomId()
    const later = alice.addMembers(group.conversationId, [carolIdentity], carol.keyPackages(1), laterCommitId, randomId())
    alice.confirmCommit(group.conversationId)
    fixture['later-commit'] = packet(group.conversationId, laterCommitId, later.commit)
    fixture.later = packet(group.conversationId, laterId, alice.sendText(group.conversationId, 'later authenticated epoch', Date.now(), laterId))
  }
  const engine = new Engine(() => {})
  const departed = toHex(group.conversationId), unrelated = toHex(direct.conversationId)
  engine['state'].conversations[departed] = { id: departed, peers: [aliceAccount], lastAt: 1, name: 'Departed group', status: 'left' }
  engine['state'].conversations[unrelated] = { id: unrelated, peers: [aliceAccount], lastAt: 1 }
  if (rejoinFlow) {
    engine['state'].conversations[departed] = { ...engine['state'].conversations[departed], admins: [aliceAccount] }
    engine['state'].outbox.push({ conversationId: departed, envelope: 'old-ciphertext', messageId: 'synthetic-old-send', recipients: [] })
    engine['state'].transfers.push({ conversationId: departed, messageId: 'synthetic-old-send', kind: 'upload' })
    await store.putJson('messages:' + departed, [{ id: 'synthetic-old-send', from: 'me', text: 'saved history', status: 'sending', sentAt: 1 }])
  }
  await store.putBatch([['core', bob.snapshot()], ['app', new TextEncoder().encode(JSON.stringify(engine['state']))]])
  await store.putJson('departed-group-fixture', fixture)
}

async function deliver(store: SecureStore, command: Exclude<Command, 'seed' | 'seed-rejoin'>) {
  const fixture = required(await store.getJson<Fixture>('departed-group-fixture'))
  const beforeCore = required(await store.getBytes('core')), beforeApp = required(await store.getBytes('app'))
  const beforeRaw = await encryptedSnapshots()
  const events: string[] = []
  const engine = new Engine(event => events.push(event.type), { exclusiveStorage: true })
  engine['core'] = CoreClient.restore(beforeCore)
  engine['state'] = JSON.parse(new TextDecoder().decode(beforeApp))
  engine['recent'] = new RecentIds(engine['state'].seen)
  engine['account'] = { accountId: bobAccount, deviceId: bobDevice, username: 'fixturebob', displayName: 'Fixture Bob', token: '' }
  engine['store'] = store
  const liveCoreBefore = engine['core'].snapshot()
  const liveAppBefore = JSON.stringify(engine['state'])
  let closes = 0
  const order: string[] = [], acknowledgements: string[] = []
  const historyKey = 'messages:' + toHex(new Uint8Array(fixture.direct.conversation))
  const directHistory = () => store.getJson<{ text?: string }[]>(historyKey)
  const departedId = toHex(new Uint8Array(fixture.welcome.conversation))
  const rejoin = command === 'rejoin-ok' || command === 'rejoin-bad' || command === 'rejoin-abort'
  const frame = command === 'observe' ? undefined : frameFor(fixture[rejoin || command === 'replay-bad' ? 'welcome' : command as Delivery])
  if (frame && command === 'replay-bad') frame.envelope[0] ^= 1
  const idAtAck = frame && toHex(frame.messageId)
  const expectedAck = frame && toHex(encodeAck(0, frame.messageId))
  let ackReadback: Promise<{ matches: boolean; seen: boolean }> | undefined
  engine['ws'] = {
    send: (data: Uint8Array) => {
      acknowledgements.push(toHex(data))
      order.push('ack')
      const core = engine['core']!.snapshot()
      const app = new TextEncoder().encode(JSON.stringify(engine['state']))
      ackReadback = Promise.all([store.getBytes('core'), store.getBytes('app'), directHistory()]).then(([diskCore, diskApp, history]) => ({
        matches: equal(required(diskCore), core) && equal(required(diskApp), app) &&
          history?.length === 1 && history[0].text === 'unrelated synthetic text',
        seen: !!idAtAck && (JSON.parse(new TextDecoder().decode(required(diskApp))) as Engine['state']).seen.includes(idAtAck),
      }))
    },
    close: () => { closes++ },
  } as unknown as Engine['ws']
  const writes = new WeakMap<IDBTransaction, Set<IDBValidKey>>()
  let abortOnce = command === 'rejoin-abort'
  let nativeAbort: Record<string, unknown> | undefined
  const transaction = IDBDatabase.prototype.transaction
  const put = IDBObjectStore.prototype.put
  // Register before SecureStore does, so this records actual commits before ACK.
  IDBDatabase.prototype.transaction = function (...args: Parameters<IDBDatabase['transaction']>) {
    const tx = transaction.apply(this, args)
    if (tx.mode === 'readwrite' && tx.objectStoreNames.contains('kv')) {
      const keys = new Set<IDBValidKey>()
      writes.set(tx, keys)
      tx.addEventListener('complete', () => {
        if (keys.has(historyKey)) order.push('history commit')
        if (keys.has('core') && keys.has('app')) order.push(keys.has('messages:' + departedId) ? 'core/app/history commit' : 'core/app commit')
      }, { once: true })
    }
    return tx
  }
  IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
    const result = put.apply(this, args)
    if (this.name === 'kv' && args[1] !== undefined) {
      const keys = writes.get(this.transaction)
      keys?.add(args[1])
      if (abortOnce && args[1] === 'messages:' + departedId && keys?.has('core') && keys.has('app')) {
        abortOnce = false
        this.transaction.abort()
      }
    }
    return result
  }
  try {
    // Check unrelated delivery on the same Engine that just deferred a group frame.
    if (command === 'direct' && !engine['state'].rejoinAccepted) await engine['onDeliver'](frameFor(fixture.future))
    if (rejoin) {
      await engine.beginVerifiedRejoin(departedId)
      const request = required(engine['rejoinRequest']).request
      const proof = { ...fixture.proof, epoch: BigInt(fixture.proof.epoch) }
      // A verification that matches the exact received envelope but vouches
      // for a different signing key must fail even after detached staging.
      if (command === 'rejoin-bad') proof.verifierKey = '00'.repeat(32)
      const approval = await encodeRejoinApproval({ ...request, ...proof })
      await engine.confirmVerifiedRejoin(departedId, approval)
      closes = 0 // The explicit reconnect is distinct from a delivery fence.
      if (frame) await engine['onDeliver'](frame)
      if (command === 'rejoin-abort') {
        if (abortOnce) throw new Error('The synthetic IndexedDB batch did not abort')
        const history = await store.getJson<{ text?: string; status?: string }[]>('messages:' + departedId)
        const raw = await encryptedSnapshots()
        nativeAbort = { acknowledgements: acknowledgements.length, closes, order: [...order], fenced: engine['deliveryFenced'],
          retry: engine['rejoinRequest']?.storageRetry, coreUnchanged: equal(beforeCore, required(await store.getBytes('core'))),
          appUnchanged: equal(beforeApp, required(await store.getBytes('app'))), ciphertextUnchanged: beforeRaw.every((b, i) => equal(b, raw[i])),
          liveCoreUnchanged: equal(liveCoreBefore, engine['core'].snapshot()), liveAppUnchanged: liveAppBefore === JSON.stringify(engine['state']),
          savedHistoryStatus: history?.[0]?.status, groupHistory: history?.map((item) => item.text) }
        // Retry the same approval and delivery on the same worker. Do not
        // synthesize a new request that the original inviter cannot issue.
        await engine.confirmVerifiedRejoin(departedId, approval)
        closes = 0
        await engine['onDeliver'](required(frame))
      }
    } else if (frame) await engine['onDeliver'](frame)
  } finally {
    IDBDatabase.prototype.transaction = transaction
    IDBObjectStore.prototype.put = put
  }
  const afterCore = required(await store.getBytes('core')), afterApp = required(await store.getBytes('app'))
  const afterRaw = await encryptedSnapshots()
  const departed = new Uint8Array(fixture.future.conversation)
  const deferredId = toHex(new Uint8Array(fixture.future.id))
  const welcomeId = toHex(new Uint8Array(fixture.welcome.id))
  const savedApp = JSON.parse(new TextDecoder().decode(afterApp)) as Engine['state']
  const unrelated = await directHistory()
  const ack = await ackReadback
  const groupHistory = await store.getJson<{ text?: string; status?: string }[]>('messages:' + departedId)
  return {
    closes, events, order, acknowledgements: acknowledgements.length, nativeAbort,
    exactAck: acknowledgements.length === 1 && acknowledgements[0] === expectedAck,
    ackReadback: ack?.matches ?? false,
    seenAtAck: ack?.seen ?? false,
    fenced: engine['deliveryFenced'], active: CoreClient.restore(afterCore).isActive(departed),
    status: savedApp.conversations[departedId]?.status,
    coreUnchanged: equal(beforeCore, afterCore), appUnchanged: equal(beforeApp, afterApp),
    liveCoreUnchanged: equal(liveCoreBefore, engine['core'].snapshot()),
    liveAppUnchanged: liveAppBefore === JSON.stringify(engine['state']),
    ciphertextUnchanged: beforeRaw.every((bytes, i) => equal(bytes, afterRaw[i])),
    deferredSeen: [deferredId, welcomeId].some(id => engine['recent'].has(id) || savedApp.seen.includes(id)),
    noGroupHistory: await store.getBytes('messages:' + departedId) === undefined,
    groupHistory: groupHistory?.map((item) => item.text) ?? [], savedHistoryStatus: groupHistory?.[0]?.status,
    oldUpload: savedApp.transfers.some((item) => item.messageId === 'synthetic-old-send'),
    oldOutbox: savedApp.outbox.some((item) => item.messageId === 'synthetic-old-send'),
    exactReplayRecord: savedApp.rejoinAccepted?.[departedId]?.welcome === fixture.proof.welcome,
    unrelated: unrelated?.map(item => item.text) ?? [],
  }
}
self.onmessage = async (event: MessageEvent<Command>) => {
  try {
    await initialized
    const store = await SecureStore.open()
    let result: Awaited<ReturnType<typeof deliver>> | null = null
    if (event.data === 'seed' || event.data === 'seed-rejoin') await seed(store, event.data === 'seed-rejoin')
    else result = await deliver(store, event.data)
    if (prohibitedNetwork.length) throw new Error('Prohibited worker network: ' + prohibitedNetwork.join(', '))
    self.postMessage({ result })
  } catch (error) { self.postMessage({ error: String(error) }) }
}
