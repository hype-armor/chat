import { scriptUrl } from '../trusted-types'
import type {
  AppView,
  DeleteAccepted,
  DeletionScope,
  Draft,
  DraftSave,
  TextSent,
  BenchResult,
  ChatMessage,
  CoreEvent,
  MemberInfo,
  CoreRequest,
  CoreResponseBody,
  CoreStatus,
  DeviceInfo,
  StorageUsage,
  InviteOffer,
  LinkOffer,
  RejoinCode,
  LocationInfo,
  MediaInfo,
  MediaSettings,
  ResponseEnvelope,
  SafetyNumber,
  BlockedContact,
  ReportReason,
  MediaEnvelope,
  CallSignal,
  GroupCallStatus,
  IceServer,
} from './protocol'
import type { MapInfo } from './maps'
import type { MediaTransformOptions } from './media'

/** Chromium's encoded insertable streams (before RTCRtpScriptTransform). */
type EncodedStreamsTarget = { createEncodedStreams(): { readable: ReadableStream; writable: WritableStream } }

/** Chromium's older API, used wherever it exists. */
export function useEncodedStreams(): boolean {
  return typeof RTCRtpSender !== 'undefined' && 'createEncodedStreams' in RTCRtpSender.prototype
}

/** Whether this browser can put call media through SFrame (ADR-0030). */
export function canEncryptCalls(): boolean {
  return (
    typeof RTCRtpScriptTransform !== 'undefined' ||
    (typeof RTCRtpSender !== 'undefined' && 'createEncodedStreams' in RTCRtpSender.prototype)
  )
}
import workerUrl from './worker.ts?worker&url'

// React can initialize a page twice in development. An unused worker
// must not end up holding this page's lifetime storage lock.
let pageClient: CoreClient | undefined

/** The subset of `Worker` the client uses, so tests can substitute a fake. */
export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void
  addEventListener(type: 'message', listener: (event: MessageEvent<ResponseEnvelope>) => void): void
  addEventListener(type: 'error' | 'messageerror', listener: () => void): void
}

/** Promise-based access to the core worker, plus its pushed events. */
export class CoreClient {
  private nextId = 1
  private pending = new Map<number, (body: CoreResponseBody) => void>()
  private listeners = new Set<(event: CoreEvent) => void>()
  private failed = false
  private readonly failureMessage = 'The app lost contact with its chat worker. Reload the page to recover. The outcome of any pending action may be unknown.'

  constructor(private readonly worker: WorkerLike) {
    worker.addEventListener('message', ({ data }) => {
      if (this.failed) return
      if ('event' in data) {
        for (const listener of this.listeners) listener(data.event)
        return
      }
      const resolve = this.pending.get(data.id)
      if (resolve) {
        this.pending.delete(data.id)
        resolve(data.body)
      }
    })
    const fail = () => {
      if (this.failed) return
      this.failed = true
      const body: CoreResponseBody = { type: 'error', message: this.failureMessage }
      for (const resolve of this.pending.values()) resolve(body)
      this.pending.clear()
      const event: CoreEvent = { type: 'view', view: { phase: 'startup-error', message: this.failureMessage } }
      for (const listener of this.listeners) listener(event)
    }
    worker.addEventListener('error', fail)
    worker.addEventListener('messageerror', fail)
  }

  static start(): CoreClient {
    return (pageClient ??= new CoreClient(new Worker(scriptUrl(workerUrl), { type: 'module' })))
  }

  /** Subscribes to worker events; returns an unsubscribe function. */
  subscribe(listener: (event: CoreEvent) => void): () => void {
    this.listeners.add(listener)
    if (this.failed) listener({ type: 'view', view: { phase: 'startup-error', message: this.failureMessage } })
    return () => this.listeners.delete(listener)
  }

  async view(): Promise<AppView> {
    return expect(await this.call({ type: 'view' }), 'view').view
  }

  async retryAuthentication(): Promise<void> {
    expect(await this.call({ type: 'retryAuthentication' }), 'ok')
  }

  async signUp(username: string, displayName: string, invite?: string) {
    expect(await this.call({ type: 'signUp', username, displayName, invite }), 'ok')
  }

