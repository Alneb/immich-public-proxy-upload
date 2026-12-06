import crypto from 'crypto'
import { Express, Request, RequestHandler, Response } from 'express-serve-static-core'
import { getKeyTypeFromShare, getShareByKey, invalidateShareCache, isKey } from '../immich'
import { KeyType, SharedLink } from '../types'
import { UploadConfig } from '../shared/types'
import { asyncHandler } from '../http'
import { configSource } from '../config/loader'
import { getConfigOption } from '../config/access'
import { respondToInvalidRequest } from '../invalidRequestHandler'
import { log } from '../utils/log'
import { createLimiter } from '../utils/limiter'
import { canUpload, clientIp, CSRF_HEADER, isSameOrigin, mintCsrfToken, verifyCsrfToken } from './guard'
import {
  allowedExtensions, maxFiles, maxFileSize, rateLimitConfig,
  showUploadedImmediately, uploadEnabled, uploadPathSegment
} from './config'
import { RateLimiter } from './limits'
import { grantPinUnlock, hasPinUnlock, pinRequired, verifyPin } from './pin'
import { receiveUpload, StagedFile } from './receive'
import { uploadToImmich, UploadStatus, validCaptureTime } from './immichUpload'

/*
  The upload route, and the order its gates run in.

  Everything that decides WHETHER this caller may upload happens before the
  body is touched, and every one of those failures exits through
  `respondToInvalidRequest` with the same 404 the rest of IPP gives an unknown
  route. That parity is deliberate: "uploads are off", "no such share" and
  "this share doesn't allow uploads" must be indistinguishable to someone
  probing, or the route becomes an oracle for which share keys exist.

  Only AFTER the caller has proven capability do we start answering with
  structured JSON, because by then they already hold the share URL and
  telling them "that file is too large" is useful rather than leaky.
*/

/** Bounded concurrency for the proxy -> Immich leg, shared by all requests. */
let immichGate: ReturnType<typeof createLimiter> | null = null

/** Rate-limit state. Module-scoped so it survives across requests. */
let ipLimiter: RateLimiter | null = null
let shareLimiter: RateLimiter | null = null

function limiters () {
  const config = rateLimitConfig()
  if (!ipLimiter) ipLimiter = new RateLimiter(config.windowSec)
  if (!shareLimiter) shareLimiter = new RateLimiter(config.windowSec)
  if (!immichGate) immichGate = createLimiter(config.globalConcurrency)
  return { config, ip: ipLimiter, share: shareLimiter, gate: immichGate }
}

/**
 * Register the upload routes on the app.
 *
 * This is the ONLY symbol the rest of the application imports from the upload
 * feature. Keeping the surface to one function is what lets the whole feature
 * be added to (or removed from) upstream with a single call site.
 */
export function mountUpload (app: Express, decodeCookie: RequestHandler): void {
  // `decodeCookie` is passed in rather than imported: it lives in index.ts,
  // which imports this module, so importing it back would be a cycle. Taking
  // it as a parameter also makes the dependency explicit at the call site.
  const segment = uploadPathSegment()
  app.post(`/:shareType(share|s)/:key/${segment}/pin`, decodeCookie, asyncHandler(handlePinUnlock))
  app.post(`/:shareType(share|s)/:key/${segment}`, decodeCookie, asyncHandler(handleUpload))
}

/**
 * Resolve the share and run every authorisation gate.
 *
 * Returns the link on success, or null having ALREADY answered the request.
 * Callers must return immediately when they get null.
 */
