// Encrypted key-value storage in IndexedDB (docs/03-architecture.md §3).
// Values are sealed with AES-GCM under a non-extractable WebCrypto key that
// lives in the same database: script can use it but never read it out.
// Attachments are kept as their sealed blobs (ADR-0024): their keys are in
// the message history, which is sealed like everything else.

import { plain } from './ids'

const DB_NAME = 'chat'
const STORES = ['kv', 'keys', 'files'] as const
export const BACKUP_SETUP_INTENT = 'backup-setup-intent'

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? new Error('Storage transaction aborted'))
  })
}

function openDb(): Promise<IDBDatabase> {
  const req = indexedDB.open(DB_NAME, 2)
  req.onupgradeneeded = () => {
    for (const name of STORES) {
      if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name)
    }
  }
  return request(req)
}

async function readRevision(keys: IDBObjectStore, name: string): Promise<number> {
  const key: IDBValidKey = ['atomic-revision', name]
  // Queue both requests while the transaction is active. get alone cannot
  // distinguish a missing record from a record containing undefined.
  const [value, presentKey] = await Promise.all([request(keys.get(key)), request(keys.getKey(key))])
  if (presentKey === undefined) return 0
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error('Invalid storage revision')
  return value as number
}

export type AtomicStorageMutation =
  | { store: 'kv'; name: string; value: Uint8Array | undefined }
  | { store: 'files'; name: string; value: Blob | undefined }

export class SecureStore {
  private reconnecting?: Promise<IDBDatabase>

  private constructor(
    private db: IDBDatabase,
    private readonly key: CryptoKey,
  ) {
    this.watchConnection(db)
  }

  private watchConnection(db: IDBDatabase): void {
    db.onversionchange = () => db.close()
  }

