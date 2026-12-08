import { afterEach, describe, expect, it, vi } from 'vitest'
import { Engine } from './engine'
import { acceptCredential, api, CredentialRejectedError } from './api'
import { deriveBackupKeys, newRecoveryKey } from './backup'
import { BACKUP_SETUP_INTENT } from './storage'
import type { CoreEvent } from './protocol'

// No MLS operations execute in these tests. Backup sealing uses real WebCrypto.
vi.mock('./pkg/chat_core.js', () => ({}))

function linkedDevice(records = new Map<string, unknown>(), exclusiveStorage = true) {
  const emit = vi.fn<(event: CoreEvent) => void>()
  const engine = new Engine(emit, { exclusiveStorage })
  engine['account'] = { accountId: '11'.repeat(16), deviceId: '22'.repeat(16), username: 'me', displayName: 'Me', token: 'synthetic' }
  engine['core'] = { snapshot: () => new Uint8Array([1]) } as unknown as NonNullable<Engine['core']>
  const putJson = vi.fn(async (name: string, value: unknown) => { records.set(name, value) })
  const activateBackup = vi.fn(async (_core: Uint8Array, _app: Uint8Array, _key: CryptoKey, signal: AbortSignal) => {
    signal.throwIfAborted()
    records.delete(BACKUP_SETUP_INTENT)
  })
  const clear = vi.fn(async () => { records.clear() })
  engine['store'] = { getJson: async (name: string) => records.get(name), getKey: async () => undefined, putJson, activateBackup, clear } as unknown as Engine['store']
  return { engine, putJson, activateBackup, records, clear, emit }
}

function relay() {
  return {
    status: vi.spyOn(api, 'backupStatus').mockResolvedValue({ configured: false, snapshot_recorded: false }),
    create: vi.spyOn(api, 'createBackupKey').mockResolvedValue(undefined),
    first: vi.spyOn(api, 'uploadFirstBackup').mockResolvedValue(undefined),
    legacy: vi.spyOn(api, 'uploadBackup').mockResolvedValue(new Uint8Array()),
  }
}

function rejectSignIn(engine: Engine) {
  engine['onFrame']({ kind: 'error', requestId: 17, errorCode: 401 } as Parameters<Engine['onFrame']>[0], () => true, 17)
}

function completeRetry(engine: Engine) {
  // Model the credential transition from the matching successful auth reply.
  // The socket suite tests which replies can cause this transition.
  acceptCredential('synthetic')
  engine['authRejected'] = false
}

