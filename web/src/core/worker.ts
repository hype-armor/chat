// The core worker: hosts the engine (keys, storage, network) off the UI
// thread (docs/03-architecture.md §3).
import { GroupBench, core_version, decodeQr, self_test } from './pkg/chat_core.js'
import { Engine, describeError } from './engine'
import { mapInfo, tile } from './maps'
import type { AppView, CoreEvent, CoreResponseBody, MediaEnvelope, RequestEnvelope } from './protocol'
import type { MediaTransformOptions } from './media'
import { holdChatStorage } from './tab-ownership'

const groupTopics = import.meta.env.VITE_EXPERIMENTAL_GROUP_TOPICS === 'true'
const emit = (event: CoreEvent) => self.postMessage({ id: 0, event })

async function startEngine(exclusiveStorage: boolean): Promise<Engine> {
  const engine = new Engine(emit, {
    restrictedChannels: import.meta.env.VITE_EXPERIMENTAL_RESTRICTED_CHANNELS === 'true',
    groupTopics,
    exclusiveStorage,
  })
  await engine.start()
  return engine
}

let started: Promise<Engine> | undefined
let blocked: Extract<AppView, { phase: 'waiting-for-tab' | 'startup-error' }> | undefined
const fail = (message: string) => {
  blocked = { phase: 'startup-error', message }
  emit({ type: 'view', view: blocked })
}

// Rejoin replaces a durable MLS snapshot. An earlier snapshot in a second
// worker must not overwrite it after ACK. Every worker on a supporting
// browser acquires the same existing lifetime lock, not just rejoin workers.
function storageLockAvailable(): boolean {
  try { return typeof globalThis.navigator?.locks?.request === 'function' } catch { return true }
}

if (groupTopics || storageLockAvailable()) {
  blocked = { phase: 'waiting-for-tab' }
  void holdChatStorage(() => {
    blocked = undefined
    emit({ type: 'view', view: { phase: 'loading' } })
    started = startEngine(true)
    // Do not give up ownership on partial startup. The old engine may have
    // opened storage or started background work. Closing the tab ends it.
    void started.catch((e) => fail(describeError(e)))
  }).catch(() => fail('This build needs Web Locks to open chat storage safely. Try a browser with Web Locks support.'))
} else {
  // Keep ordinary chat available without Web Locks. Rejoin is not available.
  started = startEngine(false)
}

