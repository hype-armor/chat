// Messages between the UI thread and the core worker. The worker owns all
// keys, storage and network connections; the UI only renders `AppView`.

import type { MapInfo } from './maps'

export type ConnectionState = 'offline' | 'connecting' | 'online' | 'auth-rejected' | 'auth-retrying'

export type LocalityPlace = { city: string; region: string; country: string }
export type LocalityInfo = LocalityPlace & { updatedAt: number; expiresAt: number }

export type ConversationSummary = {
  id: string
  title: string
  isGroup: boolean
  amAdmin: boolean
  /** Present only for channel members. Never advertise private children to the parent. */
  channelParentId?: string
  canCreateRestrictedChannel?: boolean
  canRenameRestrictedChannel?: boolean
  canInviteToRestrictedChannel?: boolean
  canAddRestrictedChannelDevices?: boolean
  canVerifyRejoin?: boolean
  rejoinStorageRetry?: boolean
  /** Identifies the local membership replacement, not authorization to send. */
  rejoinGeneration?: string
  channelSendPaused?: boolean
  /** Authenticated encrypted group topic; absent means unknown, empty means cleared. */
  topic?: string
  /** Worker-confirmed experimental group topic editing capability. */
  canEditTopic?: boolean
  canRequestTopic?: boolean
  /** 'left' / 'removed': read-only history. */
  status: 'active' | 'left' | 'removed' | 'restoring'
  /** Including this user. */
  memberCount: number
  /** 1:1 chats: the other person's account id. */
  peer?: string
  /** Derived only from the peer's explicit authenticated share in this direct conversation. */
  locality?: LocalityInfo
  /** From someone with no connection to this user, until accepted (FR-SAF-3). */
  request: boolean
  /** Received messages not seen yet. */
  unread: number
  /** 1:1 chats: this user blocked the other person (FR-ID-8). */
  blocked?: boolean
  /** 1:1 chats: safety number status of the other person (ADR-0020). */
  verification?: Verification
  lastText?: string
  lastAt: number
}

export type AppView =
  | { phase: 'loading' }
  | { phase: 'waiting-for-tab' }
  | { phase: 'startup-error'; message: string }
  | {
      phase: 'signed-out'
      /** Why the last session ended, e.g. this device was removed. */
      notice?: string
      linkSetupError?: 'retryable' | 'incomplete'
      linkOutcomeUnknown?: true
    }
  | {
      phase: 'ready'
      me: { account: string; username: string; displayName: string }
      connection: ConnectionState
      conversations: ConversationSummary[]
      /** New devices on this account that nobody here approved (ADR-0020). */
      alerts: { id: string; text: string; dismissible?: false }[]
      /** Whether this user sends read receipts (FR-MSG-5). */
      readReceipts: boolean
      /** Whether this device sends and shows encrypted typing indicators. */
      typingIndicators: boolean
      /** Calls go only through the server's relay (FR-CALL-9). */
      relayCalls: boolean
      /** Sharing anonymous call statistics (ADR-0032). */
      callStats: boolean
      /** Encrypted backups are on (ADR-0022), with the last upload time. */
      backup?: { lastAt?: number }
      media: MediaSettings
      /** This device's live-location sessions (FR-LOC-6 indicator). */
      liveSharing: LiveShare[]
    }

/** When attachments download by themselves (FR-MED-6, ADR-0025). */
export type AutoDownload = 'always' | 'wifi' | 'never'

export type MediaSettings = {
  photos: AutoDownload
  audio: AutoDownload
  video: AutoDownload
  files: AutoDownload
  /** Photos: 'standard' fits 2560 px; 'high' fits 4096 px at higher quality (FR-MED-5). */
  quality: 'standard' | 'high'
}

/** Account ciphertext storage. Reservations count toward the effective quota. */
export type StorageUsage = { usedBytes: number; reservedBytes: number; limitBytes: number | null }