async function authorise (req: Request, res: Response): Promise<SharedLink | null> {
  // Gate 0: the feature is off. Answered exactly like an unknown route, so
  // installing this fork is invisible until an operator turns it on.
  if (!uploadEnabled()) {
    respondToInvalidRequest(res, 404, 'Uploads are disabled in config.json')
    return null
  }

  if (!isKey(req.params.key)) {
    respondToInvalidRequest(res, 404, 'Invalid key for upload')
    return null
  }

  // Gate 1: same-origin. A multipart POST is a CORS-simple request, so without
  // this a third-party page could drive a visitor's browser into uploading.
  if (!isSameOrigin(req)) {
    respondToInvalidRequest(res, 404, 'Cross-origin upload attempt rejected')
    return null
  }

  // Gate 2: the anti-CSRF token minted into the gallery page.
  const token = req.headers[CSRF_HEADER]
  if (!verifyCsrfToken(typeof token === 'string' ? token : '', req.params.key)) {
    respondToInvalidRequest(res, 404, 'Missing or invalid upload token')
    return null
  }

  // Gate 3: rate limits, before any expensive work.
  const { config, ip: ipLimit, share: shareLimit } = limiters()
  const ip = clientIp(req)
  const ipVerdict = ipLimit.check(ip, config.perIp, config.maxBytesPerIp)
  if (!ipVerdict.allowed) {
    res.setHeader('Retry-After', String(ipVerdict.retryAfter))
    respondToInvalidRequest(res, 429, 'Upload ' + ipVerdict.reason)
    return null
  }
  const shareVerdict = shareLimit.check(req.params.key, config.perShare, 0)
  if (!shareVerdict.allowed) {
    res.setHeader('Retry-After', String(shareVerdict.retryAfter))
    respondToInvalidRequest(res, 429, 'Upload ' + shareVerdict.reason)
    return null
  }

  // Gate 4: the share itself must exist, be valid, and be unlocked.
  const keyType = getKeyTypeFromShare(req.params.shareType)
  const share = await getShareByKey(req.params.key, req.password, keyType)
  if (!share?.valid || !share.link) {
    respondToInvalidRequest(res, 404, 'Invalid share link for upload')
    return null
  }
  if (share.passwordRequired) {
    respondToInvalidRequest(res, 401, 'Password required for upload')
    return null
  }

  // Gate 5: config switch AND Immich's own per-link allowUpload flag.
  // Immich re-checks this itself; we check early so a disallowed share never
  // gets as far as sending us a body.
  if (!canUpload(share.link)) {
    respondToInvalidRequest(res, 404, 'Uploads not permitted for this share')
    return null
  }

  return share.link
}

/**
 * [ROUTE] Submit the upload PIN.
 *
 * Deliberately answers the same shape whether the PIN was wrong or no PIN is
 * configured at all, so this cannot be used to discover whether a share is
 * PIN-protected before proving access to the share itself.
 */
async function handlePinUnlock (req: Request, res: Response) {
  const link = await authorise(req, res)
  if (!link) return

  if (!pinRequired()) {
    // No PIN configured: nothing to unlock, and saying so is harmless here
    // because the caller has already cleared every gate above.
    res.json({ ok: true, pinRequired: false })
    return
  }

  const submitted = typeof req.body?.pin === 'string' ? req.body.pin : ''
  const attempt = verifyPin(clientIp(req), submitted)
  if (!attempt.ok) {
    if (attempt.lockedOut) res.setHeader('Retry-After', String(attempt.retryAfter))
    log.warn('Upload PIN rejected from ' + clientIp(req) + ': ' + attempt.reason)
    res.status(attempt.lockedOut ? 429 : 401).json({
      ok: false,
      error: attempt.lockedOut ? 'Too many attempts. Try again later.' : 'Incorrect PIN'
    })
    return
  }

  grantPinUnlock(req, req.params.key)
  res.json({ ok: true, pinRequired: true })
}

/**
 * [ROUTE] Upload one or more files into a shared album.
 */
async function handleUpload (req: Request, res: Response) {
  const link = await authorise(req, res)
  if (!link) return

  // Gate 6: the operator's optional PIN. Checked after the share resolves so
  // a wrong PIN and a non-existent share are still indistinguishable.
  if (!hasPinUnlock(req, req.params.key)) {
    res.status(401).json({ ok: false, error: 'PIN required', pinRequired: true })
    return
  }

  const received = await receiveUpload(req)
  try {
    if (received.fatal) {
      log.warn('Upload rejected: ' + received.fatal)
      res.status(413).json({ ok: false, error: received.fatal })
      return
    }

    const { ip: ipLimit, gate } = limiters()
    const ip = clientIp(req)
    // Charge the real transferred size against the byte budget now that it is
    // known. The count was charged up front; this closes the loop so a caller
    // can't stay under the request count while moving unlimited bytes.
    ipLimit.charge(ip, received.staged.reduce((sum, f) => sum + f.size, 0))

    const keyType = link.keyType || KeyType.key
    const captureTime = validCaptureTime(req.query.capturedAt) || new Date().toISOString()

    const results = []
    for (const file of received.staged) {
      // Sequential, behind a global concurrency gate: a burst of uploads must
      // not be able to saturate the proxy's link to Immich and starve the
      // read paths that everyone else is using.
      const outcome = await gate(() =>
        uploadToImmich(file, link.key, keyType, link.password, captureTime)
      )
      results.push(describe(file, outcome.status))
      if (outcome.status === UploadStatus.failed) {
        log.warn('Upload to Immich failed for a file on share ' + shortKey(link.key))
      }
    }

    for (const reject of received.rejected) {
      results.push({ name: reject.claimedName, status: 'rejected', message: reject.reason })
    }

    const created = results.filter(r => r.status === 'created').length

    /*
      The share's cached asset list is now stale by definition - it was captured
      before these uploads. Drop it so the very next page load rebuilds from
      Immich, rather than serving the pre-upload gallery for up to 120 s.
    */
    if (created > 0) {
      invalidateShareCache(link.key, link.password, keyType)
    }

    res.json({
      ok: true,
      created,
      results,
      refresh: created > 0 && showUploadedImmediately()
    })
  } finally {
    // Unconditional: staged files must never survive the request, whether it
    // succeeded, failed, or threw on the way out.
    await received.cleanup()
  }
}

