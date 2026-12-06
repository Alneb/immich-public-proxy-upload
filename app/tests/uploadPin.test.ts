import { afterEach, describe, expect, it, vi } from 'vitest'
import crypto from 'crypto'
import { Request } from 'express-serve-static-core'
import { grantPinUnlock, hasPinUnlock, pinMatches, pinRequired, verifyPin } from '../src/upload/pin'
import { loadConfig } from '../src/config/loader'

/*
  The optional upload PIN.

  A PIN is the weakest secret in the system - a human retypes it, so it is
  short - which is why these tests care most about the lockout and about the
  hashed storage forms.
*/

function withPin (pin: string, extra: object = {}) {
  process.env.CONFIG = JSON.stringify({ ipp: { upload: { pin, ...extra } } })
  loadConfig()
}

/** A stand-in for the cookie-session object Express attaches. */
function session (): Request {
  return { session: {} } as unknown as Request
}

afterEach(() => {
  delete process.env.CONFIG
  loadConfig()
  vi.restoreAllMocks()
})

describe('pinRequired', () => {
  it('is false when no PIN is configured', () => {
    withPin('')
    expect(pinRequired()).toBe(false)
  })

  it('is true once a PIN is set', () => {
    withPin('1234')
    expect(pinRequired()).toBe(true)
  })
})

describe('pinMatches - storage forms', () => {
  it('matches a plaintext PIN', () => {
    withPin('hunter2')
    expect(pinMatches('hunter2')).toBe(true)
    expect(pinMatches('hunter3')).toBe(false)
  })

  it('matches a sha256 digest', () => {
    const digest = crypto.createHash('sha256').update('letmein').digest('hex')
    withPin('sha256:' + digest)
    expect(pinMatches('letmein')).toBe(true)
    expect(pinMatches('letmeout')).toBe(false)
  })

  it('matches a scrypt digest', () => {
    const salt = crypto.randomBytes(16)
    const hash = crypto.scryptSync('correct horse', salt, 32)
    withPin(`scrypt:${salt.toString('hex')}:${hash.toString('hex')}`)
    expect(pinMatches('correct horse')).toBe(true)
    expect(pinMatches('wrong horse')).toBe(false)
  })

  it('refuses everything when no PIN is configured', () => {
    // Never let an empty configured PIN mean "any PIN works", or "" itself
    // would be a valid credential.
    withPin('')
    expect(pinMatches('')).toBe(false)
    expect(pinMatches('anything')).toBe(false)
  })

  it('refuses a malformed hashed value rather than falling back to plaintext', () => {
    withPin('sha256:not-hex')
    expect(pinMatches('not-hex')).toBe(false)
    withPin('scrypt:incomplete')
    expect(pinMatches('incomplete')).toBe(false)
  })

  it('is length-independent - a wrong PIN of any length just returns false', () => {
    // Both sides are hashed to a fixed width before comparison, so
    // timingSafeEqual never sees mismatched lengths (which would throw, and
    // catching that throw would itself leak the length).
    withPin('1234')
    expect(() => pinMatches('')).not.toThrow()
    expect(() => pinMatches('x'.repeat(10000))).not.toThrow()
    expect(pinMatches('x'.repeat(10000))).toBe(false)
  })
})

describe('verifyPin - lockout', () => {
  it('accepts the right PIN', () => {
    withPin('9999')
    expect(verifyPin('10.0.0.1', '9999').ok).toBe(true)
  })

  it('locks out after too many wrong attempts', () => {
    withPin('9999', { pinRateLimit: { maxAttemptsPerIp: 3, windowSec: 900 } })
    const ip = '10.0.0.2'
    verifyPin(ip, 'a')
    verifyPin(ip, 'b')
    verifyPin(ip, 'c')
    const locked = verifyPin(ip, '9999')
    // Even the CORRECT PIN is refused once the budget is spent - otherwise the
    // lockout would be a free oracle for "was that guess right".
    expect(locked.ok).toBe(false)
    expect(locked.lockedOut).toBe(true)
    expect(locked.retryAfter).toBeGreaterThan(0)
  })

  it('locks out per IP, not globally', () => {
    withPin('9999', { pinRateLimit: { maxAttemptsPerIp: 2, windowSec: 900 } })
    verifyPin('10.0.0.3', 'x')
    verifyPin('10.0.0.3', 'x')
    expect(verifyPin('10.0.0.3', '9999').lockedOut).toBe(true)
    expect(verifyPin('10.0.0.4', '9999').ok).toBe(true)
  })

  it('a correct PIN clears the failure budget', () => {
    withPin('9999', { pinRateLimit: { maxAttemptsPerIp: 5, windowSec: 900 } })
    const ip = '10.0.0.5'
    verifyPin(ip, 'wrong')
    verifyPin(ip, 'wrong')
    expect(verifyPin(ip, '9999').ok).toBe(true)
    // One typo should not count against the visitor for the rest of the window.
    for (let i = 0; i < 4; i++) verifyPin(ip, 'wrong')
    expect(verifyPin(ip, '9999').ok).toBe(true)
  })
})

describe('session unlock', () => {
  it('reports unlocked when no PIN is configured', () => {
    withPin('')
    expect(hasPinUnlock(session(), 'key')).toBe(true)
  })

  it('is locked before a grant and unlocked after', () => {
    withPin('1234')
    const req = session()
    expect(hasPinUnlock(req, 'sharekey')).toBe(false)
    grantPinUnlock(req, 'sharekey')
    expect(hasPinUnlock(req, 'sharekey')).toBe(true)
  })

  it('scopes the unlock to one share key', () => {
    // Unlocking one share must not unlock every other share on the instance.
    withPin('1234')
    const req = session()
    grantPinUnlock(req, 'share-a')
    expect(hasPinUnlock(req, 'share-a')).toBe(true)
    expect(hasPinUnlock(req, 'share-b')).toBe(false)
  })

  it('expires the unlock', () => {
    withPin('1234')
    const req = session()
    grantPinUnlock(req, 'sharekey')
    vi.setSystemTime(new Date(Date.now() + 2 * 60 * 60 * 1000))
    expect(hasPinUnlock(req, 'sharekey')).toBe(false)
    vi.useRealTimers()
  })

  it('rejects a forged session payload', () => {
    // The payload is encrypted with a per-process key; garbage must not parse
    // into a valid unlock.
    withPin('1234')
    const req = { session: { 'up:sharekey': { iv: 'aa', cr: 'bb' } } } as unknown as Request
    expect(hasPinUnlock(req, 'sharekey')).toBe(false)
  })
})
