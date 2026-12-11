import { describe, expect, it } from 'vitest'
import { formatDeviceDate } from './Devices'

describe('formatDeviceDate', () => {
  it('shows the server calendar date in the reader locale', () => {
    // Built from local parts, so a UTC parse would shift the day west of UTC.
    expect(formatDeviceDate('2026-12-02')).toBe(new Date(2026, 11, 2).toLocaleDateString())
    expect(formatDeviceDate('2026-01-01')).toBe(new Date(2026, 0, 1).toLocaleDateString())
  })

  it('leaves text that is not a calendar date unchanged', () => {
    expect(formatDeviceDate('')).toBe('')
    expect(formatDeviceDate('2026-1-1')).toBe('2026-1-1')
    expect(formatDeviceDate('yesterday')).toBe('yesterday')
    // The Date constructor would normalize these into another month or year.
    expect(formatDeviceDate('2026-02-30')).toBe('2026-02-30')
    expect(formatDeviceDate('2026-13-01')).toBe('2026-13-01')
  })

  it('keeps a year below 100 as written', () => {
    const yearOne = new Date(0)
    yearOne.setFullYear(1, 0, 1)
    yearOne.setHours(0, 0, 0, 0)
    expect(formatDeviceDate('0001-01-01')).toBe(yearOne.toLocaleDateString())
    // The Date constructor alone would read 1901 here, which is the trap this avoids.
    expect(new Date(1, 0, 1).getFullYear()).toBe(1901)
  })
})
