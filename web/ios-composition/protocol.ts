// Public test data only. Native code independently enforces the same limits.
export const dbName = 'chat-ios-synthetic-composition-v1'
export const record = 'fixture-a'
export const otherRecord = 'fixture-b'
export const fixture = Uint8Array.of(17, 31, 59, 83)
export type Phase = 'seed' | 'verify' | 'missing'
export type Operation = { op: 'phase' } | { op: 'seal' | 'open'; name: string; bytes: number[] }
export type Reply = { ok: true; phase?: Phase; bytes?: number[] } | { ok: false; code: string }
export type WorkerMessage = { id: number; request: Operation } | { status: string }
