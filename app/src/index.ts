#!/usr/bin/env node

import 'dotenv/config'
import express from 'express'
import cookieSession from 'cookie-session'
import {
  accessible,
  enforceMinimumImmichVersion,
  fetchAssetDetail,
  getKeyTypeFromShare,
  getShareByKey,
  handleShareRequest,
  isId,
  isKey
} from './immich'
import { buildAssetMetadata } from './gallery/metadata'
import crypto from 'crypto'
import { assetBuffer } from './stream/asset'
import { downloadAssets } from './stream/download'
import dayjs from 'dayjs'
import { NextFunction, Request, Response } from 'express-serve-static-core'
import { Asset, AssetType, ImageSize, KeyType, SharedLink } from './types'
import { getConfigOption } from './config/access'
import { loadConfig } from './config/loader'
import { addResponseHeaders, asyncHandler, errorHandler } from './http'
import { canDownload, findMotionPhotoStill } from './share'
import { toString } from './utils/text'
import { decrypt, encrypt } from './encrypt'
import { respondToInvalidRequest } from './invalidRequestHandler'
import { ASSET_VERSION, PUBLIC_DIR } from './version'
import { h } from 'preact'
import { renderPage } from './view/render'
import { Home } from './view/home'
import { mountUpload, reportUploadStatus } from './upload/route'
import { clientIp } from './upload/guard'
import { RateLimiter } from './upload/limits'
import { applySecurityHeaders, shouldUseSecureCookies, trustProxySetting, warnIfSecureCookiesUnreachable } from './security/headers'

// Extend the Request type with a `password` property
declare module 'express-serve-static-core' {
  interface Request {
    password?: string;
  }
}

// Read config.json (or the inline CONFIG env var) and apply backward-compat
// migrations. Must run before any code that calls getConfigOption.
loadConfig()

