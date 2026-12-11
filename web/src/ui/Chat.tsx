import { Fragment, type FormEvent, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { CoreClient } from '../core/client'
import type { AppView, ChatMessage, ConversationSummary, GroupCallStatus, MemberInfo } from '../core/protocol'
import { RestrictedChannelDeviceRecovery, RestrictedChannelForm, channelFamilies, validChannelName, visibleChildChannels } from './RestrictedChannels'
import { SetupActions, SetupBanner, useSetup } from './Banners'
import { Devices } from './Devices'
import { VerifiedRejoin } from './VerifiedRejoin'
import { ServerStorage } from './ServerStorage'
import { Invite } from './Invite'
import { Backup } from './Backup'
import { Avatar, useAvatarPhoto } from './Avatar'
import { Menu, type MenuItem } from './Menu'
import { MessageActions } from './MessageActions'
import { DeletionConfirmation } from './DeletionConfirmation'
import { projectAcceptedDeletions } from './deletion'
import { Attachment } from './Attachment'
import { Recorder } from './Recorder'
import { Media } from './Media'
import { LocationCard, ShareLocation } from './Location'
import { ContactLiveLocations, LiveCard, LiveSharing, type LiveShare } from './Live'
import { CallScreen, useCall } from './Call'
import { CallController } from './calls'
import { GroupCallScreen, useGroupCall } from './GroupCall'
import { GroupCallController } from './groupCall'
import { groupCallStatusPoller } from './groupCallStatus'
import { probeClip } from './media'
import type { MediaInfo } from '../core/protocol'
import { BlockedList, DeleteAccount, RenameUsername, ReportForm } from './Safety'
import { GroupTopic } from './GroupTopic'
import { VerificationBadge, Verify } from './Verify'
import {
  type NotificationState,
  type PushSetup,
  enableNotifications,
  notificationState,
  preparePush,
  reconnectNotifications,
  resetNotificationSubscription,
  resetNotificationWorker,
  refreshSubscription,
} from '../notifications'
import { useVisualViewport } from './useVisualViewport'
import { MessageText } from './MessageText'
import { reactionLabel } from './reactions'
import { useMessageScroll, type MessageScrollPosition } from './useMessageScroll'
import './issue132-chat.css'
import { localityLabel } from '../core/locality'
import type { LocalityInfo } from '../core/protocol'
import { ConversationDrafts, useConversationDraft } from './useConversationDrafts'
import { useModalBackground } from './useModalBackground'
import { ReplyPreview, quoteMessage, typingLabel, useRemoteTyping, useSendTyping } from './messageInteractions'
import type { ReplyPreview as ReplyQuote } from '../core/protocol'
import { isIosDevice } from '../pwa'
import { filterConversations, highlightTitle, normalizeSearch, searchUsername } from './conversationSearch'

type Ready = Extract<AppView, { phase: 'ready' }>

const STATUS_LABEL: Record<ChatMessage['status'], string> = {
  sending: 'Sending…',
  sent: 'Sent',
  delivered: 'Delivered',
  read: 'Read',
  failed: 'Not sent',
  received: 'Received',
}

const STATUS_ICON: Record<ChatMessage['status'], string> = {
  sending: '…',
  sent: '✓',
  delivered: '✓✓',
  read: '✓✓',
  failed: '!',
  received: '',
}

export function dayLabel(at: number, now: number): string {
  const date = new Date(at)
  const today = new Date(now)
  if (date.toDateString() === today.toDateString()) return 'Today'
  const yesterday = new Date(now)
  yesterday.setDate(yesterday.getDate() - 1)
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday'
  return date.toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' })
}

/** Milliseconds until the next local midnight, never less than 1 second. */
export function msUntilNextMidnight(now: Date): number {
  const midnight = new Date(now)
  midnight.setHours(24, 0, 0, 0)
  return Math.max(1000, midnight.getTime() - now.getTime())
}

export function messageDateTime(at: number): string | undefined {
  const date = new Date(at)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

export function messageLayout(messages: readonly ChatMessage[], now: number) {
  const sameDay = (a: ChatMessage, b: ChatMessage) =>
    new Date(a.sentAt).toDateString() === new Date(b.sentAt).toDateString()
  const joined = (a: ChatMessage | undefined, b: ChatMessage | undefined) =>
    !!a && !!b && a.kind !== 'notice' && b.kind !== 'notice' &&
    a.from === b.from && sameDay(a, b) && b.sentAt >= a.sentAt && b.sentAt - a.sentAt <= 3 * 60_000
  return messages.map((message, index) => ({
    message,
    day: index === 0 || !sameDay(messages[index - 1], message) ? dayLabel(message.sentAt, now) : undefined,
    first: !joined(messages[index - 1], message),
    last: !joined(message, messages[index + 1]),
  }))
}

function AuthenticationRejected({ core, retrying }: { core: CoreClient; retrying: boolean }) {
  const [error, setError] = useState<string>()
  return <div className="notice warning">
    <span>The server did not accept this device. Your local chats and keys remain here. Try again or check another device. Do not clear browser data.</span>{' '}
    <button type="button" className="link small" aria-disabled={retrying} aria-busy={retrying} onClick={() => {
      if (!retrying) {
        setError(undefined)
        void core.retryAuthentication().catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
      }
    }}>Retry sign-in</button>
    {error && <p role="alert">{error}</p>}
    <details>
      <summary>Other recovery options</summary>
      <p>Use another browser profile to link with a signed-in device. Linking does not copy old history.</p>
      <p>If you have a backup and recovery key, restore in another profile. Restore removes your other devices and uses the last backup, not newer local messages.</p>
    </details>
  </div>
}

export function Chat({
  core,
  view,
  showDiagnostics,
  onDiagnostics,
}: {
  core: CoreClient
  view: Ready
  showDiagnostics: boolean
  onDiagnostics: () => void
}) {
  useVisualViewport()
  const drafts = useMemo(() => new ConversationDrafts(core), [core, view.me.account])
  // Reading positions are transient UI state, isolated from other account sessions.
  const scrollPositions = useMemo(() => new Map<string, MessageScrollPosition>(), [core, view.me.account])
  useEffect(() => {
    const available = new Set(view.conversations.map((conversation) => conversation.id))
    for (const id of scrollPositions.keys()) if (!available.has(id)) scrollPositions.delete(id)
  }, [scrollPositions, view.conversations])
  useLayoutEffect(() => {
    drafts.activate()
    return () => drafts.invalidate()
  }, [drafts])
  const [selected, setSelected] = useState<string>()
  const [panel, setPanel] = useState<'chats' | 'settings' | 'chat' | 'group'>('chats')
  const sidebar = useRef<HTMLElement>(null)
  const returnFocus = useRef<HTMLButtonElement | null>(null)
  useLayoutEffect(() => {
    if (selected !== undefined || !returnFocus.current) return
    const target = returnFocus.current
    returnFocus.current = null
    if (target.isConnected) target.focus({ preventScroll: true })
    else sidebar.current?.querySelector<HTMLButtonElement>('[aria-label="New chat"]')?.focus()
  }, [selected])
  const setup = useSetup()
  useEffect(() => {
    void refreshSubscription(core)
  }, [core])
  const [calls] = useState(() => new CallController(core, { deferActivation: true, authBlocked: view.connection === 'auth-rejected' || view.connection === 'auth-retrying' }))
  const [groupCalls] = useState(() => new GroupCallController(core, { deferActivation: true, authBlocked: view.connection === 'auth-rejected' || view.connection === 'auth-retrying' }))
  useLayoutEffect(() => {
    groupCalls.otherBusy = () => calls.busy
    calls.otherBusy = () => groupCalls.busy
    calls.activate()
    groupCalls.activate()
    return () => {
      calls.dispose()
      groupCalls.dispose()
    }
  }, [calls, groupCalls])
  calls.relayOnly = view.relayCalls
  const conversation = view.conversations.find((c) => c.id === selected)
  const contacts = contactChoices(view.conversations)
  const select = (id: string) => {
    setPanel('chats')
    setSelected(id)
  }
  const backToChats = () => {
    setPanel('chats')
    sidebar.current?.querySelector<HTMLButtonElement>('[aria-label="New chat"]')?.focus()
  }
  return (
    <>
      <LiveSharing core={core} sharing={view.liveSharing} />
      <CallScreen calls={calls} />
      <GroupCallScreen calls={groupCalls} />
      <div
        hidden={showDiagnostics}
        className={`chat-layout ${conversation ? 'has-selection' : ''}`}
      >
        <aside className="sidebar" ref={sidebar}>
          <header className="bar me">
            <Avatar name={view.me.displayName} id={view.me.username} account={view.me.account} />
            <div className="who">
              <strong>{view.me.displayName}</strong>
            </div>
            <Menu
              triggerLabel="New chat"
              triggerContent="✎"
              items={[
                { label: 'New chat', onSelect: () => setPanel('chat') },
                { label: 'New group', onSelect: () => setPanel('group') },
              ]}
            />
            <button
              type="button"
              className="icon"
              aria-label="Settings"
              aria-pressed={panel === 'settings'}
              onClick={() => setPanel(panel === 'settings' ? 'chats' : 'settings')}
            >
              ⚙
            </button>
          </header>
          <div
            className={view.connection === 'online' ? 'visually-hidden' : 'connection'}
            role="status"
            aria-label="Connection status"
          >
            {view.connection === 'online' ? 'Connected' : view.connection === 'connecting' ? 'Connecting…' : view.connection === 'auth-retrying' ? 'Retrying sign-in…' : view.connection === 'auth-rejected' ? 'Sign-in rejected' : 'Offline'}
          </div>
          {(view.connection === 'auth-rejected' || view.connection === 'auth-retrying') && <AuthenticationRejected core={core} retrying={view.connection === 'auth-retrying'} />}
          {view.alerts.map((a) => (
            <div key={a.id} className="alert" role="alert">
              <p>{a.text}</p>
              {a.dismissible !== false && (
                <button type="button" className="link small" onClick={() => void core.dismissAlert(a.id)}>
                  Dismiss
                </button>
              )}
            </div>
          ))}
          {panel === 'settings' ? (
            <nav className="settings" aria-label="Settings">
              <div className="settings-head">
                <button type="button" className="link" onClick={backToChats}>
                  ← Chats
                </button>
                <h2>Settings</h2>
              </div>
              <section className="settings-group" aria-labelledby="settings-account">
                <h3 id="settings-account">Account</h3>
                <SettingsIdentity
                  key={view.me.displayName}
                  core={core}
                  account={view.me.account}
                  name={view.me.displayName}
                  username={view.me.username}
                />
                <Invite core={core} />
              </section>
              <section className="settings-group" aria-labelledby="settings-privacy">
                <h3 id="settings-privacy">Notifications &amp; privacy</h3>
                <NotificationToggle core={core} />
                <Privacy
                  core={core}
                  readReceipts={view.readReceipts}
                  relayCalls={view.relayCalls}
                  callStats={view.callStats}
                />
                <BlockedList core={core} />
              </section>
              <section className="settings-group" aria-labelledby="settings-data">
                <h3 id="settings-data">Devices &amp; data</h3>
                <ServerStorage core={core} />
                <Devices core={core} />
                <Backup core={core} backup={view.backup} username={view.me.username} />
                <Media core={core} media={view.media} />
                <SetupActions setup={setup} />
              </section>
              <section className="settings-group" aria-labelledby="settings-about">
                <h3 id="settings-about">About</h3>
                <details>
                  <summary>Location data</summary>
                  <p className="small muted">
                    Approximate city names use <a href="https://www.geonames.org/" target="_blank" rel="noopener noreferrer">GeoNames</a> data,
                    licensed under <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a>.
                  </p>
                </details>
                <button type="button" className="setting-row" aria-label="Diagnostics" onClick={onDiagnostics}>
                  <span>Diagnostics</span>
                  <span className="setting-status">Version &amp; self-test</span>
                </button>
              </section>
              <section className="settings-group danger-zone" aria-labelledby="settings-danger">
                <h3 id="settings-danger">Danger zone</h3>
                <RenameUsername core={core} />
                <DeleteAccount core={core} />
              </section>
            </nav>
          ) : panel === 'chat' || panel === 'group' ? (
            <section className="compose-panel" aria-label={panel === 'chat' ? 'New chat' : 'New group'}>
              <div className="settings-head">
                <button type="button" className="link" onClick={backToChats}>
                  ← Back
                </button>
                <h2>{panel === 'chat' ? 'New chat' : 'New group'}</h2>
              </div>
              {panel === 'chat' ? <NewChat core={core} onStarted={select} /> : <NewGroup core={core} contacts={contacts} onCreated={select} />}
            </section>
          ) : (
            <>
              <SetupBanner setup={setup} />
              <ConversationBrowser
                core={core}
                conversations={view.conversations}
                selected={selected}
                onSelect={select}
                onNewChat={() => setPanel('chat')}
                onInvite={() => setPanel('settings')}
                sharing={view.liveSharing}
              />
            </>
          )}
        </aside>
        {conversation ? (
          <Conversation
            key={`${view.me.account}:${conversation.id}`}
            core={core}
            drafts={drafts}
            scrollPositions={scrollPositions}
            calls={calls}
            groupCalls={groupCalls}
            contacts={contacts}
            id={conversation.id}
            channel={conversation}
            conversations={view.conversations}
            onSelect={select}
            title={conversation.title}
            isGroup={conversation.isGroup}
            memberCount={conversation.memberCount}
            topic={conversation.topic}
            canEditTopic={conversation.canEditTopic}
            canRequestTopic={conversation.canRequestTopic}
            amAdmin={conversation.amAdmin}
            status={conversation.status}
            peer={conversation.peer}
            locality={conversation.locality}
            verification={conversation.verification}
            blocked={conversation.blocked ?? false}
            request={conversation.request}
            typingIndicators={view.typingIndicators}
            connection={view.connection}
            sharingLocation={view.liveSharing.some((share) => share.conversationId === conversation.id)}
            onBack={() => {
              returnFocus.current = sidebar.current?.querySelector<HTMLButtonElement>('.conversations button.active') ?? null
              setSelected(undefined)
            }}
          />
        ) : (
          <section className="placeholder" aria-label="Start a conversation">
            <div className="empty-conversation">
              <svg className="empty-icon" viewBox="0 0 64 64" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M12 10h40v30H28L12 52V10Z" strokeLinejoin="round" />
                <rect x="25" y="23" width="14" height="11" rx="2" />
                <path d="M28 23v-4a4 4 0 0 1 8 0v4" />
              </svg>
              <h2>Your messages are end-to-end encrypted</h2>
              <p className="muted">Select a conversation or start a new one.</p>
              <div className="actions">
                <button type="button" onClick={() => setPanel('chat')}>Start a chat</button>
                <button type="button" className="link" onClick={() => setPanel('group')}>New group</button>
              </div>
            </div>
          </section>
        )}
      </div>
    </>
  )
}

function SettingsIdentity({
  core,
  account,
  name,
  username,
}: {
  core: CoreClient
  account: string
  name: string
  username: string
}) {
  const [copied, setCopied] = useState(false)
  const [displayName, setDisplayName] = useState(name)
  const photo = useAvatarPhoto(account)
  const picker = useRef<HTMLInputElement>(null)
  const { busy, error, run } = useAction()
  return (
    <div className="settings-identity">
      <div className="identity-photo">
        <Avatar name={name} id={username} account={account} size={4} />
        <div className="photo-actions">
          <input
            ref={picker}
            type="file"
            accept="image/*"
            hidden
            data-testid="avatar-input"
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ''
              if (file) void run(() => core.setAvatar(file))
            }}
          />
          <button type="button" className="link small" disabled={busy} onClick={() => picker.current?.click()}>
            {photo ? 'Change photo' : 'Add photo'}
          </button>
          {photo && (
            <button
              type="button"
              className="link small"
              disabled={busy}
              onClick={() => void run(() => core.setAvatar())}
            >
              Remove photo
            </button>
          )}
        </div>
      </div>
      <strong>{name}</strong>
      <form
        className="display-name-form"
        aria-label="Display name"
        onSubmit={(e) => {
          e.preventDefault()
          void run(() => core.setDisplayName(displayName))
        }}
      >
        <label htmlFor="display-name">Display name</label>
        <input
          id="display-name"
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
          required
          maxLength={64}
          autoComplete="name"
        />
        <button type="submit" disabled={busy || displayName.trim() === name}>Save name</button>
      </form>
      <span className="muted small">Your username: {username}</span>
      <button
        type="button"
        className="link small"
        onClick={() => run(async () => {
          await navigator.clipboard.writeText(username)
          setCopied(true)
        })}
      >
        {copied ? 'Copied' : 'Copy username'}
      </button>
      {error && <p role="alert" className="error">{error}</p>}
    </div>
  )
}

