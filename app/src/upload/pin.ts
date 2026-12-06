import crypto from 'crypto'
import { Request } from 'express-serve-static-core'
import dayjs from 'dayjs'
import { decrypt, encrypt } from '../encrypt'
import { toString } from '../utils/text'
import { pinRateLimitConfig, uploadPin } from './config'
import { RateLimiter } from './limits'

/*
  The optional upload PIN: a proxy-level secret, independent of Immich.

  WHAT IT IS FOR
  --------------
  Immich's own gates are all-or-nothing per link: anyone holding the URL of an
  allowUpload share can upload. The PIN lets an operator hand out one link that
  most people experience as view-only, and tell only some of them the PIN.

  WHY IT IS RATE-LIMITED HARDER THAN ANYTHING ELSE
  -----------------------------------------------
  A share key is ~67 characters of server-generated entropy; a PIN is whatever
  a human will retype, which in practice is four to eight characters. It is the
  weakest secret in the system by a wide margin, so it gets the strictest
  budget: a small number of attempts per IP per window, then a lockout. Without
  that, a PIN is decoration.

  STORAGE
  -------
  Config may hold the PIN as plaintext, `sha256:<hex>`, or
  `scrypt:<saltHex>:<hashHex>`. Hashed forms exist so an operator isn't forced
  to keep a live secret in a file that gets copied around; plaintext is
  supported because for a party-album PIN that is an entirely reasonable
  choice, and pretending otherwise would just push people to disable the PIN.
*/

const UNLOCK_HOURS = 1
const SESSION_PREFIX = 'up:'

/*
  Failed-attempt counters, keyed by IP. Module-scoped so they outlive requests,
  but constructed LAZILY: building it at import time would read config before
  loadConfig() has necessarily run, and would freeze the window at whatever the
  defaults were rather than what the operator configured.
*/
let attemptsInstance: RateLimiter | null = null
function attempts (): RateLimiter {
  if (!attemptsInstance) attemptsInstance = new RateLimiter(pinRateLimitConfig().windowSec)
  return attemptsInstance
}

/** Whether a PIN is configured at all. */
export function pinRequired (): boolean {
  return uploadPin().length > 0
}

/**
 * Constant-time comparison of a candidate PIN against the configured value,
 * in whichever form it is stored.
 *
 * Every branch hashes to a fixed-width digest before comparing, so the
 * timingSafeEqual call always sees equal-length buffers - passing unequal
 * lengths throws, and catching that throw would itself leak the length.
 */
export function pinMatches (candidate: string): boolean {
  const configured = uploadPin()
  if (!configured) return false

  if (configured.startsWith('scrypt:')) {
    const [, saltHex, hashHex] = configured.split(':')
    if (!saltHex || !hashHex) return false
    try {
      const salt = Buffer.from(saltHex, 'hex')
      const expected = Buffer.from(hashHex, 'hex')
      const actual = crypto.scryptSync(candidate, salt, expected.length)
      return crypto.timingSafeEqual(actual, expected)
    } catch (e) {
      return false
    }
  }

  if (configured.startsWith('sha256:')) {
    const expectedHex = configured.slice('sha256:'.length)
    const expected = Buffer.from(expectedHex, 'hex')
    if (expected.length !== 32) return false
    const actual = crypto.createHash('sha256').update(candidate).digest()
    return crypto.timingSafeEqual(actual, expected)
  }

  // Plaintext: hash both sides to a fixed width so the comparison is
  // constant-time and length-independent.
  const a = crypto.createHash('sha256').update(candidate).digest()
  const b = crypto.createHash('sha256').update(configured).digest()
  return crypto.timingSafeEqual(a, b)
}

export interface PinAttempt {
  ok: boolean
  /** Populated on failure; never sent verbatim to the client. */
  reason: string
  lockedOut: boolean
  retryAfter: number
}

/**
 * Verify a submitted PIN, honouring the per-IP lockout.
 *
 * The lockout is checked BEFORE the comparison, so a locked-out client burns
 * no CPU on scrypt and learns nothing from response timing.
 */
export function verifyPin (ip: string, candidate: string): PinAttempt {
  const config = pinRateLimitConfig()
  const verdict = attempts().check(ip, config.maxAttemptsPerIp, 0)
  if (!verdict.allowed) {
    return { ok: false, reason: 'PIN attempts exhausted', lockedOut: true, retryAfter: verdict.retryAfter }
  }
  if (!pinMatches(candidate)) {
    return { ok: false, reason: 'incorrect PIN', lockedOut: false, retryAfter: 0 }
  }
  // A correct PIN clears the failure budget, so one typo doesn't linger for
  // the rest of the window against someone who then got it right.
  attempts().reset(ip)
  return { ok: true, reason: 'PIN accepted', lockedOut: false, retryAfter: 0 }
}

/**
 * Record a granted PIN unlock in the session cookie, scoped to one share key
 * and expiring in an hour. Reuses the same encrypted-payload mechanism as the
 * share password (`encrypt.ts`) rather than inventing a second one.
 */
export function grantPinUnlock (req: Request, shareKey: string): void {
  if (!req.session) return
  req.session[SESSION_PREFIX + shareKey] = encrypt(JSON.stringify({
    expires: dayjs().add(UNLOCK_HOURS, 'hour').format()
  }))
}

/**
 * Whether this request already holds a valid unlock for `shareKey`.
 * Always true when no PIN is configured, so callers can ask unconditionally.
 */
export function hasPinUnlock (req: Request, shareKey: string): boolean {
  if (!pinRequired()) return true
  const session = req.session?.[SESSION_PREFIX + shareKey]
  if (!session?.iv || !session?.cr) return false
  try {
    const payload = JSON.parse(decrypt({
      iv: toString(session.iv),
      cr: toString(session.cr),
      at: toString(session.at)
    }))
    return !!payload?.expires && dayjs(payload.expires) > dayjs()
  } catch (e) {
    return false
  }
}
