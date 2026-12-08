import { useCallback, useEffect, useRef, useState } from 'react'
import type { CoreClient } from '../core/client'
import type { BackupView } from '../core/protocol'

type AccountStatus = 'loading' | 'unknown' | { configured: boolean; snapshotRecorded: boolean }

/** Encrypted backup under a recovery key (FR-MSG-13, ADR-0022). */
export function Backup({
  core,
  backup,
  username,
}: {
  core: CoreClient
  backup?: BackupView
  username: string
}) {
  const [offer, setOffer] = useState<{ core: CoreClient; username: string; key: string }>()
  const recoveryKey = offer?.core === core && offer.username === username ? offer.key : undefined
  const [saved, setSaved] = useState(false)
  const [resumeEntry, setResumeEntry] = useState<{ core: CoreClient; username: string; key: string }>()
  const resumeKey = resumeEntry?.core === core && resumeEntry.username === username ? resumeEntry.key : ''
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<{ core: CoreClient; username: string; message: string }>()
  const error = actionError?.core === core && actionError.username === username ? actionError.message : undefined
  const running = useRef(false)
  const summary = useRef<HTMLElement>(null)
  const [readStatus, setReadStatus] = useState(0)
  const [accountRead, setAccountRead] = useState<{ core: CoreClient; username: string; status: AccountStatus; setupPending: boolean }>()
  const currentRead = accountRead?.core === core && accountRead.username === username ? accountRead : undefined
  const accountStatus = currentRead?.status ?? 'loading'
  const setupPending = currentRead?.setupPending ?? false
  const refreshStatus = () => setReadStatus((read) => read + 1)
  const configuredLocally = backup !== undefined
  const localKeyStatus = backup?.localKeyStatus
  const checkLocalKey = useCallback(() => {
    // The worker publishes the result (including storage failures) in the view.
    void core.refreshLocalBackupKeyStatus().catch(() => {})
  }, [core])

  useEffect(() => {
    let current = true
    const publish = ([status, setupPending]: [AccountStatus, boolean]) => { if (current) setAccountRead({ core, username, status, setupPending }) }
    publish(['loading', false])
    void Promise.all([
      core.backupStatus().catch(() => 'unknown' as const),
      core.backupSetupPending().catch(() => false),
    ]).then(publish)
    return () => { current = false }
  }, [core, username, readStatus])

  useEffect(() => {
    if (configuredLocally) checkLocalKey()
  }, [checkLocalKey, username, readStatus, configuredLocally])

  const run = async (action: () => Promise<void>) => {
    if (running.current) return
    running.current = true
    setBusy(true)
    setActionError(undefined)
    try {
      await action()
    } catch (e) {
      setActionError({ core, username, message: e instanceof Error ? e.message : String(e) })
    } finally {
      running.current = false
      setBusy(false)
      refreshStatus()
    }
  }

  const turnOff = () => {
    if (running.current || !backup) return
    if (!window.confirm('Turn off backup?\n\nThis permanently deletes your account’s recovery copy. Your saved recovery key will stop working. Cancel to keep your backup.')) return
    summary.current?.focus({ preventScroll: true })
    void run(() => core.turnOffBackup())
  }

  return (
    <details className="devices" onToggle={(event) => { if (event.currentTarget.open) refreshStatus() }}>
      <summary ref={summary}>
        <span>Backup</span>
        <span className="setting-status">
          {accountStatus === 'loading' ? 'Checking account…' : accountStatus === 'unknown' ? 'Account status unknown' : !accountStatus.configured ? 'Account backup off' : accountStatus.snapshotRecorded ? 'Account backup recorded' : 'Account key set; no backup yet'}
          {configuredLocally && (localKeyStatus === 'missing' ? ' · This device cannot back up'
            : localKeyStatus === 'unknown' ? ' · Device key status unknown'
            : !localKeyStatus ? ' · Checking this device’s backup key…' : '')}
        </span>
      </summary>
      <p className="muted small">{backup ? 'This device has local backup settings.' : 'Backups are not configured on this device.'}</p>
      {recoveryKey ? (
        <form
          className="recovery"
          aria-label="Save recovery key"
          onSubmit={(event) => {
            event.preventDefault()
            if (!saved || running.current) return
            setOffer(undefined)
            setSaved(false)
            void run(() => core.confirmBackupSetup(recoveryKey))
          }}
        >
          <p className="small">
            Your recovery key. Save this username and recovery key in a password manager, or write the key down. It is
            the only way to restore your messages if you lose this device. Nothing is registered until you confirm below.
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
          <span className="actions">
            <button type="submit" disabled={!saved || busy}>Done</button>
            <button type="button" disabled={busy} onClick={() => {
              if (running.current) return
              setOffer(undefined)
              setSaved(false)
              void run(() => core.cancelBackupSetup(recoveryKey))
            }}>Cancel setup</button>
          </span>
        </form>
      ) : backup ? (
        <>
          {localKeyStatus === 'missing' && (
            <p role="status">This device cannot make new backups because its backup key is missing. Keep your saved recovery key and existing backup. Do not turn off backup to fix this.</p>
          )}
          {localKeyStatus === 'unknown' && (
            <>
              <p role="status">Cannot check this device’s backup key.</p>
              <button type="button" disabled={busy} onClick={checkLocalKey}>Check backup key again</button>
            </>
          )}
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
            {typeof accountStatus === 'object' && accountStatus.configured
              ? 'This account already has a recovery key. Turning on backup here cannot replace it.'
              : 'If you lose all your devices, a backup restores your chats onto a new one. It is encrypted with a recovery key only you hold.'}
          </p>
          {setupPending && typeof accountStatus === 'object' && accountStatus.configured && (
            accountStatus.snapshotRecorded ? (
              <p role="status">A backup is recorded, but this device could not confirm which setup created it or which key can restore it. Setup will not replace it.</p>
            ) : (
              <form className="recovery" aria-label="Resume backup setup" onSubmit={(event) => {
                event.preventDefault()
                if (running.current || !resumeKey.trim()) return
                const key = resumeKey
                setResumeEntry(undefined)
                void run(() => core.resumeBackupSetup(key))
              }}>
                <label>Saved recovery key
                  <input type="password" value={resumeKey} onChange={(event) => setResumeEntry({ core, username, key: event.target.value })} autoComplete="off" />
                </label>
                <button type="submit" disabled={busy || !resumeKey.trim()}>Resume backup setup</button>
              </form>
            )
          )}
          <button
            type="button"
            disabled={busy || typeof accountStatus !== 'object' || accountStatus.configured}
            onClick={() => run(async () => {
              const key = await core.setupBackup()
              setSaved(false)
              setOffer({ core, username, key })
            })}
          >
            {setupPending && typeof accountStatus === 'object' && !accountStatus.configured ? 'Start new backup setup' : 'Turn on backup'}
          </button>
          {accountStatus === 'unknown' && <p role="status">Cannot verify account backup status. Check the connection or server version.</p>}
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
