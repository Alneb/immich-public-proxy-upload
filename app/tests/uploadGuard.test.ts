import { afterEach, describe, expect, it, vi } from 'vitest'
import { Request } from 'express-serve-static-core'
import { canUpload, isSameOrigin, mintCsrfToken, verifyCsrfToken } from '../src/upload/guard'
import { RateLimiter } from '../src/upload/limits'
import { loadConfig } from '../src/config/loader'
import { KeyType, SharedLink } from '../src/types'

/*
  The authorisation gate. Every test here asserts a FAIL-CLOSED property: the
  question is never "does the happy path work" but "does the wrong input get
  refused".
*/

function withConfig (config: object) {
  process.env.CONFIG = JSON.stringify(config)
  loadConfig()
}

function share (overrides: Partial<SharedLink> = {}): SharedLink {
  return {
    key: 'a'.repeat(67),
    keyType: KeyType.key,
    type: 'ALBUM',
    assets: [],
    expiresAt: null,
    ...overrides
  }
}

function request (headers: Record<string, string> = {}): Request {
  return {
    headers,
    protocol: 'https',
    ip: '203.0.113.10'
  } as unknown as Request
}

afterEach(() => {
  delete process.env.CONFIG
  delete process.env.PUBLIC_BASE_URL
  loadConfig()
  vi.restoreAllMocks()
})

describe('canUpload - the two independent gates', () => {
  it('refuses when the operator has not enabled uploads, even if Immich allows them', () => {
    withConfig({ ipp: { upload: { enabled: false } } })
    expect(canUpload(share({ allowUpload: true }))).toBe(false)
  })

  it('refuses when Immich does not allow uploads, even if the operator enabled them', () => {
    withConfig({ ipp: { upload: { enabled: true } } })
    expect(canUpload(share({ allowUpload: false }))).toBe(false)
  })

  it('refuses when the share says nothing about uploads at all', () => {
    // An absent allowUpload must read as "no". Older Immich versions and IPP's
    // own fixtures omit the field entirely.
    withConfig({ ipp: { upload: { enabled: true } } })
    expect(canUpload(share())).toBe(false)
  })

  it('allows only when BOTH gates are open', () => {
    withConfig({ ipp: { upload: { enabled: true } } })
    expect(canUpload(share({ allowUpload: true }))).toBe(true)
  })

  it('treats a non-boolean config value as off', () => {
    // An operator writing "enabled": "yes" must not get uploads switched on.
    withConfig({ ipp: { upload: { enabled: 'yes' } } })
    expect(canUpload(share({ allowUpload: true }))).toBe(false)
  })
})

describe('CSRF token', () => {
  it('accepts a token for the share it was minted for', () => {
    withConfig({ ipp: { upload: { csrf: true } } })
    const key = 'b'.repeat(67)
    expect(verifyCsrfToken(mintCsrfToken(key), key)).toBe(true)
  })

  it('REFUSES a valid token issued for a different share', () => {
    // Otherwise anyone holding one share could upload to any other.
    withConfig({ ipp: { upload: { csrf: true } } })
    expect(verifyCsrfToken(mintCsrfToken('b'.repeat(67)), 'c'.repeat(67))).toBe(false)
  })

  it('refuses an expired token', () => {
    withConfig({ ipp: { upload: { csrf: true } } })
    const key = 'd'.repeat(67)
    const token = mintCsrfToken(key)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 7 * 60 * 60 * 1000)
    expect(verifyCsrfToken(token, key)).toBe(false)
  })

  it('refuses a token with a tampered MAC', () => {
    withConfig({ ipp: { upload: { csrf: true } } })
    const key = 'e'.repeat(67)
    const [expires] = mintCsrfToken(key).split('.')
    expect(verifyCsrfToken(expires + '.forged', key)).toBe(false)
  })

  it('refuses a token whose expiry was extended without re-signing', () => {
    withConfig({ ipp: { upload: { csrf: true } } })
    const key = 'f'.repeat(67)
    const [, mac] = mintCsrfToken(key).split('.')
    const future = Date.now() + 99 * 60 * 60 * 1000
    expect(verifyCsrfToken(future + '.' + mac, key)).toBe(false)
  })

  it('refuses empty and malformed tokens', () => {
    withConfig({ ipp: { upload: { csrf: true } } })
    const key = 'g'.repeat(67)
    expect(verifyCsrfToken('', key)).toBe(false)
    expect(verifyCsrfToken('garbage', key)).toBe(false)
    expect(verifyCsrfToken('...', key)).toBe(false)
  })
})

