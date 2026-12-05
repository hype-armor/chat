import { describe, expect, it } from 'vitest'
import type { ChatMessage, ConversationSummary } from '../core/protocol'
import { contactChoices, dayLabel, messageDateTime, messageLayout, msUntilNextMidnight, parseUsernames } from './Chat'

describe('contactChoices', () => {
  const direct = (peer: string, overrides: Partial<ConversationSummary> = {}): ConversationSummary => ({
    id: peer, peer, title: 'Contact', isGroup: false, amAdmin: false, status: 'active',
    memberCount: 2, request: false, unread: 0, lastAt: 0, ...overrides,
  })

  it('lists each accepted active unblocked direct contact once', () => {
    expect(contactChoices([
      direct('a'), direct('a'), direct('b', { request: true }), direct('c', { blocked: true }),
      direct('d', { status: 'left' }), direct('e', { isGroup: true }), direct('f', { title: 'Another' }),
    ])).toEqual([{ account: 'f', name: 'Another' }, { account: 'a', name: 'Contact' }])
  })
})

const now = new Date(2026, 9, 30, 12).getTime()
const message = (from: string, sentAt = now, kind?: 'notice'): ChatMessage => ({
  id: `${from}-${sentAt}`,
  from,
  sentAt,
  kind,
  text: 'Hello',
  status: from === 'me' ? 'sent' : 'received',
})

describe('dayLabel', () => {
  it('labels local calendar days, not elapsed 24-hour periods', () => {
    const midnight = new Date(2026, 9, 30, 0, 1).getTime()
    expect(dayLabel(midnight, now)).toBe('Today')
    expect(dayLabel(new Date(2026, 9, 29, 23, 59).getTime(), midnight)).toBe('Yesterday')
    const older = new Date(2025, 11, 31, 12)
    expect(dayLabel(older.getTime(), now)).toBe(
      older.toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }),
    )
  })

  describe('messageDateTime', () => {
    it('provides a machine-readable timestamp', () => {
      expect(messageDateTime(now)).toBe(new Date(now).toISOString())
    })

    it('does not throw for timestamps outside the JavaScript Date range', () => {
      for (const at of [Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, NaN, Infinity]) {
        expect(messageDateTime(at)).toBeUndefined()
      }
    })
  })

  it('handles month and year boundaries', () => {
    expect(dayLabel(new Date(2025, 11, 31, 23).getTime(), new Date(2026, 0, 1, 1).getTime())).toBe('Yesterday')
    expect(dayLabel(new Date(2026, 8, 30, 23).getTime(), new Date(2026, 9, 1, 1).getTime())).toBe('Yesterday')
  })
})

describe('messageLayout', () => {
  it('handles empty and single-message histories', () => {
    expect(messageLayout([], now)).toEqual([])
    const m = message('me')
    expect(messageLayout([m], now)).toEqual([{ message: m, day: 'Today', first: true, last: true }])
  })

  it('joins consecutive messages up to three minutes apart, including equal timestamps', () => {
    const layout = messageLayout([
      message('me'), message('me'), message('me', now + 180_000), message('me', now + 360_001),
    ], now)
    expect(layout.map(({ first, last, day }) => ({ first, last, day }))).toEqual([
      { first: true, last: false, day: 'Today' },
      { first: false, last: false, day: undefined },
      { first: false, last: true, day: undefined },
      { first: true, last: true, day: undefined },
    ])
  })

  it('breaks runs for sender changes, notices, and backwards timestamps', () => {
    const layout = messageLayout([
      message('alice'), message('bob'), message('bob', now, 'notice'), message('bob'), message('bob', now - 1),
    ], now)
    expect(layout.every(({ first, last }) => first && last)).toBe(true)
    expect(layout.filter(({ day }) => day)).toHaveLength(1)
  })

  it('separates local days even for the same sender within three minutes', () => {
    const layout = messageLayout([
      message('alice', new Date(2026, 9, 29, 23, 59).getTime()),
      message('alice', new Date(2026, 9, 30, 0, 1).getTime()),
      message('alice', new Date(2026, 9, 30, 0, 2).getTime()),
    ], now)
    expect(layout.map(({ day }) => day)).toEqual(['Yesterday', 'Today', undefined])
    expect(layout.map(({ first, last }) => [first, last])).toEqual([[true, true], [true, false], [false, true]])
  })

  it('includes notices in day boundaries without treating them as bubbles', () => {
    const layout = messageLayout([message('', now, 'notice'), message('alice')], now)
    expect(layout.map(({ day }) => day)).toEqual(['Today', undefined])
    expect(layout.every(({ first, last }) => first && last)).toBe(true)
  })
})

describe('parseUsernames', () => {
  it('accepts commas, spaces and new lines', () => {
    expect(parseUsernames('alex.27, sam.04\nkim.10 ;')).toEqual([
      'alex.27',
      'sam.04',
      'kim.10',
    ])
    expect(parseUsernames('  ')).toEqual([])
  })
})

describe('msUntilNextMidnight', () => {
  // An independent way to the next local midnight: tomorrow, then 00:00.
  const nextMidnight = (now: Date) => {
    const day = new Date(now)
    day.setDate(day.getDate() + 1)
    day.setHours(0, 0, 0, 0)
    return day
  }

  it('returns the delay to the next local midnight without changing its input', () => {
    const samples = [
      new Date(2026, 0, 3, 12),
      new Date(2026, 0, 3, 0, 0, 0),
      new Date(2026, 6, 31, 23, 59, 59),
      new Date(2026, 11, 31, 23, 0, 0),
    ]
    for (const now of samples) {
      const before = now.getTime()
      const at = new Date(now.getTime() + msUntilNextMidnight(now))
      expect(at.getTime()).toBe(nextMidnight(now).getTime())
      expect(now.getTime()).toBe(before)
    }
  })

  // The next local day this year that is not 24 hours long, when this zone has one.
  const shortOrLongDay = (() => {
    for (let month = 0; month < 12; month++) {
      for (let date = 1; date <= 28; date++) {
        const noon = new Date(2026, month, date, 12)
        const nextNoon = new Date(2026, month, date + 1, 12)
        if (nextNoon.getTime() - noon.getTime() !== 24 * 3_600_000) return noon
      }
    }
    return undefined
  })()

  it.runIf(shortOrLongDay)('lands on the local calendar day across a clock change', () => {
    const day = shortOrLongDay!
    const at = new Date(day.getTime() + msUntilNextMidnight(day))
    expect(at.getHours()).toBe(0)
    expect(at.getDate()).toBe(nextMidnight(day).getDate())
  })

  it('waits at least one second on the last instant of the day', () => {
    expect(msUntilNextMidnight(new Date(2026, 0, 3, 23, 59, 59, 500))).toBe(1000)
  })
})