function describe (file: StagedFile, status: UploadStatus) {
  const messages: Record<UploadStatus, string> = {
    [UploadStatus.created]: 'Uploaded',
    [UploadStatus.duplicate]: 'Already in this album',
    [UploadStatus.failed]: 'Upload failed'
  }
  return { name: file.claimedName || file.filename, status, message: messages[status] }
}

/**
 * A short, non-reversible tag for a share key, for logs. The share key IS the
 * credential, so it must never appear in a log file that might be shipped
 * somewhere or pasted into an issue.
 */
function shortKey (key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 8)
}

/**
 * The upload block for the gallery's init JSON, or undefined when this share
 * doesn't accept uploads (in which case no upload UI is rendered at all).
 *
 * The limits mirrored here let the browser reject the obvious failures without
 * a round-trip. They are a COURTESY, not a control: every one of them is
 * re-checked server-side, because anything the client enforces is advice.
 */
export function uploadClientConfig (share: SharedLink): UploadConfig | undefined {
  if (!canUpload(share)) return undefined
  return {
    endpoint: '/share/' + share.key + '/' + uploadPathSegment(),
    pinEndpoint: '/share/' + share.key + '/' + uploadPathSegment() + '/pin',
    token: mintCsrfToken(share.key),
    maxFileSizeMb: Math.round(maxFileSize() / 1048576),
    maxFiles: maxFiles(),
    pinRequired: pinRequired(),
    allowedExtensions: [...allowedExtensions()]
  }
}

/**
 * Log the effective upload configuration once at startup.
 *
 * The failure this exists to make visible: `app/config.json` is almost always
 * volume-mounted from the operator's own file, and a config written before this
 * fork existed has no `ipp.upload` block at all. `uploadEnabled()` then returns
 * its safe default of false, and the upload UI simply never appears - no error,
 * no warning, nothing in the page to suggest a setting is missing.
 *
 * So say it plainly, every start, whichever way it resolves.
 */
export function reportUploadStatus (): void {
  log('Config source: ' + configSource())
  /*
    `customInvalidResponse: null` makes respondToInvalidRequest DESTROY the
    socket instead of answering. Upstream offers it deliberately, but combined
    with uploads it is a debugging trap: every gate rejection becomes an empty
    reply, a reverse proxy turns that into its own opaque 5xx page, and nothing
    anywhere says which gate refused. Diagnosed exactly that on a live install.
  */
  if (getConfigOption('ipp.customInvalidResponse', false) === null) {
    log.warn('ipp.customInvalidResponse is null, so rejected requests DROP THE ' +
      'CONNECTION with no response. Your reverse proxy will report that as a 5xx ' +
      'and upload failures will be undiagnosable. Set it to 404 while testing uploads.')
  }
  if (!uploadEnabled()) {
    log('Uploads are DISABLED (ipp.upload.enabled is not true).')
    log('  If you expected uploads, check in this order:')
    log('    1. Did the config load at all? See the line above. A CONFIG NOT LOADED')
    log('       error earlier in this log means every setting is being ignored.')
    log('    2. Does that config have "upload": { "enabled": true } under "ipp"?')
    log('       A config.json written before this fork has no upload block at all.')
    log('    3. Is "Allow uploads" enabled on the shared link, in Immich itself?')
    return
  }
  const limits = rateLimitConfig()
  log('Uploads are ENABLED. Per share, Immich\'s own "Allow uploads" must also be on.')
  log(`  limits: ${Math.round(maxFileSize() / 1048576)} MB/file, ${maxFiles()} files/request, ` +
      `${limits.perIp} requests per ${limits.windowSec}s per IP`)
  log('  content gates: magic-byte match, structural walk, codec allowlist' +
      (pinRequired() ? ' | upload PIN required' : ''))
}
