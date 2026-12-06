import { NextFunction, Request, Response } from 'express-serve-static-core'
import { getConfigOption } from '../config/access'
import { log } from '../utils/log'

/*
  Baseline security response headers, and the reverse-proxy trust setting.

  These are fork additions, not upstream behaviour. Each one defaults to the
  value that CANNOT break an existing deployment, so dropping this fork into a
  running compose file changes nothing an operator has to think about.

  WHY THIS MATTERS MORE ONCE UPLOADS EXIST
  ----------------------------------------
  Before uploads, every byte IPP served originated from the library owner. With
  uploads on, a stranger can put a file into that library and IPP will serve it
  back from the same origin as the gallery. That turns "we pass Immich's
  Content-Type straight through" from a stylistic choice into a stored-XSS
  question, which is what `nosniff` and the download-disposition fix below
  are for.
*/

/**
 * Headers applied to every response.
 *
 * - `X-Content-Type-Options: nosniff` stops a browser second-guessing a
 *   declared Content-Type. This is the single most valuable header here: IPP
 *   forwards Immich's Content-Type verbatim on the asset stream, so without
 *   nosniff a file that sniffs as HTML can execute on the share's origin.
 * - `Referrer-Policy: same-origin` keeps the share URL out of the Referer
 *   header on outbound navigations. The share URL *is* the capability - it
 *   must not leak to third-party sites a visitor clicks through to.
 * - `X-Frame-Options: SAMEORIGIN` prevents the gallery being framed for
 *   clickjacking, which with an upload button present is a real target.
 */
const BASELINE: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'SAMEORIGIN'
}

/**
 * Apply the baseline headers. Operators can disable any individual header by
 * setting it to `false` under `ipp.securityHeaders`, and can add their own
 * there too - the same shape as the existing `ipp.responseHeaders`.
 */
export function applySecurityHeaders (req: Request, res: Response, next: NextFunction): void {
  const overrides = getConfigOption('ipp.securityHeaders', {}) as Record<string, unknown>

  for (const [header, value] of Object.entries(BASELINE)) {
    if (overrides[header] === false) continue
    res.setHeader(header, value)
  }
  for (const [header, value] of Object.entries(overrides)) {
    if (typeof value === 'string' && value) res.setHeader(header, value)
  }

  next()
}

/**
 * The value to hand `app.set('trust proxy', ...)`.
 *
 * Defaults to `false`: with no explicit configuration we use the socket peer
 * address and never believe `X-Forwarded-For`. That is the safe default even
 * though it means everyone behind a reverse proxy shares one rate-limit
 * bucket - trusting a forgeable header by default would let any client
 * trivially bypass every per-IP limit by inventing an address.
 *
 * Accepts the same values Express does: `false`, `true`, a hop count, or a
 * list of trusted addresses/subnets.
 */
export function trustProxySetting (): boolean | number | string {
  const value = getConfigOption('ipp.trustProxy', false)
  if (value === true || value === false) return value
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.floor(value))
  if (typeof value === 'string' && value.trim()) return value.trim()
  return false
}

/**
 * Whether THIS request's session cookie may carry the `secure` flag.
 *
 * This must be decided per request, from what Express can actually confirm -
 * NOT from PUBLIC_BASE_URL.
 *
 * WHY, because getting this wrong silently breaks every password-protected
 * share behind a reverse proxy:
 *
 * The `cookies` library refuses to emit a Secure cookie over a connection it
 * believes is plaintext:
 *
 *     if (!secure && opts && opts.secure) {
 *       throw new Error('Cannot send secure cookie over unencrypted connection')
 *     }
 *
 * where its `secure` comes from `req.protocol === 'https' || isRequestEncrypted(req)`.
 * With TLS terminated at a reverse proxy and `trust proxy` off - our default,
 * because trusting X-Forwarded-For by default would let anyone forge their
 * source address - Express reports `http`. An earlier version derived the flag
 * from PUBLIC_BASE_URL instead, so it asked for a Secure cookie on a connection
 * Express thought was plaintext. The write failed inside cookie-session's
 * response hook, which meant a 200 with NO Set-Cookie: the password was
 * accepted and then silently forgotten, so the share never unlocked.
 *
 * So the flag now tracks `req.secure`, which already honours `trust proxy`.
 * The upshot for operators: set `ipp.trustProxy` and you get Secure cookies
 * automatically; leave it off and you get working cookies without the flag,
 * exactly as upstream behaved.
 */
export function shouldUseSecureCookies (req: Request): boolean {
  const configured = getConfigOption('ipp.secureCookies', 'auto')
  // Explicit `false` always wins.
  if (configured === false) return false
  // Explicit `true` is honoured only when Express agrees the connection is
  // secure. Forcing it otherwise does not make anything safer - it just throws
  // and drops the cookie, which is strictly worse than not setting the flag.
  // `warnIfSecureCookiesUnreachable` reports the mismatch once at startup.
  return req.secure === true
}

/**
 * Warn once at startup when the operator publishes over https but has not
 * configured `trustProxy`, so session cookies cannot carry the Secure flag.
 *
 * This is a real, invisible downgrade, and the only place it can be explained
 * is here - by the time a visitor fails to unlock a share, nothing in the
 * request says why.
 */
export function warnIfSecureCookiesUnreachable (): void {
  const publicIsHttps = (process.env.PUBLIC_BASE_URL || '').toLowerCase().startsWith('https://')
  const trusting = trustProxySetting() !== false
  if (publicIsHttps && !trusting) {
    log.warn(
      'PUBLIC_BASE_URL is https but ipp.trustProxy is off, so Express sees each ' +
      'request as plaintext and session cookies cannot carry the Secure flag. ' +
      'Password-protected shares still work. To enable Secure cookies, set ' +
      'ipp.trustProxy (e.g. true, or 1 for a single reverse proxy hop).'
    )
  }
}
