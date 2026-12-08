import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import type { CoreClient } from '../core/client'
import { parseLinkCode } from '../core/devices'
import type { DeviceInfo } from '../core/protocol'
import { MediaCapture, mediaAccessError, permissionGuidance } from './permissions'

const isLinkCode = (text: string) => parseLinkCode(text) !== undefined
const changedFromOpen = (records: MutationRecord[]) => records.some((record) => record.oldValue !== null)

/** This account's devices, and linking a new one (FR-ID-3/4, ADR-0019). */
export function Devices({ core }: { core: CoreClient }) {
  const [devices, setDevices] = useState<DeviceInfo[]>([])
  const [linking, setLinking] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const running = useRef(false)
  const deviceRequest = useRef(0)
  const panel = useRef<HTMLDetailsElement>(null)
  const summary = useRef<HTMLElement>(null)
  const panelObserver = useRef<MutationObserver>(null)
  const scanRequested = useRef(false)

  const stopScanning = useCallback(() => {
    scanRequested.current = false
    setScanning(false)
  }, [])

  useEffect(() => {
    const details = panel.current
    if (!details) return
    // Native toggle events can coalesce. Observe each change of the open attribute.
    const observer = new MutationObserver((records) => {
      if (changedFromOpen(records)) stopScanning()
    })
    observer.observe(details, { attributes: true, attributeFilter: ['open'], attributeOldValue: true })
    panelObserver.current = observer
    return () => {
      observer.disconnect()
      panelObserver.current = null
    }
  }, [stopScanning])

  const startScanning = () => {
    if (!panel.current?.open) return
    panelObserver.current?.takeRecords()
    scanRequested.current = true
    setScanning(true)
  }

  const canScan = () => {
    // A decode reply can run before the queued observer callback.
    const records = panelObserver.current?.takeRecords()
    if (records && changedFromOpen(records)) stopScanning()
    return scanRequested.current && panel.current?.open === true
  }

  const load = () => {
    const request = ++deviceRequest.current
    return core.devices().then((loaded) => {
      if (request === deviceRequest.current) setDevices(loaded)
    }).catch(() => undefined)
  }

  const run = async (action: () => Promise<void>) => {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError(undefined)
    try {
      await action()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      void load()
      running.current = false
      setBusy(false)
    }
  }

  const remove = (device: DeviceInfo, name: string) => {
    if (running.current || device.current) return
    if (!window.confirm(`Remove ${name}?\n\nThis will sign out that device and can erase its local message history.`)) return
    // The focused Remove button will be disabled, then removed.
    summary.current?.focus({ preventScroll: true })
    void run(async () => {
      await core.removeDevice(device.id)
      setDevices((current) => current.filter((item) => item.id !== device.id))
    })
  }

  return (
    <details ref={panel} className="devices" onToggle={(event) => {
      if (event.currentTarget.open) void load()
      else stopScanning()
    }}>
      <summary ref={summary}>Linked devices</summary>
      <ul aria-label="Devices">
        {devices.map((d) => {
          const name = d.current ? 'This device' : `Device added ${d.addedOn} · ID ${d.id}`
          const lastActive = !d.current && d.lastSeenOn ? ` · last active ${d.lastSeenOn}` : ''
          return (
            <li key={d.id}>
              <span className="device-name">
                {name}
                <span className="muted small">{d.current ? ` · added ${d.addedOn}` : lastActive}</span>
              </span>
              {!d.current && (
                <button
                  type="button"
                  className="link small danger"
                  disabled={busy}
                  onClick={() => remove(d, name + lastActive)}
                  aria-label={`Remove ${name}${lastActive}`}
                >
                  Remove
                </button>
              )}
            </li>
          )
        })}
      </ul>
      {linking ? (
        <LinkNewDevice
          core={core}
          busy={busy}
          run={run}
          scanning={scanning}
          startScanning={startScanning}
          stopScanning={stopScanning}
          canScan={canScan}
          onDone={() => { stopScanning(); setLinking(false) }}
        />
      ) : (
        <button type="button" className="link" onClick={() => setLinking(true)}>
          Link a new device
        </button>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </details>
  )
}

function LinkNewDevice({
  core,
  busy,
  run,
  scanning,
  startScanning,
  stopScanning,
  canScan,
  onDone,
}: {
  core: CoreClient
  busy: boolean
  run: (action: () => Promise<void>) => Promise<void>
  scanning: boolean
  startScanning: () => void
  stopScanning: () => void
  canScan: () => boolean
  onDone: () => void
}) {
  const [text, setText] = useState('')
  const code = parseLinkCode(text)

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!code) return
    void run(async () => {
      await core.approveLink(code)
      onDone()
    })
  }

  return (
    <form className="link-new" onSubmit={submit}>
      {scanning && !code && (
        <Scanner core={core} accept={isLinkCode} canScan={canScan} onCode={setText} onClose={stopScanning} />
      )}
      {!code ? (
        <>
          <button type="button" onClick={startScanning} disabled={scanning}>
            Scan QR code
          </button>
          <label>
            Or type the code shown on the new device
            <input value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" spellCheck={false} />
          </label>
        </>
      ) : (
        <p role="note" className="notice">
          The new device will be able to read every message you receive from now on. Only continue if it's yours
          and you are holding it.
        </p>
      )}
      <span className="actions">
        <button type="submit" disabled={!code || busy}>
          {busy ? 'Linking…' : 'Link device'}
        </button>
        <button type="button" className="link" onClick={onDone} disabled={busy}>
          Cancel
        </button>
      </span>
    </form>
  )
}

