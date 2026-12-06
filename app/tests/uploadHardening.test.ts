import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../src/config/loader'
import { decrypt, encrypt } from '../src/encrypt'
import { probeConfig, disallowedProbedCodec } from '../src/upload/probe'
import { validCaptureTime } from '../src/upload/immichUpload'

/*
  Regression cover for the second audit pass (findings F3-F7 and A1).
  Each test names the finding it pins down, so a future change that reopens one
  fails with an explanation rather than a mystery.
*/

afterEach(() => {
  delete process.env.CONFIG
  delete process.env.PUBLIC_BASE_URL
  loadConfig()
  vi.restoreAllMocks()
})

describe('A1 - authenticated session encryption', () => {
  it('round-trips a payload', () => {
    const payload = JSON.stringify({ password: 'secret', expires: '2030-01-01' })
    expect(decrypt(encrypt(payload))).toBe(payload)
  })

  it('produces an authentication tag', () => {
    expect(encrypt('x').at).toMatch(/^[0-9a-f]{32}$/)
  })

  it('REFUSES a payload with no tag', () => {
    // A pre-GCM or stripped payload is unauthenticated. Accepting it would
    // reinstate exactly the malleability the GCM move removed.
    const valid = encrypt('hello')
    expect(decrypt({ iv: valid.iv, cr: valid.cr })).toBe('')
  })

  it('REFUSES a tampered ciphertext instead of returning altered plaintext', () => {
    // The whole point of GCM over CBC: modification is DETECTED, where CBC
    // would have silently produced different plaintext.
    const valid = encrypt('the quick brown fox jumps over the lazy dog')
    const flipped = valid.cr.slice(0, 8) + (valid.cr[8] === 'a' ? 'b' : 'a') + valid.cr.slice(9)
    expect(decrypt({ ...valid, cr: flipped })).toBe('')
  })

  it('refuses a swapped authentication tag', () => {
    const a = encrypt('payload one')
    const b = encrypt('payload two')
    expect(decrypt({ iv: a.iv, cr: a.cr, at: b.at })).toBe('')
  })

  it('refuses a replayed IV from a different message', () => {
    const a = encrypt('payload one')
    const b = encrypt('payload two')
    expect(decrypt({ iv: b.iv, cr: a.cr, at: a.at })).toBe('')
  })

  it('returns empty for garbage rather than throwing', () => {
    expect(decrypt({ iv: 'zz', cr: 'zz', at: 'zz' })).toBe('')
  })
})

describe('F5 - client-supplied capture time is bounded', () => {
  it('accepts a plausible ISO timestamp', () => {
    expect(validCaptureTime('2024-06-01T12:00:00.000Z')).toBe('2024-06-01T12:00:00.000Z')
  })

  it('rejects a far-future timestamp', () => {
    // Otherwise an uploader could park a photo at the top of a date-sorted
    // gallery forever.
    expect(validCaptureTime('3000-01-01T00:00:00.000Z')).toBeNull()
  })

  it('tolerates modest clock skew', () => {
    const soon = new Date(Date.now() + 60_000).toISOString()
    expect(validCaptureTime(soon)).not.toBeNull()
  })

  it('rejects non-strings, over-long input and nonsense', () => {
    expect(validCaptureTime(12345)).toBeNull()
    expect(validCaptureTime(['2024-01-01'])).toBeNull()
    expect(validCaptureTime('x'.repeat(200))).toBeNull()
    expect(validCaptureTime('not a date')).toBeNull()
    expect(validCaptureTime(undefined)).toBeNull()
  })
})

describe('pre-flight probe configuration', () => {
  it('is disabled by default', () => {
    loadConfig()
    expect(probeConfig().enabled).toBe(false)
  })

  it('fails CLOSED by default once enabled', () => {
    // "The sandbox could not run" must never quietly mean "the file is fine".
    process.env.CONFIG = JSON.stringify({ ipp: { upload: { probe: { enabled: true } } } })
    loadConfig()
    const config = probeConfig()
    expect(config.enabled).toBe(true)
    expect(config.failClosed).toBe(true)
  })

  it('clamps an absurd timeout and memory limit to sane floors', () => {
    process.env.CONFIG = JSON.stringify({
      ipp: { upload: { probe: { enabled: true, timeoutMs: -1, maxMemoryMb: 0 } } }
    })
    loadConfig()
    const config = probeConfig()
    expect(config.timeoutMs).toBeGreaterThanOrEqual(1000)
    expect(config.maxMemoryMb).toBeGreaterThanOrEqual(64)
  })

  it('rejects a probed codec outside the allowlist', () => {
    expect(disallowedProbedCodec(['h264', 'aac'])).toBeNull()
    expect(disallowedProbedCodec(['h264', 'rv40'])).toBe('rv40')
  })
})

describe('F7 - the Host header is not trusted alongside PUBLIC_BASE_URL', () => {
  it('accepts only PUBLIC_BASE_URL when it is set', async () => {
    const { isSameOrigin } = await import('../src/upload/guard')
    process.env.PUBLIC_BASE_URL = 'https://gallery.example'
    // An attacker controls BOTH the Host and Origin headers, so a check that
    // compares them to each other can always be satisfied. With
    // PUBLIC_BASE_URL set, Host must not contribute at all.
    const forged = {
      headers: { origin: 'https://evil.example', host: 'evil.example' },
      protocol: 'https',
      ip: '203.0.113.1'
    } as never
    expect(isSameOrigin(forged)).toBe(false)
  })

  it('refuses everything when PUBLIC_BASE_URL is malformed', async () => {
    const { isSameOrigin } = await import('../src/upload/guard')
    process.env.PUBLIC_BASE_URL = 'not a url'
    const req = {
      headers: { origin: 'https://evil.example', host: 'evil.example' },
      protocol: 'https',
      ip: '203.0.113.1'
    } as never
    // A malformed value must not silently downgrade to the weaker comparison.
    expect(isSameOrigin(req)).toBe(false)
  })
})
