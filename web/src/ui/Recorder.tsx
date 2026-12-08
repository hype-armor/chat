// Voice notes (FR-MED-1): recorded here, then sent like any attachment.
// The microphone is used only while recording.
import { useEffect, useRef, useState } from 'react'
import type { MediaInfo } from '../core/protocol'
import { formatDuration, recorderType } from './media'
import { MediaCapture, mediaAccessError, permissionGuidance } from './permissions'

/** Longest voice note. */
const MAX_MS = 5 * 60_000

type Recording = { recorder: MediaRecorder; stream: MediaStream; startedAt: number; chunks: Blob[] }

export function Recorder({
  disabled,
  hidden,
  onRecordingChange,
  onRecorded,
  onError,
}: {
  disabled: boolean
  hidden: boolean
  onRecordingChange: (recording: boolean) => void
  onRecorded: (file: File, media: MediaInfo) => void
  onError: (message: string) => void
}) {
  const [elapsed, setElapsed] = useState<number>()
  const [pending, setPending] = useState(false)
  const recording = useRef<Recording>(undefined)
  const capture = useRef<MediaCapture>(undefined)
  const mounted = useRef(false)
  const send = useRef(false)

  const stop = (andSend: boolean) => {
    send.current = andSend
    const recorder = recording.current?.recorder
    if (recorder && recorder.state !== 'inactive') recorder.stop()
    capture.current?.cancel()
  }

  // A late permission grant must not start recording after leaving.
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      stop(false)
      capture.current = undefined
    }
  }, [])

  useEffect(() => {
    if (elapsed === undefined) return
    const timer = setInterval(() => {
      const r = recording.current
      if (!r) return
      const ms = Date.now() - r.startedAt
      setElapsed(ms)
      if (ms >= MAX_MS) stop(true)
    }, 250)
    return () => clearInterval(timer)
  }, [elapsed === undefined])

  const start = async () => {
    // The ref closes the gap before React renders the disabled button.
    if (capture.current || disabled || hidden) return
    const type = recorderType()
    if (!type || !navigator.mediaDevices?.getUserMedia) return onError("This browser can't record voice notes")
    const request = new MediaCapture()
    capture.current = request
    send.current = false
    setPending(true)
    try {
      const stream = await request.request({ audio: true })
      if (!stream) return
      const recorder = new MediaRecorder(stream, { mimeType: type })
      const r: Recording = { recorder, stream, startedAt: Date.now(), chunks: [] }
      recorder.ondataavailable = (e) => e.data.size > 0 && r.chunks.push(e.data)
      recorder.onstop = () => {
        request.cancel()
        if (!mounted.current || capture.current !== request) return
        recording.current = undefined
        capture.current = undefined
        setElapsed(undefined)
        onRecordingChange(false)
        const durationMs = Date.now() - r.startedAt
        if (!send.current || durationMs < 500) return
        const mime = type.split(';')[0]
        const ext = mime === 'audio/mp4' ? 'm4a' : mime.split('/')[1]
        const file = new File(r.chunks, `voice-note.${ext}`, { type: mime })
        onRecorded(file, { durationMs, voiceNote: true })
      }
      recording.current = r
      recorder.start(1000)
      setElapsed(0)
      onRecordingChange(true)
    } catch (error) {
      request.cancel()
      recording.current = undefined
      if (mounted.current && capture.current === request) {
        capture.current = undefined
        onError(mediaAccessError(error, 'microphone'))
      }
    } finally {
      if (mounted.current) setPending(false)
    }
  }

  if (elapsed === undefined) {
    return (
      <button
        type="button"
        className="icon"
        onClick={() => void start()}
        disabled={disabled || pending}
        hidden={hidden}
        title={permissionGuidance('microphone')}
        aria-label="Record a voice note"
      >
        🎤
      </button>
    )
  }
  return (
    <span className="recording" role="status" aria-label="Recording a voice note">
      <span className="small">● {formatDuration(elapsed)}</span>
      <button type="button" className="link small" onClick={() => stop(false)}>
        Cancel
      </button>
      <button
        type="button"
        autoFocus
        onKeyDown={(event) => {
          // Focus can move here before the user releases the key that started recording.
          if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
        }}
        onClick={() => stop(true)}
      >
        Send voice note
      </button>
    </span>
  )
}
