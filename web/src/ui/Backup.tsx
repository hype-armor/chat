import { useRef, useState } from 'react'
import type { CoreClient } from '../core/client'

/** Encrypted backup under a recovery key (FR-MSG-13, ADR-0022). */
export function Backup({
  core,
  backup,
  username,
}: {
  core: CoreClient
  backup?: { lastAt?: number }
  username: string
}) {
  const [recoveryKey, setRecoveryKey] = useState<string>()
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const running = useRef(false)
  const summary = useRef<HTMLElement>(null)

  const run = async (action: () => Promise<void>) => {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError(undefined)
    try {
      await action()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      running.current = false
      setBusy(false)
    }
  }

  const turnOff = () => {
    if (running.current || !backup) return
    if (!window.confirm('Turn off backup?\n\nThis permanently deletes your account’s recovery copy. Your saved recovery key will stop working. Cancel to keep your backup.')) return
    summary.current?.focus({ preventScroll: true })
    void run(() => core.turnOffBackup())
  }

  return (
    <details className="devices" open={recoveryKey !== undefined || undefined}>
      <summary ref={summary}>
        <span>Backup</span>
        <span className="setting-status">
          {backup?.lastAt ? `Last backup: ${new Date(backup.lastAt).toLocaleDateString()}` : backup ? 'No backup yet' : 'Off'}
        </span>
      </summary>
      {recoveryKey ? (
        <form
          className="recovery"
          aria-label="Save recovery key"
          onSubmit={(event) => {
            event.preventDefault()
            if (saved) setRecoveryKey(undefined)
          }}
        >
          <p className="small">
            Your recovery key. Save this username and recovery key in a password manager, or write the key down. It is
            the only way to restore your messages if you lose this device, and we cannot show it again.
          </p>
          <label>
            Username
            <input name="username" value={username} readOnly autoComplete="username" />
          </label>
          <label>
            Recovery key
            <input name="password" type="password" value={recoveryKey} readOnly autoComplete="new-password" />
          </label>
          <code className="link-code" data-testid="recovery-key">
            {recoveryKey}
          </code>
          <label className="choice">
            <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
            I've stored my recovery key somewhere safe
          </label>
          <button type="submit" disabled={!saved}>
            Done
          </button>
        </form>
      ) : backup ? (
        <>
          <p className="muted small" data-testid="backup-status">
            {backup.lastAt ? `Last backup: ${new Date(backup.lastAt).toLocaleString()}` : 'No backup yet'}
          </p>
          <span className="actions">
            <button type="button" disabled={busy} onClick={() => run(() => core.backupNow())}>
              Back up now
            </button>
            <button
              type="button"
              className="link small danger"
              disabled={busy}
              onClick={turnOff}
            >
              Turn off backup
            </button>
          </span>
        </>
      ) : (
        <>
          <p className="muted small">
            If you lose all your devices, a backup restores your chats onto a new one. It's encrypted with a recovery
            key only you hold.
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() => run(async () => setRecoveryKey(await core.setupBackup()))}
          >
            Turn on backup
          </button>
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