  private reconnect(): Promise<IDBDatabase> {
    if (this.reconnecting) return this.reconnecting
    this.reconnecting = (async () => {
      const db = await openDb()
      this.watchConnection(db)
      try {
        const tx = db.transaction('keys', 'readonly')
        const key = await request(tx.objectStore('keys').get('storage')) as CryptoKey | undefined
        if (!key) throw new Error('Local storage key is missing. Reopen the app to recover storage.')
        // Do not write cached ciphertext into a cleared or replaced database.
        // CryptoKey objects cannot be compared by identity after an IDB read.
        const iv = crypto.getRandomValues(new Uint8Array(12))
        const probe = crypto.getRandomValues(new Uint8Array(32))
        const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.key, probe)
        let opened: Uint8Array
        try {
          opened = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, sealed))
        } catch {
          throw new Error('Local storage key changed. Reopen the app to recover storage.')
        }
        if (opened.length !== probe.length || !opened.every((value, i) => value === probe[i])) {
          throw new Error('Local storage key changed. Reopen the app to recover storage.')
        }
        this.db = db
        return db
      } catch (error) {
        db.close()
        throw error
      }
    })().finally(() => { this.reconnecting = undefined })
    return this.reconnecting
  }

  private async transaction(stores: string | string[], mode: IDBTransactionMode): Promise<IDBTransaction> {
    const db = this.db
    try {
      return db.transaction(stores, mode)
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'InvalidStateError') throw error
      // Retry creation once. Never replay a transaction that already started.
      const current = this.db === db ? await this.reconnect() : this.db
      return current.transaction(stores, mode)
    }
  }

  static async open(): Promise<SecureStore> {
    const db = await openDb()
    try {
      const tx = db.transaction('keys', 'readonly')
      let key = (await request(tx.objectStore('keys').get('storage'))) as CryptoKey | undefined
      if (!key) {
        // Key generation must finish before the transaction starts. Concurrent
        // openers serialize their read and conditional add in this transaction.
        const candidate = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
        const creating = db.transaction('keys', 'readwrite')
        const done = committed(creating)
        try {
          const keys = creating.objectStore('keys')
          key = (await request(keys.get('storage'))) as CryptoKey | undefined
          if (!key) {
            await request(keys.add(candidate, 'storage'))
            key = candidate
          }
          await done
        } catch (error) {
          try { creating.abort() } catch { /* Already finished or aborted. */ }
          await done.catch(() => undefined)
          throw error
        }
      }
      return new SecureStore(db, key)
    } catch (error) {
      db.close()
      throw error
    }
  }

  async getBytes(name: string): Promise<Uint8Array | undefined> {
    const sealed = (await request((await this.transaction('kv', 'readonly')).objectStore('kv').get(name))) as
      | Uint8Array
      | undefined
    if (!sealed) return undefined
    const iv = sealed.slice(0, 12)
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, this.key, sealed.slice(12)))
  }

  /** Seal all values before opening one transaction. A completed batch is all-or-nothing. */
  async putBatch(entries: readonly (readonly [string, Uint8Array])[]): Promise<void> {
    return this.updateBatch(entries)
  }

  /** Atomically replace and delete encrypted records, such as a completed journal and its snapshots. */
  async updateBatch(entries: readonly (readonly [string, Uint8Array | undefined])[]): Promise<void> {
    if (new Set(entries.map(([name]) => name)).size !== entries.length) throw new Error('Duplicate storage key in batch')
    if (!entries.length) return
    const sealed = await Promise.all(entries.map(async ([name, value]) => [name, value === undefined ? undefined : await this.seal(value)] as const))
    const tx = await this.transaction('kv', 'readwrite')
    const done = committed(tx)
    try {
      const store = tx.objectStore('kv')
      const writes: Promise<unknown>[] = []
      for (const [name, value] of sealed) {
        const write = value === undefined ? request(store.delete(name)) : request(store.put(value, name))
        // A later put can throw before Promise.all attaches its handlers.
        void write.catch(() => undefined)
        writes.push(write)
      }
      await Promise.all([...writes, done])
    } catch (error) {
      // A synchronous put failure must not commit earlier requests in the batch.
      try { tx.abort() } catch { /* The transaction already finished or aborted. */ }
      await done.catch(() => undefined)
      throw error
    }
  }

  /** Publish first-setup activation with its app/core state, or none of them. */
  async activateBackup(core: Uint8Array, app: Uint8Array, key: CryptoKey, signal: AbortSignal): Promise<void> {
    const [sealedCore, sealedApp] = await Promise.all([this.seal(core), this.seal(app)])
    signal.throwIfAborted()
    const tx = await this.transaction(['kv', 'keys'], 'readwrite')
    const done = committed(tx)
    const abort = () => { try { tx.abort() } catch { /* Transaction already ended. */ } }
    signal.addEventListener('abort', abort, { once: true })
    try {
      signal.throwIfAborted()
      const kv = tx.objectStore('kv')
      // Attach handlers immediately: an IDB call can throw after an earlier write was queued.
      const writes = [done]
      const queue = <T>(operation: IDBRequest<T>) => {
        const write = request(operation).then(() => undefined)
        void write.catch(() => undefined)
        writes.push(write)
      }
      queue(kv.put(sealedCore, 'core'))
      queue(kv.put(sealedApp, 'app'))
      queue(tx.objectStore('keys').put(key, 'backup'))
      queue(kv.delete(BACKUP_SETUP_INTENT))
      await Promise.all(writes)
    } catch (error) {
      abort()
      await done.catch(() => undefined)
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  /** Read the device-local fence for a cooperative atomic writer. Missing fences start at 0. */
  async atomicRevision(name: string): Promise<number> {
    if (typeof name !== 'string' || !name) throw new Error('Invalid storage revision')
    const tx = await this.transaction('keys', 'readonly')
    return readRevision(tx.objectStore('keys'), name)
  }

  /**
   * Apply cooperative revision-fenced writes. KV values are encrypted here; file
   * values must already be sealed, as with putFile. File bytes are stored as an
   * ArrayBuffer, so Blob MIME types are not preserved. Other writers must use the
   * same fence; ordinary SecureStore methods do not participate in this CAS.
   */
  async atomicUpdate(name: string, expectedRevision: number, mutations: readonly AtomicStorageMutation[]): Promise<void> {
    if (typeof name !== 'string' || !name || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER) {
      throw new Error('Invalid storage revision')
    }
    const seen = new Set<string>()
    for (const mutation of mutations) {
      if (!mutation || (mutation.store !== 'kv' && mutation.store !== 'files') || typeof mutation.name !== 'string' ||
          (mutation.value !== undefined && !(mutation.store === 'kv' ? mutation.value instanceof Uint8Array : mutation.value instanceof Blob))) {
        throw new Error('Unsupported storage mutation')
      }
      const identity = JSON.stringify([mutation.store, mutation.name])
      if (seen.has(identity)) throw new Error('Duplicate storage key in batch')
      seen.add(identity)
    }
    // Snapshot and prepare everything before opening the transaction.
    const prepared = await Promise.all(mutations.map(async mutation => ({
      store: mutation.store, name: mutation.name,
      value: mutation.value === undefined ? undefined : mutation.store === 'kv'
        ? await this.seal(new Uint8Array(mutation.value as Uint8Array))
        : await (mutation.value as Blob).arrayBuffer(),
    })))
    const stores = Array.from(new Set(['keys', ...prepared.map(mutation => mutation.store)]))
    const tx = await this.transaction(stores, 'readwrite')
    const done = committed(tx)
    try {
      const keys = tx.objectStore('keys')
      const current = await readRevision(keys, name)
      if (current !== expectedRevision) throw new Error('Stale storage revision')
      const writes: Promise<unknown>[] = []
      for (const mutation of prepared) {
        const store = tx.objectStore(mutation.store)
        const write = mutation.value === undefined ? request(store.delete(mutation.name)) : request(store.put(mutation.value, mutation.name))
        void write.catch(() => undefined)
        writes.push(write)
      }
      const fence = request(keys.put(expectedRevision + 1, ['atomic-revision', name]))
      void fence.catch(() => undefined)
      await Promise.all([...writes, fence, done])
    } catch (error) {
      try { tx.abort() } catch { /* Already finished or aborted. */ }
      await done.catch(() => undefined)
      throw error
    }
  }

  private async seal(value: Uint8Array): Promise<Uint8Array> {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.key, plain(value)))
    const sealed = new Uint8Array(12 + ct.length)
    sealed.set(iv)
    sealed.set(ct, 12)
    return sealed
  }

  async putBytes(name: string, value: Uint8Array): Promise<void> {
    const sealed = await this.seal(value)
    const tx = await this.transaction('kv', 'readwrite')
    const done = committed(tx)
    // Request success is not acceptance: the transaction can still abort.
    await Promise.all([request(tx.objectStore('kv').put(sealed, name)), done])
  }

  /** Deletes a local encrypted record; resolves only after transaction completion. */
  async deleteBytes(name: string): Promise<void> {
    const tx = await this.transaction('kv', 'readwrite')
    const done = committed(tx)
    await Promise.all([request(tx.objectStore('kv').delete(name)), done])
  }

  async getJson<T>(name: string): Promise<T | undefined> {
    const bytes = await this.getBytes(name)
    return bytes && (JSON.parse(new TextDecoder().decode(bytes)) as T)
  }

  /** A non-extractable CryptoKey kept beside the storage key (e.g. the backup key). */
  async getKey(name: string): Promise<CryptoKey | undefined> {
    return (await request((await this.transaction('keys', 'readonly')).objectStore('keys').get(name))) as
      | CryptoKey
      | undefined
  }

  async putKey(name: string, key: CryptoKey | undefined): Promise<void> {
    const tx = await this.transaction('keys', 'readwrite')
    const done = committed(tx)
    const store = tx.objectStore('keys')
    const operation = key ? request(store.put(key, name)) : request(store.delete(name))
    await Promise.all([operation, done])
  }

  /** A sealed attachment, by message id. */
  async getFile(id: string): Promise<Blob | undefined> {
    const value = (await request((await this.transaction('files', 'readonly')).objectStore('files').get(id))) as
      | Blob
      | ArrayBuffer
      | undefined
    return value instanceof ArrayBuffer ? new Blob([value]) : value
  }

  async putFile(id: string, sealed: Blob | undefined): Promise<void> {
    const write = async (value?: Blob | ArrayBuffer) => {
      const tx = await this.transaction('files', 'readwrite')
      const done = committed(tx)
      const store = tx.objectStore('files')
      const operation = value === undefined ? request(store.delete(id)) : request(store.put(value, id))
      await Promise.all([operation, done])
    }
    if (!sealed) return write()
    try {
      await write(sealed)
    } catch {
      // WebKit can't store Blobs in private (ephemeral) sessions: keep bytes.
      // Read them first: a transaction closes while it waits on other work.
      const bytes = await sealed.arrayBuffer()
      await write(bytes)
    }
  }

  /** Deletes everything except the storage key (signing out). */
  async clear(): Promise<void> {
    const tx = await this.transaction(['kv', 'files'], 'readwrite')
    const done = committed(tx)
    await Promise.all([
      request(tx.objectStore('kv').clear()), request(tx.objectStore('files').clear()), done,
    ])
    await this.putKey('backup', undefined)
  }

  putJson(name: string, value: unknown): Promise<void> {
    return this.putBytes(name, new TextEncoder().encode(JSON.stringify(value)))
  }
}
