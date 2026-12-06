import { TtlLruCache } from '../utils/ttlLruCache'

/*
  In-memory rate limiting.

  IPP has no rate limiting at all today, and adding an endpoint that WRITES to
  someone's photo library without one would be indefensible. This is a fixed-
  window counter rather than a token bucket: uploads are bursty by nature (a
  visitor drops twenty photos at once), and a fixed window expresses "N in ten
  minutes" honestly, where a smoothed bucket would reject the natural burst.

  State is bounded by an LRU so a spray of distinct source IPs cannot grow the
  map without limit - the eviction is itself part of the DoS defence, not an
  optimisation. Eviction under attack means the oldest attacker's counter is
  forgotten, which is the right trade: memory stays fixed, and the global
  counter (which has one key and so can never be evicted) still holds.
*/

interface Window {
  /** Epoch ms at which this window's counters reset. */
  resetAt: number
  count: number
  bytes: number
}

export interface Verdict {
  allowed: boolean
  /** Always populated - a refusal must be able to say why. */
  reason: string
  /** Seconds until the caller may retry, for the Retry-After header. */
  retryAfter: number
}

const ALLOWED: Verdict = { allowed: true, reason: 'within limits', retryAfter: 0 }

/**
 * A set of fixed windows keyed by an arbitrary string (an IP, a share key, or
 * the literal 'global'). `maxEntries` bounds the key space.
 */
export class RateLimiter {
  private windows: TtlLruCache<Window>

  constructor (private windowSec: number, maxEntries = 5000) {
    // TTL is the window itself: an idle key expires rather than lingering.
    this.windows = new TtlLruCache<Window>({ ttlMs: windowSec * 1000, max: maxEntries })
  }

  /**
   * Record an attempt against `key` and decide whether it is allowed.
   *
   * `bytes` is charged at the same time so a caller cannot get the count check
   * and the byte check out of step. Pass 0 when the size isn't known yet and
   * call `charge()` once it is.
   */
  check (key: string, maxCount: number, maxBytes: number, bytes = 0): Verdict {
    const now = Date.now()
    const window = this.currentWindow(key, now)

    if (window.count >= maxCount) {
      return {
        allowed: false,
        reason: `rate limit: ${maxCount} requests per ${this.windowSec}s exhausted`,
        retryAfter: Math.ceil((window.resetAt - now) / 1000)
      }
    }
    if (maxBytes > 0 && window.bytes + bytes > maxBytes) {
      return {
        allowed: false,
        reason: `rate limit: ${Math.round(maxBytes / 1048576)} MB per ${this.windowSec}s exhausted`,
        retryAfter: Math.ceil((window.resetAt - now) / 1000)
      }
    }

    window.count++
    window.bytes += bytes
    return ALLOWED
  }

  /** Add bytes to an already-counted attempt, once the real size is known. */
  charge (key: string, bytes: number): void {
    this.currentWindow(key, Date.now()).bytes += bytes
  }

  /** Current count for `key`, for tests and for the PIN lockout check. */
  count (key: string): number {
    return this.currentWindow(key, Date.now()).count
  }

  /** Forget a key entirely - used when a correct PIN clears its failure count. */
  reset (key: string): void {
    this.windows.delete(key)
  }

  /**
   * The live window for `key`, rolled over if it has expired. Rolling over in
   * one place is what keeps `check` and `charge` from disagreeing about which
   * window they are writing to.
   */
  private currentWindow (key: string, now: number): Window {
    const existing = this.windows.get(key)
    if (existing && existing.resetAt > now) return existing
    const fresh: Window = { resetAt: now + this.windowSec * 1000, count: 0, bytes: 0 }
    this.windows.set(key, fresh)
    return fresh
  }
}