const app = express()
// [FORK] Trust the reverse proxy only when explicitly configured, so `req.ip`
// is the real client for rate limiting without ever believing a forgeable
// X-Forwarded-For by default. See security/headers.ts.
app.set('trust proxy', trustProxySetting())
// [FORK] Baseline security headers on every response (nosniff, Referrer-Policy,
// X-Frame-Options). Registered first so it also covers static assets.
app.use(applySecurityHeaders)
app.use(cookieSession({
  name: 'session',
  httpOnly: true,
  sameSite: 'lax',
  secret: crypto.randomBytes(32).toString('base64url')
}))
// [FORK] The session carries the share password, so it should be Secure where
// that is possible. It is decided PER REQUEST, after cookie-session has set up
// `req.sessionOptions` (which is what it actually reads at write time), and
// from `req.secure` rather than from PUBLIC_BASE_URL.
//
// Setting `secure` in the options above instead looks equivalent and is not:
// behind a TLS-terminating proxy with `trust proxy` off, Express reports http,
// the cookies library refuses to write a Secure cookie, and the failure is
// SILENT - a 200 with no Set-Cookie, so password shares accept the password and
// then never unlock. See security/headers.ts for the full explanation.
app.use((req: Request, _res: Response, next: NextFunction) => {
  if (req.sessionOptions) req.sessionOptions.secure = shouldUseSecureCookies(req)
  next()
})
// For parsing the password unlock form and POSTed JSON payloads
// [FORK] Explicit limit. The default is 100kb, but stating it means a future
// upstream change to that default can't silently widen this surface.
app.use(express.json({ limit: '64kb' }))
// For parsing the selective-download form POST (form-encoded body)
app.use(express.urlencoded({ extended: false, limit: '1mb' }))
// Cache-busted, immutable static assets under a per-release version segment.
/*
  [FORK] Two corrections to this mount, both found while chasing the stale-asset
  bug (see version.ts for the full story):

  1. PUBLIC_DIR rather than the relative 'public'. It is the same constant
     ASSET_VERSION fingerprints, so the segment always describes the tree
     actually being served, and the mount no longer depends on the cwd.
  2. Cache-Control is set AFTER addResponseHeaders, not by express.static's
     own `immutable`/`maxAge` options. Those options run first and are then
     silently overwritten by `ipp.responseHeaders` (which ships a 30-day
     Cache-Control), so the `immutable` upstream asked for here was never
     actually sent - measured on a running server: `max-age=2592000`. Order
     matters, and the last writer wins.

  Sending a real `immutable` is only honest now that the URL carries a
  fingerprint of the bytes; before that it would have made the bug permanent
  instead of merely long.
*/
const inProduction = process.env.NODE_ENV === 'production'
const IMMUTABLE_ASSET_CACHE = 'public, max-age=31536000, immutable'
app.use('/share/static/' + ASSET_VERSION, express.static(PUBLIC_DIR, {
  setHeaders: (res: Response) => {
    addResponseHeaders(res)
    if (inProduction) res.setHeader('Cache-Control', IMMUTABLE_ASSET_CACHE)
  }
}))
/*
  [FORK] Any OTHER version segment: serve today's bytes, and never let them be
  cached.

  Fingerprinting ASSET_VERSION means the old segment stops existing the moment
  anything under public/ changes - so a page that is still in a browser's (or a
  CDN's) cache asks for `/share/static/3.3.1/style.css` and gets a 404. The
  gallery HTML is only cached for `ipp.gallery.cacheTime` (300s by default), so
  that window is short, but a page already open during a deploy would lose its
  stylesheet and its client script - exactly the failure this whole change set
  exists to end.

  So a stale segment is answered, from the same directory, with `no-cache`. The
  visitor gets a working page; the browser revalidates next time and picks up
  the real fingerprinted URL from the new HTML. The unversioned mount below
  cannot do this job - the stale URLs carry a version segment, and it does not.

  It is a `next()`-ing middleware, so requests like `/share/static/photoswipe/…`
  or `/share/static/fonts/…` - which match this pattern but do not resolve to a
  file one level down - simply fall through to the mount below and are served
  from their real location.
*/
app.use('/share/static/:staleVersion', express.static(PUBLIC_DIR, {
  // `redirect: false` matters: without it, `/share/static/favicon.ico` matches
  // this pattern with an empty remainder and serve-static answers a 301 to
  // `…/favicon.ico/` instead of falling through to the mount below. Measured -
  // it broke the favicon and every other unversioned top-level asset.
  redirect: false,
  setHeaders: (res: Response) => {
    addResponseHeaders(res)
    res.setHeader('Cache-Control', 'no-cache')
  }
}))
// Serve static assets from the 'public' folder as /share/static
app.use('/share/static', express.static(PUBLIC_DIR, { setHeaders: addResponseHeaders }))
// Serve the same assets on /, to allow for /robots.txt and /favicon.ico
app.use(express.static(PUBLIC_DIR, { setHeaders: addResponseHeaders }))
// Remove the X-Powered-By ExpressJS header
app.disable('x-powered-by')

/*
 * [FORK] S1: brute-force budget for the password unlock endpoint. Created
 * lazily so config is loaded first, and module-scoped so it persists across
 * requests. Ten attempts per fifteen minutes per IP is generous for a human
 * retyping a password and useless for a guessing loop.
 */
const UNLOCK_ATTEMPTS_PER_WINDOW = 10
const UNLOCK_WINDOW_SEC = 900
/** Most shares one session cookie may hold unlocks for. */
const MAX_SESSION_SHARES = 20
let unlockLimiterInstance: RateLimiter | null = null
const unlockLimiter = () => {
  if (!unlockLimiterInstance) unlockLimiterInstance = new RateLimiter(UNLOCK_WINDOW_SEC)
  return unlockLimiterInstance
}

/**
 * Middleware to decode the encrypted data stored in the session cookie
 */
export const decodeCookie = (req: Request, _res: Response, next: NextFunction) => {
  const shareKey = req.params.key
  const session = req.session?.[shareKey]
  if (shareKey && session?.iv && session?.cr) {
    try {
      const payload = JSON.parse(decrypt({
        iv: toString(session.iv),
        cr: toString(session.cr),
        // [FORK] A1: the GCM authentication tag. Absent on a tampered or
        // pre-GCM cookie, which decrypt() refuses outright.
        at: toString(session.at)
      }))
      if (payload?.expires && dayjs(payload.expires) > dayjs()) {
        req.password = payload.password
      }
    } catch (e) { }
  }
  next()
}

