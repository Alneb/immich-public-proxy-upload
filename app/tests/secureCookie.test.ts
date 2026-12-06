import { afterEach, describe, expect, it } from 'vitest'
import { Request } from 'express-serve-static-core'
import { loadConfig } from '../src/config/loader'
import { shouldUseSecureCookies, trustProxySetting } from '../src/security/headers'

/*
  Regression cover for the worst bug this fork has shipped.

  An earlier version derived the session cookie's `secure` flag from
  PUBLIC_BASE_URL. Behind a TLS-terminating reverse proxy with `trust proxy`
  off - the default - Express reports the request as http, and the `cookies`
  library refuses to write a Secure cookie onto a connection it believes is
  plaintext. The write failed inside cookie-session's response hook, so the
  unlock endpoint answered 200 with NO Set-Cookie: the password was accepted
  and instantly forgotten, and password-protected shares could never be
  unlocked. Silently, on every deployment behind a reverse proxy.

  The rule these tests pin down: the flag tracks what Express can CONFIRM
  (`req.secure`), never what PUBLIC_BASE_URL claims.
*/

function request (secure: boolean): Request {
  return { secure, headers: {}, protocol: secure ? 'https' : 'http' } as unknown as Request
}

afterEach(() => {
  delete process.env.CONFIG
  delete process.env.PUBLIC_BASE_URL
  loadConfig()
})

function withConfig (config: object) {
  process.env.CONFIG = JSON.stringify(config)
  loadConfig()
}

describe('session cookie secure flag', () => {
  it('is NOT set when Express reports an insecure request, however https PUBLIC_BASE_URL looks', () => {
    // The exact failing scenario. Asking for Secure here does not protect
    // anything - it throws and drops the cookie, which is strictly worse.
    process.env.PUBLIC_BASE_URL = 'https://photos.example.com'
    loadConfig()
    expect(shouldUseSecureCookies(request(false))).toBe(false)
  })

  it('is set when Express confirms the request is secure', () => {
    process.env.PUBLIC_BASE_URL = 'https://photos.example.com'
    loadConfig()
    expect(shouldUseSecureCookies(request(true))).toBe(true)
  })

  it('an explicit true does not override what Express can confirm', () => {
    // Honouring a forced `true` would reintroduce the silent-drop bug for
    // anyone who sets it while behind an untrusted proxy.
    withConfig({ ipp: { secureCookies: true } })
    expect(shouldUseSecureCookies(request(false))).toBe(false)
    expect(shouldUseSecureCookies(request(true))).toBe(true)
  })

  it('an explicit false always wins', () => {
    withConfig({ ipp: { secureCookies: false } })
    expect(shouldUseSecureCookies(request(true))).toBe(false)
  })

  it('works on plain http with no PUBLIC_BASE_URL, exactly as upstream did', () => {
    loadConfig()
    expect(shouldUseSecureCookies(request(false))).toBe(false)
  })
})

describe('trustProxy is what makes Secure cookies reachable behind a proxy', () => {
  it('defaults to off, so X-Forwarded-For is never believed by accident', () => {
    loadConfig()
    expect(trustProxySetting()).toBe(false)
  })

  it('accepts the shapes Express accepts', () => {
    withConfig({ ipp: { trustProxy: true } })
    expect(trustProxySetting()).toBe(true)
    withConfig({ ipp: { trustProxy: 1 } })
    expect(trustProxySetting()).toBe(1)
    withConfig({ ipp: { trustProxy: '10.0.0.0/8' } })
    expect(trustProxySetting()).toBe('10.0.0.0/8')
  })

  it('falls back to off for a nonsense value rather than trusting everything', () => {
    withConfig({ ipp: { trustProxy: { nonsense: true } } })
    expect(trustProxySetting()).toBe(false)
  })
})
