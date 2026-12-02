import { SecureStore } from '../src/core/storage'

const worker = self as unknown as {
  onmessage: ((event: MessageEvent<{ phase: string; run: string }>) => void) | null
  postMessage(label: string): void
}
const payload = Uint8Array.of(11, 103, 157, 229)
let stage = 'input'

async function read<T>(store: string, name: string): Promise<T | undefined> {
  // Do not let this check create a database or repair an absent key.
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('chat', 2)
    request.onupgradeneeded = () => request.transaction!.abort()
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(store, 'readonly')
      const item = tx.objectStore(store).get(name)
      tx.oncomplete = () => resolve(item.result)
      tx.onabort = () => reject(tx.error)
    })
  } finally { db.close() }
}

async function check(phase: string, run: string) {
  if (!/^[A-F0-9-]{36}$/.test(run) || (phase !== 'seed' && phase !== 'verify')) throw new Error('input')
  const name = `ios-worker-persistence:${run}`
  stage = 'existing non-extractable key'
  const key = await read<CryptoKey>('keys', 'storage')
  if (!(key instanceof CryptoKey) || key.extractable || key.algorithm.name !== 'AES-GCM') throw new Error('key')
  // Refuse to create or replace a record on the verify launch.
  stage = 'previous ciphertext'
  const before = await read<Uint8Array>('kv', name)
  if (phase === 'seed' ? before !== undefined : before?.length !== 28 + payload.length) throw new Error('record')
  const store = await SecureStore.open((openStage) => {
    if (openStage === 'storage.generate-key') throw new Error('missing key')
  })
  if (phase === 'seed') {
    stage = 'ciphertext commit'
    await store.putBytes(name, payload)
    const ciphertext = await read<Uint8Array>('kv', name)
    if (!(ciphertext instanceof Uint8Array) || ciphertext.length !== 28 + payload.length) throw new Error('commit')
  }
  stage = 'decrypt'
  const opened = await store.getBytes(name)
  if (!opened || opened.length !== payload.length || !opened.every((byte, index) => byte === payload[index])) throw new Error('decrypt')
  if (phase === 'verify') {
    stage = 'fixture cleanup'
    await store.deleteBytes(name)
  }
  return phase === 'seed'
    ? 'Worker persistence: PASS existing key; encrypted commit and decrypt'
    : 'Worker persistence: PASS existing key; decrypt after relaunch'
}

worker.onmessage = ({ data }) => {
  worker.onmessage = null
  void check(data.phase, data.run).then(
    label => worker.postMessage(label),
    () => worker.postMessage(`Worker persistence: FAIL ${stage}`),
  )
}
