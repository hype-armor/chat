// Use one stable name for every participating version of the shared chat DB.
const STORAGE_LOCK = 'chat:storage-owner'

/** The browser releases this lock when the dedicated worker ends. */
export async function holdChatStorage(start: () => void): Promise<never> {
  const locks = globalThis.navigator?.locks
  if (typeof locks?.request !== 'function') throw new Error('Web Locks unavailable')

  await locks.request(STORAGE_LOCK, { mode: 'exclusive' }, (lock) => {
    if (lock?.name !== STORAGE_LOCK || lock.mode !== 'exclusive') throw new Error('Chat storage lock not granted')
    start()
    // There is no safe in-page release: the engine owns sockets and async
    // writes until the worker ends. In particular, do not release on pagehide.
    return new Promise<never>(() => {})
  })
  throw new Error('Chat storage lock request ended')
}
