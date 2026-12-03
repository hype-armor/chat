import { useEffect, useRef, useState } from 'react'
import type { CoreClient } from '../core/client'
import type { RejoinCode } from '../core/protocol'
import { REJOIN_APPROVAL_PREFIX, REJOIN_REQUEST_PREFIX } from '../core/rejoin'
import { Scanner } from './Devices'
import { QrCode } from './LinkDevice'

export function VerifiedRejoin({ core, id, title, active, storageRetry }: {
  core: CoreClient; id: string; title: string; active: boolean; storageRetry?: boolean
}) {
  const [returning] = useState(!active)
  const [offer, setOffer] = useState<RejoinCode>()
  const [scanned, setScanned] = useState<string>()
  const [scan, setScan] = useState(false)
  const [busy, setBusy] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const [error, setError] = useState<string>()
  const [expired, setExpired] = useState(false)
  const running = useRef(false)
  const requestId = useRef<string | undefined>(undefined)
  const live = useRef(true)
  const confirm = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
      if (requestId.current) void core.cancelVerifiedRejoin(id, requestId.current).catch(() => undefined)
    }
  }, [core, id])
  useEffect(() => { if (scanned) confirm.current?.focus() }, [scanned])
  useEffect(() => {
    if (!offer) return
    const timer = setTimeout(() => { setScan(false); setScanned(undefined); setExpired(true) }, Math.max(0, offer.expires * 1000 - Date.now()))
    return () => clearTimeout(timer)
  }, [offer])

  const run = async (action: () => Promise<void>) => {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError(undefined)
    try { await action() } catch (err) {
      if (live.current) setError(err instanceof Error ? err.message : 'Verification failed')
    } finally {
      running.current = false
      if (live.current) setBusy(false)
    }
  }
  if (returning && active) return <p role="status">You rejoined {title}. Your local history is still here.</p>
  return (
    <section aria-label="Verified group rejoin">
      <h3>{returning ? 'Rejoin with verification' : 'Verify a returning device'}</h3>
      <p>Do this in person with someone you know and trust. Scan only from their device while they are with you. Do not scan a forwarded code or screenshot.</p>
      <p>Group: <strong>{title}</strong><br /><small style={{ overflowWrap: 'anywhere' }}>{id}</small></p>
      <p>Close any older Chat tabs before verifying. Keep this tab open until verification finishes.</p>
      <p>If the invitation was sent but verification cannot finish, do not add the device again. Keep the old history read-only and use a new conversation if needed.</p>
      {offer && <p>Your device: <small style={{ overflowWrap: 'anywhere' }}>{offer.device}</small><br />
        Expires at {new Date(offer.expires * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.</p>}
      {error && <p role="alert" className="error">{error}</p>}
      {expired ? (
        <p role="status">The verification expired. The returning device stays read-only.</p>
      ) : waiting ? (
        <>
          {storageRetry ? (
            <p role="status">Chat could not save the invitation. Your history is unchanged. Try receiving the same invitation again from this tab.</p>
          ) : (
            <p role="status">Waiting for the exact verified invitation. Until it arrives, the group stays read-only. Keep this screen open.</p>
          )}
          <button type="button" disabled={busy || !scanned} onClick={() => void run(async () => {
            if (scanned) await core.confirmVerifiedRejoin(id, scanned)
          })}>Try receiving again</button>{' '}
          <button type="button" disabled={busy} onClick={() => void run(async () => {
            if (requestId.current) await core.cancelVerifiedRejoin(id, requestId.current)
            requestId.current = undefined
            setWaiting(false)
            setScanned(undefined)
            setOffer(undefined)
          })}>Cancel verification</button>
        </>
      ) : (
        <>
          {offer && !scan && !scanned && <>
            <p>{returning ? 'Show this request to the current group member. It expires in 10 minutes.' : 'Show this invitation to the returning member now. It works only for their current request.'}</p>
            <QrCode size={offer.qrSize} modules={offer.qrModules} label={returning ? 'Rejoin request QR code' : 'Verified invitation QR code'} />
          </>}
          {returning && !offer && <button type="button" disabled={busy} onClick={() => void run(async () => {
            const value = await core.beginVerifiedRejoin(id)
            if (!live.current) { if (value.requestId) await core.cancelVerifiedRejoin(id, value.requestId); return }
            requestId.current = value.requestId
            setOffer(value)
          })}>Show rejoin request</button>}
          {(!returning || offer) && !scan && !scanned && (returning || !offer) &&
            <button type="button" disabled={busy} onClick={() => setScan(true)}>{returning ? 'Scan verified invitation' : 'Scan rejoin request'}</button>}
          {scan && <Scanner core={core} fallback="Verification requires scanning directly from the other device." accept={(value) => value.startsWith(returning ? REJOIN_APPROVAL_PREFIX : REJOIN_REQUEST_PREFIX)}
            onCode={(value) => { setScan(false); setScanned(value) }} onClose={() => setScan(false)} />}
          {scanned && <>
            <p>{returning ? 'Confirm this is the original group. Your saved history stays on this device.' : 'Confirm this is the original group and you scanned the returning member’s own device.'}</p>
            <button type="button" ref={confirm} disabled={busy} onClick={() => void run(async () => {
              if (returning) {
                await core.confirmVerifiedRejoin(id, scanned)
                if (live.current) setWaiting(true)
              } else {
                const value = await core.issueVerifiedRejoin(id, scanned)
                if (live.current) { setOffer(value); setScanned(undefined) }
              }
            })}>{returning ? 'Confirm and rejoin' : 'Send verified invitation'}</button>{' '}
            <button type="button" disabled={busy} onClick={() => setScanned(undefined)}>Cancel</button>
          </>}
        </>
      )}
    </section>
  )
}