/*
 * Shared route guards. Several routes need the same "resolve a share, reject
 * invalid / password-protected ones, optionally find the requested asset"
 * preamble. These return a discriminated result so each route keeps control of
 * its own response (e.g. the photo route redirects on password where the meta
 * and download routes return 401), while the validation order and the
 * `valid`/`link`/`passwordRequired` checks live in one place.
 */
type ShareResolution =
  | { ok: true, link: SharedLink }
  | { ok: false, status: number, reason: string, passwordRequired?: boolean }

type SharedAssetResolution =
  | { ok: true, link: SharedLink, asset: Asset }
  | { ok: false, status: number, reason: string, passwordRequired?: boolean }

async function resolveShare (req: Request, keyType: KeyType): Promise<ShareResolution> {
  if (!isKey(req.params.key)) {
    return { ok: false, status: 404, reason: 'Invalid key for ' + req.path }
  }
  // The password is provided from the encrypted session cookie (if set) by
  // decodeCookie. Validating the share here prevents direct URL access from
  // bypassing password protection.
  const share = await getShareByKey(req.params.key, req.password, keyType)
  if (!share?.valid || !share.link) {
    return { ok: false, status: 404, reason: 'Invalid share link' }
  }
  if (share.passwordRequired) {
    return { ok: false, status: 401, reason: 'Password required', passwordRequired: true }
  }
  return { ok: true, link: share.link }
}

async function resolveSharedAsset (req: Request, keyType: KeyType, allowMotion = false): Promise<SharedAssetResolution> {
  if (!isId(req.params.id)) {
    return { ok: false, status: 404, reason: 'Invalid ID for ' + req.path }
  }
  const resolved = await resolveShare(req, keyType)
  if (!resolved.ok) return resolved
  // Confirm the asset belongs to this share (defence in depth - Immich also
  // enforces this via the share key).
  const asset = resolved.link.assets.find(a => a.id === req.params.id)
  if (asset) return { ok: true, link: resolved.link, asset }
  // A motion photo's clip is a hidden asset outside the share's asset list.
  // Serve it on the video route only, and only if a shared still points at it.
  if (allowMotion) {
    const parent = findMotionPhotoStill(resolved.link, req.params.id)
    if (parent) {
      return {
        ok: true,
        link: resolved.link,
        // Streams inline, so the still's filename / mime must not carry over.
        asset: { ...parent, id: req.params.id, type: AssetType.video, originalFileName: undefined, originalMimeType: undefined }
      }
    }
  }
  return { ok: false, status: 404, reason: 'Asset not found in share' }
}

/*
 * [ROUTE] Healthcheck
 * The path matches for /share/healthcheck, and also the legacy /healthcheck
 */
app.get(/^(|\/share)\/healthcheck$/, asyncHandler(async (_req, res) => {
  if (await accessible()) {
    res.send('ok')
  } else {
    res.status(503).send()
  }
}))

/*
 * [ROUTE] This is the main URL that someone would visit if they are opening a shared link
 */
app.get('/:shareType(share|s)/:key/:mode(download)?', decodeCookie, asyncHandler(async (req, res) => {
  const keyType = getKeyTypeFromShare(req.params.shareType)

  if (keyType === KeyType.slug && !getConfigOption('ipp.allowSlugLinks', true)) {
    // Slug type links are not allowed
    respondToInvalidRequest(res, 404, 'Slug links are disabled in config.json')
  } else {
    await handleShareRequest({
      req,
      key: req.params.key,
      keyType,
      mode: req.params.mode,
      password: req.password
    }, res)
  }
}))

/*
 * [ROUTE] Receive an unlock request from the password page
 * Stores a cookie with an encrypted payload which expires in 1 hour.
 * After that time, the visitor will need to provide the password again.
 *
 * The data is encrypted/decrypted on the server as a db-less way of
 * managing user session data. The data is provided to the server by the
 * user's browser in its encrypted state.
 */