  async createInvite(): Promise<InviteOffer> {
    return expect(await this.call({ type: 'createInvite' }), 'invite').offer
  }

  async startChat(username: string): Promise<string> {
    return expect(await this.call({ type: 'startChat', username }), 'conversation').conversationId
  }

  async createGroup(name: string, usernames: string[], accountIds?: string[]): Promise<string> {
    return expect(await this.call({ type: 'createGroup', name, usernames, accountIds }), 'conversation').conversationId
  }

  async createRestrictedChannel(parentId: string, name: string, usernames: string[]): Promise<string> {
    return expect(await this.call({ type: 'createRestrictedChannel', parentId, name, usernames }), 'conversation').conversationId
  }

  async inviteToRestrictedChannel(channelId: string, usernames: string[]): Promise<void> {
    expect(await this.call({ type: 'inviteToRestrictedChannel', channelId, usernames }), 'ok')
  }

  async addRestrictedChannelDevices(channelId: string): Promise<void> {
    expect(await this.call({ type: 'addRestrictedChannelDevices', channelId }), 'ok')
  }

  async addMembers(conversationId: string, usernames: string[], accountIds?: string[]) {
    expect(await this.call({ type: 'addMembers', conversationId, usernames, accountIds }), 'ok')
  }

  async beginVerifiedRejoin(conversationId: string): Promise<RejoinCode> {
    return expect(await this.call({ type: 'beginVerifiedRejoin', conversationId }), 'rejoinCode').code
  }

  async cancelVerifiedRejoin(conversationId: string, requestId: string) {
    expect(await this.call({ type: 'cancelVerifiedRejoin', conversationId, requestId }), 'ok')
  }

  async confirmVerifiedRejoin(conversationId: string, code: string) {
    expect(await this.call({ type: 'confirmVerifiedRejoin', conversationId, code }), 'ok')
  }

  async issueVerifiedRejoin(conversationId: string, code: string): Promise<RejoinCode> {
    return expect(await this.call({ type: 'issueVerifiedRejoin', conversationId, code }), 'rejoinCode').code
  }

  async pushKey(): Promise<string> {
    return expect(await this.call({ type: 'pushKey' }), 'pushKey').key
  }

  async enablePush(subscription: PushSubscriptionJSON) {
    expect(await this.call({ type: 'enablePush', subscription }), 'ok')
  }

  async members(conversationId: string): Promise<MemberInfo[]> {
    return expect(await this.call({ type: 'members', conversationId }), 'members').members
  }

  async setGroupTopic(conversationId: string, text: string) {
    expect(await this.call({ type: 'setGroupTopic', conversationId, text }), 'ok')
  }

  async requestGroupTopic(conversationId: string) {
    expect(await this.call({ type: 'requestGroupTopic', conversationId }), 'ok')
  }

  async renameGroup(conversationId: string, name: string) {
    expect(await this.call({ type: 'renameGroup', conversationId, name }), 'ok')
  }

  async makeAdmin(conversationId: string, account: string) {
    expect(await this.call({ type: 'makeAdmin', conversationId, account }), 'ok')
  }

  async removeMember(conversationId: string, account: string) {
    expect(await this.call({ type: 'removeMember', conversationId, account }), 'ok')
  }

  async leaveGroup(conversationId: string) {
    expect(await this.call({ type: 'leaveGroup', conversationId }), 'ok')
  }

  async messages(conversationId: string): Promise<ChatMessage[]> {
    return expect(await this.call({ type: 'messages', conversationId }), 'messages').messages
  }

  async getDraft(conversationId: string): Promise<Draft> {
    return expect(await this.call({ type: 'getDraft', conversationId }), 'draft').draft
  }

  async saveDraft(conversationId: string, text: string, expectedRevision: number): Promise<DraftSave> {
    const { applied, draft } = expect(await this.call({ type: 'saveDraft', conversationId, text, expectedRevision }), 'draftSaved')
    return { applied, draft }
  }

  async deleteMessage(conversationId: string, messageId: string, scope: DeletionScope): Promise<DeleteAccepted> {
    const { accepted, scope: resultScope } = expect(await this.call({ type: 'deleteMessage', conversationId, messageId, scope }), 'deleteAccepted')
    return { accepted, scope: resultScope }
  }