/** One of this account's devices (ADR-0019). */
export type DeviceInfo = { id: string; addedOn: string; lastSeenOn?: string; current: boolean }

/** An invite link to share, and the same as a QR code (ADR-0021). */
export type InviteOffer = { link: string; expiresInDays: number; qrSize: number; qrModules: number[] }
export type RejoinCode = { qrSize: number; qrModules: number[]; expires: number; device: string; requestId?: string }

/** A link code to show on a new device: text for typing, QR modules for scanning. */
export type LinkOffer = { code: string; qrSize: number; qrModules: number[] }
export type LinkCancelOutcome = 'cancelled' | 'completed' | 'checking'

export type Verification = 'unverified' | 'verified' | 'changed'

/** 60 digits to compare, and the same as a QR code to scan. */
export type SafetyNumber = { digits: string; qrSize: number; qrModules: number[] }

export type MemberInfo = {
  /** Current username when the worker has an authenticated cached profile. */
  username?: string
  account: string
  name: string
  isAdmin: boolean
  isMe: boolean
  verification?: Verification
  blocked?: boolean
}

export type ReportReason = 'spam' | 'harassment' | 'other'

export type BlockedContact = { account: string; name: string }

/** Shown inline as photos; everything else is offered as a download. */
export function isPhoto(mime: string): boolean {
  return /^image\/(jpeg|png|gif|webp|avif|bmp)$/.test(mime)
}

/** Played inline (audio and video elements run no script). */
export function isPlayable(mime: string): boolean {
  return /^(audio\/(webm|ogg|mp4|mpeg|aac|wav|x-m4a)|video\/(mp4|webm|quicktime))$/.test(mime)
}

/** What the UI thread learns about a clip before sending it (it can decode media; the worker can't). */
export type MediaInfo = {
  durationMs?: number
  width?: number
  height?: number
  /** A JPEG frame for videos. */
  thumbnail?: Uint8Array<ArrayBuffer>
  /** Recorded in the app. */
  voiceNote?: boolean
}

/** An image or file in a message (ADR-0024). */
export type FileInfo = {
  name: string
  mime: string
  /** Bytes. */
  size: number
  /** Images: pixel size and a small JPEG preview. */
  width?: number
  height?: number
  thumbnail?: Uint8Array<ArrayBuffer>
  /** Audio and video. */
  durationMs?: number
  voiceNote?: boolean
  /** Kept on this device, so it opens without a download. */
  downloaded?: boolean
}

/** A location shared once (FR-LOC-1). */
export type LocationInfo = {
  latitude: number
  longitude: number
  /** Metres. */
  accuracyM: number
  label?: string
}

/** One live location that this device can stop (FR-LOC-6). */
export type LiveShare = {
  conversationId: string
  sessionId: string
  messageId: string
  title: string
  expiresAt: number
  untilStopped: boolean
}

/** A live location as the conversation shows it (FR-LOC-2/3). */
export type LiveInfo = {
  sessionId: string
  expiresAt: number
  /** This session continues until stopped, with an 8-hour inactivity lease. */
  untilStopped?: boolean
  /** True only when the sender sent an explicit stop. */
  stopped?: boolean
  /** Latest point; gone once the session ends. */
  latest?: LocationInfo & { at: number }
  ended: boolean
}

export type Typist = { account: string; name: string; activity?: 'thinking' | 'working' | 'using'; tool?: string }

export type ReplyPreview = {
  messageId: string
  from?: string
  fromName?: string
  text: string
  unavailable?: boolean
}

export type DeletionScope = 'me' | 'everyone'
export type DeleteAccepted = { accepted: true; scope: DeletionScope }