async function handle(engine: Engine, { request }: RequestEnvelope): Promise<CoreResponseBody> {
  switch (request.type) {
    case 'view':
      return { type: 'view', view: engine.view() }
    case 'retryAuthentication':
      engine.retryAuthentication()
      return { type: 'ok' }
    case 'signUp':
      await engine.signUp(request.username, request.displayName, request.invite)
      return { type: 'ok' }
    case 'createInvite':
      return { type: 'invite', offer: await engine.createInvite() }
    case 'startChat':
      return { type: 'conversation', conversationId: await engine.startChat(request.username) }
    case 'createGroup':
      return { type: 'conversation', conversationId: await engine.createGroup(request.name, request.usernames, request.accountIds) }
    case 'createRestrictedChannel':
      return { type: 'conversation', conversationId: await engine.createRestrictedChannel(request.parentId, request.name, request.usernames) }
    case 'inviteToRestrictedChannel':
      await engine.inviteToRestrictedChannel(request.channelId, request.usernames)
      return { type: 'ok' }
    case 'addRestrictedChannelDevices':
      await engine.addRestrictedChannelDevices(request.channelId)
      return { type: 'ok' }
    case 'beginVerifiedRejoin':
      return { type: 'rejoinCode', code: await engine.beginVerifiedRejoin(request.conversationId) }
    case 'cancelVerifiedRejoin':
      await engine.cancelVerifiedRejoin(request.conversationId, request.requestId)
      return { type: 'ok' }
    case 'issueVerifiedRejoin':
      return { type: 'rejoinCode', code: await engine.issueVerifiedRejoin(request.conversationId, request.code) }
    case 'confirmVerifiedRejoin':
      await engine.confirmVerifiedRejoin(request.conversationId, request.code)
      return { type: 'ok' }
    case 'addMembers':
      await engine.addMembers(request.conversationId, request.usernames, request.accountIds)
      return { type: 'ok' }
    case 'pushKey':
      return { type: 'pushKey', key: await engine.pushKey() }
    case 'enablePush':
      await engine.enablePush(request.subscription)
      return { type: 'ok' }
    case 'members':
      return { type: 'members', members: engine.members(request.conversationId) }
    case 'setGroupTopic':
      await engine.setGroupTopic(request.conversationId, request.text)
      return { type: 'ok' }
    case 'requestGroupTopic':
      await engine.requestGroupTopic(request.conversationId)
      return { type: 'ok' }
    case 'renameGroup':
      await engine.renameGroup(request.conversationId, request.name)
      return { type: 'ok' }
    case 'makeAdmin':
      await engine.makeAdmin(request.conversationId, request.account)
      return { type: 'ok' }
    case 'removeMember':
      await engine.removeMember(request.conversationId, request.account)
      return { type: 'ok' }
    case 'leaveGroup':
      await engine.leaveGroup(request.conversationId)
      return { type: 'ok' }
    case 'messages':
      return { type: 'messages', messages: await engine.messages(request.conversationId) }
    case 'getDraft':
      return { type: 'draft', draft: await engine.getDraft(request.conversationId) }
    case 'saveDraft':
      return { type: 'draftSaved', ...await engine.saveDraft(request.conversationId, request.text, request.expectedRevision) }
    case 'sendText':
      return { type: 'textSent', ...await engine.sendText(request.conversationId, request.text, request.replyTo, request.draftRevision) }
    case 'deleteMessage':
      return { type: 'deleteAccepted', ...await engine.deleteMessage(request.conversationId, request.messageId, request.scope) }
    case 'retryDeletion':
      return { type: 'deleteAccepted', ...await engine.retryDeletion(request.conversationId, request.deletionEventId) }
    case 'react':
      await engine.react(request.conversationId, request.targetId, request.emoji)
      return { type: 'ok' }
    case 'setTyping':
      await engine.setTyping(request.conversationId, request.active)
      return { type: 'ok' }
    case 'typing':
      return { type: 'typing', typists: engine.typing(request.conversationId) }
    case 'setTypingIndicators':
      await engine.setTypingIndicators(request.on)
      return { type: 'ok' }
    case 'sendLocation':
      await engine.sendLocation(request.conversationId, request.location)
      return { type: 'ok' }
    case 'startLive':
      await engine.startLive(request.conversationId, request.durationMs, request.location)
      return { type: 'ok' }
    case 'liveUpdate':
      await engine.liveUpdate(request.location)
      return { type: 'ok' }
    case 'pauseLive':
      engine.pauseLive()
      return { type: 'ok' }
    case 'stopLive':
      await engine.stopLive(request.conversationId)
      return { type: 'ok' }
    case 'iceServers':
      return { type: 'iceServers', servers: await engine.iceServers() }
    case 'callSignal':
      await engine.callSignal(request.conversationId, request.signal)
      return { type: 'ok' }
    case 'groupCallJoin':
      return { type: 'groupCallJoin', ...(await engine.groupCallJoin(request.conversationId, request.callId)) }
    case 'groupCallStatus':
      return { type: 'groupCallStatus', call: await engine.groupCallStatus(request.conversationId) }
    case 'deviceNames':
      return { type: 'deviceNames', names: engine.deviceNames(request.conversationId) }
    case 'mapInfo':
      return { type: 'mapInfo', info: await mapInfo(engine.token()) }
    case 'tile': {
      const data = await tile(request.z, request.x, request.y, engine.token())
      return { type: 'tile', data: data as Uint8Array<ArrayBuffer> | undefined }
    }
    case 'sendFile':
      return { type: 'fileSent', ...await engine.sendFile(request.conversationId, request.file, request.caption, request.media, request.draftRevision, request.rejoinGeneration) }
    case 'openAttachment':
      return { type: 'file', blob: await engine.openAttachment(request.conversationId, request.messageId) }
    case 'setDisplayName':
      await engine.setDisplayName(request.displayName)
      return { type: 'ok' }
    case 'setAvatar':
      await engine.setAvatar(request.file)
      return { type: 'ok' }
    case 'avatar':
      return { type: 'avatar', avatar: engine.avatarOf(request.account) }
    case 'startLink':
      return { type: 'link', offer: await engine.startLink() }
    case 'cancelLink':
      return { type: 'linkCancelled', outcome: await engine.cancelLink() }
    case 'leaveLink':
      return { type: 'linkLeft', left: await engine.leaveLink() }
    case 'retryLinkSetup':
      await engine.retryLinkSetup()
      return { type: 'ok' }
    case 'approveLink':
      await engine.approveLink(request.text)
      return { type: 'ok' }
    case 'storageUsage':
      return { type: 'storageUsage', usage: await engine.storageUsage() }
    case 'devices':
      return { type: 'devices', devices: await engine.devices() }
    case 'removeDevice':
      await engine.removeDevice(request.id)
      return { type: 'ok' }
    case 'decodeQr':
      return { type: 'qr', text: decodeQr(request.rgba, request.width, request.height) }
    case 'safetyNumber':
      return { type: 'safety', safety: engine.safetyNumber(request.conversationId, request.account) }
    case 'markVerified':
      await engine.markVerified(request.conversationId, request.account)
      return { type: 'ok' }
    case 'verifyScanned':
      await engine.verifyScanned(request.conversationId, request.account, request.text)
      return { type: 'ok' }
    case 'retryMessage':
      await engine.retryMessage(request.conversationId, request.messageId)
      return { type: 'ok' }
    case 'markRead':
      await engine.markRead(request.conversationId)
      return { type: 'ok' }
    case 'setMedia':
      await engine.setMedia(request.media)
      return { type: 'ok' }
    case 'setReadReceipts':
      await engine.setReadReceipts(request.on)
      return { type: 'ok' }
    case 'setCallStats':
      await engine.setCallStats(request.on)
      return { type: 'ok' }
    case 'recordCall':
      await engine.recordCall(request.kind, request.connected, request.setupMs)
      return { type: 'ok' }
    case 'setRelayCalls':
      await engine.setRelayCalls(request.on)
      return { type: 'ok' }
    case 'backupStatus':
      return { type: 'backupStatus', ...(await engine.backupStatus()) }
    case 'setupBackup':
      return { type: 'recoveryKey', key: await engine.setupBackup() }
    case 'confirmBackupSetup':
      await engine.confirmBackupSetup(request.key)
      return { type: 'ok' }
    case 'cancelBackupSetup':
      engine.cancelBackupSetup(request.key)
      return { type: 'ok' }
    case 'resumeBackupSetup':
      await engine.resumeBackupSetup(request.key)
      return { type: 'ok' }
    case 'backupSetupPending':
      return { type: 'backupSetupPending', pending: await engine.backupSetupPending() }
    case 'refreshLocalBackupKeyStatus':
      await engine.refreshLocalBackupKeyStatus()
      return { type: 'ok' }
    case 'backupNow':
      await engine.backupNow()
      return { type: 'ok' }
    case 'turnOffBackup':
      await engine.turnOffBackup()
      return { type: 'ok' }
    case 'restore':
      await engine.restore(request.username, request.recoveryKey)
      return { type: 'ok' }
    case 'renameUsername':
      await engine.renameUsername(request.username)
      return { type: 'ok' }
    case 'deleteAccount':
      await engine.deleteAccount(request.username)
      return { type: 'ok' }
    case 'acceptRequest':
      await engine.acceptRequest(request.conversationId)
      return { type: 'ok' }
    case 'block':
      await engine.block(request.account)
      return { type: 'ok' }
    case 'unblock':
      await engine.unblock(request.account)
      return { type: 'ok' }
    case 'blocked':
      return { type: 'blocked', contacts: engine.blockedContacts() }
    case 'report':
      await engine.report(request.conversationId, request.account, request.reason, request.includeMessages)
      return { type: 'ok' }
    case 'dismissAlert':
      await engine.dismissAlert(request.id)
      return { type: 'ok' }
    case 'status':
      return { type: 'status', status: { version: core_version(), selfTest: self_test() } }
    case 'bench': {
      const t0 = performance.now()
      const bench = new GroupBench(request.members)
      const t1 = performance.now()
      const commitBytes = bench.commitUpdate()
      const t2 = performance.now()
      const members = bench.memberCount()
      bench.free()
      return { type: 'bench', result: { members, setupMs: t1 - t0, commitMs: t2 - t1, commitBytes } }
    }
  }
}