/** Reads QR codes from the camera; frames are decoded in the core worker. */
export function Scanner({
  core,
  accept,
  onCode,
  onClose,
  canScan,
  fallback = 'Type the code instead.',
}: {
  core: CoreClient
  fallback?: string
  /** Codes this scanner is looking for; others are ignored. */
  accept: (text: string) => boolean
  onCode: (text: string) => void
  onClose: () => void
  canScan?: () => boolean
}) {
  const video = useRef<HTMLVideoElement>(null)
  const [error, setError] = useState<string>()
  // Parent renders can replace callbacks without restarting camera access.
  const callbacks = useRef({ accept, onCode, canScan })
  callbacks.current = { accept, onCode, canScan }

  useEffect(() => {
    const capture = new MediaCapture()
    let timer: ReturnType<typeof setTimeout> | undefined
    let live = true
    const current = () => live && (callbacks.current.canScan?.() ?? true)
    const canvas = document.createElement('canvas')
    const scan = async () => {
      const v = video.current
      if (!current() || !v) return
      if (v.videoWidth > 0) {
        const scale = Math.min(1, 640 / v.videoWidth)
        canvas.width = Math.round(v.videoWidth * scale)
        canvas.height = Math.round(v.videoHeight * scale)
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        if (ctx) {
          ctx.drawImage(v, 0, 0, canvas.width, canvas.height)
          const frame = ctx.getImageData(0, 0, canvas.width, canvas.height)
          const text = await core.decodeQr(new Uint8Array(frame.data.buffer), frame.width, frame.height)
          if (current() && text && callbacks.current.accept(text)) {
            capture.cancel()
            callbacks.current.onCode(text)
            return
          }
        }
      }
      if (current()) timer = setTimeout(() => void scan().catch(failed), 250)
    }
    const failed = (error: unknown) => {
      capture.cancel()
      if (current()) setError(`${mediaAccessError(error, 'camera')} ${fallback}`)
    }
    // Skip StrictMode's discarded effect before it can open a second prompt.
    void Promise.resolve().then(async () => {
      if (!current()) return
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera access is unavailable in this browser.')
      const stream = await capture.request({ video: { facingMode: 'environment' } })
      if (!stream) return
      if (!current() || !video.current) { capture.cancel(); return }
      video.current.srcObject = stream
      await video.current.play()
      await scan()
    }).catch(failed)
    return () => {
      live = false
      clearTimeout(timer)
      capture.cancel()
    }
  }, [core, fallback])

  return (
    <div className="scanner">
      {error ? (
        <p role="alert" className="error">
          {error}
        </p>
      ) : (
        <video ref={video} muted playsInline aria-label="Camera" />
      )}
      <p className="small muted">{permissionGuidance('camera')}</p>
      <button type="button" className="link" onClick={onClose}>
        Stop scanning
      </button>
    </div>
  )
}