/** "Call in progress · Join" while people are in the group's latest call (ADR-0031). */
function OngoingCall({
  core,
  groupCalls,
  id,
  title,
}: {
  core: CoreClient
  groupCalls: GroupCallController
  id: string
  title: string
}) {
  const [call, setCall] = useState<GroupCallStatus>()
  const inCall = useGroupCall(groupCalls)
  useEffect(() => {
    setCall(undefined)
    const { check, stop } = groupCallStatusPoller(() => core.groupCallStatus(id), setCall)
    void check()
    const timer = setInterval(check, 15_000)
    const unsubscribe = core.subscribe((e) => e.type === 'messages' && e.conversationId === id && void check())
    return () => {
      stop()
      clearInterval(timer)
      unsubscribe()
    }
  }, [core, id])
  if (!call || (inCall && inCall.phase !== 'incoming')) return null
  return (
    <p className="notice" role="note">
      {call.video ? '🎥' : '📞'} Call in progress · {call.participants} {call.participants === 1 ? 'person' : 'people'}{' '}
      <button
        type="button"
        className="link"
        onClick={() => void groupCalls.join(id, call.callId, title, call.video).catch(() => undefined)}
      >
        Join
      </button>
    </p>
  )
}

/** Today: the time; otherwise the date. */
function formatWhen(at: number): string {
  const d = new Date(at)
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' })
}