describe('same-origin check', () => {
  it('trusts Sec-Fetch-Site over Origin when the browser sends it', () => {
    expect(isSameOrigin(request({ 'sec-fetch-site': 'same-origin' }))).toBe(true)
    expect(isSameOrigin(request({ 'sec-fetch-site': 'cross-site' }))).toBe(false)
    expect(isSameOrigin(request({ 'sec-fetch-site': 'same-site' }))).toBe(false)
  })

  it('rejects a cross-site request even when Origin claims otherwise', () => {
    // Sec-Fetch-Site is set by the browser and cannot be forged by page JS,
    // so it must win over the Origin header when both are present.
    const req = request({ 'sec-fetch-site': 'cross-site', origin: 'https://gallery.example' })
    process.env.PUBLIC_BASE_URL = 'https://gallery.example'
    expect(isSameOrigin(req)).toBe(false)
  })

  it('falls back to Origin against PUBLIC_BASE_URL', () => {
    process.env.PUBLIC_BASE_URL = 'https://gallery.example'
    expect(isSameOrigin(request({ origin: 'https://gallery.example' }))).toBe(true)
    expect(isSameOrigin(request({ origin: 'https://evil.example' }))).toBe(false)
  })

  it('falls back to the request host when PUBLIC_BASE_URL is unset', () => {
    expect(isSameOrigin(request({ origin: 'https://host.example', host: 'host.example' }))).toBe(true)
    expect(isSameOrigin(request({ origin: 'https://evil.example', host: 'host.example' }))).toBe(false)
  })

  it('rejects the opaque "null" origin', () => {
    // A sandboxed iframe, a data: URL, or a redirected cross-origin request
    // sends Origin: null. It matches nothing we serve, so it must be refused -
    // treating it as "no origin header" would hand exactly those contexts the
    // bypass this check exists to close.
    process.env.PUBLIC_BASE_URL = 'https://gallery.example'
    expect(isSameOrigin(request({ origin: 'null' }))).toBe(false)
  })

  it('allows a request with no origin signals at all', () => {
    // curl and scripts send neither header and are not the CSRF threat; the
    // CSRF token is what governs them.
    expect(isSameOrigin(request({}))).toBe(true)
  })
})

describe('RateLimiter', () => {
  it('allows up to the limit then refuses', () => {
    const limiter = new RateLimiter(60)
    for (let i = 0; i < 5; i++) expect(limiter.check('ip', 5, 0).allowed).toBe(true)
    const verdict = limiter.check('ip', 5, 0)
    expect(verdict.allowed).toBe(false)
    expect(verdict.reason).toContain('rate limit')
    expect(verdict.retryAfter).toBeGreaterThan(0)
  })

  it('keys are independent', () => {
    const limiter = new RateLimiter(60)
    limiter.check('a', 1, 0)
    expect(limiter.check('a', 1, 0).allowed).toBe(false)
    expect(limiter.check('b', 1, 0).allowed).toBe(true)
  })

  it('enforces a byte budget separately from the request count', () => {
    const limiter = new RateLimiter(60)
    expect(limiter.check('ip', 100, 1000, 900).allowed).toBe(true)
    // Under the request count, over the byte budget: must still refuse.
    expect(limiter.check('ip', 100, 1000, 900).allowed).toBe(false)
  })

  it('charges bytes after the fact so a lying Content-Length cannot evade it', () => {
    const limiter = new RateLimiter(60)
    limiter.check('ip', 100, 1000, 0)
    limiter.charge('ip', 5000)
    expect(limiter.check('ip', 100, 1000, 1).allowed).toBe(false)
  })

  it('rolls over when the window expires', () => {
    const limiter = new RateLimiter(1)
    limiter.check('ip', 1, 0)
    expect(limiter.check('ip', 1, 0).allowed).toBe(false)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000)
    expect(limiter.check('ip', 1, 0).allowed).toBe(true)
  })

  it('reset clears a key', () => {
    const limiter = new RateLimiter(60)
    limiter.check('ip', 1, 0)
    limiter.reset('ip')
    expect(limiter.check('ip', 1, 0).allowed).toBe(true)
  })
})
