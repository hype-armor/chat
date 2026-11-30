import { describe, expect, it } from 'vitest'
import { CoreClient, type WorkerLike } from './client'
import type { CoreEvent, RequestEnvelope, ResponseEnvelope } from './protocol'

class FakeWorker implements WorkerLike {
  sent: RequestEnvelope[] = []
  private listener?: (event: MessageEvent<ResponseEnvelope>) => void
  postMessage(message: unknown) {
    this.sent.push(message as RequestEnvelope)
  }
  private failureListeners = new Map<string, () => void>()
  addEventListener(type: 'message', listener: (event: MessageEvent<ResponseEnvelope>) => void): void
  addEventListener(type: 'error' | 'messageerror', listener: () => void): void
  addEventListener(type: string, listener: ((event: MessageEvent<ResponseEnvelope>) => void) | (() => void)) {
    if (type === 'message') this.listener = listener as (event: MessageEvent<ResponseEnvelope>) => void
    else this.failureListeners.set(type, listener as () => void)
  }
  fail(type: 'error' | 'messageerror') {
    this.failureListeners.get(type)?.()
  }
  reply(data: ResponseEnvelope) {
    this.listener?.({ data } as MessageEvent<ResponseEnvelope>)
  }
}

describe('CoreClient', () => {
  it.each(['error', 'messageerror'] as const)('settles pending requests on worker %s without replay', async (type) => {
    const worker = new FakeWorker()
    const client = new CoreClient(worker)
    const events: CoreEvent[] = []
    client.subscribe((event) => events.push(event))
    const startup = client.view()
    const mutation = client.sendText('conversation', 'hello')
    const startupResult = expect(startup).rejects.toThrow('outcome of any pending action may be unknown')
    const mutationResult = expect(mutation).rejects.toThrow('Reload the page')
    worker.fail(type)
    await Promise.all([startupResult, mutationResult])
    expect((client as unknown as { pending: Map<number, unknown> }).pending.size).toBe(0)
    expect(events).toMatchObject([{ type: 'view', view: { phase: 'startup-error' } }])
    worker.reply({ id: worker.sent[0].id, body: { type: 'view', view: { phase: 'loading' } } })
    await expect(client.status()).rejects.toThrow('Reload the page')
    expect(worker.sent).toHaveLength(2)
    expect(events).toHaveLength(1)
    const late: CoreEvent[] = []
    client.subscribe((event) => late.push(event))
    expect(late).toMatchObject([{ type: 'view', view: { phase: 'startup-error' } }])
  })

  it('releases a request when postMessage throws', async () => {
    const worker = new FakeWorker()
    worker.postMessage = () => { throw new Error('Cannot clone request') }
    const client = new CoreClient(worker)
    await expect(client.status()).rejects.toThrow('Cannot clone request')
    expect((client as unknown as { pending: Map<number, unknown> }).pending.size).toBe(0)
  })

  it.each(['error', 'messageerror'] as const)('reports worker %s with a lost reply after startup', async (type) => {
    const worker = new FakeWorker()
    const client = new CoreClient(worker)
    const initial = client.view()
    worker.reply({ id: worker.sent[0].id, body: { type: 'view', view: { phase: 'signed-out' } } })
    await expect(initial).resolves.toEqual({ phase: 'signed-out' })
    const events: CoreEvent[] = []
    client.subscribe((event) => events.push(event))
    const pending = client.sendText('conversation', 'message')
    const result = expect(pending).rejects.toThrow('outcome of any pending action may be unknown')
    worker.fail(type)
    await result
    expect((client as unknown as { pending: Map<number, unknown> }).pending.size).toBe(0)
    expect(worker.sent).toHaveLength(2)
    expect(events).toMatchObject([{ type: 'view', view: { phase: 'startup-error' } }])
  })

  it('routes restricted channel creation and invitation through the worker', async () => {
    const worker = new FakeWorker()
    const client = new CoreClient(worker)
    const creation = client.createRestrictedChannel('parent', 'Private plans', ['alex.27'])
    expect(worker.sent[0].request).toEqual({ type: 'createRestrictedChannel', parentId: 'parent', name: 'Private plans', usernames: ['alex.27'] })
    worker.reply({ id: worker.sent[0].id, body: { type: 'conversation', conversationId: 'child' } })
    await expect(creation).resolves.toBe('child')
    const invitation = client.inviteToRestrictedChannel('child', ['sam.04'])
    expect(worker.sent[1].request).toEqual({ type: 'inviteToRestrictedChannel', channelId: 'child', usernames: ['sam.04'] })
    worker.reply({ id: worker.sent[1].id, body: { type: 'ok' } })
    await expect(invitation).resolves.toBeUndefined()
    const rejected = client.inviteToRestrictedChannel('child', ['outsider.99'])
    worker.reply({ id: worker.sent[2].id, body: { type: 'error', message: 'Parent membership required' } })
    await expect(rejected).rejects.toThrow('Parent membership required')
  })

  it('matches responses to requests by id, in any order', async () => {
    const worker = new FakeWorker()
    const client = new CoreClient(worker)
    const status = client.status()
    const bench = client.bench(50)
    const [statusReq, benchReq] = worker.sent

    worker.reply({ id: benchReq.id, body: { type: 'bench', result: { members: 50, setupMs: 1, commitMs: 2, commitBytes: 3 } } })
    worker.reply({ id: statusReq.id, body: { type: 'status', status: { version: '0.1.0', selfTest: true } } })

    await expect(status).resolves.toEqual({ version: '0.1.0', selfTest: true })
    await expect(bench).resolves.toMatchObject({ members: 50 })
  })

  it('uses reference-only reply requests and boolean-only typing requests', async () => {
    const worker = new FakeWorker()
    const client = new CoreClient(worker)
    const sending = client.sendText('conversation', 'Reply body', '11'.repeat(16))
    const typing = client.setTyping('conversation', true)
    const disabling = client.setTypingIndicators(false)
    expect(worker.sent.map((e) => e.request)).toEqual([
      { type: 'sendText', conversationId: 'conversation', text: 'Reply body', replyTo: '11'.repeat(16) },
      { type: 'setTyping', conversationId: 'conversation', active: true },
      { type: 'setTypingIndicators', on: false },
    ])
    for (const { id, request } of worker.sent) worker.reply({ id, body: { type: request.type === 'sendText' ? 'textSent' : 'ok' } })
    await Promise.all([sending, typing, disabling])
    const initial = client.typing('conversation')
    const typists = [{ account: 'authenticated-account', name: 'Alex' }]
    worker.reply({ id: worker.sent.at(-1)!.id, body: { type: 'typing', typists } })
    await expect(initial).resolves.toEqual(typists)
    const seen: CoreEvent[] = []
    client.subscribe((event) => seen.push(event))
    worker.reply({ id: 0, event: { type: 'typing', conversationId: 'conversation', typists } })
    expect(seen).toEqual([{ type: 'typing', conversationId: 'conversation', typists }])
  })

  it('carries local draft revisions and returns save conflicts and send consumption', async () => {
    const worker = new FakeWorker()
    const client = new CoreClient(worker)
    const loading = client.getDraft('first')
    const saving = client.saveDraft('first', '  exact whitespace\n', 7)
    const sending = client.sendText('first', 'exact whitespace', undefined, 8)
    expect(worker.sent.map(({ request }) => request)).toEqual([
      { type: 'getDraft', conversationId: 'first' },
      { type: 'saveDraft', conversationId: 'first', text: '  exact whitespace\n', expectedRevision: 7 },
      { type: 'sendText', conversationId: 'first', text: 'exact whitespace', replyTo: undefined, draftRevision: 8 },
    ])
    worker.reply({ id: worker.sent[0].id, body: { type: 'draft', draft: { text: 'old', revision: 7 } } })
    worker.reply({ id: worker.sent[1].id, body: { type: 'draftSaved', applied: false, draft: { text: 'other', revision: 8 } } })
    worker.reply({ id: worker.sent[2].id, body: { type: 'textSent', draft: { text: '', revision: 9 }, consumedRevision: 9 } })
    await expect(loading).resolves.toEqual({ text: 'old', revision: 7 })
    await expect(saving).resolves.toEqual({ applied: false, draft: { text: 'other', revision: 8 } })
    await expect(sending).resolves.toEqual({ draft: { text: '', revision: 9 }, consumedRevision: 9 })
    const events: CoreEvent[] = []
    client.subscribe((event) => events.push(event))
    worker.reply({ id: 0, event: { type: 'draft', conversationId: 'first', draft: { text: '', revision: 9 } } })
    expect(events).toEqual([{ type: 'draft', conversationId: 'first', draft: { text: '', revision: 9 } }])
  })

  it('carries a caption revision without changing the existing media argument', async () => {
    const worker = new FakeWorker()
    const client = new CoreClient(worker)
    const file = new File(['body'], 'note.txt')
    const sending = client.sendFile('conversation', file, 'caption', { durationMs: 1000 }, 3)
    expect(worker.sent[0].request).toEqual({ type: 'sendFile', conversationId: 'conversation', file, caption: 'caption', media: { durationMs: 1000 }, draftRevision: 3 })
    worker.reply({ id: worker.sent[0].id, body: { type: 'fileSent', draft: { text: '', revision: 4 }, consumedRevision: 4 } })
    await expect(sending).resolves.toEqual({ draft: { text: '', revision: 4 }, consumedRevision: 4 })
    const legacy = client.sendFile('conversation', file, '')
    worker.reply({ id: worker.sent[1].id, body: { type: 'fileSent' } })
    await expect(legacy).resolves.toEqual({})
  })

  it.each(['text', 'file'] as const)('does not infer consumption from an empty %s response snapshot', async (kind) => {
    const worker = new FakeWorker()
    const client = new CoreClient(worker)
    const sending = kind === 'text'
      ? client.sendText('conversation', 'caption', undefined, 1)
      : client.sendFile('conversation', new File(['body'], 'note.txt'), 'caption', undefined, 1)
    worker.reply({ id: worker.sent[0].id, body: { type: kind === 'text' ? 'textSent' : 'fileSent', draft: { text: '', revision: 2 } } })
    await expect(sending).resolves.toEqual({ draft: { text: '', revision: 2 } })
  })

  it('requests storage usage through the worker and supports unlimited quotas', async () => {
    const worker = new FakeWorker()
    const client = new CoreClient(worker)
    const loading = client.storageUsage()
    expect(worker.sent[0].request).toEqual({ type: 'storageUsage' })
    const usage = { usedBytes: 12, reservedBytes: 3, limitBytes: null }
    worker.reply({ id: worker.sent[0].id, body: { type: 'storageUsage', usage } })
    await expect(loading).resolves.toEqual(usage)
    const failing = client.storageUsage()
    worker.reply({ id: worker.sent[1].id, body: { type: 'error', message: 'Storage unavailable' } })
    await expect(failing).rejects.toThrow('Storage unavailable')
  })

  it('rejects with the worker error message', async () => {
    const worker = new FakeWorker()
    const client = new CoreClient(worker)
    const status = client.status()
    worker.reply({ id: worker.sent[0].id, body: { type: 'error', message: 'boom' } })
    await expect(status).rejects.toThrow('boom')
  })

  it('delivers pushed events to subscribers', () => {
    const worker = new FakeWorker()
    const client = new CoreClient(worker)
    const seen: CoreEvent[] = []
    const unsubscribe = client.subscribe((e) => seen.push(e))
    worker.reply({ id: 0, event: { type: 'messages', conversationId: 'abc' } })
    unsubscribe()
    worker.reply({ id: 0, event: { type: 'messages', conversationId: 'def' } })
    expect(seen).toEqual([{ type: 'messages', conversationId: 'abc' }])
  })
})