function ConversationBrowser({
  core,
  conversations,
  selected,
  onSelect,
  onNewChat,
  onInvite,
  sharing,
}: {
  core: CoreClient
  conversations: ConversationSummary[]
  selected?: string
  onSelect: (id: string) => void
  onNewChat: () => void
  onInvite: () => void
  sharing: LiveShare[]
}) {
  const [search, setQuery] = useState('')
  const showSearch = conversations.length >= 6
  const query = showSearch ? search : ''
  const input = useRef<HTMLInputElement>(null)
  const nav = useRef<HTMLElement>(null)
  const { busy, error, run } = useAction()
  const filtering = normalizeSearch(query.trim()).length > 0
  const matches = new Set(filterConversations(conversations, query).map((c) => c.id))
  const results = conversations.filter((c) => matches.has(c.id) || (c.channelParentId && matches.has(c.channelParentId)))
  const requests = results.filter((c) => c.request)
  const accepted = results.filter((c) => !c.request)
  const username = searchUsername(query)
  const clear = () => {
    setQuery('')
    input.current?.focus()
  }

  useEffect(() => {
    if (!showSearch) setQuery('')
  }, [showSearch])

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !window.matchMedia('(min-width: 40.001rem)').matches) return
      const target = event.target instanceof Element ? event.target : null
      const editing = target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')
      const slash = event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !editing
      const commandK = event.key.toLowerCase() === 'k' && (event.ctrlKey || event.metaKey) && !event.altKey
      if ((!slash && !commandK) || !input.current?.getClientRects().length) return
      event.preventDefault()
      input.current.focus()
      input.current.select()
    }
    document.addEventListener('keydown', shortcut)
    return () => document.removeEventListener('keydown', shortcut)
  }, [])

  return (
    <nav
      aria-label="Conversations"
      className="conversation-nav"
      ref={nav}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
        if (event.key === 'Escape') {
          event.preventDefault()
          clear()
          return
        }
        const rows = Array.from(nav.current?.querySelectorAll<HTMLButtonElement>('.conversations button') ?? [])
          .filter((row) => row.getClientRects().length > 0)
        const index = rows.indexOf(event.target as HTMLButtonElement)
        if (event.target !== input.current && index === -1) return
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          const next = index === -1
            ? (event.key === 'ArrowDown' ? 0 : rows.length - 1)
            : (index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length
          rows[next]?.focus()
        } else if (event.key === 'Enter' && event.target === input.current && rows.length > 0) {
          event.preventDefault()
          rows[0].click()
        }
      }}
    >
      {showSearch && <div className="conversation-search">
        <span aria-hidden="true">🔍</span>
        <input
          ref={input}
          type="search"
          aria-label="Search conversations"
          placeholder="Search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
        />
        {query && <button type="button" className="icon" aria-label="Clear search" onClick={clear}>×</button>}
      </div>}
      {requests.length > 0 && (
        <details key={filtering ? 'filtered' : 'all'} className="message-requests" open={filtering ? true : undefined}>
          <summary>Message requests ({requests.length})</summary>
          <nav aria-label="Requests">
            <ConversationList conversations={conversations} displayed={requests} selected={selected} onSelect={onSelect} query={query} sharing={sharing} />
          </nav>
        </details>
      )}
      <ConversationList conversations={conversations} displayed={accepted} selected={selected} onSelect={onSelect} query={query} sharing={sharing} />
      {filtering && results.length === 0 ? (
        <div className="empty search-empty">
          <p className="muted" role="status">No chats match "{query.trim()}"</p>
          {username && (
            <button type="button" disabled={busy} onClick={() => run(async () => onSelect(await core.startChat(username)))}>
              Start a chat with {username}
            </button>
          )}
          {error && <p role="alert" className="error">{error}</p>}
        </div>
      ) : !filtering && accepted.length === 0 && (
        <div className="empty">
          <p className="muted">No conversations yet</p>
          <button type="button" onClick={onNewChat}>Start a chat</button>
          <p className="muted small">
            Not here yet?{' '}
            <button type="button" className="link" onClick={onInvite}>Invite someone</button>
          </p>
        </div>
      )}
    </nav>
  )
}

function ConversationList({
  conversations,
  displayed,
  selected,
  onSelect,
  query,
  sharing,
}: {
  conversations: ConversationSummary[]
  displayed: ConversationSummary[]
  selected?: string
  onSelect: (id: string) => void
  query: string
  sharing: LiveShare[]
}) {
  const { families, unavailable } = channelFamilies(conversations, displayed)
  const row = (c: ConversationSummary) => (
    <button type="button" className={c.id === selected ? 'active' : ''} onClick={() => onSelect(c.id)}>
      <Avatar name={c.title} id={c.peer ?? c.id} account={c.peer} />
      <span className="title">
        {highlightTitle(c.title, query).map((part, index) =>
          part.match ? <mark key={index}>{part.text}</mark> : part.text,
        )}
        {sharing.some((s) => s.conversationId === c.id) && (
          <span className="live-dot" role="img" aria-label="Sharing live location">
            📍
          </span>
        )}
        {c.unread > 0 && (
          <span className="badge small unread" aria-label={`${c.unread} unread`}>
            {c.unread}
          </span>
        )}
      </span>
      <span className="muted small preview">{c.lastText ?? 'No messages yet'}</span>
      <span className="muted small when">{formatWhen(c.lastAt)}</span>
    </button>
  )
  const childList = (children: ConversationSummary[]) => (
    <ul className="conversation-children" aria-label="Private channels">
      {children.map((child) => <li key={child.id}>{row(child)}</li>)}
    </ul>
  )
  return (
    <ul className="conversations">
      {families.map(({ parent, children, contextual }) => (
        <li key={parent.id}>
          {contextual ? <span className="conversation-parent-label muted small">{parent.title}</span> : row(parent)}
          {children.length > 0 && childList(children)}
        </li>
      ))}
      {unavailable.length > 0 && <li>
        <span className="conversation-parent-label muted small">Parent group unavailable</span>
        {childList(unavailable)}
      </li>}
    </ul>
  )
}

function Privacy({
  core,
  readReceipts,
  relayCalls,
  callStats,
}: {
  core: CoreClient
  readReceipts: boolean
  relayCalls: boolean
  callStats: boolean
}) {
  const [stats, setStats] = useState(callStats)
  useEffect(() => setStats(callStats), [callStats])
  // Local state so the boxes flip at once; the worker's view follows.
  const [on, setOn] = useState(readReceipts)
  useEffect(() => setOn(readReceipts), [readReceipts])
  const [relay, setRelay] = useState(relayCalls)
  useEffect(() => setRelay(relayCalls), [relayCalls])
  return (
    <details className="devices">
      <summary>Privacy</summary>
      <label className="choice">
        <input
          type="checkbox"
          checked={on}
          onChange={(e) => {
            setOn(e.target.checked)
            void core.setReadReceipts(e.target.checked)
          }}
        />
        Send read receipts
      </label>
      <p className="muted small">Others still see when your devices received their messages.</p>
      <label className="choice">
        <input
          type="checkbox"
          checked={relay}
          onChange={(e) => {
            setRelay(e.target.checked)
            void core.setRelayCalls(e.target.checked)
          }}
        />
        Always relay calls
      </label>
      <p className="muted small">
        Calls go through this service's relay, so the people you call don't see your IP address. Calls may sound or
        look a little worse.
      </p>
      <label className="choice">
        <input
          type="checkbox"
          checked={stats}
          onChange={(e) => {
            setStats(e.target.checked)
            void core.setCallStats(e.target.checked)
          }}
        />
        Share anonymous call statistics
      </label>
      <p className="muted small">
        Once a day, how many of your calls connected or failed and how long they took to connect, with nothing that
        identifies you, who you called or when. It helps make calls reliable.
      </p>
    </details>
  )
}