export type ChatMessage = {
  canDeleteForMe?: boolean
  deleteForMeLocalOnly?: boolean
  canDeleteForEveryone?: boolean
  deleteForEveryoneUntil?: number
  deleted?: boolean
  deletionStatus?: { id: string; status: 'sending' | 'failed'; error?: string }
  canReact?: boolean
  /** The latest own reaction is provisional until the server accepts its envelope. */
  reactionStatus?: { id: string; status: 'sending' | 'failed'; error?: string }
  reactions?: { emoji: string; count: number; own: boolean }[]
  /** Worker-derived eligibility. Only true permits composing a verified reply. */
  canReply?: boolean
  /** Encrypted reference to a message in this conversation. */
  replyTo?: string
  /** Resolved by the worker, never trusted from a sender. */
  reply?: ReplyPreview
  id: string
  /** 'me' or the sender's account id (hex); empty for notices. */
  from: string
  /** A notice from this app (e.g. a safety number change), not a message. */
  kind?: 'notice'
  /** Sender's display name (or username), resolved when read. */
  fromName?: string
  text: string
  sentAt: number
  status: 'sending' | 'sent' | 'delivered' | 'read' | 'failed' | 'received'
  /** Our messages: accounts that confirmed delivery or reading (FR-MSG-5). */
  deliveredTo?: string[]
  readBy?: string[]
  /** Received messages: this user has seen it (a read receipt was due). */
  seen?: boolean
  /** Why it wasn't sent ('failed' only). */
  error?: string
  /** An image or file; `text` is then its caption. */
  file?: FileInfo
  location?: LocationInfo
  live?: LiveInfo
}

/** Call signalling (ADR-0028); `candidate` is an RTCIceCandidateInit as JSON. */
export type CallKind = 'offer' | 'answer' | 'candidate' | 'hangup' | 'decline' | 'busy'

export type CallSignal = {
  callId: string
  kind: CallKind
  sdp?: string
  candidate?: string
  /** Offers: a video call. */
  video?: boolean
  /** Answers and candidates: the device (hex) they are for. */
  toDevice?: string
  /** Offers: a group call in the conversation's LiveKit room (ADR-0031). */
  group?: boolean
}

/** A signal for the call screen, from the other person or another of our devices. */
export type IncomingCallSignal = CallSignal & {
  conversationId: string
  title: string
  /** The sender's device (hex), to address answers and candidates to. */
  fromDevice: string
  /** Sent from another of this user's devices: answered or declined there. */
  elsewhere?: boolean
}

export type GroupCallStatus = { callId: string; video: boolean; participants: number }

export type IceServer = { urls: string[]; username?: string; credential?: string }

export type CoreStatus = { version: string; selfTest: boolean }
export type BenchResult = { members: number; setupMs: number; commitMs: number; commitBytes: number }

/** Device-local text only. Revision CAS is scoped to one engine, not concurrent tabs. */
export type Draft = { text: string; revision: number }
export type DraftSave = { applied: boolean; draft: Draft }
export type TextSent = {
  draft?: Draft
  /** The fence created by this accepted operation, not an inferred empty snapshot. */
  consumedRevision?: number
}