  async retryDeletion(conversationId: string, deletionEventId: string): Promise<DeleteAccepted> {
    const { accepted, scope } = expect(await this.call({ type: 'retryDeletion', conversationId, deletionEventId }), 'deleteAccepted')
    return { accepted, scope }
  }

  async react(conversationId: string, targetId: string, emoji: string): Promise<void> {
    expect(await this.call({ type: 'react', conversationId, targetId, emoji }), 'ok')
  }

  async sendText(conversationId: string, text: string, replyTo?: string, draftRevision?: number): Promise<TextSent> {
    const { draft, consumedRevision } = expect(await this.call({ type: 'sendText', conversationId, text, replyTo, draftRevision }), 'textSent')
    return { ...(draft === undefined ? {} : { draft }), ...(consumedRevision === undefined ? {} : { consumedRevision }) }
  }

  async setTyping(conversationId: string, active: boolean) {
    expect(await this.call({ type: 'setTyping', conversationId, active }), 'ok')
  }

  async typing(conversationId: string) {
    return expect(await this.call({ type: 'typing', conversationId }), 'typing').typists
  }

  async setTypingIndicators(on: boolean) {
    expect(await this.call({ type: 'setTypingIndicators', on }), 'ok')
  }

  /** New device: a code to show; the view turns 'ready' once approved. */
  async startLink(): Promise<LinkOffer> {
    return expect(await this.call({ type: 'startLink' }), 'link').offer
  }

  async cancelLink() {
    return expect(await this.call({ type: 'cancelLink' }), 'linkCancelled').outcome
  }

  async leaveLink() {
    return expect(await this.call({ type: 'leaveLink' }), 'linkLeft').left
  }

  async retryLinkSetup() {
    expect(await this.call({ type: 'retryLinkSetup' }), 'ok')
  }

  /** Signed-in device: approves a scanned or typed code and adds the device. */
  async approveLink(text: string) {
    expect(await this.call({ type: 'approveLink', text }), 'ok')
  }

  async storageUsage(): Promise<StorageUsage> {
    return expect(await this.call({ type: 'storageUsage' }), 'storageUsage').usage
  }

  async devices(): Promise<DeviceInfo[]> {
    return expect(await this.call({ type: 'devices' }), 'devices').devices
  }

  async removeDevice(id: string) {
    expect(await this.call({ type: 'removeDevice', id }), 'ok')
  }

  /** Reads a QR code from an RGBA camera frame, in the worker. */
  async decodeQr(rgba: Uint8Array, width: number, height: number): Promise<string | undefined> {
    return expect(await this.call({ type: 'decodeQr', rgba, width, height }), 'qr').text
  }

  async safetyNumber(conversationId: string, account: string): Promise<SafetyNumber> {
    return expect(await this.call({ type: 'safetyNumber', conversationId, account }), 'safety').safety
  }

  async markVerified(conversationId: string, account: string) {
    expect(await this.call({ type: 'markVerified', conversationId, account }), 'ok')
  }

  /** Throws if the scanned code doesn't match. */
  async verifyScanned(conversationId: string, account: string, text: string) {
    expect(await this.call({ type: 'verifyScanned', conversationId, account, text }), 'ok')
  }

  /** Re-sends a message that failed. */
  async sendLocation(conversationId: string, location: LocationInfo) {
    expect(await this.call({ type: 'sendLocation', conversationId, location }), 'ok')
  }

  /** Starts sharing a live location in one conversation (FR-LOC-2). */
  async startLive(conversationId: string, durationMs: number | null, location: LocationInfo) {
    expect(await this.call({ type: 'startLive', conversationId, durationMs, location }), 'ok')
  }

  /** A new position for every live session; the worker decides what to send. */
  async iceServers(): Promise<IceServer[]> {
    return expect(await this.call({ type: 'iceServers' }), 'iceServers').servers
  }

  async callSignal(conversationId: string, signal: CallSignal) {
    expect(await this.call({ type: 'callSignal', conversationId, signal }), 'ok')
  }