app.post('/share/unlock', asyncHandler(async (req, res) => {
  // [FORK] S1: this endpoint is unauthenticated and is where a share-password
  // brute force lands. Upstream applies no rate limit and no validation, so a
  // caller can both guess passwords for free and write an arbitrary key into
  // their own session. Three fixes, in order of importance:
  //   1. Rate-limit by client IP.
  //   2. Require a well-formed share key, so the session can only ever be
  //      keyed by something that could plausibly be a share.
  //   3. Cap how many shares one session may hold, so the cookie can't be
  //      grown without bound.
  const verdict = unlockLimiter().check(clientIp(req), UNLOCK_ATTEMPTS_PER_WINDOW, 0)
  if (!verdict.allowed) {
    res.setHeader('Retry-After', String(verdict.retryAfter))
    respondToInvalidRequest(res, 429, 'Unlock ' + verdict.reason)
    return
  }

  const key = toString(req.body?.key)
  if (req.session && key && isKey(key)) {
    const held = Object.keys(req.session).filter(k => k !== 'key').length
    if (held < MAX_SESSION_SHARES || req.session[key]) {
      req.session[key] = encrypt(JSON.stringify({
        password: req.body.password,
        expires: dayjs().add(1, 'hour').format()
      }))
    }
  }
  res.send()
}))

/*
 * [ROUTE] Selective download - POST a list of asset IDs, get a zip of just those.
 * The list arrives as a single "assets" form field containing a JSON array.
 * Validates each ID against share.assets so the request can't pull anything
 * outside the share.
 */
app.post('/:shareType(share|s)/:key/download', decodeCookie, asyncHandler(async (req, res) => {
  const keyType = getKeyTypeFromShare(req.params.shareType)
  let requestedIds: unknown
  try {
    requestedIds = JSON.parse(String(req.body?.assets ?? '[]'))
  } catch (e) {
    respondToInvalidRequest(res, 400, 'Malformed assets list')
    return
  }
  if (!Array.isArray(requestedIds) || requestedIds.length === 0) {
    respondToInvalidRequest(res, 400, 'No assets selected')
    return
  }

  const resolved = await resolveShare(req, keyType)
  if (!resolved.ok) {
    respondToInvalidRequest(res, resolved.status, resolved.reason)
    return
  }
  if (!canDownload(resolved.link)) {
    respondToInvalidRequest(res, 403, 'Downloads disabled for this share')
    return
  }

  const requested = new Set(requestedIds.map(String))
  const validAssets = resolved.link.assets.filter(a => requested.has(a.id))
  if (validAssets.length === 0) {
    respondToInvalidRequest(res, 400, 'No valid assets in selection')
    return
  }

  await downloadAssets(res, resolved.link, validAssets)
}))

/*
 * [ROUTE] Catch accidental POST requests to share URLs (e.g. from browser history
 * state issues) and force a clean GET redirect.
 * See https://github.com/alangrainger/immich-public-proxy/pull/205
 */
app.post('/:shareType(share|s)/:key/:mode(download)?', (req, res) => {
  res.redirect(303, req.originalUrl)
})

/*
 * [ROUTE] This is the direct link to a photo or video asset
 */
app.get('/share/:type(photo|video)/:key/:id/:size?', decodeCookie, asyncHandler(async (req, res) => {
  // Add the headers configured in config.json (most likely `cache-control`)
  addResponseHeaders(res)

  // Validate the size parameter
  if (req.params.size && !Object.values(ImageSize).includes(req.params.size as ImageSize)) {
    respondToInvalidRequest(res, 404, 'Invalid size parameter ' + req.path)
    return
  }

  // Resolve the share + asset (this is a `/share/...` route, always key auth).
  // The resolved asset gives assetBuffer access to originalMimeType and
  // originalFileName (needed for Content-Disposition and for requiresOriginal
  // to recognise videos/animated images and bypass the preview downgrade).
  const resolved = await resolveSharedAsset(req, KeyType.key, req.params.type === 'video')
  if (!resolved.ok) {
    // Password-protected: redirect to the share page so the visitor gets the
    // unlock prompt, rather than returning an error.
    if (resolved.passwordRequired) {
      res.redirect('/share/' + req.params.key)
      return
    }
    respondToInvalidRequest(res, resolved.status, resolved.reason)
    return
  }
  const asset: Asset = {
    ...resolved.asset,
    type: req.params.type === 'video' ? AssetType.video : resolved.asset.type
  }

  const request = {
    req,
    key: req.params.key,
    range: req.headers.range || ''
  }
  await assetBuffer(request, res, asset, req.params.size, resolved.link, req.params.type === 'video')
}))