afterEach(() => {
  vi.useRealTimers()
  acceptCredential('synthetic')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('local backup key availability', () => {
  it('reports a configured backup with a missing key without changing or uploading it', async () => {
    const { engine, putJson, activateBackup, clear } = linkedDevice()
    const { create, first, legacy } = relay()
    const remove = vi.spyOn(api, 'deleteBackup').mockResolvedValue(undefined)
    const backup = { lastAt: 42 }
    engine['state'].backup = backup
    engine['backupDirty'] = true
    await engine.refreshLocalBackupKeyStatus()
    expect(engine.view()).toMatchObject({ backup: { lastAt: 42, localKeyStatus: 'missing' } })
    await expect(engine.backupNow()).rejects.toThrow('local backup key is missing')
    expect(engine['state'].backup).toBe(backup)
    expect(backup.lastAt).toBe(42)
    expect(engine['backupDirty']).toBe(true)
    for (const effect of [create, first, legacy, remove, putJson, activateBackup, clear]) expect(effect).not.toHaveBeenCalled()
  })

  it('keeps disabled backup distinct and does not confuse a storage failure with an absent key', async () => {
    const { engine } = linkedDevice()
    const { legacy } = relay()
    const getKey = vi.spyOn(engine['store'], 'getKey').mockRejectedValue(new Error('Storage unavailable'))
    await engine.refreshLocalBackupKeyStatus()
    await expect(engine.backupNow()).resolves.toBeUndefined()
    expect(getKey).not.toHaveBeenCalled()
    expect(engine.view()).toMatchObject({ backup: undefined })
    engine['state'].backup = { lastAt: 42 }
    await expect(engine.refreshLocalBackupKeyStatus()).rejects.toThrow('Storage unavailable')
    expect(engine.view()).toMatchObject({ backup: { localKeyStatus: 'unknown' } })
    await expect(engine.backupNow()).rejects.toThrow('Storage unavailable')
    expect(legacy).not.toHaveBeenCalled()
  })

  it('reports an available key without uploading', async () => {
    const { engine } = linkedDevice()
    const { legacy } = relay()
    const keys = await deriveBackupKeys(newRecoveryKey())
    engine['state'].backup = { lastAt: 42 }
    vi.spyOn(engine['store'], 'getKey').mockResolvedValue(keys.encryption)
    await engine.refreshLocalBackupKeyStatus()
    expect(engine.view()).toMatchObject({ backup: { localKeyStatus: 'available' } })
    expect(legacy).not.toHaveBeenCalled()
  })

  it.each(['missing', 'unknown'] as const)('publishes %s from the automatic backup key read', async (status) => {
    const { engine, emit, putJson, activateBackup, clear } = linkedDevice()
    const { create, first, legacy } = relay()
    const { encryption } = await deriveBackupKeys(newRecoveryKey())
    const getKey = vi.spyOn(engine['store'], 'getKey').mockResolvedValue(encryption)
    const backup = { lastAt: 42 }
    engine['state'].backup = backup
    engine['backupDirty'] = true
    engine['connection'] = 'online'
    await engine.refreshLocalBackupKeyStatus()
    expect(engine.view()).toMatchObject({ backup: { localKeyStatus: 'available' } })
    emit.mockClear()
    if (status === 'missing') getKey.mockResolvedValue(undefined)
    else getKey.mockRejectedValue(new Error('Storage unavailable'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.useFakeTimers()
    engine['startBackupTimer']()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(getKey).toHaveBeenCalledTimes(2)
    expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'view', view: expect.objectContaining({ backup: { lastAt: 42, localKeyStatus: status } }),
    }))
    expect(warn).toHaveBeenCalledTimes(1)
    expect(engine['state'].backup).toEqual({ lastAt: 42 })
    expect(engine['backupDirty']).toBe(true)
    for (const effect of [create, first, legacy, putJson, activateBackup, clear]) expect(effect).not.toHaveBeenCalled()
  })

  it('does not replace a newer observation with an older read', async () => {
    const { engine, emit } = linkedDevice()
    const { encryption } = await deriveBackupKeys(newRecoveryKey())
    engine['state'].backup = { lastAt: 42 }
    let finish!: (key: CryptoKey) => void
    const key = new Promise<CryptoKey>((resolve) => { finish = resolve })
    vi.spyOn(engine['store'], 'getKey').mockReturnValueOnce(key).mockResolvedValue(undefined)
    const older = engine.refreshLocalBackupKeyStatus()
    await engine.refreshLocalBackupKeyStatus()
    finish(encryption)
    await older
    expect(emit).toHaveBeenCalledTimes(1)
    expect(engine.view()).toMatchObject({ backup: { localKeyStatus: 'missing' } })
  })

  it.each([false, true])('rejects a delayed key after a newer missing read (recovered: %s)', async (recovered) => {
    const { engine, putJson } = linkedDevice()
    const { legacy } = relay()
    const { encryption } = await deriveBackupKeys(newRecoveryKey())
    engine['state'].backup = { lastAt: 42 }
    engine['backupDirty'] = true
    let finish!: (key: CryptoKey) => void
    const key = new Promise<CryptoKey>((resolve) => { finish = resolve })
    const getKey = vi.spyOn(engine['store'], 'getKey').mockReturnValueOnce(key).mockResolvedValue(undefined)
    const attempt = engine.backupNow()
    await engine.refreshLocalBackupKeyStatus()
    if (recovered) {
      getKey.mockResolvedValue(encryption)
      await engine.refreshLocalBackupKeyStatus()
    }
    const rejection = expect(attempt).rejects.toThrow(recovered ? 'backup key status changed' : 'local backup key is missing')
    finish(encryption)
    await rejection
    expect(engine.view()).toMatchObject({ backup: { lastAt: 42, localKeyStatus: recovered ? 'available' : 'missing' } })
    expect(engine['backupDirty']).toBe(true)
    expect(legacy).not.toHaveBeenCalled()
    expect(putJson).not.toHaveBeenCalled()
  })

  it.each([false, true])('rejects a sealed snapshot after a newer failed key read (recovered: %s)', async (recovered) => {
    const { engine, putJson } = linkedDevice()
    const { legacy } = relay()
    const { encryption } = await deriveBackupKeys(newRecoveryKey())
    engine['state'].backup = { lastAt: 42 }
    engine['backupDirty'] = true
    const getKey = vi.spyOn(engine['store'], 'getKey').mockResolvedValueOnce(encryption).mockRejectedValue(new Error('Storage unavailable'))
    let finish!: (sealed: ArrayBuffer) => void
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    const attempt = engine.backupNow()
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    await expect(engine.refreshLocalBackupKeyStatus()).rejects.toThrow('Storage unavailable')
    if (recovered) {
      getKey.mockResolvedValue(encryption)
      await engine.refreshLocalBackupKeyStatus()
    }
    const rejection = expect(attempt).rejects.toThrow(recovered ? 'backup key status changed' : 'could not check its backup key')
    finish(new ArrayBuffer(32))
    await rejection
    expect(engine.view()).toMatchObject({ backup: { lastAt: 42, localKeyStatus: recovered ? 'available' : 'unknown' } })
    expect(engine['backupDirty']).toBe(true)
    expect(legacy).not.toHaveBeenCalled()
    expect(putJson).not.toHaveBeenCalled()
  })

  it('does not settle an in-flight upload after key loss, but a fresh attempt can succeed', async () => {
    const { engine } = linkedDevice()
    const { legacy } = relay()
    const { encryption } = await deriveBackupKeys(newRecoveryKey())
    engine['state'].backup = { lastAt: 42 }
    engine['backupDirty'] = true
    const getKey = vi.spyOn(engine['store'], 'getKey').mockResolvedValue(encryption)
    const putBatch = vi.fn<Engine['store']['putBatch']>().mockResolvedValue(undefined)
    engine['store'].putBatch = putBatch
    let acknowledge!: (reply: Uint8Array) => void
    legacy.mockImplementationOnce(() => new Promise((resolve) => { acknowledge = resolve }))
    const attempt = engine.backupNow()
    await vi.waitFor(() => expect(acknowledge).toBeTypeOf('function'))
    getKey.mockResolvedValue(undefined)
    await engine.refreshLocalBackupKeyStatus()
    getKey.mockResolvedValue(encryption)
    await engine.refreshLocalBackupKeyStatus()
    const rejection = expect(attempt).rejects.toThrow('backup key status changed')
    acknowledge(new Uint8Array())
    await rejection
    expect(legacy).toHaveBeenCalledTimes(1)
    expect(putBatch).not.toHaveBeenCalled()
    expect(engine.view()).toMatchObject({ backup: { lastAt: 42, localKeyStatus: 'available' } })
    expect(engine['backupDirty']).toBe(true)

    await engine.backupNow()
    expect(legacy).toHaveBeenCalledTimes(2)
    expect(putBatch).toHaveBeenCalledTimes(1)
    expect(engine['state'].backup!.lastAt).toBeGreaterThan(42)
    expect(engine['backupDirty']).toBe(false)
  })

  it.each([
    ['backup configuration', 'Backup settings changed'],
    ['account session', 'session ended'],
  ] as const)('rejects a delayed key read after the %s changes', async (change, error) => {
    const { engine, emit } = linkedDevice()
    const { legacy } = relay()
    engine['state'].backup = { lastAt: 42 }
    let finish!: (key: undefined) => void
    const key = new Promise<undefined>((resolve) => { finish = resolve })
    vi.spyOn(engine['store'], 'getKey').mockReturnValue(key)
    const status = engine.refreshLocalBackupKeyStatus()
    const upload = engine.backupNow()
    if (change === 'account session') engine['draftEpoch']++
    else engine['state'].backup = { lastAt: 43 }
    finish(undefined)
    await Promise.all([
      expect(status).rejects.toThrow(error),
      expect(upload).rejects.toThrow(error),
    ])
    expect(emit).not.toHaveBeenCalled()
    expect(legacy).not.toHaveBeenCalled()
  })
})

describe('account backup setup guard', () => {
  it('does not register, upload or persist a key before confirmation, including after cancel', async () => {
    const { engine, putJson, activateBackup } = linkedDevice()
    const { create, first, legacy } = relay()
    const key = await engine.setupBackup()
    expect(key).toMatch(/^([A-Z2-7]{4}-){6}[A-Z2-7]{2}$/)
    await engine.backupNow()
    engine.cancelBackupSetup(key)
    await expect(engine.confirmBackupSetup(key)).rejects.toThrow('offer has ended')
    expect(create).not.toHaveBeenCalled()
    expect(first).not.toHaveBeenCalled()
    expect(legacy).not.toHaveBeenCalled()
    expect(putJson).not.toHaveBeenCalled()
    expect(activateBackup).not.toHaveBeenCalled()
  })

  it('does not replace the server key or upload when another device already configured it', async () => {
    const { engine, putJson } = linkedDevice()
    const { status, create, first } = relay()
    status.mockResolvedValue({ configured: true, snapshot_recorded: true })
    await expect(engine.setupBackup()).rejects.toThrow('already has a backup key')
    expect(create).not.toHaveBeenCalled()
    expect(first).not.toHaveBeenCalled()
    expect(putJson).not.toHaveBeenCalled()
  })

  it('does not activate or upload if another device wins the create race', async () => {
    const { engine, activateBackup } = linkedDevice()
    const { create, first } = relay()
    create.mockRejectedValue(new Error('already configured'))
    const key = await engine.setupBackup()
    await expect(engine.confirmBackupSetup(key)).rejects.toThrow('already configured')
    expect(activateBackup).not.toHaveBeenCalled()
    expect(first).not.toHaveBeenCalled()
    expect(engine['state'].backup).toBeUndefined()
  })

  it('resumes a lost registration response after reload without creating a new key', async () => {
    const { engine, records } = linkedDevice()
    const { create, first, legacy } = relay()
    create.mockRejectedValueOnce(new Error('response lost'))
    const key = await engine.setupBackup()
    await expect(engine.confirmBackupSetup(key)).rejects.toThrow('response lost')
    expect(first).not.toHaveBeenCalled()
    const intent = records.get(BACKUP_SETUP_INTENT)
    expect(intent).toEqual([{ accountId: '11'.repeat(16), deviceId: '22'.repeat(16), verifier: create.mock.calls[0][1] }])
    expect(JSON.stringify(intent)).not.toContain(key)
    const reloaded = linkedDevice(records)
    expect(await reloaded.engine.backupSetupPending()).toBe(true)
    const wrong = key.replace(/^[A-Z2-7]/, (char) => char === 'A' ? 'B' : 'A')
    await expect(reloaded.engine.resumeBackupSetup(wrong)).rejects.toThrow('setup started on this device')
    expect(first).not.toHaveBeenCalled()
    await reloaded.engine.resumeBackupSetup(key)
    expect(create).toHaveBeenCalledTimes(1)
    expect(first).toHaveBeenCalledExactlyOnceWith('synthetic', create.mock.calls[0][1], expect.any(Uint8Array), expect.any(AbortSignal))
    expect(reloaded.activateBackup).toHaveBeenCalledTimes(1)
    expect((reloaded.activateBackup.mock.calls[0][2]).extractable).toBe(false)
    expect(reloaded.engine['state'].backup?.lastAt).toEqual(expect.any(Number))
    expect(await reloaded.engine.backupSetupPending()).toBe(false)
    expect(legacy).not.toHaveBeenCalled()
  })

  it('requires explicit fresh setup when a resume finds no registered key', async () => {
    const { engine, records, activateBackup } = linkedDevice()
    const { create, first } = relay()
    create.mockRejectedValueOnce(new Error('response lost'))
    first.mockRejectedValueOnce(new Error('No recovery key is registered'))
    const key = await engine.setupBackup()
    await expect(engine.confirmBackupSetup(key)).rejects.toThrow('response lost')
    const reloaded = linkedDevice(records)
    await expect(reloaded.engine.resumeBackupSetup(key)).rejects.toThrow('No recovery key is registered')
    expect(create).toHaveBeenCalledTimes(1)
    expect(activateBackup).not.toHaveBeenCalled()
    expect(await reloaded.engine.setupBackup()).not.toBe(key)
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('keeps the earlier saved key when its lost create commits after a fresh retry begins', async () => {
    const { engine, records } = linkedDevice()
    const { create, first } = relay()
    create.mockRejectedValueOnce(new Error('response lost')).mockRejectedValueOnce(new Error('registration already exists'))
    const earlier = await engine.setupBackup()
    await expect(engine.confirmBackupSetup(earlier)).rejects.toThrow('response lost')
    const later = await engine.setupBackup()
    expect(later).not.toBe(earlier)
    // The second status read can show no key while the first request is
    // still on the server. The earlier insert eventually wins.
    await expect(engine.confirmBackupSetup(later)).rejects.toThrow('registration already exists')
    const [firstVerifier, secondVerifier] = create.mock.calls.map(([, verifier]) => verifier)
    const saved = records.get(BACKUP_SETUP_INTENT) as { verifier: string }[]
    expect(saved.map((intent) => intent.verifier)).toEqual([firstVerifier, secondVerifier])
    const reloaded = linkedDevice(records)
    first.mockImplementation(async (_token, verifier) => {
      if (verifier !== firstVerifier) throw new Error('different recovery key')
    })
    await expect(reloaded.engine.resumeBackupSetup(later)).rejects.toThrow('different recovery key')
    expect(reloaded.activateBackup).not.toHaveBeenCalled()
    await reloaded.engine.resumeBackupSetup(earlier)
    expect(reloaded.activateBackup).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledTimes(2)
    expect(records.has(BACKUP_SETUP_INTENT)).toBe(false)
  })

  it('keeps backup inactive if the first reply was lost and a snapshot now exists', async () => {
    const { engine, records, activateBackup } = linkedDevice()
    const { create, first, legacy } = relay()
    first.mockRejectedValueOnce(new Error('response lost')).mockRejectedValueOnce(new Error('A backup is already recorded'))
    const key = await engine.setupBackup()
    await expect(engine.confirmBackupSetup(key)).rejects.toThrow('response lost')
    await engine.backupNow()
    const reloaded = linkedDevice(records)
    await expect(reloaded.engine.resumeBackupSetup(key)).rejects.toThrow('A backup is already recorded')
    expect(create).toHaveBeenCalledTimes(1)
    expect(activateBackup).not.toHaveBeenCalled()
    expect(reloaded.activateBackup).not.toHaveBeenCalled()
    expect(legacy).not.toHaveBeenCalled()
    expect(reloaded.engine['state'].backup).toBeUndefined()
  })

  it.each(['/v1/backup/setup', '/v1/backup/first'] as const)('keeps setup intent when authentication is rejected during %s', async (interruptedPath) => {
    const { engine, records, activateBackup, clear } = linkedDevice()
    vi.spyOn(api, 'backupStatus').mockResolvedValue({ configured: false, snapshot_recorded: false })
    let finish!: (response: Response) => void
    const fetch = vi.fn(async (path: string, _init?: RequestInit) => path === interruptedPath
      ? new Promise<Response>((resolve) => { finish = resolve })
      : new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    const key = await engine.setupBackup()
    const pending = engine.confirmBackupSetup(key)
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    const intent = records.get(BACKUP_SETUP_INTENT)
    expect(intent).toEqual([{ accountId: '11'.repeat(16), deviceId: '22'.repeat(16), verifier: expect.any(String) }])
    rejectSignIn(engine)
    expect(fetch.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true)
    finish(new Response(null, { status: 204 }))
    await expect(pending).rejects.toBeInstanceOf(CredentialRejectedError)
    expect(engine['connection']).toBe('auth-rejected')
    expect(engine['account']?.token).toBe('synthetic')
    expect(engine['state'].backup).toBeUndefined()
    expect(clear).not.toHaveBeenCalled()
    expect(activateBackup).not.toHaveBeenCalled()
    expect(records.get(BACKUP_SETUP_INTENT)).toEqual(intent)
    const calls = fetch.mock.calls.length
    await expect(engine.resumeBackupSetup(key)).rejects.toBeInstanceOf(CredentialRejectedError)
    expect(fetch).toHaveBeenCalledTimes(calls)
    expect(records.get(BACKUP_SETUP_INTENT)).toEqual(intent)
  })

  it('does not upload a snapshot that was sealing across rejection and retry', async () => {
    const { engine } = linkedDevice()
    const { encryption } = await deriveBackupKeys(newRecoveryKey())
    vi.spyOn(engine['store'], 'getKey').mockResolvedValue(encryption)
    engine['state'].backup = { lastAt: 1 }
    const upload = vi.spyOn(api, 'uploadBackup').mockResolvedValue(new Uint8Array())
    let finish!: (data: ArrayBuffer) => void
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    const pending = engine.backupNow()
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    rejectSignIn(engine)
    completeRetry(engine)
    finish(new ArrayBuffer(32))
    await expect(pending).rejects.toBeInstanceOf(CredentialRejectedError)
    expect(upload).not.toHaveBeenCalled()
    expect(engine['state'].backup?.lastAt).toBe(1)
  })

  it('keeps the saved intent if confirmed first upload awaits activation across rejection and retry', async () => {
    const { engine, records, activateBackup } = linkedDevice()
    const { first } = relay()
    let finish!: () => void
    first.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const key = await engine.setupBackup()
    const setup = engine.confirmBackupSetup(key)
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    let release!: () => void
    const holder = engine['exclusive'](() => new Promise<void>((resolve) => { release = resolve }))
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    try {
      finish()
      await Promise.resolve()
      rejectSignIn(engine)
      completeRetry(engine)
    } finally {
      release()
      await holder
    }
    await expect(setup).rejects.toBeInstanceOf(CredentialRejectedError)
    expect(activateBackup).not.toHaveBeenCalled()
    expect(records.has(BACKUP_SETUP_INTENT)).toBe(true)
    expect(engine['state'].backup).toBeUndefined()
  })

  it('keeps backup inactive when the local transaction aborts after confirmed upload', async () => {
    const { engine, activateBackup } = linkedDevice()
    const { first, legacy } = relay()
    activateBackup.mockRejectedValueOnce(new Error('Local transaction aborted'))
    const key = await engine.setupBackup()
    await expect(engine.confirmBackupSetup(key)).rejects.toThrow('Local transaction aborted')
    expect(first).toHaveBeenCalledTimes(1)
    expect(await engine.backupSetupPending()).toBe(true)
    expect(engine['state'].backup).toBeUndefined()
    await engine.backupNow()
    expect(legacy).not.toHaveBeenCalled()
  })

  it('does not register after sign-out invalidates the session during the intent write', async () => {
    const { engine, putJson, activateBackup } = linkedDevice()
    const { create, first } = relay()
    const key = await engine.setupBackup()
    putJson.mockImplementationOnce(async () => { engine['draftEpoch']++ })
    await expect(engine.confirmBackupSetup(key)).rejects.toThrow()
    expect(create).not.toHaveBeenCalled()
    expect(first).not.toHaveBeenCalled()
    expect(activateBackup).not.toHaveBeenCalled()
  })

  it('does not activate after the session changes during the first upload', async () => {
    const { engine, activateBackup } = linkedDevice()
    const { first } = relay()
    first.mockImplementationOnce(async () => { engine['draftEpoch']++ })
    const key = await engine.setupBackup()
    await expect(engine.confirmBackupSetup(key)).rejects.toThrow()
    expect(activateBackup).not.toHaveBeenCalled()
  })

  it('aborts activation and clears the pending setup on real engine sign-out', async () => {
    const { engine, activateBackup, clear, records } = linkedDevice()
    relay()
    let signOut!: Promise<void>
    activateBackup.mockImplementationOnce(async (_core, _app, _key, signal) => {
      signOut = engine['signOut']('Synthetic revoked device')
      signal.throwIfAborted()
    })
    const key = await engine.setupBackup()
    await expect(engine.confirmBackupSetup(key)).rejects.toThrow()
    await signOut
    expect(clear).toHaveBeenCalledTimes(1)
    expect(records.has(BACKUP_SETUP_INTENT)).toBe(false)
    expect(engine['account']).toBeUndefined()
    expect(engine['state'].backup).toBeUndefined()
  })

  it('keeps the next scheduled backup dirty when history changes during the first upload', async () => {
    const { engine } = linkedDevice()
    const { first } = relay()
    first.mockImplementationOnce(async () => { engine['markBackupDirty']() })
    const key = await engine.setupBackup()
    await engine.confirmBackupSetup(key)
    expect(engine['state'].backup?.lastAt).toEqual(expect.any(Number))
    expect(engine['backupDirty']).toBe(true)
  })

  it('requires exclusive storage for new setup, without blocking status', async () => {
    const { engine } = linkedDevice(undefined, false)
    const { status } = relay()
    await expect(engine.setupBackup()).rejects.toThrow('lock this device’s storage')
    expect(status).not.toHaveBeenCalled()
    await expect(engine.backupStatus()).resolves.toEqual({ configured: false, snapshot_recorded: false })
  })

  it('fails closed when the server cannot supply a valid account status', async () => {
    const { engine } = linkedDevice()
    const { status, create } = relay()
    status.mockRejectedValueOnce(new Error('unsupported'))
      .mockResolvedValueOnce({ configured: false } as Awaited<ReturnType<typeof api.backupStatus>>)
    await expect(engine.setupBackup()).rejects.toThrow('unsupported')
    await expect(engine.setupBackup()).rejects.toThrow('Cannot verify account backup status')
    expect(create).not.toHaveBeenCalled()
  })

  it('returns only the two validated account status fields', async () => {
    const { engine } = linkedDevice()
    const { status } = relay()
    status.mockResolvedValue({ configured: true, snapshot_recorded: false, extra: 'ignored' } as Awaited<ReturnType<typeof api.backupStatus>>)
    await expect(engine.backupStatus()).resolves.toEqual({ configured: true, snapshot_recorded: false })
  })

  it('rejects an account status response from an ended session', async () => {
    const { engine } = linkedDevice()
    let release!: (status: { configured: boolean; snapshot_recorded: boolean }) => void
    vi.spyOn(api, 'backupStatus').mockImplementation(() => new Promise((resolve) => { release = resolve }))
    const status = engine.backupStatus()
    engine['draftEpoch']++
    release({ configured: false, snapshot_recorded: false })
    await expect(status).rejects.toThrow()
  })

  it('never falls back to a legacy write on an unsupported route or a non-confirming response', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('not found', { status: 404 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))
    const signal = new AbortController().signal
    await expect(api.createBackupKey('synthetic', 'verifier', signal)).rejects.toThrow('404')
    await expect(api.uploadFirstBackup('synthetic', 'verifier', new Uint8Array([1]), signal)).rejects.toThrow('200')
    expect(fetch.mock.calls.map(([path, init]) => [path, init?.method, init?.redirect])).toEqual([
      ['/v1/backup/setup', 'POST', 'error'], ['/v1/backup/first', 'PUT', 'error'],
    ])
  })
})