  async groupCallJoin(conversationId: string, callId: string): Promise<{ url: string; token: string }> {
    const { url, token } = expect(await this.call({ type: 'groupCallJoin', conversationId, callId }), 'groupCallJoin')
    return { url, token }
  }

  async groupCallStatus(conversationId: string): Promise<GroupCallStatus | undefined> {
    return expect(await this.call({ type: 'groupCallStatus', conversationId }), 'groupCallStatus').call
  }

  async deviceNames(conversationId: string): Promise<Record<string, string>> {
    return expect(await this.call({ type: 'deviceNames', conversationId }), 'deviceNames').names
  }

  async liveUpdate(location: LocationInfo) {
    expect(await this.call({ type: 'liveUpdate', location }), 'ok')
  }

  async pauseLive() {
    expect(await this.call({ type: 'pauseLive' }), 'ok')
  }

  async stopLive(conversationId: string) {
    expect(await this.call({ type: 'stopLive', conversationId }), 'ok')
  }

  async stopLiveCard(conversationId: string, sessionId: string, messageId: string) {
    expect(await this.call({ type: 'stopLiveCard', conversationId, sessionId, messageId }), 'ok')
  }

  /** Whether the server has a basemap (ADR-0026). */
  async mapInfo(): Promise<MapInfo> {
    return expect(await this.call({ type: 'mapInfo' }), 'mapInfo').info
  }

  /** One basemap tile, fetched by the core worker. */
  async tile(z: number, x: number, y: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
    return expect(await this.call({ type: 'tile', z, x, y }), 'tile').data
  }

  /** Sends a photo or file; `caption` may be empty. */
  async sendFile(conversationId: string, file: File, caption: string, media?: MediaInfo, draftRevision?: number, rejoinGeneration?: string): Promise<TextSent> {
    const { draft, consumedRevision } = expect(await this.call({ type: 'sendFile', conversationId, file, caption, media, draftRevision, rejoinGeneration }), 'fileSent')
    return { ...(draft === undefined ? {} : { draft }), ...(consumedRevision === undefined ? {} : { consumedRevision }) }
  }

  /** Changes this account's encrypted profile name. */
  async setDisplayName(displayName: string) {
    expect(await this.call({ type: 'setDisplayName', displayName }), 'ok')
  }

  /** Sets this account's profile picture; without a file, removes it. */
  async setAvatar(file?: File) {
    expect(await this.call({ type: 'setAvatar', file }), 'ok')
  }

  /** An account's profile picture as base64 JPEG, if it has one. */
  async avatar(account: string): Promise<string | undefined> {
    return expect(await this.call({ type: 'avatar', account }), 'avatar').avatar
  }

  /** The decrypted file of a message. */
  async openAttachment(conversationId: string, messageId: string): Promise<Blob> {
    return expect(await this.call({ type: 'openAttachment', conversationId, messageId }), 'file').blob
  }

  async setMedia(media: MediaSettings) {
    expect(await this.call({ type: 'setMedia', media }), 'ok')
  }

  async retryMessage(conversationId: string, messageId: string) {
    expect(await this.call({ type: 'retryMessage', conversationId, messageId }), 'ok')
  }

  /** The user has seen this conversation's messages. */
  async markRead(conversationId: string) {
    expect(await this.call({ type: 'markRead', conversationId }), 'ok')
  }

  async setReadReceipts(on: boolean) {
    expect(await this.call({ type: 'setReadReceipts', on }), 'ok')
  }

  async setCallStats(on: boolean) {
    expect(await this.call({ type: 'setCallStats', on }), 'ok')
  }

  /** Counts a call for the opt-in statistics; never throws. */
  recordCall(kind: 'direct' | 'group', connected: boolean, setupMs?: number) {
    void this.call({ type: 'recordCall', kind, connected, setupMs })
  }

  async setRelayCalls(on: boolean) {
    expect(await this.call({ type: 'setRelayCalls', on }), 'ok')
  }

  /** Account configuration is independent of this device's upload capability. */
  async backupStatus(): Promise<{ configured: boolean; snapshotRecorded: boolean }> {
    const status = expect(await this.call({ type: 'backupStatus' }), 'backupStatus')
    return { configured: status.configured, snapshotRecorded: status.snapshot_recorded }
  }

