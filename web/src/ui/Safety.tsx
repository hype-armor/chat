import { type FormEvent, useId, useState } from 'react'
import type { CoreClient } from '../core/client'
import type { BlockedContact, ConversationSummary, ReportReason } from '../core/protocol'
import { formatWhen } from './conversationTime'

/** Report someone, optionally with their recent messages (FR-ID-8). */
export function ReportForm({
  core,
  conversationId,
  account,
  name,
  blocked,
  onDone,
}: {
  core: CoreClient
  conversationId: string
  account: string
  name: string
  blocked: boolean
  onDone: (sent: boolean) => void
}) {
  const [reason, setReason] = useState<ReportReason>('spam')
  const [include, setInclude] = useState(true)
  const [alsoBlock, setAlsoBlock] = useState(!blocked)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(undefined)
    try {
      await core.report(conversationId, account, reason, include)
      if (alsoBlock) await core.block(account)
      onDone(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="report" onSubmit={submit} aria-label={`Report ${name}`}>
      <fieldset>
        <legend>Why are you reporting {name}?</legend>
        {(
          [
            ['spam', 'Spam or scam'],
            ['harassment', 'Harassment or abuse'],
            ['other', 'Something else'],
          ] as const
        ).map(([value, label]) => (
          <label key={value} className="choice">
            <input type="radio" name="reason" checked={reason === value} onChange={() => setReason(value)} />
            {label}
          </label>
        ))}
      </fieldset>
      <label className="choice">
        <input type="checkbox" checked={include} onChange={(e) => setInclude(e.target.checked)} />
        Include their last 10 messages in this chat. Messages are end-to-end encrypted, so we see only what you send.
      </label>
      {!blocked && (
        <label className="choice">
          <input type="checkbox" checked={alsoBlock} onChange={(e) => setAlsoBlock(e.target.checked)} />
          Also block {name}
        </label>
      )}
      <span className="actions">
        <button type="submit" disabled={busy}>
          Send report
        </button>
        <button type="button" className="link" onClick={() => onDone(false)} disabled={busy}>
          Cancel
        </button>
      </span>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </form>
  )
}

/** People this user blocked, to unblock them (FR-ID-8). */
export function BlockedList({ core, conversations }: { core: CoreClient; conversations: ConversationSummary[] }) {
  const [contacts, setContacts] = useState<BlockedContact[]>([])
  const load = () => core.blocked().then(setContacts, () => undefined)
  const warningId = useId()
  const nameCounts = new Map<string, number>()
  const displayKey = (name: string) => name.normalize().replace(/\s+/g, ' ').trim()
  for (const contact of contacts) {
    const key = displayKey(contact.name)
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1)
  }
  // Use only dates already shown for accepted direct chats. A peer with
  // multiple such chats has no single date we can safely call its context.
  const chatTimes = new Map<string, number | undefined>()
  if (nameCounts.size < contacts.length) {
    for (const chat of conversations) {
      if (chat.peer && !chat.isGroup && !chat.channelParentId && !chat.request && chat.status === 'active') {
        chatTimes.set(chat.peer, chatTimes.has(chat.peer) ? undefined : chat.lastAt)
      }
    }
  }
  const labels = new Set<string>()
  let ambiguous = false
  const rows = contacts.map((c) => {
    const key = displayKey(c.name)
    const sharedName = (nameCounts.get(key) ?? 0) > 1
    const at = sharedName ? chatTimes.get(c.account) : undefined
    const when = at === undefined ? undefined : formatWhen(at)
    const label = JSON.stringify([key, when])
    if (sharedName && (!when || labels.has(label))) ambiguous = true
    labels.add(label)
    return { c, when }
  })

  return (
    <details className="devices" onToggle={(e) => (e.currentTarget.open ? void load() : undefined)}>
      <summary>
        <span>Blocked people</span>
        <span className="setting-status" data-testid="blocked-count">{contacts.length || undefined}</span>
      </summary>
      {ambiguous && <p id={warningId} className="muted small">The chat list cannot distinguish some people with the same name.</p>}
      <ul aria-label="Blocked people" aria-describedby={ambiguous ? warningId : undefined}>
        {rows.map(({ c, when }) => (
          <li key={c.account}>
            <span className="device-name">
              {c.name}
              {when && <><br /><small className="muted">In chat list: {when}</small></>}
            </span>
            <button
              type="button"
              className="link small"
              onClick={() => core.unblock(c.account).then(load)}
              aria-label={`Unblock ${c.name}${when ? `, in chat list: ${when}` : ''}`}
            >
              Unblock
            </button>
          </li>
        ))}
      </ul>
      {contacts.length === 0 && <p className="muted small">Nobody is blocked.</p>}
    </details>
  )
}

export function RenameUsername({ core }: { core: CoreClient }) {
  const [username, setUsername] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setMessage('')
    try {
      await core.renameUsername(username)
      setMessage('Username updated. Use the current username for account recovery.')
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }
  return <details className="devices">
    <summary>Change username</summary>
    <form className="report" onSubmit={submit}>
      <p className="small">Your account and keys stay the same. Your old username remains reserved. Changes are rate-limited. If the response is lost, retry the same username.</p>
      <label>New username<input value={username} onChange={(e) => setUsername(e.target.value)} required autoComplete="off" autoCapitalize="none" /></label>
      <button type="submit" disabled={busy}>{busy ? 'Changing…' : 'Change username'}</button>
      {message && <p role="status">{message}</p>}
    </form>
  </details>
}

/** Deleting the account and all its server data (FR-ID-9). */
export function DeleteAccount({ core }: { core: CoreClient }) {
  const [username, setUsername] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(undefined)
    try {
      await core.deleteAccount(username)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  return (
    <details className="devices">
      <summary>Delete account</summary>
      <form className="report" onSubmit={submit}>
        <p className="small">
          This leaves all your chats and groups and deletes your account, devices and undelivered messages from our
          server. Messages on this device are erased. This can't be undone. Leaving chats and deleting the account are separate steps. If deletion fails, you may already have left chats. A retry uses the username you first confirmed, even if it changed. The confirmation expires after 24 hours; then confirm the current username again. A lost final response can leave the outcome unknown. Cancellation or late sends can also leave changes incomplete.
        </p>
        <label>
          Type your username to confirm
          <input
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            required
            autoComplete="off"
            autoCapitalize="none"
          />
        </label>
        <button type="submit" className="danger" disabled={busy}>
          {busy ? 'Deleting…' : 'Delete my account'}
        </button>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
      </form>
    </details>
  )
}
