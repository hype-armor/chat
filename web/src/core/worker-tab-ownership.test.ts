import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppView, CoreEvent, CoreRequest, ResponseEnvelope } from './protocol'

const mock = vi.hoisted(() => ({ start: vi.fn(), setGroupTopic: vi.fn(), attachMedia: vi.fn(), constructed: vi.fn() }))
vi.mock('./engine', () => ({
  describeError: String,
  Engine: class {
    constructor(private readonly emit: (event: CoreEvent) => void, options: unknown) { mock.constructed(options) }
    async start() {
      await mock.start()
      this.emit({ type: 'view', view: this.view() })
    }
    view(): AppView { return { phase: 'signed-out' } }
    setGroupTopic = mock.setGroupTopic
    attachMedia = mock.attachMedia
  },
}))
vi.mock('./pkg/chat_core.js', () => ({}))
vi.mock('./maps', () => ({}))

class WorkerScope extends EventTarget {
  onmessage?: (event: MessageEvent) => Promise<void>
  postMessage = vi.fn<(response: ResponseEnvelope) => void>()

  async request(request: CoreRequest) {
    await this.onmessage!(new MessageEvent('message', { data: { id: 1, request } }))
    return this.postMessage.mock.calls.at(-1)?.[0]
  }
}

async function spawn() {
  const scope = new WorkerScope()
  vi.stubGlobal('self', scope)
  await import('./worker')
  return scope
}

function pendingLock() {
  let grant!: () => Promise<never>
  const request = vi.fn((name: string, options: LockOptions, callback: (lock: Lock) => Promise<never>) =>
    new Promise<never>((resolve, reject) => {
      grant = () => {
        const lifetime = callback({ name, mode: options.mode! })
        void lifetime.then(resolve, reject)
        return lifetime
      }
    }))
  vi.stubGlobal('navigator', { locks: { request } })
  return { request, grant: () => grant() }
}

const view = { type: 'view' } as const
const mutation = { type: 'setGroupTopic', conversationId: 'group', text: 'New topic' } as const

describe('opt-in worker storage ownership', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    vi.stubEnv('VITE_EXPERIMENTAL_GROUP_TOPICS', 'true')
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.resetAllMocks()
  })

  it('waits without an Engine or commands, then starts once and handles only new requests', async () => {
    const locks = pendingLock()
    const scope = await spawn()
    expect(locks.request).toHaveBeenCalledExactlyOnceWith('chat:storage-owner', { mode: 'exclusive' }, expect.any(Function))
    expect(mock.constructed).not.toHaveBeenCalled()
    expect(await scope.request(view)).toEqual({ id: 1, body: { type: 'view', view: { phase: 'waiting-for-tab' } } })
    expect(await scope.request(mutation)).toMatchObject({ body: { type: 'error', message: 'Another Chat tab is open.' } })

    const streams = () => ({ readable: new ReadableStream({ cancel: vi.fn() }), writable: new WritableStream({ abort: vi.fn() }) })
    const chromium = streams()
    await scope.onmessage!(new MessageEvent('message', { data: { ...chromium, media: {} } }))
    scope.dispatchEvent(Object.assign(new Event('rtctransform'), { transformer: { ...streams(), options: {} } }))

    const released = vi.fn()
    void locks.grant().then(released)
    expect(await scope.request(view)).toEqual({ id: 1, body: { type: 'view', view: { phase: 'signed-out' } } })
    expect(released).not.toHaveBeenCalled()
    expect(mock.constructed).toHaveBeenCalledTimes(1)
    expect(mock.start).toHaveBeenCalledTimes(1)
    expect(mock.attachMedia).not.toHaveBeenCalled()
    expect(mock.setGroupTopic).not.toHaveBeenCalled()
    expect(await scope.request(mutation)).toEqual({ id: 1, body: { type: 'ok' } })
    expect(mock.setGroupTopic).toHaveBeenCalledExactlyOnceWith('group', 'New topic')
  })

  it.each([
    ['is missing', {}],
    ['cannot be accessed', { get locks() { throw new Error('blocked') } }],
    ['rejects', { locks: { request: () => Promise.reject(new Error('denied')) } }],
    ['does not grant a lock', { locks: { request: (_: string, __: LockOptions, grant: (lock: null) => void) => grant(null) } }],
  ])('fails closed when Web Locks %s', async (_case, navigator) => {
    vi.stubGlobal('navigator', navigator)
    const scope = await spawn()
    expect(await scope.request(view)).toMatchObject({ body: { type: 'view', view: { phase: 'startup-error', message: expect.stringContaining('Web Locks') } } })
    expect(await scope.request(mutation)).toMatchObject({ body: { type: 'error' } })
    expect(mock.constructed).not.toHaveBeenCalled()
  })

  it('reports a partial startup failure but does not release ownership', async () => {
    const locks = pendingLock()
    const scope = await spawn()
    mock.start.mockRejectedValueOnce(new Error('storage failure'))
    const released = vi.fn()
    void locks.grant().then(released)
    await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledWith({
      id: 0, event: { type: 'view', view: { phase: 'startup-error', message: 'Error: storage failure' } },
    }))
    expect(await scope.request(mutation)).toMatchObject({ body: { type: 'error' } })
    expect(released).not.toHaveBeenCalled()
    expect(mock.setGroupTopic).not.toHaveBeenCalled()
  })

  it('requires the same lifetime lock in default builds with Web Locks', async () => {
    vi.stubEnv('VITE_EXPERIMENTAL_GROUP_TOPICS', 'false')
    const locks = pendingLock()
    const scope = await spawn()
    expect(await scope.request(view)).toEqual({ id: 1, body: { type: 'view', view: { phase: 'waiting-for-tab' } } })
    expect(locks.request).toHaveBeenCalledOnce()
    expect(mock.constructed).not.toHaveBeenCalled()
    void locks.grant()
    expect(await scope.request(view)).toEqual({ id: 1, body: { type: 'view', view: { phase: 'signed-out' } } })
    expect(mock.constructed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ exclusiveStorage: true }))
  })

  it('allows existing default chat to start without Web Locks but cannot enable rejoin', async () => {
    vi.stubEnv('VITE_EXPERIMENTAL_GROUP_TOPICS', 'false')
    vi.stubGlobal('navigator', {})
    const scope = await spawn()
    expect(await scope.request(view)).toEqual({ id: 1, body: { type: 'view', view: { phase: 'signed-out' } } })
    expect(mock.constructed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ exclusiveStorage: false }))
  })
})
