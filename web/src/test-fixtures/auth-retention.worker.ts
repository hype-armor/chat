// Synthetic worker fixture. Its WebSocket never leaves this worker.
import init, { PendingClient } from '../core/pkg/chat_core.js'
import { Engine } from '../core/engine'
import { makeIdentity } from '../core/ids'
import { SecureStore } from '../core/storage'

const account = '11'.repeat(16), device = '22'.repeat(16), conversation = '33'.repeat(16)
const messageId = '44'.repeat(16)

class Socket {
  static OPEN = 1
  static instances: Socket[] = []
  readyState = Socket.OPEN
  binaryType = ''
  onopen?: () => void
  onmessage?: (event: { data: ArrayBuffer }) => void
  onclose?: () => void
  sent = 0
  constructor(_url: URL) { Socket.instances.push(this) }
  send() { this.sent++ }
  close() { this.readyState = 3; this.onclose?.() }
  frame(bytes: number[]) { this.onmessage?.({ data: new Uint8Array(bytes).buffer }) }
}

self.onmessage = async ({ data }: MessageEvent<{ mode: 'seed' | 'restart' }>) => {
  try {
    await init()
    globalThis.WebSocket = Socket as unknown as typeof WebSocket
    let restCalls = 0
    globalThis.fetch = async () => { restCalls++; throw new Error('Fixture forbids REST traffic') }
    const store = await SecureStore.open()
    if (data.mode === 'seed') {
      const seed = new Engine(() => {})
      seed['state'].conversations[conversation] = { id: conversation, peers: [], lastAt: 1 }
      const core = new PendingClient().intoClient(makeIdentity(account, device))
      await store.putJson('account', { accountId: account, deviceId: device, username: 'synthetic.01', displayName: 'Synthetic', token: 'fixture-token' })
      await store.putBytes('core', core.snapshot())
      await store.putJson('app', seed['state'])
      await store.putJson(`messages:${conversation}`, [{ id: messageId, from: 'me', text: 'Synthetic retained history', sentAt: 1, status: 'sent' }])
      await store.putFile(messageId, new Blob(['synthetic sealed attachment']))
      await store.putKey('backup', await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']))
    }
    const engine = new Engine(() => {})
    engine['syncUsername'] = () => {}
    engine['replenishKeyPackages'] = async () => {}
    engine['scheduleSync'] = () => {}
    await engine.start()
    const socket = Socket.instances[0]
    socket.onopen?.()
    if (data.mode === 'seed') {
      socket.frame([0x08, engine['nextRequestId'], 0x2a, 3, 8, 0x91, 3])
      try { await engine.devices() } catch { /* Rejected locally. */ }
    } else {
      socket.frame([0x08, engine['nextRequestId'], 0x32, 0])
      await engine['lock']
    }
    const messages = await engine.messages(conversation)
    const savedAccount = await store.getJson<{ token: string }>('account')
    const snapshot = await store.getBytes('core')
    const file = await store.getFile(messageId)
    self.postMessage({
      phase: engine.view().phase,
      connection: engine['connection'],
      history: messages.map((message) => message.text),
      tokenRetained: savedAccount?.token === 'fixture-token',
      snapshotRetained: !!snapshot?.length,
      backupKeyRetained: !!(await store.getKey('backup')),
      file: await file?.text(),
      socketClosed: socket.readyState === 3,
      sent: socket.sent,
      restCalls,
    })
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) })
  }
}