function NotificationToggle({ core }: { core: CoreClient }) {
  const [state, setState] = useState<NotificationState>(notificationState)
  const iosDevice = isIosDevice(navigator.userAgent, navigator.platform, navigator.maxTouchPoints)
  const [pushSetup, setPushSetup] = useState<PushSetup>()
  const [preparing, setPreparing] = useState(false)
  const [prepareError, setPrepareError] = useState<string>()
  const { busy, error, run } = useAction()

  useEffect(() => {
    if (state !== 'default') return
    let active = true
    setPreparing(true)
    void preparePush(core)
      .then((setup) => {
        if (active) {
          setPushSetup(setup)
          setPrepareError(undefined)
        }
      })
      .catch((e: unknown) => {
        if (active) setPrepareError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (active) setPreparing(false)
      })
    return () => {
      active = false
    }
  }, [core, state])

  const retryPreparation = () =>
    run(async () => {
      setPreparing(true)
      setPrepareError(undefined)
      try {
        const setup = await preparePush(core)
        setPushSetup(setup)
      } catch (e) {
        setPrepareError(e instanceof Error ? e.message : String(e))
        throw e
      } finally {
        setPreparing(false)
      }
    })

  return (
    <details className="devices">
      <summary>
        <span>Notifications</span>
        <span className="setting-status">
          {state === 'granted' ? 'Enabled'
            : state === 'denied' ? 'Blocked'
            : state === 'unsupported' ? 'Unavailable'
            : state === 'install-required' ? 'Install required'
            : 'Not enabled'}
        </span>
      </summary>
      {state === 'granted' ? (
        <>
          <p className="muted small">
            Notifications are enabled.
            {iosDevice && ' Enable Lock Screen and Notification Center in iOS Settings → Notifications → Chat.'}
          </p>
          <button
            type="button"
            className="link"
            disabled={busy}
            onClick={() => run(async () => reconnectNotifications(core, await preparePush(core)))}
          >
            Reconnect notifications
          </button>
          {iosDevice && (
            <>
              <button
                type="button"
                className="link"
                disabled={busy}
                onClick={() => run(async () => resetNotificationSubscription(core, await preparePush(core)))}
              >
                Reset notification subscription
              </button>
              <button
                type="button"
                className="link"
                disabled={busy}
                onClick={() => run(resetNotificationWorker)}
              >
                Reset notification service
              </button>
              <p className="muted small">This reloads Chat and keeps its encrypted local data.</p>
            </>
          )}
        </>
      ) : state === 'unsupported' ? (
        <p className="muted small">Notifications are not supported by this browser.</p>
      ) : state === 'install-required' ? (
        <p className="muted small">
          On iPhone or iPad, add Chat to the Home Screen in Safari, then open it from the new icon. Notifications need iOS or iPadOS 16.4 or later.
        </p>
      ) : state === 'denied' ? (
        <p className="muted small">
          {iosDevice
            ? 'Notifications are blocked. Change this in iOS Settings → Notifications → Chat.'
            : 'Notifications are blocked in your browser settings.'}
        </p>
      ) : prepareError ? (
        <>
          <p className="error" role="alert">
            {prepareError}
          </p>
          <button type="button" className="link" disabled={busy || preparing} onClick={retryPreparation}>
            Retry notification setup
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            className="link"
            disabled={busy || preparing || !pushSetup}
            onClick={() =>
              run(async () => {
                if (!pushSetup) throw new Error('Notification setup is not ready yet.')
                setState(await enableNotifications(core, pushSetup))
              })
            }
          >
            Enable notifications
          </button>
          {preparing && (
            <p className="muted small" role="status">
              Preparing notifications…
            </p>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </details>
  )
}

function NewChat({ core, onStarted }: { core: CoreClient; onStarted: (id: string) => void }) {
  const [username, setUsername] = useState('')
  const { busy, error, run } = useAction()

  const submit = (e: FormEvent) => {
    e.preventDefault()
    run(async () => {
      onStarted(await core.startChat(username.trim()))
      setUsername('')
    })
  }

  return (
    <form className="new-chat" onSubmit={submit}>
      <label>
        Contact's username
        <input
          autoFocus
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          required
          placeholder="alex.27"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
        />
      </label>
      <button type="submit" disabled={busy}>
        Start chat
      </button>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </form>
  )
}

function GroupInfo({
  core,
  contacts,
  messages,
  id,
  title,
  topic,
  canEditTopic,
  canRequestTopic,
  amAdmin,
  active,
  memberCount,
  adding,
  onAdd,
  onAdded,
  channel,
  conversations,
  onSelect,
}: {
  channel: ConversationSummary
  conversations: ConversationSummary[]
  onSelect: (id: string) => void
  core: CoreClient
  contacts: ContactChoice[]
  messages: ChatMessage[]
  id: string
  title: string
  topic?: string
  canEditTopic: boolean
  canRequestTopic: boolean
  amAdmin: boolean
  active: boolean
  memberCount: number
  adding: boolean
  onAdd: () => void
  onAdded: () => void
}) {
  const [creatingChannel, setCreatingChannel] = useState(false)
  const [members, setMembers] = useState<MemberInfo[]>([])
  const [membersLoaded, setMembersLoaded] = useState(false)
  const [membersError, setMembersError] = useState(false)
  const [verifying, setVerifying] = useState<MemberInfo>()
  const [name, setName] = useState(title)
  const [editing, setEditing] = useState(false)
  const verifyBack = useRef<HTMLButtonElement>(null)
  const verifyTrigger = useRef<HTMLElement | null>(null)
  const editTrigger = useRef<HTMLButtonElement>(null)
  const { busy, error, run } = useAction()
  const verifyingOpen = !!verifying

  useLayoutEffect(() => {
    if (!verifyingOpen) return
    verifyBack.current?.focus({ preventScroll: true })
    return () => verifyTrigger.current?.focus({ preventScroll: true })
  }, [verifyingOpen])

  useLayoutEffect(() => {
    if (!editing) return
    return () => editTrigger.current?.focus({ preventScroll: true })
  }, [editing])

  useEffect(() => {
    let live = true
    const load = () => core.members(id).then((m) => {
      if (live) { setMembers(m); setMembersLoaded(true); setMembersError(false) }
    }).catch(() => { if (live) setMembersError(true) })
    load()
    const unsubscribe = core.subscribe((e) => e.type === 'view' && load())
    return () => {
      live = false
      unsubscribe()
    }
  }, [core, id])

  return (
    <section className="group-info" aria-label="Group info">
      <div className="details-identity">
        <Avatar name={title} id={id} size={5} />
        <div className="details-name">
          <strong>{title}</strong>
          {(channel.channelParentId ? channel.canRenameRestrictedChannel : amAdmin) && (
            <button
              type="button"
              className="icon"
              ref={editTrigger}
              aria-label={channel.channelParentId ? 'Edit channel name' : 'Edit group name'}
              hidden={editing}
              onClick={() => {
                setName(title)
                setEditing(true)
              }}
            >
              ✎
            </button>
          )}
        </div>
        <span className="muted small">{memberCount} people</span>
      </div>
      {(channel.channelParentId ? channel.canRenameRestrictedChannel : amAdmin) && editing && (
        <form
          className="rename"
          onSubmit={(e) => {
            e.preventDefault()
            void run(async () => {
              await core.renameGroup(id, name.trim())
              setEditing(false)
            })
          }}
        >
          <label>
            {channel.channelParentId ? 'Channel name' : 'Group name'}
            <input autoFocus value={name} onChange={(e) => setName(e.target.value)} required maxLength={channel.channelParentId ? 512 : 64} />
          </label>
          {channel.channelParentId && name.trim() && !validChannelName(name) && <p role="alert">Use at most 512 UTF-8 bytes for the channel name.</p>}
          <span className="actions">
            <button type="submit" disabled={busy || !name.trim() || name.trim() === title || (!!channel.channelParentId && !validChannelName(name))}>Save</button>
            <button type="button" className="link" disabled={busy} onClick={() => setEditing(false)}>Cancel</button>
          </span>
        </form>
      )}
      <GroupTopic key={id} core={core} id={id} topic={topic} canEdit={canEditTopic} canRequest={canRequestTopic} />
      {verifying && (
        <div>
          <button ref={verifyBack} type="button" className="link" onClick={() => setVerifying(undefined)}>← Members</button>
          {active && !verifying.blocked && (
            <ContactLiveLocations core={core} conversationId={id} account={verifying.account} messages={messages} />
          )}
          <Verify
            key={verifying.account}
            core={core}
            conversationId={id}
            account={verifying.account}
            name={verifying.name}
            status={members.find((m) => m.account === verifying.account)?.verification}
            onDone={() => setVerifying(undefined)}
          />
        </div>
      )}
      {!channel.channelParentId && (channel.canCreateRestrictedChannel || visibleChildChannels(conversations, id).length > 0) && <section aria-label="Private channels" hidden={!!verifying}>
        <h3>Private channels</h3>
        <ul className="members">
          {visibleChildChannels(conversations, id).map((child) => <li key={child.id}>
            <button type="button" className="link" onClick={() => onSelect(child.id)}>{child.title}</button>
            {child.channelSendPaused && <span role="status">Membership synchronization pending</span>}
          </li>)}
        </ul>
        {active && channel.canCreateRestrictedChannel && <button type="button" className="link" onClick={() => setCreatingChannel((creating) => !creating)}>{creatingChannel ? 'Cancel channel creation' : 'Create private channel'}</button>}
        {active && channel.canCreateRestrictedChannel && creatingChannel && <RestrictedChannelForm core={core} parentId={id} onDone={(createdId) => { if (createdId) onSelect(createdId) }} />}
      </section>}
      {channel.channelParentId && <p className="small">Private channel{conversations.some((parent) => parent.id === channel.channelParentId) && <> in <button type="button" className="link" onClick={() => onSelect(channel.channelParentId!)}>{conversations.find((parent) => parent.id === channel.channelParentId)?.title}</button></>}</p>}
      <div className="details-members" hidden={!!verifying}>
        <h3>Members</h3>
        {active && channel.canAddRestrictedChannelDevices && <RestrictedChannelDeviceRecovery key={id} core={core} channelId={id} />}
        {active && (!channel.channelParentId || channel.canInviteToRestrictedChannel) && <button type="button" className="link add-member" onClick={onAdd}>{channel.channelParentId ? 'Invite to private channel' : '＋ Add people'}</button>}
        {adding && active && (channel.channelParentId
          ? channel.canInviteToRestrictedChannel && <RestrictedChannelForm core={core} parentId={channel.channelParentId} channelId={id} onDone={onAdded} />
          : membersLoaded && !membersError
            ? <AddPeople core={core} id={id} contacts={contacts} excluded={members.map((m) => m.account)} onDone={onAdded} />
            : <p role="status">{membersError ? 'Could not load members. Close and reopen group details to retry.' : 'Loading members…'}</p>)}
        <ul className="members" aria-label="Members">
          {members.map((m) => (
            <li key={m.account}>
              <Avatar name={m.name} id={m.account} account={m.account} />
              <span className="member-name">
                <span>{m.name}</span>
                {m.isMe && <span className="badge small">You</span>}
                {m.isAdmin && <span className="badge small">Admin</span>}
                <VerificationBadge status={m.verification} />
              </span>
              {!m.isMe && (
                <Menu
                  triggerLabel={`Actions for ${m.name}`}
                  triggerContent="⋮"
                  items={[
                    {
                      label: 'Verify',
                      onSelect: () => {
                        verifyTrigger.current = document.activeElement as HTMLElement | null
                        setVerifying(m)
                      },
                    },
                    ...(amAdmin && !channel.channelParentId ? [
                      {
                        label: m.isAdmin ? 'Send admin grant again' : 'Make admin',
                        onSelect: () => { if (!busy) void run(() => core.makeAdmin(id, m.account)) },
                      },
                      {
                        label: 'Remove',
                        danger: true,
                        onSelect: () => { if (!busy) void run(() => core.removeMember(id, m.account)) },
                      },
                    ] : []),
                  ]}
                />
              )}
            </li>
          ))}
        </ul>
      </div>
      {active && !channel.channelParentId && (
        <div className="details-danger">
          <h3>Danger zone</h3>
          <button
            type="button"
            className="link danger"
            disabled={busy}
            onClick={() => run(async () => {
              await core.leaveGroup(id)
              onAdded()
            })}
          >
            Leave group
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </section>
  )
}

export type ContactChoice = { account: string; name: string }

/** Only accepted, active direct chats provide contacts for this picker. */
export function contactChoices(conversations: ConversationSummary[]): ContactChoice[] {
  const contacts = new Map<string, ContactChoice>()
  for (const conversation of conversations) {
    if (conversation.isGroup || !conversation.peer || conversation.status !== 'active' || conversation.request || conversation.blocked) continue
    contacts.set(conversation.peer, { account: conversation.peer, name: conversation.title })
  }
  return [...contacts.values()].sort((a, b) => a.name.localeCompare(b.name) || a.account.localeCompare(b.account))
}

function ContactPicker({ contacts, selected, onChange, busy }: {
  contacts: ContactChoice[]
  selected: string[]
  onChange: (selected: string[]) => void
  busy: boolean
}) {
  if (!contacts.length) return null
  return (
    <fieldset className="contact-picker" disabled={busy}>
      <legend>Existing contacts</legend>
      {contacts.map((contact) => (
        <label key={contact.account}>
          <input type="checkbox" checked={selected.includes(contact.account)} onChange={(event) => onChange(
            event.target.checked ? [...selected, contact.account] : selected.filter((id) => id !== contact.account),
          )} />
          <span>{contact.name}<small> · {contact.account}</small></span>
        </label>
      ))}
    </fieldset>
  )
}

function useSelectedContacts(contacts: ContactChoice[]) {
  const [selected, setSelected] = useState<string[]>([])
  const [removed, setRemoved] = useState(false)
  const available = new Set(contacts.map((contact) => contact.account))
  const valid = selected.filter((id) => available.has(id))
  useEffect(() => {
    if (valid.length !== selected.length) {
      setSelected(valid)
      setRemoved(true)
    }
  })
  return { selected: valid, setSelected, removed }
}

/** Splits a free-form list of usernames (commas, spaces or new lines). */
export function parseUsernames(text: string): string[] {
  return text.split(/[\s,;]+/).filter(Boolean)
}

/** Runs an async action with busy and error state for a form. */
function useAction() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(undefined)
    try {
      await action()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, run }
}

function NewGroup({ core, contacts, onCreated }: { core: CoreClient; contacts: ContactChoice[]; onCreated: (id: string) => void }) {
  const [name, setName] = useState('')
  const [usernames, setUsernames] = useState('')
  const { selected: selectedContacts, setSelected, removed } = useSelectedContacts(contacts)
  const { busy, error, run } = useAction()

  const submit = (e: FormEvent) => {
    e.preventDefault()
    run(async () => {
      onCreated(await core.createGroup(name, parseUsernames(usernames), selectedContacts))
      setName('')
      setUsernames('')
      setSelected([])
    })
  }

  return (
    <form className="new-group" onSubmit={submit}>
      <label>
        Group name
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} required maxLength={64} disabled={busy} />
      </label>
      <ContactPicker contacts={contacts} selected={selectedContacts} onChange={setSelected} busy={busy} />
      {removed && <p role="status">A selected contact is no longer available and was removed.</p>}
      <label>
        Members' usernames (optional)
        <textarea
          value={usernames}
          onChange={(e) => setUsernames(e.target.value)}
          disabled={busy}
          rows={3}
          placeholder={'alex.27\nsam.04'}
        />
      </label>
      <button type="submit" disabled={busy || (!selectedContacts.length && !parseUsernames(usernames).length)}>
        Create group
      </button>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </form>
  )
}

function AddPeople({ core, id, contacts, excluded, onDone }: { core: CoreClient; id: string; contacts: ContactChoice[]; excluded: string[]; onDone: () => void }) {
  const [usernames, setUsernames] = useState('')
  const available = contacts.filter((contact) => !excluded.includes(contact.account))
  const { selected: selectedContacts, setSelected, removed } = useSelectedContacts(available)
  const { busy, error, run } = useAction()

  const submit = (e: FormEvent) => {
    e.preventDefault()
    run(async () => {
      await core.addMembers(id, parseUsernames(usernames), selectedContacts)
      setUsernames('')
      setSelected([])
      onDone()
    })
  }

  return (
    <form className="add-people" onSubmit={submit}>
      <ContactPicker contacts={available} selected={selectedContacts} onChange={setSelected} busy={busy} />
      {removed && <p role="status">A selected contact is no longer available and was removed.</p>}
      <label>
        Usernames to add (optional)
        <input
          value={usernames}
          onChange={(e) => setUsernames(e.target.value)}
          disabled={busy}
          placeholder="alex.27"
          autoCapitalize="none"
          spellCheck={false}
        />
      </label>
      <button type="submit" disabled={busy || (!selectedContacts.length && !parseUsernames(usernames).length)}>
        Add
      </button>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </form>
  )
}

function Conversation({
  core,
  drafts,
  scrollPositions,
  calls,
  groupCalls,
  contacts,
  id,
  channel,
  conversations,
  onSelect,
  title,
  isGroup,
  memberCount,
  topic,
  canEditTopic,
  canRequestTopic,
  amAdmin,
  status,
  peer,
  locality,
  verification,
  blocked,
  request,
  typingIndicators,
  connection,
  sharingLocation,
  onBack,
}: {
  core: CoreClient
  drafts: ConversationDrafts
  scrollPositions: Map<string, MessageScrollPosition>
  calls: CallController
  groupCalls: GroupCallController
  contacts: ContactChoice[]
  id: string
  channel: ConversationSummary
  conversations: ConversationSummary[]
  onSelect: (id: string) => void
  title: string
  isGroup: boolean
  memberCount: number
  topic?: string
  canEditTopic?: boolean
  canRequestTopic?: boolean
  amAdmin: boolean
  status: ConversationSummary['status']
  peer?: string
  locality?: LocalityInfo
  verification?: ConversationSummary['verification']
  blocked: boolean
  request: boolean
  typingIndicators: boolean
  connection: Ready['connection']
  sharingLocation: boolean
  onBack: () => void
}) {
  const [panel, updatePanel] = useState<'add' | 'info' | 'verify' | 'report' | 'rejoin'>()
  const [detailsVersion, setDetailsVersion] = useState(0)
  const detailsHeadingId = useId()
  const recipientDescriptionId = useId()
  const attachmentReplyNoteId = useId()
  const details = useRef<HTMLElement>(null)
  const detailsClose = useRef<HTMLButtonElement>(null)
  const detailsScrim = useRef<HTMLButtonElement>(null)
  const currentCall = useCall(calls)
  const currentGroupCall = useGroupCall(groupCalls)
  const callOpen = !!currentCall || !!currentGroupCall
  const detailsTrigger = useRef<HTMLElement | null>(null)
  const [narrow, setNarrow] = useState(() => matchMedia('(max-width: 40rem)').matches)
  const shell = useRef<HTMLDivElement>(null)
  const conversationElement = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    // Move keyboard context without opening the phone keyboard. Calls retain
    // focus priority. Do not refocus on subsequent message or draft updates.
    if (!callOpen) conversationElement.current?.focus({ preventScroll: true })
  }, [])
  const [overlay, setOverlay] = useState(false)
  const [compactHeader, setCompactHeader] = useState(false)
  const [reported, setReported] = useState(false)
  const active = status === 'active'
  const sendPaused = channel.channelSendPaused === true
  const openPanel = (p: 'add' | 'info' | 'verify' | 'report' | 'rejoin', trigger?: HTMLElement) => {
    if (!panel) detailsTrigger.current = trigger ?? document.activeElement as HTMLElement | null
    setDetailsVersion((version) => version + 1)
    setPanel(p)
  }
  const panelOpen = !!panel && !callOpen
  useModalBackground(details, detailsScrim, panelOpen && overlay)

  useEffect(() => {
    const media = matchMedia('(max-width: 40rem)')
    const update = () => setNarrow(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  useLayoutEffect(() => {
    const measure = () => {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize)
      // Dock only when 28rem of chat fits beside the 22rem details panel.
      setOverlay((shell.current?.clientWidth ?? 0) <= 50 * rem)
      setCompactHeader((conversationElement.current?.clientWidth ?? 0) <= 24 * rem)
    }
    const observer = new ResizeObserver(measure)
    if (shell.current) observer.observe(shell.current)
    if (conversationElement.current) observer.observe(conversationElement.current)
    measure()
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    if (!panelOpen || !overlay) return
    const containFocus = () => {
      if (!details.current?.contains(document.activeElement)) {
        detailsClose.current?.focus({ preventScroll: true })
      }
    }
    containFocus()
    document.addEventListener('focusin', containFocus)
    return () => document.removeEventListener('focusin', containFocus)
  }, [panelOpen, overlay])

  useLayoutEffect(() => {
    if (!panelOpen) return
    detailsClose.current?.focus({ preventScroll: true })
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      // Let an open Menu dismiss itself before dismissing the details view.
      if (event.target instanceof Element && event.target.closest('[role="menu"]')) return
      event.preventDefault()
      setPanel(undefined)
    }
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('keydown', escape)
      // A call owns focus now. Do not restore focus behind its dialog.
      if (!calls.current() && !groupCalls.current()) detailsTrigger.current?.focus({ preventScroll: true })
    }
  }, [panelOpen, detailsVersion, calls, groupCalls])
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const previousMessages = useRef<ChatMessage[]>([])
  const acceptedDeletions = useRef(new Map<string, 'me' | 'everyone'>())
  const [deleting, setDeleting] = useState<{ message: ChatMessage; scope: 'me' | 'everyone'; row: HTMLElement | null; index: number }>()
  const deletingRef = useRef(deleting)
  deletingRef.current = deleting
  useEffect(() => { if (callOpen) setDeleting(undefined) }, [callOpen])
  const beginDeletion = useCallback((message: ChatMessage, scope: 'me' | 'everyone') => {
    const row = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const rows = [...(content.current?.querySelectorAll<HTMLElement>('[data-testid="message"]') ?? [])]
    setDeleting({ message, scope, row, index: rows.indexOf(row!) })
  }, [])
  const finishDeletion = (selection: NonNullable<typeof deleting>) => {
    if (deletingRef.current !== selection) return
    setDeleting(undefined)
    requestAnimationFrame(() => {
      if (calls.current() || groupCalls.current() || deletingRef.current) return
      const rows = [...(content.current?.querySelectorAll<HTMLElement>('[data-testid="message"]') ?? [])]
      const target = selection.row?.isConnected ? selection.row : rows[Math.max(0, Math.min(selection.index, rows.length - 1))]
      if (target) { target.tabIndex = 0; target.focus({ preventScroll: true }) }
      else conversationElement.current?.focus({ preventScroll: true })
    })
  }
  const [messagesReady, setMessagesReady] = useState(false)
  const [messagesError, setMessagesError] = useState<string>()
  const [messagesLoading, setMessagesLoading] = useState(false)
  const [messageReload, setMessageReload] = useState(0)
  const historyRetry = useRef<HTMLButtonElement>(null)
  const draftState = useConversationDraft(drafts, id)
  const { text: draft, quote: replyTo, failed: failedDrafts } = draftState
  const editDraft = (text: string) => drafts.edit(id, text)
  const editReply = useCallback((quote: ReplyQuote | undefined) => drafts.reply(id, quote), [drafts, id])
  const typingEnabled = typingIndicators
  const [composerFocused, setComposerFocused] = useState(false)
  const [typingError, setTypingError] = useState('')
  const typingNames = useRemoteTyping(core, id, typingEnabled && active && !sendPaused && !blocked && !request)
  useSendTyping(core, id, draft, typingEnabled && active && !sendPaused && !blocked && !request, composerFocused)
  const [attaching, setAttaching] = useState(false)
  const [attachError, setAttachError] = useState<string>()
  const { viewport, content, onScroll, capture, scrollToBottom, newMessages, showScrollToBottom } = useMessageScroll(messages, panelOpen, {
    positions: scrollPositions, id, ready: messagesReady,
  })
  const picker = useRef<HTMLInputElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const [recording, setRecording] = useState(false)
  const wasRecording = useRef(false)
  const setPanel = useCallback((next: typeof panel) => {
    capture()
    updatePanel(next)
  }, [capture])
  useLayoutEffect(() => {
    if (!callOpen || !panel) return
    setPanel(undefined)
    // CallScreen and GroupCallScreen are siblings, outside the details modal.
    document.querySelector<HTMLElement>('.call-screen button, .call-prompt button')?.focus({ preventScroll: true })
  }, [callOpen, panel, setPanel])
  const canCall = active && !channel.channelParentId && !request && (isGroup || (!!peer && !blocked))
  const startCall = (video: boolean) => {
    const controller = isGroup ? groupCalls : calls
    void controller.start(id, title, video).catch((e) => setAttachError(String(e.message ?? e)))
  }
  const toggleTyping = () => {
    setTypingError('')
    void core.setTypingIndicators(!typingEnabled).catch((error: unknown) => {
      setTypingError(error instanceof Error ? error.message : 'Could not change typing indicators')
    })
  }
  const menuItems: MenuItem[] = [
    { label: 'Typing indicators', checked: typingEnabled, onSelect: toggleTyping },
    ...(sharingLocation ? [{
      label: 'Stop sharing location',
      onSelect: () => {
        setAttachError('')
        void core.stopLive(id).catch((error: unknown) => {
          setAttachError(error instanceof Error ? error.message : 'Could not stop location sharing')
        })
      },
    }] : []),
    ...(compactHeader && canCall ? [
      { label: isGroup ? 'Group voice call' : 'Voice call', onSelect: () => startCall(false) },
      { label: isGroup ? 'Group video call' : 'Video call', onSelect: () => startCall(true) },
    ] : []),
    ...(isGroup ? [{ label: 'Group info', onSelect: () => openPanel('info') }] : []),
    ...(channel.canVerifyRejoin ? [{ label: active ? 'Verify a returning device' : 'Rejoin with verification', onSelect: () => openPanel('rejoin') }] : []),
    ...(peer ? [{ label: 'Verify safety number', onSelect: () => openPanel('verify') }] : []),
    ...(active && (!channel.channelParentId || channel.canInviteToRestrictedChannel) ? [{ label: channel.channelParentId ? 'Invite to private channel' : 'Add people', onSelect: () => openPanel('add') }] : []),
    ...(peer ? [{ label: 'Report', onSelect: () => openPanel('report') }] : []),
    ...(peer && !blocked ? [{ label: 'Block', onSelect: () => void core.block(peer), danger: true }] : []),
  ]

  useEffect(() => {
    let live = true
    let latest = 0
    const load = async () => {
      const version = ++latest
      setMessagesLoading(true)
      try {
        const loaded = await core.messages(id)
        const next = projectAcceptedDeletions(loaded, acceptedDeletions.current)
        if (live && version === latest) {
          capture()
          const surviving = new Set(next.filter((message) => !message.deleted).map((message) => message.id))
          for (const message of previousMessages.current) if (!surviving.has(message.id)) drafts.forgetReply(id, message.id)
          for (const message of next) if (message.deleted) drafts.forgetReply(id, message.id)
          previousMessages.current = next
          setMessages(next)
          setMessagesReady(true)
          if (document.activeElement === historyRetry.current) conversationElement.current?.focus({ preventScroll: true })
          setMessagesError(undefined)
        }
      } catch (error) {
        if (live && version === latest) setMessagesError(error instanceof Error ? error.message : 'History is temporarily unavailable')
      } finally {
        if (live && version === latest) setMessagesLoading(false)
      }
    }
    load()
    const unsubscribe = core.subscribe((e) => {
      if (e.type !== 'messages' || e.conversationId !== id) return
      if (e.deletions?.length) {
        for (const deletion of e.deletions) {
          // A later everyone event cannot undo this device's accepted hide.
          if (acceptedDeletions.current.get(deletion.messageId) !== 'me') acceptedDeletions.current.set(deletion.messageId, deletion.scope)
          drafts.forgetReply(id, deletion.messageId)
        }
        // Commit invalidation before refresh can fail or media continuations can run.
        capture()
        flushSync(() => {
          setMessages((current) => projectAcceptedDeletions(current, acceptedDeletions.current))
          const selection = deletingRef.current
          if (selection && acceptedDeletions.current.has(selection.message.id)) finishDeletion(selection)
        })
      }
      void load()
    })
    return () => {
      live = false
      unsubscribe()
    }
  }, [core, id, capture, messageReload, drafts])

  // Seen while visible: read receipts go out (FR-MSG-5).
  useEffect(() => {
    if (request) return
    const mark = () => document.visibilityState === 'visible' && void core.markRead(id).catch((error: unknown) => {
      console.warn('marking messages read failed', error)
    })
    mark()
    document.addEventListener('visibilitychange', mark)
    return () => document.removeEventListener('visibilitychange', mark)
  }, [core, id, messages, request])

  useLayoutEffect(() => {
    const input = composer.current
    if (!input || recording) return
    const resize = () => {
      // Measure away from the live control. Resetting its height on every input
      // temporarily reflows the message list and can move the focused caret.
      const mirror = input.cloneNode(false) as HTMLTextAreaElement
      mirror.removeAttribute('id')
      mirror.tabIndex = -1
      mirror.setAttribute('aria-hidden', 'true')
      mirror.value = input.value
      Object.assign(mirror.style, {
        position: 'absolute', visibility: 'hidden', pointerEvents: 'none',
        boxSizing: 'border-box', width: `${input.offsetWidth}px`, height: 'auto',
        minHeight: '0', maxHeight: 'none', overflow: 'hidden',
      })
      input.parentElement!.appendChild(mirror)
      const height = mirror.scrollHeight + mirror.offsetHeight - mirror.clientHeight
      mirror.remove()
      const next = `${height}px`
      if (input.style.height !== next) input.style.height = next
    }
    resize()
    let width = input.clientWidth
    const observer = new ResizeObserver(() => {
      if (width === input.clientWidth) return
      width = input.clientWidth
      resize()
    })
    observer.observe(input)
    return () => observer.disconnect()
  }, [draft, recording])

  useLayoutEffect(() => {
    if (wasRecording.current && !recording) composer.current?.focus({ preventScroll: true })
    wasRecording.current = recording
  }, [recording])

  const send = async () => {
    if (sendPaused || !draft.trim()) return
    setAttachError(undefined)
    composer.current?.focus({ preventScroll: true })
    // Keep the reading position while local acceptance is pending. A refusal adds
    // no row, so only an accepted send may follow the transcript.
    if (await drafts.send(id)) scrollToBottom()
  }

  // The draft, if any, goes with the file as its caption.
  const attach = async (file: File | undefined, recorded?: MediaInfo) => {
    if (picker.current) picker.current.value = ''
    if (sendPaused || !file) return
    // Capture the displayed membership before the caption and media probe await.
    const rejoinGeneration = channel.rejoinGeneration ?? ''
    if (replyTo) {
      setAttachError('Send or cancel your text reply before attaching a file.')
      return
    }
    setAttaching(true)
    setAttachError(undefined)
    try {
      const caption = await drafts.captureCaption(id)
      if (!caption || !drafts.isActive()) return
      if (caption.quote) {
        setAttachError('Send or cancel your text reply before attaching a file.')
        return
      }
      const accepted = await drafts.sendCaption(id, caption, async (revision) => {
        const media = recorded ?? (await probeClip(file).catch(() => undefined))
        if (!drafts.isActive()) throw new Error('The account session changed.')
        return core.sendFile(id, file, caption.text.trim(), media, revision, rejoinGeneration)
      })
      if (accepted) scrollToBottom()
    } catch (e) {
      setAttachError(e instanceof Error ? e.message : String(e))
    } finally {
      setAttaching(false)
      composer.current?.focus({ preventScroll: true })
    }
  }

  // Keep history work out of draft edits, but refresh day labels after midnight.
  const [today, setToday] = useState(() => new Date().toDateString())
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    function refresh() {
      setToday(new Date().toDateString())
      schedule()
    }
    function schedule() {
      timer = setTimeout(refresh, msUntilNextMidnight(new Date()))
    }
    // A suspended page can wake past midnight without its timers running.
    function onVisibility() {
      if (document.visibilityState !== 'visible') return
      clearTimeout(timer)
      refresh()
    }
    schedule()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])
  const messageRows = useMemo(() => messageLayout(messages, Date.now()).map(({ message: m, day, first, last }) => (
            <Fragment key={m.id}>
              {day && <li role="separator" aria-label={day} className="day-separator small" data-scroll-key={`day:${m.id}`}>{day}</li>}
              {m.kind === 'notice' ? (
                <li className="notice-msg small" data-testid="notice" data-scroll-key={m.id}>
                  {m.text}
                </li>
              ) : (
                <MessageActions
                  className={`${m.from === 'me' ? 'mine' : 'theirs'}${first ? ' run-first' : ''}${last ? ' run-last' : ''}`}
                  title={new Date(m.sentAt).toLocaleString()}
                  author={m.from === 'me' ? 'You' : m.fromName ?? title}
                  enabled={(!m.deleted && !!m.text) || m.canDeleteForMe === true || m.canDeleteForEveryone === true || (active && !blocked && !request && !m.deleted && (m.canReply === true || m.canReact === true))}
                  copyText={!m.deleted && m.text ? m.text : undefined}
                  onDeleteForMe={m.canDeleteForMe === true ? () => beginDeletion(m, 'me') : undefined}
                  onDeleteForEveryone={!m.deleted && m.canDeleteForEveryone === true ? () => beginDeletion(m, 'everyone') : undefined}
                  deleteForEveryoneUntil={m.deleteForEveryoneUntil}
                  onReact={active && !blocked && !request && !m.deleted && m.canReact === true ? (emoji) => {
                    void core.react(id, m.id, emoji).catch((error: unknown) => setAttachError(error instanceof Error ? error.message : 'Reaction failed'))
                  } : undefined}
                  onReply={active && !blocked && !request && !m.deleted && m.canReply === true ? () => {
                    setAttachError(undefined)
                    editReply(quoteMessage(m))
                    composer.current?.focus({ preventScroll: true })
                  } : undefined}
                >
                  <span data-scroll-key={m.id} className={isGroup && m.from !== 'me' && first ? 'sender small' : 'visually-hidden'}>
                    {m.from === 'me' ? 'You' : m.fromName ?? (isGroup ? m.from : title)}
                  </span>
                  {m.deleted ? <p className="deleted-message">Message deleted</p> : <>
                  {m.file && (
                    <Attachment
                      core={core}
                      conversationId={id}
                      messageId={m.id}
                      file={m.file}
                      sending={m.status === 'sending'}
                    />
                  )}
                  {m.location && <LocationCard core={core} location={m.location} />}
                  {m.live && <LiveCard core={core} conversationId={id} message={m} live={m.live} />}
                  {m.reply && <ReplyPreview quote={m.reply} />}
                  {m.text && <MessageText text={m.text} />}
                  {m.reactionStatus && <div className="reaction-delivery small" role={m.reactionStatus.status === 'failed' ? 'alert' : 'status'}>
                    {m.reactionStatus.status === 'sending' ? 'Sending reaction…' : <>
                      Reaction not sent{m.reactionStatus.error ? ': ' + m.reactionStatus.error : ''}
                      <button type="button" className="link small" disabled={!active || blocked || !!request}
                        onClick={() => void core.retryMessage(id, m.reactionStatus!.id).catch((error: unknown) => setAttachError(error instanceof Error ? error.message : 'Reaction retry failed'))}>Retry reaction</button>
                    </>}
                  </div>}
                  {!!m.reactions?.length && <div className="reaction-chips" role="group" aria-label="Message reactions">
                    {m.reactions.map((reaction) => <button key={reaction.emoji} type="button"
                      aria-pressed={reaction.own}
                      aria-label={reactionLabel(reaction.emoji) + ', ' + reaction.count + (reaction.own ? ', remove your reaction' : ', react')}
                      disabled={!active || blocked || !!request || (!reaction.own && m.canReact !== true)}
                      onClick={() => void core.react(id, m.id, reaction.emoji).catch((error: unknown) => setAttachError(error instanceof Error ? error.message : 'Reaction failed'))}
                    >{reaction.emoji} <span>{reaction.count}</span></button>)}
                  </div>}
                  <span className={last || m.status === 'failed' ? 'meta small' : 'visually-hidden'}>
                    <time
                      className={last ? undefined : 'visually-hidden'}
                      dateTime={messageDateTime(m.sentAt)}
                      title={new Date(m.sentAt).toLocaleString()}
                      aria-label={new Date(m.sentAt).toLocaleString()}
                    >
                      {new Date(m.sentAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </time>
                    {m.status === 'failed' ? (
                      <span className="message-failure">
                        {STATUS_LABEL[m.status]}{m.error && `: ${m.error}`}
                      </span>
                    ) : (
                      <span
                        className={m.from === 'me' && last ? `message-status ${m.status}` : 'visually-hidden'}
                        role="img"
                        aria-label={STATUS_LABEL[m.status]}
                      >
                        {STATUS_ICON[m.status]}
                      </span>
                    )}
                  </span>
                  {m.status === 'failed' && active && (
                    <button type="button" className="link small" onClick={() => void core.retryMessage(id, m.id)}>
                      Retry
                    </button>
                  )}
                  </>}
                  {m.deletionStatus && <div className="deletion-delivery small" role={m.deletionStatus.status === 'failed' ? 'alert' : 'status'}>
                    {m.deletionStatus.status === 'sending' ? 'Deletion accepted on this device. Requesting deletion on other devices…' : <>
                      Deletion accepted on this device. Deletion delivery unconfirmed{m.deletionStatus.error ? ': ' + m.deletionStatus.error : ''}.
                      <button type="button" className="link small" disabled={!active}
                        onClick={() => void core.retryDeletion(id, m.deletionStatus!.id).catch((error: unknown) => setAttachError(error instanceof Error ? error.message : 'Deletion retry failed'))}>Retry deletion</button>
                    </>}
                  </div>}
                </MessageActions>
              )}
            </Fragment>
          )), [messages, title, active, blocked, request, isGroup, core, id, beginDeletion, editReply, today])

  return (
    <div ref={shell} className={`conversation-shell${panelOpen ? ' details-open' : ''}${overlay ? ' details-overlay' : ''}`}>
    {deleting && !callOpen && <DeletionConfirmation
      message={messages.find((message) => message.id === deleting.message.id) ?? deleting.message}
      scope={deleting.scope}
      onClose={() => finishDeletion(deleting)}
      onConfirm={async () => {
        const accepted = await core.deleteMessage(id, deleting.message.id, deleting.scope)
        if (accepted.accepted && drafts.isActive()) {
          if (acceptedDeletions.current.get(deleting.message.id) !== 'me') acceptedDeletions.current.set(deleting.message.id, accepted.scope)
          drafts.forgetReply(id, deleting.message.id)
          capture()
          setMessages((current) => projectAcceptedDeletions(current, acceptedDeletions.current))
          finishDeletion(deleting)
        }
      }}
    />}
    <section ref={conversationElement} className="conversation" tabIndex={-1} aria-label={`Conversation with ${title}`} inert={panelOpen && overlay}>
      <header className="bar conversation-bar">
        <div className="title-row">
          <button type="button" className="link back" onClick={onBack} aria-label="Back to conversations">
            ←
          </button>
          <button
            type="button"
            className="conversation-title issue132-recipient-details"
            aria-label={isGroup ? 'Group info' : 'Contact details'}
            aria-describedby={recipientDescriptionId}
            aria-expanded={panelOpen}
            onClick={(event) => openPanel(isGroup ? 'info' : 'verify', event.currentTarget)}
          >
            <Avatar name={title} id={peer ?? id} account={peer} />
            <span className="who" id={recipientDescriptionId}>
              <span className="issue132-recipient-heading">
                <span className="conversation-name" role="heading" aria-level={2}>{title}</span>
                {!isGroup && locality && <span
                  className="issue132-recipient-locality muted small"
                  title={`${localityLabel(locality)} · Approximate nearby city, not a verified boundary`}
                >{localityLabel(locality)}</span>}
              </span>
              {isGroup && <span className="muted small">{memberCount} people</span>}
              <span className="conversation-connection muted" role="status" aria-label="Conversation connection" hidden={connection === 'online'}>
                {connection === 'connecting' ? 'Connecting…' : connection === 'offline' ? 'Offline' : connection === 'auth-rejected' ? 'Sign-in rejected' : connection === 'auth-retrying' ? 'Retrying sign-in…' : ''}
              </span>
              <VerificationBadge status={verification} />
            </span>
          </button>
        </div>
        <div className="header-actions">
          {canCall && !compactHeader && (
            <>
              <button
                type="button"
                className="icon"
                aria-label={isGroup ? 'Group voice call' : 'Voice call'}
                onClick={() => startCall(false)}
              >
                📞
              </button>
              <button
                type="button"
                className="icon"
                aria-label={isGroup ? 'Group video call' : 'Video call'}
                onClick={() => startCall(true)}
              >
                🎥
              </button>
            </>
          )}
          <Menu key={id} triggerLabel="Conversation menu" triggerDescriptionId={recipientDescriptionId} triggerContent="⋮" items={menuItems} />
        </div>
      </header>
      {(connection === 'auth-rejected' || connection === 'auth-retrying') && <AuthenticationRejected core={core} retrying={connection === 'auth-retrying'} />}
      {isGroup && active && !request && <OngoingCall core={core} groupCalls={groupCalls} id={id} title={title} />}
      {verification === 'changed' && panel !== 'verify' && (
        <p className="notice warning" role="note">
          {title}'s safety number changed since you verified it. Verify it again before sharing anything sensitive.
        </p>
      )}
      {reported && (
        <p className="notice" role="status">
          Report sent. Thank you.
        </p>
      )}
      {request && !blocked && (
        <div className="notice request" role="note">
          <p>
            {isGroup
              ? `You were added to ${title} by someone you haven't talked to.`
              : `${title} wants to chat with you.`}{' '}
            You can read their messages; reply only if you accept.
          </p>
          <span className="actions">
            <button type="button" onClick={() => void core.acceptRequest(id)}>
              Accept
            </button>
            {peer && (
              <button type="button" className="link danger" onClick={() => void core.block(peer)}>
                Block
              </button>
            )}
          </span>
        </div>
      )}
      {blocked && (
        <p className="notice warning" role="note">
          You blocked {title}. You won't get their messages.{' '}
          <button type="button" className="link" onClick={() => peer && void core.unblock(peer)}>
            Unblock
          </button>
        </p>
      )}
      {messagesError && <div className="notice warning" role="alert">
        <span>Could not load messages. {messagesError}</span>{' '}
        <button type="button" className="link small" ref={historyRetry} aria-disabled={messagesLoading} aria-busy={messagesLoading} onClick={() => {
          if (messagesLoading) return
          setMessagesLoading(true)
          setMessageReload((version) => version + 1)
        }}>
          Retry loading messages
        </button>
      </div>}
      <div className="issue132-messages-area">
      <div className="messages-viewport" ref={viewport} onScroll={onScroll}>
        <ol className="messages" ref={content}>
          {messageRows}
        </ol>
      </div>
      {showScrollToBottom && <button
        type="button"
        className="issue132-scroll-bottom"
        aria-label={newMessages ? '↓ New messages' : 'Scroll to bottom'}
        title="Scroll to bottom"
        onClick={scrollToBottom}
      >
        <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
        {newMessages && <span className="visually-hidden">New messages</span>}
      </button>}
      </div>
      {!active && (
        <p className="notice" role="note">
          {status === 'restoring'
            ? 'Restored from your backup. Waiting for the others to add this device back; this takes a moment once they are online.'
            : status === 'left'
              ? 'You left this group.'
              : 'You were removed from this group.'}
        </p>
      )}
      {sendPaused && active && <p className="notice warning" role="status">Channel sending is paused while parent membership synchronizes. Your draft is kept.</p>}
      {attachError && (
        <p className="notice warning" role="alert">
          {attachError}
        </p>
      )}
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault()
          void send()
        }}
        hidden={!active || blocked || request || sendPaused}
      >
        {draftState.issue && <div role="alert">
          <p>{draftState.issue.message}</p>
          {draftState.issue.kind !== 'send' && <button type="button" className="link small" onClick={() => drafts.retry(id)}>Retry draft</button>}
        </div>}
        <div className="failed-drafts" hidden={failedDrafts.length === 0}>
        {failedDrafts.map((failed) => <section className="failed-draft" aria-label="Failed draft" key={failed.version}>
          <strong>Message was not sent</strong>
          <p role="alert">{failed.error}</p>
          {failed.quote && <ReplyPreview quote={failed.quote} />}
          <p className="failed-draft-text">{failed.text}</p>
          <p className="small">Send or clear your current draft before restoring this message.</p>
          <button type="button" className="link small" disabled={draft !== '' || !!replyTo || recording || attaching} onClick={() => {
            drafts.restore(id, failed.version)
            composer.current?.focus({ preventScroll: true })
          }}>Restore failed draft</button>
          <button type="button" className="link small" onClick={() => drafts.discard(id, failed.version)}>Discard failed draft</button>
        </section>)}
        </div>
        {replyTo && <ReplyPreview quote={replyTo} cancel={() => {
          editReply(undefined)
          composer.current?.focus({ preventScroll: true })
        }} />}
        <div className="typing-controls" hidden={typingNames.length === 0 && !typingError}>
          <span role="status" aria-live="polite">{typingLabel(typingNames)}</span>
          {typingError && <span role="alert">{typingError}</span>}
        </div>
        {replyTo && !channel.channelParentId && !recording && !attaching && (
          <p id={attachmentReplyNoteId} className="small muted attachment-reply-note">
            Send or cancel this text reply to attach a file or share a location.
          </p>
        )}
        <div className="composer-row">
          <input
            ref={picker}
            type="file"
            hidden
            data-testid="attach-input"
            onChange={(e) => void attach(e.target.files?.[0])}
          />
          {!channel.channelParentId && <ShareLocation
            core={core}
            conversationId={id}
            onError={setAttachError}
            onSend={() => {
              scrollToBottom()
              composer.current?.focus({ preventScroll: true })
            }}
            trigger={(locate) =>
              recording ? null : attaching ? (
                <span className="small" role="status">Attaching…</span>
              ) : replyTo ? (
                <button type="button" className="icon" aria-label="Add attachment" aria-describedby={attachmentReplyNoteId} disabled>+</button>
              ) : (
                <Menu
                  triggerLabel="Add attachment"
                  triggerContent="+"
                  items={[
                    { label: 'Photo or file', onSelect: () => {
                      if (replyTo) setAttachError('Send or cancel your text reply before attaching a file.')
                      else picker.current?.click()
                    } },
                    { label: 'Location', onSelect: () => {
                      if (replyTo) setAttachError('Send or cancel your text reply before sharing a location.')
                      else locate()
                    } },
                  ]}
                />
              )
            }
          />}
          <label className="visually-hidden" htmlFor="composer">
            Message
          </label>
          <textarea
            ref={composer}
            id="composer"
            rows={1}
            hidden={recording}
            value={draft}
            onFocus={() => setComposerFocused(true)}
            onBlur={() => setComposerFocused(false)}
            onInput={(e) => editDraft(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' && !e.shiftKey &&
                !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229 &&
                !matchMedia('(pointer: coarse)').matches
              ) {
                e.preventDefault()
                void send()
              }
            }}
            placeholder="Message"
            autoComplete="off"
            maxLength={4000}
          />
          {draft.length > 0 && !recording && (
            <button type="submit" className="composer-send" aria-label="Send" disabled={!draft.trim()} onMouseDown={(e) => e.preventDefault()}>
              <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 19V5M5 12l7-7 7 7" />
              </svg>
            </button>
          )}
          <Recorder
            hidden={draft.length > 0 || !!channel.channelParentId}
            disabled={attaching || !!replyTo || !!channel.channelParentId}
            onRecordingChange={setRecording}
            onRecorded={(file, media) => void attach(file, media)}
            onError={setAttachError}
          />
        </div>
      </form>
    </section>
    {panelOpen && overlay && !narrow && (
      <button
        type="button"
        ref={detailsScrim}
        className="details-scrim"
        aria-label="Close details"
        tabIndex={-1}
        onClick={() => setPanel(undefined)}
      />
    )}
    {panelOpen && (
      <aside
        className="conversation-details"
        role={overlay ? 'dialog' : undefined}
        aria-modal={overlay ? true : undefined}
        aria-labelledby={detailsHeadingId}
        ref={details}
        onKeyDown={(event) => {
          if (!overlay || event.key !== 'Tab') return
          const buttons = Array.from(details.current?.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), a[href], select:not(:disabled), [tabindex="0"]',
          ) ?? []).filter((element) => element.getClientRects().length > 0)
          const first = buttons[0]
          const last = buttons[buttons.length - 1]
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last?.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first?.focus()
          }
        }}
      >
        <header className="details-head">
          <button
            type="button"
            className="link"
            ref={detailsClose}
            aria-label={narrow ? 'Back to conversation' : 'Close details'}
            onClick={() => setPanel(undefined)}
          >{narrow ? '← Back' : '✕'}</button>
          <h2 id={detailsHeadingId}>Conversation details</h2>
        </header>
        <div className="details-content">
          {panel === 'rejoin' ? <VerifiedRejoin key={detailsVersion} core={core} id={id} title={title} active={active} storageRetry={channel.rejoinStorageRetry} /> : isGroup ? (
            <GroupInfo
              key={detailsVersion}
              core={core}
              contacts={contacts}
              channel={channel}
              conversations={conversations}
              onSelect={onSelect}
              messages={messages}
              id={id}
              title={title}
              amAdmin={amAdmin && active}
              active={active}
              memberCount={memberCount}
              topic={topic}
              canEditTopic={canEditTopic === true && active && !request && !blocked}
              canRequestTopic={canRequestTopic === true && active && !request && !blocked}
              adding={panel === 'add'}
              onAdd={() => setPanel('add')}
              onAdded={() => setPanel(undefined)}
            />
          ) : (
            <>
              <div className="details-identity">
                <Avatar name={title} id={peer ?? id} account={peer} size={5} />
                <strong>{title}</strong>
                <VerificationBadge status={verification} />
              </div>
              {panel === 'add' && active ? (
                <AddPeople core={core} id={id} contacts={contacts} excluded={peer ? [peer] : []} onDone={() => setPanel(undefined)} />
              ) : panel === 'report' && peer ? (
                <ReportForm
                  core={core}
                  conversationId={id}
                  account={peer}
                  name={title}
                  blocked={blocked}
                  onDone={(sent) => {
                    setReported(sent)
                    setPanel(undefined)
                  }}
                />
              ) : peer && (
                <>
                  {active && !blocked && !request && (
                    <ContactLiveLocations core={core} conversationId={id} account={peer} messages={messages} />
                  )}
                  <Verify
                    core={core}
                    conversationId={id}
                    account={peer}
                    name={title}
                    status={verification}
                    onDone={() => setPanel(undefined)}
                  />
                </>
              )}
              {peer && (
                <div className="details-danger">
                  <h3>Danger zone</h3>
                  <button type="button" className="link danger" onClick={() => void (
                    blocked ? core.unblock(peer) : core.block(peer)
                  )}>{blocked ? 'Unblock' : 'Block'}</button>
                  <button type="button" className="link danger" onClick={() => setPanel('report')}>Report</button>
                </div>
              )}
            </>
          )}
        </div>
      </aside>
    )}
    </div>
  )
}