// Call media (ADR-0030): RTCRtpScriptTransform hands encoded frames here.
self.addEventListener('rtctransform', (event) => {
  const { transformer } = event as unknown as {
    transformer: { readable: ReadableStream; writable: WritableStream; options: MediaTransformOptions }
  }
  attachMedia(transformer.readable, transformer.writable, transformer.options)
})

function attachMedia(readable: ReadableStream, writable: WritableStream, options: MediaTransformOptions) {
  if (blocked || !started) {
    void readable.cancel().catch(() => undefined)
    void writable.abort().catch(() => undefined)
    return
  }
  void started
    .then((engine) => engine.attachMedia(readable, writable, options))
    .catch((e) => console.warn('call media transform failed', e))
}

self.onmessage = async (event: MessageEvent<RequestEnvelope | MediaEnvelope>) => {
  if ('media' in event.data) {
    // Chromium's encoded streams, transferred from the page.
    const { readable, writable, media } = event.data
    attachMedia(readable, writable, media)
    return
  }
  const { id, request } = event.data
  let body: CoreResponseBody
  const startup = started
  if (blocked) {
    body = request.type === 'view'
      ? { type: 'view', view: blocked }
      : { type: 'error', message: blocked.phase === 'waiting-for-tab' ? 'Another Chat tab is open.' : blocked.message }
    self.postMessage({ id, body })
    return
  }
  try {
    if (!startup) throw new Error('Chat has not started.')
    body = await handle(await startup, event.data)
  } catch (e) {
    body = { type: 'error', message: describeError(e) }
  }
  self.postMessage({ id, body })
}
