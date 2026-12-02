// Test-only worker. Real MLS, Engine, WebCrypto, and IndexedDB without a service.
import init, { CoreClient, PendingClient, encodeAck } from '../core/pkg/chat_core.js'
import { Engine } from '../core/engine'
import { SecureStore } from '../core/storage'
import { RecentIds, makeIdentity, randomId, toHex } from '../core/ids'

type Frame = Parameters<Engine['onDeliver']>[0]
type Packet = { conversation: number[]; id: number[]; data: number[]; welcome: boolean }
type Delivery = 'future' | 'welcome' | 'direct' | 'removal'
type Command = Delivery | 'seed' | 'observe'
type Fixture = Record<Delivery, Packet>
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
async function seed(store: SecureStore) {
  const bobIdentity = makeIdentity(bobAccount, bobDevice)
  const alice = new PendingClient().intoClient(makeIdentity(aliceAccount, '22'.repeat(16)))
  const bob = new PendingClient().intoClient(bobIdentity)
  const group = alice.startConversation([bobIdentity], bob.keyPackages(1), randomId())
  const direct = alice.startConversation([bobIdentity], bob.keyPackages(1), randomId())
  bob.receive(group.welcome)
  bob.receive(direct.welcome)
  const removalId = randomId()
  const removal = alice.removeMembers(group.conversationId, [bobIdentity], removalId)
  alice.confirmCommit(group.conversationId)
  const welcomeId = randomId()
  const rejoin = alice.addMembers(group.conversationId, [bobIdentity], bob.keyPackages(1), randomId(), welcomeId)
  alice.confirmCommit(group.conversationId)
  const futureId = randomId(), directId = randomId()
  const packet = (conversation: Uint8Array, id: Uint8Array, data: Uint8Array, welcome = false): Packet => ({
    conversation: Array.from(conversation), id: Array.from(id), data: Array.from(data), welcome,
  })
  const fixture: Fixture = {
    future: packet(group.conversationId, futureId, alice.sendText(group.conversationId, 'deferred synthetic text', Date.now(), futureId)),
    welcome: packet(group.conversationId, welcomeId, rejoin.welcome, true),
    direct: packet(direct.conversationId, directId, alice.sendText(direct.conversationId, 'unrelated synthetic text', Date.now(), directId)),
    removal: packet(group.conversationId, removalId, removal.commit),
  }
  const engine = new Engine(() => {})
  const departed = toHex(group.conversationId), unrelated = toHex(direct.conversationId)
  engine['state'].conversations[departed] = { id: departed, peers: [aliceAccount], lastAt: 1, name: 'Departed group', status: 'left' }
  engine['state'].conversations[unrelated] = { id: unrelated, peers: [aliceAccount], lastAt: 1 }
  await store.putBatch([['core', bob.snapshot()], ['app', new TextEncoder().encode(JSON.stringify(engine['state']))]])
  await store.putJson('departed-group-fixture', fixture)
}

async function deliver(store: SecureStore, command: Exclude<Command, 'seed'>) {
  const fixture = required(await store.getJson<Fixture>('departed-group-fixture'))
  const beforeCore = required(await store.getBytes('core')), beforeApp = required(await store.getBytes('app'))
  const beforeRaw = await encryptedSnapshots()
  const events: string[] = []
  const engine = new Engine(event => events.push(event.type))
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
  const frame = command === 'observe' ? undefined : frameFor(fixture[command])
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
        if (keys.has('core') && keys.has('app')) order.push('core/app commit')
      }, { once: true })
    }
    return tx
  }
  IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
    const result = put.apply(this, args)
    if (this.name === 'kv' && args[1] !== undefined) writes.get(this.transaction)?.add(args[1])
    return result
  }
  try {
    // Check unrelated delivery on the same Engine that just deferred a group frame.
    if (command === 'direct') await engine['onDeliver'](frameFor(fixture.future))
    if (frame) await engine['onDeliver'](frame)
  } finally {
    IDBDatabase.prototype.transaction = transaction
    IDBObjectStore.prototype.put = put
  }
  const afterCore = required(await store.getBytes('core')), afterApp = required(await store.getBytes('app'))
  const afterRaw = await encryptedSnapshots()
  const departed = new Uint8Array(fixture.future.conversation)
  const departedId = toHex(departed)
  const deferredId = toHex(new Uint8Array(fixture.future.id))
  const welcomeId = toHex(new Uint8Array(fixture.welcome.id))
  const savedApp = JSON.parse(new TextDecoder().decode(afterApp)) as Engine['state']
  const unrelated = await directHistory()
  const ack = await ackReadback
  return {
    closes, events, order, acknowledgements: acknowledgements.length,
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
    unrelated: unrelated?.map(item => item.text) ?? [],
  }
}
self.onmessage = async (event: MessageEvent<Command>) => {
  try {
    await initialized
    const store = await SecureStore.open()
    let result: Awaited<ReturnType<typeof deliver>> | null = null
    if (event.data === 'seed') await seed(store)
    else result = await deliver(store, event.data)
    if (prohibitedNetwork.length) throw new Error('Prohibited worker network: ' + prohibitedNetwork.join(', '))
    self.postMessage({ result })
  } catch (error) { self.postMessage({ error: String(error) }) }
}
