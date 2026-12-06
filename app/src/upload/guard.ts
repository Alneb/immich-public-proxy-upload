import crypto from 'crypto'
import { Request } from 'express-serve-static-core'
import { SharedLink } from '../types'
import { uploadEnabled, csrfEnabled } from './config'

/*
  The authorisation gate: who is allowed to POST to the upload route at all.

  Three independent checks live here, and all three must pass before a single
  byte of body is read. They are separate functions rather than one because
  they fail for different reasons and the route answers each differently - but
  every one of them fails CLOSED.
*/

/** Header carrying the anti-CSRF token. Custom, which is the point - see below. */
export const CSRF_HEADER = 'x-ipp-upload-token'

const TOKEN_TTL_MS = 6 * 60 * 60 * 1000

/*
  Per-process HMAC key. Regenerated on restart, exactly like the cookie-session
  secret upstream generates in index.ts - a restart invalidating outstanding
  tokens is acceptable (the page reloads and gets a fresh one) and it means no
  key material is ever written to disk.
*/
const tokenKey = crypto.randomBytes(32)

/**
 * Whether uploading is permitted for this share.
 *
 * Two gates, both required: the operator's config switch, and Immich's own
 * per-link `allowUpload` flag. Immich enforces the latter again server-side
 * (`server/src/utils/access.ts`), so this is the UI/early-exit copy of a rule
 * we do not rely on ourselves - which is why it is safe for it to be here.
 */
export function canUpload (share: SharedLink): boolean {
  if (!uploadEnabled()) return false
  return share.allowUpload === true
}

/**
 * Mint a CSRF token binding the share key to this process and an expiry.
 *
 * WHY A TOKEN AT ALL: `multipart/form-data` is one of the three content types
 * a cross-origin form can POST WITHOUT a CORS preflight. So without this, any
 * page on the internet could make a visitor's browser upload to a share URL
 * the attacker knows, using the visitor's IP and cookies. Requiring a CUSTOM
 * header is what forces the preflight that kills that path - the token's
 * unguessability is the second line, not the first.
 */
export function mintCsrfToken (shareKey: string): string {
  const expires = Date.now() + TOKEN_TTL_MS
  const payload = shareKey + ':' + expires
  const mac = crypto.createHmac('sha256', tokenKey).update(payload).digest('base64url')
  return expires + '.' + mac
}

/**
 * Verify a token against the share it was minted for. Returns false for a
 * malformed, expired, or wrong-share token - a token for share A must never
 * authorise an upload to share B.
 */
export function verifyCsrfToken (token: string, shareKey: string): boolean {
  if (!csrfEnabled()) return true
  if (typeof token !== 'string') return false
  const [expiresRaw, mac] = token.split('.')
  const expires = Number(expiresRaw)
  if (!Number.isFinite(expires) || expires < Date.now()) return false
  if (!mac) return false

  const expected = crypto.createHmac('sha256', tokenKey)
    .update(shareKey + ':' + expires)
    .digest('base64url')
  const a = Buffer.from(mac)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

/**
 * Same-origin check from the request's own metadata.
 *
 * `Sec-Fetch-Site` is the authoritative signal in browsers that send it, and
 * it cannot be forged by page JavaScript. `Origin` is the fallback for older
 * browsers. A request with NEITHER header is allowed through to the token
 * check: non-browser clients (curl, a script the operator wrote) send no
 * Origin at all, and they are not the CSRF threat - a browser is. The token
 * requirement is what stops those being abused.
 */
export function isSameOrigin (req: Request): boolean {
  const fetchSite = req.headers['sec-fetch-site']
  if (typeof fetchSite === 'string') {
    // 'none' is a direct navigation; 'same-origin' is what our own fetch sends.
    return fetchSite === 'same-origin' || fetchSite === 'none'
  }

  const origin = req.headers.origin
  if (typeof origin === 'string' && origin) {
    // `Origin: null` is what a sandboxed iframe, a data: URL or a redirected
    // cross-origin request sends. It is an ORIGIN header that matches nothing
    // we serve, so it must be refused - treating it as "no origin at all" and
    // falling through to the allow branch would hand exactly those contexts
    // the bypass this check exists to close.
    const expected = expectedOrigins(req)
    return expected.some(o => o.toLowerCase() === origin.toLowerCase())
  }

  // No origin signals whatsoever: a non-browser client (curl, a script the
  // operator wrote). Those are not the CSRF threat - a browser is - and the
  // upload token is what governs them.
  return true
}

/**
 * Origins that count as "us".
 *
 * [F7] When PUBLIC_BASE_URL is set it is the ONLY accepted origin. The previous
 * version also accepted `req.protocol + '://' + req.headers.host`, and the Host
 * header is supplied by the client: an attacker could send
 * `Host: evil.example` together with `Origin: https://evil.example`, match
 * itself, and walk through the check. Sec-Fetch-Site and the upload token both
 * still stood in the way, but an origin check that an attacker can satisfy by
 * choosing both sides of the comparison is not a check.
 *
 * With PUBLIC_BASE_URL unset we have nothing else to compare against, so the
 * Host fallback remains - and that is precisely why the documentation asks
 * operators to set PUBLIC_BASE_URL.
 */
function expectedOrigins (req: Request): string[] {
  const publicBase = process.env.PUBLIC_BASE_URL
  if (publicBase) {
    try {
      return [new URL(publicBase).origin]
    } catch (e) {
      // A malformed PUBLIC_BASE_URL must not silently downgrade us to the
      // weaker Host-derived comparison; fall through and refuse instead.
      return []
    }
  }
  const host = req.headers.host
  return host ? [req.protocol + '://' + host] : []
}

/**
 * The client address to key rate limits on.
 *
 * `req.ip` already honours the `trust proxy` setting, which IPP sets from
 * `ipp.trustProxy` (default off). With it off this is the socket peer - the
 * reverse proxy - which correctly means "everyone shares a bucket" rather
 * than silently trusting a header anyone can forge.
 */
export function clientIp (req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown'
}
