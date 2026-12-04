// Resumable transfers of sealed attachments (ADR-0025). Uploads larger
// than one part go up part by part and resume from what the server has;
// downloads come in byte ranges kept on the device, and resume from the
// last stored piece. Runs in the core worker.

import { ApiError, CredentialRejectedError, api, credentialGeneration } from './api'
import type { SecureStore } from './storage'

/** Uploads up to this size go in one request. Matches the server's part size. */
export const PART_BYTES = 8 * 1024 * 1024
/** Downloads are fetched and kept in pieces of this size. */
export const PIECE_BYTES = 4 * 1024 * 1024

export type Progress = (done: number, total: number) => void

/** A concurrent server completion may still finish. Keep its local retry data. */
export class UploadPendingError extends Error {
  constructor() { super('The upload may still be finishing. Retry this message later. If it expired, attach the file to a new message.') }
}

/**
 * Uploads `body`; returns the blob id. `session` holds the upload id of an
 * earlier attempt (if any) and is told about a new one, so a later call
 * resumes instead of starting over. Completion records the blob before the
 * upload ID is retired.
 */
export async function upload(
  token: string,
  body: Blob,
  session: { id?: string; save: (id: string) => Promise<void>; complete: (blobId: string) => Promise<void> },
  progress: Progress,
): Promise<string> {
  const generation = credentialGeneration(token)
  const current = () => { if (credentialGeneration(token) !== generation) throw new CredentialRejectedError() }
  if (body.size <= PART_BYTES) {
    const { blob_id } = await api.uploadBlob(token, body)
    await session.complete(blob_id)
    current()
    progress(body.size, body.size)
    return blob_id
  }
  // Completion uses the upload ID as the blob ID. A small range confirms a
  // lost response without another upload; the server charges a minimum download.
  const recoverCompleted = async (id: string): Promise<boolean> => {
    try {
      current()
      const length = Math.min(32, body.size)
      const probe = await api.downloadBlobRange(token, id, 0, length)
      const actual = new Uint8Array(await probe.arrayBuffer())
      const expected = new Uint8Array(await body.slice(0, length).arrayBuffer())
      current()
      if (actual.length !== expected.length || !actual.every((byte, i) => byte === expected[i])) throw new Error('The completed upload does not match this file')
      await session.complete(id)
      current()
      progress(body.size, body.size)
      return true
    } catch (error) {
      if (error instanceof CredentialRejectedError) throw error
      if (error instanceof ApiError && error.status === 404) return false
      // A failed probe cannot prove that the completion did not commit.
      throw new UploadPendingError()
    }
  }
  let id = session.id
  let received: number[] = []
  if (id) {
    try {
      received = (await api.uploadStatus(token, id)).received
      current()
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e
      if (await recoverCompleted(id)) return id
      // A blob 404 can also mean that its object store is unavailable. Do
      // not replace the only retry identity or allocate a duplicate upload.
      throw new UploadPendingError()
    }
  }
  if (!id) {
    current()
    id = (await api.createUpload(token, body.size)).upload_id
    await session.save(id)
    current()
  }
  const parts = Math.ceil(body.size / PART_BYTES)
  const have = new Set(received)
  const partSize = (n: number) => Math.min(PART_BYTES, body.size - n * PART_BYTES)
  let done = received.reduce((sum, n) => sum + partSize(n), 0)
  progress(done, body.size)
  for (let n = 0; n < parts; n++) {
    if (have.has(n)) continue
    current()
    try {
      await api.uploadPart(token, id, n, body.slice(n * PART_BYTES, n * PART_BYTES + partSize(n)))
    } catch (error) {
      if (!(error instanceof ApiError && [404, 409].includes(error.status))) throw error
      if (await recoverCompleted(id)) return id
      throw new UploadPendingError()
    }
    current()
    done += partSize(n)
    progress(done, body.size)
  }
  // A previous completion can still hold the server claim. Recheck a small,
  // bounded number of times. Never discard the retry identity on ambiguity.
  for (let attempt = 0; attempt < 4; attempt++) {
    current()
    try {
      const { blob_id } = await api.completeUpload(token, id)
      await session.complete(blob_id)
      current()
      return blob_id
    } catch (error) {
      if (!(error instanceof ApiError && [404, 409].includes(error.status))) throw error
      if (await recoverCompleted(id)) return id
      if (attempt === 3) throw new UploadPendingError()
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)))
    }
  }
  throw new UploadPendingError()
}

const pieceKey = (id: string, n: number) => `${id}#${n}`

/**
 * Downloads a blob of `size` bytes into the device's store under `id`,
 * resuming from pieces kept by an earlier attempt.
 */
export async function download(
  token: string,
  blobId: string,
  size: number,
  store: SecureStore,
  id: string,
  progress: Progress,
): Promise<Blob> {
  const generation = credentialGeneration(token)
  const current = () => { if (credentialGeneration(token) !== generation) throw new CredentialRejectedError() }
  const pieces = Math.max(1, Math.ceil(size / PIECE_BYTES))
  const kept: Blob[] = []
  for (let n = 0; n < pieces; n++) {
    let piece = await store.getFile(pieceKey(id, n))
    current()
    if (!piece) {
      progress(n * PIECE_BYTES, size)
      const from = n * PIECE_BYTES
      const to = Math.min(size, from + PIECE_BYTES)
      piece = await api.downloadBlobRange(token, blobId, from, to)
      current()
      if (piece.size !== to - from) throw new Error("This file doesn't match its message")
      await store.putFile(pieceKey(id, n), piece)
      current()
    }
    kept.push(piece)
  }
  const whole = new Blob(kept)
  current()
  await store.putFile(id, whole)
  current()
  for (let n = 0; n < pieces; n++) { await store.putFile(pieceKey(id, n), undefined); current() }
  progress(size, size)
  return whole
}
