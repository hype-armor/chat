import { type FormEvent, useState } from 'react'
import type { CoreClient } from '../core/client'
import { LinkThisDevice } from './LinkDevice'

/** The invite code from an invite link (`/#invite=<code>`), if any. */
function inviteFromLink(): string {
  return new URLSearchParams(location.hash.slice(1)).get('invite') ?? ''
}

/** The sign-up format. Outer spaces are ignored, as the worker and the server do. */
export const SIGNUP_USERNAME_PATTERN = '\\s*[A-Za-z][A-Za-z0-9_]{2,19}\\.[0-9]{2,4}\\s*'

/** The value the sign-up form sends: outer spaces are not part of a username. */
export function signUpUsername(value: string): string {
  return value.trim()
}

/** Suggests a username from a display name: `alex.27`. */
export function suggestUsername(name: string): string {
  const base = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/^[^a-z]+/, '')
    .slice(0, 20)
  if (base.length < 3) return ''
  // Not key material: a friendly differing suffix per suggestion. The
  // server still enforces uniqueness and the user can edit the name.
  // Rejection sampling: 2**32 % 100 leaves 96 biased values; drop them.
  const word = new Uint32Array(1)
  let suffix = 0
  do {
    crypto.getRandomValues(word)
    suffix = word[0] % 100
  } while (word[0] >= 4_294_967_200)
  return `${base}.${String(suffix).padStart(2, '0')}`
}

/** Sign-up with a username and an invite (FR-ID-1, ADR-0021). */
export function Onboarding({ core, notice, linkSetupError, linkOutcomeUnknown }: {
  core: CoreClient
  notice?: string
  linkSetupError?: 'retryable' | 'incomplete'
  linkOutcomeUnknown?: true
}) {
  const [name, setName] = useState('')
  const [username, setUsername] = useState('')
  const [invite, setInvite] = useState(inviteFromLink)
  const [linking, setLinking] = useState(false)
  const [linkCancelled, setLinkCancelled] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [busy, setBusy] = useState(false)
  const [inviteRequired, setInviteRequired] = useState(false)
  const [error, setError] = useState<{ message: string; field?: 'username' | 'invite' }>()

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setLinkCancelled(false)
    setError(undefined)
    try {
      await core.signUp(signUpUsername(username), name.trim(), invite)
      history.replaceState(null, '', location.pathname)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const field =
        message === 'that username is taken' || message.startsWith('username must look like')
          ? 'username'
          : message === 'sign-up needs an invite' || message.startsWith('this invite is not valid')
            ? 'invite'
            : undefined
      if (message === 'sign-up needs an invite') setInviteRequired(true)
      setError({ message, field })
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="onboarding onboarding-card">
      {linkCancelled && !linking && <p role="status" className="notice">Device link cancelled.</p>}
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}
      <header className="onboarding-brand">
        <img src="/icon.svg" width="56" height="56" alt="" />
        <h1>Chat</h1>
        <p className="muted">End-to-end encrypted. The server never sees your messages.</p>
      </header>
      {linking || linkSetupError ? (
        <LinkThisDevice core={core} setupError={linkSetupError} outcomeUnknown={linkOutcomeUnknown} onExit={() => setLinking(false)} onCancel={() => {
          setLinkCancelled(true)
          setLinking(false)
        }} />
      ) : restoring ? (
        <Restore core={core} onCancel={() => setRestoring(false)} />
      ) : (
        <>
          <form onSubmit={submit} aria-label="Sign up">
            <div className="onboarding-field">
              <div className="onboarding-label">
                <label htmlFor="signup-name">Your name</label>
                <span className="muted small">Required</span>
              </div>
              <input
                id="signup-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                onBlur={() => username || setUsername(suggestUsername(name))}
                required
                maxLength={64}
                autoComplete="name"
              />
            </div>
            <div className="onboarding-field">
              <div className="onboarding-label">
                <label htmlFor="signup-username">Username</label>
                <span className="muted small">Required</span>
              </div>
              <input
                id="signup-username"
                value={username}
                onChange={(e) => {
                  setUsername(e.target.value)
                  setError((current) => (current?.field === 'username' ? undefined : current))
                }}
                required
                placeholder="alex.27"
                pattern={SIGNUP_USERNAME_PATTERN}
                title="A name of 3-20 letters, digits or _, then a dot and 2-4 digits, like alex.27"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={error?.field === 'username' || undefined}
                aria-describedby={`signup-username-help${error?.field === 'username' ? ' signup-username-error' : ''}`}
              />
              <p id="signup-username-help" className="muted small">
                People add you by your username, so share it only with people you want to hear from.
              </p>
              {error?.field === 'username' && (
                <p id="signup-username-error" role="alert" className="error small">
                  {error.message}
                </p>
              )}
            </div>
            <div className="onboarding-field">
              <div className="onboarding-label">
                <label htmlFor="signup-invite">Invite code</label>
                <span className="muted small">{inviteRequired ? 'Required' : 'Optional on open servers'}</span>
              </div>
              <input
                id="signup-invite"
                value={invite}
                onChange={(e) => {
                  setInvite(e.target.value)
                  setError((current) => (current?.field === 'invite' ? undefined : current))
                }}
                required={inviteRequired}
                autoComplete="off"
                spellCheck={false}
                placeholder="From your invite link"
                aria-invalid={error?.field === 'invite' || undefined}
                aria-describedby={error?.field === 'invite' ? 'signup-invite-error' : undefined}
              />
              {error?.field === 'invite' && (
                <p id="signup-invite-error" role="alert" className="error small">
                  {error.message}
                </p>
              )}
            </div>
            {error && !error.field && (
              <p role="alert" className="error small">
                {error.message}
              </p>
            )}
            <button type="submit" disabled={busy}>
              Sign up
            </button>
          </form>
          <section className="onboarding-alternatives" aria-labelledby="onboarding-alternatives-heading">
            <h2 id="onboarding-alternatives-heading">Other ways to get started</h2>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setError(undefined)
                setLinkCancelled(false)
                setLinking(true)
              }}
            >
              Already using Chat on another device? Link this one
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setError(undefined)
                setLinkCancelled(false)
                setRestoring(true)
              }}
            >
              Lost your devices? Restore from backup
            </button>
          </section>
        </>
      )}
    </main>
  )
}

/** Restores an account from its backup onto this device (ADR-0022). */
function Restore({ core, onCancel }: { core: CoreClient; onCancel: () => void }) {
  const [username, setUsername] = useState('')
  const [recoveryKey, setRecoveryKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(undefined)
    try {
      await core.restore(username, recoveryKey)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  return (
    <form onSubmit={submit} aria-label="Restore from backup">
      <p>
        Restoring signs out your other devices and brings back your chats as of the last backup. Your contacts' apps
        then add this device back to your conversations.
      </p>
      <label>
        Username
        <input
          name="username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          required
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
        />
      </label>
      <label>
        Recovery key
        <input
          value={recoveryKey}
          onChange={(e) => setRecoveryKey(e.target.value)}
          required
          type="password"
          name="password"
          autoComplete="current-password"
          autoCapitalize="characters"
          spellCheck={false}
          placeholder="ABCD-EFGH-…"
        />
      </label>
      <button type="submit" disabled={busy}>
        {busy ? 'Restoring…' : 'Restore'}
      </button>
      <button type="button" className="link" onClick={onCancel}>
        Back
      </button>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </form>
  )
}
