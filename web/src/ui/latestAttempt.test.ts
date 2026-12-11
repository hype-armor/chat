import { describe, expect, it } from 'vitest'
import { createLatestAttempt, runLatestAttempt, type LinkActionOutcome } from './latestAttempt'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const copied: LinkActionOutcome = { status: 'Link copied', error: '' }
const refused = (message: string): LinkActionOutcome => ({ status: '', error: message })

/** Records every reported outcome and checks that each one is a single line. */
function recorder() {
  const shown: LinkActionOutcome[] = []
  return {
    shown,
    report: (outcome: LinkActionOutcome) => {
      // A status and an error never appear together.
      expect(outcome.status === '' || outcome.error === '').toBe(true)
      shown.push(outcome)
    },
  }
}

describe('latest attempt guard', () => {
  it('makes each earlier attempt stale', () => {
    const guard = createLatestAttempt()
    const first = guard.begin()
    expect(guard.isLatest(first)).toBe(true)
    const second = guard.begin()
    expect(guard.isLatest(first)).toBe(false)
    expect(guard.isLatest(second)).toBe(true)
  })

  it('keeps separate guards apart', () => {
    const one = createLatestAttempt()
    const other = createLatestAttempt()
    const attempt = one.begin()
    other.begin()
    expect(one.isLatest(attempt)).toBe(true)
  })
})

describe('runLatestAttempt', () => {
  it('reports only the newest success when an earlier write is refused afterwards', async () => {
    const guard = createLatestAttempt()
    const sink = recorder()
    const first = deferred<LinkActionOutcome>()
    const second = deferred<LinkActionOutcome>()
    const older = runLatestAttempt(guard, () => first.promise, sink.report)
    const newer = runLatestAttempt(guard, () => second.promise, sink.report)

    second.resolve(copied)
    await newer
    first.reject(new Error('Clipboard refused by fixture'))
    await older

    expect(sink.shown).toEqual([copied])
  })

  it('reports only the newest refusal when an earlier write succeeds afterwards', async () => {
    const guard = createLatestAttempt()
    const sink = recorder()
    const first = deferred<LinkActionOutcome>()
    const second = deferred<LinkActionOutcome>()
    const older = runLatestAttempt(guard, () => first.promise, sink.report)
    const newer = runLatestAttempt(guard, () => second.promise, sink.report)

    second.reject(new Error('Clipboard refused by fixture'))
    await newer
    first.resolve(copied)
    await older

    expect(sink.shown).toEqual([refused('Clipboard refused by fixture')])
  })

  it('reports the current refusal and lets a retry succeed', async () => {
    const guard = createLatestAttempt()
    const sink = recorder()
    await runLatestAttempt(guard, async () => { throw new Error('Clipboard refused by fixture') }, sink.report)
    await runLatestAttempt(guard, async () => copied, sink.report)

    expect(sink.shown).toEqual([refused('Clipboard refused by fixture'), copied])
  })

  it('reports nothing for a cancelled share', async () => {
    const guard = createLatestAttempt()
    const sink = recorder()
    await runLatestAttempt(guard, async () => { throw new DOMException('Cancelled', 'AbortError') }, sink.report)

    expect(sink.shown).toEqual([])
  })

  it('reports a missing clipboard instead of a silent failure', async () => {
    const guard = createLatestAttempt()
    const sink = recorder()
    await runLatestAttempt(guard, async () => { throw new Error('Clipboard is unavailable. Select the link to copy it.') }, sink.report)

    expect(sink.shown).toEqual([refused('Clipboard is unavailable. Select the link to copy it.')])
  })
})