export type CoreRequest =
  | { type: 'view' }
  | { type: 'retryAuthentication' }
  | { type: 'signUp'; username: string; displayName: string; invite?: string }
  | { type: 'createInvite' }
  | { type: 'startChat'; username: string }
  | { type: 'createGroup'; name: string; usernames: string[]; accountIds?: string[] }
  | { type: 'createRestrictedChannel'; parentId: string; name: string; usernames: string[] }
  | { type: 'inviteToRestrictedChannel'; channelId: string; usernames: string[] }
  | { type: 'addRestrictedChannelDevices'; channelId: string }
  | { type: 'addMembers'; conversationId: string; usernames: string[]; accountIds?: string[] }
  | { type: 'beginVerifiedRejoin'; conversationId: string }
  | { type: 'cancelVerifiedRejoin'; conversationId: string; requestId: string }
  | { type: 'issueVerifiedRejoin' | 'confirmVerifiedRejoin'; conversationId: string; code: string }
  | { type: 'members'; conversationId: string }
  | { type: 'pushKey' }
  | { type: 'enablePush'; subscription: PushSubscriptionJSON }
  | { type: 'renameGroup'; conversationId: string; name: string }
  | { type: 'setGroupTopic'; conversationId: string; text: string }
  | { type: 'requestGroupTopic'; conversationId: string }
  | { type: 'makeAdmin'; conversationId: string; account: string }
  | { type: 'removeMember'; conversationId: string; account: string }
  | { type: 'leaveGroup'; conversationId: string }
  | { type: 'messages'; conversationId: string }
  | { type: 'getDraft'; conversationId: string }
  | { type: 'saveDraft'; conversationId: string; text: string; expectedRevision: number }
  | { type: 'deleteMessage'; conversationId: string; messageId: string; scope: DeletionScope }
  | { type: 'retryDeletion'; conversationId: string; deletionEventId: string }
  | { type: 'react'; conversationId: string; targetId: string; emoji: string }
  | { type: 'sendText'; conversationId: string; text: string; replyTo?: string; draftRevision?: number }
  | { type: 'setTyping'; conversationId: string; active: boolean }
  | { type: 'typing'; conversationId: string }
  | { type: 'setTypingIndicators'; on: boolean }
  | { type: 'sendLocation'; conversationId: string; location: LocationInfo }
  | { type: 'startLive'; conversationId: string; durationMs: number | null; location: LocationInfo }
  | { type: 'liveUpdate'; location: LocationInfo }
  | { type: 'pauseLive' }
  | { type: 'stopLive'; conversationId: string }
  | { type: 'stopLiveCard'; conversationId: string; sessionId: string; messageId: string }
  | { type: 'iceServers' }
  | { type: 'callSignal'; conversationId: string; signal: CallSignal }
  | { type: 'groupCallJoin'; conversationId: string; callId: string }
  | { type: 'groupCallStatus'; conversationId: string }
  | { type: 'deviceNames'; conversationId: string }
  | { type: 'mapInfo' }
  | { type: 'tile'; z: number; x: number; y: number }
  | { type: 'sendFile'; conversationId: string; file: File; caption: string; media?: MediaInfo; draftRevision?: number; rejoinGeneration?: string }
  | { type: 'setDisplayName'; displayName: string }
  /** Sets this account's profile picture; no file removes it. */
  | { type: 'setAvatar'; file?: File }
  | { type: 'avatar'; account: string }
  | { type: 'openAttachment'; conversationId: string; messageId: string }
  | { type: 'startLink' }
  | { type: 'cancelLink' }
  | { type: 'leaveLink' }
  | { type: 'retryLinkSetup' }
  | { type: 'approveLink'; text: string }
  | { type: 'storageUsage' }
  | { type: 'devices' }
  | { type: 'removeDevice'; id: string }
  | { type: 'decodeQr'; rgba: Uint8Array; width: number; height: number }
  | { type: 'safetyNumber'; conversationId: string; account: string }
  | { type: 'markVerified'; conversationId: string; account: string }
  | { type: 'verifyScanned'; conversationId: string; account: string; text: string }
  | { type: 'dismissAlert'; id: string }
  | { type: 'acceptRequest'; conversationId: string }
  | { type: 'deleteAccount'; username: string }
  | { type: 'renameUsername'; username: string }
  | { type: 'backupStatus' }
  | { type: 'setupBackup' }
  | { type: 'confirmBackupSetup'; key: string }
  | { type: 'cancelBackupSetup'; key: string }
  | { type: 'resumeBackupSetup'; key: string }
  | { type: 'backupSetupPending' }
  | { type: 'backupNow' }
  | { type: 'turnOffBackup' }
  | { type: 'restore'; username: string; recoveryKey: string }
  | { type: 'markRead'; conversationId: string }
  | { type: 'retryMessage'; conversationId: string; messageId: string }
  | { type: 'setReadReceipts'; on: boolean }
  | { type: 'setRelayCalls'; on: boolean }
  | { type: 'setCallStats'; on: boolean }
  | { type: 'recordCall'; kind: 'direct' | 'group'; connected: boolean; setupMs?: number }
  | { type: 'setMedia'; media: MediaSettings }
  | { type: 'block'; account: string }
  | { type: 'unblock'; account: string }
  | { type: 'blocked' }
  | {
      type: 'report'
      conversationId: string
      account: string
      reason: ReportReason
      includeMessages: boolean
    }
  | { type: 'status' }
  | { type: 'bench'; members: number }

