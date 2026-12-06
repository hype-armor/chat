import { useEffect, useState } from 'react'
import type { CoreClient } from '../core/client'
import type { LinkCancelOutcome, LinkOffer } from '../core/protocol'

/** Link codes expire on the server after 10 minutes (ADR-0019). */
const OFFER_MS = 10 * 60_000

/** An empty message would leave the screen waiting with nothing to read. */
function failureText(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.trim() ? message : fallback
}

/** A QR code drawn as one SVG path (no markup injection, Trusted Types-safe). */
export function QrCode({ size, modules, label }: { size: number; modules: number[]; label: string }) {
  let d = ''
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) if (modules[y * size + x]) d += `M${x + 4} ${y + 4}h1v1h-1z`
  }
  const side = size + 8
  return (
    <svg className="qr" viewBox={`0 0 ${side} ${side}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <rect width={side} height={side} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  )
}

/** New device: shows a link code until a signed-in device approves it. */
export function LinkThisDevice({ core, onCancel, onExit, setupError, outcomeUnknown = false }: {
  core: CoreClient
  onCancel: () => void
  onExit: () => void
  setupError?: 'retryable' | 'incomplete'
  outcomeUnknown?: boolean
}) {
  const [offer, setOffer] = useState<LinkOffer>()
  const [expired, setExpired] = useState(false)
  const [error, setError] = useState<string>()
  const [attempt, setAttempt] = useState(0)
  const [outcome, setOutcome] = useState<LinkCancelOutcome>()
  const [checking, setChecking] = useState(false)
  const [retryCode, setRetryCode] = useState(false)
  const [action, setAction] = useState<'leave' | 'retry'>()
  const [recovering] = useState(!!setupError)

  useEffect(() => {
    if (recovering) return
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    // StrictMode replays this effect. Do not start a link for its discarded pass.
    void Promise.resolve().then(async () => {
      if (!live) return
      try {
        const nextOffer = await core.startLink()
        if (!live) return
        setOffer(nextOffer)
        timer = setTimeout(() => setExpired(true), OFFER_MS)
      } catch (e) {
        if (live) setError(failureText(e, 'Could not prepare a link code. Close and try again.'))
      }
    })
    return () => {
      live = false
      clearTimeout(timer)
      // Only explicit user actions cancel a link; StrictMode also runs cleanup.
    }
  }, [core, attempt, recovering])

  const cancel = async (retry: boolean) => {
    setChecking(true)
    setOutcome('checking')
    setRetryCode(retry)
    setError(undefined)
    const result = await core.cancelLink().catch(() => 'checking' as const)
    setChecking(false)
    if (result !== 'cancelled') {
      setOutcome(result)
    } else if (retry) {
      setOffer(undefined)
      setExpired(false)
      setOutcome(undefined)
      setAttempt((n) => n + 1)
    } else {
      onCancel()
    }
  }

  const leave = async () => {
    setAction('leave')
    setError(undefined)
    try {
      if (await core.leaveLink()) onExit()
    } catch (e) {
      setError(failureText(e, 'Could not leave the link. Try again.'))
    } finally {
      setAction(undefined)
    }
  }

  const retrySetup = async () => {
    setAction('retry')
    setError(undefined)
    try {
      await core.retryLinkSetup()
    } catch (e) {
      setError(failureText(e, 'Could not prepare this device again. Try again.'))
    } finally {
      setAction(undefined)
    }
  }

  const showOffer = !outcome && !setupError && !outcomeUnknown && !expired
  const showUnknown = !outcome && !setupError && (outcomeUnknown || expired)
  const canLeave = !!setupError || (!checking && (!!outcome || outcomeUnknown))
  return (
    <section className="link-device" aria-label="Link this device">
      <h2>Link this device</h2>
      {/* The instructions make sense only once a code exists; before that, say what is happening. */}
      {showOffer && !offer && !error && (
        <p role="status">Preparing link code…</p>
      )}
      {offer && showOffer && (
        <p>
          On a device where you're already signed in, open <strong>Linked devices</strong>, choose{' '}
          <strong>Link a new device</strong> and scan this code.
        </p>
      )}
      {offer && showOffer && (
        <>
          <QrCode size={offer.qrSize} modules={offer.qrModules} label="Link code" />
          <p className="muted small">
            No camera? Type this code instead:
            <br />
            <code className="link-code" data-testid="link-code">
              {offer.code}
            </code>
          </p>
          <p className="muted small" role="status">
            Waiting for approval…
          </p>
        </>
      )}
      {showUnknown && (
        <>
          <p role="status">The link outcome is unknown. A device may have been added. Check Linked devices on the approving device.</p>
          <button type="button" disabled={!!action} onClick={() => void cancel(true)}>
            Check and show a new code only if cancelled
          </button>
          <p>This check cancels the link if it is still pending.</p>
        </>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {!setupError && outcome === 'checking' && (
        <>
          <p role="status">
            {checking ? 'Checking whether the device link completed…' :
              'Still checking. A device may have been added. Check Linked devices on the approving device or try again.'}
          </p>
          {!checking && <button type="button" disabled={!!action} onClick={() => void cancel(retryCode)}>Check again</button>}
        </>
      )}
      {!setupError && outcome === 'completed' && (
        <p role="status">
          The device link completed before it could be cancelled. If sign-in does not finish here, check Linked devices on
          the approving device.
        </p>
      )}
      {setupError && (
        <>
          <p role="alert">The server linked a device, but this browser could not save the sign-in.</p>
          {setupError === 'retryable' && (
            <button type="button" disabled={!!action} onClick={() => void retrySetup()}>
              {action === 'retry' ? 'Retrying sign-in…' : 'Retry sign-in'}
            </button>
          )}
        </>
      )}
      {canLeave && (
        <>
          <p>Leaving will not cancel the link. Check Linked devices on the approving device before trying again.</p>
          <button type="button" className="link" disabled={!!action} onClick={() => void leave()}>
            {action === 'leave' ? 'Waiting for this browser…' : 'Leave linking and return to sign-up'}
          </button>
        </>
      )}
      {showOffer && (
        <button type="button" className="link" onClick={() => void cancel(false)}>
          Sign up with a new account instead
        </button>
      )}
    </section>
  )
}
