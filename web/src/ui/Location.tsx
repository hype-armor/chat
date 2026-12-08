// Locations shared once (FR-LOC-1): a card in the conversation, and the
// share flow in the composer. Coordinates are read here (the Geolocation API
// exists only on the page) and handed to the core worker to encrypt.
import { type ReactNode, useEffect, useRef, useState } from 'react'
import type { CoreClient } from '../core/client'
import type { LocationInfo } from '../core/protocol'
import { MapView } from './MapView'
import { isApple, mapsAppLink } from './mapsLink'
import { permissionGuidance } from './permissions'

const APPLE = typeof navigator !== 'undefined' && isApple(navigator.userAgent, navigator.maxTouchPoints ?? 0)

const LIVE_CHOICES: { label: string; durationMs: number | null }[] = [
  { label: '15 min', durationMs: 15 * 60_000 },
  { label: '1 hour', durationMs: 60 * 60_000 },
  { label: '8 hours', durationMs: 8 * 60 * 60_000 },
  { label: 'Until stopped', durationMs: null },
]

export function formatCoordinates(l: LocationInfo): string {
  return `${l.latitude.toFixed(5)}, ${l.longitude.toFixed(5)}`
}

export function LocationCard({ core, location }: { core: CoreClient; location: LocationInfo }) {
  const [map, setMap] = useState(false)
  return (
    <div className="location" data-testid="location">
      <span>📍 {location.label ?? 'Location'}</span>
      <span className="small muted">
        {formatCoordinates(location)} · ±{location.accuracyM} m
      </span>
      {map && <MapView core={core} latitude={location.latitude} longitude={location.longitude} accuracyM={location.accuracyM} />}
      <span className="small">
        <button type="button" className="link small" onClick={() => setMap(!map)}>
          {map ? 'Hide map' : 'Show map'}
        </button>
        {' · '}
        {/* Hands the point to the device's own maps app, only when tapped. */}
        <a
          className="small"
          href={mapsAppLink(location.latitude, location.longitude, location.label, APPLE)}
          target={APPLE ? '_blank' : undefined}
          rel="noopener noreferrer"
        >
          Open in maps app
        </a>
      </span>
    </div>
  )
}

/** The composer's location action: find the position, preview it, send it. */
export function ShareLocation({
  core,
  conversationId,
  trigger,
  onError,
  onSend,
}: {
  core: CoreClient
  conversationId: string
  trigger: (locate: () => void) => ReactNode
  onError: (message: string) => void
  onSend: () => void
}) {
  const [state, setState] = useState<'idle' | 'locating' | LocationInfo>('idle')
  const dialog = useRef<HTMLDialogElement>(null)
  const previewSummary = useRef<HTMLParagraphElement>(null)
  const request = useRef<object>(undefined)

  useEffect(() => () => { request.current = undefined }, [])

  useEffect(() => {
    if (typeof state !== 'object') return
    // Let showModal focus the summary, not a share button, when the fix arrives.
    previewSummary.current?.setAttribute('autofocus', '')
    dialog.current?.showModal()
  }, [state])

  const close = () => {
    dialog.current?.close()
    setState('idle')
  }

  const locate = () => {
    if (state !== 'idle' || request.current) return
    if (!navigator.geolocation) return onError("This browser can't share a location")
    const ticket = {}
    request.current = ticket
    setState('locating')
    navigator.geolocation.getCurrentPosition(
      (p) => {
        if (request.current !== ticket) return
        request.current = undefined
        setState({
          latitude: p.coords.latitude,
          longitude: p.coords.longitude,
          accuracyM: Math.round(p.coords.accuracy),
        })
      },
      (e) => {
        if (request.current !== ticket) return
        request.current = undefined
        close()
        onError(e.code === e.PERMISSION_DENIED ? `Cannot access your location. ${permissionGuidance('location')}` : "Couldn't find your location")
      },
      { enableHighAccuracy: true, timeout: 20_000, maximumAge: 30_000 },
    )
  }

  const send = async (location: LocationInfo) => {
    close()
    onSend()
    try {
      await core.sendLocation(conversationId, location)
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e))
    }
  }

  const live = async (location: LocationInfo, durationMs: number | null) => {
    close()
    onSend()
    try {
      await core.startLive(conversationId, durationMs, location)
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <>
      {trigger(locate)}
      {state === 'locating' && <span className="location-progress small" role="status">Finding location…</span>}
      {typeof state === 'object' && (
        <dialog className="share-location" ref={dialog} aria-label="Share this location?" onCancel={close}>
          <MapView core={core} latitude={state.latitude} longitude={state.longitude} accuracyM={state.accuracyM} />
          <p className="small" ref={previewSummary} tabIndex={-1}>
            {formatCoordinates(state)} · ±{state.accuracyM} m. Shared only in this conversation.
          </p>
          <div className="actions">
            <button type="button" onClick={() => void send(state)}>
              Send location
            </button>
            <h3 className="small">Share live location for</h3>
            <div className="live-choices" role="group" aria-label="Share live location for">
              {LIVE_CHOICES.map(({ label, durationMs }) => (
                <button key={label} type="button" className="secondary" onClick={() => void live(state, durationMs)}>
                  {label}
                </button>
              ))}
            </div>
            <p className="small muted">
              Live updates pause in the background. The last point expires after 8 hours without an update.
            </p>
            <button type="button" className="link" onClick={close}>
              Cancel
            </button>
          </div>
        </dialog>
      )}
    </>
  )
}
