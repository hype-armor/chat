import type { Operation, Reply, WorkerMessage } from './protocol'

const status = document.querySelector('#composition-status')!
const relay = (window as unknown as {
  webkit?: { messageHandlers?: { chatSyntheticComposition?: { postMessage: (request: Operation) => Promise<Reply> } } }
}).webkit?.messageHandlers?.chatSyntheticComposition

if (location.href !== 'capacitor://localhost/compose/index.html' || !relay) {
  status.textContent = 'COMPOSITION: denied'
} else {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
  const timer = window.setTimeout(() => finish('COMPOSITION: timeout'), 45_000)
  let nextId = 1
  let inFlight = false
  function finish(value: string) {
    window.clearTimeout(timer)
    status.textContent = value
    worker.terminate()
  }
  worker.onerror = () => finish('COMPOSITION: worker error')
  worker.onmessage = async ({ data }: MessageEvent<WorkerMessage>) => {
    if ('status' in data) {
      if (data.status !== 'COMPOSITION: PASS missing key; no replacement or fallback') {
        finish(data.status)
        return
      }
      worker.terminate()
      // The native navigation delegate must deny this navigation and revoke the old document.
      location.assign('/compose/index.html?stale=1')
      try {
        for (let attempt = 0; attempt < 20; attempt++) {
          await new Promise(resolve => window.setTimeout(resolve, 50))
          const reply = await relay.postMessage({ op: 'phase' })
          if (!reply.ok && reply.code === 'caller') {
            finish(`${data.status}; stale document denied`)
            return
          }
        }
      } catch { /* Fail closed below. */ }
      finish('COMPOSITION: fail stale document')
      return
    }
    if (inFlight || data.id !== nextId++ || !['phase', 'seal', 'open'].includes(data.request.op)) {
      finish('COMPOSITION: invalid relay request')
      return
    }
    inFlight = true
    let reply: Reply
    try { reply = await relay.postMessage(data.request) } catch { reply = { ok: false, code: 'relay' } }
    inFlight = false
    worker.postMessage({ id: data.id, reply })
  }
}