/*
 * [ROUTE] On-demand per-asset metadata for lazy album items.
 *
 * Album shares enumerate their assets from the timeline API, which yields
 * grid-only data (no exif / filename / description). When such an item opens
 * in the lightbox, the client fetches its detail from here. The id is
 * validated against the share's asset set (defence in depth - Immich also
 * enforces this via the share key) before we fetch `GET /assets/:id`.
 */
app.get('/:shareType(share|s)/meta/:key/:id', decodeCookie, asyncHandler(async (req, res) => {
  addResponseHeaders(res)

  const resolved = await resolveSharedAsset(req, getKeyTypeFromShare(req.params.shareType))
  if (!resolved.ok) {
    respondToInvalidRequest(res, resolved.status, resolved.reason)
    return
  }

  const detail = await fetchAssetDetail(resolved.asset)
  if (!detail) {
    respondToInvalidRequest(res, 404, 'Asset detail unavailable for ' + req.params.id)
    return
  }

  res.json(buildAssetMetadata(detail, resolved.link))
}))

/*
 * [ROUTE] Home page
 *
 * It was requested here to have *something* on the home page:
 * https://github.com/alangrainger/immich-public-proxy/discussions/19
 *
 * If you don't want to see this, set showHomePage as false in your config.json:
 * https://github.com/alangrainger/immich-public-proxy?tab=readme-ov-file#immich-public-proxy-options
 */
if (getConfigOption('ipp.showHomePage', true)) {
  app.get(/^\/(|share)\/*$/, (_req, res) => {
    addResponseHeaders(res)
    res.send(renderPage(h(Home, {})))
  })
}

/*
 * [FORK] Upload routes. Registered last, immediately before the catch-all, so
 * upstream's own route table is unaffected. The whole feature is off unless
 * `ipp.upload.enabled` is true - see app/src/upload/route.ts.
 */
mountUpload(app, decodeCookie)

/*
 * Send a 404 for all other routes
 */
app.get('*', (req, res) => {
  respondToInvalidRequest(res, 404, 'Invalid route ' + req.path)
})

/*
 * Terminal error middleware: any throw/rejection inside a route (routed here
 * by asyncHandler) is logged and answered per the 404 privacy policy, instead
 * of escaping to process level.
 */
app.use(errorHandler)

// Send the correct process error code for any uncaught exceptions
// so that Docker can gracefully restart the container
process.on('uncaughtException', (err) => {
  console.error('There was an uncaught error', err)
  server.close()
  process.exit(1)
})
// Log-only: with asyncHandler routing request errors into errorHandler, a
// stray rejection from a background task (the version check, etc.) is not
// worth killing every in-flight request for.
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason)
})
process.on('SIGTERM', () => {
  console.log('Received SIGTERM. Gracefully shutting down...')
  server.close()
  process.exit(0)
})

// Start the ExpressJS server
const port = Number(process.env.IPP_PORT) || 3000
const server = app.listen(port, () => {
  console.log(dayjs().format() + ' Server started on port ' + port)
  // Bail out early if the Immich server is older than IPP supports, rather
  // than silently serving broken album shares. Unknown/unreachable is
  // tolerated (logs a warning and continues) - see enforceMinimumImmichVersion.
  enforceMinimumImmichVersion().catch(e => console.error('Immich version check failed:', e))
  // [FORK] State the fork's posture explicitly at startup.
  //
  // Both of these are invisible failures otherwise: uploads silently absent
  // because the mounted config.json predates this fork and has no ipp.upload
  // block, or Secure cookies silently unavailable behind a reverse proxy. A
  // visitor hitting either gets no error that explains anything, so the only
  // useful place to say it is here.
  reportUploadStatus()
  warnIfSecureCookiesUnreachable()
})
