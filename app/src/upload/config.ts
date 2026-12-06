import { getConfigOption, getNumericConfigOption } from '../config/access'

/*
  Typed reads of the `ipp.upload.*` config tree.

  Everything in here is deliberately fail-closed: a missing, malformed or
  hostile config value resolves to the SAFEST option, never the permissive one.
  `getConfigOption` returns `unknown` straight out of parsed JSON, so each
  getter below narrows it rather than trusting the shape - an operator who
  writes `"enabled": "yes"` gets uploads OFF, not a truthy string.
*/

const MB = 1024 * 1024

/**
 * Default accepted extensions: the common photo/video formats Immich handles.
 *
 * `.svg` is deliberately ABSENT even though Immich accepts it (see Immich's
 * `server/src/utils/mime-types.ts`, which maps `.svg` -> `image/svg`). SVG is
 * a script-carrying document format; accepting user-supplied SVG into a
 * library that IPP then serves back would hand an uploader stored XSS on the
 * share origin. `.xmp` (sidecar XML) is absent for the same reason.
 */
export const DEFAULT_EXTENSIONS = [
  'jpg', 'jpeg', 'png', 'webp', 'avif', 'gif', 'heic', 'heif', 'tif', 'tiff',
  'mp4', 'mov', 'webm', 'mkv', 'avi', '3gp', 'm4v'
]

/** Master switch. Uploads are off until an operator explicitly turns them on. */
export function uploadEnabled (): boolean {
  return getConfigOption('ipp.upload.enabled', false) === true
}

/**
 * Per-file ceiling, in bytes. Enforced by busboy AND re-checked after write.
 *
 * Default 4 GB: the point of this feature is people adding what they actually
 * shot, and a ten-minute 4K clip from a phone or an action camera is routinely
 * 3-4 GB. A limit that rejects those makes the feature feel broken.
 */
export function maxFileSize (): number {
  return Math.max(1, getNumericConfigOption('ipp.upload.maxFileSizeMb', 4096)) * MB
}

/**
 * How many files one request may carry.
 *
 * The browser client deliberately sends ONE FILE PER REQUEST (for real
 * per-file progress and retry), so this mostly bounds direct API callers.
 * The limit that actually governs a bulk upload from the UI is
 * `rateLimit.perIp`, which counts requests.
 */
export function maxFiles (): number {
  return Math.max(1, Math.floor(getNumericConfigOption('ipp.upload.maxFilesPerRequest', 50)))
}

/**
 * Ceiling on the whole request body. Checked against Content-Length before a
 * byte is read, and again by a running counter as bytes arrive (a chunked or
 * lying Content-Length must not be able to walk past it).
 */
export function maxRequestSize (): number {
  // Never below the per-file limit, or a single legal file could not be sent.
  const configured = Math.max(1, getNumericConfigOption('ipp.upload.maxRequestSizeMb', 8192)) * MB
  return Math.max(configured, maxFileSize())
}

/**
 * Total bytes that may be staged on disk at once, across ALL in-flight
 * requests. This is what stops concurrent uploads from filling the staging
 * volume, and it is the number to size that volume against.
 *
 * An explicit setting rather than a multiple of the request size: an operator
 * can reason about "how much scratch space am I giving this", where
 * "four times the request ceiling" is a quantity nobody can picture.
 */
export function maxStagingBytes (): number {
  const configured = getNumericConfigOption('ipp.upload.maxStagingMb', 16384) * MB
  // Must fit at least one maximal request, or nothing could ever be uploaded.
  return Math.max(configured, maxRequestSize())
}

/**
 * Accepted extensions, lowercased and stripped of any leading dot. A config
 * value that isn't an array of strings falls back to the defaults rather than
 * resolving to "allow everything".
 */
export function allowedExtensions (): Set<string> {
  const raw = getConfigOption('ipp.upload.allowedExtensions', DEFAULT_EXTENSIONS)
  const list = Array.isArray(raw) ? raw : DEFAULT_EXTENSIONS
  const cleaned = list
    .filter((e): e is string => typeof e === 'string')
    .map(e => e.trim().toLowerCase().replace(/^\.+/, ''))
    .filter(e => /^[a-z0-9]{1,10}$/.test(e))
  return new Set(cleaned.length ? cleaned : DEFAULT_EXTENSIONS)
}

/**
 * Require the file's magic bytes to agree with its extension. Defaults to ON;
 * only an explicit `false` disables it, so a typo can't silently open the door.
 */
export function requireMagicByteMatch (): boolean {
  return getConfigOption('ipp.upload.requireMagicByteMatch', true) !== false
}

