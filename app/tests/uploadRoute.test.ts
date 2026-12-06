import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import type { Server } from 'http'
import { KeyType } from '../src/types'

/*
  Route-level tests for the upload endpoint.

  The property under test is ENUMERATION PARITY: a probe must not be able to
  tell "uploads are disabled", "no such share" and "this share doesn't allow
  uploads" apart. Each of those is a different internal state and they must all
  answer identically, or the endpoint becomes an oracle for which share keys
  exist on the instance.
*/

const share = {
  key: 'k'.repeat(67),
  keyType: KeyType.key,
  type: 'ALBUM',
  assets: [],
  expiresAt: null,
  allowUpload: true
}

// Stub the Immich client so no network is touched. `getShareByKey` is the only
// function the gates call before the body is read.
const getShareByKey = vi.fn()
vi.mock('../src/immich', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/immich')>()
  return {
    ...actual,
    getShareByKey: (...args: unknown[]) => getShareByKey(...args)
  }
})

let server: Server
let baseUrl: string

async function startApp () {
  const { mountUpload } = await import('../src/upload/route')
  const app = express()
  app.use(express.json())
  // A no-op stand-in for index.ts's decodeCookie; these tests never exercise
  // password-protected shares, which have their own coverage.
  mountUpload(app, (_req, _res, next) => next())
  await new Promise<void>(resolve => {
    server = app.listen(0, () => resolve())
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  baseUrl = `http://127.0.0.1:${port}`
}

function configure (config: object) {
  process.env.CONFIG = JSON.stringify(config)
}

/** POST a token-bearing multipart request, as the real client would. */
async function postUpload (key: string, token = 'x', body?: FormData) {
  const form = body || new FormData()
  if (!body) form.append('assetData', new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xe0])]), 'a.jpg')
  return fetch(`${baseUrl}/share/${key}/upload`, {
    method: 'POST',
    headers: { 'X-IPP-Upload-Token': token, 'Sec-Fetch-Site': 'same-origin' },
    body: form
  })
}

beforeEach(async () => {
  vi.resetModules()
  getShareByKey.mockReset()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(async () => {
  await new Promise<void>(resolve => server?.close(() => resolve()))
  delete process.env.CONFIG
  vi.restoreAllMocks()
})

describe('enumeration parity', () => {
  it('answers 404 when uploads are disabled in config', async () => {
    configure({ ipp: { upload: { enabled: false } } })
    const { loadConfig } = await import('../src/config/loader')
    loadConfig()
    await startApp()
    getShareByKey.mockResolvedValue({ valid: true, link: share })

    const res = await postUpload(share.key)
    expect(res.status).toBe(404)
  })

  it('answers 404 for a share that does not exist', async () => {
    configure({ ipp: { upload: { enabled: true, csrf: false } } })
    const { loadConfig } = await import('../src/config/loader')
    loadConfig()
    await startApp()
    getShareByKey.mockResolvedValue({ valid: false })

    const res = await postUpload(share.key)
    expect(res.status).toBe(404)
  })

  it('answers 404 for a real share whose Immich link forbids uploads', async () => {
    configure({ ipp: { upload: { enabled: true, csrf: false } } })
    const { loadConfig } = await import('../src/config/loader')
    loadConfig()
    await startApp()
    getShareByKey.mockResolvedValue({ valid: true, link: { ...share, allowUpload: false } })

    const res = await postUpload(share.key)
    expect(res.status).toBe(404)
  })

  it('answers 404 for a malformed share key', async () => {
    configure({ ipp: { upload: { enabled: true, csrf: false } } })
    const { loadConfig } = await import('../src/config/loader')
    loadConfig()
    await startApp()

    const res = await postUpload('not a valid key!!')
    expect(res.status).toBe(404)
    // The share lookup must not even be attempted for a key that cannot be one.
    expect(getShareByKey).not.toHaveBeenCalled()
  })
})

describe('CSRF and origin gates', () => {
  beforeEach(async () => {
    configure({ ipp: { upload: { enabled: true, csrf: true } } })
    const { loadConfig } = await import('../src/config/loader')
    loadConfig()
    await startApp()
    getShareByKey.mockResolvedValue({ valid: true, link: share })
  })

  it('refuses a request with no upload token', async () => {
    const form = new FormData()
    form.append('assetData', new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xe0])]), 'a.jpg')
    const res = await fetch(`${baseUrl}/share/${share.key}/upload`, { method: 'POST', body: form })
    expect(res.status).toBe(404)
  })

  it('refuses a forged upload token', async () => {
    const res = await postUpload(share.key, 'totally.forged')
    expect(res.status).toBe(404)
  })

  it('refuses a cross-site request outright', async () => {
    const { mintCsrfToken } = await import('../src/upload/guard')
    const form = new FormData()
    form.append('assetData', new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xe0])]), 'a.jpg')
    const res = await fetch(`${baseUrl}/share/${share.key}/upload`, {
      method: 'POST',
      headers: {
        'X-IPP-Upload-Token': mintCsrfToken(share.key),
        'Sec-Fetch-Site': 'cross-site'
      },
      body: form
    })
    expect(res.status).toBe(404)
  })
})

describe('content gate at route level', () => {
  beforeEach(async () => {
    configure({ ipp: { upload: { enabled: true, csrf: false } } })
    const { loadConfig } = await import('../src/config/loader')
    loadConfig()
    await startApp()
    getShareByKey.mockResolvedValue({ valid: true, link: share })
  })

  it('rejects an HTML document wearing a .jpg name, without contacting Immich', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const form = new FormData()
    form.append('assetData', new Blob([Buffer.from('<!DOCTYPE html><script>x</script>')]), 'evil.jpg')

    const res = await postUpload(share.key, 'x', form)
    expect(res.status).toBe(200)
    const body = await res.json()
    // The request succeeds; the FILE is rejected, with a reason for the user.
    expect(body.created).toBe(0)
    expect(body.results[0].status).toBe('rejected')
    // Nothing was ever sent upstream - the file died at our gate.
    const upstreamCalls = fetchSpy.mock.calls.filter(call => String(call[0]).includes('/api/assets'))
    expect(upstreamCalls).toHaveLength(0)
  })

  it('rejects a disallowed extension before reading the file', async () => {
    const form = new FormData()
    form.append('assetData', new Blob([Buffer.from('MZ')]), 'payload.exe')

    const res = await postUpload(share.key, 'x', form)
    const body = await res.json()
    expect(body.created).toBe(0)
    expect(body.results[0].status).toBe('rejected')
    expect(body.results[0].message).toContain('.exe')
  })
})

describe('rate limiting', () => {
  it('refuses once the per-IP budget is spent', async () => {
    configure({ ipp: { upload: { enabled: true, csrf: false, rateLimit: { perIp: 2, windowSec: 600 } } } })
    const { loadConfig } = await import('../src/config/loader')
    loadConfig()
    await startApp()
    getShareByKey.mockResolvedValue({ valid: true, link: share })

    await postUpload(share.key)
    await postUpload(share.key)
    const third = await postUpload(share.key)
    expect(third.status).toBe(429)
    expect(third.headers.get('retry-after')).toBeTruthy()
  })
})
