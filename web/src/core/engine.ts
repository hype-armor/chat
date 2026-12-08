// The client engine. Runs in the core worker and owns the device keys,
// encrypted storage, REST calls and the WebSocket. The UI thread only
// receives `AppView` snapshots and message lists.

import { markMeSyncDirty, meBindingKey, meDeletionBindings, meDeletionChunks, mergeMeDeletions, parseMeDeletions, validMeBinding, type MeDeletionBinding } from './me-deletion-sync'
import { DELETE_WINDOW_MS, addCandidate, emptyDeletions, equivalent, mergeDeletions, newRequestTime, promoteCandidates, safeTime, suppresses, timely, validBinding, type DeletionBinding, type DeletionLedger, type DeletionRecord, type DeletionOriginal } from './deletions'
import { bindingMatches, validReaction, reactionStates, reactionChips, type ReactionUpdate } from './reactions'
import { matchesRestrictedChannelRoster, type ChannelDevice } from './restrictedChannel'
import { acceptsRestrictedChannelInfo, authenticatedChannelRoster, missingRestrictedChannelDevices, restrictedInviteRoster, revokedRestrictedChannelDevices } from './restrictedChannelRoster'
import { applyGroupTopic, applyGroupTopicSnapshot, compareTopic, MAX_GROUP_TOPIC_BYTES, nextGroupTopicClock, type GroupTopic } from './groupTopic'
import { REJOIN_TTL_SECONDS, encodeRejoinApproval, encodeRejoinRequest, parseRejoinApproval, parseRejoinRequest, rejoinHash, sameRejoinRequest, type RejoinAcceptance, type RejoinApproval, type RejoinRequest } from './rejoin'

import init, {
  AttachmentView,
  CallMedia,
  type CallView,
  CoreClient,
  type LiveLocationView,
  PendingClient,
  type ServerFrameView,
  decodeServerFrame,
  encodeAck,
  encodeAuthenticate,
  encodeExactRosterSend,
  encodePing,
  encodeSend,
  encodeSendWithWelcome,
  encodeQr,
  safetyNumber,
  sealedLength,
} from './pkg/chat_core.js'
import { ApiError, CredentialRejectedError, type Registered, acceptCredential, api, credentialGeneration, fromBase64, rejectCredential, toBase64 } from './api'
import { isAvatar, prepareAvatar } from './avatar'
import {
  type CommitOutcome,
  MAX_SEND_RETRIES,
  RATE_LIMITED,
  commitWasAccepted,
  retryDelay,
  sendOutcome,
  throwUnlessAccepted,
} from './commits'
import {
  RecentIds,
  fromHex,
  makeIdentity,
  plain,
  randomId,
  splitIdentity,
  toHex,
  trySplitIdentity,
} from './ids'
import {
  type DeviceSync,
  avatarSyncChunks,
  deviceHex,
  linkText,
  memberDevicePlan,
  parseDeviceSync,
  parseLinkCode,
} from './devices'
import { applyReceipt, splitIds } from './receipts'
import {
  MAX_ATTACHMENT_BYTES,
  MAX_RECEIVED_THUMB_BYTES,
  MAX_THUMB_BYTES,
  attachmentLabel,
  hexToUuid,
  openFile,
  prepareImage,
  renamed,
  safeDuration,
  safeMime,
  safeName,
  safeSize,
  sealFile,
  uuidToHex,
} from './attachments'
import {
  deriveBackupKeys,
  formatRecoveryKey,
  newRecoveryKey,
  openBackup,
  parseRecoveryKey,
  sealBackup,
  sha256,
} from './backup'
import {
  KEY_PACKAGE_TARGET,
  type KeyBook,
  keyPackagesToUpload,
  observeKeys,
  scannedMatches,
  verification,
  verifyText,
} from './keys'
import type {
  AppView,
  DeleteAccepted,
  DeletionScope,
  Draft,
  DraftSave,
  TextSent,
  CallSignal,
  ChatMessage,
  IceServer,
  ConnectionState,
  CoreEvent,
  FileInfo,
  DeviceInfo,
  StorageUsage,
  InviteOffer,
  LinkCancelOutcome,
  LinkOffer,
  LocationInfo,
  LocalityInfo,
  LocalityPlace,
  LocalBackupKeyStatus,
  MediaSettings,
  MemberInfo,
  SafetyNumber,
} from './protocol'
import { type MediaInfo, isPhoto, isPlayable } from './protocol'
import { parseStorageUsage } from './storageUsage'
import { LOCALITY_TTL_MS, LOCALITY_CLOCK_TOLERANCE_MS, safeLocality } from './locality'
import { lookupLocality } from './localityLookup'
import { isMp4, scrubMp4 } from './mp4'
import { DEFAULT_MEDIA, autoDownloads, onMobileData } from './policy'
import * as transfers from './transfers'
import { prepareArea, safeLocation } from './maps'
import {
  LIVE_DURATIONS_MS,
  MAX_LIVE_DURATION_MS,
  canResumeUntilStopped,
  expiryForUpdate,
  plausibleExpiry,
  updateDue,
} from './live'
import { type MediaTransformOptions, frameTransform } from './media'
import { CALL_KINDS, type CallEnd, type CallRecord, GIVE_UP_MS, STALE_OFFER_MS, callNotice, isMissedCallNotice, safeSignalText } from './calls'
import { acceptsGroupInfo, designatedCommitter, isGroupView, parseAdmins } from './roles'
import { BACKUP_SETUP_INTENT, SecureStore } from './storage'
import { TypingClock, TypingLeases, TYPING_REFRESH_MS, TYPING_TTL_MS } from './typing'
import { buildReplyLookup, hashHex, replyPreview, validContentHash, validReplyId } from './replies'

/** How long the server may take to answer a request before we reconnect. */
const REQUEST_TIMEOUT_MS = 20_000
/** Upload a backup at most this often, when something changed (ADR-0022). */
const BACKUP_INTERVAL_MS = 10 * 60_000
/** Check members' device lists this often while connected (ADR-0022). */
const MEMBER_CHECK_MS = 10 * 60_000
/** Check the server's key-package count this often while connected. */
const KEY_PACKAGE_CHECK_MS = 6 * 60 * 60_000
const MAX_RECONNECT_MS = 30_000
const MAX_GROUP_MEMBERS = 50
const MAX_DEVICES_PER_KEY_CLAIM = 200 // chat-server/src/keys.rs MAX_CLAIM
const TOPIC_RECOVERY_WAIT_MS = 15_000
const TOPIC_RECOVERY_MAX_SKEW_MS = 60_000
const MAX_DISPLAY_NAME_LENGTH = 64
/** Envelopes held for conversations not yet joined (see `onDeliver`). */
interface LinkAttempt {
  code?: string
  cancelRequested?: boolean
  outcomeUnknown?: boolean
  cancellation?: Promise<LinkCancelOutcome>
  flight?: Promise<unknown>
  setupError?: 'retryable' | 'incomplete'
  packages?: string[]
  committed?: boolean
  signedIn?: boolean
}

const MAX_EARLY = 200
const LINK_POLL_MS = 2_000
/** Link codes live 10 minutes on the server (ADR-0019). */
const LINK_TTL_MS = 10 * 60_000
/** How long the approving device waits for the new one to register. */
const LINK_APPROVAL_WAIT_MS = 2 * 60_000
const LINK_KEY_SETUP_ALERT = 'link-key-packages'

/** Ordered MLS membership bound to the conversation object before a directory query. */
type SyncRoster = { conversation: Conversation; members: string[] }

/** An attachment as stored: what the UI sees, plus how to fetch and open it (ADR-0024). */
type StoredFile = Omit<FileInfo, 'thumbnail'> & {
  /** Hex blob id, once uploaded. */
  blobId?: string
  /** Base64 key and ciphertext SHA-256. */
  key: string
  digest: string
  /** Base64 JPEG. */
  thumbnail?: string
  /** A resumable upload in progress (ADR-0025). */
  uploadId?: string
}

/** A message as stored; `messages()` hands the UI a `ChatMessage` without keys. */
type StoredMessage = Omit<ChatMessage, 'file' | 'reply' | 'reactions' | 'canReact' | 'reactionStatus'> & {
  hidden?: boolean
  reactionEvent?: ReactionUpdate
  file?: StoredFile
  /** Hashes bind previews to authenticated MLS content, not mutable outer IDs. */
  contentHash?: string
  replyToHash?: string
}

type Account = {
  username: string
  displayName: string
  /** This account's profile picture, base64 JPEG (avatar.ts). */
  avatar?: string
  accountId: string
  deviceId: string
  token: string
  pendingUsername?: { username: string; requestId: string }
  pendingDeletion?: { username: string; authorization: string; departuresComplete: boolean }
}

type ChannelInfoCandidate = { parentId: string; name: string; sender: string; revision?: number }

type Conversation = {
  id: string
  peers: string[]
  name?: string
  /** An authenticated binding to a parent group. Never include this in parent traffic. */
  channelParentId?: string
  /** Latched from the authenticated Welcome, not an outer routing hint. */
  channelMarked?: boolean
  /** A replacement device must validate a fresh binding before sending. */
  channelBindingRequired?: boolean
  /** Devices observed leaving the parent, until removed from this child. Never sync this state. */
  channelRevokedDevices?: string[]
  /** A queued channel binding was canceled and must be issued under the repaired epoch. */
  channelNeedsBinding?: boolean
  /** The initial Welcome could not settle. This channel must not advance its roster. */
  channelSetupFailed?: boolean
  /** Authenticated child metadata awaiting the parent's local roster reconciliation. */
  channelInfoCandidate?: ChannelInfoCandidate
  /** Child-only name metadata, independent of membership and parent identity. */
  channelNameRevision?: number
  channelRenameCandidate?: ChannelInfoCandidate
  /** Admin account ids in priority order (groups only, ADR-0016). */
  admins?: string[]
  /** An established ordinary group stays a group after members leave. */
  ordinaryGroup?: boolean
  /** Current accounts that require an explicit grant, not a cached admin list. */
  adminGrantRequired?: string[]
  /** 'left' or 'removed': history stays readable, sending is disabled. */
  status?: 'left' | 'removed' | 'restoring'
  /** The account's private conversation of its own devices (ADR-0019); hidden. */
  self?: boolean
  /** Started by someone this user has no connection to, until accepted (FR-SAF-3). */
  request?: boolean
  /** Received messages not yet seen. */
  unread?: number
  lastText?: string
  lastAt: number
}

function awaitingChannelBinding(conv: Conversation | undefined): boolean {
  return !!conv && (!!conv.channelBindingRequired || (!conv.channelParentId && (!!conv.channelMarked || !!conv.channelInfoCandidate)))
}

function channelRosterKey(devices?: readonly ChannelDevice[]): string | undefined {
  return devices?.map(({ account, device }) => account + device).join(',')
}

/** A staged channel addition was discarded before transport began. */
class RestrictedAdmissionUnsent extends Error {
  constructor() { super('Channel membership changed') }
}

/** A contact resolved through the key directory, with one key package per device. */
type Invitee = {
  username: string
  account: string
  devices: string[]
  /** One 32-byte `account ‖ device` identity per key package (audit H1). */
  identities: Uint8Array[]
  keyPackages: Uint8Array[]
}

/** A live-location session this device sends. */
type LiveSession = {
  sessionId: string
  conversationId: string
  /** The message that started it, which shows the session. */
  messageId: string
  expiresAt: number
  /** No fixed duration; remote copies use `expiresAt` as a renewable lease. */
  untilStopped?: boolean
  lastSentAt: number
  /** Immutable Native original evidence, not the timestamp/hash of a renewal. */
  binding?: { hash: string; author: string; at: number }
  last?: LocationInfo
}

type TopicRecoveryControl = { recovery: 'request' } | {
  recovery: 'attestation'; snapshot: GroupTopic; requesterAccount: string; expires: number
}

/** An envelope waiting to be accepted by the server (FR-MSG-9). */
type Outgoing = {
  messageId: string
  conversationId: string
  envelope: string
  recipients: string[]
  /** A coalesced encrypted profile update or refresh request. */
  profile?: boolean
  /** No Web Push for offline recipients (receipts). */
  silent?: boolean
  /** Transient failures so far (rate limits, server trouble). */
  attempts?: number
  /** Private own-device deletion-sync batch, never exposed to the UI. */
  meDeletionBatch?: string
  /** Identifies a Welcome or binding that must not be replayed after revocation. */
  restrictedChannelSetup?: 'welcome' | 'binding'
  /** Device-local fences only; never encoded in the transport. */
  groupTopic?: { generation: number; members: string[] } & (
    { candidate: GroupTopic; recovery?: never } | ({ candidate?: never } & TopicRecoveryControl)
  )
}

/**
 * A commit sent to the server whose answer was lost (the connection
 * dropped). It stays pending in the core until the server says which commit
 * it accepted for that epoch (docs/03 §5.3).
 */
type PendingCommit = {
  conversationId: string
  /** Base64 SHA-256 of the commit ciphertext. */
  commitHash: string
  /** The removal commit also goes to this device as a receipt, ordered before successors. */
  repairReceipt?: { messageId: string; envelope: string; removed: string[] }
  verifiedRejoin?: true
  /**
   * For commits that add people. Their welcome travels with the commit (the
   * server accepts both together, ADR-0017); this records who was invited.
   */
  invitees?: { account: string; username: string; devices: string[] }[]
}

/** An envelope that arrived before the welcome to its conversation. */
type Early = { conversationId: string; messageId: string; envelope: string }

type HeaderLocality = { source: string; from: string; device: string; sentAt: number; expiresAt: number; sessionId?: string; place?: LocalityPlace }

type State = {
  conversations: Record<string, Conversation>
  /** Replay records belong to this device only, not backup or own-device sync. */
  rejoinAccepted?: Record<string, RejoinAcceptance>
  /** Device-local accepted topic state; not included in backups or device sync. */
  groupTopics?: Record<string, GroupTopic>
  groupTopicGenerations?: Record<string, number>
  /** Bound topic-only skipped generations when experimental work is cancelled. */
  groupTopicSends?: Record<string, number>
  topicRecoverySends?: Record<string, { requests: number; attestations: number }>
  groupTopicClocks?: Record<string, number>
  /** Account id (hex) → display name from their profile message. */
  names: Record<string, string>
  /** Account id (hex) → base64 profile picture from their profile message. */
  avatars: Record<string, string>
  /** Account id (hex) → username number, for contacts this user looked up. */
  usernames: Record<string, string>
  outbox: Outgoing[]
  /** Increments when this device learns a new own profile. */
  profileRevision?: number
  /** Direct conversation → own profile revision already returned to a refresh request. */
  profileRefreshes?: Record<string, number>
  meDeletionBatches?: Record<string, { revision: number; failed: boolean }>
  pendingMeDeletions?: { conversationId: string; device: string; bindings: MeDeletionBinding[] }[]
  /** Device-local revision fences. Never include in backup or device sync. */
  draftClears: Record<string, number>
  early: Early[]
  /** Conversation id → accounts that proposed leaving, awaiting a commit. */
  leaving: Record<string, string[]>
  pendingCommit?: PendingCommit
  seen: string[]
  /** This account's devices (hex), from the server (ADR-0019). */
  myDevices: string[]
  /** Group metadata from another own device, for conversations not joined yet. */
  syncedMeta: DeviceSync['conversations']
  /** Every device signature key seen per account (ADR-0020). */
  keys: KeyBook
  /** Account → their keys when this user verified the safety number. */
  verified: Record<string, string[]>
  /** Own devices this device approved, so their arrival raises no alert. */
  expectedOwn: string[]
  /** New devices on this account that nobody here approved. */
  alerts: { id: string; text: string }[]
  /** Blocked account ids (FR-ID-8); their messages are dropped. */
  blocked: string[]
  /** Whether to send read receipts (FR-MSG-5); delivery receipts always go. */
  readReceipts: boolean
  typingIndicators?: boolean
  /** Device-local replay fences only. Derived header places never enter storage. */
  localityTimeFloor?: number
  localityOrder?: Record<string, { at: number; closed: Record<string, number> }>
  /** Calls only through the TURN relay, hiding this device's IP address (FR-CALL-9). */
  relayCalls?: boolean
  /** Opt-in call statistics (ADR-0032): today's tallies, sent once a day. */
  callStats?: { since: number; direct: CallTally; group: CallTally }
  /** Encrypted backups (ADR-0022): on, and when the last one was uploaded. */
  backup?: { lastAt?: number }
  /** Auto-download and photo quality (ADR-0025). */
  media: MediaSettings
  /** Live-location sessions this device is sending (FR-LOC-2). */
  live: LiveSession[]
  /** Others' sessions shown here, to forget their points when they end. */
  liveSeen: { conversationId: string; messageId: string; expiresAt: number }[]
  /** The latest group call started in each group (ADR-0031), to offer "join". */
  groupCalls?: Record<string, { callId: string; video: boolean; startedAt: number }>
  /** Attachment uploads and downloads to resume after a reload or reconnect. */
  transfers: { conversationId: string; messageId: string; kind: 'upload' | 'download' }[]
}

type CallTally = { connected: number; failed: number; setup_seconds: number[] }
const emptyTally = (): CallTally => ({ connected: 0, failed: 0, setup_seconds: [] })
const STATS_EVERY_MS = 24 * 3600_000

/** What a backup holds (ADR-0022): no MLS state, keys or tokens. */
type BackupPayload = {
  version: 1
  deletions?: DeletionLedger
  createdAt: number
  displayName: string
  avatar?: string
  state: Pick<
    State,
    'conversations' | 'names' | 'avatars' | 'usernames' | 'blocked' | 'verified' | 'keys' | 'readReceipts'
  >
  messages: Record<string, StoredMessage[]>
}

type BackupSetupIntent = { accountId: string; deviceId: string; verifier: string }
const MAX_BACKUP_SETUP_INTENTS = 16

const emptyState = (): State => ({
  conversations: {},
  names: {},
  avatars: {},
  usernames: {},
  outbox: [],
  draftClears: {},
  early: [],
  leaving: {},
  seen: [],
  myDevices: [],
  syncedMeta: {},
  keys: {},
  verified: {},
  expectedOwn: [],
  alerts: [],
  blocked: [],
  readReceipts: true,
  media: DEFAULT_MEDIA,
  live: [],
  liveSeen: [],
  transfers: [],
})

export class Engine {
  private store!: SecureStore
  private account?: Account
  private core?: CoreClient
  private pending?: PendingClient
  private state: State = emptyState()
  private recent = new RecentIds()
  private rejoinRequest?: { request: RejoinRequest; session: { accountId: string; epoch: number }; monotonicExpiry: number; lastWall: number;
    approval?: RejoinApproval; approvalCode?: string; storageRetry?: boolean }
  private ws?: WebSocket
  // A failed delivery can leave the in-memory MLS and application state changed.
  private deliveryFenced = false
  private connection: ConnectionState = 'offline'
  /** A link code this device is approving (ADR-0019), until the new device is known. */
  private approving?: string
  /** Uploads under way, by message id. */
  private inflight = new Set<string>()
  private liveTimer?: ReturnType<typeof setInterval>
  private localityTimer?: ReturnType<typeof setTimeout>
  private localityEpoch = 0
  private localityClock = new TypingClock()
  private headerLocalities = new Map<string, HeaderLocality>()
  /** The page's latest position while this device shares. */
  private liveFix?: LocationInfo
  /** Calls ringing or running, by call id (ADR-0028); not kept across restarts. */
  private calls = new Map<string, CallRecord>()
  private callTimer?: ReturnType<typeof setInterval>
  /** SFrame keys of calls with media flowing, by call id (ADR-0030). */
  private media = new Map<string, { conversationId: string; media: CallMedia; createdAt: number }>()
  /**
   * Call ids whose SFrame keys this page has dropped. A new key state under a
   * used call id would start its frame counter at 0 and repeat nonces, so such
   * a call cannot be joined again here (audit M10).
   */
  private readonly endedCalls = new Set<string>()
  /**
   * `DeviceSync` frames from an own device this page did not know yet (a
   * device linked or restored a moment ago). Applied once the server's device
   * list confirms it (audit H1).
   */
  private pendingSyncs: { conversationId: string; device: string; bytes: Uint8Array; accountId: string; epoch: number }[] = []
  /** Downloads under way, by message id. */
  private downloads = new Map<string, Promise<Blob>>()
  private nextRequestId = 1
  private waiters = new Map<number, (frame: ServerFrameView | undefined) => void>()
  private reconnectMs = 1000
  private reconnectTimer?: ReturnType<typeof setTimeout>
  /** A refused credential needs an explicit retry, not an automatic reconnect loop. */
  private authRejected = false
  /** Network responses are fenced separately from the local MLS lifecycle. */
  private transportEpoch = 0
  private flushing = false
  /** The outbox entry currently being sent; it cannot safely be replaced. */
  private sendingOutboxId?: string
  /** Timer for re-sending after a transient failure. */
  private retryTimer?: ReturnType<typeof setTimeout>
  private replenishing = false
  /** Something changed since the last backup upload. */
  // Observations are device-local display data, not persisted or included in backups.
  private backupKeyRead = 0
  private readonly backupKeyObservations = new WeakMap<NonNullable<State['backup']>, {
    read: number; epoch: number; status: LocalBackupKeyStatus; invalidatedAtRead: number
  }>()
  private backupDirty = false
  private backupGeneration = 0
  private backupTimer?: ReturnType<typeof setInterval>
  private backupOffer?: { key: string; session: ReturnType<Engine['deletionSession']> }
  private backupSetupOperation?: AbortController
  private keyCheckTimer?: ReturnType<typeof setInterval>
  private memberCheckTimer?: ReturnType<typeof setInterval>
  /** Pending own-device reconciliation (see `syncOwnDevices`). */
  private syncTimer?: ReturnType<typeof setTimeout>
  /** Sync runs, one after another (a caller may need the next one to finish). */
  private syncChain: Promise<void> = Promise.resolve()
  private linkAttempt?: LinkAttempt
  private notice?: string
  /** Receipts to send, per conversation, batched (see `queueReceipt`). */
  private receipts = new Map<string, { delivered: string[]; read: string[] }>()
  private receiptTimer?: ReturnType<typeof setTimeout>
  /** Invalidates read IDs already copied out of the buffer when the setting turns off. */
  private readReceiptGeneration = 0
  private typingLeases = new Map<string, TypingLeases>()
  private typingSent = new Map<string, { active: boolean; at: number }>()
  private typingTimer?: ReturnType<typeof setInterval>
  private typingPublished = new Map<string, string>()
  private typingConversation?: string
  /** These floors survive empty lease maps and reconnects, until sign-out. */
  private typingClock = new TypingClock()
  private typingSentAt = 0

  /** Serialises every mutation of core state and storage. */
  private lock: Promise<unknown> = Promise.resolve()
  private deletionCache?: { accountId: string; epoch: number; ledger: DeletionLedger }
  private deletionLock: Promise<unknown> = Promise.resolve()
  private deletionClock = new TypingClock()
  private starting = false
  private deletionGeneration = 0
  private deletionPreviewsReady = new Set<string>()
  private acceptingDeletions = new Set<string>()
  private acceptingMeDeletionSync = new Set<string>()
  private meDeletionSyncTimer?: ReturnType<typeof setTimeout>
  private hiddenSendCleanupTimer?: ReturnType<typeof setTimeout>
  /** Only a fresh directory response can authorize replay of an unapplied incoming journal. */
  private meDirectorySession?: { accountId: string; epoch: number; core: CoreClient }
  private deletionKnown = new Map<string, DeletionOriginal[]>()
  private draftEpoch = 0
  private endingSession = false
  private startingDirectChats = new Map<string, { account: Account; core: CoreClient; epoch: number; promise: Promise<string> }>()
  private acceptingDirectChats = new Set<string>()
  private usernameRefresh: Promise<void> = Promise.resolve()
  private usernameBackgroundSync?: Promise<void>
  private deletionInProgress = false
  private draftChanges = new Map<string, Draft>()
  /** A concurrent flush must not transmit a text action before local acceptance. */
  private acceptingText = new Set<string>()
  private acceptingReactions = new Set<string>()

  private readonly pendingRestrictedChannels = new Set<string>()
  private readonly pendingChannelNames = new Map<string, string | undefined>()
  private readonly settlingRestrictedChannels = new Set<string>()
  private restrictedRepairRunning = false
  private restrictedRepairAttempt?: { socket: WebSocket; messageId: string }
  private restrictedDeliveries = new Map<string, number>()
  private acceptingGroupTopics = new Set<string>()
  private topicMembershipMutations = new Set<string>()
  /** Topics must not replay before a replacement socket processes its backlog. */
  private topicSockets = new Map<string, WebSocket>()
  private topicReady?: { socket: WebSocket; epoch: number; accountId: string }
  private exactRosterSocket?: WebSocket
  private readonly topicRecoveryPending = new Map<string, {
    requestId: string; messageId: string; target: string; generation: number; expires: number; socket: WebSocket
  }>()
  private readonly incomingTopicAttestations = new Set<string>()
  /** Hide pending topic mutations from all summary reads until the batch succeeds. */
  private pendingTopicViews = new Map<string, { topic: GroupTopic | undefined; accountId: string; epoch: number }>()

  constructor(private readonly emit: (event: CoreEvent) => void, private readonly options: { groupTopics?: boolean; restrictedChannels?: boolean; exclusiveStorage?: boolean } = {}) {}

  async start() {
    this.starting = true
    // Back on the network: reconnect now rather than after the back-off.
    self.addEventListener('online', () => {
      if (this.starting || this.ws || !this.account || this.linkActivationPending() || this.authRejected) return
      clearTimeout(this.reconnectTimer)
      this.reconnectMs = 1000
      this.syncUsername()
      this.connect()
    })
    await init()
    this.store = await SecureStore.open()
    this.account = await this.store.getJson<Account>('account')
    const snapshot = await this.store.getBytes('core')
    if (this.account && snapshot) {
      this.core = CoreClient.restore(snapshot)
      this.state = { ...emptyState(), ...(await this.store.getJson<State>('app')) }
      this.recent = new RecentIds(this.state.seen)
      this.localityClock.now(Math.max(Date.now(), this.state.localityTimeFloor ?? 0))
      // Keep replay fences, but never reconstruct a cached place from history.
      this.migrateLocality()
      await this.loadMeDeletionInbox()
      let deletions = await this.readDeletions()
      if (meDeletionBindings(deletions).length && deletions.meSyncRevision === undefined) deletions = await this.changeDeletions((ledger) => { markMeSyncDirty(ledger); return true })
      await this.reconcileLiveProducers()
      for (const conversationId of new Set(deletions.records.map((t) => t.conversation))) {
        this.emitDeletionBarrier(conversationId, deletions)
        await this.cleanupDeletion(conversationId).catch(() => undefined)
      }
      await this.persist()
      if (this.state.live.length > 0 || this.state.liveSeen.length > 0) this.scheduleLiveSweep()
      await this.reconcileHiddenSends().catch(() => this.scheduleHiddenSendCleanup())
      this.starting = false
      this.syncUsername()
      this.connect()
    }
    this.starting = false
    this.emitView()
  }

  view(): AppView {
    if (!this.store) return { phase: 'loading' }
    const attempt = this.linkAttempt
    if (!this.account || this.linkActivationPending()) {
      return {
        phase: 'signed-out', notice: this.notice,
        ...(attempt?.setupError ? { linkSetupError: attempt.setupError } : {}),
        ...(attempt?.outcomeUnknown ? { linkOutcomeUnknown: true as const } : {}),
      }
    }
    const backup = this.state.backup
    const keyObservation = backup && this.backupKeyObservations.get(backup)
    const localKeyStatus = keyObservation?.epoch === this.draftEpoch ? keyObservation.status : undefined
    const conversations = Object.values(this.state.conversations)
      .filter((c) => !c.self && !this.acceptingDirectChats.has(c.id) && !awaitingChannelBinding(c) && !this.isBlockedChat(c) &&
        (!c.channelParentId || (this.options.restrictedChannels && !this.pendingRestrictedChannels.has(c.id))))
      .sort((a, b) => b.lastAt - a.lastAt)
      .map((c) => ({
        id: c.id,
        title: this.title(c),
        isGroup: isGroupView(c) || !!this.state.rejoinAccepted?.[c.id],
        canVerifyRejoin: this.options.exclusiveStorage && this.ordinaryRejoinGroup(c),
        rejoinStorageRetry: this.rejoinRequest?.request.group === c.id && this.rejoinRequest.storageRetry,
        rejoinGeneration: this.state.rejoinAccepted?.[c.id]?.welcomeId,
        ...this.restrictedChannelSummary(c),
        ...this.groupTopicSummary(c.id),
        amAdmin: (c.admins ?? []).includes(this.myAccount()),
        status: c.status ?? ('active' as const),
        memberCount: c.peers.length + 1,
        peer: !isGroupView(c) && c.peers.length === 1 ? c.peers[0] : undefined,
        locality: this.peerLocality(c),
        blocked: !isGroupView(c) && c.peers.length === 1 && this.state.blocked.includes(c.peers[0]),
        request: c.request ?? false,
        unread: c.unread ?? 0,
        verification: !isGroupView(c) && c.peers.length === 1 ? this.verificationOf(c.peers[0]) : undefined,
        lastText: this.deletionCache?.accountId === this.account!.accountId && (!this.deletionCache.ledger.records.some((t) => t.conversation === c.id) || this.deletionPreviewsReady.has(c.id)) ? c.lastText : undefined,
        lastAt: c.lastAt,
      }))
    return {
      phase: 'ready',
      me: {
        account: this.myAccount(),
        username: this.account.username,
        displayName: this.account.displayName || this.account.username,
      },
      connection: this.connection,
      conversations,
      alerts: this.state.alerts.map((alert) => alert.id === LINK_KEY_SETUP_ALERT ? { ...alert, dismissible: false as const } : alert),
      readReceipts: this.state.readReceipts,
      typingIndicators: this.state.typingIndicators !== false,
      relayCalls: this.state.relayCalls ?? false,
      callStats: !!this.state.callStats,
      backup: backup ? { lastAt: backup.lastAt, localKeyStatus } : undefined,
      media: this.state.media,
      liveSharing: this.state.live
        .filter((l) => this.liveProducerAllowed(l) && (l.untilStopped === true || l.expiresAt > Date.now()))
        .map((l) => ({
          conversationId: l.conversationId,
          title: this.state.conversations[l.conversationId] ? this.title(this.state.conversations[l.conversationId]) : '',
          expiresAt: l.expiresAt,
          untilStopped: l.untilStopped === true,
        })),
    }
  }

  // ---- locality from explicitly received location shares -------------------

  private localityEligible(conv: Conversation): boolean {
    return !conv.self && !conv.status && !conv.request && !isGroupView(conv) && conv.peers.length === 1 && !this.state.blocked.includes(conv.peers[0])
  }

  /** Remove obsolete consent and coarse caches, not already encrypted MLS work. */
  private migrateLocality() {
    const legacy = this.state as State & Record<string, unknown>
    for (const key of ['localitySharing', 'localityOwn', 'localityStatus', 'localitySentAt', 'localityRemovalPending', 'localities']) delete legacy[key]
    this.headerLocalities.clear()
  }

  private localityOrder(conversationId: string) {
    // JSON/structured-clone restores ordinary objects. Copy own entries into
    // a dictionary, and never return a restored or inherited record directly.
    const saved = Object.hasOwn(this.state, 'localityOrder') ? this.state.localityOrder : undefined
    const records: NonNullable<State['localityOrder']> = Object.assign(Object.create(null), saved)
    const candidate = Object.hasOwn(records, conversationId) ? records[conversationId] : undefined
    const previous = candidate && typeof candidate === 'object' ? candidate : undefined
    const at = previous && Object.hasOwn(previous, 'at') && Number.isSafeInteger(previous.at) && previous.at >= 0 ? previous.at : 0
    const savedClosed = previous && Object.hasOwn(previous, 'closed') && previous.closed && typeof previous.closed === 'object' ? previous.closed : undefined
    const closed: Record<string, number> = Object.assign(Object.create(null), savedClosed)
    const order = { at, closed }
    Object.defineProperty(records, conversationId, { value: order, enumerable: true, configurable: true, writable: true })
    this.state.localityOrder = records
    return order
  }

  private closeLocalitySource(order: { closed: Record<string, number> }, source: string, sentAt: number) {
    const previous = Object.hasOwn(order.closed, source) ? order.closed[source] : 0
    Object.defineProperty(order.closed, source, {
      value: Math.max(previous, sentAt), enumerable: true, configurable: true, writable: true,
    })
  }

  private forgetLocality(conversationId: string, closeSession = false) {
    const order = this.localityOrder(conversationId)
    const current = this.headerLocalities.get(conversationId)
    if (closeSession && current?.sessionId) this.closeLocalitySource(order, this.localitySession(current.from, current.sessionId), current.sentAt)
    order.at = Math.max(order.at, Math.floor(this.localityClock.now()))
    this.headerLocalities.delete(conversationId)
  }

  private pruneLocality(conversationId: string) {
    const current = this.headerLocalities.get(conversationId)
    if (!current) return
    const conv = this.state.conversations[conversationId]
    if (!conv || !this.localityEligible(conv) || conv.peers[0] !== current.from || !this.localityMember(conversationId, current.from, current.device)) {
      this.forgetLocality(conversationId)
    }
  }

  private localityMember(conversationId: string, from: string, device: string): boolean {
    const core = this.core
    if (!core) return false
    return (core.members(fromHex(conversationId)) as Uint8Array[]).some((member) => {
      const identity = splitIdentity(member)
      return identity.account === from && toHex(identity.device) === device
    })
  }

  private peerLocality(conv: Conversation): LocalityInfo | undefined {
    const current = this.headerLocalities.get(conv.id)
    if (!current?.place || !this.localityEligible(conv) || conv.peers[0] !== current.from || !this.localityMember(conv.id, current.from, current.device)) return undefined
    if (current.expiresAt <= this.localityClock.now()) return undefined
    return { ...current.place, updatedAt: current.sentAt, expiresAt: current.expiresAt }
  }

  private validLocalityTime(sentAt: number): boolean {
    return Number.isSafeInteger(sentAt) && sentAt > 0 && sentAt <= this.localityClock.now() + LOCALITY_CLOCK_TOLERANCE_MS
  }

  private localitySession(from: string, sessionId: string): string {
    return from + ':live:' + sessionId
  }

  /** Reserve under the receive lock, but never wait for dataset loading there. */
  private deriveLocality(conversationId: string, from: string, device: string, source: string, sentAt: number, point: LocationInfo, sessionExpiry = Infinity, sessionId?: string) {
    const conv = this.state.conversations[conversationId]
    if (!conv || !this.account || !this.localityEligible(conv) || conv.peers[0] !== from || !this.validLocalityTime(sentAt) || !this.localityMember(conversationId, from, device)) return
    const order = this.localityOrder(conversationId)
    const closedSource = sessionId ? this.localitySession(from, sessionId) : source
    if (sentAt <= order.at || order.closed[closedSource] !== undefined) return
    order.at = sentAt
    const expiresAt = Math.min(sentAt + LOCALITY_TTL_MS, sessionExpiry)
    const current: HeaderLocality = { source, from, device, sentAt, expiresAt, sessionId }
    this.headerLocalities.set(conversationId, current)
    this.scheduleLocalitySweep()
    // Hide the previous source before an asynchronous lookup can stall.
    this.emitView()
    if (expiresAt <= this.localityClock.now()) return
    void this.resolveHeaderLocality(conversationId, conv, current, point, this.account, this.localityEpoch).catch(() => {})
  }

  private async resolveHeaderLocality(conversationId: string, conv: Conversation, current: HeaderLocality, point: LocationInfo, account: Account, epoch: number) {
    let place: LocalityPlace | undefined
    try {
      const found = await lookupLocality(point.latitude, point.longitude, point.accuracyM)
      place = found && safeLocality(found.city, found.region ?? '', found.countryCode)
    } catch { /* A lookup failure must not affect MLS consumption or history. */ }
    // Receive, Stop, block and sign-out can all finish while lookup is pending.
    await this.exclusive(async () => {
      if (this.account !== account || epoch !== this.localityEpoch || this.headerLocalities.get(conversationId) !== current) return
      const { from, device, source, sessionId, expiresAt } = current
      const closedSource = sessionId ? this.localitySession(from, sessionId) : source
      if (this.state.conversations[conversationId] !== conv || !this.localityEligible(conv) || conv.peers[0] !== from || !this.localityMember(conversationId, from, device)) return
      if (this.localityOrder(conversationId).closed[closedSource] !== undefined || expiresAt <= this.localityClock.now()) return
      current.place = place
      this.emitView()
    })
  }

  private async deriveLiveLocality(conversationId: string, from: string, device: string, sentAt: number, live: LiveLocationView) {
    const conv = this.state.conversations[conversationId]
    if (!conv || !this.localityEligible(conv) || conv.peers[0] !== from || live.sessionId.length !== 16 ||
        !this.validLocalityTime(sentAt) || !plausibleExpiry(live.expiresAtMs, sentAt) || !this.localityMember(conversationId, from, device)) return
    const sessionId = toHex(live.sessionId)
    const message = (await this.stored(conversationId)).find((m) => m.from === from && m.live?.sessionId === sessionId)
    const accepted = message?.live
    if (this.state.conversations[conversationId] !== conv || !this.localityEligible(conv) || !this.localityMember(conversationId, from, device)) return
    if (accepted && (accepted.untilStopped === true) !== live.untilStopped) return
    const order = this.localityOrder(conversationId)
    if (live.stopped) {
      // applyLive authorizes stops by peer account and session, not point device.
      const closedSource = this.localitySession(from, sessionId)
      this.closeLocalitySource(order, closedSource, sentAt)
      order.at = Math.max(order.at, sentAt)
      const current = this.headerLocalities.get(conversationId)
      if (current?.from === from && current.sessionId === sessionId) {
        this.headerLocalities.delete(conversationId)
        this.emitView()
      }
      return
    }
    if (!accepted || accepted.ended || accepted.stopped || accepted.latest?.at !== sentAt) return
    this.deriveLocality(conversationId, from, device, device + ':live:' + sessionId, sentAt, accepted.latest, accepted.expiresAt, sessionId)
  }

  private scheduleLocalitySweep() {
    clearTimeout(this.localityTimer)
    const account = this.account
    const now = this.localityClock.now()
    for (const [id, current] of this.headerLocalities) if (current.expiresAt <= now) this.headerLocalities.delete(id)
    const deadlines = [...this.headerLocalities.values()].map((current) => current.expiresAt)
    if (!deadlines.length) return
    this.localityTimer = setTimeout(() => {
      void this.exclusive(async () => {
        if (this.account !== account) return
        this.scheduleLocalitySweep()
        await this.persist()
        this.emitView()
      }).catch(() => {})
    }, Math.max(1, Math.min(...deadlines) - now))
  }

  // ---- profile pictures ----------------------------------------------------

  /** Changes this account's encrypted profile name for current conversations and own devices. */
  async setDisplayName(displayName: string) {
    this.ready()
    const name = validDisplayName(displayName)
    let changed = false
    await this.exclusive(async () => {
      if (this.state.pendingCommit) throw new Error('Still finishing an earlier group change; try again shortly')
      if (this.account!.displayName === name) return
      this.account!.displayName = name
      this.noteProfileChanged()
      await this.store.putJson('account', this.account)
      this.markBackupDirty()
      for (const c of Object.values(this.state.conversations)) {
        if (!c.self && !c.status) this.queueProfile(c.id)
      }
      const self = Object.values(this.state.conversations).find((c) => c.self && !c.status)
      if (self) this.queueDeviceSync(self.id)
      await this.persist()
      changed = true
    })
    if (!changed) return
    this.emitView()
    void this.flushOutbox()
  }

  /**
   * Sets this account's profile picture from a photo, or removes it when
   * `file` is undefined. Everyone in a conversation gets it with their next
   * profile message, and this account's other devices get it in a sync.
   */
  async setAvatar(file?: Blob) {
    this.ready()
    const bytes = file ? await prepareAvatar(file) : undefined
    await this.exclusive(async () => {
      if (this.state.pendingCommit) throw new Error('Still finishing an earlier group change; try again shortly')
      this.account!.avatar = bytes ? toBase64(bytes) : undefined
      this.noteProfileChanged()
      await this.store.putJson('account', this.account)
      this.markBackupDirty()
      for (const c of Object.values(this.state.conversations)) {
        if (!c.self && !c.status) this.queueProfile(c.id)
      }
      const self = Object.values(this.state.conversations).find((c) => c.self && !c.status)
      if (self) await this.queueDeviceSync(self.id)
      await this.persist()
    })
    this.emit({ type: 'avatar', account: this.myAccount() })
    this.emitView()
    void this.flushOutbox()
  }

  /** An account's profile picture as base64 JPEG, if it has one. */
  avatarOf(account: string): string | undefined {
    return account === this.myAccount() ? this.account?.avatar : this.state.avatars[account]
  }

  /** Keeps a contact's picture from their profile message; a missing or bad one removes it. */
  private setPeerAvatar(account: string, bytes: Uint8Array | undefined) {
    const next = bytes && isAvatar(bytes) ? toBase64(bytes) : undefined
    if (next === this.state.avatars[account]) return
    if (next) this.state.avatars[account] = next
    else delete this.state.avatars[account]
    this.emit({ type: 'avatar', account })
  }

  // ---- registration ------------------------------------------------------

  /** Creates the account with this device as its first (ADR-0021). */
  async signUp(username: string, displayName: string, invite?: string) {
    this.assertCanOnboard()
    const name = validDisplayName(displayName)
    this.pending ??= new PendingClient()
    const reg = await api.register(username.trim(), invite?.trim() || undefined, toBase64(this.pending.publicKey()))
    await this.register(reg, name)
  }

  /** An invite link for someone to sign up with (ADR-0021). */
  async createInvite(): Promise<InviteOffer> {
    const { code, expires_in_days } = await api.createInvite(this.ready().account.token)
    const link = `${self.location.origin}/#invite=${code}`
    const qr = encodeQr(link)
    const offer = { link, expiresInDays: expires_in_days, qrSize: qr.size, qrModules: Array.from(qr.modules) }
    qr.free()
    return offer
  }

  /** `prepare` runs after the new identity exists and before connecting. */
  private async register(reg: Registered, displayName: string, prepare?: () => Promise<void>, link?: LinkAttempt) {
    await this.exclusive(async () => {
      this.draftEpoch++
      this.pendingTopicViews.clear()
      this.acceptingGroupTopics.clear()
      this.topicSockets.clear()
      this.topicMembershipMutations.clear()
      this.pendingRestrictedChannels.clear()
      this.pendingChannelNames.clear()
      this.settlingRestrictedChannels.clear()
      this.deletionCache = undefined
      this.deletionPreviewsReady.clear()
      this.deletionKnown.clear()
      this.pendingSyncs = []
      this.deletionClock = new TypingClock()
      this.endingSession = false
      this.authRejected = false
      this.draftChanges.clear()
      this.core = this.pending!.intoClient(makeIdentity(reg.account_id, reg.device_id))
      this.pending = undefined
      this.notice = undefined
      this.account = {
        username: reg.username,
        displayName,
        accountId: reg.account_id,
        deviceId: reg.device_id,
        token: reg.token,
      }
      this.state = emptyState()
      if (link) {
        await this.persistLinkedIdentity(link)
      } else {
        const packages = this.core.keyPackages(KEY_PACKAGE_TARGET) as Uint8Array[]
        await this.persist()
        await this.store.putJson('account', this.account)
        await api.uploadKeyPackages(reg.token, packages.map(toBase64))
        await prepare?.()
      }
    })
    if (!link) {
      this.connect()
      this.emitView()
    }
  }

  // ---- backup and restore (ADR-0022) -----------------------------------------

  /** Checks the account configuration in the worker, not the UI. */
  async backupStatus(): Promise<{ configured: boolean; snapshot_recorded: boolean }> {
    const session = this.deletionSession()
    const { account } = this.ready()
    const status = await api.backupStatus(account.token)
    this.assertDeletionSession(session)
    if (typeof status?.configured !== 'boolean' || typeof status.snapshot_recorded !== 'boolean' || (!status.configured && status.snapshot_recorded)) {
      throw new Error('Cannot verify account backup status')
    }
    return { configured: status.configured, snapshot_recorded: status.snapshot_recorded }
  }

  /** Recheck the device key when settings open or the user retries the check. */
  async refreshLocalBackupKeyStatus() {
    const session = this.deletionSession()
    const backup = this.state.backup
    if (backup) await this.readBackupKey(backup, () => this.assertDeletionSession(session))
  }

  private async readBackupKey(backup: NonNullable<State['backup']>, assertCurrent: () => void) {
    const read = ++this.backupKeyRead
    const epoch = this.draftEpoch
    const observe = (status: LocalBackupKeyStatus) => {
      assertCurrent()
      if (this.state.backup !== backup) throw new Error('Backup settings changed. Try again.')
      const last = this.backupKeyObservations.get(backup)
      const previous = last?.epoch === epoch ? last : undefined
      // Keep a negative read as a fence for older attempts, even after the key becomes available again.
      const invalidatedAtRead = Math.max(previous?.invalidatedAtRead ?? 0, status === 'available' ? 0 : read)
      if (previous && previous.read > read) {
        previous.invalidatedAtRead = invalidatedAtRead
        return
      }
      this.backupKeyObservations.set(backup, { read, epoch, status, invalidatedAtRead })
      if (previous?.status !== status) this.emitView()
    }
    let key: CryptoKey | undefined
    try {
      key = await this.store.getKey('backup')
    } catch (e) {
      observe('unknown')
      throw e
    }
    observe(key ? 'available' : 'missing')
    return { key, read }
  }

  private requireBackupSetup() {
    if (!this.options.exclusiveStorage) throw new Error('Backup setup needs a browser that can lock this device’s storage.')
    if (this.state.backup || this.backupSetupOperation) throw new Error('Backup is already active or setup is in progress on this device.')
  }

  /** Generate only. Do not register or write a key before the user saves it. */
  async setupBackup(): Promise<string> {
    const session = this.deletionSession()
    this.requireBackupSetup()
    const status = await this.backupStatus()
    this.assertDeletionSession(session)
    this.requireBackupSetup()
    if (status.configured) throw new Error('This account already has a backup key. This device cannot replace it.')
    const key = formatRecoveryKey(newRecoveryKey())
    this.backupOffer = { key, session }
    return key
  }

  cancelBackupSetup(key: string) {
    if (this.backupOffer?.key === key) this.backupOffer = undefined
  }

  async confirmBackupSetup(key: string) {
    const offer = this.backupOffer
    if (!offer || offer.key !== key) throw new Error('This setup offer has ended. Start backup setup again.')
    this.assertDeletionSession(offer.session)
    this.backupOffer = undefined
    await this.finishBackupSetup(key, true)
  }

  async backupSetupPending(): Promise<boolean> {
    const session = this.deletionSession()
    const { account } = this.ready()
    if (!this.options.exclusiveStorage || this.state.backup) return false
    const intents = await this.backupSetupIntents(account)
    this.assertDeletionSession(session)
    return intents.length > 0
  }

  private async backupSetupIntents(account: Account): Promise<BackupSetupIntent[]> {
    const intents = await this.store.getJson<BackupSetupIntent[]>(BACKUP_SETUP_INTENT)
    return (intents ?? []).filter((intent) => intent.accountId === account.accountId && intent.deviceId === account.deviceId)
  }

  async resumeBackupSetup(key: string) {
    await this.finishBackupSetup(key, false)
  }

  private async finishBackupSetup(text: string, create: boolean) {
    this.requireBackupSetup()
    const session = this.deletionSession()
    const { account } = this.ready()
    const recovery = parseRecoveryKey(text)
    if (!recovery) throw new Error('Enter the recovery key you saved for this setup.')
    if (this.authRejected) throw new CredentialRejectedError()
    const credential = credentialGeneration(account.token)
    const operation = new AbortController()
    this.backupSetupOperation = operation
    const currentSession = () => {
      this.assertDeletionSession(session)
      operation.signal.throwIfAborted()
      if (this.backupSetupOperation !== operation || this.state.backup) throw new Error('This backup setup has ended.')
    }
    const current = () => {
      currentSession()
      if (credentialGeneration(account.token) !== credential) throw new CredentialRejectedError()
    }
    try {
      const keys = await deriveBackupKeys(recovery)
      const verifier = toBase64(await sha256(keys.auth))
      const identity = { accountId: account.accountId, deviceId: account.deviceId }
      await this.exclusive(async () => {
        current()
        const intents = await this.backupSetupIntents(account)
        current()
        if (create) {
          // Keep older confirmed verifiers. An earlier create may still
          // commit after the UI sees an unconfigured account and starts over.
          if (intents.length >= MAX_BACKUP_SETUP_INTENTS) {
            throw new Error('Too many unresolved backup setups. Keep your saved recovery keys. This device will not register another key.')
          }
          await this.store.putJson(BACKUP_SETUP_INTENT, [...intents, { ...identity, verifier } satisfies BackupSetupIntent])
        } else if (!intents.some((intent) => intent.verifier === verifier)) {
          throw new Error('Enter a saved recovery key for a setup started on this device.')
        }
        current()
      })
      current()
      if (create) {
        await api.createBackupKey(account.token, verifier, operation.signal)
        current()
      }
      const generation = this.deletionGeneration
      const { payload, backupGeneration } = await this.exclusive(async () => {
        current()
        return this.captureBackup(account)
      })
      const sealed = await sealBackup(keys.encryption, payload)
      current()
      if (generation !== this.deletionGeneration) throw new Error('History changed during setup. Resume with your saved key.')
      await api.uploadFirstBackup(account.token, verifier, sealed, operation.signal)
      current()
      await this.exclusive(async () => {
        current()
        const backup = { lastAt: payload.createdAt }
        await this.persist({ markBackupDirty: false, write: { kind: 'activateBackup', key: keys.encryption, backup, signal: operation.signal } })
        // Sync memory with an atomic local commit. It had an acknowledged
        // first upload and passed the transport fence before it started.
        currentSession()
        this.state.backup = backup
        this.backupDirty = backupGeneration !== this.backupGeneration || generation !== this.deletionGeneration
      })
      this.assertDeletionSession(session)
      this.emitView()
    } finally {
      if (this.backupSetupOperation === operation) this.backupSetupOperation = undefined
    }
  }

  async turnOffBackup() {
    if (this.backupSetupOperation || !this.state.backup) throw new Error('This device has no active backup to turn off.')
    const session = this.deletionSession()
    await api.deleteBackup(this.ready().account.token)
    await this.exclusive(async () => {
      this.assertDeletionSession(session)
      await this.store.putKey('backup', undefined)
      this.assertDeletionSession(session)
      this.state.backup = undefined
      await this.persist()
    })
    this.assertDeletionSession(session)
    this.emitView()
  }

  /** Capture owned data under the mutation lock before sealing it. */
  private async captureBackup(account: Account) {
    const backupGeneration = this.backupGeneration
    const messages: Record<string, StoredMessage[]> = {}
    const conversations: State['conversations'] = {}
    for (const c of Object.values(this.state.conversations)) {
      if (c.self || (!c.channelParentId && awaitingChannelBinding(c))) continue
      conversations[c.id] = c
      messages[c.id] = await this.stored(c.id)
    }
    const { names, avatars, usernames, blocked, verified, keys, readReceipts } = this.state
    const payload = structuredClone({
      version: 1,
      deletions: await this.readDeletions(),
      createdAt: Date.now(),
      displayName: account.displayName,
      avatar: account.avatar,
      state: { conversations, names, avatars, usernames, blocked, verified, keys, readReceipts },
      messages,
    } satisfies BackupPayload)
    return { payload, backupGeneration }
  }

  /** Encrypts this device's history and uploads it. */
  async backupNow() {
    const session = this.deletionSession()
    const generation = this.deletionGeneration
    const { account } = this.ready()
    const credential = credentialGeneration(account.token)
    const startedRejected = this.authRejected
    const current = () => {
      this.assertDeletionSession(session)
      if (startedRejected || credentialGeneration(account.token) !== credential) throw new CredentialRejectedError()
    }
    const backup = this.state.backup
    if (!backup) return
    const { key: candidate, read } = await this.readBackupKey(backup, current)
    const usableKey = () => {
      current()
      if (this.state.backup !== backup) throw new Error('Backup settings changed. Try again.')
      const observation = this.backupKeyObservations.get(backup)
      if (!candidate) throw new Error('This device cannot back up because its local backup key is missing.')
      if (observation && observation.invalidatedAtRead > read) {
        if (observation.status === 'missing') throw new Error('This device cannot back up because its local backup key is missing.')
        if (observation.status === 'unknown') throw new Error('This device could not check its backup key. Try again.')
        throw new Error('The backup key status changed while this backup was running. Try again.')
      }
      return candidate
    }
    const key = usableKey()
    const { payload, backupGeneration } = await this.exclusive(async () => {
      current()
      return this.captureBackup(account)
    })
    current()
    const sealed = await sealBackup(key, payload)
    // A newer key observation can invalidate this read while capture or sealing runs.
    usableKey()
    if (generation !== this.deletionGeneration) return
    await api.uploadBackup(account.token, sealed)
    current()
    if (generation !== this.deletionGeneration) return
    await this.exclusive(async () => {
      current()
      if (generation !== this.deletionGeneration) return
      // An upload already sent cannot be recalled. Do not settle a stale attempt locally.
      usableKey()
      backup.lastAt = payload.createdAt
      // Writing the upload status is not a change to the backup payload.
      await this.persist({ markBackupDirty: false })
      usableKey()
      this.backupDirty = backupGeneration !== this.backupGeneration || generation !== this.deletionGeneration
    })
    this.emitView()
  }

  /**
   * On a new device: proves the recovery key, becomes the account's only
   * device and restores the history. Conversations wait until members add
   * this device back (ADR-0022).
   */
  async restore(username: string, recoveryText: string) {
    this.assertCanOnboard()
    const recovery = parseRecoveryKey(recoveryText)
    if (!recovery) throw new Error('A recovery key is 26 letters and digits, like ABCD-EFGH-…')
    const keys = await deriveBackupKeys(recovery)
    this.pending ??= new PendingClient()
    const reg = await api.restore(username.trim(), toBase64(keys.auth), toBase64(this.pending.publicKey()))
    await this.register(reg, '', async () => {
      const backup = await openBackup<BackupPayload>(keys.encryption, await api.downloadBackup(reg.token))
      this.account!.displayName = backup.displayName
      this.account!.avatar = backup.avatar
      await this.store.putJson('account', this.account)
      await this.changeDeletions((ledger) => {
        const previousMe = new Set(meDeletionBindings(ledger).map((b) => b.conversation + b.hash + b.author))
        const merged = mergeDeletions(ledger, backup.deletions ?? emptyDeletions())
        if (meDeletionBindings(merged).some((b) => !previousMe.has(b.conversation + b.hash + b.author))) markMeSyncDirty(ledger)
        ledger.records = merged.records
        ledger.candidates = merged.candidates
        return true
      })
      const restored = backup.state
      for (const c of Object.values(restored.conversations)) {
        c.status = c.status ?? 'restoring'
        c.request = undefined
        await this.store.putJson(`messages:${c.id}`, this.redactedHistory(c.id, backup.messages[c.id] ?? [], await this.readDeletions()))
      }
      // This device is the account's own: its key must not raise an alert.
      Object.assign(this.state, restored, {
        draftClears: {},
        localityTimeFloor: undefined,
        localityOrder: {},
        backup: { lastAt: backup.createdAt },
        expectedOwn: [deviceHex(reg.device_id)],
      })
      for (const conversationId of new Set((await this.readDeletions()).records.map((t) => t.conversation))) await this.cleanupDeletion(conversationId).catch(() => undefined)
      this.migrateLocality()
      await this.store.putKey('backup', keys.encryption)
      await this.persist()
    })
  }

  // ---- linked devices (ADR-0019) ---------------------------------------------

  /** Account and core exist in memory before linked sign-in is safe to activate. */
  private linkActivationPending(): boolean {
    return this.linkAttempt?.committed === true && !this.linkAttempt.signedIn
  }

  private assertCanOnboard() {
    if (this.account) throw new Error('Already signed in')
    if (this.linkAttempt) throw new Error('Check or cancel the current device link first')
  }

  /** Gets a code, then polls in the background until the link completes. */
  async startLink(): Promise<LinkOffer> {
    this.assertCanOnboard()
    const attempt: LinkAttempt = {}
    this.linkAttempt = attempt
    try {
      const { code } = await api.linkStart()
      if (this.linkAttempt !== attempt) throw new Error('Device link cancelled')
      this.pending ??= new PendingClient()
      const qr = encodeQr(linkText(code))
      const offer = { code, qrSize: qr.size, qrModules: Array.from(qr.modules) }
      qr.free()
      attempt.code = code
      void this.awaitLink(attempt, code, Date.now() + LINK_TTL_MS)
      return offer
    } catch (e) {
      if (this.linkAttempt === attempt) this.linkAttempt = undefined
      throw e
    }
  }

  async cancelLink(): Promise<LinkCancelOutcome> {
    const attempt = this.linkAttempt
    if (!attempt?.code) {
      // Code creation can still be in flight, but it cannot start polling.
      this.linkAttempt = undefined
      return 'cancelled'
    }
    attempt.cancelRequested = true
    if (attempt.committed) {
      this.publishLinkRace(attempt)
      return 'completed'
    }
    if (attempt.cancellation) return attempt.cancellation
    const cancellation = this.cancelLinkAtRelay(attempt, attempt.code)
    attempt.cancellation = cancellation
    try {
      return await cancellation
    } finally {
      attempt.cancellation = undefined
    }
  }

  private async cancelLinkAtRelay(attempt: LinkAttempt, code: string): Promise<LinkCancelOutcome> {
    const outcome = await api.linkCancel(code).catch(() => undefined)
    if (outcome === 'completed' || attempt.committed) {
      attempt.committed = true
      return 'completed'
    }
    if (outcome === 'cancelled') {
      if (this.linkAttempt === attempt) {
        this.linkAttempt = undefined
        if (attempt.outcomeUnknown) this.emitView()
      }
      return 'cancelled'
    }
    return 'checking'
  }

  private publishLinkRace(attempt: LinkAttempt) {
    const id = 'link-completed-during-cancel'
    if (this.linkAttempt !== attempt || !attempt.cancelRequested || !attempt.signedIn || this.state.alerts.some((a) => a.id === id)) return
    this.state.alerts.push({ id, text: 'This device finished linking before cancellation. If you did not intend to link it, remove it from Linked devices on another signed-in device. Removal does not undo earlier access.' })
    this.emitView()
  }

  /** Leave onboarding without claiming cancellation or discarding a usable local session. */
  async leaveLink(): Promise<boolean> {
    const attempt = this.linkAttempt
    if (!attempt || (!attempt.cancelRequested && !attempt.outcomeUnknown && !attempt.setupError)) return false
    await attempt.flight
    if (this.linkAttempt !== attempt || attempt.signedIn) return false
    if (attempt.flight || attempt.cancellation) throw new Error('The device link is still being checked')
    // The identity was never stored or its atomic storage transaction failed.
    // Do not reuse it for a different account, or revoke the relay device.
    this.pending = undefined
    this.core = undefined
    this.account = undefined
    this.state = emptyState()
    this.linkAttempt = undefined
    this.notice = attempt.committed
      ? 'The server linked a device. Leaving did not cancel the link. Check Linked devices on the approving device.'
      : 'The link outcome is unknown. Leaving did not cancel the link. Check Linked devices on the approving device.'
    this.emitView()
    return true
  }

  async retryLinkSetup() {
    const attempt = this.linkAttempt
    if (attempt?.setupError !== 'retryable' || attempt.flight) throw new Error('Device sign-in cannot retry now')
    await this.trackLinkFlight(attempt, this.finishLinkSetup(attempt, () =>
      this.exclusive(() => this.persistLinkedIdentity(attempt))))
  }

  private async trackLinkFlight<T>(attempt: LinkAttempt, flight: Promise<T>): Promise<T> {
    attempt.flight = flight
    try {
      return await flight
    } finally {
      attempt.flight = undefined
    }
  }

  private async awaitLink(attempt: LinkAttempt, code: string, until: number) {
    const current = () => this.linkAttempt === attempt && !attempt.cancelRequested
    while (current() && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, LINK_POLL_MS))
      if (!current() || !this.pending) return
      if (Date.now() >= until) break
      const identity = toBase64(this.pending.publicKey())
      if (!await this.trackLinkFlight(attempt, this.pollLinkCompletion(attempt, code, identity))) return
    }
    this.markLinkOutcomeUnknown(attempt)
  }

  private markLinkOutcomeUnknown(attempt: LinkAttempt) {
    if (this.linkAttempt !== attempt || attempt.cancelRequested || attempt.committed || attempt.outcomeUnknown) return
    attempt.outcomeUnknown = true
    this.emitView()
  }

  private async pollLinkCompletion(attempt: LinkAttempt, code: string, identity: string): Promise<boolean> {
    let reg: Registered
    try {
      reg = await api.linkComplete(code, identity)
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) return true
      // A missing offer may have expired or been used before a completion reply was lost.
      this.markLinkOutcomeUnknown(attempt)
      return false
    }
    if (this.linkAttempt !== attempt) return false
    attempt.committed = true
    // No name until the first DeviceSync from another device brings it.
    await this.finishLinkSetup(attempt, () => this.register(reg, '', undefined, attempt))
    return false
  }

  /** Store credentials, core and app state together before offering any public keys. */
  private async persistLinkedIdentity(attempt: LinkAttempt) {
    attempt.packages ??= (this.core!.keyPackages(KEY_PACKAGE_TARGET) as Uint8Array[]).map(toBase64)
    await this.persist({ write: { kind: 'linkedIdentity' } })
  }

  private async finishLinkSetup(attempt: LinkAttempt, setup: () => Promise<void>) {
    try {
      await setup()
    } catch {
      attempt.setupError = this.account && this.core ? 'retryable' : 'incomplete'
      this.emitView()
      return
    }
    // The session is durable. A failed upload must not erase it or leave onboarding waiting.
    if (attempt.packages) {
      try {
        await api.uploadKeyPackages(this.account!.token, attempt.packages, 10_000)
      } catch {
        this.state.alerts.push({ id: LINK_KEY_SETUP_ALERT, text: 'This device is linked. Key upload was not confirmed. The app checks key availability when it connects.' })
      }
    }
    attempt.packages = undefined
    attempt.setupError = undefined
    attempt.signedIn = true
    this.publishLinkRace(attempt)
    this.connect()
    this.emitView()
  }

  /**
   * On a signed-in device: approves a scanned or typed link code, waits for
   * the new device to register, then adds it to every conversation.
   */
  async approveLink(text: string) {
    const { account } = this.ready()
    const code = parseLinkCode(text)
    if (!code) throw new Error("That isn't a link code from this app")
    if (this.connection !== 'online') throw new Error('You need to be online to link a device')
    await api.linkApprove(account.token, code)
    this.approving = code
    try {
      const until = Date.now() + LINK_APPROVAL_WAIT_MS
      while (Date.now() < until) {
        if (await this.expectLinkedDevice(code)) {
          await this.syncOwnDevices()
          return
        }
        await new Promise((resolve) => setTimeout(resolve, LINK_POLL_MS))
      }
      throw new Error('The new device did not finish linking; try again')
    } finally {
      this.approving = undefined
    }
  }

  /** Records the device a link code registered, once it has; true if it has. */
  private async expectLinkedDevice(code: string): Promise<boolean> {
    const { device_id } = await api.linkStatus(this.ready().account.token, code)
    if (!device_id) return false
    const device = deviceHex(device_id)
    if (!this.state.expectedOwn.includes(device)) this.state.expectedOwn = [...this.state.expectedOwn, device]
    return true
  }

  async storageUsage(): Promise<StorageUsage> {
    const usage = await api.storageUsage(this.ready().account.token)
    return parseStorageUsage(usage)
  }

  async devices(): Promise<DeviceInfo[]> {
    const { devices } = await api.devices(this.ready().account.token)
    return devices.map((d) => ({
      id: d.device_id,
      addedOn: d.added_on,
      lastSeenOn: d.last_seen_on ?? undefined,
      current: d.current,
    }))
  }

  /** Removes another of this account's devices, then from every group. */
  async removeDevice(id: string) {
    await api.removeDevice(this.ready().account.token, id)
    await this.syncOwnDevices()
  }

  /** Retry uncertain changes and refresh other devices' changes in the background. */
  private syncUsername(): void {
    if (!this.account || this.usernameBackgroundSync || this.linkActivationPending()) return
    const account = this.account
    const epoch = this.draftEpoch
    const transportEpoch = this.transportEpoch
    const pending = account.pendingUsername
    const retry = pending ? this.renameUsername(pending.username).catch(async () => {
      // An uncertain retry can fail after another device changes the name.
      // Refresh the authoritative name without clearing the pending request.
      if (!this.endingSession && this.account === account && this.draftEpoch === epoch && this.transportEpoch === transportEpoch) await this.refreshUsername()
    }) : this.refreshUsername()
    const run = retry.catch(() => undefined)
    this.usernameBackgroundSync = run
    void run.then(() => {
      if (this.usernameBackgroundSync === run) this.usernameBackgroundSync = undefined
    })
  }

  /** Fetch the account name in order, and reject results from an ended session. */
  private refreshUsername(): Promise<void> {
    const { account } = this.ready()
    const epoch = this.draftEpoch
    const transportEpoch = this.transportEpoch
    const sameSession = () => !this.endingSession && this.account === account && this.draftEpoch === epoch
    const run = this.usernameRefresh.then(async () => {
      const current = () => sameSession() && this.transportEpoch === transportEpoch
      if (!current()) throw new Error('The account session ended')
      const result = await api.currentAccount(account.token)
      await this.exclusive(async () => {
        if (!current()) throw new Error('The account session ended')
        if (typeof result.account_id !== 'string' || result.account_id.replaceAll('-', '').toLowerCase() !== account.accountId.replaceAll('-', '').toLowerCase() ||
            typeof result.username !== 'string' || !/^[a-z][a-z0-9_]{2,19}\.[0-9]{2,4}$/.test(result.username)) {
          throw new Error('Invalid current account response')
        }
        if (account.username !== result.username) {
          const updated = { ...account, username: result.username }
          await this.store.putJson('account', updated)
          if (!sameSession()) throw new Error('The account session ended')
          account.username = result.username
          this.emitView()
        }
      })
    })
    this.usernameRefresh = run.catch(() => undefined)
    return run
  }

  /** Persist the retry identity before sending. Never replace an uncertain request. */
  async renameUsername(input: string): Promise<void> {
    const { account } = this.ready()
    const epoch = this.draftEpoch
    const transportEpoch = this.transportEpoch
    const username = input.trim().toLowerCase()
    if (!/^[a-z][a-z0-9_]{2,19}\.[0-9]{2,4}$/.test(username)) throw new Error('Enter a username like name.42')
    const sameSession = () => !this.endingSession && this.account === account && this.draftEpoch === epoch
    const current = () => sameSession() && this.transportEpoch === transportEpoch
    const run = this.usernameRefresh.then(async () => {
      if (!current()) throw new Error('The account session ended')
      let pending = account.pendingUsername
      if (pending && pending.username !== username) throw new Error(`Retry the pending username change to ${pending.username} first`)
      if (!pending) {
        pending = { username, requestId: crypto.randomUUID() }
        await this.exclusive(async () => {
          if (!current()) throw new Error('The account session ended')
          await this.store.putJson('account', { ...account, pendingUsername: pending })
          if (!sameSession()) throw new Error('The account session ended')
          account.pendingUsername = pending
        })
      }
      if (!current()) {
        // A rejection can race the durable write. Keep the intent in memory,
        // then retry after recovery, even if recovery beat the write.
        const resume = () => { if (sameSession() && this.connection === 'online') this.syncUsername() }
        if (this.usernameBackgroundSync) void this.usernameBackgroundSync.then(resume)
        else queueMicrotask(resume)
        throw new Error('Sign-in changed while the username change was saved. It will retry after reconnection.')
      }
      try {
        const result = await api.renameAccount(account.token, pending.username, pending.requestId)
        if (!current()) throw new Error('The account session ended')
        if (result.account_id.replaceAll('-', '').toLowerCase() !== account.accountId.replaceAll('-', '').toLowerCase() ||
            !/^[a-z][a-z0-9_]{2,19}\.[0-9]{2,4}$/.test(result.username)) throw new Error('Invalid current account response')
        await this.exclusive(async () => {
          if (!current()) throw new Error('The account session ended')
          const updated = { ...account, username: result.username, pendingUsername: undefined }
          await this.store.putJson('account', updated)
          if (!sameSession()) throw new Error('The account session ended')
          account.username = result.username
          delete account.pendingUsername
          this.emitView()
        })
      } catch (error) {
        // A definitive client rejection cannot have committed this request.
        // A rate limit can reject a retry of an already committed request.
        // Keep its ID until a later retry can determine the outcome.
        if (error instanceof ApiError && [400, 404, 409, 422].includes(error.status) && current()) {
          await this.exclusive(async () => {
            if (!current()) return
            await this.store.putJson('account', { ...account, pendingUsername: undefined })
            if (sameSession()) delete account.pendingUsername
          })
        }
        if (error instanceof ApiError && error.status === 404) {
          throw new Error('This server does not support username changes. Update the server before trying again.')
        }
        throw error
      }
    })
    this.usernameRefresh = run.catch(() => undefined)
    await run
    // The rename is already committed. A later refresh failure must not make
    // the UI report that the change failed or spend another rename request.
    void this.refreshUsername().catch(() => undefined)
  }

  /**
   * Deletes the account and everything the server holds for it (FR-ID-9),
   * after leaving every group so other members' groups don't keep it.
   */
  async deleteAccount(username: string) {
    if (this.deletionInProgress) throw new Error('Account deletion is already in progress')
    this.deletionInProgress = true
    try { await this.deleteAccountOnce(username) } finally { this.deletionInProgress = false }
  }

  private async deleteAccountOnce(username: string) {
    const { account, core } = this.ready()
    const current = () => !this.endingSession && this.account === account && this.core === core
    if (this.connection !== 'online') throw new Error('You need to be online to delete your account')
    let pending = account.pendingDeletion
    if (!pending) {
      try {
        await this.refreshUsername()
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          throw new Error('This server does not support safe account deletion. Update the server before deleting your account.')
        }
        throw error
      }
      if (!current()) throw new Error('The account session ended')
      if (account.pendingUsername) throw new Error(`Retry the pending username change to ${account.pendingUsername.username} before deleting the account`)
      if (username.trim().toLowerCase() !== account.username) throw new Error("That isn't this account's current username")
      const bytes = crypto.getRandomValues(new Uint8Array(32))
      pending = { username: account.username, authorization: Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(''), departuresComplete: false }
      await this.exclusive(async () => {
        if (!current()) throw new Error('The account session ended')
        await this.store.putJson('account', { ...account, pendingDeletion: pending })
        if (!current()) throw new Error('The account session ended')
        account.pendingDeletion = pending
      })
    } else if (username.trim().toLowerCase() !== pending.username) {
      throw new Error('Retry deletion with the username used for the pending confirmation')
    }
    try {
      if (!pending.departuresComplete) await api.prepareAccountDeletion(account.token, pending.username, pending.authorization)
    } catch (error) {
      if (error instanceof ApiError && [400, 409].includes(error.status) && current()) {
        await this.exclusive(async () => {
          if (!current()) return
          await this.store.putJson('account', { ...account, pendingDeletion: undefined })
          if (current()) delete account.pendingDeletion
        })
      }
      if (error instanceof ApiError && error.status === 404) {
        throw new Error('This server does not support safe account deletion. Update the server before deleting your account.')
      }
      throw error
    }
    if (!current()) throw new Error('The account session ended')
    if (!pending.departuresComplete) await this.exclusive(async () => {
      if (this.endingSession || this.account !== account || this.core !== core) throw new Error('The account session ended')
      for (const conv of Object.values(this.state.conversations)) {
        const recipients = conv.status ? [] : this.recipients(conv.id)
        if (conv.self || recipients.length === 0) continue
        const messageId = randomId()
        const proposal = core.leave(fromHex(conv.id), messageId)
        this.state.outbox.push({
          messageId: toHex(messageId),
          conversationId: conv.id,
          envelope: toBase64(proposal),
          recipients,
        })
        conv.status = 'left'
      }
      await this.persist()
      await this.flushOutbox(true)
      if (!current()) throw new Error('The account session ended')
      pending = { ...pending!, departuresComplete: true }
      await this.store.putJson('account', { ...account, pendingDeletion: pending })
      if (!current()) throw new Error('The account session ended')
      account.pendingDeletion = pending
    })
    if (!current()) throw new Error('The account session ended')
    try {
      await api.deleteAccount(account.token, pending.authorization)
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && current()) {
        await this.exclusive(async () => {
          if (!current()) return
          await this.store.putJson('account', { ...account, pendingDeletion: undefined })
          if (current()) delete account.pendingDeletion
        })
        throw new Error('Deletion authorization expired. You may already have left chats. Confirm your current username and try again.')
      }
      if (error instanceof ApiError && error.status === 401) {
        throw new Error('Deletion may have succeeded, or this device may have been revoked. Check another device. You may already have left chats.')
      }
      throw error
    }
    if (this.endingSession || this.account !== account || this.core !== core) throw new Error('The account session ended')
    await this.signOut('Your account was deleted.')
  }

  /** Clear local data after a confirmed account deletion. */
  private async signOut(notice: string) {
    this.rejoinRequest = undefined
    this.backupOffer = undefined
    this.backupSetupOperation?.abort()
    this.backupSetupOperation = undefined
    // Invalidate queued RPCs and transport now, then clear after an in-flight write ends.
    this.endingSession = true
    this.draftEpoch++
    this.startingDirectChats.clear()
    // A fetch for the old account can remain pending indefinitely. Do not
    // let it hold the next account's username synchronization queue.
    this.usernameRefresh = Promise.resolve()
    this.usernameBackgroundSync = undefined
    // Detach the old session's directory queue, including a stalled request.
    this.syncChain = Promise.resolve()
    clearTimeout(this.syncTimer)
    this.localityEpoch++
    clearTimeout(this.localityTimer)
    clearTimeout(this.meDeletionSyncTimer)
    this.meDeletionSyncTimer = undefined
    clearTimeout(this.hiddenSendCleanupTimer)
    this.hiddenSendCleanupTimer = undefined
    this.meDirectorySession = undefined
    clearTimeout(this.retryTimer)
    clearTimeout(this.reconnectTimer)
    const ws = this.ws
    this.ws = undefined
    // Resolve requests now, including a flush that holds the mutation lock.
    for (const resolve of this.waiters.values()) resolve(undefined)
    this.waiters.clear()
    ws?.close()
    await this.exclusive(async () => {
      await this.deletionLock
      this.deletionCache = undefined
      this.deletionPreviewsReady.clear()
      this.deletionKnown.clear()
      this.pendingSyncs = []
      this.acceptingMeDeletionSync.clear()
      this.pendingTopicViews.clear()
      this.acceptingGroupTopics.clear()
      this.topicSockets.clear()
      this.topicMembershipMutations.clear()
      this.pendingRestrictedChannels.clear()
      this.pendingChannelNames.clear()
      this.settlingRestrictedChannels.clear()
      this.deletionClock = new TypingClock()
      this.localityClock = new TypingClock()
      this.headerLocalities.clear()
      this.account = undefined
      this.core = undefined
      this.linkAttempt = undefined
      this.state = emptyState()
      this.acceptingDirectChats.clear()
      this.draftChanges.clear()
      this.notice = notice
      await this.store.clear()
      this.setConnection('offline')
      this.typingClock = new TypingClock()
      this.typingSentAt = 0
    }, true)
  }

  /** Runs `syncOwnDevices` soon, coalescing bursts (e.g. many joins). */
  private scheduleSync() {
    if (this.endingSession) return
    const epoch = this.draftEpoch
    clearTimeout(this.syncTimer)
    this.syncTimer = setTimeout(() => {
      if (!this.endingSession && epoch === this.draftEpoch) void this.syncOwnDevices()
    }, 500)
  }

  /**
   * Keeps every member's devices in each group (ADR-0019, ADR-0022): adds
   * missing ones, removes deleted ones, and creates the self conversation.
   */
  private syncOwnDevices(): Promise<void> {
    const epoch = this.draftEpoch
    const run = this.syncChain.then(() => epoch === this.draftEpoch ? this.runSync() : undefined)
    this.syncChain = run.catch(() => undefined)
    return run
  }

  private async runSync() {
    if (!this.account || this.connection !== 'online' || this.endingSession) return
    const { account, core } = this.ready()
    const session = this.draftSession()
    const current = () => !this.endingSession && this.connection === 'online' && this.core === core &&
      session.epoch === this.draftEpoch && session.accountId === this.account?.accountId
    try {
      // Capture before the FIRST directory await, including our own device query.
      // MLS leaf order also selects the authorized reconciliation actor.
      const rosters = await this.exclusive(async () => current() ? new Map(Object.values(this.state.conversations)
        .filter((c) => this.directorySyncEligible(c))
        .map((c) => [c.id, { conversation: c, members: (core.members(fromHex(c.id)) as Uint8Array[]).map(toHex) }])) : undefined)
      if (!rosters || !current()) return
      const { devices } = await api.devices(account.token)
      if (!current()) return
      const mine = devices.map((d) => deviceHex(d.device_id))
      this.state.myDevices = mine
      this.meDirectorySession = { accountId: session.accountId, epoch: session.epoch, core }
      // Syncs that waited for this list (a device linked a moment ago).
      const ready = this.pendingSyncs.filter((p) => mine.includes(p.device))
      this.pendingSyncs = this.pendingSyncs.filter((p) => !mine.includes(p.device))
      for (const pending of ready) {
        await this.exclusive(async () => {
          if (current() && pending.accountId === session.accountId && pending.epoch === session.epoch) await this.applyDeviceSync(pending.conversationId, pending.bytes, pending.device)
        })
        if (!current()) return
      }
      const thisDevice = deviceHex(account.deviceId)
      const hasSelf = Object.values(this.state.conversations).some((c) => c.self && !c.status)
      // The oldest device creates it; duplicates from races are tolerated.
      if (!hasSelf && mine.length > 1 && mine[0] === thisDevice) await this.createSelfConversation(mine, current)
      if (!current()) return
      const directory = await this.liveDevices(mine, rosters, account, current)
      if (!directory || !current()) return
      for (const [id, expected] of rosters) {
        if (!current()) return
        try {
          await this.reconcileDevices(id, directory.live, directory.queried, expected, current)
        } catch (e) {
          console.warn('updating devices in a conversation failed', e)
        }
      }
      await this.exclusive(async () => {
        if (!current()) return
        // New conversations were not queried. Never apply an old response to them.
        if (Object.values(this.state.conversations).some((c) => this.directorySyncEligible(c) &&
          (!rosters.has(c.id) || !this.syncRosterMatches(c.id, rosters.get(c.id)!)))) this.scheduleSync()
      })
    } catch (e) {
      console.warn('device sync failed', e)
    }
    if (current()) { void this.repairRestrictedChannels(); await this.flushMeDeletionSync(); this.emitView() }
  }

  private directorySyncEligible(conv: Conversation): boolean {
    return !conv.status && !conv.channelParentId && !awaitingChannelBinding(conv)
  }

  private syncRosterMatches(conversationId: string, expected: SyncRoster): boolean {
    const conv = this.conv(conversationId)
    if (conv !== expected.conversation || !this.directorySyncEligible(conv)) return false
    const members = (this.core!.members(fromHex(conversationId)) as Uint8Array[]).map(toHex)
    return members.length === expected.members.length && members.every((member, i) => member === expected.members[i])
  }

  /**
   * Every member account's current devices (hex), from the server; accounts
   * it doesn't return no longer exist (ADR-0022).
   */
  private async liveDevices(mine: string[], rosters: Map<string, SyncRoster>, account: Account, current: () => boolean) {
    const me = deviceHex(account.accountId)
    const others = new Set<string>()
    for (const roster of rosters.values()) {
      for (const member of roster.members) {
        const owner = splitIdentity(fromHex(member)).account
        if (owner !== me) others.add(owner)
      }
    }
    const live: Record<string, string[]> = { [me]: mine }
    const queried = new Set([me])
    const accounts = [...others]
    for (let i = 0; i < accounts.length; i += 200) {
      if (!current()) return undefined
      const chunk = accounts.slice(i, i + 200)
      const { devices } = await api.devicesOf(account.token, chunk)
      if (!current()) return undefined
      // An omitted account means deleted ONLY if this request queried it.
      for (const owner of chunk) queried.add(owner)
      for (const [owner, ids] of Object.entries(devices)) {
        const normalized = deviceHex(owner)
        if (chunk.includes(normalized)) live[normalized] = ids.map(deviceHex)
      }
    }
    return { live, queried }
  }

  /**
   * Brings a group's members' devices in line with `live` (ADR-0022), one
   * commit at a time: additions first, so a restored account still has a
   * leaf when its lost devices are removed.
   */
  private async reconcileDevices(conversationId: string, live: Record<string, string[]>, queried: Set<string>, expected: SyncRoster, current: () => boolean) {
    if (!current()) return
    const { account, core } = this.ready()
    const fresh = () => {
      if (!current()) return false
      if (!this.syncRosterMatches(conversationId, expected) || expected.members.some((member) => !queried.has(splitIdentity(fromHex(member)).account))) {
        this.scheduleSync()
        return false
      }
      return true
    }
    const accepted = (outcome: CommitOutcome) => {
      // Only our known accepted mutation can refresh this directory snapshot.
      // Arbitrary commits during directory, claim, or flush awaits must not do so.
      if (outcome === 'accepted' && current()) expected.members = (core.members(fromHex(conversationId)) as Uint8Array[]).map(toHex)
      return outcome
    }
    for (let round = 0; round < 4; round++) {
      const conv = this.state.conversations[conversationId]
      if (!conv || conv.status || this.state.pendingCommit || !fresh()) return
      const members = expected.members.map((member) => {
        const { account, device } = splitIdentity(fromHex(member))
        return { account, device: toHex(device) }
      })
      const plans = memberDevicePlan(members, live, deviceHex(account.deviceId))
      const adding = plans.find((p) => p.missing.length > 0)
      const removing = plans.filter((p) => p.stale.length > 0)
      let outcome: CommitOutcome | undefined
      if (adding) {
        const invitee = await this.deviceInvitee(adding.account, adding.missing)
        if (!invitee) return
        outcome = await this.exclusive(async () => {
          if (this.state.pendingCommit || !fresh()) return undefined
          await this.flushOutbox(true)
          if (this.state.pendingCommit || !fresh()) return undefined
          const existing = this.recipients(conversationId)
          const added = core.addMembers(
            fromHex(conversationId),
            invitee.identities,
            invitee.keyPackages,
            randomId(),
            randomId(),
          )
          const pending: PendingCommit = {
            conversationId,
            commitHash: toBase64(added.commitHash),
            invitees: [{ account: invitee.account, username: invitee.username, devices: invitee.devices }],
          }
          const welcome = { envelope: added.welcome, recipients: invitee.devices }
          const after = [...new Set([...this.memberDevices(conversationId), ...invitee.devices])]
          return accepted(await this.sendCommit(pending, added.commit, existing, welcome, after))
        })
      } else if (removing.length > 0) {
        outcome = await this.exclusive(async () => {
          if (this.state.pendingCommit || !fresh()) return undefined
          await this.flushOutbox(true)
          if (this.state.pendingCommit || !fresh()) return undefined
          const everyone = this.recipients(conversationId)
          const identities = removing.flatMap((p) => p.stale.map((d) => fromHex(p.account + d)))
          const staged = core.removeMembers(fromHex(conversationId), identities, randomId())
          const pending: PendingCommit = { conversationId, commitHash: toBase64(staged.commitHash) }
          const gone = removing.flatMap((p) => p.stale)
          const after = this.memberDevices(conversationId).filter((d) => !gone.includes(d))
          return accepted(await this.sendCommit(pending, staged.commit, everyone, undefined, after))
        })
      }
      if (outcome !== 'accepted') return
    }
    // More than 4 changes need a fresh directory snapshot, not a 10-minute wait.
    if (current()) this.scheduleSync()
  }

  /** Claims key packages for some of this account's devices (hex ids). */
  private ownInvitee(devices: string[]): Promise<Invitee | undefined> {
    return this.deviceInvitee(this.myAccount(), devices)
  }

  /** Claims key packages for some devices (hex ids) of an account. */
  private async deviceInvitee(account: string, devices: string[], checkSession?: () => void): Promise<Invitee | undefined> {
    const { account: me } = this.ready()
    if (devices.length === 0) return undefined
    const claimed = await api.claim(me.token, devices)
    checkSession?.()
    const packages = new Map(Object.entries(claimed.key_packages).map(([id, kp]) => [deviceHex(id), kp]))
    const found = devices.filter((d) => packages.has(d))
    if (found.length === 0) return undefined
    const identities = found.map((d) => makeIdentity(account, d))
    const keyPackages = found.map((d) => fromBase64(packages.get(d)!))
    this.checkIdentities(identities, keyPackages)
    return {
      username: account === this.myAccount() ? me.username : (this.state.usernames[account] ?? ''),
      account,
      devices: found,
      identities,
      keyPackages,
    }
  }

  /**
   * Refuses any claimed key package whose credential identity is not the
   * account and device it was claimed for (audit H1). The key directory hands
   * out packages that their uploader chose, so a package can claim to belong
   * to someone else. Without this check, messages from that member would be
   * shown as the other account's.
   */
  private checkIdentities(identities: Uint8Array[], keyPackages: Uint8Array[]) {
    const { core } = this.ready()
    identities.forEach((identity, i) => {
      const claimed = core.keyPackageIdentity(keyPackages[i])
      if (toHex(claimed) !== toHex(identity)) {
        throw new Error('the server sent a key that belongs to another account')
      }
    })
  }

  /** This account's other devices, for new conversations. */
  private async otherOwnDevices(checkSession?: () => void): Promise<Invitee | undefined> {
    const thisDevice = deviceHex(this.ready().account.deviceId)
    return this.deviceInvitee(this.myAccount(), this.state.myDevices.filter((d) => d !== thisDevice), checkSession)
  }

  private async createSelfConversation(mine: string[], current: () => boolean) {
    if (!current()) return
    const thisDevice = deviceHex(this.ready().account.deviceId)
    const invitee = await this.ownInvitee(mine.filter((d) => d !== thisDevice))
    if (!invitee) return
    await this.exclusive(async () => {
      if (!current()) return
      const started = this.core!.startConversation(invitee.identities, invitee.keyPackages, randomId())
      const id = toHex(started.conversationId)
      this.state.conversations[id] = { id, peers: [], self: true, lastAt: Date.now() }
      await this.observeKeysIn(id)
      this.state.outbox.push({
        messageId: toHex(randomId()),
        conversationId: id,
        envelope: toBase64(started.welcome),
        recipients: invitee.devices,
      })
      await this.queueDeviceSync(id)
      await this.persist()
    })
    void this.flushOutbox()
  }

  /** Shares names and group metadata with this account's other devices. */
  private async queueDeviceSync(selfId: string) {
    const sync: DeviceSync = {
      displayName: this.account!.displayName,
      avatar: this.account!.avatar ?? null,
      names: this.state.names,
      usernames: this.state.usernames,
      blocked: this.state.blocked,
      conversations: Object.fromEntries(
        Object.values(this.state.conversations)
          .filter((c) => !c.self && !c.status && !c.request && !c.channelParentId && !awaitingChannelBinding(c))
          .map((c) => [c.id, { name: c.name, admins: c.admins }]),
      ),
    }
    const queue = (state: DeviceSync) => {
      const messageId = randomId()
      const envelope = this.core!.sendDeviceSync(
        fromHex(selfId),
        new TextEncoder().encode(JSON.stringify(state)),
        Date.now(),
        messageId,
      )
      this.acceptingMeDeletionSync.add(toHex(messageId))
      this.state.outbox.push({
        messageId: toHex(messageId),
        conversationId: selfId,
        envelope: toBase64(envelope),
        recipients: this.recipients(selfId),
      })
    }
    queue(sync)
    for (const avatars of avatarSyncChunks(this.state.avatars)) {
      queue({ names: {}, usernames: {}, conversations: {}, avatars })
    }
    await this.queueMeDeletionSync(selfId, true)
  }

  /** Applies a `DeviceSync` from another of this account's devices. */
  private async applyDeviceSync(conversationId: string, bytes: Uint8Array, senderDevice?: string) {
    if (senderDevice && !this.privateSelfContext(conversationId, senderDevice)) return
    if (senderDevice) await this.applyMeDeletionSync(conversationId, bytes, senderDevice)
    const sync = parseDeviceSync(bytes)
    const conv = this.conv(conversationId)
    if (!sync || !conv) return
    // Deferred own-device sync can update backup data without calling persist().
    this.markBackupDirty()
    conv.self = true
    conv.peers = []
    let profileChanged = false
    if (sync.displayName && this.account && sync.displayName !== this.account.displayName) {
      this.account.displayName = sync.displayName
      profileChanged = true
      await this.store.putJson('account', this.account)
    }
    // Older linked devices omitted `avatar`; only null explicitly removes it.
    if (this.account && sync.avatar !== undefined && (sync.avatar ?? undefined) !== this.account.avatar) {
      this.account.avatar = sync.avatar ?? undefined
      profileChanged = true
      await this.store.putJson('account', this.account)
      this.emit({ type: 'avatar', account: this.myAccount() })
    }
    if (profileChanged) this.noteProfileChanged()
    for (const [account, avatar] of Object.entries(sync.avatars ?? {})) {
      if (avatar !== this.state.avatars[account]) {
        this.state.avatars[account] = avatar
        this.emit({ type: 'avatar', account })
      }
    }
    if (sync.blocked) {
      const affected = new Set([...this.state.blocked, ...sync.blocked])
      for (const conv of Object.values(this.state.conversations)) {
        if (conv.peers.some((peer) => affected.has(peer))) this.forgetLocality(conv.id, true)
      }
      this.state.blocked = sync.blocked
    }
    this.state.names = { ...sync.names, ...this.state.names }
    this.state.usernames = { ...sync.usernames, ...this.state.usernames }
    for (const [id, meta] of Object.entries(sync.conversations)) {
      const target = this.state.conversations[id]
      if (target) {
        if (target.channelParentId || awaitingChannelBinding(target)) continue
        this.applyMeta(target, meta)
        if (target.request) this.forgetLocality(id)
        target.request = undefined
      } else this.state.syncedMeta[id] = meta
    }
    for (const c of Object.values(this.state.conversations)) this.emit({ type: 'messages', conversationId: c.id })
    this.emitView()
  }

  private applyMeta(conv: Conversation, meta: { name?: string; admins?: string[] }) {
    if (conv.name === undefined && meta.name) conv.name = meta.name
    const rejoin = this.state.rejoinAccepted?.[conv.id]
    const uninitializedAdmins = conv.admins === undefined || (!conv.ordinaryGroup && conv.admins.length === 0)
    if (!rejoin?.awaitingMetadataFrom && uninitializedAdmins && meta.admins?.length) {
      conv.admins = meta.admins.filter((admin) => !conv.adminGrantRequired?.includes(admin))
    }
  }

  // ---- key packages ------------------------------------------------------------

  /**
   * Keeps enough key packages on the server for others to start chats with
   * this device: they are used up by claims, including lookups that never
   * lead to a chat, and expire after 30 days.
   */
  private async replenishKeyPackages(known?: number, currentSocket: () => boolean = () => true) {
    if (this.replenishing || !this.account || this.endingSession || this.linkActivationPending() || !currentSocket()) return
    const session = this.draftSession()
    const sameSession = () => !this.endingSession &&
      session.epoch === this.draftEpoch && session.accountId === this.account?.accountId
    const current = () => currentSocket() && sameSession()
    this.replenishing = true
    try {
      const token = this.account.token
      const available = known ?? (await api.keyCount(token)).available
      if (!current() || !Number.isSafeInteger(available) || available < 0) return
      const count = keyPackagesToUpload(available)
      if (count > 0) {
        const packages = await this.exclusive(async () => {
          if (!current()) return []
          const fresh = this.core!.keyPackages(count) as Uint8Array[]
          // Their private keys must be stored before anyone can use them.
          await this.persist()
          return fresh
        })
        if (!current() || packages.length === 0) return
        await api.uploadKeyPackages(token, packages.map(toBase64))
      }
      if (!current() || !this.state.alerts.some(({ id }) => id === LINK_KEY_SETUP_ALERT)) return
      await this.exclusive(async () => {
        if (!current() || !this.state.alerts.some(({ id }) => id === LINK_KEY_SETUP_ALERT)) return
        // Keep the warning visible and eligible for the next retry until the save commits.
        await this.persist({ write: { kind: 'omitAlert', id: LINK_KEY_SETUP_ALERT } })
        if (!sameSession()) return
        this.state.alerts = this.state.alerts.filter(({ id }) => id !== LINK_KEY_SETUP_ALERT)
        this.emitView()
      })
    } catch (e) {
      console.warn('key package top-up failed', e)
    } finally {
      this.replenishing = false
    }
  }

  // ---- receipts (FR-MSG-5) -------------------------------------------------

  /** Marks received messages seen; sends read receipts if enabled. */
  async markRead(conversationId: string) {
    const generation = this.readReceiptGeneration
    // Under the lock: the read-modify-write of the message list must not
    // interleave with a delivery appending to it.
    const changed = await this.exclusive(async () => {
      const conv = this.conv(conversationId)
      if (!conv) return false
      const list = await this.stored(conversationId)
      const unseen = list.filter((m) => m.status === 'received' && !m.seen && m.kind !== 'notice')
      if (unseen.length === 0 && !conv.unread) return false
      for (const m of unseen) m.seen = true
      await this.putBackupHistory(conversationId, list)
      conv.unread = 0
      await this.persist()
      if (!conv.request && this.state.readReceipts && generation === this.readReceiptGeneration) {
        for (const m of unseen) this.queueReceipt(conversationId, 'read', m.id)
      }
      return true
    })
    if (changed) this.emitView()
  }

  async setMedia(media: MediaSettings) {
    await this.exclusive(async () => {
      this.state.media = { ...DEFAULT_MEDIA, ...media }
      await this.persist()
    })
    this.emitView()
  }

  async setReadReceipts(on: boolean) {
    if (!on) {
      // Fence copied batches immediately, even if an earlier task holds the lock.
      this.readReceiptGeneration++
      // Sealed outbox entries have already advanced the MLS ratchet.
      for (const [conversationId, entry] of this.receipts) {
        entry.read = []
        if (entry.delivered.length === 0) this.receipts.delete(conversationId)
      }
      if (this.receipts.size === 0) {
        clearTimeout(this.receiptTimer)
        this.receiptTimer = undefined
      }
    }
    await this.exclusive(async () => {
      this.state.readReceipts = on
      await this.persist()
    })
    this.emitView()
  }

  /** Turns opt-in call statistics on or off (ADR-0032); off forgets what was counted. */
  async setCallStats(on: boolean) {
    await this.exclusive(async () => {
      this.state.callStats = on ? { since: Date.now(), direct: emptyTally(), group: emptyTally() } : undefined
      await this.persist()
    })
    this.emitView()
  }

  /** Counts a call that got as far as connecting (only with statistics on). */
  async recordCall(kind: 'direct' | 'group', connected: boolean, setupMs?: number) {
    const stats = this.state.callStats
    if (!stats) return
    await this.exclusive(async () => {
      const tally = stats[kind]
      if (connected) tally.connected++
      else tally.failed++
      if (connected && setupMs !== undefined && tally.setup_seconds.length < 100) {
        tally.setup_seconds.push(Math.min(120, Math.max(0, Math.round(setupMs / 100) / 10)))
      }
      await this.persist()
    })
    void this.reportCallStats()
  }

  /** Sends yesterday's tallies, unauthenticated, at most once a day. */
  private async reportCallStats() {
    const stats = this.state.callStats
    if (!stats || Date.now() - stats.since < STATS_EVERY_MS || this.connection !== 'online') return
    const counted = (t: CallTally) => t.connected + t.failed > 0
    if (counted(stats.direct) || counted(stats.group)) {
      try {
        await api.callStats({ direct: stats.direct, group: stats.group })
      } catch (e) {
        console.warn('sending call statistics failed', e)
        return
      }
    }
    await this.exclusive(async () => {
      if (this.state.callStats) this.state.callStats = { since: Date.now(), direct: emptyTally(), group: emptyTally() }
      await this.persist()
    })
  }

  async setRelayCalls(on: boolean) {
    await this.exclusive(async () => {
      this.state.relayCalls = on
      await this.persist()
    })
    this.emitView()
  }

  /** Batches receipts briefly so a burst of messages costs one envelope. */
  private queueReceipt(conversationId: string, kind: 'delivered' | 'read', messageId: string) {
    const entry = this.receipts.get(conversationId) ?? { delivered: [], read: [] }
    entry[kind].push(messageId)
    this.receipts.set(conversationId, entry)
    clearTimeout(this.receiptTimer)
    this.receiptTimer = setTimeout(() => void this.sendReceipts(), 300)
  }

  private async sendReceipts() {
    const generation = this.readReceiptGeneration
    const batch = [...this.receipts]
    this.receipts.clear()
    await this.exclusive(async () => {
      for (const [conversationId, { delivered, read }] of batch) {
        const conv = this.state.conversations[conversationId]
        if (!conv || conv.status || awaitingChannelBinding(conv) || (conv.channelParentId && !this.restrictedChannelReady(conv))) continue
        const recipients = this.recipients(conversationId)
        if (recipients.length === 0) continue
        for (const [isRead, ids] of [
          [false, delivered],
          [true, read],
        ] as const) {
          if (ids.length === 0 || (isRead && (!this.state.readReceipts || generation !== this.readReceiptGeneration))) continue
          const messageId = randomId()
          const envelope = this.core!.sendReceipt(
            fromHex(conversationId),
            isRead,
            ids.map(fromHex),
            Date.now(),
            messageId,
          )
          this.state.outbox.push({
            messageId: toHex(messageId),
            conversationId,
            envelope: toBase64(envelope),
            recipients,
            silent: true,
          })
        }
      }
      await this.persist()
    })
    void this.flushOutbox()
  }

  /** Updates our messages with receipts from `account`. */
  private async applyReceipts(conversationId: string, account: string, read: boolean, flat: Uint8Array) {
    const ids = new Set(splitIds(flat, toHex))
    const peers = this.state.conversations[conversationId]?.peers ?? []
    const list = await this.stored(conversationId)
    let changed = false
    for (const m of list) {
      if (m.from === 'me' && ids.has(m.id)) {
        applyReceipt(m, account, read, peers)
        changed = true
      }
    }
    if (!changed) return
    await this.putBackupHistory(conversationId, list)
    this.emit({ type: 'messages', conversationId })
  }

  // ---- blocking and reporting (FR-ID-8) --------------------------------------

  async block(account: string) {
    await this.setBlocked([...new Set([...this.state.blocked, account])])
  }

  async unblock(account: string) {
    await this.setBlocked(this.state.blocked.filter((a) => a !== account))
  }

  blockedContacts() {
    return this.state.blocked.map((account) => ({ account, name: this.nameOf(account) }))
  }

  /** Sends a report; the server sees only the messages included here. */
  async report(
    conversationId: string,
    account: string,
    reason: 'spam' | 'harassment' | 'other',
    includeMessages: boolean,
  ) {
    const recent = includeMessages
      ? (await this.stored(conversationId))
          .filter((m) => m.from === account && m.kind !== 'notice')
          .slice(-10)
          .map((m) => ({ text: m.text, sent_at_ms: m.sentAt }))
      : []
    await api.report(this.ready().account.token, { account_id: account, reason, messages: recent })
  }

  private async setBlocked(blocked: string[]) {
    await this.exclusive(async () => {
      const changed = new Set([...this.state.blocked, ...blocked])
      for (const conv of Object.values(this.state.conversations)) {
        if (conv.peers.some((peer) => changed.has(peer))) this.forgetLocality(conv.id, true)
      }
      this.state.blocked = blocked
      const self = Object.values(this.state.conversations).find((c) => c.self && !c.status)
      if (self) await this.queueDeviceSync(self.id)
      await this.persist()
    })
    this.emitView()
    void this.flushOutbox()
  }

  /**
   * A 1:1 chat with someone blocked that never had a message: typically
   * one they started after being blocked, so it stays out of the list.
   */
  private isBlockedChat(c: Conversation): boolean {
    if (c.request && c.peers.some((p) => this.state.blocked.includes(p))) return true
    return c.name === undefined && c.peers.length === 1 && this.state.blocked.includes(c.peers[0]) && !c.lastText
  }

  /** Moves a message request into the conversation list (FR-SAF-3). */
  async acceptRequest(conversationId: string) {
    const conv = this.group(conversationId)
    await this.exclusive(async () => {
      conv.request = undefined
      this.forgetLocality(conversationId)
      await this.persist()
    })
    // Receipts were held while it was a request.
    for (const m of await this.stored(conversationId)) {
      if (m.status === 'received') this.queueReceipt(conversationId, 'delivered', m.id)
    }
    this.emitView()
    void this.flushOutbox()
  }

  /**
   * Whether this user has a connection to `account`: looked them up, or
   * shares an accepted conversation with them.
   */
  private isKnown(account: string, except: string): boolean {
    if (account === this.myAccount() || this.state.usernames[account]) return true
    return Object.values(this.state.conversations).some(
      (c) => c.id !== except && !c.request && !c.self && !awaitingChannelBinding(c) && c.peers.includes(account),
    )
  }

  // ---- safety numbers (ADR-0020) ---------------------------------------------

  /** The safety number with `account`, from the keys in a shared conversation. */
  safetyNumber(conversationId: string, account: string): SafetyNumber {
    const { mine, theirs } = this.keysIn(conversationId, account)
    if (theirs.length === 0) throw new Error('They are not in this conversation')
    const digits = safetyNumber(fromHex(this.myAccount()), mine.map(fromHex), fromHex(account), theirs.map(fromHex))
    const qr = encodeQr(verifyText(digits))
    const result = { digits, qrSize: qr.size, qrModules: Array.from(qr.modules) }
    qr.free()
    return result
  }

  /** Marks the contact verified with the keys their safety number covers. */
  async markVerified(conversationId: string, account: string) {
    const { theirs } = this.keysIn(conversationId, account)
    if (theirs.length === 0) throw new Error('They are not in this conversation')
    await this.exclusive(async () => {
      this.state.verified[account] = [...theirs].sort()
      await this.persist()
    })
    this.emitView()
  }

  /** Verifies by their scanned QR code; throws if it doesn't match. */
  async verifyScanned(conversationId: string, account: string, scanned: string) {
    if (!scannedMatches(scanned, this.safetyNumber(conversationId, account).digits)) {
      throw new Error("The codes don't match. Compare the numbers, and don't mark them verified.")
    }
    await this.markVerified(conversationId, account)
  }

  async dismissAlert(id: string) {
    // This warning can clear only after key availability is confirmed and saved.
    if (id === LINK_KEY_SETUP_ALERT) return
    await this.exclusive(async () => {
      this.state.alerts = this.state.alerts.filter((a) => a.id !== id)
      await this.persist()
    })
    this.emitView()
  }

  private verificationOf(account: string) {
    return verification(this.state.verified[account], this.state.keys[account])
  }

  /** Signature keys (hex) of this account's and `account`'s members in a group. */
  private keysIn(conversationId: string, account: string): { mine: string[]; theirs: string[] } {
    const me = this.myAccount()
    const mine: string[] = []
    const theirs: string[] = []
    for (const [identity, key] of this.core!.memberKeys(fromHex(conversationId)) as Uint8Array[][]) {
      const owner = splitIdentity(identity).account
      if (owner === me) mine.push(toHex(key))
      else if (owner === account) theirs.push(toHex(key))
    }
    return { mine, theirs }
  }

  /**
   * Records the device keys in a group's current roster and warns about
   * keys never seen before for a known account (FR-ID-6).
   */
  private async observeKeysIn(conversationId: string) {
    const me = this.myAccount()
    const byAccount = new Map<string, { keys: string[]; devices: Map<string, string> }>()
    for (const [identity, key] of this.core!.memberKeys(fromHex(conversationId)) as Uint8Array[][]) {
      const { account, device } = splitIdentity(identity)
      const entry = byAccount.get(account) ?? { keys: [] as string[], devices: new Map<string, string>() }
      entry.keys.push(toHex(key))
      entry.devices.set(toHex(key), toHex(device))
      byAccount.set(account, entry)
    }
    for (const [account, { keys, devices }] of byAccount) {
      const added = observeKeys(this.state.keys, account, keys)
      if (added.length === 0) continue
      if (account === me) {
        const expected = () => added.every((k) => this.state.expectedOwn.includes(devices.get(k) ?? ''))
        // The device being approved here can join our groups (member device
        // sync) before the approval loop hears its id: ask now.
        if (!expected() && this.approving) await this.expectLinkedDevice(this.approving).catch(() => false)
        if (expected()) continue
        this.state.alerts.push({
          id: toHex(randomId()),
          text: `A new device was added to your account on ${new Date().toLocaleDateString()}. If this wasn't you, remove it in Linked devices.`,
        })
        this.emitView()
        continue
      }
      const text = `${this.nameOf(account)}'s safety number changed: a device was added.`
      for (const c of Object.values(this.state.conversations)) {
        if (!c.self && c.peers.includes(account)) {
          await this.appendMessage(c.id, {
            id: toHex(randomId()),
            from: '',
            kind: 'notice',
            text,
            sentAt: Date.now(),
            status: 'received',
          })
        }
      }
    }
  }

  // ---- conversations -------------------------------------------------------

  async startChat(name: string): Promise<string> {
    const { account, core } = this.ready()
    const epoch = this.draftEpoch
    const check = () => this.checkAccountSession(account, core, epoch)
    check()
    const username = name.trim().toLowerCase()
    if (username === account.username) throw new Error("You can't start a chat with yourself")
    const found = await api.lookup(account.token, username)
    check()
    const peer = found.account_id.replaceAll('-', '').toLowerCase()
    if (peer === account.accountId.replaceAll('-', '').toLowerCase()) throw new Error("You can't start a chat with yourself")
    const pending = this.startingDirectChats.get(peer)
    if (pending?.account === account && pending.core === core && pending.epoch === epoch) {
      const id = await pending.promise
      check()
      return id
    }
    const promise = this.findOrCreateDirectChat(account, core, username, peer, found.device_ids, check)
    const start = { account, core, epoch, promise }
    this.startingDirectChats.set(peer, start)
    try {
      const id = await promise
      check()
      return id
    } finally {
      if (this.startingDirectChats.get(peer) === start) this.startingDirectChats.delete(peer)
    }
  }

  private activeDirectChat(core: CoreClient, peer: string): Conversation | undefined {
    return Object.values(this.state.conversations).find((c) => {
      if (c.self || c.status || c.channelParentId || awaitingChannelBinding(c) || isGroupView(c) ||
          c.peers.length !== 1 || c.peers[0] !== peer) return false
      try { return core.isActive(fromHex(c.id)) } catch { return false }
    })
  }

  private async findOrCreateDirectChat(account: Account, core: CoreClient, username: string, peer: string, peerDevices: string[], check: () => void): Promise<string> {
    // Incoming delivery can put its Welcome in memory before the durable write.
    const existing = await this.exclusive(async () => {
      check()
      return this.activeDirectChat(core, peer)
    })
    check()
    if (existing) return existing.id

    const invitation = await (async () => {
      const claimed = await api.claim(account.token, peerDevices)
      check()
      const devices = Object.keys(claimed.key_packages)
      if (devices.length === 0) throw new Error('This contact has no keys available right now; try again later')
      return { claimed, devices, own: await this.otherOwnDevices(check) }
    })().then((keys) => ({ keys } as const), (error: unknown) => ({ error } as const))
    check()

    const { id, created } = await this.exclusive(async () => {
      check()
      // A received invitation can establish this conversation even if the claims failed.
      const existing = this.activeDirectChat(core, peer)
      if (existing) return { id: existing.id, created: false }
      if ('error' in invitation) throw invitation.error
      const { claimed, devices, own } = invitation.keys
      const identities = [
        ...devices.map((d) => makeIdentity(peer, deviceHex(d))),
        ...(own?.identities ?? []),
      ]
      const keyPackages = [
        ...devices.map((d) => fromBase64(claimed.key_packages[d])),
        ...(own?.keyPackages ?? []),
      ]
      // The peer's packages are checked here; our own devices were checked
      // when they were claimed (audit H1).
      this.checkIdentities(identities.slice(0, devices.length), keyPackages.slice(0, devices.length))
      const started = core.startConversation(identities, keyPackages, randomId())
      const id = toHex(started.conversationId)
      this.acceptingDirectChats.add(id)
      this.state.usernames[peer] = username
      this.state.conversations[id] = { id, peers: [peer], lastAt: Date.now() }
      try {
        await this.observeKeysIn(id)
        check()
        const welcomeId = randomId()
        this.state.outbox.push({
          messageId: toHex(welcomeId),
          conversationId: id,
          envelope: toBase64(started.welcome),
          recipients: [...devices.map(deviceHex), ...(own?.devices ?? [])],
        })
        this.queueProfile(id)
        await this.persist()
      } catch (error) {
        // The MLS group exists in memory. Do not reuse it or transport its
        // Welcome unless the snapshot and outbox were durably saved together.
        // Sign-out instead clears this state under the same mutation lock.
        if (!this.endingSession) {
          this.deliveryFenced = true
          try { this.ws?.close() } catch { /* Preserve the original failure. */ }
        }
        throw error
      }
      this.acceptingDirectChats.delete(id)
      return { id, created: true }
    })
    check()
    if (created) {
      this.emitView()
      void this.flushOutbox()
    }
    return id
  }

  /** Creates a group with everyone at once (no other member can race us). */
  async createGroup(name: string, usernames: string[], accountIds: string[] = []): Promise<string> {
    const { account, core } = this.ready()
    const epoch = this.draftEpoch
    const check = () => this.checkGroupSelection(account, core, epoch, accountIds)
    const groupName = name.trim().slice(0, 64)
    if (!groupName) throw new Error('Give the group a name')
    check()
    const invitees = await this.resolve(usernames, accountIds, check, [], MAX_GROUP_MEMBERS - 1)
    if (invitees.length === 0) throw new Error('Add at least one other person')
    const own = await this.otherOwnDevices()
    const everyone = own ? [...invitees, own] : invitees

    const id = await this.exclusive(async () => {
      check()
      const started = core.startConversation(
        everyone.flatMap((i) => i.identities),
        everyone.flatMap((i) => i.keyPackages),
        randomId(),
      )
      const id = toHex(started.conversationId)
      for (const i of invitees) if (i.username) this.state.usernames[i.account] = i.username
      const admins = [this.myAccount()]
      this.state.conversations[id] = {
        id,
        peers: invitees.map((i) => i.account),
        name: groupName,
        admins,
        lastAt: Date.now(),
      }
      await this.observeKeysIn(id)
      this.state.outbox.push({
        messageId: toHex(randomId()),
        conversationId: id,
        envelope: toBase64(started.welcome),
        recipients: everyone.flatMap((i) => i.devices),
      })
      this.queueGroupInfo(id, groupName, admins)
      this.queueProfile(id)
      await this.persist()
      return id
    })
    this.emitView()
    void this.flushOutbox()
    return id
  }

  private restrictedRoster(id: string) {
    try { return this.core?.isActive(fromHex(id)) ? authenticatedChannelRoster(this.core.members(fromHex(id)) as Uint8Array[]) : undefined }
    catch { return undefined }
  }

  private restrictedParent(id: string): Conversation | undefined {
    const parent = this.conv(id)
    if (!parent || parent.self || parent.status || parent.request || parent.channelParentId || awaitingChannelBinding(parent) || !isGroupView(parent) ||
        this.state.pendingCommit?.conversationId === id || !this.restrictedRoster(id) ||
        this.core!.hasPendingProposals(fromHex(id))) return undefined
    return parent
  }

  private restrictedChannelAdmin(id: string): Conversation | undefined {
    if (!this.options.restrictedChannels || this.deliveryFenced || this.endingSession || !this.hasAppliedSocketBacklog() || !this.account) return undefined
    const parent = this.restrictedParent(id)
    return parent?.admins?.includes(this.myAccount()) ? parent : undefined
  }

  private restrictedChannelMembership(channel: Conversation, sending = true) {
    if (!this.options.restrictedChannels || !channel.channelParentId || awaitingChannelBinding(channel) || channel.channelSetupFailed || channel.status || channel.request || this.endingSession || this.deliveryFenced ||
        (sending && (!this.hasAppliedSocketBacklog() || this.pendingRestrictedChannels.has(channel.id) || this.settlingRestrictedChannels.has(channel.id))) ||
        this.state.pendingCommit?.conversationId === channel.id ||
        !this.restrictedParent(channel.channelParentId)) return undefined
    const parent = this.restrictedRoster(channel.channelParentId)
    const roster = this.restrictedRoster(channel.id)
    if (!parent || !roster || this.core!.hasPendingProposals(fromHex(channel.id))) return undefined
    const self = toHex(this.core!.identity())
    if (!roster.some(({ account, device }) => account + device === self) ||
        revokedRestrictedChannelDevices(parent, roster, channel.channelRevokedDevices).length !== 0) return undefined
    return { parent, roster }
  }

  private restrictedChannelReady(channel: Conversation, sending = true): boolean {
    const membership = this.restrictedChannelMembership(channel, sending)
    return !!membership && matchesRestrictedChannelRoster(membership.parent,
      [...new Set(membership.roster.map(({ account }) => account))], membership.roster)
  }

  private initialRestrictedWelcomeReady(channel: Conversation, item: Outgoing): boolean {
    if (item.restrictedChannelSetup !== 'welcome' || !channel.channelParentId ||
        this.restrictedDeliveries.has(channel.channelParentId) || this.restrictedDeliveries.has(channel.id)) return false
    const membership = this.restrictedChannelMembership(channel)
    if (!membership) return false
    const originalLeaves = membership.roster.map(({ device }) => device)
      .filter((device) => device !== deviceHex(this.account!.deviceId)).sort()
    return originalLeaves.length > 0 && originalLeaves.join(',') === [...item.recipients].sort().join(',')
  }

  private restrictedChannelRecoveryDevices(channel: Conversation) {
    if (this.state.pendingCommit || !channel.channelMarked || !channel.channelParentId || !this.restrictedChannelAdmin(channel.channelParentId) ||
        this.state.outbox.some((item) => item.conversationId === channel.id && item.restrictedChannelSetup === 'welcome')) return []
    const membership = this.restrictedChannelMembership(channel)
    return membership ? missingRestrictedChannelDevices(membership.parent, membership.roster) : []
  }

  /** Drop ciphertext created before an observed revocation. Never retarget it. Under the lock. */
  private async cancelRestrictedOutbox(channel: Conversation) {
    const stale = this.state.outbox.filter((item) => item.conversationId === channel.id)
    if (!stale.length) return
    this.state.outbox = this.state.outbox.filter((item) => item.conversationId !== channel.id)
    for (const item of stale) {
      if (item.restrictedChannelSetup === 'binding') channel.channelNeedsBinding = true
      if (item.restrictedChannelSetup === 'welcome') this.failRestrictedChannelSetup(channel, item.messageId)
      await this.setStatus(channel.id, item.messageId, 'failed', 'Channel membership changed. Send again after it synchronizes.')
    }
  }

  private failRestrictedChannelSetup(channel: Conversation, messageId: string) {
    channel.channelSetupFailed = true
    this.state.alerts.push({ id: messageId, text: 'Could not complete private channel setup. Create a new channel.' })
  }

  private retryRestrictedBinding(channel: Conversation): boolean {
    if (!channel.channelNeedsBinding || !channel.name || !channel.channelParentId || !this.recipients(channel.id).length ||
        !this.restrictedChannelReady(channel, false) || !this.restrictedParent(channel.channelParentId)?.admins?.includes(this.myAccount())) return false
    this.queueRestrictedChannelInfo(channel)
    return true
  }

  /** Keep observed revocations across parent rejoin and worker restart. Under the lock, before persist. */
  private async rememberRestrictedRevocations(conversationId: string, removedHere = false) {
    const parent = this.restrictedRoster(conversationId)
    if (!parent && !removedHere) return
    const self = toHex(this.core!.identity())
    for (const channel of Object.values(this.state.conversations)) {
      if (channel.channelParentId !== conversationId || channel.status) continue
      const child = this.restrictedRoster(channel.id)
      if (!child) continue
      const revoked = parent
        ? revokedRestrictedChannelDevices(parent, child, channel.channelRevokedDevices).map(({ device }) => device)
        : [...new Set([...(channel.channelRevokedDevices ?? []), ...child.filter(({ account, device }) => account + device === self).map(({ device }) => device)])]
      if (!revoked.length) continue
      channel.channelRevokedDevices = revoked
      await this.cancelRestrictedOutbox(channel)
    }
  }

  /** A surviving channel device can subtract ineligible leaves without involving a parent-only admin. */
  private async repairRestrictedChannels() {
    if (!this.options.restrictedChannels || this.restrictedRepairRunning || !this.hasAppliedSocketBacklog()) return
    const session = this.draftSession()
    const socket = this.ws
    this.restrictedRepairRunning = true
    try {
      await this.exclusive(async () => {
        this.assertReactionSession(session)
        if (socket && this.ws === socket) await this.resumeRestrictedRepair(socket)
        for (const channel of Object.values(this.state.conversations)) {
          if (this.ws !== socket || !this.hasAppliedSocketBacklog() || this.state.pendingCommit || this.deliveryFenced || this.endingSession) return
          if (!channel.channelParentId || awaitingChannelBinding(channel) || channel.channelSetupFailed || channel.status || channel.request || this.pendingRestrictedChannels.has(channel.id) ||
              !this.restrictedParent(channel.channelParentId) || this.core!.hasPendingProposals(fromHex(channel.id))) continue
          const parent = this.restrictedRoster(channel.channelParentId)
          const child = this.restrictedRoster(channel.id)
          if (!parent || !child) continue
          const self = toHex(this.core!.identity())
          const stale = revokedRestrictedChannelDevices(parent, child, channel.channelRevokedDevices)
          const gone = new Set(stale.map(({ device }) => device))
          const retained = child.filter(({ device }) => !gone.has(device))
          if (!stale.length) {
            if (this.retryRestrictedBinding(channel)) await this.persistRestrictedMembership()
            continue
          }
          if (!retained.some(({ account, device }) => account + device === self)) continue
          await this.cancelRestrictedOutbox(channel)
          if (channel.channelSetupFailed) { await this.persistRestrictedMembership(); continue }
          this.assertReactionSession(session)
          if (this.ws !== socket || !this.hasAppliedSocketBacklog() || this.deliveryFenced) return
          const messageId = randomId()
          const staged = this.core!.removeMembers(fromHex(channel.id), stale.map(({ account, device }) => makeIdentity(account, device)), messageId)
          const repairReceipt = { messageId: toHex(messageId), envelope: toBase64(staged.commit), removed: [...gone].sort() }
          const result = await this.sendCommit({ conversationId: channel.id, commitHash: toBase64(staged.commitHash), repairReceipt }, staged.commit,
            this.memberDevices(channel.id), undefined, retained.map(({ device }) => device))
          if (result === 'lost') return
        }
      })
    } catch (error) {
      console.warn('repairing private channel membership failed', error)
    } finally {
      this.restrictedRepairRunning = false
    }
    void this.flushOutbox()
  }

  /** Retry only the same staged subtraction, once per socket, after backlog catch-up. */
  private async resumeRestrictedRepair(socket: WebSocket) {
    const pending = this.state.pendingCommit
    const receipt = pending?.repairReceipt
    if (!receipt || socket.readyState !== WebSocket.OPEN || !this.hasAppliedSocketBacklog() || this.deliveryFenced || this.endingSession ||
        (this.restrictedRepairAttempt?.socket === socket && this.restrictedRepairAttempt.messageId === receipt.messageId)) return
    const channel = this.conv(pending.conversationId)
    if (!channel?.channelParentId || channel.status || channel.request || !this.restrictedParent(channel.channelParentId)) return
    const parent = this.restrictedRoster(channel.channelParentId)
    const child = this.restrictedRoster(channel.id)
    if (!parent || !child || this.core!.hasPendingProposals(fromHex(channel.id))) return
    const stale = revokedRestrictedChannelDevices(parent, child, channel.channelRevokedDevices).map(({ device }) => device).sort()
    const retained = child.map(({ device }) => device).filter((device) => !stale.includes(device))
    if (stale.join() !== receipt.removed.join() || !retained.includes(deviceHex(this.account!.deviceId))) return
    this.restrictedRepairAttempt = { socket, messageId: receipt.messageId }
    const reply = await this.request((id) => encodeSend(id, fromBase64(receipt.envelope), this.memberDevices(channel.id).map(fromHex), true, retained.map(fromHex)))
    if (reply?.kind === 'send_result' && reply.accepted) await this.finishCommit(pending)
    // A conflict can also mean the original won. Keep the pending commit until
    // an ordered receipt, an authenticated competing commit, or its hash settles it.
  }

  private async persistRestrictedMembership() {
    try { await this.persist() } catch (error) {
      this.deliveryFenced = true
      try { this.ws?.close() } catch { /* Preserve the write failure. */ }
      throw error
    }
  }

  private restrictedChannelSummary(conv: Conversation) {
    if (!this.options.restrictedChannels) return {}
    if (!conv.channelParentId) return { canCreateRestrictedChannel: !!this.restrictedChannelAdmin(conv.id) }
    const ready = this.restrictedChannelReady(conv)
    const canManage = ready && !!this.restrictedChannelAdmin(conv.channelParentId)
    return { channelParentId: conv.channelParentId, channelSendPaused: !ready,
      canRenameRestrictedChannel: canManage, canInviteToRestrictedChannel: canManage && !!conv.channelMarked,
      canAddRestrictedChannelDevices: this.restrictedChannelRecoveryDevices(conv).length > 0 }
  }

  /** The parent is read locally. Its members do not receive the child ID or name. */
  async createRestrictedChannel(parentId: string, name: string, usernames: string[]): Promise<string> {
    const session = this.draftSession()
    const channelName = name.trim()
    if (!channelName || new TextEncoder().encode(channelName).length > 512) throw new Error('Give the channel a name of at most 512 UTF-8 bytes')
    const id = await this.exclusive(async () => {
      this.assertReactionSession(session)
      const parent = this.restrictedChannelAdmin(parentId)
      if (!parent) throw new Error('You cannot create channels in this group')
      const invitees = await this.resolveRestrictedInvitees(parentId, usernames, undefined, true)
      this.assertReactionSession(session)
      if (this.restrictedChannelAdmin(parentId) !== parent) throw new Error('Group membership changed')
      const { core } = this.ready()
      const welcomeId = randomId()
      const started = core.startRestrictedConversation(invitees.flatMap((i) => i.identities), invitees.flatMap((i) => i.keyPackages), welcomeId)
      const id = toHex(started.conversationId)
      this.pendingRestrictedChannels.add(id)
      this.state.conversations[id] = { id, channelParentId: parentId, channelMarked: true, name: channelName, peers: this.peersOf(id), admins: [this.myAccount()], lastAt: Date.now() }
      for (const invitee of invitees) if (invitee.username) this.state.usernames[invitee.account] = invitee.username
      this.state.outbox.push({ messageId: toHex(welcomeId), conversationId: id, envelope: toBase64(started.welcome), recipients: invitees.flatMap((i) => i.devices), silent: true, restrictedChannelSetup: 'welcome' })
      this.queueRestrictedChannelInfo(this.state.conversations[id])
      try { await this.persist() } catch (error) {
        this.deliveryFenced = true
        try { this.ws?.close() } catch { /* Preserve the write failure. */ }
        throw error
      }
      this.pendingRestrictedChannels.delete(id)
      return id
    })
    this.emitView()
    void this.flushOutbox()
    return id
  }

  async inviteToRestrictedChannel(channelId: string, usernames: string[]): Promise<void> {
    const session = this.draftSession()
    const plan = await this.exclusive(async () => {
      this.assertReactionSession(session)
      const channel = this.conv(channelId)
      if (this.state.pendingCommit || !channel?.channelParentId || !this.restrictedChannelAdmin(channel.channelParentId) || !this.restrictedChannelReady(channel)) {
        throw new Error('Channel membership is unavailable')
      }
      if (!channel.channelMarked) throw new Error('Create a new private channel to invite more devices')
      await this.flushOutbox(true)
      this.assertReactionSession(session)
      if (this.state.outbox.some(({ conversationId }) => conversationId === channelId)) throw new Error('Finish sending queued channel updates first')
      return { channel, parentId: channel.channelParentId, socket: this.ws!,
        parent: channelRosterKey(this.restrictedRoster(channel.channelParentId)), child: channelRosterKey(this.restrictedRoster(channelId)),
        parentPeers: this.conv(channel.channelParentId)?.peers, childPeers: channel.peers }
    })
    const invitees = await this.resolveRestrictedInvitees(plan.parentId, usernames, channelId)
    const attempt = () => this.exclusive(async () => {
      this.assertReactionSession(session)
      // The engine replaces peer lists when applying an MLS commit, even
      // when the resulting exact roster is identical. Do not retry across it.
      if (this.ws !== plan.socket || this.state.pendingCommit || this.conv(channelId) !== plan.channel ||
          plan.childPeers !== plan.channel.peers || plan.parentPeers !== this.conv(plan.parentId)?.peers ||
          !this.restrictedChannelAdmin(plan.parentId) || !this.restrictedChannelReady(plan.channel) ||
          channelRosterKey(this.restrictedRoster(plan.parentId)) !== plan.parent || channelRosterKey(this.restrictedRoster(channelId)) !== plan.child ||
          invitees.some(({ account }) => this.state.blocked.includes(account))) throw new Error('Channel membership changed')
      if (this.state.outbox.some(({ conversationId }) => conversationId === channelId)) throw new Error('Finish sending queued channel updates first')
      const canSend = () => this.canSendRestrictedAdmission(plan.parentId, channelId, plan.socket)
      if (!canSend()) throw new RestrictedAdmissionUnsent()
      await this.commitRestrictedChannelAddition(channelId, invitees, canSend)
    })
    // Only a confirmed-unsent admission may reuse these claims. Each attempt
    // releases the lock for queued deliveries and rechecks the entire plan.
    for (let attempts = 0; ; attempts++) {
      try {
        await attempt()
        break
      } catch (error) {
        if (!(error instanceof RestrictedAdmissionUnsent)) throw error
        if (attempts >= 2) throw new Error('The channel is busy; try again after it synchronizes')
      }
    }
    this.emitView()
    void this.flushOutbox()
  }

  /** Explicitly admit eligible devices of accounts that still have a child leaf. */
  async addRestrictedChannelDevices(channelId: string): Promise<void> {
    const session = this.draftSession()
    const plan = await this.exclusive(async () => {
      this.assertReactionSession(session)
      const channel = this.conv(channelId)
      const devices = channel ? this.restrictedChannelRecoveryDevices(channel) : []
      if (!channel?.channelParentId || !devices.length) throw new Error('No eligible channel devices can be added now')
      return { channel, parentId: channel.channelParentId, socket: this.ws!, devices,
        parent: this.restrictedRoster(channel.channelParentId)!, child: this.restrictedRoster(channelId)! }
    })
    const accounts = [...new Set(plan.devices.map(({ account }) => account))]
    // Do not hold the delivery lock while the directory leases key packages.
    const invitees = await this.claimRestrictedInvitees(plan.devices, accounts.map((account) => ({ account, username: this.state.usernames[account] ?? '' })))
    await this.exclusive(async () => {
      this.assertReactionSession(session)
      const canSend = () => this.canSendRestrictedAdmission(plan.parentId, channelId, plan.socket)
      if (!canSend() || this.conv(channelId) !== plan.channel ||
          channelRosterKey(this.restrictedRoster(plan.parentId)) !== channelRosterKey(plan.parent) ||
          channelRosterKey(this.restrictedRoster(channelId)) !== channelRosterKey(plan.child) ||
          channelRosterKey(this.restrictedChannelRecoveryDevices(plan.channel)) !== channelRosterKey(plan.devices)) {
        throw new Error('Channel membership changed')
      }
      // Save the removal of old ciphertext even if no commit can be staged.
      if (this.state.outbox.some((item) => item.conversationId === channelId)) {
        try { await this.cancelRestrictedOutbox(plan.channel) } catch (error) {
          this.deliveryFenced = true
          try { this.ws?.close() } catch { /* Preserve the write failure. */ }
          throw error
        }
        await this.persistRestrictedMembership()
      }
      if (!canSend()) throw new Error('Channel membership changed')
      await this.commitRestrictedChannelAddition(channelId, invitees, canSend)
    })
    this.emitView()
    void this.flushOutbox()
  }

  private canSendRestrictedAdmission(parentId: string, channelId: string, socket: WebSocket): boolean {
    // A delivery can wait for the lock while admission staging writes state.
    return !this.restrictedDeliveries.has(parentId) && !this.restrictedDeliveries.has(channelId) &&
      this.ws === socket && socket.readyState === WebSocket.OPEN && this.hasAppliedSocketBacklog() && !this.endingSession && !this.deliveryFenced
  }

  private async commitRestrictedChannelAddition(channelId: string, invitees: Invitee[], canSend: () => boolean) {
    const { core } = this.ready()
    const existing = this.recipients(channelId)
    const added = core.addMembers(fromHex(channelId), invitees.flatMap((i) => i.identities), invitees.flatMap((i) => i.keyPackages), randomId(), randomId())
    const devices = invitees.flatMap((i) => i.devices)
    const pending: PendingCommit = { conversationId: channelId, commitHash: toBase64(added.commitHash), invitees: invitees.map(({ account, username, devices }) => ({ account, username, devices })) }
    throwUnlessAccepted(await this.sendCommit(pending, added.commit, existing, { envelope: added.welcome, recipients: devices },
      [...new Set([...this.memberDevices(channelId), ...devices])], canSend), 'adding channel members')
  }

  /** Resolve usernames, then claim keys only for exact authenticated parent devices. */
  private async resolveRestrictedInvitees(parentId: string, usernames: string[], channelId?: string, includeSelf = false): Promise<Invitee[]> {
    const { account, core } = this.ready()
    const parent = this.restrictedRoster(parentId)
    const child = channelId ? this.restrictedRoster(channelId) : []
    if (!parent || !child) throw new Error('Group membership is unavailable')
    const names = [...new Set(usernames.map((name) => name.trim()).filter(Boolean))]
    if (names.length === 0 || names.length >= MAX_GROUP_MEMBERS) throw new Error('Select members of the parent group')
    const found = await Promise.all(names.map(async (username) => ({ username, account: (await api.lookup(account.token, username)).account_id.replaceAll('-', '').toLowerCase() })))
    const self = splitIdentity(core.identity())
    if (found.some((person) => person.account === self.account || this.state.blocked.includes(person.account) || child.some((d) => d.account === person.account))) {
      throw new Error('Select other parent members who are not already in the channel')
    }
    const people = includeSelf ? [...found, { username: account.username, account: self.account }] : found
    const selected = restrictedInviteRoster(parent, people.map((person) => person.account))
    if (!selected) throw new Error('Only current parent group members can be invited')
    return this.claimRestrictedInvitees(selected.filter((d) => d.device !== toHex(self.device)), people)
  }

  private async claimRestrictedInvitees(needed: readonly ChannelDevice[], people: { account: string; username: string }[]): Promise<Invitee[]> {
    const { account } = this.ready()
    const uuid = (hex: string) => `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
    if (new Set(needed.map(({ device }) => device)).size !== needed.length) throw new Error('Invalid parent group device roster')
    const packages = new Map<string, Uint8Array>()
    for (let i = 0; i < needed.length; i += MAX_DEVICES_PER_KEY_CLAIM) {
      const batch = needed.slice(i, i + MAX_DEVICES_PER_KEY_CLAIM)
      const claimed = await api.claim(account.token, batch.map(({ device }) => uuid(device)))
      const keys = batch.map(({ device }) => {
        const encoded = claimed.key_packages[uuid(device)]
        if (!encoded) throw new Error('No key was available for a parent group device. Its keys may be unavailable, or this device may have reached its claim limit. Try again later.')
        return fromBase64(encoded)
      })
      this.checkIdentities(batch.map(({ account, device }) => makeIdentity(account, device)), keys)
      batch.forEach(({ device }, index) => packages.set(device, keys[index]))
    }
    return people.flatMap((person) => {
      const devices = needed.filter((d) => d.account === person.account).map((d) => d.device)
      if (!devices.length) return []
      const identities = devices.map((device) => makeIdentity(person.account, device))
      const keyPackages = devices.map((device) => packages.get(device)!)
      return [{ ...person, devices, identities, keyPackages }]
    })
  }

  private ordinaryRejoinGroup(conv?: Conversation): conv is Conversation {
    return !!conv && (isGroupView(conv) || !!this.state.rejoinAccepted?.[conv.id]) && !conv.self && !conv.channelParentId && !awaitingChannelBinding(conv) && !conv.request && conv.status !== 'restoring'
  }

  private rejoinCode(text: string) {
    const qr = encodeQr(text)
    try { return { qrSize: qr.size, qrModules: Array.from(qr.modules) } } finally { qr.free() }
  }

  private rejoinStillOpen(open: NonNullable<Engine['rejoinRequest']>) {
    const wall = Date.now()
    if (this.endingSession || this.rejoinRequest !== open || open.session.epoch !== this.draftEpoch ||
        open.session.accountId !== this.account?.accountId || wall < open.lastWall ||
        wall >= open.request.expires * 1000 || performance.now() >= open.monotonicExpiry) return false
    open.lastWall = wall
    return true
  }

  async beginVerifiedRejoin(group: string) {
    return this.exclusive(async () => {
      const session = this.draftSession()
      this.assertReactionSession(session)
      const conv = this.conv(group)
      const { core } = this.ready()
      if (!this.options.exclusiveStorage || !this.ordinaryRejoinGroup(conv) || (conv.status !== 'left' && conv.status !== 'removed') || !core.isRejoinSource(fromHex(group))) {
        throw new Error('This device has not verified its removal. The group stays read-only.')
      }
      const recipientKey = await rejoinHash(core.publicSigningKey())
      this.assertReactionSession(session)
      const wall = Date.now()
      const request = { group, recipient: toHex(core.identity()), nonce: toHex(crypto.getRandomValues(new Uint8Array(32))),
        recipientKey, expires: Math.floor(wall / 1000) + REJOIN_TTL_SECONDS }
      const code = this.rejoinCode(encodeRejoinRequest(request))
      this.rejoinRequest = { request, session, monotonicExpiry: performance.now() + REJOIN_TTL_SECONDS * 1000, lastWall: wall }
      return { ...code, requestId: request.nonce, expires: request.expires, device: request.recipient.slice(32) }
    })
  }

  async cancelVerifiedRejoin(group: string, requestId: string) {
    await this.exclusive(async () => {
      if (this.rejoinRequest?.request.group === group && this.rejoinRequest.request.nonce === requestId) this.rejoinRequest = undefined
    })
  }

  async confirmVerifiedRejoin(group: string, code: string) {
    const approval = await parseRejoinApproval(code)
    await this.exclusive(async () => {
      const open = this.rejoinRequest
      const from = trySplitIdentity(fromHex(approval.verifier))
      if (!open || !this.rejoinStillOpen(open) || open.request.group !== group || !sameRejoinRequest(open.request, approval) ||
          !from || from.account === this.myAccount() || this.state.blocked.includes(from.account) ||
          (open.approvalCode && open.approvalCode !== code)) throw new Error('Verification does not match a current request')
      open.approval = approval
      open.approvalCode = code
      open.storageRetry = false
      this.emitView()
      // Until approval, #310 leaves the Welcome on the relay. One explicit
      // confirmation can ask the normal connection path to receive it again.
      if (this.ws) this.ws.close()
      else this.connect()
    })
  }

  async issueVerifiedRejoin(group: string, code: string) {
    const request = parseRejoinRequest(code)
    const session = this.draftSession()
    const { core, account } = this.ready()
    const receiver = splitIdentity(fromHex(request.recipient))
    const device = toHex(receiver.device)
    const valid = () => {
      this.assertReactionSession(session)
      this.requireCommitPossible()
      const conv = this.conv(group)
      const seconds = Math.floor(Date.now() / 1000)
      if (!this.options.exclusiveStorage || !this.ordinaryRejoinGroup(conv) || conv.status || this.core !== core || request.group !== group ||
          request.expires <= seconds || request.expires > seconds + REJOIN_TTL_SECONDS + 60 ||
          receiver.account === this.myAccount() || this.state.blocked.includes(receiver.account) ||
          !core.isActive(fromHex(group)) || this.memberDevices(group).includes(device)) throw new Error('This request is no longer eligible for a verified invitation')
      // OpenMLS would otherwise consume a queued departure in the Add, while
      // the explicit relay roster below would retain the removed device.
      if (core.hasPendingProposals(fromHex(group))) throw new Error('Finish the earlier membership changes before verifying this invitation')
      return conv
    }
    valid()
    const claimed = await api.claim(account.token, [hexToUuid(device)])
    const encoded = claimed.key_packages[hexToUuid(device)]
    if (!encoded) throw new Error('This device has no available invitation keys')
    const packageBytes = fromBase64(encoded)
    if (toHex(core.keyPackageIdentity(packageBytes)) !== request.recipient ||
        await rejoinHash(core.keyPackageSigningKey(packageBytes)) !== request.recipientKey) throw new Error('The invitation key does not match the verified device')
    const packageHash = await rejoinHash(packageBytes)
    const verifier = toHex(core.identity())
    const verifierKey = await rejoinHash(core.publicSigningKey())
    const response = await this.exclusive(async () => {
      valid()
      await this.flushOutbox(true)
      valid()
      const id = fromHex(group)
      const commitId = randomId(), welcomeId = randomId()
      const existing = this.memberDevices(group)
      if (!existing.includes(deviceHex(account.deviceId))) throw new Error('This device is not a current group member')
      const added = core.addMembers(id, [fromHex(request.recipient)], [packageBytes], commitId, welcomeId)
      const pending: PendingCommit = { conversationId: group, commitHash: toBase64(added.commitHash), verifiedRejoin: true,
        invitees: [{ account: receiver.account, username: '', devices: [device] }] }
      const socket = this.ws
      const outcome = await this.sendCommit(pending, added.commit, this.recipients(group), { envelope: added.welcome, recipients: [device] }, [...existing, device])
      throwUnlessAccepted(outcome, 'verifying the invitation')
      this.assertReactionSession(session)
      if (socket !== this.ws || this.core !== core || Date.now() >= request.expires * 1000 ||
          !core.isActive(id) || !(core.members(id) as Uint8Array[]).some((identity) => toHex(identity) === request.recipient)) {
        throw new Error('The invitation could not be verified on this connection')
      }
      const approval = await encodeRejoinApproval({ ...request, verifier, verifierKey, keyPackage: packageHash,
        epoch: core.membershipEpoch(id), commitId: toHex(commitId), commit: await rejoinHash(added.commit),
        welcomeId: toHex(welcomeId), welcome: await rejoinHash(added.welcome) })
      this.assertReactionSession(session)
      if (socket !== this.ws || socket?.readyState !== WebSocket.OPEN || this.core !== core || Date.now() >= request.expires * 1000) throw new Error('The verification connection changed')
      return { ...this.rejoinCode(approval), expires: request.expires, device: deviceHex(account.deviceId) }
    })
    void this.flushOutbox()
    return response
  }

  /**
   * Adds people to an existing conversation. The commit must be accepted by
   * the server before it is applied locally, so this needs a connection.
   */
  async addMembers(conversationId: string, usernames: string[], accountIds: string[] = []) {
    const { account, core } = this.ready()
    const epoch = this.draftEpoch
    const conv = this.conv(conversationId)
    if (!conv || conv.status || conv.self) throw new Error('Unknown or inactive conversation')
    if (conv.channelParentId || awaitingChannelBinding(conv)) throw new Error('Use the private channel invite control')
    const members = core.members(fromHex(conversationId)) as Uint8Array[]
    const identities = members.map(splitIdentity)
    if (!identities.some((m) => m.account === deviceHex(account.accountId) && toHex(m.device) === deviceHex(account.deviceId)) ||
      (identities.every((m) => m.account === deviceHex(account.accountId)) &&
        (conv.name === undefined || !conv.admins?.length))) {
      throw new Error('Cannot add people to a private device conversation')
    }
    const roster = members.map(toHex)
    const rosterAccounts = [...new Set(identities.map((identity) => identity.account))]
    const peers = [...conv.peers]
    const check = () => {
      this.checkGroupSelection(account, core, epoch, accountIds)
      if (conv.channelParentId || awaitingChannelBinding(conv)) throw new Error('Use the private channel invite control')
      if (this.conv(conversationId) !== conv || conv.status || conv.self || JSON.stringify(conv.peers) !== JSON.stringify(peers) ||
        JSON.stringify((core.members(fromHex(conversationId)) as Uint8Array[]).map(toHex)) !== JSON.stringify(roster)) {
        throw new Error('Conversation membership changed; try again')
      }
      if (this.connection !== 'online') throw new Error('You need to be online to add people')
      if (this.state.pendingCommit) throw new Error('Still finishing an earlier group change; try again shortly')
    }
    check()
    const invitees = await this.resolve(usernames, accountIds, check, rosterAccounts, MAX_GROUP_MEMBERS - rosterAccounts.length)
    if (invitees.length === 0) throw new Error('Everyone listed is already in this conversation')

    await this.exclusive(async () => {
      check()
      // Queued messages were encrypted for the current epoch: send them first.
      await this.flushOutbox(true)
      check()
      const existing = this.recipients(conversationId)
      const added = core.addMembers(
        fromHex(conversationId),
        invitees.flatMap((i) => i.identities),
        invitees.flatMap((i) => i.keyPackages),
        randomId(),
        randomId(),
      )
      const pending: PendingCommit = {
        conversationId,
        commitHash: toBase64(added.commitHash),
        invitees: invitees.map(({ account, username, devices }) => ({ account, username, devices })),
      }
      const welcome = { envelope: added.welcome, recipients: invitees.flatMap((i) => i.devices) }
      const after = [...new Set([...this.memberDevices(conversationId), ...invitees.flatMap((i) => i.devices)])]
      throwUnlessAccepted(
        await this.sendCommit(pending, added.commit, existing, welcome, after),
        'adding people',
      )
    })
    this.emitView()
    void this.flushOutbox()
  }

  /** Members of a conversation, including this user. */
  members(conversationId: string): MemberInfo[] {
    const conv = this.group(conversationId)
    const me = this.myAccount()
    return [me, ...conv.peers].map((account) => ({
      account,
      name: account === me ? this.account!.displayName || this.account!.username : this.nameOf(account),
      ...(this.options.restrictedChannels ? { username: account === me ? this.account!.username : this.state.usernames[account] } : {}),
      isAdmin: (conv.admins ?? []).includes(account),
      isMe: account === me,
      verification: account === me ? undefined : this.verificationOf(account),
      blocked: this.state.blocked.includes(account),
    }))
  }

  async renameGroup(conversationId: string, name: string) {
    if (this.conv(conversationId)?.channelParentId) {
      const session = this.draftSession()
      const channelName = name.trim()
      if (!channelName || new TextEncoder().encode(channelName).length > 512) throw new Error('Give the channel a name of at most 512 UTF-8 bytes')
      await this.exclusive(async () => {
        this.assertReactionSession(session)
        const channel = this.conv(conversationId)
        if (!channel?.channelParentId || !this.restrictedChannelAdmin(channel.channelParentId) || !this.restrictedChannelReady(channel)) {
          throw new Error('Channel renaming is unavailable')
        }
        if (channel.name === channelName) return
        const revision = (channel.channelNameRevision ?? 0) + 1
        if (revision > 0xffffffff) throw new Error('Channel name revision limit reached')
        this.queueRestrictedChannelInfo({ ...channel, name: channelName, channelNameRevision: revision })
        this.pendingChannelNames.set(channel.id, channel.name)
        channel.name = channelName
        channel.channelNameRevision = revision
        delete channel.channelNeedsBinding
        await this.persistRestrictedMembership()
        this.pendingChannelNames.delete(channel.id)
      })
      this.emitView()
      void this.flushOutbox()
      return
    }
    const conv = this.requireAdmin(conversationId)
    const groupName = name.trim().slice(0, 64)
    if (!groupName) throw new Error('Give the group a name')
    await this.exclusive(async () => {
      conv.name = groupName
      this.queueGroupInfo(conversationId, groupName, conv.admins ?? [])
      await this.persist()
    })
    this.emitView()
    void this.flushOutbox()
  }

  async makeAdmin(conversationId: string, account: string) {
    const conv = this.requireAdmin(conversationId)
    if (conv.channelParentId) throw new Error('Channel roles follow the parent group')
    if (!conv.peers.includes(account)) throw new Error('Not a member of this group')
    await this.exclusive(async () => {
      const current = this.requireAdmin(conversationId)
      if (current.channelParentId || !current.peers.includes(account)) throw new Error('Group membership changed')
      current.admins = [...new Set([...(current.admins ?? []), account])]
      this.queueGroupInfo(conversationId, current.name ?? '', current.admins, account)
      await this.persist()
    })
    this.emitView()
    void this.flushOutbox()
  }

  /** Removes all of an account's devices (admins only). Needs a connection. */
  async removeMember(conversationId: string, account: string) {
    const { account: sessionAccount, core } = this.ready()
    const epoch = this.draftEpoch
    const conv = this.requireAdmin(conversationId)
    if (conv.channelParentId) throw new Error('Channel removal is not available yet')
    if (!conv.peers.includes(account)) throw new Error('Not a member of this group')
    this.requireCommitPossible()
    await this.exclusive(async () => {
      await this.flushOutbox(true)
      // Recheck the session, authorization, and pending slot after the flush.
      // A queued operation or delivery can change them before this lock runs.
      if (this.endingSession || this.account !== sessionAccount || this.core !== core || this.draftEpoch !== epoch) {
        throw new Error('The account session ended; try again')
      }
      const current = this.requireAdmin(conversationId)
      if (current.channelParentId) throw new Error('Channel removal is not available yet')
      if (!current.peers.includes(account)) throw new Error('Not a member of this group')
      this.requireCommitPossible()
      // The removed member gets the commit too, so they learn they're out.
      const everyone = this.recipients(conversationId)
      const staged = core.removeMembers(fromHex(conversationId), [fromHex(account)], randomId())
      const pending: PendingCommit = { conversationId, commitHash: toBase64(staged.commitHash) }
      const after = this.withoutAccounts(conversationId, [account])
      throwUnlessAccepted(
        await this.sendCommit(pending, staged.commit, everyone, undefined, after),
        'removing them',
      )
    })
    this.emitView()
    void this.flushOutbox()
  }

  /** Proposes our own removal; another member commits it (ADR-0016). */
  async leaveGroup(conversationId: string) {
    const { core } = this.ready()
    const conv = this.group(conversationId)
    if (conv.channelParentId) throw new Error('Leaving a channel is not available yet')
    if (conv.status) return
    await this.stopLive(conversationId)
    await this.exclusive(async () => {
      const messageId = randomId()
      const proposal = core.leave(fromHex(conversationId), messageId)
      this.state.outbox.push({
        messageId: toHex(messageId),
        conversationId,
        envelope: toBase64(proposal),
        recipients: this.recipients(conversationId),
      })
      conv.status = 'left'
      await this.invalidateDraft(conversationId)
      this.state.live = this.state.live.filter((l) => l.conversationId !== conversationId)
      await this.endGroupLiveLocations(conversationId)
      await this.persist()
    })
    this.emitView()
    void this.flushOutbox()
  }

  /** The server's VAPID public key (base64url) for `pushManager.subscribe`. */
  async pushKey(): Promise<string> {
    return (await api.pushKey()).public_key
  }

  /** Registers this device's push subscription with the server. */
  async enablePush(subscription: PushSubscriptionJSON) {
    await api.subscribePush(this.ready().account.token, subscription)
  }

  /** Identifiers invalidate cached UI content; they never authorize a network action. */
  private privateSelfContext(conversationId: string, senderDevice?: string, requireCurrentDevices = true): boolean {
    const conv = this.conv(conversationId)
    if (!conv || conv.status || this.endingSession || !this.core || !this.account) return false
    if (!conv.self && (conv.peers.length > 0 || conv.name || conv.admins?.length || conv.request)) return false
    try {
      const members = (this.core.members(fromHex(conversationId)) as Uint8Array[]).map(splitIdentity)
      const devices = new Set(this.state.myDevices)
      return members.length > 0 && members.every((m) => m.account === this.myAccount() && (!requireCurrentDevices || devices.has(toHex(m.device)))) &&
        members.some((m) => toHex(m.device) === deviceHex(this.account!.deviceId)) &&
        (senderDevice === undefined || (!requireCurrentDevices || devices.has(senderDevice)) && members.some((m) => toHex(m.device) === senderDevice))
    } catch { return false }
  }

  private rememberDeletionOriginals(conversationId: string, originals: DeletionOriginal[]) {
    const known = this.deletionKnown.get(conversationId) ?? []
    for (const m of originals) if (m.kind !== 'notice' && validContentHash(m.contentHash) && !known.some((k) => k.id === m.id && k.from === m.from && k.contentHash === m.contentHash)) {
      known.push({ id: m.id, from: m.from, contentHash: m.contentHash, sentAt: m.sentAt, live: m.live ? { sessionId: m.live.sessionId } : undefined })
    }
    this.deletionKnown.set(conversationId, known)
  }

  private async loadMeDeletionInbox() {
    const session = this.deletionSession()
    const saved = await this.store.getJson<NonNullable<State['pendingMeDeletions']>>('me-deletion-inbox:' + session.accountId)
    this.assertDeletionSession(session)
    if (!saved?.length) return
    const pending = this.state.pendingMeDeletions ??= []
    for (const item of saved) {
      const old = pending.find((p) => p.conversationId === item.conversationId && p.device === item.device)
      if (old) old.bindings = [...new Map([...old.bindings, ...item.bindings].map((b) => [meBindingKey(b), b])).values()]
      else pending.push(item)
    }
  }

  private meDeletionSyncAlert() {
    if (this.endingSession || !this.account) return
    const id = 'me-deletion-sync'
    if (!this.state.alerts.some((a) => a.id === id)) this.state.alerts.push({ id, text: 'Message deletion sync to your devices is unconfirmed. It will retry.' })
    this.emitView()
  }

  private scheduleMeDeletionSync() {
    if (this.meDeletionSyncTimer || this.endingSession || !this.account) return
    const session = this.deletionSession()
    this.meDeletionSyncTimer = setTimeout(() => {
      this.meDeletionSyncTimer = undefined
      try { this.assertDeletionSession(session) } catch { return }
      void this.flushMeDeletionSync()
    }, 5_000)
  }

  private async flushMeDeletionSync() {
    if (!this.account || this.endingSession || this.connection !== 'online') return
    const session = this.deletionSession()
    try {
      await this.exclusive(async () => {
        this.assertDeletionSession(session)
        const pending = [...(this.state.pendingMeDeletions ?? [])]
        for (const item of pending) {
          const confirmed = this.meDirectorySession
          if (!confirmed || confirmed.accountId !== session.accountId || confirmed.epoch !== session.epoch || confirmed.core !== session.core) continue
          if (!this.privateSelfContext(item.conversationId, item.device)) continue
          for (const bytes of meDeletionChunks(item.bindings)) await this.applyMeDeletionSync(item.conversationId, bytes, item.device)
        }
        const self = Object.values(this.state.conversations).find((c) => this.privateSelfContext(c.id))
        const queued = self ? await this.queueMeDeletionSync(self.id) : false
        const gated = this.state.outbox.some((o) => this.acceptingMeDeletionSync.has(o.messageId))
        const ledger = await this.readDeletions()
        const healthy = (ledger.meSyncRevision ?? 0) <= (ledger.meSyncAcknowledged ?? 0) && !this.state.pendingMeDeletions?.length
        const hadAlert = this.state.alerts.some((a) => a.id === 'me-deletion-sync')
        if (healthy) this.state.alerts = this.state.alerts.filter((a) => a.id !== 'me-deletion-sync')
        if (queued || gated || pending.length || healthy && hadAlert) await this.persist()
      })
      this.assertDeletionSession(session)
      void this.flushOutbox()
    } catch {
      try { this.assertDeletionSession(session) } catch { return }
      this.meDeletionSyncAlert(); this.scheduleMeDeletionSync()
    }
  }

  /** The caller holds the mutation lock. Each batch contains the complete verified Me union. */
  private async queueMeDeletionSync(selfId: string, bootstrap = false): Promise<boolean> {
    const session = this.deletionSession()
    if (!this.privateSelfContext(selfId)) return false
    let ledger = await this.readDeletions()
    this.assertDeletionSession(session)
    const bindings = meDeletionBindings(ledger)
    if (!bindings.length) return false
    if (bootstrap || ledger.meSyncRevision === undefined) ledger = await this.changeDeletions((next) => { markMeSyncDirty(next); return true })
    this.assertDeletionSession(session)
    const revision = ledger.meSyncRevision ?? 0
    if (revision <= (ledger.meSyncAcknowledged ?? 0)) return false
    const batches = this.state.meDeletionBatches ??= {}
    for (const [id, batch] of Object.entries(batches)) {
      if (!this.state.outbox.some((o) => o.meDeletionBatch === id)) delete batches[id]
      else if (batch.revision >= revision) return false
    }
    const batchId = toHex(randomId())
    const queued: Outgoing[] = []
    try {
      for (const bytes of meDeletionChunks(bindings)) {
        const id = randomId()
        const envelope = session.core.sendDeviceSync(fromHex(selfId), bytes, Date.now(), id)
        queued.push({ messageId: toHex(id), conversationId: selfId, envelope: toBase64(envelope), recipients: this.recipients(selfId), meDeletionBatch: batchId })
      }
    } catch (error) {
      // No partial batch can acknowledge the full union. Preserve the advanced ratchet.
      this.scheduleMeDeletionSync()
      throw error
    }
    this.assertDeletionSession(session)
    batches[batchId] = { revision, failed: false }
    for (const item of queued) this.acceptingMeDeletionSync.add(item.messageId)
    this.state.outbox.push(...queued)
    return true
  }

  private async settleMeDeletionBatch(item: Outgoing, failed: boolean) {
    const id = item.meDeletionBatch
    const batch = id && this.state.meDeletionBatches?.[id]
    if (!id || !batch) return
    batch.failed ||= failed
    if (failed) this.meDeletionSyncAlert()
    if (this.state.outbox.some((o) => o.meDeletionBatch === id)) return
    try {
      if (!batch.failed) await this.changeDeletions((ledger) => {
        ledger.meSyncAcknowledged = Math.max(ledger.meSyncAcknowledged ?? 0, batch.revision)
        return true
      })
    } catch { this.scheduleMeDeletionSync() }
    finally { delete this.state.meDeletionBatches![id] }
    const ledger = await this.readDeletions()
    if ((ledger.meSyncRevision ?? 0) > (ledger.meSyncAcknowledged ?? 0) || this.state.pendingMeDeletions?.length) this.scheduleMeDeletionSync()
    else { this.state.alerts = this.state.alerts.filter((a) => a.id !== 'me-deletion-sync'); this.emitView() }
  }

  private stageMeDeletionInput(conversationId: string, device: string, bindings: MeDeletionBinding[]) {
    if (!bindings.length) return
    const pending = this.state.pendingMeDeletions ??= []
    const old = pending.find((p) => p.conversationId === conversationId && p.device === device)
    const union = new Map([...(old?.bindings ?? []), ...bindings].map((b) => [meBindingKey(b), b]))
    if (old) old.bindings = [...union.values()]
    else pending.push({ conversationId, device, bindings: [...union.values()] })
  }

  private async applyMeDeletionSync(conversationId: string, bytes: Uint8Array, senderDevice: string) {
    const session = this.deletionSession()
    if (!this.privateSelfContext(conversationId, senderDevice)) return
    const bindings = parseMeDeletions(bytes)
    if (!bindings.length) return
    let novel: MeDeletionBinding[] = []
    let ledger: DeletionLedger
    try {
      ledger = await this.changeDeletions((next) => {
        novel = mergeMeDeletions(next, bindings)
        if (!novel.length) return false
        for (const conversation of new Set(novel.map((b) => b.conversation))) {
          this.mergeDeletionEvidence(next, conversation, this.deletionKnown.get(conversation) ?? [])
        }
        return true
      })
    } catch {
      this.assertDeletionSession(session)
      // The normal app/ratchet commit retains authenticated, normalized input for retry.
      // Never acknowledge and forget a valid own-device union because ledger cleanup failed.
      this.stageMeDeletionInput(conversationId, senderDevice, bindings)
      this.meDeletionSyncAlert(); this.scheduleMeDeletionSync()
      return
    }
    this.assertDeletionSession(session)
    const accepted = new Set(meDeletionBindings(ledger).map(meBindingKey))
    this.state.pendingMeDeletions = this.state.pendingMeDeletions?.map((p) => ({ ...p, bindings: p.bindings.filter((b) => !accepted.has(meBindingKey(b))) })).filter((p) => p.bindings.length)
    if (!novel.length) return
    for (const conversation of new Set(novel.map((b) => b.conversation))) {
      for (const record of ledger.records.filter((t) => t.conversation === conversation && t.scope === 'me')) this.applyDeletionEffects(record)
      this.emitDeletionBarrier(conversation, ledger, this.deletionKnown.get(conversation) ?? [])
      await this.cleanupDeletion(conversation).catch(() => undefined)
    }
    this.scheduleMeDeletionSync()
    this.emitView()
  }

  private emitDeletionBarrier(conversationId: string, ledger: DeletionLedger, originals: DeletionOriginal[] = []) {
    const scopes = new Map<string, DeletionScope>()
    for (const record of ledger.records.filter((t) => t.conversation === conversationId)) {
      const aliases = new Set([record.target, ...(record.aliases ?? []), ...originals.filter((m) => suppresses(record, m, conversationId, this.myAccount())).map((m) => m.id)])
      for (const id of aliases) if (id && scopes.get(id) !== 'me') scopes.set(id, record.scope)
    }
    if (scopes.size) this.emit({ type: 'messages', conversationId, deletions: [...scopes].map(([messageId, scope]) => ({ messageId, scope })) })
  }

  private mergeDeletionEvidence(ledger: DeletionLedger, conversationId: string, originals: (DeletionOriginal & { file?: { size: number } })[]): boolean {
    let changed = promoteCandidates(ledger, conversationId, originals, this.myAccount())
    for (const record of ledger.records.filter((t) => t.conversation === conversationId)) {
      const aliases = new Set([record.target, ...(record.aliases ?? [])].filter(Boolean))
      for (const original of originals) if (suppresses(record, original, conversationId, this.myAccount())) {
        aliases.add(original.id)
        if (!record.target) { record.target = original.id; changed = true }
        if (original.live && !record.liveSession) { record.liveSession = original.live.sessionId; changed = true }
        if (original.file && record.fileParts === undefined) { record.fileParts = Math.ceil(sealedLength(original.file.size) / transfers.PIECE_BYTES); changed = true }
      }
      if (aliases.size !== record.aliases?.length) { record.aliases = [...aliases]; changed = true }
    }
    return changed
  }

  private refreshDeletionPreview(conversationId: string, list: StoredMessage[]) {
    const conv = this.conv(conversationId)
    if (!conv) return
    // History reads must preserve missed-call summaries, including pre-deletion records.
    // Other notices and reaction controls never become sidebar previews.
    const last = list.filter((m) => !m.hidden && !m.reactionEvent && (m.kind !== 'notice' || isMissedCallNotice(m.text))).reduce<StoredMessage | undefined>((latest, m) => !latest || m.sentAt >= latest.sentAt ? m : latest, undefined)
    conv.lastText = !last ? undefined : last.deleted ? 'Message deleted' : last.live ? 'Live location' : last.location ? 'Location' : last.file ? [attachmentLabel(last.file.mime, last.file.name, last.file.voiceNote), last.text].filter(Boolean).join(': ') : last.text
    this.deletionPreviewsReady.add(conversationId)
  }

  private deletionAllowed(conversationId: string): boolean {
    const conv = this.conv(conversationId)
    if (!conv || conv.status || this.state.pendingCommit?.conversationId === conversationId || !this.core || this.endingSession) return false
    try {
      return (this.core.members(fromHex(conversationId)) as Uint8Array[]).some((m) => toHex(m) === toHex(this.core!.identity()))
    } catch { return false } // An unavailable roster cannot grant deletion authority.
  }

  private deletionSession() {
    const session = { ...this.draftSession(), core: this.ready().core }
    this.assertDeletionSession(session)
    return session
  }

  private assertDeletionSession(session: { accountId: string; epoch: number; core: CoreClient }) {
    this.assertReactionSession(session)
    if (this.core !== session.core) throw new Error('The deletion session ended')
  }

  private async readDeletions(): Promise<DeletionLedger> {
    const session = this.deletionSession()
    if (this.deletionCache?.accountId === session.accountId && this.deletionCache.epoch === session.epoch) return this.deletionCache.ledger
    const ledger = (await this.store.getJson<DeletionLedger>('deletions:' + session.accountId)) ?? emptyDeletions()
    this.assertDeletionSession(session)
    if (this.deletionCache?.accountId !== session.accountId || this.deletionCache.epoch !== session.epoch) {
      this.deletionCache = { ...session, ledger }
    }
    return this.deletionCache.ledger
  }

  private changeDeletions(change: (ledger: DeletionLedger) => boolean): Promise<DeletionLedger> {
    const session = this.deletionSession()
    const run = this.deletionLock.then(async () => {
      this.assertDeletionSession(session)
      const ledger = structuredClone(await this.readDeletions())
      this.assertDeletionSession(session)
      if (change(ledger)) {
        // This atomic encrypted write is the irreversible local acceptance point.
        await this.store.putJson('deletions:' + session.accountId, ledger)
        this.assertDeletionSession(session)
        this.deletionCache = { ...session, ledger }
        this.markBackupDirty()
        this.deletionGeneration++
      }
      return ledger
    })
    this.deletionLock = run.catch(() => undefined)
    return run
  }

  private redactedHistory(conversationId: string, list: StoredMessage[], ledger: DeletionLedger): StoredMessage[] {
    const records = ledger.records.filter((t) => t.conversation === conversationId)
    return list.filter((m) => !m.reactionEvent || !records.some((t) => t.hash
      ? t.hash === m.reactionEvent!.hash && t.author === m.reactionEvent!.author
      : t.target === m.reactionEvent!.target)).map((m) => {
      const matches = records.filter((t) => suppresses(t, m, conversationId, this.myAccount()))
      if (!matches.length) return m
      const hidden = matches.some((t) => t.scope === 'me')
      return { id: m.id, from: m.from, sentAt: m.sentAt, status: m.status,
        contentHash: m.contentHash, text: '', deleted: true, hidden }
    })
  }

  private deletionStatus(conversationId: string, m: StoredMessage, ledger: DeletionLedger): ChatMessage['deletionStatus'] {
    const records = ledger.records.filter((t) => t.scope === 'everyone' && suppresses(t, m, conversationId, this.myAccount()))
    if (records.some((t) => t.remote)) return undefined
    const intent = records.find((t) => t.localIntent && t.eventId && !t.acknowledged)
    if (!intent?.eventId) return undefined
    const status = this.state.outbox.some((o) => o.conversationId === conversationId && o.messageId === intent.eventId) ? 'sending' : 'failed'
    return { id: intent.eventId, status, error: status === 'failed' ? intent.error ?? 'Deletion delivery is unconfirmed. Retry the request.' : undefined }
  }

  async deleteMessage(conversationId: string, messageId: string, scope: DeletionScope): Promise<DeleteAccepted> {
    const session = this.deletionSession()
    if (scope !== 'me' && scope !== 'everyone') throw new Error('Invalid deletion scope')
    await this.exclusive(async () => {
      this.assertDeletionSession(session)
      const list = await this.stored(conversationId)
      this.assertDeletionSession(session)
      const target = list.find((m) => m.id === messageId && m.kind !== 'notice' && !m.reactionEvent)
      if (!target) throw new Error('The original message is unavailable')
      const ledger = await this.readDeletions()
      this.assertDeletionSession(session)
      const previous = ledger.records.find((t) => t.scope === scope && suppresses(t, target, conversationId, this.myAccount()))
      if (scope === 'everyone' && (!this.deletionAllowed(conversationId) || target.from !== 'me')) throw new Error('This message cannot be deleted for everyone')
      if (previous) return
      if (target.deleted && scope === 'everyone') throw new Error('The original message was deleted')
      const verified = validContentHash(target.contentHash)
      const syncable = validMeBinding({ conversation: conversationId, hash: target.contentHash, author: target.from === 'me' ? this.myAccount() : target.from })
      const requestAt = scope === 'everyone' ? newRequestTime(target.sentAt, this.deletionClock.now()) : undefined
      if (scope === 'everyone') {
        this.checkCanSend(conversationId)
        if (!this.deletionAllowed(conversationId) || target.from !== 'me' || !verified || requestAt === undefined) throw new Error('This message cannot be deleted for everyone')
      }
      // Keep only an already accepted Me upload's private transport source outside history/backup.
      if (scope === 'me' && target.status === 'sending' && target.file && this.state.transfers.some((t) => t.kind === 'upload' && t.messageId === target.id)) {
        const { file } = target
        const capsule = { sentAt: target.sentAt, text: target.text, replyTo: target.replyTo, replyToHash: target.replyToHash,
          file: { key: file.key, digest: file.digest, size: file.size, mime: file.mime, name: file.name, durationMs: file.durationMs, voiceNote: file.voiceNote, blobId: file.blobId, uploadId: file.uploadId } }
        await this.registerHiddenSend(conversationId, target.id)
        await this.store.putJson('hidden-send:' + conversationId + ':' + target.id, capsule)
        this.assertDeletionSession(session)
      }
      const record: DeletionRecord = { localIntent: scope === 'everyone', scope, conversation: conversationId, target: target.id,
        hash: verified ? target.contentHash : undefined,
        author: target.from === 'me' ? this.myAccount() : target.from,
        originalAt: verified ? target.sentAt : undefined, liveSession: target.live?.sessionId, fileParts: target.file ? Math.ceil(sealedLength(target.file.size) / transfers.PIECE_BYTES) : undefined,
        requestAt, eventId: scope === 'everyone' ? toHex(randomId()) : undefined,
        status: scope === 'everyone' ? 'failed' : undefined,
      }
      record.aliases = list.filter((m) => suppresses(record, m, conversationId, this.myAccount())).map((m) => m.id)
      try {
        await this.changeDeletions((next) => { next.records.push(record); if (scope === 'me' && syncable) markMeSyncDirty(next); return true })
      } catch (error) {
        if (scope === 'me') await this.removeHiddenSend(conversationId, target.id).catch(() => undefined)
        throw error
      }
      this.assertDeletionSession(session)
      // No cleanup error can turn an accepted tombstone into a rejected deletion.
      this.applyDeletionEffects(record)
      this.emitDeletionBarrier(conversationId, await this.readDeletions(), list)
      await this.cleanupDeletion(conversationId).catch(() => undefined)
      if (scope === 'everyone') await this.sendDeletionIntent(record, session)
      else {
        try {
          const self = Object.values(this.state.conversations).find((c) => this.privateSelfContext(c.id))
          if (self && syncable) await this.queueMeDeletionSync(self.id)
          await this.persist()
        } catch { this.meDeletionSyncAlert(); this.scheduleMeDeletionSync() }
      }
    })
    this.assertDeletionSession(session)
    this.emit({ type: 'messages', conversationId })
    this.emitView()
    void this.flushOutbox()
    return { accepted: true, scope }
  }

  async retryDeletion(conversationId: string, deletionEventId: string): Promise<DeleteAccepted> {
    const session = this.deletionSession()
    await this.exclusive(async () => {
      this.assertDeletionSession(session)
      const ledger = await this.readDeletions()
      this.assertDeletionSession(session)
      this.checkCanSend(conversationId)
      const record = ledger.records.find((t) => t.conversation === conversationId && t.scope === 'everyone' && t.localIntent && t.eventId === deletionEventId && t.author === this.myAccount())
      if (!record || !record.hash || !record.author || !record.requestAt || !timely(record.originalAt ?? 0, record.requestAt)) throw new Error('No accepted deletion intent')
      if (!this.deletionAllowed(conversationId)) throw new Error('Conversation unavailable')
      if (ledger.records.some((t) => t.remote && equivalent(t, record))) return
      if (!this.state.outbox.some((o) => o.conversationId === conversationId && o.messageId === deletionEventId)) await this.sendDeletionIntent(record, session)
    })
    this.assertDeletionSession(session)
    this.emit({ type: 'messages', conversationId })
    void this.flushOutbox()
    return { accepted: true, scope: 'everyone' }
  }

  private async sendDeletionIntent(record: DeletionRecord, session: ReturnType<Engine['deletionSession']>) {
    const id = record.eventId!
    this.acceptingDeletions.add(id)
    try {
      this.assertDeletionSession(session)
      this.checkCanSend(record.conversation)
      const ledger = await this.readDeletions()
      this.assertDeletionSession(session)
      if (!ledger.records.some((t) => t.localIntent && t.eventId === id && equivalent(t, record))) throw new Error('Deletion intent unavailable')
      if (!this.deletionAllowed(record.conversation)) throw new Error('Conversation unavailable')
      const core = session.core
      const envelope = core.sendDeletion(fromHex(record.conversation), fromHex(record.target), fromHex(record.hash!), fromHex(record.author!), record.requestAt!, fromHex(id))
      this.state.outbox.push({ conversationId: record.conversation, messageId: id, envelope: toBase64(envelope), recipients: this.recipients(record.conversation) })
      await this.changeDeletions((next) => { const intent = next.records.find((t) => t.eventId === id)!; intent.status = 'sending'; intent.error = undefined; return true })
      this.assertDeletionSession(session)
      await this.persist()
      this.assertDeletionSession(session)
    } catch (error) {
      try { this.assertDeletionSession(session) } catch { return }
      this.state.outbox = this.state.outbox.filter((o) => o.messageId !== id)
      // Persist the advanced ratchet, never roll it back. Local erasure is already accepted.
      try {
        this.assertDeletionSession(session)
        await this.changeDeletions((next) => { const intent = next.records.find((t) => t.eventId === id); if (!intent) return false; intent.status = 'failed'; intent.error = 'Deletion delivery is unconfirmed. Retry the request.'; return true })
        await this.persist()
      } catch { /* Recovery derives failure from an accepted intent without a queue item. */ }
    } finally {
      this.acceptingDeletions.delete(id)
    }
  }

  private applyDeletionEffects(record: DeletionRecord) {
    const conv = this.conv(record.conversation)
    if (conv) conv.lastText = undefined
    this.deletionPreviewsReady.delete(record.conversation)
    const targets = new Set([record.target, ...(record.aliases ?? [])])
    if (record.scope === 'everyone') this.state.outbox = this.state.outbox.filter((o) => o.conversationId !== record.conversation || !targets.has(o.messageId))
    this.state.live = this.state.live.filter((l) => !(l.conversationId === record.conversation && record.author === this.myAccount() &&
      (record.hash && l.binding?.author === record.author && l.binding.hash === record.hash || record.liveSession && l.sessionId === record.liveSession)))
    if (this.state.live.length === 0) this.liveFix = undefined
    this.state.liveSeen = this.state.liveSeen.filter((l) => l.conversationId !== record.conversation || !targets.has(l.messageId))
    this.state.transfers = this.state.transfers.filter((t) => !(t.conversationId === record.conversation && targets.has(t.messageId) && (record.scope === 'everyone' || t.kind === 'download')))
  }

  private async registerHiddenSend(conversationId: string, messageId: string) {
    const session = this.deletionSession()
    const key = 'hidden-send-index:' + session.accountId
    const refs = (await this.store.getJson<{ conversationId: string; messageId: string }[]>(key)) ?? []
    this.assertDeletionSession(session)
    if (refs.some((r) => r.conversationId === conversationId && r.messageId === messageId)) return
    // Discovery must commit before the capsule body. A failed rollback must remain discoverable.
    await this.store.putJson(key, [...refs, { conversationId, messageId }])
    this.assertDeletionSession(session)
  }

  private scheduleHiddenSendCleanup() {
    if (this.hiddenSendCleanupTimer || !this.account || this.endingSession) return
    const session = this.deletionSession()
    this.hiddenSendCleanupTimer = setTimeout(() => {
      this.hiddenSendCleanupTimer = undefined
      void this.exclusive(async () => { this.assertDeletionSession(session); await this.reconcileHiddenSends() }).catch(() => {
        try { this.assertDeletionSession(session) } catch { return }
        this.scheduleHiddenSendCleanup()
      })
    }, 5_000)
  }

  private async removeHiddenSend(conversationId: string, messageId: string) {
    const session = this.deletionSession()
    const capsuleKey = 'hidden-send:' + conversationId + ':' + messageId
    let absent = false
    try { absent = await this.store.getJson(capsuleKey) === undefined } catch { /* A malformed/unreadable record still needs physical deletion. */ }
    this.assertDeletionSession(session)
    try { if (!absent) await this.store.deleteBytes(capsuleKey) }
    catch (error) {
      this.assertDeletionSession(session)
      this.scheduleHiddenSendCleanup()
      throw error
    }
    this.assertDeletionSession(session)
    const key = 'hidden-send-index:' + session.accountId
    const refs = (await this.store.getJson<{ conversationId: string; messageId: string }[]>(key)) ?? []
    this.assertDeletionSession(session)
    const remaining = refs.filter((r) => r.conversationId !== conversationId || r.messageId !== messageId)
    // Never forget discovery until physical deletion succeeds. A stale index entry has no body.
    if (remaining.length !== refs.length) await this.store.putJson(key, remaining)
    this.assertDeletionSession(session)
    if (!remaining.length) { clearTimeout(this.hiddenSendCleanupTimer); this.hiddenSendCleanupTimer = undefined }
  }

  /** The caller holds the mutation lock, or startup has not connected yet. */
  private async reconcileHiddenSends(conversationId?: string) {
    const session = this.deletionSession()
    const refs = (await this.store.getJson<{ conversationId: string; messageId: string }[]>('hidden-send-index:' + session.accountId)) ?? []
    this.assertDeletionSession(session)
    const ledger = await this.readDeletions()
    for (const ref of refs) {
      if (conversationId !== undefined && ref.conversationId !== conversationId) continue
      const pending = this.state.transfers.some((t) => t.kind === 'upload' && t.conversationId === ref.conversationId && t.messageId === ref.messageId) ||
        this.state.outbox.some((o) => o.conversationId === ref.conversationId && o.messageId === ref.messageId)
      const records = ledger.records.filter((t) => t.conversation === ref.conversationId)
      // No tombstone means the readable original remains the transport source, not this duplicate.
      let needed = false
      if (pending && records.some((t) => t.scope === 'me')) {
        try {
          const rows = (await this.store.getJson<StoredMessage[]>('messages:' + ref.conversationId)) ?? []
          this.assertDeletionSession(session)
          const original = rows.find((m) => m.id === ref.messageId)
          const matches = (t: DeletionRecord) => original ? suppresses(t, original, ref.conversationId, this.myAccount()) : t.target === ref.messageId || t.aliases?.includes(ref.messageId)
          needed = records.some((t) => t.scope === 'me' && matches(t)) && !records.some((t) => t.scope === 'everyone' && matches(t))
        } catch { this.assertDeletionSession(session); continue }
      }
      if (!needed) await this.removeHiddenSend(ref.conversationId, ref.messageId).catch(() => undefined)
      this.assertDeletionSession(session)
    }
  }

  private async cleanupDeletion(conversationId: string) {
    const session = this.deletionSession()
    let ledger = await this.readDeletions()
    const raw = (await this.store.getJson<StoredMessage[]>('messages:' + conversationId)) ?? []
    this.assertDeletionSession(session)
    this.rememberDeletionOriginals(conversationId, raw)
    let changed = false
    ledger = await this.changeDeletions((next) => { changed = this.mergeDeletionEvidence(next, conversationId, raw); return changed })
    if (changed) this.emitDeletionBarrier(conversationId, ledger, raw)
    for (const record of ledger.records.filter((t) => t.conversation === conversationId)) this.applyDeletionEffects(record)
    const redacted = this.redactedHistory(conversationId, raw, ledger)
    // Backups read the same redaction via stored(); ledger changes mark them dirty.
    await this.store.putJson('messages:' + conversationId, redacted)
    this.assertDeletionSession(session)
    this.refreshDeletionPreview(conversationId, redacted)
    for (const original of raw) {
      if (!ledger.records.some((t) => suppresses(t, original, conversationId, this.myAccount()))) continue
      const pendingMe = ledger.records.some((t) => t.scope === 'me' && suppresses(t, original, conversationId, this.myAccount())) &&
        (this.state.transfers.some((t) => t.kind === 'upload' && t.messageId === original.id) || this.state.outbox.some((o) => o.messageId === original.id))
      if (!pendingMe) {
        await this.store.putFile(original.id, undefined).catch(() => undefined)
        const parts = original.file ? Math.ceil(sealedLength(original.file.size) / transfers.PIECE_BYTES) : ledger.records.find((t) => suppresses(t, original, conversationId, this.myAccount()))?.fileParts
        if (parts !== undefined) for (let part = 0; part < parts; part++) await this.store.putFile(original.id + '#' + part, undefined).catch(() => undefined)
        await this.removeHiddenSend(conversationId, original.id).catch(() => undefined)
      }
    }
  }

  private async incomingDeletion(conversationId: string, binding: DeletionBinding, from: string) {
    if (from !== binding.author || !validBinding(binding) || binding.requestAt > this.deletionClock.now() + 2_000) return
    const raw = (await this.store.getJson<StoredMessage[]>('messages:' + conversationId)) ?? []
    const ledger = await this.changeDeletions((next) => {
      addCandidate(next, binding)
      this.mergeDeletionEvidence(next, conversationId, raw)
      return true
    })
    if (!ledger.records.some((t) => t.scope === 'everyone' && t.hash === binding.hash && t.author === from)) return
    for (const record of ledger.records.filter((t) => t.conversation === conversationId)) this.applyDeletionEffects(record)
    this.emitDeletionBarrier(conversationId, ledger, raw)
    await this.cleanupDeletion(conversationId).catch(() => undefined)
    this.emit({ type: 'messages', conversationId })
    this.emitView()
  }

  private async assertReadable(conversationId: string, messageId: string, session: ReturnType<Engine['deletionSession']>) {
    this.assertDeletionSession(session)
    const message = (await this.stored(conversationId)).find((m) => m.id === messageId)
    this.assertDeletionSession(session)
    if (!message || message.deleted) throw new Error('The message was deleted')
  }

  /** Messages for the UI: sender names resolved, attachment keys left out. */
  async messages(conversationId: string): Promise<ChatMessage[]> {
    const session = this.account ? this.deletionSession() : undefined
    return this.exclusive(async () => {
      if (session) this.assertDeletionSession(session)
      const now = Date.now()
      const list = await this.stored(conversationId)
      await this.recoverUnacceptedMessages(conversationId, list)
      const ledger = this.account ? await this.readDeletions() : emptyDeletions()
      if (ledger.records.some((t) => t.conversation === conversationId)) await this.cleanupDeletion(conversationId).catch(() => undefined)
      if (session) this.assertDeletionSession(session)
      const visible = list.filter((m) => !m.reactionEvent && !m.hidden)
      const replyLookup = buildReplyLookup(visible.filter((m) => !m.deleted))
      const originals = new Map<string, StoredMessage>()
      for (const m of visible) if (!m.deleted && m.kind !== 'notice' && !originals.has(m.id)) originals.set(m.id, m)
      const updates = list.flatMap((m) => m.reactionEvent ? [m.reactionEvent] : [])
      const reactionRecords = new Map(list.flatMap((m) => m.reactionEvent ? [[m.reactionEvent, m] as const] : []))
      const updatesByTarget = new Map<string, ReactionUpdate[]>()
      let changed = false
      for (const update of updates) {
        const bucket = updatesByTarget.get(update.target) ?? []
        bucket.push(update)
        updatesByTarget.set(update.target, bucket)
        if (!update.verified && validReaction(update) && bindingMatches(update, originals.get(update.target), this.myAccount())) {
          update.verified = true
          changed = true
        }
      }
      // Derived evidence must not hide readable history when storage is full.
      if (changed) await this.putBackupHistory(conversationId, list).catch(() => undefined)
      if (session) this.assertDeletionSession(session)
      return visible.map(({ file, contentHash, replyToHash, reactionEvent: _event, hidden: _hidden, ...m }) => ({
        ...m,
        canDeleteForMe: m.kind !== 'notice',
        deleteForMeLocalOnly: !validMeBinding({ conversation: conversationId, hash: contentHash, author: m.from === 'me' ? this.myAccount() : m.from }),
        canDeleteForEveryone: !m.deleted && m.kind !== 'notice' && m.from === 'me' && validContentHash(contentHash) && this.deletionAllowed(conversationId) && newRequestTime(m.sentAt, this.deletionClock.now()) !== undefined,
        deleteForEveryoneUntil: !m.deleted && m.from === 'me' && validContentHash(contentHash) ? m.sentAt + DELETE_WINDOW_MS : undefined,
        deletionStatus: this.deletionStatus(conversationId, { ...m, contentHash }, ledger),
        canReact: !m.deleted && this.reactionAllowed(conversationId) && m.kind !== 'notice' && validReplyId(m.id) && validContentHash(contentHash) &&
          originals.get(m.id)?.contentHash === contentHash,
        reactions: originals.get(m.id)?.contentHash === contentHash
          ? reactionChips(reactionStates(updatesByTarget.get(m.id) ?? [], { ...m, contentHash }, this.myAccount()), this.myAccount()) : [],
        reactionStatus: this.reactionStatus(updatesByTarget.get(m.id) ?? [], reactionRecords, { ...m, contentHash }),
        canReply: !m.deleted && m.kind !== 'notice' && validReplyId(m.id) && validContentHash(contentHash) &&
          replyLookup.get(m.id)?.contentHash === contentHash,
        // An ended session shows no point, even before the sweep forgets it.
        live: m.live && (m.live.ended || m.live.expiresAt <= now ? { ...m.live, ended: true, latest: undefined } : m.live),
        fromName: m.from === 'me' || m.kind === 'notice' ? undefined : this.nameOf(m.from),
        reply: m.replyTo ? replyPreview(m.replyTo, replyLookup, (a) => a === 'me' ? 'You' : this.nameOf(a), replyToHash) : undefined,
        file: file && {
          name: file.name,
          mime: file.mime,
          size: file.size,
          width: file.width,
          height: file.height,
          thumbnail: file.thumbnail ? plain(fromBase64(file.thumbnail)) : undefined,
          durationMs: file.durationMs,
          voiceNote: file.voiceNote,
          downloaded: file.downloaded,
        },
      }))
    })
  }

  /** Internal opt-in only. Topics use the ordinary encrypted, durable outbox. */
  async setGroupTopic(conversationId: string, text: string) {
    const session = this.draftSession()
    await this.exclusive(async () => {
      this.assertReactionSession(session)
      if (!this.groupTopicAllowed(conversationId)) throw new Error('Group topics are unavailable; connect and finish any pending topic or group change')
      if (typeof text !== 'string' || new TextEncoder().encode(text).length > MAX_GROUP_TOPIC_BYTES) throw new Error('Topic must be at most 512 UTF-8 bytes')
      const current = this.state.groupTopics?.[conversationId]
      const floor = this.state.groupTopicClocks?.[conversationId] ?? 0
      const next = nextGroupTopicClock(current)
      const clock = next === undefined ? undefined : Math.max(next, floor + 1)
      if (clock === undefined || !Number.isSafeInteger(clock)) throw new Error('The topic clock cannot advance')
      const { core } = this.ready()
      const sender = splitIdentity(core.identity())
      const topic = applyGroupTopic(current, { text, clock }, { account: sender.account, device: toHex(sender.device) })!
      const id = toHex(randomId())
      const envelope = core.sendGroupTopic(fromHex(conversationId), text, clock, Date.now(), fromHex(id))
      this.acceptingGroupTopics.add(id)
      this.topicSockets.set(id, this.ws!)
      this.state.groupTopicClocks = { ...this.state.groupTopicClocks, [conversationId]: clock }
      this.state.groupTopicSends = { ...this.state.groupTopicSends, [conversationId]: (this.state.groupTopicSends?.[conversationId] ?? 0) + 1 }
      this.state.outbox.push({ messageId: id, conversationId, envelope: toBase64(envelope), recipients: this.recipients(conversationId), silent: true,
        groupTopic: { generation: this.state.groupTopicGenerations?.[conversationId] ?? 0, members: this.topicMembers(conversationId), candidate: topic } })
      try {
        // persist captures the MLS ratchet, topic and outbox in one encrypted batch.
        await this.persist()
        this.assertReactionSession(session)
      } catch (error) {
        // Retain the advanced ratchet but never expose or transport rejected state.
        if (session.epoch === this.draftEpoch && session.accountId === this.account?.accountId) {
          this.state.outbox = this.state.outbox.filter((item) => item.messageId !== id)
          this.deliveryFenced = true
          try { this.ws?.close() } catch { /* Preserve the acceptance failure. */ }
        }
        throw error
      } finally {
        this.acceptingGroupTopics.delete(id)
        if (!this.state.outbox.some((item) => item.messageId === id)) this.topicSockets.delete(id)
      }
      this.emitView()
    })
    this.assertReactionSession(session)
    void this.flushOutbox()
  }

  /** Fetch only the current topic, not history, from one selected current device. */
  async requestGroupTopic(conversationId: string) {
    const session = this.draftSession()
    await this.exclusive(async () => {
      this.assertReactionSession(session)
      if (!this.groupTopicTransportAllowed(conversationId) || this.state.groupTopics?.[conversationId] ||
          this.state.outbox.some((item) => item.groupTopic && item.conversationId === conversationId)) {
        throw new Error('Topic recovery is unavailable for this conversation')
      }
      const now = Date.now()
      const pending = this.topicRecoveryPending.get(conversationId)
      if (pending && now < pending.expires) throw new Error('A topic request is still waiting for a response')
      const { core } = this.ready()
      const self = toHex(core.identity())
      const devices = this.topicMembers(conversationId).filter((id) => {
        const member = trySplitIdentity(fromHex(id))
        return id !== self && member && !this.state.blocked.includes(member.account)
      }).sort()
      const attempts = this.topicRecoveryBudget(conversationId).requests
      if (attempts >= Math.min(devices.length, 4)) throw new Error('No more topic recovery attempts are available in the current group epoch')
      const request = randomId(), message = randomId()
      const id = toHex(message)
      const target = devices[attempts]
      const envelope = core.sendGroupTopicRequest(fromHex(conversationId), request, fromHex(target), now, message)
      this.topicRecoveryPending.set(conversationId, { requestId: toHex(request), messageId: id, target,
        generation: this.topicGeneration(conversationId), expires: now + TOPIC_RECOVERY_WAIT_MS, socket: this.ws! })
      this.queueTopicRecovery(conversationId, id, envelope, { recovery: 'request' })
      this.acceptingGroupTopics.add(id)
      try {
        await this.persistRestrictedMembership()
        this.assertReactionSession(session)
      } finally {
        this.acceptingGroupTopics.delete(id)
      }
    })
    this.assertReactionSession(session)
    void this.flushOutbox()
  }

  private dropTopicRecoveryRequest(conversationId: string, id: string) {
    if (this.topicRecoveryPending.get(conversationId)?.messageId === id) this.topicRecoveryPending.delete(conversationId)
  }

  private topicGeneration(id: string): number { return this.state.groupTopicGenerations?.[id] ?? 0 }

  private topicRecoveryBudget(id: string) {
    return this.state.topicRecoverySends?.[id] ?? { requests: 0, attestations: 0 }
  }

  private queueTopicRecovery(conversationId: string, messageId: string, envelope: Uint8Array, control: TopicRecoveryControl) {
    const budget = { ...this.topicRecoveryBudget(conversationId) }
    if (control.recovery === 'request') budget.requests++
    else budget.attestations++
    this.state.topicRecoverySends = { ...this.state.topicRecoverySends, [conversationId]: budget }
    this.topicSockets.set(messageId, this.ws!)
    this.state.outbox.push({ messageId, conversationId, envelope: toBase64(envelope), recipients: this.recipients(conversationId), silent: true,
      groupTopic: { generation: this.topicGeneration(conversationId), members: this.topicMembers(conversationId), ...control } })
  }

  private staleTopicRecovery({ conversationId, messageId, groupTopic }: Outgoing): boolean {
    if (groupTopic?.recovery === 'request') {
      const pending = this.topicRecoveryPending.get(conversationId)
      return !pending || pending.messageId !== messageId || pending.expires <= Date.now()
    }
    if (groupTopic?.recovery === 'attestation') {
      const latest = this.state.groupTopics?.[conversationId]
      return groupTopic.expires <= Date.now() || this.state.blocked.includes(groupTopic.requesterAccount) ||
        !latest || compareTopic(latest, groupTopic.snapshot) !== 0
    }
    return false
  }

  private groupTopicSummary(conversationId: string): { topic?: string; canEditTopic?: boolean; canRequestTopic?: boolean } {
    const conv = this.conv(conversationId)
    if (!this.options.groupTopics || !conv?.name || conv.channelParentId || conv.channelInfoCandidate) return {}
    const topic = this.visibleGroupTopic(conversationId)
    return { ...(topic ? { topic: topic.text } : {}), canEditTopic: this.groupTopicAllowed(conversationId),
      canRequestTopic: !topic && this.groupTopicTransportAllowed(conversationId) }
  }

  private visibleGroupTopic(conversationId: string): GroupTopic | undefined {
    if (this.endingSession) return undefined
    const pending = this.pendingTopicViews.get(conversationId)
    return pending && pending.accountId === this.account?.accountId && pending.epoch === this.draftEpoch
      ? pending.topic : this.state.groupTopics?.[conversationId]
  }

  private topicMembers(conversationId: string): string[] {
    return (this.core!.members(fromHex(conversationId)) as Uint8Array[]).map(toHex)
  }

  private groupTopicContext(conversationId: string): boolean {
    const conv = this.conv(conversationId)
    if (!this.options.groupTopics || this.deliveryFenced || this.endingSession || !this.account || !this.core ||
        !conv?.name || conv.self || conv.status || conv.request || conv.channelParentId || conv.channelInfoCandidate || !isGroupView(conv)) return false
    // An unnamed Welcome can be for a restricted channel. Do not enable topics
    // before normal group metadata has arrived. Channel notices are distinct.
    try {
      const members = this.topicMembers(conversationId)
      // GroupInfo is advisory and cannot prove that a 2-account chat is not a DM.
      // This experiment requires at least 3 distinct authenticated MLS accounts.
      return this.core.isActive(fromHex(conversationId)) && members.includes(toHex(this.core.identity())) &&
        new Set((this.core.members(fromHex(conversationId)) as Uint8Array[]).flatMap((identity) => {
          const parsed = trySplitIdentity(identity)
          return parsed ? [parsed.account] : []
        })).size >= 3
    } catch { return false }
  }

  private groupTopicTransportAllowed(conversationId: string): boolean {
    return !!this.exactRosterSocket && this.exactRosterSocket === this.ws && this.hasAppliedSocketBacklog() &&
      this.groupTopicContext(conversationId) && !this.topicMembershipMutations.has(conversationId) &&
      this.state.pendingCommit?.conversationId !== conversationId && !(this.state.leaving[conversationId]?.length) &&
      !this.core!.hasPendingProposals(fromHex(conversationId))
  }

  private groupTopicAllowed(conversationId: string): boolean {
    return this.connection === 'online' && !!this.ws && this.groupTopicTransportAllowed(conversationId) &&
      !this.state.outbox.some((item) => item.groupTopic && item.conversationId === conversationId) &&
      (this.state.groupTopicSends?.[conversationId] ?? 0) < 32
  }

  private advanceTopicGeneration(conversationId: string) {
    this.state.groupTopicSends = { ...this.state.groupTopicSends, [conversationId]: 0 }
    delete this.state.topicRecoverySends?.[conversationId]
    this.topicRecoveryPending.delete(conversationId)
    this.state.groupTopicGenerations = { ...this.state.groupTopicGenerations,
      [conversationId]: (this.state.groupTopicGenerations?.[conversationId] ?? 0) + 1 }
  }

  /** UI supplies only an ID and emoji. All target bindings come from encrypted worker history. */
  async react(conversationId: string, targetId: string, emoji: string) {
    const session = this.draftSession()
    await this.exclusive(async () => {
      this.assertReactionSession(session)
      this.checkCanSend(conversationId)
      this.checkCanReact(conversationId)
      const list = await this.stored(conversationId)
      this.assertReactionSession(session)
      const { core } = this.ready()
      const target = list.find((m) => !m.deleted && !m.reactionEvent && m.kind !== 'notice' && m.id === targetId)
      if (!target) throw new Error('The original message is unavailable')
      const updates = list.flatMap((m) => m.reactionEvent ? [m.reactionEvent] : [])
      const me = this.myAccount()
      const own = reactionStates(updates, target, me).find((r) => r.account === me)
      const nextEmoji = own?.emoji === emoji ? '' : emoji
      const author = target.from === 'me' ? me : target.from
      // A previously verified binding can authorize only removal after verification data disappears.
      const hash = validContentHash(target.contentHash) ? target.contentHash : nextEmoji === '' && own?.verified ? own.hash : undefined
      if (!hash) throw new Error('The original message cannot be verified on this device')
      const identity = splitIdentity(core.identity())
      const update: ReactionUpdate = {
        target: targetId, hash, author, account: me, device: toHex(identity.device),
        at: updates.reduce((at, r) => r.account === me && Number.isSafeInteger(r.at) ? Math.max(at, r.at + 1) : at, Date.now()),
        emoji: nextEmoji, verified: true,
      }
      if (!validReaction(update)) throw new Error('Invalid reaction')
      await this.acceptReaction(conversationId, update, list, session)
    })
    this.assertReactionSession(session)
    void this.flushOutbox()
  }

  private assertReactionSession(session: { accountId: string; epoch: number }) {
    if (this.endingSession || session.epoch !== this.draftEpoch || session.accountId !== this.account?.accountId) {
      throw new Error('The reaction session ended')
    }
  }

  private reactionAllowed(conversationId: string): boolean {
    const conv = this.conv(conversationId)
    return !this.endingSession && !!conv && !conv.status && !conv.request && this.state.pendingCommit?.conversationId !== conversationId &&
      (isGroupView(conv) || !conv.peers.some((p) => this.state.blocked.includes(p)))
  }

  private checkCanReact(conversationId: string) {
    this.checkCanSend(conversationId)
    if (!this.reactionAllowed(conversationId)) throw new Error('Reactions are unavailable')
  }

  private reactionStatus(updates: ReactionUpdate[], records: Map<ReactionUpdate, StoredMessage>, target: StoredMessage): ChatMessage['reactionStatus'] {
    if (target.kind === 'notice') return undefined
    const own = reactionStates(updates, target, this.myAccount()).find((r) => r.account === this.myAccount())
    const record = own && records.get(own)
    return record && (record.status === 'sending' || record.status === 'failed')
      ? { id: record.id, status: record.status, error: record.error } : undefined
  }

  /** The transport gate spans every acceptance write. The caller holds the mutation lock. */
  private async acceptReaction(conversationId: string, update: ReactionUpdate, list: StoredMessage[], session: { accountId: string; epoch: number }) {
    this.assertReactionSession(session)
    const { core } = this.ready()
    const id = toHex(randomId())
    const envelope = core.sendReaction(fromHex(conversationId), fromHex(update.target), fromHex(update.hash), fromHex(update.author), update.emoji, update.at, fromHex(id))
    this.acceptingReactions.add(id)
    this.state.outbox.push({ messageId: id, conversationId, envelope: toBase64(envelope), recipients: this.recipients(conversationId) })
    try {
      await this.recordReaction(conversationId, update, list, id)
      this.assertReactionSession(session)
      await this.persist()
      this.assertReactionSession(session)
    } catch (error) {
      // A rejected action must never become eligible in this or a later flush.
      // Keep the advanced ratchet. Cleanup must not replace the original error.
      this.state.outbox = this.state.outbox.filter((item) => item.messageId !== id)
      await this.setStatus(conversationId, id, 'failed', 'Not accepted on this device. Retry the reaction.').catch(() => undefined)
      await this.persist().catch(() => undefined)
      throw error
    } finally {
      this.acceptingReactions.delete(id)
    }
  }

  private async retryReaction(conversationId: string, messageId: string, session: { accountId: string; epoch: number }) {
    await this.exclusive(async () => {
      this.assertReactionSession(session)
      this.checkCanReact(conversationId)
      const list = await this.stored(conversationId)
      this.assertReactionSession(session)
      const failed = list.find((m) => m.id === messageId && m.status === 'failed' && m.reactionEvent)
      const previous = failed?.reactionEvent
      if (!previous || previous.account !== this.myAccount()) return
      const target = list.find((m) => !m.deleted && m.id === previous.target && m.kind !== 'notice')
      if (!target) throw new Error('The original message is unavailable')
      const updates = list.flatMap((m) => m.reactionEvent ? [m.reactionEvent] : [])
      const own = reactionStates(updates, target, this.myAccount()).find((r) => r.account === this.myAccount())
      if (own !== previous) throw new Error('A newer reaction replaced this update')
      if (!bindingMatches(previous, target, this.myAccount()) && !(previous.emoji === '' && previous.verified && !validContentHash(target.contentHash))) {
        throw new Error('The original message cannot be verified on this device')
      }
      // Retry is a new explicit edit. Retain the failed event and its ordering tombstone.
      const update = { ...previous,
        device: toHex(splitIdentity(this.core!.identity()).device),
        at: updates.reduce((at, r) => r.account === this.myAccount() ? Math.max(at, r.at + 1) : at, Date.now()),
      }
      if (!validReaction(update)) throw new Error('Invalid reaction')
      await this.acceptReaction(conversationId, update, list, session)
    })
    this.assertReactionSession(session)
    void this.flushOutbox()
  }

  private async recordReaction(conversationId: string, update: ReactionUpdate, list?: StoredMessage[], outgoingId?: string) {
    if (!validReaction(update)) return
    const deletionLedger = await this.readDeletions()
    if (deletionLedger.records.some((t) => t.conversation === conversationId && (t.hash ? t.hash === update.hash && t.author === update.author : t.target === update.target))) return
    list ??= await this.stored(conversationId)
    const original = list.find((m) => !m.reactionEvent && m.kind !== 'notice' && m.id === update.target)
    const anchor = list.some((m) => {
      const r = m.reactionEvent
      return r?.verified && r.target === update.target && r.hash === update.hash && r.author === update.author && r.account === update.account
    })
    update.verified = bindingMatches(update, original, this.myAccount()) || (update.emoji === '' && anchor)
    if (list.some((m) => {
      const r = m.reactionEvent
      return r && r.target === update.target && r.hash === update.hash && r.author === update.author &&
        r.account === update.account && r.device === update.device && r.at === update.at && r.emoji === update.emoji
    })) return
    // These worker-only records never enter visible history, unread counts, previews, or receipts.
    list.push({ id: outgoingId ?? '', from: outgoingId ? 'me' : '', kind: 'notice', text: '', sentAt: update.at, status: outgoingId ? 'sending' : 'received', reactionEvent: update })
    await this.putBackupHistory(conversationId, list)
    this.emit({ type: 'messages', conversationId })
  }

  private typingNow(): number {
    return this.typingClock.now()
  }

  /** Order a new visible send after prior composition, not after later upload work. */
  private compositionSentAt(): number {
    const sentAt = Math.max(Date.now(), this.typingSentAt + 1)
    this.typingSentAt = sentAt
    return sentAt
  }

  /** Current typists, resolved from authenticated current group identities. */
  typing(conversationId: string): import('./protocol').Typist[] {
    const conv = this.conv(conversationId)
    if (!conv || conv.status || conv.self || conv.request || this.state.typingIndicators === false || this.connection !== 'online') {
      this.typingLeases.delete(conversationId)
      return []
    }
    const owners = this.deviceAccounts(conversationId)
    const accounts = this.typingLeases.get(conversationId)?.details(this.typingNow(), (device, account) =>
      owners.get(device) === account && account !== this.myAccount() && !this.state.blocked.includes(account)) ?? []
    return accounts.map(({ account, detail }) => ({ account, name: this.nameOf(account), ...detail }))
  }

  private stopTypingForMessage(conversationId: string, from: string, device: string, sentAt: number) {
    const conv = this.conv(conversationId)
    if (from === this.myAccount() || !conv || conv.status || conv.self || conv.request ||
        this.state.blocked.includes(from) || this.state.typingIndicators === false || this.connection !== 'online') return
    const leases = this.typingLeases.get(conversationId) ?? new TypingLeases()
    leases.stopDevice(device, from, sentAt, this.typingNow())
    this.typingLeases.set(conversationId, leases)
    this.publishTyping(conversationId)
    this.scheduleTypingSweep()
  }

  private publishTyping(conversationId: string) {
    const typists = this.typing(conversationId)
    const signature = JSON.stringify(typists)
    if ((this.typingPublished.get(conversationId) ?? '[]') === signature) return
    this.typingPublished.set(conversationId, signature)
    this.emit({ type: 'typing', conversationId, typists })
  }

  private scheduleTypingSweep() {
    this.typingTimer ??= setInterval(() => {
      for (const id of this.typingLeases.keys()) {
        this.publishTyping(id)
        if (this.typingLeases.get(id)?.empty(this.typingNow())) this.typingLeases.delete(id)
      }
      if (!this.typingLeases.size) {
        clearInterval(this.typingTimer)
        this.typingTimer = undefined
      }
    }, 250)
  }

  private clearTyping() {
    clearInterval(this.typingTimer)
    this.typingTimer = undefined
    this.typingLeases.clear()
    this.typingSent.clear()
    this.typingConversation = undefined
    for (const id of this.typingPublished.keys()) this.publishTyping(id)
    this.typingPublished.clear()
  }

  async setTypingIndicators(on: boolean) {
    this.ready()
    await this.exclusive(async () => {
      if (!on && this.typingConversation) await this.sendTypingLocked(this.typingConversation, false)
      this.state.typingIndicators = on
      if (!on) this.clearTyping()
      await this.persist()
    })
    this.emitView()
  }

  /** Best effort only: no typing envelope ever enters the persistent outbox. */
  async setTyping(conversationId: string, active: boolean) {
    await this.exclusive(async () => {
      if (active && this.typingConversation && this.typingConversation !== conversationId) {
        await this.sendTypingLocked(this.typingConversation, false)
      }
      await this.sendTypingLocked(conversationId, active)
    })
  }

  private async sendTypingLocked(conversationId: string, active: boolean) {
    const conv = this.conv(conversationId)
    if (!this.core || !this.account || !conv || conv.status || conv.self || conv.request ||
        conv.channelParentId || awaitingChannelBinding(conv) || this.state.typingIndicators === false || this.connection !== 'online' || this.state.pendingCommit ||
        (conv.peers.length === 1 && this.state.blocked.includes(conv.peers[0]))) return
    const now = this.typingNow()
    const last = this.typingSent.get(conversationId)
    if (active && last?.active && now - last.at < TYPING_REFRESH_MS) return
    if (!active && !last?.active) return
    // Stops must order after starts, even within one millisecond or after a clock change.
    const sentAt = Math.max(Math.ceil(now), this.typingSentAt + 1)
    this.typingSentAt = sentAt
    const envelope = this.core.sendTyping(fromHex(conversationId), active, sentAt, sentAt + TYPING_TTL_MS, randomId())
    // The MLS sender ratchet advances even if delivery subsequently fails.
    await this.persist()
    this.typingSent.set(conversationId, { active, at: now })
    if (active) this.typingConversation = conversationId
    else if (this.typingConversation === conversationId) this.typingConversation = undefined
    // No retries. Silent uses an existing generic delivery option, not a typing marker.
    void this.request((id) => encodeSend(id, envelope, this.recipients(conversationId).map(fromHex), true, [])).catch(() => undefined)
  }

  private async stored(conversationId: string): Promise<StoredMessage[]> {
    const session = this.account ? this.deletionSession() : undefined
    const raw = (await this.store.getJson<StoredMessage[]>(`messages:${conversationId}`)) ?? []
    if (session) this.assertDeletionSession(session)
    if (!this.account) return raw
    this.rememberDeletionOriginals(conversationId, raw)
    let ledger = await this.readDeletions()
    if (ledger.candidates.some((c) => c.conversation === conversationId)) {
      let promoted = false
      ledger = await this.changeDeletions((next) => { promoted = this.mergeDeletionEvidence(next, conversationId, raw); return promoted })
      if (promoted) this.emitDeletionBarrier(conversationId, ledger, raw)
    }
    for (const record of ledger.records.filter((t) => t.conversation === conversationId)) {
      this.applyDeletionEffects(record)
      for (const original of raw.filter((m) => suppresses(record, m, conversationId, this.myAccount()))) this.applyDeletionEffects({ ...record, target: original.id })
    }
    const redacted = this.redactedHistory(conversationId, raw, ledger)
    this.refreshDeletionPreview(conversationId, redacted)
    return redacted
  }

  /**
   * The conversation map entry for an id, via `Object.hasOwn` so that a
   * `__proto__` or `constructor` key cannot resolve to `Object.prototype`
   * (its fields look truthy and a later write would pollute it). Only used
   * for entries before they are written back to.
   */
  private conv(conversationId: string): Conversation | undefined {
    return Object.hasOwn(this.state.conversations, conversationId)
      ? this.state.conversations[conversationId]
      : undefined
  }

  private checkCanSend(conversationId: string) {
    if (this.state.pendingCommit?.conversationId === conversationId) {
      throw new Error('Finishing a group change; try again when you are back online')
    }
    const conv = this.conv(conversationId)
    if (conv?.status) throw new Error("You're no longer in this group")
    if (awaitingChannelBinding(conv)) throw new Error('Channel membership is not verified yet')
    if (conv?.channelParentId && !this.restrictedChannelReady(conv)) throw new Error('Channel sends are paused while group membership is changing')
  }

  /** Shares a location once (FR-LOC-1); it travels only inside MLS. */
  /** The device's token, for requests the worker makes itself (map tiles). */
  token(): string | undefined {
    return this.authRejected ? undefined : this.account?.token
  }

  async sendLocation(conversationId: string, location: LocationInfo) {
    prepareArea(location.latitude, location.longitude, this.token())
    const { core } = this.ready()
    this.checkCanSend(conversationId)
    const checked = safeLocation(location.latitude, location.longitude, location.accuracyM, location.label ?? '')
    if (!checked) throw new Error("That location doesn't look right")
    await this.exclusive(async () => {
      const message: StoredMessage = {
        id: toHex(randomId()),
        from: 'me',
        text: '',
        sentAt: this.compositionSentAt(),
        status: 'sending',
        location: checked,
      }
      const envelope = this.encode(core, conversationId, message)
      this.state.outbox.push({
        messageId: message.id,
        conversationId,
        envelope: toBase64(envelope),
        recipients: this.recipients(conversationId),
      })
      await this.appendMessage(conversationId, message)
      await this.persist()
    })
    void this.flushOutbox()
  }

  // ---- live location (FR-LOC-2/3/6, doc 06 §2) --------------------------------

  private liveProducerAllowed(producer: LiveSession): boolean {
    const binding = producer.binding
    if (!binding || !validContentHash(binding.hash) || !validReplyId(binding.author) || !safeTime(binding.at) || binding.author !== this.myAccount()) return false
    const cache = this.deletionCache
    if (!cache || cache.accountId !== this.account?.accountId || cache.epoch !== this.draftEpoch || this.endingSession) return false
    return !cache.ledger.records.some((record) => suppresses(record, { id: producer.messageId, from: binding.author, contentHash: binding.hash, sentAt: binding.at }, producer.conversationId, this.myAccount()))
  }

  /** The caller holds the mutation lock, or startup has not connected yet. */
  private async reconcileLiveProducers() {
    const session = this.deletionSession()
    await this.readDeletions()
    let changed = false
    const retained: LiveSession[] = []
    for (const producer of this.state.live) {
      if (!producer.binding) {
        try {
          const rows = (await this.store.getJson<StoredMessage[]>('messages:' + producer.conversationId)) ?? []
          this.assertDeletionSession(session)
          const original = rows.find((m) => m.id === producer.messageId && m.from === 'me' && m.live?.sessionId === producer.sessionId && validContentHash(m.contentHash) && safeTime(m.sentAt))
          // Migrate only retained Native evidence. Never hash a normalized row or regenerate content.
          if (original?.contentHash) producer.binding = { hash: original.contentHash, author: this.myAccount(), at: original.sentAt }
        } catch { this.assertDeletionSession(session) }
        changed = true
      }
      if (this.liveProducerAllowed(producer)) retained.push(producer)
      else changed = true
    }
    this.state.live = retained
    if (!retained.length) this.liveFix = undefined
    return changed
  }

  /** Starts sharing in one conversation for a fixed duration or until stopped. */
  async startLive(conversationId: string, durationMs: number | null, location: LocationInfo) {
    const operation = this.deletionSession()
    prepareArea(location.latitude, location.longitude, this.token())
    const { core } = operation
    this.checkCanSend(conversationId)
    if (durationMs !== null && !(LIVE_DURATIONS_MS as readonly number[]).includes(durationMs)) {
      throw new Error('Choose 15 minutes, 1 hour, 8 hours or until stopped')
    }
    const untilStopped = durationMs === null
    const point = safeLocation(location.latitude, location.longitude, location.accuracyM, '')
    if (!point) throw new Error("That location doesn't look right")
    // Replacing a session can wait on storage while the composer starts a newer draft.
    const now = await this.exclusive(async () => { this.assertDeletionSession(operation); return this.compositionSentAt() })
    this.assertDeletionSession(operation)
    await this.stopLive(conversationId)
    await this.exclusive(async () => {
      this.assertDeletionSession(operation)
      const session: LiveSession = {
        sessionId: toHex(randomId()),
        conversationId,
        messageId: toHex(randomId()),
        expiresAt: now + (durationMs ?? MAX_LIVE_DURATION_MS),
        untilStopped,
        lastSentAt: now,
        last: point,
      }
      const message: StoredMessage = {
        id: session.messageId,
        from: 'me',
        text: '',
        sentAt: now,
        status: 'sending',
        live: {
          sessionId: session.sessionId,
          expiresAt: session.expiresAt,
          untilStopped,
          latest: { ...point, at: now },
          ended: false,
        },
      }
      this.state.outbox.push({
        messageId: message.id,
        conversationId,
        envelope: toBase64(this.encode(core, conversationId, message)),
        recipients: this.recipients(conversationId),
      })
      if (validContentHash(message.contentHash)) session.binding = { hash: message.contentHash, author: splitIdentity(core.identity()).account, at: message.sentAt }
      this.state.live.push(session)
      await this.appendMessage(conversationId, message)
      await this.persist()
    })
    this.scheduleLiveSweep()
    void this.flushOutbox()
  }

  /** Forget the cached fix when the page cannot provide foreground updates. */
  pauseLive() {
    this.liveFix = undefined
  }

  /**
   * A new fix from the page. Each running session sends it if it moved
   * enough or a heartbeat is due, and only while online: updates queued
   * offline would arrive stale. Resuming renews the same card, not a new post.
   */
  async liveUpdate(location: LocationInfo) {
    const session = this.deletionSession()
    const generation = this.deletionGeneration
    const point = safeLocation(location.latitude, location.longitude, location.accuracyM, '')
    if (!point) return
    // Kept for the sweep: the page reports only changes, so a move held back
    // by the rate floor, and the heartbeat, go out from there.
    await this.exclusive(async () => {
      this.assertDeletionSession(session)
      if (await this.reconcileLiveProducers()) await this.persist()
    })
    this.assertDeletionSession(session)
    if (!this.state.live.length) return
    this.liveFix = point
    if (this.connection !== 'online') return
    await this.endExpiredLive()
    this.assertDeletionSession(session)
    if (generation !== this.deletionGeneration) return
    let sent = false
    await this.exclusive(async () => {
      const { core } = this.ready()
      this.assertDeletionSession(session)
      if (generation !== this.deletionGeneration) return
      const now = Date.now()
      for (const session of this.state.live) {
        if (!this.liveProducerAllowed(session)) continue
        if (this.state.conversations[session.conversationId]?.status) continue
        if (!updateDue(now, session.lastSentAt, session.last, point)) continue
        const untilStopped = session.untilStopped === true
        const resume = untilStopped && session.expiresAt <= now
        const expiresAt = expiryForUpdate(now, session.expiresAt, untilStopped)
        const messageId = randomId()
        const envelope = core.sendLiveLocation(
          fromHex(session.conversationId),
          fromHex(session.sessionId),
          expiresAt,
          untilStopped,
          true,
          point.latitude,
          point.longitude,
          point.accuracyM,
          now,
          messageId,
        )
        this.state.outbox.push({
          messageId: toHex(messageId),
          conversationId: session.conversationId,
          envelope: toBase64(envelope),
          recipients: this.recipients(session.conversationId),
          // Moving a pin is nothing to wake a phone for.
          silent: true,
        })
        session.expiresAt = expiresAt
        session.lastSentAt = now
        session.last = point
        await this.setLivePoint(
          session.conversationId,
          session.messageId,
          { ...point, at: now },
          expiresAt,
          untilStopped,
          resume,
        )
        sent = true
      }
      if (sent) await this.persist()
    })
    if (sent) void this.flushOutbox()
  }

  /** Stops sharing in a conversation now, telling the others. */
  async stopLive(conversationId: string) {
    const session = this.state.live.find((l) => l.conversationId === conversationId)
    if (!session) return
    await this.exclusive(async () => {
      const now = Date.now()
      this.state.live = this.state.live.filter((l) => l !== session)
      await this.endLiveMessage(conversationId, session.messageId, true)
      const conv = this.state.conversations[conversationId]
      const untilStopped = session.untilStopped === true
      if (this.core && conv && !conv.status && (untilStopped || session.expiresAt > now)) {
        const messageId = randomId()
        const expiresAt = untilStopped ? now + MAX_LIVE_DURATION_MS : session.expiresAt
        const envelope = this.core.sendLiveLocation(
          fromHex(conversationId),
          fromHex(session.sessionId),
          expiresAt,
          untilStopped,
          false,
          0,
          0,
          0,
          now,
          messageId,
        )
        this.state.outbox.push({
          messageId: toHex(messageId),
          conversationId,
          envelope: toBase64(envelope),
          recipients: this.recipients(conversationId),
          silent: true,
        })
      }
      await this.persist()
    })
    this.emitView()
    void this.flushOutbox()
  }

  // ---- calls (ADR-0028) ----------------------------------------------------

  /** STUN and TURN servers for a call, with fresh TURN credentials. */
  async iceServers(): Promise<IceServer[]> {
    const { ice_servers } = await api.iceServers(this.ready().account.token)
    return ice_servers
  }

  /**
   * Sends a signal from the call screen. Offers wake the other person's
   * devices; everything else is silent. Candidates and busy go only to the
   * device they are for; the rest reach every device in the conversation,
   * so this user's other devices stop ringing once one of them answers.
   */
  async callSignal(conversationId: string, signal: CallSignal) {
    if (this.conv(conversationId)?.channelParentId) throw new Error('Calls are not available in private channels')
    if (signal.group) return this.startGroupCall(conversationId, signal)
    const conv = this.group(conversationId)
    if (conv.status || conv.self || conv.peers.length !== 1) throw new Error('Calls work in one-to-one chats')
    if (this.state.blocked.includes(conv.peers[0])) throw new Error('Unblock this contact to call them')
    if (this.connection !== 'online') throw new Error("You're offline")
    const kind = CALL_KINDS.indexOf(signal.kind)
    if (kind < 0) throw new Error('Unknown call signal')
    const session = this.deletionSession()
    const transportEpoch = this.transportEpoch
    await this.exclusive(async () => {
      this.assertDeletionSession(session)
      if (this.connection !== 'online' || this.transportEpoch !== transportEpoch) throw new Error('The call connection ended')
      const { core } = this.ready()
      const messageId = randomId()
      const now = Date.now()
      const envelope = core.sendCall(
        fromHex(conversationId),
        fromHex(signal.callId),
        kind,
        signal.sdp ?? '',
        signal.candidate ?? '',
        signal.video ?? false,
        signal.toDevice ? fromHex(signal.toDevice) : new Uint8Array(),
        false,
        now,
        messageId,
      )
      // Offers with a device are ICE restarts in a call under way.
      const direct = signal.toDevice && (signal.kind === 'candidate' || signal.kind === 'busy' || signal.kind === 'offer')
      this.state.outbox.push({
        messageId: toHex(messageId),
        conversationId,
        envelope: toBase64(envelope),
        recipients: direct ? [signal.toDevice!] : this.recipients(conversationId),
        silent: signal.kind !== 'offer' || !!direct,
      })
      await this.trackCall(conversationId, signal, true, true, now)
      await this.persist()
    })
    void this.flushOutbox()
  }

  /** Tells the group a call started in its LiveKit room (ADR-0031). */
  private async startGroupCall(conversationId: string, signal: CallSignal) {
    const conv = this.group(conversationId)
    if (conv.status || conv.self || !this.isGroupConversation(conv)) throw new Error('Group calls work in groups')
    if (signal.kind !== 'offer') return
    if (this.connection !== 'online') throw new Error("You're offline")
    const session = this.deletionSession()
    const transportEpoch = this.transportEpoch
    await this.exclusive(async () => {
      this.assertDeletionSession(session)
      if (this.connection !== 'online' || this.transportEpoch !== transportEpoch) throw new Error('The call connection ended')
      const { core } = this.ready()
      const messageId = randomId()
      const now = Date.now()
      const envelope = core.sendCall(
        fromHex(conversationId),
        fromHex(signal.callId),
        CALL_KINDS.indexOf('offer'),
        '',
        '',
        signal.video ?? false,
        new Uint8Array(),
        true,
        now,
        messageId,
      )
      this.state.outbox.push({
        messageId: toHex(messageId),
        conversationId,
        envelope: toBase64(envelope),
        recipients: this.recipients(conversationId),
      })
      await this.noteGroupCall(conv, signal, 'You', now)
      await this.persist()
    })
    void this.flushOutbox()
  }

  /** Remembers a group call and notes it in the conversation (under the lock). */
  private async noteGroupCall(conv: Conversation, signal: CallSignal, by: string, at: number) {
    this.state.groupCalls ??= {}
    this.state.groupCalls[conv.id] = { callId: signal.callId, video: !!signal.video, startedAt: at }
    await this.appendMessage(conv.id, {
      id: toHex(randomId()),
      from: '',
      kind: 'notice',
      text: `${signal.video ? '🎥' : '📞'} ${by} started a group ${signal.video ? 'video' : 'voice'} call`,
      sentAt: at,
      status: 'received',
    })
  }

  private isGroupConversation(conv: Conversation): boolean {
    return conv.name !== undefined || conv.peers.length > 1
  }

  /** A LiveKit URL and room token for a group call (ADR-0031). */
  async groupCallJoin(conversationId: string, callId: string): Promise<{ url: string; token: string }> {
    const conv = this.group(conversationId)
    if (conv.channelParentId) throw new Error('Calls are not available in private channels')
    if (conv.status || !this.isGroupConversation(conv)) throw new Error('Group calls work in groups')
    return api.callJoin(this.ready().account.token, toBase64(fromHex(conversationId)), toBase64(fromHex(callId)))
  }

  /** The group's latest call, if people are still in it. */
  async groupCallStatus(
    conversationId: string,
  ): Promise<{ callId: string; video: boolean; participants: number } | undefined> {
    const call = this.state.groupCalls?.[conversationId]
    if (!call || Date.now() - call.startedAt > 12 * 3600_000) return undefined
    const { participants } = await api.callStatus(
      this.ready().account.token,
      toBase64(fromHex(conversationId)),
      toBase64(fromHex(call.callId)),
    )
    return participants > 0 ? { ...call, participants } : undefined
  }

  /** Display names of a conversation's member devices (hex), for call tiles. */
  deviceNames(conversationId: string): Record<string, string> {
    const { core } = this.ready()
    const me = this.myAccount()
    const names: Record<string, string> = {}
    for (const m of core.members(fromHex(conversationId)) as Uint8Array[]) {
      const { account, device } = splitIdentity(m)
      names[toHex(device)] = account === me ? 'You' : this.nameOf(account)
    }
    return names
  }

  /**
   * Encrypts (send) or decrypts (receive) one RTP sender's or receiver's
   * encoded frames with the call's SFrame keys (ADR-0030).
   */
  attachMedia(readable: ReadableStream, writable: WritableStream, options: MediaTransformOptions) {
    const session = this.callMedia(options.conversationId, options.callId)
    const seal =
      options.direction === 'send'
        ? (data: Uint8Array, clear: number) => session.encrypt(data, clear)
        : (data: Uint8Array, clear: number) => session.decrypt(data, clear)
    void readable
      .pipeThrough(frameTransform(options, seal))
      .pipeTo(writable)
      .catch(() => undefined)
  }

  private callMedia(conversationId: string, callId: string): CallMedia {
    if (this.endedCalls.has(callId)) {
      throw new Error('this call already ended on this device')
    }
    const known = this.media.get(callId)
    if (known) {
      if (known.conversationId !== conversationId) throw new Error('call belongs to another conversation')
      return known.media
    }
    const conv = this.state.conversations[conversationId]
    if (!conv || conv.status || conv.self || conv.peers.length === 0) throw new Error('No call in this conversation')
    if (!/^[0-9a-f]{32}$/.test(callId)) throw new Error('malformed call id')
    const media = new CallMedia()
    this.ready().core.installCallKeys(fromHex(conversationId), fromHex(callId), media)
    this.media.set(callId, { conversationId, media, createdAt: Date.now() })
    this.callTimer ??= setInterval(() => void this.sweepCalls(), 15_000)
    return media
  }

  /** After an epoch change: calls in the conversation move to the new epoch's keys. */
  private refreshCallKeys(conversationId: string) {
    for (const [callId, entry] of this.media) {
      if (entry.conversationId !== conversationId) continue
      try {
        this.core!.installCallKeys(fromHex(conversationId), fromHex(callId), entry.media)
      } catch (e) {
        console.warn('updating call keys failed', e)
      }
    }
  }

  private forgetMedia(callId: string) {
    this.media.get(callId)?.media.free()
    this.media.delete(callId)
    this.endedCalls.add(callId)
  }

  /** A signal from the other person or another of our devices (under the lock). */
  private async applyCall(conv: Conversation, mine: boolean, device: string, sentAt: number, signal: CallSignal) {
    const now = Date.now()
    const thisDevice = deviceHex(this.ready().account.deviceId)
    const forThis = !signal.toDevice || signal.toDevice === thisDevice
    const known = this.calls.get(signal.callId)
    if (known && known.conversationId !== conv.id) return
    if (signal.kind === 'offer' && known) {
      // An ICE restart in a call under way (ADR-0028), for this device.
      if (known.answeredAt !== undefined && !mine && signal.toDevice === thisDevice) {
        this.emit({
          type: 'call',
          signal: { ...signal, conversationId: conv.id, title: this.title(conv), fromDevice: device },
        })
      }
      return
    }
    if (signal.kind !== 'offer' && !known) return
    if ((signal.kind === 'candidate' || signal.kind === 'busy') && !forThis) return
    const outgoing = known?.outgoing ?? mine
    await this.trackCall(conv.id, signal, mine, false, now)
    if (signal.kind === 'offer' && !mine && (now - sentAt > STALE_OFFER_MS || conv.request)) {
      // Delivered too late to ring, or from someone not accepted yet.
      await this.endCall(signal.callId, 'timeout', false)
      return
    }
    // Calls placed on another of our devices are that device's business;
    // for calls to us, our other devices' answers stop the ringing here.
    if (outgoing && mine) return
    if (!mine && !forThis) return
    this.emit({
      type: 'call',
      signal: { ...signal, conversationId: conv.id, title: this.title(conv), fromDevice: device, elsewhere: mine },
    })
  }

  /** Keeps the call log up to date with a signal sent or received (under the lock). */
  private async trackCall(conversationId: string, signal: CallSignal, mine: boolean, here: boolean, now: number) {
    const call = this.calls.get(signal.callId)
    if (signal.kind === 'offer') {
      if (call) return
      this.calls.set(signal.callId, { conversationId, outgoing: mine, video: !!signal.video, startedAt: now })
      this.callTimer ??= setInterval(() => void this.sweepCalls(), 15_000)
      return
    }
    if (!call) return
    if (signal.kind === 'answer') {
      call.answeredAt ??= now
      if (mine && !here && !call.outgoing) call.elsewhere = 'answered'
    } else if (signal.kind === 'decline') {
      if (mine && !here && !call.outgoing) call.elsewhere = 'declined'
      await this.endCall(signal.callId, 'decline', mine)
    } else if (signal.kind === 'hangup' || signal.kind === 'busy') {
      await this.endCall(signal.callId, signal.kind, mine)
    }
  }

  /** Leaves a notice for a call that ended (under the lock). */
  private async endCall(callId: string, end: CallEnd, byMe: boolean) {
    const call = this.calls.get(callId)
    this.forgetMedia(callId)
    if (!call) return
    this.calls.delete(callId)
    const conv = this.state.conversations[call.conversationId]
    if (!conv) return
    const now = Date.now()
    const { text, missed } = callNotice(call, end, byMe, now)
    await this.appendMessage(call.conversationId, {
      id: toHex(randomId()),
      from: '',
      kind: 'notice',
      text,
      sentAt: now,
      status: 'received',
    })
    if (missed) {
      conv.unread = (conv.unread ?? 0) + 1
      conv.lastText = text
      conv.lastAt = Math.max(conv.lastAt, now)
      this.emitView()
    }
  }

  /** Unanswered calls nobody hung up end as missed. */
  private async sweepCalls() {
    const now = Date.now()
    const due = [...this.calls].filter(([, c]) => c.answeredAt === undefined && now - c.startedAt > GIVE_UP_MS)
    if (due.length > 0) {
      await this.exclusive(async () => {
        for (const [id] of due) await this.endCall(id, 'timeout', false)
        await this.persist()
      })
    }
    // Keys of calls that never got going (e.g. the camera was refused).
    for (const [callId, entry] of this.media) {
      if (!this.calls.has(callId) && now - entry.createdAt > GIVE_UP_MS) this.forgetMedia(callId)
    }
    if (this.calls.size === 0 && this.media.size === 0) {
      clearInterval(this.callTimer)
      this.callTimer = undefined
    }
  }

  /** Moves the point and refreshes its lease (under the lock). */
  private async setLivePoint(
    conversationId: string,
    messageId: string,
    latest: LocationInfo & { at: number },
    expiresAt: number,
    untilStopped: boolean,
    resume = false,
  ) {
    const list = await this.stored(conversationId)
    const message = list.find((m) => m.id === messageId)
    if (!message?.live || (message.live.ended && !resume) || message.live.stopped) return
    message.live.ended = false
    message.live.latest = latest
    message.live.expiresAt = expiresAt
    message.live.untilStopped = untilStopped
    await this.putBackupHistory(conversationId, list)
    this.emit({ type: 'messages', conversationId })
  }

  /** Ends a live message and forgets its point (doc 06: discard at the end). Under the lock. */
  private async endLiveMessage(conversationId: string, messageId: string, stopped = false) {
    const list = await this.stored(conversationId)
    const message = list.find((m) => m.id === messageId)
    if (!message?.live) return false
    const changed = !message.live.ended || message.live.latest !== undefined || (stopped && !message.live.stopped)
    if (!changed) return false
    message.live.ended = true
    message.live.latest = undefined
    if (stopped) message.live.stopped = true
    await this.putBackupHistory(conversationId, list)
    this.emit({ type: 'messages', conversationId })
    return true
  }

  /** Expires timed sessions and clears points whose rolling leases ran out. */
  private async endExpiredLive() {
    const now = Date.now()
    if (!this.state.live.some((l) => l.expiresAt <= now) && !this.state.liveSeen.some((l) => l.expiresAt <= now)) return
    let changed = false
    await this.exclusive(async () => {
      const expiredLive = this.state.live.filter((l) => l.expiresAt <= now)
      const expiredSeen = this.state.liveSeen.filter((l) => l.expiresAt <= now)
      if (expiredLive.length === 0 && expiredSeen.length === 0) return
      for (const l of [...expiredLive, ...expiredSeen]) {
        changed = (await this.endLiveMessage(l.conversationId, l.messageId)) || changed
      }
      // Keep until-stopped sender sessions so they can resume when the page opens.
      // Their expired cards must not trigger storage writes on every later sweep.
      changed = changed || expiredLive.some((l) => !l.untilStopped) || expiredSeen.length > 0
      this.state.live = this.state.live.filter((l) => l.untilStopped === true || l.expiresAt > now)
      this.state.liveSeen = this.state.liveSeen.filter((l) => l.expiresAt > now)
      if (changed) await this.persist()
    })
    if (changed) this.emitView()
  }

  private scheduleLiveSweep() {
    this.liveTimer ??= setInterval(() => {
      if (this.liveFix && this.state.live.length > 0) void this.liveUpdate(this.liveFix)
      else void this.endExpiredLive()
      if (this.state.live.length === 0 && this.state.liveSeen.length === 0) {
        clearInterval(this.liveTimer)
        this.liveTimer = undefined
      }
    }, 15_000)
  }

  /** A received live-location start, update or stop (under the lock). */
  private async applyLive(
    conversationId: string,
    from: string,
    mine: boolean,
    messageId: string,
    sentAt: number,
    view: LiveLocationView,
    reference: Pick<StoredMessage, 'contentHash' | 'replyTo' | 'replyToHash'> = {},
  ) {
    const sessionId = view.sessionId.length === 16 ? toHex(view.sessionId) : undefined
    const place = view.location
    const ledger = await this.readDeletions()
    if (ledger.records.some((t) => t.conversation === conversationId && t.author === from && t.liveSession === sessionId)) { place?.free(); return }
    const point = place && safeLocation(place.latitude, place.longitude, place.accuracyM, '')
    if (point) prepareArea(point.latitude, point.longitude, this.token())
    place?.free()
    if (!sessionId || !plausibleExpiry(view.expiresAtMs, sentAt)) return
    const list = await this.stored(conversationId)
    const sender = mine ? 'me' : from
    // Only the session's own sender can move or stop it.
    const shown = list.find((m) => m.live?.sessionId === sessionId && m.from === sender)
    if (shown?.live) {
      if ((shown.live.untilStopped === true) !== view.untilStopped) return
      if (view.stopped) {
        await this.endLiveMessage(conversationId, shown.id, true)
        this.state.liveSeen = this.state.liveSeen.filter(
          (l) => l.conversationId !== conversationId || l.messageId !== shown.id,
        )
        return
      }
      const now = Date.now()
      if (shown.live.stopped || view.expiresAtMs <= now) return
      if (
        shown.live.ended &&
        !canResumeUntilStopped(shown.live.ended, shown.live.stopped ?? false, view.untilStopped, view.expiresAtMs, now)
      ) {
        return
      }
      if (point && sentAt > (shown.live.latest?.at ?? 0)) {
        await this.setLivePoint(
          conversationId,
          shown.id,
          { ...point, at: sentAt },
          view.expiresAtMs,
          view.untilStopped,
          shown.live.ended,
        )
        const seen = this.state.liveSeen.find((l) => l.conversationId === conversationId && l.messageId === shown.id)
        if (seen) seen.expiresAt = view.expiresAtMs
        else {
          this.state.liveSeen.push({ conversationId, messageId: shown.id, expiresAt: view.expiresAtMs })
          this.scheduleLiveSweep()
        }
      }
      return
    }
    if (view.stopped || !point) return
    const ended = view.expiresAtMs <= Date.now()
    const conv = this.state.conversations[conversationId]
    if (!mine && conv) {
      conv.unread = (conv.unread ?? 0) + 1
      if (!conv.request) this.queueReceipt(conversationId, 'delivered', messageId)
    }
    await this.appendMessage(conversationId, {
      id: messageId,
      from: sender,
      text: '',
      ...reference,
      sentAt,
      status: mine ? 'sent' : 'received',
      live: {
        sessionId,
        expiresAt: view.expiresAtMs,
        untilStopped: view.untilStopped,
        latest: ended ? undefined : { ...point, at: sentAt },
        ended,
      },
    })
    if (!ended) {
      this.state.liveSeen.push({ conversationId, messageId, expiresAt: view.expiresAtMs })
      this.scheduleLiveSweep()
    }
    return true
  }

  /** A device-local read. A late UI response must not replace newer typing. */
  async getDraft(conversationId: string): Promise<Draft> {
    const session = this.draftSession()
    return this.exclusive(async () => {
      this.assertDraftSession(session)
      if (!this.conv(conversationId)) throw new Error('Conversation not found')
      const draft = await this.readDraft(conversationId, session.accountId)
      this.assertDraftSession(session)
      return this.conv(conversationId)?.status ? { text: '', revision: draft.revision } : draft
    })
  }

  /** CAS is serialized within this engine only. It does not synchronize tabs. */
  async saveDraft(conversationId: string, text: string, expectedRevision: number): Promise<DraftSave> {
    const session = this.draftSession()
    if (typeof text !== 'string') throw new Error('Draft text must be a string')
    this.requireDraftRevision(expectedRevision)
    return this.exclusive(async () => {
      this.assertDraftSession(session)
      const conv = this.conv(conversationId)
      if (!conv || conv.status) throw new Error('This conversation cannot accept a draft')
      const current = await this.readDraft(conversationId, session.accountId)
      this.assertDraftSession(session)
      if (current.revision !== expectedRevision) return { applied: false, draft: current }
      const draft = { text, revision: this.nextDraftRevision(current.revision) }
      await this.store.putJson(this.draftKey(conversationId, session.accountId), draft)
      this.assertDraftSession(session)
      this.emit({ type: 'draft', conversationId, draft })
      return { applied: true, draft }
    })
  }

  private draftSession() {
    return { accountId: this.ready().account.accountId, epoch: this.draftEpoch }
  }

  private assertDraftSession(session: { accountId: string; epoch: number }) {
    if (session.epoch !== this.draftEpoch || session.accountId !== this.account?.accountId) throw new Error('The draft session ended')
  }

  private draftKey(conversationId: string, accountId: string) {
    return `draft:${accountId}:${conversationId}`
  }

  private requireDraftRevision(revision: number) {
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Invalid draft revision')
  }

  private nextDraftRevision(revision: number) {
    this.requireDraftRevision(revision)
    if (revision === Number.MAX_SAFE_INTEGER) throw new Error('Draft revision limit reached')
    return revision + 1
  }

  private async readDraft(conversationId: string, accountId: string): Promise<Draft> {
    const saved = await this.store.getJson<Draft>(this.draftKey(conversationId, accountId))
    const fence = Object.hasOwn(this.state.draftClears, conversationId) ? this.state.draftClears[conversationId] : 0
    this.requireDraftRevision(fence)
    if (!saved) return { text: '', revision: fence }
    this.requireDraftRevision(saved.revision)
    if (typeof saved.text !== 'string') throw new Error('Invalid saved draft')
    return saved.revision > fence ? saved : { text: '', revision: fence }
  }

  /** Caller owns the engine lock and persists the fence with its lifecycle change. */
  private async invalidateDraft(conversationId: string) {
    const draft = await this.readDraft(conversationId, this.ready().account.accountId)
    const cleared = { text: '', revision: this.nextDraftRevision(draft.revision) }
    this.state.draftClears[conversationId] = cleared.revision
    this.draftChanges.set(conversationId, cleared)
  }

  async sendText(conversationId: string, text: string, replyTo?: string, draftRevision?: number): Promise<TextSent> {
    const { core } = this.ready()
    const session = this.draftSession()
    if (draftRevision !== undefined) this.requireDraftRevision(draftRevision)
    const result = await this.exclusive(async (): Promise<TextSent> => {
      this.assertDraftSession(session)
      this.checkCanSend(conversationId)
      if (!this.conv(conversationId)) throw new Error('Conversation not found')
      const current = draftRevision === undefined ? undefined : await this.readDraft(conversationId, session.accountId)
      this.assertDraftSession(session)
      // Keep the stop and message ahead of typing requests from a newer draft.
      await this.sendTypingLocked(conversationId, false)
      const messageId = randomId()
      const sentAt = this.compositionSentAt()
      const target = replyTo && (await this.stored(conversationId)).find((m) => !m.deleted && m.id === replyTo && m.kind !== 'notice')
      if (replyTo && (!validReplyId(replyTo) || !target)) throw new Error('The reply target is not in this conversation')
      if (target && !validContentHash(target.contentHash)) throw new Error('The original message cannot be verified on this device. Cancel the reply and send a new message.')
      const message: StoredMessage = {
        id: toHex(messageId), from: 'me', text, replyTo,
        replyToHash: target ? target.contentHash : undefined, sentAt, status: 'sending',
      }
      const envelope = this.encode(core, conversationId, message)
      this.acceptingText.add(message.id)
      this.state.outbox.push({
        messageId: toHex(messageId),
        conversationId,
        envelope: toBase64(envelope),
        recipients: this.recipients(conversationId),
      })
      try {
        await this.appendMessage(conversationId, message)
        // The ratchet advanced: persist before anything leaves the device.
        this.assertDraftSession(session)
        return await this.persistDraftAcceptance(conversationId, text, draftRevision, current, session.accountId)
      } catch (error) {
        // Never transmit an action that the UI saw rejected. Keep the advanced ratchet.
        this.state.outbox = this.state.outbox.filter((item) => item.messageId !== message.id)
        await this.setStatus(conversationId, message.id, 'failed', 'Not accepted on this device. Try again.').catch(() => undefined)
        throw error
      } finally {
        this.acceptingText.delete(message.id)
      }
    })
    void this.flushOutbox()
    return result
  }

  /** The caller holds the engine lock and has added the outbox or upload-resume entry. */
  private async persistDraftAcceptance(conversationId: string, text: string, draftRevision: number | undefined, current: Draft | undefined, accountId: string): Promise<TextSent> {
    const consumed = current !== undefined && current.revision === draftRevision && current.text.trim() === text.trim()
    const previousFence = this.state.draftClears[conversationId]
    const previousChange = this.draftChanges.get(conversationId)
    if (consumed) {
      const cleared = { text: '', revision: this.nextDraftRevision(current.revision) }
      this.state.draftClears[conversationId] = cleared.revision
      this.draftChanges.set(conversationId, cleared)
    }
    try {
      // The local send queue and clearing fence share this encrypted app record.
      await this.persist()
    } catch (error) {
      if (consumed) {
        if (previousFence === undefined) delete this.state.draftClears[conversationId]
        else this.state.draftClears[conversationId] = previousFence
        if (previousChange === undefined) this.draftChanges.delete(conversationId)
        else this.draftChanges.set(conversationId, previousChange)
      }
      throw error
    }
    if (consumed) {
      // Cleanup is best effort. A durable accepted send must remain accepted.
      await this.store.deleteBytes(this.draftKey(conversationId, accountId)).catch(() => undefined)
    }
    if (!current) return {}
    if (!consumed) return { draft: current }
    const consumedRevision = this.state.draftClears[conversationId]
    return { draft: { text: '', revision: consumedRevision }, consumedRevision }
  }

  /**
   * Sends a message again after it failed for good: re-encrypted for the
   * group as it is now, under the same message id.
   */
  async retryMessage(conversationId: string, messageId: string) {
    const session = this.draftSession()
    const conv = this.group(conversationId)
    if (conv.status) throw new Error("You're no longer in this conversation")
    const failed = (await this.stored(conversationId)).find((m) => !m.deleted && m.id === messageId && m.status === 'failed')
    this.assertReactionSession(session)
    if (failed?.reactionEvent) return this.retryReaction(conversationId, messageId, session)
    if (failed?.file && !failed.file.blobId) {
      // Reserve durable work and publish sending under one lock. Reconnect
      // cleanup must not observe the reservation with the old failed status.
      await this.exclusive(async () => {
        this.state.transfers = this.state.transfers.filter((transfer) => transfer.messageId !== messageId)
        this.state.transfers.push({ conversationId, messageId, kind: 'upload' })
        await this.persist()
        await this.setStatus(conversationId, messageId, 'sending')
      })
      void this.uploadAndSend(conversationId, messageId)
      return
    }
    await this.exclusive(async () => {
      this.assertReactionSession(session)
      const list = await this.stored(conversationId)
      this.assertReactionSession(session)
      const { core } = this.ready()
      const message = list.find((m) => !m.deleted && m.id === messageId && m.from === 'me' && m.status === 'failed')
      if (!message) return
      const envelope = this.encode(core, conversationId, message)
      if (message.live && validContentHash(message.contentHash)) {
        const producer = this.state.live.find((l) => l.conversationId === conversationId && l.messageId === messageId && l.sessionId === message.live!.sessionId)
        if (producer) producer.binding = { hash: message.contentHash, author: splitIdentity(core.identity()).account, at: message.live.untilStopped ? message.live.expiresAt - MAX_LIVE_DURATION_MS : message.sentAt }
      }
      this.state.outbox.push({
        messageId,
        conversationId,
        envelope: toBase64(envelope),
        recipients: this.recipients(conversationId),
      })
      message.status = 'sending'
      message.error = undefined
      await this.putBackupHistory(conversationId, list)
      await this.persist()
    })
    this.emit({ type: 'messages', conversationId })
    void this.flushOutbox()
  }

  /** Encrypts one of our messages for the group as it is now. */
  private encode(core: CoreClient, conversationId: string, m: StoredMessage): Uint8Array {
    const envelope = this.encodeBody(core, conversationId, m)
    // No other send can run between encryption and this getter: the caller holds the lock.
    m.contentHash = hashHex(core.lastSentContentHash)
    return envelope
  }

  private encodeBody(core: CoreClient, conversationId: string, m: StoredMessage): Uint8Array {
    if (m.deleted) throw new Error('The message was deleted')
    const id = fromHex(m.id)
    if (m.replyTo && (!validReplyId(m.replyTo) || !validContentHash(m.replyToHash))) {
      throw new Error('The original message cannot be verified on this device. Cancel the reply and send a new message.')
    }
    const replyTo = m.replyTo ? fromHex(m.replyTo) : undefined
    const replyToHash = m.replyToHash ? fromHex(m.replyToHash) : undefined
    if (m.live) {
      const p = m.live.latest
      return core.sendLiveLocation(
        fromHex(conversationId),
        fromHex(m.live.sessionId),
        m.live.expiresAt,
        m.live.untilStopped === true,
        !!p,
        p?.latitude ?? 0,
        p?.longitude ?? 0,
        p?.accuracyM ?? 0,
        m.live.untilStopped === true ? m.live.expiresAt - MAX_LIVE_DURATION_MS : m.sentAt,
        id,
      )
    }
    if (m.location) {
      const l = m.location
      return core.sendLocation(fromHex(conversationId), l.latitude, l.longitude, l.accuracyM, l.label ?? '', m.sentAt, id, replyTo, replyToHash)
    }
    if (!m.file) return core.sendText(fromHex(conversationId), m.text, m.sentAt, id, replyTo, replyToHash)
    const f = m.file
    if (!f.blobId) throw new Error('not uploaded yet')
    const view = new AttachmentView(
      fromHex(f.blobId),
      fromBase64(f.key),
      fromBase64(f.digest),
      f.size,
      f.mime,
      f.name,
      f.width ?? 0,
      f.height ?? 0,
      f.thumbnail ? fromBase64(f.thumbnail) : new Uint8Array(),
      m.text,
      f.durationMs ?? 0,
      !!f.voiceNote,
    )
    try {
      return core.sendAttachment(fromHex(conversationId), view, m.sentAt, id, replyTo, replyToHash)
    } finally {
      view.free()
    }
  }

  // ---- images and files (ADR-0024) -------------------------------------------

  /**
   * Sends a photo or file: photos are re-drawn without their metadata, the
   * file is sealed under a new key and kept here sealed, then uploaded; the
   * key goes to the group in an MLS message.
   */
  async sendFile(conversationId: string, file: File, caption: string, media?: MediaInfo, draftRevision?: number, rejoinGeneration?: string): Promise<TextSent> {
    const session = this.draftSession()
    if (draftRevision !== undefined) this.requireDraftRevision(draftRevision)
    this.checkCanSend(conversationId)
    if (file.size === 0) throw new Error('That file is empty')
    if (file.size > MAX_ATTACHMENT_BYTES) throw new Error('Files can be up to 100 MB')
    // Capture the user action before preparation and upload can overlap a newer draft.
    const { sentAt, membershipEpoch } = await this.exclusive(async () => {
      this.assertDraftSession(session)
      const conv = this.conv(conversationId)
      if (!conv) throw new Error('Conversation not found')
      this.checkCanSend(conversationId)
      if (rejoinGeneration !== undefined && rejoinGeneration !== (this.state.rejoinAccepted?.[conversationId]?.welcomeId ?? '')) {
        throw new Error('Group membership changed while preparing this file. Review the group and try again.')
      }
      return { sentAt: this.compositionSentAt(), membershipEpoch: this.ordinaryRejoinGroup(conv)
        ? this.core!.membershipEpoch(fromHex(conversationId)) : undefined }
    })
    const image = await prepareImage(file, this.state.media.quality)
    // Clips: where they were filmed is blanked (ADR-0024).
    const data = image?.data ?? (isMp4(file.type) ? await scrubMp4(file) : file)
    if (data.size > MAX_ATTACHMENT_BYTES) throw new Error('Files can be up to 100 MB')
    const key = crypto.getRandomValues(new Uint8Array(32))
    const sealed = await sealFile(data, key)
    const mime = image?.mime ?? safeMime(file.type)
    const clip = !image && isPlayable(mime) ? media : undefined
    const thumbnail = image?.thumbnail ?? (clip?.thumbnail && clip.thumbnail.length <= MAX_THUMB_BYTES ? clip.thumbnail : undefined)
    const size = image ? { width: image.width, height: image.height } : safeSize(clip?.width, clip?.height)
    const name = safeName(image && image.data !== file ? renamed(file.name, mime) : file.name)
    const messageId = toHex(randomId())
    const result = await this.exclusive(async () => {
      this.assertDraftSession(session)
      this.checkCanSend(conversationId)
      if (membershipEpoch !== undefined && this.core!.membershipEpoch(fromHex(conversationId)) !== membershipEpoch) {
        throw new Error('Group membership changed while preparing this file. Review the group and try again.')
      }
      const current = draftRevision === undefined ? undefined : await this.readDraft(conversationId, session.accountId)
      this.assertDraftSession(session)
      const message: StoredMessage = {
        id: messageId,
        from: 'me',
        text: caption,
        sentAt,
        status: 'sending',
        file: {
          name,
          mime,
          size: sealed.size,
          ...size,
          thumbnail: thumbnail?.length ? toBase64(thumbnail) : undefined,
          durationMs: safeDuration(clip?.durationMs),
          voiceNote: clip?.voiceNote && mime.startsWith('audio/') ? true : undefined,
          downloaded: true,
          key: toBase64(key),
          digest: toBase64(sealed.digest),
        },
      }
      const previousTransfers = this.state.transfers
      let historyStored = false
      try {
        await this.store.putFile(messageId, sealed.body)
        await this.appendMessage(conversationId, message)
        historyStored = true
        this.assertDraftSession(session)
        this.state.transfers = [...previousTransfers, { conversationId, messageId, kind: 'upload' }]
        return await this.persistDraftAcceptance(conversationId, caption, draftRevision, current, session.accountId)
      } catch (error) {
        this.state.transfers = previousTransfers
        if (historyStored) {
          // Keep the sealed body for explicit retry; never leave an unqueued sending card.
          await this.setStatus(conversationId, messageId, 'failed', 'Not accepted on this device. Try again.').catch(() => undefined)
        } else {
          await this.store.putFile(messageId, undefined).catch(() => undefined)
        }
        throw error
      }
    })
    void this.uploadAndSend(conversationId, messageId)
    return result
  }

  /** Remembers a transfer to resume, or forgets it (`add` false). */
  private async trackTransfer(conversationId: string, messageId: string, kind: 'upload' | 'download', add: boolean) {
    const session = this.deletionSession()
    await this.exclusive(async () => {
      this.assertDeletionSession(session)
      if (add && kind === 'download') await this.assertReadable(conversationId, messageId, session)
      if (add && kind === 'upload' && !(await this.uploadSource(conversationId, messageId, session))?.file) return
      this.assertDeletionSession(session)
      const others = this.state.transfers.filter((t) => t.messageId !== messageId)
      this.state.transfers = add ? [...others, { conversationId, messageId, kind }] : others
      await this.persist()
    })
  }

  /** Updates one stored attachment's details under the lock. */
  private async updateFile(conversationId: string, messageId: string, change: Partial<StoredFile>) {
    const session = this.deletionSession()
    await this.exclusive(async () => {
      this.assertDeletionSession(session)
      const list = await this.stored(conversationId)
      this.assertDeletionSession(session)
      const message = list.find((m) => m.id === messageId)
      if (message?.deleted && 'uploadId' in change) {
        const source = await this.uploadSource(conversationId, messageId, session)
        if (source?.file) {
          Object.assign(source.file, change)
          const { text, sentAt, replyTo, replyToHash, file } = source
          await this.registerHiddenSend(conversationId, messageId)
          await this.store.putJson('hidden-send:' + conversationId + ':' + messageId, { text, sentAt, replyTo, replyToHash, file })
          this.assertDeletionSession(session)
        }
        return
      }
      if (!message?.file || message.deleted) return
      Object.assign(message.file, change)
      await this.putBackupHistory(conversationId, list)
    })
  }

  private progress(conversationId: string, messageId: string): transfers.Progress {
    const session = this.deletionSession()
    const generation = this.deletionGeneration
    return (done, total) => {
      if (generation !== this.deletionGeneration || this.endingSession || session.epoch !== this.draftEpoch || session.accountId !== this.account?.accountId) return
      this.emit({ type: 'progress', conversationId, messageId, done, total })
    }
  }

  /** Picks up uploads and downloads cut short by a reload or lost connection. */
  private resumeTransfers() {
    for (const t of this.state.transfers) {
      if (t.kind === 'upload') void this.uploadAndSend(t.conversationId, t.messageId)
      else void this.fetchAttachment(t.conversationId, t.messageId).catch(() => undefined)
    }
  }

  private async uploadSource(conversationId: string, messageId: string, session: ReturnType<Engine['deletionSession']>): Promise<StoredMessage | undefined> {
    this.assertDeletionSession(session)
    const current = (await this.stored(conversationId)).find((m) => m.id === messageId)
    this.assertDeletionSession(session)
    if (!current?.deleted) return current
    const capsule = await this.store.getJson<Pick<StoredMessage, 'text' | 'sentAt' | 'replyTo' | 'replyToHash' | 'file'>>('hidden-send:' + conversationId + ':' + messageId)
    const ledger = await this.readDeletions()
    this.assertDeletionSession(session)
    if (!capsule || !this.state.transfers.some((t) => t.kind === 'upload' && t.conversationId === conversationId && t.messageId === messageId) || ledger.records.some((t) => t.scope === 'everyone' && suppresses(t, current, conversationId, this.myAccount()))) return undefined
    return { ...capsule, id: messageId, from: 'me', status: 'sending' }
  }

  private async uploadAndSend(conversationId: string, messageId: string) {
    if (this.inflight.has(messageId)) return
    const session = this.deletionSession()
    const token = this.ready().account.token
    const generation = credentialGeneration(token)
    const currentTransport = () => { if (credentialGeneration(token) !== generation) throw new CredentialRejectedError() }
    let retryRejected = false
    this.inflight.add(messageId)
    try {
      await this.exclusive(async () => { this.assertDeletionSession(session); await this.reconcileHiddenSends(conversationId).catch(() => this.scheduleHiddenSendCleanup()) })
      const pending = await this.uploadSource(conversationId, messageId, session)
      if (!pending?.file || pending.status !== 'sending') return
      await this.trackTransfer(conversationId, messageId, 'upload', true)
      this.assertDeletionSession(session)
      let blobId = pending.file.blobId
      if (!blobId) {
        const body = await this.store.getFile(messageId)
        this.assertDeletionSession(session)
        if (!body || !(await this.uploadSource(conversationId, messageId, session))?.file) throw new Error('This file is no longer on this device')
        const upload = {
          id: pending.file.uploadId,
          save: async (uploadId: string) => {
            this.assertDeletionSession(session)
            await this.updateFile(conversationId, messageId, { uploadId })
            this.assertDeletionSession(session)
          },
          complete: async (id: string) => {
            this.assertDeletionSession(session)
            await this.updateFile(conversationId, messageId, { blobId: uuidToHex(id), uploadId: undefined })
            this.assertDeletionSession(session)
          },
        }
        currentTransport()
        blobId = uuidToHex(await transfers.upload(token, body, upload, this.progress(conversationId, messageId)))
      }
      await this.exclusive(async () => {
        this.assertDeletionSession(session)
        currentTransport()
        this.checkCanSend(conversationId)
        await this.reconcileHiddenSends(conversationId).catch(() => this.scheduleHiddenSendCleanup())
        const message = await this.uploadSource(conversationId, messageId, session)
        this.assertDeletionSession(session)
        if (!message?.file || message.status !== 'sending') return
        currentTransport()
        message.file.blobId = blobId
        const envelope = this.encode(session.core, conversationId, message)
        this.state.outbox.push({ messageId, conversationId, envelope: toBase64(envelope), recipients: this.recipients(conversationId) })
        const list = await this.stored(conversationId)
        this.assertDeletionSession(session)
        const visible = list.findIndex((m) => m.id === messageId && !m.deleted)
        if (visible >= 0) list[visible] = message
        await this.putBackupHistory(conversationId, list)
        this.assertDeletionSession(session)
        this.state.transfers = this.state.transfers.filter((t) => t.messageId !== messageId)
        await this.persist()
        this.assertDeletionSession(session)
      })
      this.assertDeletionSession(session)
      void this.flushOutbox()
    } catch (error) {
      try { this.assertDeletionSession(session) } catch { return }
      if (error instanceof CredentialRejectedError) { retryRejected = true; return }
      if (error instanceof transfers.UploadPendingError) {
        await this.exclusive(async () => {
          this.assertDeletionSession(session)
          const message = (await this.stored(conversationId)).find((row) => row.id === messageId)
          this.assertDeletionSession(session)
          if (message && !message.deleted) {
            // The message keeps its upload ID for an explicit retry. Retire
            // the reservation first, so a later local delete can erase it.
            this.state.transfers = this.state.transfers.filter((t) => t.messageId !== messageId)
            await this.persist()
            await this.setStatus(conversationId, messageId, 'failed', error.message)
          }
          // A hidden send keeps its reservation and capsule for reconnect.
        })
        return
      }
      if (this.connection !== 'online' && !(error instanceof ApiError)) return
      await this.trackTransfer(conversationId, messageId, 'upload', false)
      await this.exclusive(async () => {
        this.assertDeletionSession(session)
        await this.setStatus(conversationId, messageId, 'failed', describeError(error))
        await this.removeHiddenSend(conversationId, messageId).catch(() => undefined)
        await this.cleanupDeletion(conversationId).catch(() => undefined)
        await this.reconcileHiddenSends(conversationId).catch(() => this.scheduleHiddenSendCleanup())
      })
    } finally {
      this.inflight.delete(messageId)
      if (retryRejected && this.connection === 'online' && !this.endingSession &&
          this.account?.accountId === session.accountId && this.draftEpoch === session.epoch && this.core === session.core &&
          this.state.transfers.some((t) => t.kind === 'upload' && t.conversationId === conversationId && t.messageId === messageId)) {
        void this.uploadAndSend(conversationId, messageId)
      }
    }
  }

  private fetchAttachment(conversationId: string, messageId: string): Promise<Blob> {
    const running = this.downloads.get(messageId)
    if (running) return running
    const session = this.deletionSession()
    const token = this.ready().account.token
    const generation = credentialGeneration(token)
    const currentTransport = () => { if (credentialGeneration(token) !== generation) throw new CredentialRejectedError() }
    const readable = () => this.assertReadable(conversationId, messageId, session)
    let retryRejected = false, tracked = false
    const run = (async () => {
      await readable()
      const f = (await this.stored(conversationId)).find((m) => m.id === messageId)?.file
      await readable()
      if (!f) throw new Error('No such file')
      const kept = await this.store.getFile(messageId)
      await readable()
      if (kept) {
        // The previous attempt may have saved the complete file before it
        // stopped. Finish only local cleanup, without another HTTP request.
        if (this.state.transfers.some((t) => t.kind === 'download' && t.messageId === messageId && t.conversationId === conversationId)) {
          const pieces = Math.max(1, Math.ceil(sealedLength(f.size) / transfers.PIECE_BYTES))
          for (let n = 0; n < pieces; n++) await this.store.putFile(`${messageId}#${n}`, undefined)
          await readable()
          await this.updateFile(conversationId, messageId, { downloaded: true })
          await readable()
          await this.trackTransfer(conversationId, messageId, 'download', false)
          this.emit({ type: 'messages', conversationId })
        }
        return kept
      }
      if (!f.blobId) throw new Error('This file was not uploaded')
      const total = sealedLength(f.size)
      await this.trackTransfer(conversationId, messageId, 'download', true)
      tracked = true
      currentTransport()
      // Fence every chunk read/write, including cache writes after a delayed HTTP response.
      const guardedStore = new Proxy(this.store, { get: (store, key) => {
        if (key === 'getFile') return async (id: string) => { await readable(); const body = await store.getFile(id); await readable(); return body }
        if (key === 'putFile') return async (id: string, body: Blob | undefined) => {
          if (body) await readable()
          await store.putFile(id, body)
          if (body) { try { await readable() } catch (error) { await store.putFile(id, undefined).catch(() => undefined); throw error } }
        }
        return Reflect.get(store, key)
      } })
      const body = await transfers.download(token, hexToUuid(f.blobId), total, guardedStore, messageId, this.progress(conversationId, messageId))
      await readable()
      await this.updateFile(conversationId, messageId, { downloaded: true })
      await readable()
      await this.trackTransfer(conversationId, messageId, 'download', false)
      await readable()
      this.emit({ type: 'messages', conversationId })
      return body
    })().catch(async (error: unknown) => {
      this.assertDeletionSession(session)
      if (error instanceof CredentialRejectedError) retryRejected = true
      else if (tracked && (error instanceof ApiError || this.connection === 'online')) await this.trackTransfer(conversationId, messageId, 'download', false)
      throw error
    })
    this.downloads.set(messageId, run)
    void run.catch(() => undefined).finally(() => {
      if (this.downloads.get(messageId) !== run) return
      this.downloads.delete(messageId)
      if (retryRejected && this.connection === 'online' && !this.endingSession &&
          this.account?.accountId === session.accountId && this.draftEpoch === session.epoch && this.core === session.core &&
          this.state.transfers.some((t) => t.kind === 'download' && t.conversationId === conversationId && t.messageId === messageId)) {
        void this.fetchAttachment(conversationId, messageId).catch(() => undefined)
      }
    })
    return run
  }

  async openAttachment(conversationId: string, messageId: string): Promise<Blob> {
    const session = this.deletionSession()
    await this.assertReadable(conversationId, messageId, session)
    const f = (await this.stored(conversationId)).find((m) => m.id === messageId)?.file
    await this.assertReadable(conversationId, messageId, session)
    if (!f) throw new Error('No such file')
    const body = await this.fetchAttachment(conversationId, messageId)
    await this.assertReadable(conversationId, messageId, session)
    try {
      const type = isPhoto(f.mime) || isPlayable(f.mime) ? f.mime : 'application/octet-stream'
      const opened = await openFile(body, fromBase64(f.key), f.size, fromBase64(f.digest), type)
      await this.assertReadable(conversationId, messageId, session)
      return opened
    } catch (error) {
      this.assertDeletionSession(session)
      await this.store.putFile(messageId, undefined)
      await this.updateFile(conversationId, messageId, { downloaded: undefined })
      throw new Error(`This file could not be opened: ${describeError(error)}`)
    }
  }

  // ---- WebSocket -------------------------------------------------------------

  /** Retry only the retained account. No local data is replaced or erased. */
  retryAuthentication() {
    if (!this.authRejected || this.ws || this.endingSession) return
    if (this.deliveryFenced) throw new Error('Message processing stopped safely. Reload the app to retry with the saved local data.')
    this.reconnectMs = 1000
    this.connect(true)
  }

  private connect(retryRejected = false) {
    if (!this.account || this.ws || this.endingSession || this.deliveryFenced || this.linkActivationPending() ||
        (this.authRejected && !retryRejected)) return
    const session = this.draftSession()
    const url = new URL('/v1/ws', self.location.href)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    this.topicReady = undefined
    this.exactRosterSocket = undefined
    this.topicRecoveryPending.clear()
    this.setConnection(this.authRejected ? 'auth-retrying' : 'connecting')

    const currentSocket = () => this.ws === ws && !this.endingSession &&
      session.epoch === this.draftEpoch && session.accountId === this.account?.accountId
    let authRequestId: number | undefined
    // A socket that never answers must not leave a retry in "Connecting" forever.
    const authTimeout = setTimeout(() => {
      if (currentSocket() && (this.connection === 'connecting' || this.connection === 'auth-retrying')) ws.close()
    }, REQUEST_TIMEOUT_MS)
    ws.onopen = () => {
      if (currentSocket()) {
        authRequestId = this.requestId()
        ws.send(plain(encodeAuthenticate(authRequestId, this.account!.token)))
      }
    }
    this.keyCheckTimer ??= setInterval(() => {
      if (this.connection === 'online') void this.replenishKeyPackages()
    }, KEY_PACKAGE_CHECK_MS)
    this.startBackupTimer()
    // Members' devices change without telling us (restores, deletions).
    this.memberCheckTimer ??= setInterval(() => {
      if (this.connection === 'online') {
        this.scheduleSync()
        this.syncUsername()
      }
    }, MEMBER_CHECK_MS)
    ws.onmessage = (event) => {
      // Stale callbacks must not decode frames or touch a replacement session.
      if (!currentSocket()) return
      const frame = decodeServerFrame(new Uint8Array(event.data as ArrayBuffer))
      // Only the reply to this socket's authentication request can authorize it.
      if (frame.kind === 'auth' && (authRequestId === undefined || frame.requestId !== authRequestId ||
          (this.connection !== 'connecting' && this.connection !== 'auth-retrying'))) return
      if (frame.kind === 'auth') clearTimeout(authTimeout)
      this.onFrame(frame, currentSocket, authRequestId)
    }
    ws.onclose = () => {
      clearTimeout(authTimeout)
      if (!currentSocket()) return // replaced or signed out
      this.ws = undefined
      this.topicReady = undefined
      this.exactRosterSocket = undefined
      this.topicRecoveryPending.clear()
      for (const resolve of this.waiters.values()) resolve(undefined)
      this.waiters.clear()
      this.setConnection(this.authRejected ? 'auth-rejected' : 'offline')
      if (!this.authRejected) {
        this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectMs)
        this.reconnectMs = Math.min(this.reconnectMs * 2, MAX_RECONNECT_MS)
      }
    }
  }

  private onFrame(frame: ServerFrameView, currentSocket: () => boolean = () => true, authRequestId?: number) {
    if (!currentSocket()) return
    switch (frame.kind) {
      case 'auth':
        if (this.authRejected && this.account) acceptCredential(this.account.token)
        this.authRejected = false
        this.topicReady = undefined
        this.exactRosterSocket = frame.exactRosterSends ? this.ws : undefined
        this.reconnectMs = 1000
        this.setConnection('online')
        this.syncUsername()
        void this.replenishKeyPackages(frame.keyPackages, currentSocket)
        // Queued before any delivery handler, so it settles first. A returning
        // direct-contact device asks peers for one encrypted profile refresh.
        const initialized = this.exclusive(async () => {
          if (!currentSocket()) return
          await this.resolvePendingCommit(currentSocket)
          if (!currentSocket()) return
          this.queueProfileRefreshes()
          if (this.options.restrictedChannels) {
            const parents = new Set(Object.values(this.state.conversations).flatMap((c) => c.channelParentId ? [c.channelParentId] : []))
            for (const parent of parents) await this.rememberRestrictedRevocations(parent)
          }
          await this.persist()
        })
        if (this.options.groupTopics || this.options.restrictedChannels) void this.finishTopicCatchup(currentSocket, initialized).then(() => {
          if (currentSocket()) void this.repairRestrictedChannels()
        }).catch((error) => {
          console.warn('experimental membership catch-up failed', error)
        })
        void initialized.then(() => {
          if (!currentSocket()) return
          this.commitDepartures()
          this.scheduleSync()
          this.resumeTransfers()
          return this.flushOutbox()
        }).catch((error) => console.warn('socket initialization failed', error))
        return
      case 'deliver':
        if (this.connection !== 'online') return
        void this.onDeliver(frame, currentSocket).catch((error) => {
          console.warn('delivery failed', error)
        })
        return
      case 'devices_changed':
        if (this.connection !== 'online') return
        // A member restored, linked or lost a device (ADR-0022).
        this.scheduleSync()
        return
      default: {
        const waiter = this.waiters.get(frame.requestId)
        if (waiter) {
          this.waiters.delete(frame.requestId)
          waiter(frame)
        } else if (frame.kind === 'error' && this.connection !== 'online' &&
          authRequestId !== undefined && frame.requestId === authRequestId) {
          if (frame.errorCode === 401 && this.account) {
            // The server rejected the token, but did not explain why. Stop
            // transport and invalidate old work without clearing local data.
            this.authRejected = true
            rejectCredential(this.account.token)
            this.transportEpoch++
            this.usernameRefresh = Promise.resolve()
            this.usernameBackgroundSync = undefined
            clearTimeout(this.reconnectTimer)
            const socket = this.ws
            this.ws = undefined
            this.topicReady = undefined
            this.exactRosterSocket = undefined
            this.topicRecoveryPending.clear()
            for (const resolve of this.waiters.values()) resolve(undefined)
            this.waiters.clear()
            this.setConnection('auth-rejected')
            socket?.close()
            return
          }
          // Transient errors also close this unauthenticated socket. They use
          // normal backoff unless an earlier token rejection is still unresolved.
          this.ws?.close()
        } else if (frame.kind === 'error') {
          console.warn(`server error ${frame.errorCode}: ${frame.errorMessage}`)
        }
      }
    }
  }

  private hasAppliedSocketBacklog(): boolean {
    const ready = this.topicReady
    return !!ready && this.connection === 'online' && ready.socket === this.ws && ready.epoch === this.draftEpoch && ready.accountId === this.account?.accountId
  }

  /** The relay reads Ping only after its initial backlog flush succeeds.
   * Queue readiness behind all deliveries that arrived before its Pong.
   * This does not fence membership changes concurrent with online sends.
   */
  private async finishTopicCatchup(currentSocket: () => boolean, initialized: Promise<unknown> = Promise.resolve()) {
    const socket = this.ws
    const session = this.draftSession()
    const [reply] = await Promise.all([this.request(encodePing), initialized])
    if (reply?.kind !== 'pong') return
    await this.exclusive(async () => {
      const pending = this.state.pendingCommit
      if (!socket || this.ws !== socket || !currentSocket() || this.deliveryFenced || this.endingSession || (pending && !pending.repairReceipt) ||
          session.epoch !== this.draftEpoch || session.accountId !== this.account?.accountId) return
      if (this.options.restrictedChannels && await this.bindRestrictedChannels()) {
        await this.persistRestrictedMembership()
        this.pendingRestrictedChannels.clear()
      }
      if (!currentSocket() || this.ws !== socket || this.endingSession) return
      this.topicReady = { socket, epoch: session.epoch, accountId: session.accountId }
      this.emitView()
    })
  }

  private async bindRestrictedChannels(): Promise<boolean> {
    let changed = false
    for (const conv of Object.values(this.state.conversations)) {
      if (conv.channelInfoCandidate && this.acceptRestrictedChannelInfo(conv)) {
        await this.observeKeysIn(conv.id)
        changed = true
      }
    }
    return changed
  }

  /** Called under the delivery lock. Unverified or invalid candidates do not
   * mutate the live ratchet, the replay record, or any other conversation. */
  private async acceptVerifiedWelcome(frame: Pick<ServerFrameView, 'conversationId' | 'envelope' | 'messageId' | 'welcome'>, group: string, current: () => boolean) {
    const open = this.rejoinRequest
    const approval = open?.approval
    const conv = this.conv(group)
    const core = this.core
    if (!this.options.exclusiveStorage || !open || !approval || !this.rejoinStillOpen(open) || open.request.group !== group ||
        approval.welcomeId !== toHex(frame.messageId) || !this.ordinaryRejoinGroup(conv) ||
        (conv.status !== 'left' && conv.status !== 'removed') || !core ||
        this.state.pendingCommit?.conversationId === group || this.state.blocked.includes(approval.verifier.slice(0, 32)) ||
        this.state.outbox.some((item) => item.conversationId === group && item.messageId === this.sendingOutboxId) ||
        await rejoinHash(frame.envelope) !== approval.welcome || !current() || !this.rejoinStillOpen(open)) return false
    let draft: CoreClient
    try {
      draft = core.stageVerifiedRejoin(frame.conversationId, frame.messageId, frame.envelope, approval.epoch,
        fromHex(approval.keyPackage), fromHex(approval.verifier + approval.verifierKey))
    } catch {
      return false
    }
    let installed = false
    const storageFailed = () => {
      // Only the detached copy has changed. Keep the exact approval in this
      // worker so a transient storage failure does not require another Add.
      if (this.rejoinStillOpen(open)) {
        open.storageRetry = true
        this.emitView()
      }
      return false
    }
    try {
      const me = this.myAccount()
      const keys = { ...this.state.keys }
      const alerts = [...this.state.alerts]
      const roster = new Map<string, string[]>()
      for (const [identity, key] of draft.memberKeys(frame.conversationId) as Uint8Array[][]) {
        const member = trySplitIdentity(identity)
        if (!member) return false
        const observed = roster.get(member.account) ?? []
        observed.push(toHex(key))
        roster.set(member.account, observed)
      }
      const peers = [...roster.keys()].filter((account) => account !== me)
      for (const [account, observed] of roster) {
        if (!observeKeys(keys, account, observed).length) continue
        alerts.push({ id: toHex(randomId()), text: account === me
          ? 'The rejoined group includes a device key not seen before for your account. Check Linked devices.'
          : `${this.nameOf(account)}'s safety number changed: a device key was added.` })
      }
      // Saved history and title are not current group authority. Bootstrap
      // metadata from the authenticated verifier, as for a fresh invitation.
      const updated = { ...conv, status: undefined, peers, ordinaryGroup: true, admins: undefined,
        adminGrantRequired: [...new Set([me, ...(conv.adminGrantRequired ?? []).filter((account) => peers.includes(account))])] }
      const historyKey = `messages:${group}`
      let history: StoredMessage[] | undefined
      try { history = await this.store.getJson<StoredMessage[]>(historyKey) } catch { return storageFailed() }
      let historyChanged = false
      for (const message of history ?? []) {
        if (message.from !== 'me' || message.status !== 'sending' || message.deleted) continue
        // Do not let an unfinished transfer re-encrypt here after membership
        // changed. Preserve the content and leave any retry to the user.
        historyChanged = true
        message.status = 'failed'
        message.error = 'Not sent before you rejoined. Review it and try again.'
      }
      const seen = new RecentIds(this.recent.toJSON())
      seen.add(approval.welcomeId)
      const withoutGroup = <T,>(items: Record<string, T> | undefined) => {
        const copy = { ...items }
        delete copy[group]
        return copy
      }
      const state: State = {
        ...this.state, keys, alerts, conversations: { ...this.state.conversations, [group]: updated }, seen: seen.toJSON(),
        rejoinAccepted: { ...this.state.rejoinAccepted, [group]: { epoch: String(approval.epoch), requestNonce: approval.nonce,
          welcomeId: approval.welcomeId, welcome: approval.welcome, awaitingMetadataFrom: approval.verifier } },
        outbox: this.state.outbox.filter((item) => item.conversationId !== group),
        transfers: this.state.transfers.filter((item) => item.conversationId !== group || item.kind !== 'upload'),
        early: this.state.early.filter((item) => item.conversationId !== group),
        leaving: withoutGroup(this.state.leaving), groupTopics: withoutGroup(this.state.groupTopics),
        groupTopicGenerations: withoutGroup(this.state.groupTopicGenerations), groupTopicClocks: withoutGroup(this.state.groupTopicClocks),
        groupTopicSends: withoutGroup(this.state.groupTopicSends), topicRecoverySends: withoutGroup(this.state.topicRecoverySends),
      }
      if (!current() || !this.rejoinStillOpen(open)) return false
      // Preserve history and drafts. Update only unfinished send statuses;
      // those changes and the MLS and app snapshots commit together.
      const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
      const entries: [string, Uint8Array][] = [['core', draft.snapshot()], ['app', encode(state)]]
      if (historyChanged) entries.push([historyKey, encode(history)])
      try { await this.store.putBatch(entries) } catch { return storageFailed() }
      if (this.endingSession || this.account?.accountId !== open.session.accountId || this.draftEpoch !== open.session.epoch) return false
      core.installVerifiedRejoin(draft)
      installed = true
      this.state = state
      this.recent = seen
      this.rejoinRequest = undefined
      this.receipts.delete(group)
      this.forgetLocality(group)
      this.markBackupDirty()
      this.emitView()
      if (historyChanged) this.emit({ type: 'messages', conversationId: group })
      return true
    } finally {
      if (!installed) draft.free()
    }
  }

  private async onDeliver(
    frame: Pick<ServerFrameView, 'conversationId' | 'envelope' | 'messageId' | 'welcome'>,
    currentSocket: () => boolean = () => true,
  ) {
    const { envelope, messageId } = frame
    const conversationId = toHex(frame.conversationId)
    const trackRestrictedDelivery = this.options.restrictedChannels && currentSocket()
    if (trackRestrictedDelivery) this.restrictedDeliveries.set(conversationId, (this.restrictedDeliveries.get(conversationId) ?? 0) + 1)
    const epoch = this.draftEpoch
    const account = this.account
    const sameSession = () => !this.endingSession && this.draftEpoch === epoch && this.account === account
    const deferred = await this.exclusive(async () => {
      if (!currentSocket() || this.deliveryFenced) return
      try {
        const id = toHex(messageId)
        const accepted = this.state.rejoinAccepted
        const related = accepted && Object.entries(accepted).find(([, record]) => record.welcomeId === id)
        if (related) {
          const [group, record] = related
          if (group === conversationId && frame.welcome && await rejoinHash(envelope) === record.welcome && currentSocket() && sameSession()) {
            this.ws?.send(plain(encodeAck(0, messageId)))
          }
          return true
        }
        const rejoined = accepted && Object.hasOwn(accepted, conversationId) ? accepted[conversationId] : undefined
        const saved = this.conv(conversationId)
        const departedOrdinary = (saved?.status === 'removed' || saved?.status === 'left') && !saved.channelParentId && !awaitingChannelBinding(saved)
        if (frame.welcome && ((departedOrdinary && !this.recent.has(id)) || rejoined)) {
          if (departedOrdinary && await this.acceptVerifiedWelcome(frame, conversationId, () => currentSocket() && sameSession())) {
            if (currentSocket() && sameSession()) this.ws?.send(plain(encodeAck(0, messageId)))
          }
          return true
        }
        if (rejoined && this.core && (this.core.isPreRejoinDelivery(frame.conversationId, envelope, BigInt(rejoined.epoch)) ||
            this.core.isFutureGroupDelivery(frame.conversationId, envelope))) return true
        let restoredGroup = false
        if (!this.recent.has(id)) {
          const conversation = this.conv(conversationId)
          const departed = conversation?.status === 'removed' || conversation?.status === 'left'
          if (departed && !conversation.channelParentId && !awaitingChannelBinding(conversation)) {
            const core = this.core
            const known = core?.conversationIds().some((id: Uint8Array) => toHex(id) === conversationId)
            if (frame.welcome || (core && (!known || !core.isActive(frame.conversationId) ||
                core.isFutureGroupDelivery(frame.conversationId, envelope)))) {
              // Keep unprocessed traffic on the relay. A newer inner epoch
              // can justify deferral, not acceptance or reactivation.
              return true
            }
          }
          if (!frame.welcome && !this.state.conversations[conversationId]) {
            // When someone adds us, other members can react to the commit
            // (e.g. send their profile) before the adder's welcome reaches the
            // server. Hold such envelopes until we join.
            this.state.early.push({ conversationId, messageId: id, envelope: toBase64(envelope) })
            if (this.state.early.length > MAX_EARLY) this.state.early.shift()
          } else {
            const pending = this.state.pendingCommit
            if (pending?.repairReceipt?.messageId === id && pending.conversationId === conversationId && pending.repairReceipt.envelope === toBase64(envelope)) {
              await this.finishCommit(pending)
            } else {
              restoredGroup = await this.process(envelope, id, conversationId) === 'restored-group'
            }
          }
          this.recent.add(id)
          await this.bindRestrictedChannels()
          this.reconcileRestrictedChannelNames()
        }
        await this.persist()
        if (sameSession()) {
          for (const id of this.incomingTopicAttestations) this.acceptingGroupTopics.delete(id)
          this.incomingTopicAttestations.clear()
          this.pendingChannelNames.clear()
        }
        if (this.pendingRestrictedChannels.size && sameSession()) {
          this.pendingRestrictedChannels.clear()
          if (currentSocket()) this.emitView()
        }
        if (sameSession()) this.settlingRestrictedChannels.clear()
        if ((this.options.groupTopics || this.options.restrictedChannels) && currentSocket() && sameSession()) this.emitView()
        // Ack only after storage, and only on the socket that delivered the frame.
        if (!currentSocket() || this.deliveryFenced) return
        this.ws?.send(plain(encodeAck(0, messageId)))
        // The initial directory pass can skip this group before its Welcome.
        if (restoredGroup && sameSession()) this.scheduleSync()
      } catch (error) {
        // A replaced socket in the same session shares the potentially partial state.
        // A replacement session must not be closed or fenced by this failure.
        if (sameSession()) {
          this.deliveryFenced = true
          try { this.ws?.close() } catch { /* Preserve the delivery failure. */ }
        }
        throw error
      }
    }, true).finally(() => {
      if (!trackRestrictedDelivery) return
      const remaining = (this.restrictedDeliveries.get(conversationId) ?? 1) - 1
      if (remaining) this.restrictedDeliveries.set(conversationId, remaining)
      else this.restrictedDeliveries.delete(conversationId)
    })
    if (deferred || !currentSocket() || this.deliveryFenced) return
    this.commitDepartures()
    void this.repairRestrictedChannels()
    void this.flushOutbox()
  }

  private commitDepartures() {
    for (const conversationId of Object.keys(this.state.leaving)) void this.commitProposalsIfDue(conversationId)
  }

  /** Commits members' departures if this user is the designated committer. */
  private async commitProposalsIfDue(conversationId: string) {
    await this.exclusive(async () => {
      const core = this.core!
      const conv = this.state.conversations[conversationId]
      const leavers = this.state.leaving[conversationId] ?? []
      if (!conv || awaitingChannelBinding(conv) || conv.status || this.state.pendingCommit || this.connection !== 'online') return
      if (!core.hasPendingProposals(fromHex(conversationId))) {
        delete this.state.leaving[conversationId]
        return
      }
      const members = [
        ...new Set(
          (core.members(fromHex(conversationId)) as Uint8Array[])
            .map((m) => trySplitIdentity(m)?.account)
            .filter((a): a is string => a !== undefined),
        ),
      ]
      if (designatedCommitter(conv.admins, members, leavers) !== this.myAccount()) return
      await this.flushOutbox(true)
      const everyone = this.recipients(conversationId)
      const staged = core.commitProposals(fromHex(conversationId), randomId())
      const pending: PendingCommit = { conversationId, commitHash: toBase64(staged.commitHash) }
      // The leavers are the members this commit takes out (ADR-0035).
      const after = this.withoutAccounts(conversationId, leavers)
      // A conflict means another member committed first; nothing to do.
      await this.sendCommit(pending, staged.commit, everyone, undefined, after)
    })
    this.emitView()
  }

  private async process(envelope: Uint8Array, messageId: string, deliveredId?: string) {
    const event = this.core!.receive(envelope)
    // Consume the ratchet, but reject a conflicting outer routing hint.
    if ((event.kind === 'restrictedChannelInfo' || event.kind === 'groupTopic' || event.kind === 'groupTopicRequest' || event.kind === 'groupTopicAttestation') &&
        deliveredId !== undefined && toHex(event.conversationId) !== deliveredId) return
    return this.apply(event, messageId)
  }

  private restrictedChannelInfoSender(channelId: string, parentId: string, identity: Uint8Array): boolean {
    const sender = trySplitIdentity(identity)
    const parent = this.conv(parentId)
    return parentId !== channelId && !!sender && !!parent && !this.state.blocked.includes(sender.account) &&
      !!parent.admins?.includes(sender.account) && [parentId, channelId].every((id) =>
        this.restrictedRoster(id)?.some((device) => device.account === sender.account && device.device === sender.deviceId))
  }

  private newerChannelName(next: ChannelInfoCandidate, name: string | undefined, revision = 0): boolean {
    // Authenticated admins can rename concurrently. Break equal revision ties
    // by the value so the result does not depend on arrival order or clocks.
    const incoming = next.revision ?? 0
    return incoming > revision || (incoming > 0 && incoming === revision && next.name > (name ?? ''))
  }

  private applyRestrictedChannelInfo(event: ReturnType<CoreClient['receive']>, channelId: string) {
    const { restrictedChannelParentId, restrictedChannelName: name, restrictedChannelNameRevision: revision = 0 } = event
    const channel = this.conv(channelId)
    if (restrictedChannelParentId?.length !== 16 || !name || name !== name.trim() ||
        !channel || (!this.options.restrictedChannels && !awaitingChannelBinding(channel)) || channel.self ||
        (channel.status && !channel.channelBindingRequired) || !this.core) return
    const parentId = toHex(restrictedChannelParentId)
    if (channel.channelParentId && channel.channelParentId !== parentId) return
    // Only a marked Welcome can create a new restricted binding. Existing
    // legacy bindings stay restricted but cannot send new Welcomes.
    if (!channel.channelParentId && (!channel.channelMarked || channel.name || channel.admins?.length)) return
    if (!this.restrictedChannelInfoSender(channelId, parentId, event.sender)) return
    const candidate = { parentId, name, sender: toHex(event.sender), revision }
    if (channel.channelParentId && !channel.channelBindingRequired) {
      const pending = channel.channelRenameCandidate
      if (this.newerChannelName(candidate, channel.name, channel.channelNameRevision) &&
          (!pending || this.newerChannelName(candidate, pending.name, pending.revision))) channel.channelRenameCandidate = candidate
    } else if (!channel.channelInfoCandidate || this.newerChannelName(candidate, channel.channelInfoCandidate.name, channel.channelInfoCandidate.revision)) {
      channel.channelInfoCandidate = candidate
    }
  }

  private reconcileRestrictedChannelNames() {
    for (const channel of Object.values(this.state.conversations)) {
      if (channel.channelRenameCandidate) this.acceptRestrictedChannelRename(channel)
    }
  }

  private acceptRestrictedChannelRename(channel: Conversation) {
    const candidate = channel.channelRenameCandidate
    if (!candidate || channel.channelParentId !== candidate.parentId) return
    if (!this.restrictedChannelInfoSender(channel.id, candidate.parentId, fromHex(candidate.sender)) ||
        !this.newerChannelName(candidate, channel.name, channel.channelNameRevision) || channel.status) {
      delete channel.channelRenameCandidate
      return
    }
    if (!this.restrictedChannelReady(channel, false)) return
    if (!this.pendingChannelNames.has(channel.id)) this.pendingChannelNames.set(channel.id, channel.name)
    channel.name = candidate.name
    channel.channelNameRevision = candidate.revision
    delete channel.channelRenameCandidate
  }

  private acceptRestrictedChannelInfo(channel: Conversation) {
    const candidate = channel.channelInfoCandidate
    if (!this.options.restrictedChannels || !candidate || !this.core || !awaitingChannelBinding(channel)) return
    const replacement = !!channel.channelBindingRequired
    if (replacement ? channel.channelParentId !== candidate.parentId : !!(channel.name || channel.admins?.length || channel.status)) return
    const { parentId, name, sender: senderId } = candidate
    const channelId = channel.id
    const parent = this.restrictedParent(parentId)
    const parentDevices = this.restrictedRoster(parentId)
    const channelDevices = this.restrictedRoster(channelId)
    const sender = trySplitIdentity(fromHex(senderId))
    const self = trySplitIdentity(this.core.identity())
    if (!parent || !parentDevices || !channelDevices || !sender || !self || this.state.blocked.includes(sender.account) ||
        !acceptsRestrictedChannelInfo({ parentConversation: parentId, channelConversation: channelId, parentDevices, channelDevices,
          parentAdmins: parent.admins ?? [], parentStable: true,
          sender: { account: sender.account, device: sender.deviceId }, self: { account: self.account, device: self.deviceId } })) return
    delete channel.channelInfoCandidate
    delete channel.channelBindingRequired
    channel.channelParentId = parentId
    if (!replacement || this.newerChannelName(candidate, channel.name, channel.channelNameRevision)) {
      channel.name = name
      channel.channelNameRevision = candidate.revision
    }
    if (replacement) {
      channel.status = undefined
      channel.peers = this.peersOf(channelId)
      this.pruneRestrictedRevocations(channel)
    }
    channel.admins = [sender.account]
    channel.request = false
    this.pendingRestrictedChannels.add(channelId)
    return true
  }

  private applyTopicRecovery(conversationId: string, event: ReturnType<CoreClient['receive']>) {
    if (!this.groupTopicTransportAllowed(conversationId) || !this.core) return
    const requestId = event.groupTopicRecoveryId
    const target = event.groupTopicRecoveryTarget
    if (!requestId || !target || toHex(target) !== toHex(this.core.identity())) return
    const sender = trySplitIdentity(event.sender)
    const senderId = toHex(event.sender)
    if (!sender || this.state.blocked.includes(sender.account) || senderId === toHex(target) ||
        !this.topicMembers(conversationId).includes(senderId)) return
    if (event.kind === 'groupTopicRequest') {
      // The MLS body authenticates this timestamp. Bound stale work and allow
      // clock skew; it is not an authorization check or a source of time.
      const now = Date.now()
      if (Math.abs(now - event.sentAtMs) >= TOPIC_RECOVERY_MAX_SKEW_MS) return
      const expires = Math.min(now + TOPIC_RECOVERY_WAIT_MS, event.sentAtMs + TOPIC_RECOVERY_MAX_SKEW_MS)
      const known = this.visibleGroupTopic(conversationId)
      if (!known || this.topicRecoveryBudget(conversationId).attestations >= 8 ||
          this.state.outbox.some((item) => item.groupTopic?.recovery === 'attestation' && item.conversationId === conversationId)) return
      const msg = randomId()
      const id = toHex(msg)
      const envelope = this.core.sendGroupTopicAttestation(fromHex(conversationId), requestId, event.sender, known.text, known.clock,
        makeIdentity(known.account, known.device), now, msg)
      this.queueTopicRecovery(conversationId, id, envelope, { recovery: 'attestation', snapshot: known, requesterAccount: sender.account, expires })
      // The triggering delivery and the attestation ratchet must be durable together.
      this.incomingTopicAttestations.add(id)
      this.acceptingGroupTopics.add(id)
      return
    }
    const pending = this.topicRecoveryPending.get(conversationId)
    if (!pending || pending.requestId !== toHex(requestId) || pending.target !== senderId || pending.socket !== this.ws ||
        pending.generation !== this.topicGeneration(conversationId) || pending.expires <= Date.now()) return
    const author = event.groupTopicOriginalAuthor && trySplitIdentity(event.groupTopicOriginalAuthor)
    if (!author) return
    const current = this.state.groupTopics?.[conversationId]
    const next = applyGroupTopicSnapshot(current, { text: event.groupTopicText, clock: event.groupTopicClock,
      account: author.account, device: author.deviceId })
    this.topicRecoveryPending.delete(conversationId)
    this.stageGroupTopic(conversationId, current, next)
  }

  private stageGroupTopic(conversationId: string, current: GroupTopic | undefined, next: GroupTopic | undefined) {
    if (!next || next === current) return
    if (!this.pendingTopicViews.has(conversationId)) this.pendingTopicViews.set(conversationId, { topic: current, ...this.draftSession() })
    this.state.groupTopics = { ...this.state.groupTopics, [conversationId]: next }
  }

  private async apply(event: ReturnType<CoreClient['receive']>, messageId: string) {
    const conversationId = toHex(event.conversationId)
    if (event.kind === 'restrictedChannelInfo') {
      this.applyRestrictedChannelInfo(event, conversationId)
      return
    } else if (event.kind === 'groupTopicRequest' || event.kind === 'groupTopicAttestation') {
      this.applyTopicRecovery(conversationId, event)
      return
    } else if (event.kind === 'groupTopic') {
      if (!this.groupTopicContext(conversationId)) return
      // receive authenticates the inner conversation and membership at the MLS
      // message epoch. Retained epochs are allowed only for an exact current device.
      if (!this.topicMembers(conversationId).includes(toHex(event.sender))) return
      const sender = trySplitIdentity(event.sender)
      if (!sender || this.state.blocked.includes(sender.account)) return
      const current = this.state.groupTopics?.[conversationId]
      const next = applyGroupTopic(current, { text: event.groupTopicText, clock: event.groupTopicClock },
        { account: sender.account, device: toHex(sender.device) })
      this.stageGroupTopic(conversationId, current, next)
      // onDeliver persists the topic with the ratchet before publication or ack.
      return
    } else if (event.kind === 'joined') {
      const restored = this.state.conversations[conversationId]
      if (event.restrictedChannel) {
        const conv: Conversation = restored ?? { id: conversationId, peers: this.peersOf(conversationId), lastAt: Date.now() }
        conv.channelMarked = true
        if (conv.channelParentId) conv.channelBindingRequired = true
        this.state.conversations[conversationId] = conv
        delete this.state.syncedMeta[conversationId]
      } else if (restored?.channelParentId || restored?.channelMarked) {
        // Never enable a known channel from an unmarked Welcome.
        return
      } else if (restored?.status === 'restoring') {
        // Re-added after a restore: keep the history and group details.
        restored.status = undefined
        restored.peers = this.peersOf(conversationId)
        await this.observeKeysIn(conversationId)
        this.queueProfile(conversationId)
        this.emitView()
        this.emit({ type: 'messages', conversationId })
        return 'restored-group'
      } else {
        const conv: Conversation = { id: conversationId, peers: this.peersOf(conversationId), lastAt: Date.now() }
        const meta = this.state.syncedMeta[conversationId]
        if (meta) {
          // Known to another of our devices, so not a request.
          this.applyMeta(conv, meta)
          delete this.state.syncedMeta[conversationId]
        } else if (conv.peers.length > 0 && !conv.peers.some((p) => this.isKnown(p, conversationId))) {
          conv.request = true
        }
        this.state.conversations[conversationId] = conv
        await this.observeKeysIn(conversationId)
        this.scheduleSync()
        this.queueProfile(conversationId)
        this.emitView()
      }
      // Joining consumed one of our key packages.
      void this.replenishKeyPackages()
      const early = this.state.early.filter((e) => e.conversationId === conversationId)
      this.state.early = this.state.early.filter((e) => e.conversationId !== conversationId)
      for (const e of early) await this.process(fromBase64(e.envelope), e.messageId, e.conversationId)
    } else if (event.kind === 'epoch') {
      if (this.options.groupTopics || this.state.groupTopics || this.state.topicRecoverySends || this.state.outbox.some((item) => item.groupTopic)) this.advanceTopicGeneration(conversationId)
      const conv = this.state.conversations[conversationId]
      if (!conv) return
      if (awaitingChannelBinding(conv)) {
        conv.peers = this.peersOf(conversationId)
        if (!this.core!.isActive(event.conversationId)) conv.status = 'removed'
        return
      }
      if (conv.channelParentId) {
        this.settlingRestrictedChannels.add(conversationId)
        this.pruneRestrictedRevocations(conv)
        await this.cancelRestrictedOutbox(conv)
        // An authenticated competing commit settled this child epoch instead.
        if (this.state.pendingCommit?.conversationId === conversationId && this.state.pendingCommit.repairReceipt) {
          this.core!.discardCommit(event.conversationId)
          this.state.pendingCommit = undefined
        }
        this.retryRestrictedBinding(conv)
      } else if (this.options.restrictedChannels) await this.rememberRestrictedRevocations(conversationId, !this.core!.isActive(event.conversationId))
      const peers = this.peersOf(conversationId)
      if (!this.core!.isActive(event.conversationId)) {
        this.forgetLocality(conversationId)
        // A commit removed us (or committed our own departure). End local live points.
        conv.status ??= 'removed'
        await this.invalidateDraft(conversationId)
        const localSessions = this.state.live.filter((l) => l.conversationId === conversationId)
        const seenSessions = this.state.liveSeen.filter((l) => l.conversationId === conversationId)
        this.state.live = this.state.live.filter((l) => l.conversationId !== conversationId)
        this.state.liveSeen = this.state.liveSeen.filter((l) => l.conversationId !== conversationId)
        for (const l of [...localSessions, ...seenSessions]) await this.endLiveMessage(conversationId, l.messageId, true)
        this.emitView()
        return
      }
      await this.observeKeysIn(conversationId)
      this.refreshCallKeys(conversationId)
      if (conv.self) return
      this.retainOrdinaryAdmins(conv, peers)
      await this.endRemovedPeerLiveLocations(conversationId, conv.peers, peers)
      // Introduce ourselves to anyone new.
      if (peers.some((p) => !conv.peers.includes(p))) this.queueProfile(conversationId)
      conv.peers = peers
      this.pruneLocality(conversationId)
      this.emitView()
    } else if (event.kind === 'proposal') {
      // A member asked to leave; the designated member commits it once this
      // envelope is stored (see `commitProposalsIfDue`).
      const leaver = splitIdentity(event.sender).account
      this.state.leaving[conversationId] = [...new Set([...(this.state.leaving[conversationId] ?? []), leaver])]
      const conv = this.state.conversations[conversationId]
      if (leaver === this.myAccount() && conv && !conv.status && !awaitingChannelBinding(conv)) {
        // Left from another of our devices: follow (ADR-0019).
        const messageId = randomId()
        const proposal = this.core!.leave(event.conversationId, messageId)
        this.state.outbox.push({
          messageId: toHex(messageId),
          conversationId,
          envelope: toBase64(proposal),
          recipients: this.recipients(conversationId),
        })
        conv.status = 'left'
        this.forgetLocality(conversationId)
        await this.invalidateDraft(conversationId)
        this.emitView()
      }
    } else if (event.kind === 'message') {
      // Messages from earlier epochs still decrypt (for late delivery), so a
      // removed member could keep posting with the keys they last had. The
      // server can't read commits to stop them: drop what doesn't come from
      // a current member.
      const sender = toHex(event.sender)
      const current = (this.core!.members(event.conversationId) as Uint8Array[]).map(toHex)
      if (!current.includes(sender)) {
        console.warn('dropping a message from a former member')
        return
      }
      const from = splitIdentity(event.sender).account
      const conv = this.state.conversations[conversationId]
      if (awaitingChannelBinding(conv) || (conv?.channelParentId && !this.restrictedChannelReady(conv, false))) return
      const mine = from === this.myAccount()
      if (event.deletionTarget !== undefined || event.deletionTargetHash !== undefined || event.deletionTargetAuthor !== undefined) {
        if (!conv || conv.status || event.deletionTarget?.length !== 16 || event.deletionTargetHash?.length !== 32 || event.deletionTargetAuthor?.length !== 16) return
        await this.incomingDeletion(conversationId, { conversation: conversationId, target: toHex(event.deletionTarget), hash: toHex(event.deletionTargetHash), author: toHex(event.deletionTargetAuthor), requestAt: event.sentAtMs }, from)
        return
      }
      if (event.reaction !== undefined) {
        if (!conv || conv.status || conv.request || this.state.blocked.includes(from)) return
        const bytes = event.reaction
        if (bytes.length < 64) return
        await this.recordReaction(conversationId, {
          target: toHex(bytes.slice(0, 16)), hash: toHex(bytes.slice(16, 48)),
          author: toHex(bytes.slice(48, 64)), emoji: new TextDecoder('utf-8', { fatal: true }).decode(bytes.slice(64)),
          account: from, device: toHex(splitIdentity(event.sender).device), at: event.sentAtMs,
        })
        return
      }
      const locality = event.locality
      if (locality) {
        // Consume legacy coarse-only content without publishing or deriving it.
        locality.free()
        return
      }
      if (event.typingActive !== undefined) {
        if (!mine && conv && !conv.status && !conv.self && !conv.request && !this.state.blocked.includes(from) && this.state.typingIndicators !== false && this.connection === 'online') {
          const leases = this.typingLeases.get(conversationId) ?? new TypingLeases()
          leases.update(toHex(splitIdentity(event.sender).device), from, event.typingActive, event.sentAtMs, event.typingExpiresAtMs ?? NaN, this.typingNow(), event.typingActivity, event.typingTool)
          this.typingLeases.set(conversationId, leases)
          this.publishTyping(conversationId)
          this.scheduleTypingSweep()
        }
        return
      }
      if (event.deviceSync !== undefined) {
        // Only this account's own devices may edit the local account (blocked
        // list, display name): audit H1. A device linked a moment ago is not
        // in the local list yet, so hold its sync until the server confirms it
        // rather than dropping it.
        const senderDevice = toHex(splitIdentity(event.sender).device)
        if (mine && this.state.myDevices.includes(senderDevice)) {
          await this.applyDeviceSync(conversationId, event.deviceSync, senderDevice)
        } else if (mine) {
          // Retain normalized input before a consumed MLS ratchet can be persisted or acknowledged.
          // This is not acceptance: directory and private-self checks still gate replay after reload.
          if (this.privateSelfContext(conversationId, senderDevice, false)) this.stageMeDeletionInput(conversationId, senderDevice, parseMeDeletions(event.deviceSync))
          this.pendingSyncs.push({
            conversationId,
            device: senderDevice,
            bytes: new Uint8Array(event.deviceSync),
            accountId: this.ready().account.accountId, epoch: this.draftEpoch,
          })
          void this.syncOwnDevices()
        }
        return
      }
      if (event.receiptKind !== undefined) {
        if (!mine && conv) await this.applyReceipts(conversationId, from, event.receiptKind === 1, event.receiptIds)
        return
      }
      const rejoin = this.state.rejoinAccepted?.[conversationId]
      const awaitingMetadata = rejoin?.awaitingMetadataFrom
      if (
        !conv?.channelParentId && event.groupName !== undefined &&
        conv &&
        !conv.status &&
        (awaitingMetadata ? toHex(event.sender) === awaitingMetadata :
          !(conv.ordinaryGroup && conv.admins?.length === 0) && acceptsGroupInfo(conv.admins, from))
      ) {
        if (event.groupName) conv.name = event.groupName.slice(0, 64)
        let admins = parseAdmins(event.groupAdmins)
        if (rejoin || conv.adminGrantRequired?.length) {
          const me = this.myAccount()
          const grant = event.groupGrantedAdmin
          const explicitGrant = !awaitingMetadata && grant && conv.admins?.includes(from) ? toHex(grant) : undefined
          admins = admins.filter((account) => (account === me || conv.peers.includes(account)) &&
            (!conv.adminGrantRequired?.includes(account) || conv.admins?.includes(account) || account === explicitGrant))
        }
        if (admins.length > 0 || awaitingMetadata) {
          conv.admins = admins
          if (rejoin) rejoin.awaitingMetadataFrom = undefined
        }
        this.emitView()
      }
      const callView = event.call
      if (callView) {
        const signal = parseCall(callView)
        callView.free()
        const oneToOne = conv && !conv.status && !conv.self && conv.peers.length === 1 && !conv.name
        if (signal?.group && conv && !conv.status && !conv.request && this.isGroupConversation(conv)) {
          if (signal.kind === 'offer' && !mine && !this.state.blocked.includes(from)) {
            await this.noteGroupCall(conv, signal, this.nameOf(from), event.sentAtMs)
            if (Date.now() - event.sentAtMs < STALE_OFFER_MS) {
              const device = toHex(splitIdentity(event.sender).device)
              this.emit({
                type: 'call',
                signal: { ...signal, conversationId, title: this.title(conv), fromDevice: device },
              })
            }
          } else if (signal.kind === 'offer' && mine) {
            // Started on another of our devices.
            this.state.groupCalls ??= {}
            this.state.groupCalls[conversationId] = { callId: signal.callId, video: !!signal.video, startedAt: event.sentAtMs }
          }
        } else if (signal && oneToOne && !this.state.blocked.includes(from)) {
          const device = toHex(splitIdentity(event.sender).device)
          await this.applyCall(conv, mine, device, event.sentAtMs, signal)
        }
        return
      }
      const live = event.live
      if (live) {
        if (!conv?.status && !this.state.blocked.includes(from)) {
          const reference = event.replyTo && toHex(event.replyTo)
          const added = await this.applyLive(conversationId, from, mine, messageId, event.sentAtMs, live, {
            contentHash: hashHex(event.contentHash),
            replyTo: reference && validReplyId(reference) ? reference : undefined,
            replyToHash: hashHex(event.replyToHash),
          })
          if (!mine) await this.deriveLiveLocality(conversationId, from, toHex(splitIdentity(event.sender).device), event.sentAtMs, live)
          // Only a new visible card ends composition. Background session updates do not.
          if (added) this.stopTypingForMessage(conversationId, from, toHex(splitIdentity(event.sender).device), event.sentAtMs)
        }
        live.free()
        return
      }
      const view = event.attachment
      const attachment = view && this.receivedFile(view)
      const place = event.location
      const location = place && safeLocation(place.latitude, place.longitude, place.accuracyM, place.label)
      if (location) prepareArea(location.latitude, location.longitude, this.token())
      place?.free()
      // An unusable attachment is dropped with its caption, and a bad location with it.
      const text = view ? attachment && view.caption : place ? location && '' : event.text
      view?.free()
      if (conv?.status && text !== undefined) return // no longer in the group
      if (this.state.blocked.includes(from)) return // blocked (FR-ID-8)
      if (event.displayName !== undefined && !mine) {
        this.state.names[from] = event.displayName.slice(0, 64)
        this.setPeerAvatar(from, event.avatar)
        this.emitView()
        // Sender names are resolved when messages are read: refresh lists.
        for (const c of Object.values(this.state.conversations)) {
          if (c.peers.includes(from)) this.emit({ type: 'messages', conversationId: c.id })
        }
        if (event.profileRefresh) this.returnProfileRefresh(conversationId)
      }
      if (text !== undefined) {
        this.stopTypingForMessage(conversationId, from, toHex(splitIdentity(event.sender).device), event.sentAtMs)
        const reference = event.replyTo && toHex(event.replyTo)
        const replyTo = reference && validReplyId(reference) ? reference : undefined
        if (!mine && conv) {
          conv.unread = (conv.unread ?? 0) + 1
          if (!conv.request) this.queueReceipt(conversationId, 'delivered', messageId)
        }
        // Sent from another of our devices: show it as ours.
        await this.appendMessage(conversationId, {
          id: messageId,
          from: mine ? 'me' : from,
          text,
          replyTo,
          replyToHash: hashHex(event.replyToHash),
          contentHash: hashHex(event.contentHash),
          sentAt: event.sentAtMs,
          status: mine ? 'sent' : 'received',
          file: attachment,
          location,
        })
        const locationHash = hashHex(event.contentHash)
        if (!mine && location && locationHash) {
          const device = toHex(splitIdentity(event.sender).device)
          this.deriveLocality(conversationId, from, device, device + ':static:' + locationHash, event.sentAtMs, location)
        }
        if (attachment && autoDownloads(this.state.media, attachment.mime, onMobileData())) {
          // After this delivery is stored: the download takes the lock to record itself.
          void this.fetchAttachment(conversationId, messageId).catch((e) => console.warn('download failed', e))
        }
      }
    }
  }

  /**
   * Sends queued envelopes in order, one at a time. `locked` is set when the
   * caller already holds the exclusive lock.
   */
  private async flushOutbox(locked = false) {
    if (this.flushing || this.deliveryFenced || this.connection !== 'online' || this.endingSession || !this.account) return
    const session = this.draftSession()
    const currentSession = () => !this.deliveryFenced && !this.endingSession && session.epoch === this.draftEpoch && session.accountId === this.account?.accountId
    this.flushing = true
    try {
      while (currentSession() && !this.deliveryFenced && this.state.outbox.length > 0 && this.connection === 'online') {
        // A paused channel must not block ordinary conversations behind it.
        const initialWelcomes = new Set(this.state.outbox.filter((item) => item.restrictedChannelSetup === 'welcome').map((item) => item.conversationId))
        const item = this.state.outbox.find((item) => {
          const { conversationId, groupTopic } = item
          if (this.acceptingDirectChats.has(conversationId)) return false
          const conv = this.conv(conversationId)
          // Pause ordinary application sends as soon as the app marks the
          // group departed, even before the authenticated removal arrives.
          if ((conv?.status === 'left' || conv?.status === 'removed') && !conv.self && !conv.channelParentId && !awaitingChannelBinding(conv)) {
            const group = fromHex(conversationId)
            return conv.status === 'left' && !!this.core &&
              (this.core.conversationIds() as Uint8Array[]).some((known) => toHex(known) === conversationId) &&
              this.core.isActive(group) && this.core.isDepartureEnvelope(group, fromBase64(item.envelope))
          }
          // A topic on a channel is invalid, not paused. Select it for cancellation.
          return !!groupTopic || (!this.pendingChannelNames.has(conversationId) && !awaitingChannelBinding(conv) &&
            (item.restrictedChannelSetup === 'welcome' ? !!conv && this.initialRestrictedWelcomeReady(conv, item) :
              !conv?.channelParentId || (!initialWelcomes.has(conversationId) && this.restrictedChannelReady(conv))))
        })
        if (!item) return
        if (item.meDeletionBatch && (!this.privateSelfContext(item.conversationId) || this.recipients(item.conversationId).sort().join(',') !== [...item.recipients].sort().join(','))) {
          const cancel = async () => {
            if (!currentSession()) return
            const batch = item.meDeletionBatch!
            const removed = this.state.outbox.filter((o) => o.meDeletionBatch === batch)
            this.state.outbox = this.state.outbox.filter((o) => o.meDeletionBatch !== batch)
            for (const old of removed) this.acceptingMeDeletionSync.delete(old.messageId)
            if (this.state.meDeletionBatches) delete this.state.meDeletionBatches[batch]
            await this.persist()
            this.scheduleMeDeletionSync()
          }
          await (locked ? cancel() : this.exclusive(cancel))
          continue
        }
        if (this.acceptingGroupTopics.has(item.messageId)) return
        if (item.groupTopic && (!this.topicSockets.has(item.messageId) || this.topicSockets.get(item.messageId) !== this.ws ||
            this.staleTopicRecovery(item) || !this.groupTopicTransportAllowed(item.conversationId) ||
            item.groupTopic.generation !== (this.state.groupTopicGenerations?.[item.conversationId] ?? 0) ||
            item.groupTopic.members.join(',') !== this.topicMembers(item.conversationId).join(',') ||
            item.recipients.join(',') !== this.recipients(item.conversationId).join(','))) {
          // Never re-encrypt or silently replay an accepted edit into a new roster.
          // Stop here. An explicit edit after reconciliation can create new work.
          const cancel = async () => {
            if (!currentSession() || !this.state.outbox.includes(item)) return
            this.state.outbox = this.state.outbox.filter((queued) => queued !== item)
            this.topicSockets.delete(item.messageId)
            if (item.groupTopic?.recovery === 'request') this.dropTopicRecoveryRequest(item.conversationId, item.messageId)
            if (!item.groupTopic?.recovery) this.state.alerts.push({ id: item.messageId, text: 'Could not confirm group topic delivery because its connection or group changed. Set the topic again.' })
            try { await this.persist() } catch (error) { this.deliveryFenced = true; try { this.ws?.close() } catch { /* Preserve the failure. */ } throw error }
            this.emitView()
          }
          await (locked ? cancel() : this.exclusive(cancel))
          continue
        }
        if (this.acceptingText.has(item.messageId) || this.acceptingReactions.has(item.messageId) || this.acceptingDeletions.has(item.messageId) || this.acceptingMeDeletionSync.has(item.messageId)) return
        this.sendingOutboxId = item.messageId
        let result: ServerFrameView | undefined
        try {
          const envelope = fromBase64(item.envelope)
          const recipients = item.recipients.map(fromHex)
          const silent = item.silent ?? false
          result = await this.request((id) => item.groupTopic
            ? encodeExactRosterSend(id, envelope, recipients, silent)
            : encodeSend(id, envelope, recipients, silent, []))
        } finally {
          if (this.sendingOutboxId === item.messageId) this.sendingOutboxId = undefined
        }
        if (!currentSession() || !result) return // disconnected or invalidated: do not settle another session
        // A request sent before invalidation cannot be recalled.
        const rosterConflict = !!item.groupTopic && result.kind === 'send_result' && result.rosterConflict
        let outcome = rosterConflict ? { kind: 'failed' as const, reason: 'Group membership or epoch is not current' } : sendOutcome(result)
        if (outcome.kind === 'retry') {
          item.attempts = (item.attempts ?? 0) + 1
          if (item.attempts <= MAX_SEND_RETRIES) {
            // Keep it queued and try again later, in order.
            clearTimeout(this.retryTimer)
            this.retryTimer = setTimeout(() => void this.flushOutbox(), retryDelay(item.attempts - 1))
            return
          }
          outcome = { kind: 'failed', reason: "Couldn't reach the server" }
        }
        if (outcome.kind === 'failed') console.warn('send failed', result.errorCode, result.errorMessage)
        const settle = async () => {
          if (!currentSession()) return
          if (!this.state.outbox.includes(item)) return // Deletion can cancel an in-flight original.
          this.state.outbox = this.state.outbox.filter((queued) => queued !== item)
          if (item.meDeletionBatch) await this.settleMeDeletionBatch(item, outcome.kind === 'failed')
          if (item.groupTopic) {
            this.topicSockets.delete(item.messageId)
            const current = this.state.groupTopics?.[item.conversationId]
            if (outcome.kind === 'failed') {
              if (item.groupTopic.recovery === 'request') {
                this.dropTopicRecoveryRequest(item.conversationId, item.messageId)
                this.state.alerts.push({ id: item.messageId, text: 'Could not request the current topic. Wait for the group to sync and try again.' })
              } else if (!item.groupTopic.recovery) this.state.alerts.push({ id: item.messageId, text: rosterConflict
                ? 'The relay could not confirm the current group membership. Wait for group changes to sync, then set the topic again.'
                : 'Group topic delivery failed. Set the topic again to retry.' })
            } else if (item.groupTopic.candidate) {
              const candidate = item.groupTopic.candidate
              this.stageGroupTopic(item.conversationId, current, applyGroupTopic(current, candidate, candidate))
            }
            try { await this.persist() } catch (error) {
              if (currentSession()) {
                if (current) this.state.groupTopics![item.conversationId] = current
                else delete this.state.groupTopics?.[item.conversationId]
                this.deliveryFenced = true
                try { this.ws?.close() } catch { /* Preserve the failure. */ }
              }
              throw error
            }
            if (currentSession()) this.emitView()
          } else {
            if (outcome.kind === 'failed')
              await this.setStatus(item.conversationId, item.messageId, 'failed', outcome.reason)
            else await this.setStatus(item.conversationId, item.messageId, 'sent')
            await this.removeHiddenSend(item.conversationId, item.messageId).catch(() => undefined)
            await this.cleanupDeletion(item.conversationId).catch(() => undefined)
            await this.reconcileHiddenSends(item.conversationId).catch(() => this.scheduleHiddenSendCleanup())
            if (item.restrictedChannelSetup === 'welcome') {
              const channel = this.conv(item.conversationId)
              if (outcome.kind === 'failed' && channel) this.failRestrictedChannelSetup(channel, item.messageId)
              await this.persistRestrictedMembership()
              this.emitView()
            } else await this.persist()
          }
        }
        await (locked ? settle() : this.exclusive(settle))
      }
    } finally {
      this.flushing = false
      // One handoff only when the session changed. A same-session timeout or
      // retry response must retain its existing reconnect/backoff behavior.
      if (!currentSession() && !this.deliveryFenced && !this.endingSession && this.account && this.connection === 'online' && this.state.outbox.length > 0) {
        void this.flushOutbox()
      }
    }
  }

  private request(encode: (requestId: number) => Uint8Array, expectedSocket?: WebSocket): Promise<ServerFrameView | undefined> {
    const ws = this.ws
    if (!ws || (expectedSocket && ws !== expectedSocket) || ws.readyState !== WebSocket.OPEN || this.connection !== 'online') {
      return Promise.resolve(undefined)
    }
    const id = this.requestId()
    return new Promise((resolve) => {
      // A connection that stops answering is replaced; the request counts
      // as lost and whatever sent it retries after reconnecting.
      const timeout = setTimeout(() => {
        if (!this.waiters.delete(id)) return
        resolve(undefined)
        console.warn('request timed out; reconnecting')
        ws.close()
      }, REQUEST_TIMEOUT_MS)
      this.waiters.set(id, (frame) => {
        clearTimeout(timeout)
        resolve(frame)
      })
      ws.send(plain(encode(id)))
    })
  }

  // ---- helpers ---------------------------------------------------------------

  /**
   * Sends a staged commit and waits for the server. Accepted: applied.
   * Conflict: discarded. No answer: kept pending until reconnect.
   */
  private async sendCommit(
    pending: PendingCommit,
    commit: Uint8Array,
    recipients: string[],
    welcome?: { envelope: Uint8Array; recipients: string[] },
    /**
     * Devices that are members once the server accepts this commit
     * (ADR-0035). Without it the server keeps the old member list, and a
     * removed member keeps send and call access.
     */
    membersAfter?: string[],
    canSend?: () => boolean,
  ): Promise<CommitOutcome> {
    this.topicMembershipMutations.add(pending.conversationId)
    try {
      return await this.sendStagedCommit(pending, commit, recipients, welcome, membersAfter, canSend)
    } finally {
      this.topicMembershipMutations.delete(pending.conversationId)
    }
  }

  private async sendStagedCommit(
    pending: PendingCommit,
    commit: Uint8Array,
    recipients: string[],
    welcome?: { envelope: Uint8Array; recipients: string[] },
    membersAfter?: string[],
    canSend?: () => boolean,
  ): Promise<CommitOutcome> {
    const id = fromHex(pending.conversationId)
    const socket = this.ws
    const restricted = !!this.conv(pending.conversationId)?.channelParentId
    if (recipients.length === 0 && !welcome) {
      // Nobody else to tell (e.g. the last other member left).
      await this.finishCommit(pending)
      return 'accepted'
    }
    const durableStage = restricted || pending.verifiedRejoin
    if (durableStage) {
      // A relay can accept the commit and its welcome before this worker sees
      // the reply. Preserve the staged MLS commit and recovery hash first.
      this.state.pendingCommit = pending
      await this.persistRestrictedMembership()
    }
    if ((canSend && !canSend()) || (pending.verifiedRejoin &&
        (!socket || socket !== this.ws || socket.readyState !== WebSocket.OPEN || this.endingSession)) || (pending.repairReceipt &&
        (!socket || socket !== this.ws || socket.readyState !== WebSocket.OPEN || this.endingSession))) {
      // No request was issued. Discard the staged state durably before retrying.
      this.core!.discardCommit(id)
      this.state.pendingCommit = undefined
      await this.persistRestrictedMembership()
      if (canSend) throw new RestrictedAdmissionUnsent()
      return 'lost'
    }
    if (pending.repairReceipt && socket) this.restrictedRepairAttempt = { socket, messageId: pending.repairReceipt.messageId }
    const result = await this.request((requestId) =>
      welcome
        ? encodeSendWithWelcome(
            requestId,
            commit,
            recipients.map(fromHex),
            welcome.envelope,
            welcome.recipients.map(fromHex),
            (membersAfter ?? []).map(fromHex),
          )
        : encodeSend(requestId, commit, recipients.map(fromHex), !!pending.repairReceipt, (membersAfter ?? []).map(fromHex)),
      pending.verifiedRejoin ? socket : undefined,
    )
    if (!result) {
      // The server may or may not have accepted it; ask once reconnected.
      if (!durableStage) {
        this.state.pendingCommit = pending
        await this.persist()
      }
      return 'lost'
    }
    if (result.kind === 'send_result' && result.accepted) {
      try { await this.finishCommit(pending) } catch (error) {
        if (pending.verifiedRejoin && !this.endingSession) {
          this.deliveryFenced = true
          try { this.ws?.close() } catch { /* Preserve the settlement failure. */ }
        }
        throw error
      }
      return 'accepted'
    }
    this.core!.discardCommit(id)
    if (durableStage) {
      this.state.pendingCommit = undefined
      try { await this.persist() } catch (error) {
        this.deliveryFenced = true
        try { this.ws?.close() } catch { /* Preserve the write failure. */ }
        throw error
      }
    }
    if (result.kind === 'error' && result.errorCode === RATE_LIMITED) return 'limited'
    return result.epochConflict ? 'conflict' : 'rejected'
  }

  private pruneRestrictedRevocations(channel: Conversation) {
    if (!channel.channelRevokedDevices?.length) return
    const child = this.restrictedRoster(channel.id)
    if (!child) return
    channel.channelRevokedDevices = channel.channelRevokedDevices.filter((device) => child.some((entry) => entry.device === device))
    if (!channel.channelRevokedDevices.length) delete channel.channelRevokedDevices
  }

  /** Applies an accepted commit; for additions, introduces us to newcomers. */
  private async finishCommit(p: PendingCommit) {
    const conv = this.conv(p.conversationId)
    if (conv?.channelParentId) this.settlingRestrictedChannels.add(conv.id)
    this.core!.confirmCommit(fromHex(p.conversationId))
    if (conv?.channelParentId) this.pruneRestrictedRevocations(conv)
    else if (this.options.restrictedChannels) await this.rememberRestrictedRevocations(p.conversationId)
    if (this.options.groupTopics || this.state.groupTopics || this.state.topicRecoverySends || this.state.outbox.some((item) => item.groupTopic)) this.advanceTopicGeneration(p.conversationId)
    this.refreshCallKeys(p.conversationId)
    if (conv && !conv.self) {
      const peers = this.peersOf(p.conversationId)
      this.retainOrdinaryAdmins(conv, peers)
      await this.endRemovedPeerLiveLocations(p.conversationId, conv.peers, peers)
      conv.peers = peers
      this.pruneLocality(p.conversationId)
    }
    if (conv) await this.observeKeysIn(p.conversationId)
    if (!this.core!.hasPendingProposals(fromHex(p.conversationId))) delete this.state.leaving[p.conversationId]
    if (p.invitees && conv?.self) {
      await this.queueDeviceSync(p.conversationId)
    } else if (p.invitees) {
      for (const i of p.invitees) {
        if (i.account !== this.myAccount() && i.username) this.state.usernames[i.account] = i.username
      }
      if (!conv?.channelParentId) {
        if (conv?.name) this.queueGroupInfo(p.conversationId, conv.name, conv.admins ?? [])
        this.queueProfile(p.conversationId)
      }
    }
    this.state.pendingCommit = undefined
    if (p.repairReceipt) this.recent.add(p.repairReceipt.messageId)
    this.reconcileRestrictedChannelNames()
    if (conv?.channelParentId) {
      if (p.invitees) this.queueRestrictedChannelInfo(conv)
      this.retryRestrictedBinding(conv)
    }
    try { await this.persist() } catch (error) {
      if (p.verifiedRejoin || conv?.channelParentId || this.pendingChannelNames.size) {
        this.deliveryFenced = true
        try { this.ws?.close() } catch { /* Preserve the write failure. */ }
      }
      throw error
    }
    this.pendingChannelNames.clear()
    if (conv?.channelParentId) this.settlingRestrictedChannels.delete(conv.id)
    this.emitView()
    if (!conv?.channelParentId) void this.repairRestrictedChannels()
  }

  /** An ordinary group role cannot survive an interval with no leaf for the account. */
  private retainOrdinaryAdmins(conv: Conversation, peers: string[]) {
    if (conv.channelParentId || awaitingChannelBinding(conv) || !isGroupView(conv)) return
    conv.ordinaryGroup = true
    const me = this.myAccount()
    const before = new Set(conv.peers)
    const after = new Set(peers)
    // An arriving account cannot inherit an earlier role from a cached list.
    // Keep fences only for current accounts; a later Add creates a fresh one.
    conv.adminGrantRequired = [...new Set([
      ...(conv.adminGrantRequired ?? []).filter((account) => account === me || after.has(account)),
      ...peers.filter((account) => !before.has(account)),
    ])]
    if (conv.admins) conv.admins = conv.admins.filter((admin) => admin === me || (before.has(admin) && after.has(admin)))
  }

  /** Clears all other members' live points in a conversation we left. Under the lock (issue #114). */
  private async endGroupLiveLocations(conversationId: string) {
    this.forgetLocality(conversationId)
    const seen = this.state.liveSeen.filter((l) => l.conversationId === conversationId)
    this.state.liveSeen = this.state.liveSeen.filter((l) => l.conversationId !== conversationId)
    const ids = new Set(seen.map((l) => l.messageId))
    for (const m of await this.stored(conversationId)) if (m.live && !m.live.ended) ids.add(m.id)
    for (const id of ids) await this.endLiveMessage(conversationId, id)
  }

  private async endRemovedPeerLiveLocations(conversationId: string, previousPeers: string[], peers: string[]) {
    const current = this.headerLocalities.get(conversationId)
    if (current && (!peers.includes(current.from) || !this.localityMember(conversationId, current.from, current.device))) {
      this.forgetLocality(conversationId)
    }
    const removedAccounts = previousPeers.filter((p) => !peers.includes(p))
    if (removedAccounts.length === 0) return
    const list = await this.stored(conversationId)
    const removedIds = list
      .filter((m) => removedAccounts.includes(m.from) && m.live && !m.live.ended)
      .map((m) => m.id)
    for (const messageId of removedIds) await this.endLiveMessage(conversationId, messageId, true)
    this.state.liveSeen = this.state.liveSeen.filter(
      (l) => l.conversationId !== conversationId || !removedIds.includes(l.messageId),
    )
  }

  /** Settles a commit whose server answer was lost (see `PendingCommit`). */
  private async resolvePendingCommit(currentSocket: () => boolean = () => true) {
    const p = this.state.pendingCommit
    if (!p) return
    let serverHash: string | undefined
    try {
      serverHash = (await api.groupEpoch(this.account!.token, toBase64(fromHex(p.conversationId)))).last_commit_hash
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) return // try again on the next reconnect
    }
    if (!currentSocket()) return
    if (commitWasAccepted(p.commitHash, serverHash)) {
      await this.finishCommit(p)
    } else if (!p.repairReceipt) {
      // A newer hash cannot disprove an older repair. Its queued receipt or
      // a competing authenticated commit must resolve that staged epoch.
      this.core!.discardCommit(fromHex(p.conversationId))
      this.state.pendingCommit = undefined
      this.reconcileRestrictedChannelNames()
      if (this.pendingChannelNames.size) {
        await this.persistRestrictedMembership()
        this.pendingChannelNames.clear()
        this.emitView()
      } else await this.persist()
    }
  }

  private checkAccountSession(account: Account, core: CoreClient, epoch: number) {
    if (this.endingSession || this.account !== account || this.core !== core || this.draftEpoch !== epoch) {
      throw new Error('The account session ended; try again')
    }
  }

  /** Validate UI-selected IDs independently of the UI, including after async waits. */
  private checkGroupSelection(account: Account, core: CoreClient, epoch: number, accountIds: string[]) {
    this.checkAccountSession(account, core, epoch)
    for (const id of accountIds) {
      const normalized = id.replaceAll('-', '').toLowerCase()
      if (!/^[0-9a-f]{32}$/.test(normalized) || normalized === deviceHex(account.accountId) ||
        !Object.values(this.state.conversations).some((c) => !c.channelParentId && !c.channelInfoCandidate && this.profileRefreshConversation(c) && c.peers[0] === normalized)) {
        throw new Error('A selected contact is not an active, accepted contact')
      }
    }
  }

  /** Resolve usernames and selected contacts, then claim and verify their current device keys. */
  private async resolve(usernames: string[], accountIds: string[] = [], check: () => void = () => {}, excluded: string[] = [], maxInvitees = MAX_GROUP_MEMBERS - 1): Promise<Invitee[]> {
    const { account } = this.ready()
    const existing = new Set(excluded.map(deviceHex))
    const selected = [...new Set(accountIds.map(deviceHex))].filter((id) => !existing.has(id))
    const unique = [...new Set(usernames.map((p) => p.trim().toLowerCase()).filter(Boolean))].filter(
      (p) => p !== account.username,
    )
    const found = await Promise.all(unique.map(async (username) => {
      try {
        return { username, ...(await api.lookup(account.token, username)) }
      } catch (e) {
        throw new Error(`${username}: ${describeError(e)}`)
      }
    }))
    check()
    const targets = new Map<string, { username: string; devices: string[] }>()
    for (const f of found) {
      const id = deviceHex(f.account_id)
      if (id !== deviceHex(account.accountId) && !existing.has(id) && !targets.has(id)) {
        targets.set(id, { username: f.username, devices: f.device_ids })
      }
    }
    const targetAccounts = new Set([...targets.keys(), ...selected])
    if (targetAccounts.size > 0 && targetAccounts.size > maxInvitees) {
      throw new Error(`Groups are limited to ${MAX_GROUP_MEMBERS} people`)
    }
    for (let i = 0; i < selected.length; i += 200) {
      const chunk = selected.slice(i, i + 200)
      const directory = await api.devicesOf(account.token, chunk)
      check()
      const entries = new Map(Object.entries(directory.devices).map(([id, devices]) => [deviceHex(id), devices]))
      for (const id of chunk) {
        const devices = entries.get(id) ?? []
        const username = targets.get(id)?.username || this.state.usernames[id] || ''
        targets.set(id, { username, devices })
      }
    }
    if (targets.size === 0) return []
    for (const target of targets.values()) {
      if (target.devices.length === 0) throw new Error(`${target.username || 'A contact'} has no keys available right now; try again later`)
    }
    // UUIDs can use either spelling. Do not claim the same device twice.
    const requested = [...new Map([...targets.values()].flatMap((target) => target.devices).map((id) => [deviceHex(id), id])).values()]
    const packages = new Map<string, string>()
    for (let i = 0; i < requested.length; i += 200) {
      const claimed = await api.claim(account.token, requested.slice(i, i + 200))
      check()
      for (const [id, key] of Object.entries(claimed.key_packages)) packages.set(deviceHex(id), key)
    }
    return [...targets].map(([id, target]) => {
      const devices = [...new Set(target.devices.map(deviceHex))].filter((d) => packages.has(d))
      if (devices.length === 0) throw new Error(`${target.username || 'A contact'} has no keys available right now; try again later`)
      const identities = devices.map((d) => makeIdentity(id, d))
      const keyPackages = devices.map((d) => fromBase64(packages.get(d)!))
      this.checkIdentities(identities, keyPackages)
      return { username: target.username, account: id, devices, identities, keyPackages }
    })
  }

  private queueRestrictedChannelInfo(channel: Conversation) {
    const messageId = randomId()
    const envelope = this.core!.sendRestrictedChannelInfo(fromHex(channel.id), fromHex(channel.channelParentId!), channel.name!, channel.channelNameRevision ?? 0, Date.now(), messageId)
    this.state.outbox.push({ messageId: toHex(messageId), conversationId: channel.id, envelope: toBase64(envelope), recipients: this.recipients(channel.id), silent: true, restrictedChannelSetup: 'binding' })
    delete channel.channelNeedsBinding
  }

  private queueGroupInfo(conversationId: string, name: string, admins: string[], grantedAdmin?: string) {
    const messageId = randomId()
    const envelope = this.core!.sendGroupInfo(fromHex(conversationId), name, admins.map(fromHex), Date.now(), messageId,
      grantedAdmin ? fromHex(grantedAdmin) : undefined)
    this.state.outbox.push({
      messageId: toHex(messageId),
      conversationId,
      envelope: toBase64(envelope),
      recipients: this.recipients(conversationId),
    })
  }

  /** Records a local profile change without copying profile data to server-visible state. */
  private noteProfileChanged() {
    this.state.profileRevision = (this.state.profileRevision ?? 0) + 1
  }

  /** An active, accepted direct conversation that may use profile recovery. */
  private profileRefreshConversation(conv: Conversation): boolean {
    return !conv.self && !conv.status && !conv.request && !conv.channelParentId && !awaitingChannelBinding(conv) && conv.peers.length === 1 && !isGroupView(conv) && !this.state.blocked.includes(conv.peers[0])
  }

  /** A returning device asks every existing direct contact for its current encrypted profile. */
  private queueProfileRefreshes() {
    for (const conv of Object.values(this.state.conversations)) {
      if (this.profileRefreshConversation(conv)) this.queueProfile(conv.id, true)
    }
  }

  /** Returns each own profile revision once per direct conversation. */
  private returnProfileRefresh(conversationId: string) {
    const conv = this.conv(conversationId)
    if (!conv || !this.profileRefreshConversation(conv)) return
    const revision = this.state.profileRevision ?? 0
    this.state.profileRefreshes ??= {}
    if (this.state.profileRefreshes[conversationId] === revision) return
    this.queueProfile(conversationId)
    this.state.profileRefreshes[conversationId] = revision
  }

  /**
   * Queues an encrypted profile update. Only one queued update per conversation
   * is retained, plus one that may already be in flight. This bounds reconnect
   * refreshes and keeps the most recent name and avatar.
   */
  private queueProfile(conversationId: string, refresh = false) {
    const conv = this.conv(conversationId)
    if (!conv || awaitingChannelBinding(conv) || (conv.channelParentId && !this.restrictedChannelReady(conv, false)) ||
        (conv.peers.length === 1 && !isGroupView(conv) && this.state.blocked.includes(conv.peers[0]))) return
    if (!this.account!.displayName) return // linked device still waiting for its name
    const messageId = randomId()
    const avatar = this.account!.avatar ? fromBase64(this.account!.avatar) : new Uint8Array()
    const queued: Outgoing = {
      messageId: toHex(messageId),
      conversationId,
      envelope: toBase64(this.core!.sendProfile(fromHex(conversationId), this.account!.displayName, avatar, refresh, Date.now(), messageId)),
      recipients: this.recipients(conversationId),
      profile: true,
    }
    const previous = this.state.outbox.find((item) => item.profile && item.conversationId === conversationId && item.messageId !== this.sendingOutboxId)
    if (previous) Object.assign(previous, queued)
    else this.state.outbox.push(queued)
  }

  /**
   * Device ids (hex) of every member, this device included. A member whose
   * identity is not 32 bytes is skipped: it cannot be addressed, and it must
   * not stop the rest of the group from sending (audit H1).
   */
  private memberDevices(conversationId: string): string[] {
    return (this.core!.members(fromHex(conversationId)) as Uint8Array[])
      .map((m) => trySplitIdentity(m))
      .filter((m): m is { account: string; device: Uint8Array; deviceId: string } => m !== undefined)
      .map((m) => m.deviceId)
  }

  /** Device id (hex) to account id (hex), from the core's group state. */
  private deviceAccounts(conversationId: string): Map<string, string> {
    const owners = new Map<string, string>()
    for (const m of this.core!.members(fromHex(conversationId)) as Uint8Array[]) {
      const split = trySplitIdentity(m)
      if (split) owners.set(split.deviceId, split.account)
    }
    return owners
  }

  /** Member devices after every device of `accounts` leaves. */
  private withoutAccounts(conversationId: string, accounts: string[]): string[] {
    const owners = this.deviceAccounts(conversationId)
    return this.memberDevices(conversationId).filter((d) => !accounts.includes(owners.get(d) ?? ''))
  }

  /** Device ids (hex) of every member except this device. */
  private recipients(conversationId: string): string[] {
    const me = toHex(splitIdentity(this.core!.identity()).device)
    return this.memberDevices(conversationId).filter((d) => d !== me)
  }

  private myAccount(): string {
    return this.account ? this.account.accountId.replaceAll('-', '') : ''
  }

  /** Other members' account ids, from the core's current group state. */
  private peersOf(conversationId: string): string[] {
    const me = this.myAccount()
    const accounts = (this.core!.members(fromHex(conversationId)) as Uint8Array[])
      .map((m) => trySplitIdentity(m)?.account)
      .filter((a): a is string => a !== undefined)
    return [...new Set(accounts.filter((a) => a !== me))]
  }

  private group(conversationId: string): Conversation {
    // Through `conv()`: a raw lookup of `__proto__` on a plain map returns
    // `Object.prototype`, which is truthy, and every caller then writes
    // into what it got back (leaveGroup sets `status`, acceptRequest clears
    // `request`, the admin helpers set `admins`).
    const conv = this.conv(conversationId)
    if (!conv || awaitingChannelBinding(conv)) throw new Error('Unknown conversation')
    return conv
  }

  private requireAdmin(conversationId: string): Conversation {
    const conv = this.group(conversationId)
    if (conv.status) throw new Error("You're no longer in this group")
    if (!(conv.admins ?? []).includes(this.myAccount())) throw new Error('Only group admins can do that')
    return conv
  }

  private requireCommitPossible() {
    if (this.connection !== 'online') throw new Error('You need to be online to change the group')
    if (this.state.pendingCommit) throw new Error('Still finishing an earlier group change; try again shortly')
  }

  private nameOf(account: string): string {
    return this.state.names[account] ?? this.state.usernames[account] ?? 'New contact'
  }

  private title(c: Conversation): string {
    const name = this.pendingChannelNames.has(c.id) ? this.pendingChannelNames.get(c.id) : c.name
    return name ?? (c.peers.map((p) => this.nameOf(p)).join(', ') || 'Just you')
  }

  /** Checks an attachment from the wire; undefined if it is unusable. */
  private receivedFile(a: AttachmentView): StoredFile | undefined {
    if (a.blobId.length !== 16 || a.key.length !== 32 || a.digest.length !== 32) return undefined
    if (!(a.size > 0 && a.size <= MAX_ATTACHMENT_BYTES)) return undefined
    const thumbnail = a.thumbnail
    const mime = safeMime(a.mime)
    return {
      blobId: toHex(a.blobId),
      key: toBase64(a.key),
      digest: toBase64(a.digest),
      size: a.size,
      mime,
      name: safeName(a.name),
      ...safeSize(a.width, a.height),
      thumbnail: thumbnail.length > 0 && thumbnail.length <= MAX_RECEIVED_THUMB_BYTES ? toBase64(thumbnail) : undefined,
      durationMs: safeDuration(a.durationMs),
      voiceNote: a.voiceNote && mime.startsWith('audio/') ? true : undefined,
    }
  }

  private async appendMessage(conversationId: string, message: StoredMessage) {
    const list = await this.stored(conversationId)
    list.push(message)
    this.rememberDeletionOriginals(conversationId, list)
    let changed = false
    const ledger = await this.changeDeletions((next) => { changed = this.mergeDeletionEvidence(next, conversationId, list); return changed })
    if (changed) this.emitDeletionBarrier(conversationId, ledger, list)
    const redacted = this.redactedHistory(conversationId, list, ledger)
    for (const record of ledger.records.filter((t) => suppresses(t, message, conversationId, this.myAccount()))) this.applyDeletionEffects({ ...record, target: message.id })
    await this.putBackupHistory(conversationId, redacted)
    this.refreshDeletionPreview(conversationId, redacted)
    if (redacted.find((m) => m.id === message.id)?.deleted) {
      this.emit({ type: 'messages', conversationId })
      this.emitView()
      return
    }
    const conv = this.conv(conversationId)
    if (conv && message.kind !== 'notice') {
      conv.lastText = message.live
        ? 'Live location'
        : message.location
          ? 'Location'
        : message.file
        ? [attachmentLabel(message.file.mime, message.file.name, message.file.voiceNote), message.text].filter(Boolean).join(': ')
        : message.text
      conv.lastAt = Math.max(conv.lastAt, message.sentAt)
    }
    this.emit({ type: 'messages', conversationId })
    this.emitView()
  }

  private async setStatus(conversationId: string, messageId: string, status: ChatMessage['status'], error?: string) {
    if (this.account) {
      const ledger = await this.readDeletions()
      if (ledger.records.some((t) => t.localIntent && t.conversation === conversationId && t.eventId === messageId)) {
        await this.changeDeletions((next) => {
          const intent = next.records.find((t) => t.localIntent && t.conversation === conversationId && t.eventId === messageId)!
          intent.acknowledged = status === 'sent'
          intent.status = status === 'failed' ? 'failed' : undefined
          intent.error = status === 'failed' ? 'Deletion delivery is unconfirmed. Retry the request.' : undefined
          return true
        })
        this.emit({ type: 'messages', conversationId })
        return
      }
    }
    const list = await this.stored(conversationId)
    const message = list.find((m) => m.id === messageId)
    // A receipt may already have moved it past 'sent'.
    if (!message || (status === 'sent' && message.status !== 'sending')) return
    message.status = status
    message.error = error
    await this.putBackupHistory(conversationId, list)
    this.emit({ type: 'messages', conversationId })
  }

  /** Recover only loaded history. The caller holds the lock, excluding provisional acceptance. */
  private async recoverUnacceptedMessages(conversationId: string, list: StoredMessage[]) {
    const queued = new Set([
      ...this.state.outbox.map((item) => item.messageId),
      ...this.state.transfers.filter((item) => item.kind === 'upload').map((item) => item.messageId),
    ])
    let changed = false
    for (const message of list) {
      if (message.from !== 'me' || message.status !== 'sending' || queued.has(message.id)) continue
      // The sealed body, if any, remains available for an explicit retry.
      message.status = 'failed'
      message.error = 'Not accepted on this device. Try again.'
      changed = true
    }
    // This is derived display recovery, not send acceptance. Keep readable history available.
    if (changed) await this.putBackupHistory(conversationId, list).catch(() => undefined)
  }

  private markBackupDirty() {
    this.backupDirty = true
    this.backupGeneration++
  }

  private async putBackupHistory(conversationId: string, list: StoredMessage[]) {
    await this.store.putJson(`messages:${conversationId}`, list)
    this.markBackupDirty()
  }

  private startBackupTimer() {
    this.backupTimer ??= setInterval(() => {
      if (this.connection === 'online' && this.backupDirty && this.state.backup) {
        this.backupNow().catch((e) => console.warn('backup failed', e))
      }
    }, BACKUP_INTERVAL_MS)
  }

  private async persist({ markBackupDirty = true, write }: {
    markBackupDirty?: boolean
    write?: { kind: 'activateBackup'; key: CryptoKey; backup: NonNullable<State['backup']>; signal: AbortSignal }
      | { kind: 'linkedIdentity' }
      | { kind: 'omitAlert'; id: string }
  } = {}) {
    if (this.deliveryFenced) throw new Error('Delivery failed; create a fresh engine')
    if (markBackupDirty) this.markBackupDirty()
    this.state.seen = this.recent.toJSON()
    // Retain already decrypted own-device input before persisting a consumed MLS ratchet.
    // If both ledger and app writes fail, replay must not lose the only normalized input.
    if (this.state.pendingMeDeletions) await this.store.putJson('me-deletion-inbox:' + this.ready().account.accountId, this.state.pendingMeDeletions)
    this.state.localityTimeFloor = Math.floor(this.localityClock.now())
    // Capture the core and app snapshots before encryption yields.
    const core = this.core!.snapshot()
    const appState = write?.kind === 'activateBackup' ? { ...this.state, backup: write.backup }
      : write?.kind === 'omitAlert' ? { ...this.state, alerts: this.state.alerts.filter(({ id }) => id !== write.id) }
      : this.state
    const app = new TextEncoder().encode(JSON.stringify(appState))
    if (write?.kind === 'activateBackup') {
      await this.store.activateBackup(core, app, write.key, write.signal)
    } else {
      const entries: [string, Uint8Array][] = [['core', core], ['app', app]]
      if (write?.kind === 'linkedIdentity') entries.push(['account', new TextEncoder().encode(JSON.stringify(this.ready().account))])
      await this.store.putBatch(entries)
    }
    this.pendingTopicViews.clear()
    this.acceptingMeDeletionSync.clear()
    for (const [conversationId, draft] of this.draftChanges) this.emit({ type: 'draft', conversationId, draft })
    this.draftChanges.clear()
  }

  private exclusive<T>(fn: () => Promise<T>, allowFenced = false): Promise<T> {
    const guarded = () => {
      if (this.deliveryFenced && !allowFenced) throw new Error('Delivery failed; create a fresh engine')
      return fn()
    }
    const run = this.lock.then(guarded, guarded)
    this.lock = run.catch(() => undefined)
    return run
  }

  private ready(): { account: Account; core: CoreClient } {
    if (!this.account || !this.core) throw new Error('not signed in')
    return { account: this.account, core: this.core }
  }

  private requestId(): number {
    this.nextRequestId = (this.nextRequestId % 0x7fff_ffff) + 1
    return this.nextRequestId
  }

  private setConnection(state: ConnectionState) {
    this.connection = state
    if (state !== 'online') this.clearTyping()
    this.emitView()
    if (state === 'online') void this.reportCallStats()
  }

  private emitView() {
    this.emit({ type: 'view', view: this.view() })
  }
}

function validDisplayName(value: string): string {
  const name = value.trim()
  if (!name) throw new Error('Display name is required')
  if ([...name].length > MAX_DISPLAY_NAME_LENGTH) throw new Error(`Display name must be ${MAX_DISPLAY_NAME_LENGTH} characters or fewer`)
  return name
}

/** A call signal from a message, if well formed. */
function parseCall(view: CallView): CallSignal | undefined {
  const kind = CALL_KINDS[view.kind]
  if (!kind || view.callId.length !== 16) return undefined
  const signal: CallSignal = { callId: toHex(view.callId), kind }
  if (kind === 'offer' && view.group) return { ...signal, group: true, video: view.video }
  if (kind === 'offer' || kind === 'answer') {
    signal.sdp = safeSignalText(view.sdp, 64 * 1024)
    if (!signal.sdp) return undefined
  }
  if (kind === 'candidate') {
    signal.candidate = safeSignalText(view.candidate, 4 * 1024)
    if (!signal.candidate) return undefined
  }
  if (kind === 'offer') signal.video = view.video
  if (view.toDevice.length === 16) signal.toDevice = toHex(view.toDevice)
  return signal
}

export function describeError(e: unknown): string {
  if (e instanceof ApiError) return e.message
  return e instanceof Error ? e.message : String(e)
}
