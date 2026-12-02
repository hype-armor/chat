import { Engine } from '../src/core/engine'
import { core_version, self_test } from '../src/core/pkg/chat_core.js'
import { SecureStore } from '../src/core/storage'
import { dbName, fixture, otherRecord, record, type Operation, type Reply, type WorkerMessage } from './protocol'

const channel = self as unknown as {
  postMessage(message: WorkerMessage): void
  onmessage: (event: MessageEvent<{ id: number; reply: Reply }>) => void
}
let id = 0
let pending: ((reply: Reply) => void) | undefined
let stage = 'phase'
channel.onmessage = ({ data }) => {
  if (!pending || data.id !== id) {
    channel.postMessage({ status: 'COMPOSITION: fail relay correlation' })
    return
  }
  const resolve = pending
  pending = undefined
  resolve(data.reply)
}

class Denied extends Error {
  constructor(readonly code: string) { super(code) }
}

async function call(request: Operation) {
  const reply = await new Promise<Reply>((resolve) => {
    if (pending) throw new Error('overlapping request')
    pending = resolve
    channel.postMessage({ id: ++id, request })
  })
  if (!reply.ok) throw new Denied(reply.code)
  return reply
}

function same(a: Uint8Array | undefined, b: Uint8Array) {
  return a?.length === b.length && a.every((byte, index) => byte === b[index])
}

async function rejected(code: string, operation: () => Promise<unknown>) {
  try { await operation() } catch (error) {
    if (error instanceof Denied && error.code === code) return
    throw error
  }
  throw new Error('expected refusal')
}

// Test fault injection only. The real SecureStore commits and reads the record.
async function raw(name: string, value?: Uint8Array): Promise<Uint8Array> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(dbName, 2)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  try {
    return await new Promise<Uint8Array>((resolve, reject) => {
      const tx = db.transaction('kv', value ? 'readwrite' : 'readonly')
      const kv = tx.objectStore('kv')
      const req = value ? kv.put(value, name) : kv.get(name)
      tx.oncomplete = () => resolve(value ?? req.result)
      tx.onabort = () => reject(tx.error)
    })
  } finally { db.close() }
}

async function run() {
  const { phase } = await call({ op: 'phase' })
  if (phase !== 'seed' && phase !== 'verify' && phase !== 'missing') throw new Error('phase')
  // This worker has no UI protocol router, signup, transport, or account input.
  // Deny every fetch except the bundled WASM asset used by Engine.start().
  const originalFetch = self.fetch.bind(self)
  Object.defineProperty(self, 'WebSocket', { value: undefined })
  self.fetch = (input, options) => {
    const value = input instanceof Request ? input.url : String(input)
    const url = new URL(value, self.location.href)
    return (!options?.method || options.method === 'GET') && (!(input instanceof Request) || input.method === 'GET') &&
      url.protocol === 'capacitor:' && url.hostname === 'localhost' && !url.port &&
      /^\/compose\/assets\/chat_core_bg[-\w]*\.wasm$/.test(url.pathname) && !url.search && !url.hash
      ? originalFetch(input, options) : Promise.reject(new Error('offline fixture'))
  }
  let store: SecureStore | undefined
  const engine = new Engine(() => {}, {
    openStore: async () => store = await SecureStore.openIsolated(dbName, {
      seal: async (name, value) => {
        if (name !== record || !same(value, fixture)) throw new Denied('scope')
        return Uint8Array.from((await call({ op: 'seal', name, bytes: [...value] })).bytes ?? [])
      },
      open: async (name, sealed) => {
        if (name !== record && name !== otherRecord) throw new Denied('scope')
        const value = Uint8Array.from((await call({ op: 'open', name, bytes: [...sealed] })).bytes ?? [])
        if (!same(value, fixture)) throw new Denied('scope')
        return value
      },
    }),
  })
  stage = 'engine and WASM/MLS'
  await engine.start()
  if (!store || engine.view().phase !== 'signed-out' || !core_version() || !self_test()) throw new Error('engine')
  const local = store as SecureStore
  stage = 'scope'
  await rejected('scope', () => call({ op: 'seal', name: 'account', bytes: [...fixture] }))
  await rejected('scope', () => call({ op: 'seal', name: record, bytes: [0, 0, 0, 0] }))
  if (phase === 'seed') {
    stage = 'commit and open'
    if (await local.getBytes(record) !== undefined) throw new Error('unexpected record')
    await local.putBytes(record, fixture)
    const sealed = await raw(record)
    if (sealed?.length !== 33 || same(sealed, fixture) || !same(await local.getBytes(record), fixture)) throw new Error('seed')
    stage = 'account and core refusal'
    for (const forbidden of ['account', 'core']) {
      await raw(forbidden, sealed)
      try {
        const blocked = new Engine(() => {}, { openStore: async () => local })
        await rejected('scope', () => blocked.start())
      } finally { await local.deleteBytes(forbidden) }
    }
    return 'COMPOSITION: PASS engine WASM/MLS; commit and open; account and core denied'
  }

  stage = 'read committed ciphertext'
  const sealed = await raw(record)
  if (sealed?.length !== 33) throw new Error('no prior ciphertext')
  if (phase === 'missing') {
    stage = 'missing key'
    await rejected('missing-key', () => local.getBytes(record))
    await rejected('missing-key', () => local.putBytes(record, fixture))
    await rejected('missing-key', () => local.getBytes(record))
    if (!same(await raw(record), sealed)) throw new Error('ciphertext changed')
    return 'COMPOSITION: PASS missing key; no replacement or fallback'
  }
  stage = 'fresh process open'
  if (!same(await local.getBytes(record), fixture)) throw new Error('relaunch')
  const altered = sealed.slice()
  altered[13] ^= 1
  stage = 'tamper'
  await raw(record, altered)
  try { await rejected('authentication', () => local.getBytes(record)) } finally { await raw(record, sealed) }
  stage = 'record substitution'
  await raw(otherRecord, sealed)
  try { await rejected('authentication', () => local.getBytes(otherRecord)) } finally { await local.deleteBytes(otherRecord) }
  return 'COMPOSITION: PASS fresh process open; tamper and substitution rejected'
}

void run().then(
  status => channel.postMessage({ status }),
  () => channel.postMessage({ status: `COMPOSITION: fail ${stage}` }),
)
