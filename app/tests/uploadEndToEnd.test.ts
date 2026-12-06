import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import type { Server } from 'http'
import { KeyType } from '../src/types'

/*
  The happy path, end to end: a real JPEG goes in, and a stand-in Immich
  receives a well-formed multipart upload carrying the right bytes.

  This is the test whose absence let a broken upload path ship. Everything else
  proves the gates REFUSE what they should; nothing proved an upload actually
  works. It runs the real route, the real busboy pipeline, the real temp-file
  staging, the real content gates and the real outgoing FormData against an HTTP
  server pretending to be Immich - so a regression anywhere in that chain fails
  here rather than in production.
*/

/** A minimal but structurally valid JPEG: SOI, APP0/JFIF, SOF0, SOS, EOI. */
function makeJpeg (width = 64, height = 48): Buffer {
  const app0 = Buffer.concat([
    Buffer.from([0xff, 0xe0, 0x00, 0x10]),
    Buffer.from('JFIF\0', 'latin1'),
    Buffer.from([0x01, 0x02, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00])
  ])
  // Exactly 19 bytes: 2 marker + 17 declared length. Allocating more leaves
  // stray zeros after the segment, which is a malformed JPEG.
  const sof0 = Buffer.alloc(19)
  sof0.writeUInt8(0xff, 0); sof0.writeUInt8(0xc0, 1)
  sof0.writeUInt16BE(17, 2) // length
  sof0.writeUInt8(8, 4) // precision
  sof0.writeUInt16BE(height, 5)
  sof0.writeUInt16BE(width, 7)
  sof0.writeUInt8(3, 9) // components
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00])
  const scan = Buffer.alloc(512, 0x7f)
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]), app0, sof0, sos, scan, Buffer.from([0xff, 0xd9])
  ])
}

const share = {
  key: 'k'.repeat(67),
  keyType: KeyType.key,
  type: 'ALBUM',
  assets: [],
  expiresAt: null,
  allowUpload: true
}

const getShareByKey = vi.fn()
vi.mock('../src/immich', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/immich')>()
  return { ...actual, getShareByKey: (...a: unknown[]) => getShareByKey(...a) }
})

let ipp: Server
let immich: Server
let ippUrl: string
/** Everything the fake Immich saw, so the test can assert on it. */
let received: Array<{ url: string, checksum: string | undefined, body: Buffer }>

async function listen (app: express.Express): Promise<{ server: Server, url: string }> {
  const server = await new Promise<Server>(resolve => {
    const s = app.listen(0, () => resolve(s))
  })
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return { server, url: `http://127.0.0.1:${port}` }
}

beforeEach(async () => {
  vi.resetModules()
  received = []
  getShareByKey.mockReset()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})

  // --- a stand-in Immich that accepts POST /api/assets ---------------------
  const fake = express()
  fake.post('/api/assets', (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      received.push({
        url: req.originalUrl,
        checksum: req.headers['x-immich-checksum'] as string | undefined,
        body: Buffer.concat(chunks)
      })
      res.status(201).json({ id: 'new-asset-id', status: 'created' })
    })
  })
  const immichListener = await listen(fake)
  immich = immichListener.server
  process.env.IMMICH_URL = immichListener.url

  process.env.CONFIG = JSON.stringify({ ipp: { upload: { enabled: true, csrf: false } } })
  const { loadConfig } = await import('../src/config/loader')
  loadConfig()

  const { mountUpload } = await import('../src/upload/route')
  const app = express()
  mountUpload(app, (_q, _s, next) => next())
  // Surface anything the route throws, instead of express's bare 500.
  app.use((err: Error, _q: express.Request, res: express.Response, _n: express.NextFunction) => {
    console.error('ROUTE THREW:', err?.stack || err)
    res.status(500).json({ error: String(err?.message || err) })
  })
  const ippListener = await listen(app)
  ipp = ippListener.server
  ippUrl = ippListener.url

  getShareByKey.mockResolvedValue({ valid: true, link: share })
})

afterEach(async () => {
  await new Promise<void>(resolve => ipp?.close(() => resolve()))
  await new Promise<void>(resolve => immich?.close(() => resolve()))
  delete process.env.CONFIG
  delete process.env.IMMICH_URL
  vi.restoreAllMocks()
})

function upload (bytes: Buffer, name: string) {
  const form = new FormData()
  form.append('assetData', new Blob([bytes]), name)
  return fetch(`${ippUrl}/share/${share.key}/upload`, {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': 'same-origin' },
    body: form
  })
}

describe('a real upload, end to end', () => {
  it('accepts a valid JPEG and forwards it to Immich', async () => {
    const jpeg = makeJpeg()
    const res = await upload(jpeg, 'holiday.jpg')

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(true)
    expect(body.created).toBe(1)
    expect(body.results[0].status).toBe('created')

    // Immich was actually called, exactly once.
    expect(received).toHaveLength(1)
  })

  it('authenticates to Immich with the SHARE KEY, never an API key', async () => {
    await upload(makeJpeg(), 'photo.jpg')
    // The security claim the whole fork rests on: the only credential presented
    // is the visitor's own share key, as a query parameter.
    expect(received[0].url).toContain('key=' + share.key)
    expect(received[0].body.toString('latin1')).not.toContain('x-api-key')
  })

  it('delivers the file bytes intact', async () => {
    const jpeg = makeJpeg(120, 80)
    await upload(jpeg, 'photo.jpg')
    // The payload must contain the original bytes verbatim - this is what the
    // req.on('data') flowing-mode bug silently corrupted.
    expect(received[0].body.includes(jpeg)).toBe(true)
  })

  it('sends the sha1 checksum so Immich can dedupe cheaply', async () => {
    const jpeg = makeJpeg()
    const { createHash } = await import('crypto')
    const expected = createHash('sha1').update(jpeg).digest('hex')
    await upload(jpeg, 'photo.jpg')
    expect(received[0].checksum).toBe(expected)
  })

  it('sends the fields older Immich versions require', async () => {
    await upload(makeJpeg(), 'photo.jpg')
    const text = received[0].body.toString('latin1')
    // Required on Immich 1.x, ignored by 3.x - what keeps one build working
    // across both.
    expect(text).toContain('deviceAssetId')
    expect(text).toContain('deviceId')
    expect(text).toContain('fileCreatedAt')
  })

  it('sanitises the filename it hands Immich', async () => {
    await upload(makeJpeg(), '../../etc/pass‮gpj.jpg')
    const text = received[0].body.toString('latin1')
    expect(text).not.toContain('../')
    expect(text).not.toContain('‮')
  })

  it('reports a duplicate as a duplicate, not a failure', async () => {
    // Immich answers 200 + status:duplicate when it already has the checksum.
    const fakeDup = express()
    fakeDup.post('/api/assets', (_req, res) => res.status(200).json({ id: 'existing', status: 'duplicate' }))
    await new Promise<void>(resolve => immich.close(() => resolve()))
    const listener = await listen(fakeDup)
    immich = listener.server
    process.env.IMMICH_URL = listener.url

    const res = await upload(makeJpeg(), 'again.jpg')
    const body = await res.json()
    expect(body.results[0].status).toBe('duplicate')
    expect(body.created).toBe(0)
  })

  it('does NOT forward a file that fails the content gates', async () => {
    const res = await upload(Buffer.from('<!DOCTYPE html><script>x</script>'), 'evil.jpg')
    const body = await res.json()
    expect(body.results[0].status).toBe('rejected')
    expect(received).toHaveLength(0)
  })
})