export type CoreResponseBody =
  | { type: 'draft'; draft: Draft }
  | ({ type: 'draftSaved' } & DraftSave)
  | ({ type: 'textSent' } & TextSent)
  | ({ type: 'fileSent' } & TextSent)
  | { type: 'typing'; typists: Typist[] }
  | { type: 'view'; view: AppView }
  | { type: 'deleteAccepted'; accepted: true; scope: DeletionScope }
  | { type: 'ok' }
  | { type: 'conversation'; conversationId: string }
  | { type: 'messages'; messages: ChatMessage[] }
  | { type: 'file'; blob: Blob }
  /** A profile picture as base64 JPEG, if the account has one. */
  | { type: 'avatar'; avatar?: string }
  | { type: 'iceServers'; servers: IceServer[] }
  | { type: 'groupCallJoin'; url: string; token: string }
  | { type: 'groupCallStatus'; call?: GroupCallStatus }
  | { type: 'deviceNames'; names: Record<string, string> }
  | { type: 'mapInfo'; info: MapInfo }
  | { type: 'tile'; data?: Uint8Array<ArrayBuffer> }
  | { type: 'members'; members: MemberInfo[] }
  | { type: 'pushKey'; key: string }
  | { type: 'link'; offer: LinkOffer }
  | { type: 'linkCancelled'; outcome: LinkCancelOutcome }
  | { type: 'linkLeft'; left: boolean }
  | { type: 'invite'; offer: InviteOffer }
  | { type: 'rejoinCode'; code: RejoinCode }
  | { type: 'recoveryKey'; key: string }
  | { type: 'backupStatus'; configured: boolean; snapshot_recorded: boolean }
  | { type: 'backupSetupPending'; pending: boolean }
  | { type: 'storageUsage'; usage: StorageUsage }
  | { type: 'devices'; devices: DeviceInfo[] }
  | { type: 'qr'; text?: string }
  | { type: 'safety'; safety: SafetyNumber }
  | { type: 'blocked'; contacts: BlockedContact[] }
  | { type: 'status'; status: CoreStatus }
  | { type: 'bench'; result: BenchResult }
  | { type: 'error'; message: string }

/** Pushed by the worker without a request. */
export type CoreEvent =
  | { type: 'draft'; conversationId: string; draft: Draft }
  | { type: 'typing'; conversationId: string; typists: Typist[] }
  | { type: 'view'; view: AppView }
  | { type: 'messages'; conversationId: string; deletions?: { messageId: string; scope: DeletionScope }[] }
  /** An attachment upload or download moved on (ADR-0025). */
  | { type: 'progress'; conversationId: string; messageId: string; done: number; total: number }
  /** Call signalling for the call screen (ADR-0028). */
  | { type: 'call'; signal: IncomingCallSignal }
  /** An account's profile picture changed: re-read it with `avatar`. */
  | { type: 'avatar'; account: string }

export type RequestEnvelope = { id: number; request: CoreRequest }
/** Encoded media streams for SFrame (ADR-0030); no reply. */
export type MediaEnvelope = {
  media: import('./media').MediaTransformOptions
  readable: ReadableStream
  writable: WritableStream
}
/** `id` 0 carries an unsolicited event. */
export type ResponseEnvelope = { id: number; body: CoreResponseBody } | { id: 0; event: CoreEvent }
