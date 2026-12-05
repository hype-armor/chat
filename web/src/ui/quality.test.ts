import { describe, expect, it } from 'vitest'
import { measure, poorConnectionWarning, rate } from './quality'

describe('call quality', () => {
  it('rates loss and latency', () => {
    expect(rate(undefined, undefined)).toBe('good')
    expect(rate(0.02, 120)).toBe('good')
    expect(rate(0.15, 50)).toBe('poor')
    expect(rate(0, 900)).toBe('poor')
  })

  it('reads the reports browsers give', () => {
    const report = new Map<string, Record<string, unknown>>([
      ['a', { type: 'remote-inbound-rtp', fractionLost: 0.1 }],
      ['b', { type: 'remote-inbound-rtp', fractionLost: 0.02 }],
      ['c', { type: 'candidate-pair', nominated: true, currentRoundTripTime: 0.25 }],
      ['d', { type: 'candidate-pair', nominated: false, currentRoundTripTime: 3 }],
    ]) as unknown as RTCStatsReport
    expect(measure(report)).toEqual({ loss: 0.1, rttMs: 250 })
  })
})

describe('poor connection warning', () => {
  it('claims less video only while video is being sent', () => {
    // Call.tsx passes call.video && !call.cameraOff, so a voice call and a video
    // call with the camera off both read the plain warning.
    expect(poorConnectionWarning(true)).toBe('Poor connection: sending less video')
    expect(poorConnectionWarning(false)).toBe('Poor connection')
    expect(poorConnectionWarning(false)).not.toContain('video')
  })
})
