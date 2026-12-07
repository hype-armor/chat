import { afterEach, describe, expect, it, vi } from 'vitest'
import { acceptCredential, ApiError, api, rejectCredential } from './api'
import { download, PART_BYTES, upload, UploadPendingError } from './transfers'
import type { SecureStore } from './storage'

const token = 'synthetic-transfer-token'
afterEach(() => { acceptCredential(token); vi.restoreAllMocks() })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('transfer credential generations', () => {
  it('does not upload a part after a local save crosses rejection and recovery', async () => {
    const saving = deferred<void>()
    const started = deferred<void>()
    vi.spyOn(api, 'createUpload').mockResolvedValue({ upload_id: 'synthetic-id', part_bytes: PART_BYTES, parts: 2 })
    const part = vi.spyOn(api, 'uploadPart')
    const pending = upload(token, new Blob([new Uint8Array(PART_BYTES + 1)]), {
      save: async () => { started.resolve(); await saving.promise }, complete: async () => {},
    }, () => {})
    await started.promise
    rejectCredential(token)
    acceptCredential(token)
    saving.resolve()
    await expect(pending).rejects.toThrow('Retry sign-in')
    expect(part).not.toHaveBeenCalled()
  })

  it('records a completed blob before an interrupted completion save returns', async () => {
    const saving = deferred<void>(), started = deferred<void>()
    vi.spyOn(api, 'createUpload').mockResolvedValue({ upload_id: 'synthetic-id', part_bytes: PART_BYTES, parts: 2 })
    vi.spyOn(api, 'uploadPart').mockResolvedValue()
    vi.spyOn(api, 'completeUpload').mockResolvedValue({ blob_id: 'synthetic-id', expires_in_days: 30 })
    let saved: string | undefined
    const pending = upload(token, new Blob([new Uint8Array(PART_BYTES + 1)]), {
      save: async () => {}, complete: async (id) => { started.resolve(); await saving.promise; saved = id },
    }, () => {})
    await started.promise
    rejectCredential(token)
    acceptCredential(token)
    saving.resolve()
    await expect(pending).rejects.toThrow('Retry sign-in')
    expect(saved).toBe('synthetic-id')
  })

  it('recovers a lost completion response without creating another upload', async () => {
    const body = new Blob([new Uint8Array(PART_BYTES + 1)])
    vi.spyOn(api, 'uploadStatus').mockRejectedValue(new ApiError(404, 'upload expired'))
    const create = vi.spyOn(api, 'createUpload')
    vi.spyOn(api, 'downloadBlobRange').mockResolvedValue(body.slice(0, 32))
    const complete = vi.fn(async (_id: string) => {})
    await expect(upload(token, body, { id: 'synthetic-id', save: async () => {}, complete }, () => {})).resolves.toBe('synthetic-id')
    expect(complete).toHaveBeenCalledWith('synthetic-id')
    expect(create).not.toHaveBeenCalled()
  })

  it('rechecks a concurrent completion claim and recovers the completed blob', async () => {
    const body = new Blob([new Uint8Array(PART_BYTES + 1)])
    vi.spyOn(api, 'uploadStatus').mockResolvedValue({ parts: 2, received: [0, 1] })
    const completeRequest = vi.spyOn(api, 'completeUpload').mockRejectedValueOnce(new ApiError(409, 'claim active')).mockRejectedValueOnce(new ApiError(404, 'session complete'))
    vi.spyOn(api, 'downloadBlobRange').mockRejectedValueOnce(new ApiError(404, 'not yet published')).mockResolvedValueOnce(body.slice(0, 32))
    const create = vi.spyOn(api, 'createUpload')
    const complete = vi.fn(async (_id: string) => {})
    await expect(upload(token, body, { id: 'synthetic-id', save: async () => {}, complete }, () => {})).resolves.toBe('synthetic-id')
    expect(completeRequest).toHaveBeenCalledTimes(2)
    expect(complete).toHaveBeenCalledWith('synthetic-id')
    expect(create).not.toHaveBeenCalled()
  })

  it('preserves an uncertain completion when its recovery probe fails', async () => {
    const body = new Blob([new Uint8Array(PART_BYTES + 1)])
    vi.spyOn(api, 'uploadStatus').mockResolvedValue({ parts: 2, received: [0, 1] })
    vi.spyOn(api, 'completeUpload').mockRejectedValue(new ApiError(409, 'claim active'))
    vi.spyOn(api, 'downloadBlobRange').mockRejectedValue(new ApiError(503, 'temporarily unavailable'))
    await expect(upload(token, body, { id: 'synthetic-id', save: async () => {}, complete: async () => {} }, () => {})).rejects.toBeInstanceOf(UploadPendingError)
  })

  it('does not create a duplicate when an old upload and blob both return 404', async () => {
    const body = new Blob([new Uint8Array(PART_BYTES + 1)])
    vi.spyOn(api, 'uploadStatus').mockRejectedValue(new ApiError(404, 'unknown upload'))
    vi.spyOn(api, 'downloadBlobRange').mockRejectedValue(new ApiError(404, 'object unavailable or expired'))
    const create = vi.spyOn(api, 'createUpload')
    await expect(upload(token, body, { id: 'synthetic-id', save: async () => {}, complete: async () => {} }, () => {})).rejects.toBeInstanceOf(UploadPendingError)
    expect(create).not.toHaveBeenCalled()
  })

  it('does not download a part after a cached read crosses rejection and recovery', async () => {
    const reading = deferred<Blob | undefined>()
    const started = deferred<void>()
    const store = { getFile: async () => { started.resolve(); return reading.promise } } as unknown as SecureStore
    const range = vi.spyOn(api, 'downloadBlobRange')
    const pending = download(token, 'synthetic-blob', 5, store, 'synthetic-message', () => {})
    await started.promise
    rejectCredential(token)
    acceptCredential(token)
    reading.resolve(undefined)
    await expect(pending).rejects.toThrow('Retry sign-in')
    expect(range).not.toHaveBeenCalled()
  })
})