/** Staging directory for in-flight uploads. Empty string means os.tmpdir(). */
export function tempDir (): string {
  const dir = getConfigOption('ipp.upload.tempDir', '')
  return typeof dir === 'string' ? dir : ''
}

/** Whether to demand the anti-CSRF token. Only an explicit `false` disables it. */
export function csrfEnabled (): boolean {
  return getConfigOption('ipp.upload.csrf', true) !== false
}

export interface RateLimitConfig {
  windowSec: number
  perIp: number
  perShare: number
  maxBytesPerIp: number
  globalConcurrency: number
}

export function rateLimitConfig (): RateLimitConfig {
  return {
    /*
      An hour is the natural window for "someone is uploading their album".
      With 10 minutes and 60 requests, a 500-photo album spent most of an hour
      sitting in a rate-limit backoff, because the client sends one file per
      request - so the request COUNT, not the file count, was the real limit.
    */
    windowSec: Math.max(1, getNumericConfigOption('ipp.upload.rateLimit.windowSec', 3600)),
    perIp: Math.max(1, getNumericConfigOption('ipp.upload.rateLimit.perIp', 2000)),
    perShare: Math.max(1, getNumericConfigOption('ipp.upload.rateLimit.perShare', 5000)),
    maxBytesPerIp: Math.max(1, getNumericConfigOption('ipp.upload.rateLimit.maxBytesPerIpMb', 65536)) * MB,
    globalConcurrency: Math.max(1, Math.floor(getNumericConfigOption('ipp.upload.rateLimit.globalConcurrency', 4)))
  }
}

/**
 * The optional upload PIN, as written in config. Empty string = no PIN.
 * Accepted forms are handled in `pin.ts`: plaintext, `sha256:<hex>`, or
 * `scrypt:<saltHex>:<hashHex>`.
 */
export function uploadPin (): string {
  const pin = getConfigOption('ipp.upload.pin', '')
  return typeof pin === 'string' ? pin.trim() : ''
}

export interface PinRateLimitConfig {
  windowSec: number
  maxAttemptsPerIp: number
  lockoutSec: number
}

export function pinRateLimitConfig (): PinRateLimitConfig {
  return {
    windowSec: Math.max(1, getNumericConfigOption('ipp.upload.pinRateLimit.windowSec', 900)),
    maxAttemptsPerIp: Math.max(1, getNumericConfigOption('ipp.upload.pinRateLimit.maxAttemptsPerIp', 10)),
    lockoutSec: Math.max(1, getNumericConfigOption('ipp.upload.pinRateLimit.lockoutSec', 900))
  }
}

/** Show the "N new items - refresh" pill after a successful batch. */
export function showUploadedImmediately (): boolean {
  return getConfigOption('ipp.upload.showUploadedImmediately', true) !== false
}

/**
 * Walk the container structure and verify every declared length before Immich's
 * parsers see the file. Defaults ON: it is pure-JS, needs no external tooling,
 * and it is the main defence against the malformed-input class of parser CVEs.
 * Only an explicit `false` turns it off.
 */
export function deepValidationEnabled (): boolean {
  return getConfigOption('ipp.upload.deepValidation', true) !== false
}

/**
 * Refuse files declaring a codec outside a small allowlist.
 *
 * ffmpeg ships several hundred decoders; Immich needs roughly ten. This is the
 * highest-leverage control available to a proxy, because it REMOVES reachable
 * surface rather than trying to inspect it: a CVE in a decoder an uploader
 * cannot invoke is not a vulnerability they can use.
 *
 * Defaults ON. An operator with an unusual library (old camcorder formats, say)
 * can turn it off, and the trade-off is documented.
 */
export function codecAllowlistEnabled (): boolean {
  return getConfigOption('ipp.upload.codecAllowlist', true) !== false
}

/**
 * The URL segment the upload endpoints live under: `/share/<key>/<segment>`.
 *
 * Configurable because "upload" is a word that infrastructure reacts to. A real
 * deployment was found where an edge proxy intercepted every URL ending in `/upload` for
 * GET and POST and served a canned error page - the request never reached IPP
 * at all, and no amount of configuration here could have helped. WAFs, CDN
 * rules and shared-hosting appliances all commonly special-case upload-looking
 * URLs.
 *
 * Renaming the segment sidesteps every one of those without touching their
 * infrastructure. It is not a security control - the path was never secret -
 * purely a way around someone else's routing.
 *
 * Restricted to a plain lowercase slug so it cannot introduce path traversal
 * or a route pattern of its own.
 */
export function uploadPathSegment (): string {
  const raw = getConfigOption('ipp.upload.path', 'upload')
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return /^[a-z0-9][a-z0-9-]{0,31}$/.test(value) ? value : 'upload'
}