  /** Generate a recovery key for the save prompt. This does not register it. */
  async setupBackup(): Promise<string> {
    return expect(await this.call({ type: 'setupBackup' }), 'recoveryKey').key
  }

  async confirmBackupSetup(key: string) {
    expect(await this.call({ type: 'confirmBackupSetup', key }), 'ok')
  }

  async cancelBackupSetup(key: string) {
    expect(await this.call({ type: 'cancelBackupSetup', key }), 'ok')
  }

  async resumeBackupSetup(key: string) {
    expect(await this.call({ type: 'resumeBackupSetup', key }), 'ok')
  }

  async backupSetupPending(): Promise<boolean> {
    return expect(await this.call({ type: 'backupSetupPending' }), 'backupSetupPending').pending
  }

  async backupNow() {
    expect(await this.call({ type: 'backupNow' }), 'ok')
  }

  async turnOffBackup() {
    expect(await this.call({ type: 'turnOffBackup' }), 'ok')
  }

  /** New device: restores the account from its backup (ADR-0022). */
  async restore(username: string, recoveryKey: string) {
    expect(await this.call({ type: 'restore', username, recoveryKey }), 'ok')
  }

  async renameUsername(username: string) {
    expect(await this.call({ type: 'renameUsername', username }), 'ok')
  }

  /** Deletes the account and all its server data; `username` confirms it. */
  async deleteAccount(username: string) {
    expect(await this.call({ type: 'deleteAccount', username }), 'ok')
  }

  async acceptRequest(conversationId: string) {
    expect(await this.call({ type: 'acceptRequest', conversationId }), 'ok')
  }

  async block(account: string) {
    expect(await this.call({ type: 'block', account }), 'ok')
  }

  async unblock(account: string) {
    expect(await this.call({ type: 'unblock', account }), 'ok')
  }

  async blocked(): Promise<BlockedContact[]> {
    return expect(await this.call({ type: 'blocked' }), 'blocked').contacts
  }

  /** Reports `account`, optionally with their recent messages in this chat. */
  async report(conversationId: string, account: string, reason: ReportReason, includeMessages: boolean) {
    expect(await this.call({ type: 'report', conversationId, account, reason, includeMessages }), 'ok')
  }

  async dismissAlert(id: string) {
    expect(await this.call({ type: 'dismissAlert', id }), 'ok')
  }

  async status(): Promise<CoreStatus> {
    return expect(await this.call({ type: 'status' }), 'status').status
  }

  async bench(members: number): Promise<BenchResult> {
    return expect(await this.call({ type: 'bench', members }), 'bench').result
  }

  /**
   * Routes an RTP sender's or receiver's encoded frames through the core
   * worker, which SFrame-encrypts or decrypts them (ADR-0030).
   */
  protectMedia(target: RTCRtpSender | RTCRtpReceiver, options: MediaTransformOptions) {
    if (!useEncodedStreams()) {
      target.transform = new RTCRtpScriptTransform(this.worker as Worker, options)
      return
    }
    const streams = (target as unknown as EncodedStreamsTarget).createEncodedStreams()
    const message: MediaEnvelope = { media: options, readable: streams.readable, writable: streams.writable }
    this.worker.postMessage(message, [streams.readable, streams.writable] as unknown as Transferable[])
  }

  private call(request: CoreRequest): Promise<CoreResponseBody> {
    if (this.failed) return Promise.resolve({ type: 'error', message: this.failureMessage })
    const id = this.nextId++
    return new Promise((resolve) => {
      this.pending.set(id, resolve)
      try {
        this.worker.postMessage({ id, request })
      } catch (error) {
        this.pending.delete(id)
        resolve({ type: 'error', message: error instanceof Error ? error.message : String(error) })
      }
    })
  }
}

function expect<T extends CoreResponseBody['type']>(
  body: CoreResponseBody,
  type: T,
): Extract<CoreResponseBody, { type: T }> {
  if (body.type === type) return body as Extract<CoreResponseBody, { type: T }>
  throw new Error(body.type === 'error' ? body.message : `unexpected response: ${body.type}`)
}
