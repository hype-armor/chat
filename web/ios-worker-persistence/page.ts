type PersistenceRequest = { phase: 'seed' | 'verify'; run: string }
const result = document.querySelector('#result')!
const request = (window as Window & { chatWorkerPersistence?: PersistenceRequest }).chatWorkerPersistence

if (location.href !== 'capacitor://localhost/worker-persistence/index.html' || !request) {
  result.textContent = 'Worker persistence: FAIL configuration'
} else {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
  const timer = window.setTimeout(() => finish('Worker persistence: FAIL timeout'), 30_000)
  function finish(label: string) {
    window.clearTimeout(timer)
    worker.terminate()
    result.textContent = label
  }
  worker.onerror = () => finish('Worker persistence: FAIL worker load')
  worker.onmessage = ({ data }: MessageEvent<string>) => finish(data)
  worker.postMessage(request)
}
