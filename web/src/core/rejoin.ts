// Rejoin records are transferred in person, never over Chat. The digest
// binds bytes; it does not authenticate the person who shows the record.
import { fromBase64, toBase64 } from './api'
import { fromHex, plain, toHex } from './ids'

export const REJOIN_REQUEST_PREFIX = 'chat-rejoin-request-v1:'
export const REJOIN_APPROVAL_PREFIX = 'chat-rejoin-approval-v1:'
export const REJOIN_TTL_SECONDS = 600
const DOMAIN = new TextEncoder().encode('hype-armor/chat ordinary-rejoin verification v1\0')

export type RejoinRequest = { group: string; recipient: string; nonce: string; recipientKey: string; expires: number }
export type RejoinApproval = RejoinRequest & {
  verifier: string; verifierKey: string; keyPackage: string; epoch: bigint
  commitId: string; commit: string; welcomeId: string; welcome: string
}
export type RejoinAcceptance = { epoch: string; requestNonce: string; welcomeId: string; welcome: string; awaitingMetadataFrom?: string }

function combine(...parts: Uint8Array[]) {
  const bytes = new Uint8Array(parts.reduce((n, part) => n + part.length, 0))
  let offset = 0
  for (const part of parts) { bytes.set(part, offset); offset += part.length }
  return bytes
}
function uint64(value: bigint) {
  const bytes = new Uint8Array(8)
  new DataView(bytes.buffer).setBigUint64(0, value)
  return bytes
}
function decode(code: string, prefix: string, length: number) {
  if (code.length !== prefix.length + Math.ceil(length / 3) * 4 || !code.startsWith(prefix)) throw new Error('Invalid rejoin code')
  const encoded = code.slice(prefix.length)
  const bytes = fromBase64(encoded)
  if (bytes.length !== length || toBase64(bytes) !== encoded) throw new Error('Invalid rejoin code')
  return bytes
}
function field<T>(read: (count: number) => Uint8Array, n: number, convert: (bytes: Uint8Array) => T) {
  return convert(read(n))
}
function reader(bytes: Uint8Array) {
  let offset = 0
  return (count: number) => {
    const value = bytes.subarray(offset, offset + count)
    if (value.length !== count) throw new Error('Invalid rejoin code')
    offset += count
    return value
  }
}
const asUint64 = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0)
function expires(value: bigint) {
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error('Invalid rejoin deadline')
  return number
}
function readRequest(read: ReturnType<typeof reader>) {
  return { group: field(read, 16, toHex), recipient: field(read, 32, toHex),
    nonce: field(read, 32, toHex), recipientKey: field(read, 32, toHex) }
}
function requestFields(request: RejoinRequest) {
  return [request.group, request.recipient, request.nonce, request.recipientKey].map(fromHex)
}
export function sameRejoinRequest(a: RejoinRequest, b: RejoinRequest) {
  return a.group === b.group && a.recipient === b.recipient && a.nonce === b.nonce &&
    a.recipientKey === b.recipientKey && a.expires === b.expires
}
export const rejoinHash = async (bytes: Uint8Array) => toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', plain(bytes))))
export function encodeRejoinRequest(request: RejoinRequest) {
  return REJOIN_REQUEST_PREFIX + toBase64(combine(...requestFields(request), uint64(BigInt(request.expires))))
}
export function parseRejoinRequest(code: string): RejoinRequest {
  const read = reader(decode(code, REJOIN_REQUEST_PREFIX, 120))
  return { ...readRequest(read), expires: expires(field(read, 8, asUint64)) }
}
export async function encodeRejoinApproval(approval: RejoinApproval) {
  const body = combine(...requestFields(approval),
    ...[approval.verifier, approval.verifierKey, approval.keyPackage].map(fromHex), uint64(approval.epoch),
    ...[approval.commitId, approval.commit, approval.welcomeId, approval.welcome].map(fromHex), uint64(BigInt(approval.expires)))
  return REJOIN_APPROVAL_PREFIX + toBase64(combine(body, fromHex(await rejoinHash(combine(DOMAIN, body)))))
}
export async function parseRejoinApproval(code: string): Promise<RejoinApproval> {
  const bytes = decode(code, REJOIN_APPROVAL_PREFIX, 352)
  const body = bytes.subarray(0, 320)
  if (await rejoinHash(combine(DOMAIN, body)) !== toHex(bytes.subarray(320))) throw new Error('Rejoin code did not match')
  const read = reader(body)
  return { ...readRequest(read), verifier: field(read, 32, toHex), verifierKey: field(read, 32, toHex),
    keyPackage: field(read, 32, toHex), epoch: field(read, 8, asUint64), commitId: field(read, 16, toHex),
    commit: field(read, 32, toHex), welcomeId: field(read, 16, toHex), welcome: field(read, 32, toHex),
    expires: expires(field(read, 8, asUint64)) }
}
