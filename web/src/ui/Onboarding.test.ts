import { describe, expect, it } from 'vitest'
import { SIGNUP_USERNAME_PATTERN, signUpUsername, suggestUsername } from './Onboarding'

describe('suggestUsername', () => {
  it('turns a display name into name.NN', () => {
    expect(suggestUsername('Alex Smith')).toMatch(/^alexsmith\.\d{2}$/)
    expect(suggestUsername('Zoë')).toMatch(/^zoe\.\d{2}$/)
    expect(suggestUsername('42 Ann')).toMatch(/^ann\.\d{2}$/)
  })
  it('suggests nothing when too little is left', () => {
    expect(suggestUsername('Al')).toBe('')
    expect(suggestUsername('李')).toBe('')
  })
})

describe('SIGNUP_USERNAME_PATTERN', () => {
  // HTML matches the whole value. Take the full match, because $ alone can match before a final newline.
  const matches = (value: string) => {
    const match = new RegExp(`^(?:${SIGNUP_USERNAME_PATTERN})$`, 'u').exec(value)
    return match?.[0] === value
  }

  it('accepts a valid name with or without spaces at its ends', () => {
    for (const value of ['rover.42', '  rover.42  ', '\u00a0rover.42\u00a0', '\trover.42\t']) {
      expect(matches(value), JSON.stringify(value)).toBe(true)
    }
  })

  it('still rejects a space inside the name', () => {
    expect(matches('rov er.42')).toBe(false)
    expect(matches('rover.42 x')).toBe(false)
  })

  it('keeps every other format rule', () => {
    for (const value of ['', '   ', 'rover42', '.rover.42', 'rover.4', 'rover.42000', `${'R'.repeat(21)}.42`, '1rover.42']) {
      expect(matches(value), JSON.stringify(value)).toBe(false)
    }
    // Outer whitespace of any kind is allowed at the ends, but never inside the name.
    expect(matches('rover\n.42')).toBe(false)
    expect(matches('rover.42\nrover.42')).toBe(false)
  })
})

describe('signUpUsername', () => {
  it('sends the trimmed username to the worker', () => {
    expect(signUpUsername('  rover.42  ')).toBe('rover.42')
    expect(signUpUsername('\u00a0rover.42\u00a0')).toBe('rover.42')
    expect(signUpUsername('rover.42')).toBe('rover.42')
    // The format check still rejects this value; the trim does not hide the inner space.
    expect(signUpUsername(' rov er.42 ')).toBe('rov er.42')
  })
})
