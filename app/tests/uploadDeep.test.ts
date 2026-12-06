import { afterEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Container } from '../src/upload/sniff'
import { deepValidate, disallowedCodec } from '../src/upload/deep'

/*
  Structural validation against parser 0-days.

  Each hostile case here reproduces the SHAPE that real ffmpeg / libvips /
  libpng CVEs are reached through: a length field the parser trusts which does
  not correspond to the bytes that actually exist. The point is not to match a
  specific CVE, it is that this whole class never reaches a C parser.
*/

const written: string[] = []

function tmp (buf: Buffer): string {
  const p = path.join(os.tmpdir(), 'ipp-deep-test-' + Math.random().toString(36).slice(2))
  fs.writeFileSync(p, buf)
  written.push(p)
  return p
}

afterEach(() => {
  while (written.length) fs.rmSync(written.pop() as string, { force: true })
})

/** A box: [uint32 size][4cc type][payload]. `size` may be forced, to lie. */
function box (type: string, payload: Buffer = Buffer.alloc(0), forcedSize?: number): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(forcedSize ?? payload.length + 8, 0)
  header.write(type, 4, 'latin1')
  return Buffer.concat([header, payload])
}

/** A minimal but genuinely well-formed mp4 declaring one codec. */
function mp4 (codec = 'avc1'): Buffer {
  const entry = Buffer.concat([
    (() => { const b = Buffer.alloc(8); b.writeUInt32BE(16, 0); b.write(codec, 4, 'latin1'); return b })(),
    Buffer.alloc(8)
  ])
  const stsdPayload = Buffer.concat([
    Buffer.from([0, 0, 0, 0]), // version + flags
    (() => { const b = Buffer.alloc(4); b.writeUInt32BE(1, 0); return b })(),
    entry
  ])
  const stbl = box('stbl', box('stsd', stsdPayload))
  const minf = box('minf', stbl)
  const mdia = box('mdia', minf)
  const trak = box('trak', mdia)
  const moov = box('moov', trak)
  const ftyp = box('ftyp', Buffer.from('isomisom'))
  const mdat = box('mdat', Buffer.alloc(64))
  return Buffer.concat([ftyp, moov, mdat])
}

function png (chunks: Buffer[]): Buffer {
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...chunks])
}

function pngChunk (type: string, payload: Buffer, forcedLength?: number): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(forcedLength ?? payload.length, 0)
  head.write(type, 4, 'latin1')
  return Buffer.concat([head, payload, Buffer.alloc(4)]) // 4-byte CRC, unchecked
}

const IHDR = pngChunk('IHDR', (() => {
  const b = Buffer.alloc(13)
  b.writeUInt32BE(64, 0); b.writeUInt32BE(64, 4); b[8] = 8; b[9] = 6
  return b
})())
const IEND = pngChunk('IEND', Buffer.alloc(0))

describe('ISO-BMFF structural validation', () => {
  it('accepts a well-formed mp4 and reports its codec', async () => {
    const result = await deepValidate(tmp(mp4('avc1')), Container.isobmff)
    expect(result.rejection).toBeNull()
    expect(result.codecs).toContain('avc1')
  })

  it('rejects a box that claims more bytes than the file holds', async () => {
    // The archetypal shape: a length field the parser trusts, pointing past
    // the end of the mapping. This is how heap overreads in demuxers happen.
    const file = Buffer.concat([box('ftyp', Buffer.from('isomisom')), box('moov', Buffer.alloc(16), 0x7fffffff)])
    const result = await deepValidate(tmp(file), Container.isobmff)
    expect(result.rejection).toContain('past its parent')
  })

  it('rejects a box whose declared size is smaller than its own header', async () => {
    // size < 8 makes the walk go backwards; a parser that does not check it
    // loops forever or reads negative offsets.
    const file = Buffer.concat([box('ftyp', Buffer.from('isomisom')), box('moov', Buffer.alloc(16), 3)])
    const result = await deepValidate(tmp(file), Container.isobmff)
    expect(result.rejection).toContain('smaller than its own header')
  })

  it('rejects a 64-bit largesize too big to represent exactly', async () => {
    // Above 2^53 a JS number silently rounds. Rounding a length is precisely
    // the integer-truncation bug, so we refuse rather than approximate.
    const header = Buffer.alloc(16)
    header.writeUInt32BE(1, 0)
    header.write('moov', 4, 'latin1')
    header.writeUInt32BE(0xffffffff, 8)
    header.writeUInt32BE(0xffffffff, 12)
    const file = Buffer.concat([box('ftyp', Buffer.from('isomisom')), header, Buffer.alloc(32)])
    const result = await deepValidate(tmp(file), Container.isobmff)
    expect(result.rejection).toContain('unrepresentable')
  })

  it('rejects nesting deep enough to exhaust a recursive parser', async () => {
    // A stack-exhaustion bomb: ~40 bytes of file, unbounded recursion in any
    // parser that descends without a depth counter.
    let inner = box('stbl')
    for (let i = 0; i < 40; i++) inner = box('moov', inner)
    const file = Buffer.concat([box('ftyp', Buffer.from('isomisom')), inner])
    const result = await deepValidate(tmp(file), Container.isobmff)
    expect(result.rejection).toContain('nesting')
  })

  it('rejects an stsd declaring an absurd number of sample entries', async () => {
    const stsdPayload = Buffer.concat([
      Buffer.from([0, 0, 0, 0]),
      (() => { const b = Buffer.alloc(4); b.writeUInt32BE(0xffffff, 0); return b })()
    ])
    const file = Buffer.concat([
      box('ftyp', Buffer.from('isomisom')),
      box('moov', box('trak', box('mdia', box('minf', box('stbl', box('stsd', stsdPayload))))))
    ])
    const result = await deepValidate(tmp(file), Container.isobmff)
    expect(result.rejection).toContain('sample entries')
  })
})

describe('codec allowlist', () => {
  it('accepts the codecs a phone actually produces', async () => {
    for (const codec of ['avc1', 'hvc1', 'av01', 'mp4a']) {
      const result = await deepValidate(tmp(mp4(codec)), Container.isobmff)
      expect(disallowedCodec(result.codecs, Container.isobmff)).toBeNull()
    }
  })

  it('refuses an exotic codec, making that decoder unreachable', async () => {
    // 'rle ' is an ancient QuickTime decoder. Immich never needs it, and every
    // decoder we refuse is one an uploader cannot reach a bug in.
    const result = await deepValidate(tmp(mp4('rle ')), Container.isobmff)
    expect(result.rejection).toBeNull()
    expect(disallowedCodec(result.codecs, Container.isobmff)).toBe('rle ')
  })

  it('accepts an empty codec list rather than failing closed on absence', async () => {
    // Not every container exposes codecs where we can cheaply find them;
    // refusing on absence would reject ordinary files for no benefit.
    expect(disallowedCodec([], Container.isobmff)).toBeNull()
  })

  it('applies the Matroska list to Matroska files', () => {
    expect(disallowedCodec(['V_MPEG4/ISO/AVC'], Container.matroska)).toBeNull()
    expect(disallowedCodec(['V_REAL/RV40'], Container.matroska)).toBe('V_REAL/RV40')
  })
})

describe('PNG structural validation', () => {
  it('accepts a well-formed PNG', async () => {
    const result = await deepValidate(tmp(png([IHDR, IEND])), Container.png)
    expect(result.rejection).toBeNull()
  })

  it('rejects a chunk length past the end of the file', async () => {
    const bad = pngChunk('IDAT', Buffer.alloc(8), 0x7ffffff0)
    const result = await deepValidate(tmp(png([IHDR, bad, IEND])), Container.png)
    expect(result.rejection).toContain('past the end')
  })

  it('rejects an illegal chunk length above 2^31-1', async () => {
    const bad = pngChunk('IDAT', Buffer.alloc(8), 0xffffffff)
    const result = await deepValidate(tmp(png([IHDR, bad, IEND])), Container.png)
    expect(result.rejection).toContain('illegal length')
  })

  it('rejects data appended after IEND', async () => {
    // Where a polyglot hides its second payload.
    const file = Buffer.concat([png([IHDR, IEND]), Buffer.from('PK\x03\x04 hidden zip')])
    const result = await deepValidate(tmp(file), Container.png)
    expect(result.rejection).toContain('appended')
  })

  it('rejects a PNG that does not begin with IHDR', async () => {
    const result = await deepValidate(tmp(png([IEND])), Container.png)
    expect(result.rejection).toContain('IHDR')
  })
})

describe('RIFF structural validation', () => {
  it('rejects a RIFF that declares more than the file contains', async () => {
    const buf = Buffer.alloc(32)
    buf.write('RIFF', 0)
    buf.writeUInt32LE(0x7fffffff, 4)
    buf.write('AVI ', 8)
    const result = await deepValidate(tmp(buf), Container.riff)
    expect(result.rejection).toContain('but the file is')
  })

  it('rejects bytes appended after the RIFF container', async () => {
    const body = Buffer.alloc(24)
    body.write('RIFF', 0)
    body.writeUInt32LE(16, 4)
    body.write('WEBP', 8)
    const file = Buffer.concat([body, Buffer.from('MZ appended payload')])
    const result = await deepValidate(tmp(file), Container.webp)
    expect(result.rejection).toContain('appended')
  })
})

describe('JPEG structural validation', () => {
  it('rejects a segment length running past the end of the file', async () => {
    const buf = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      Buffer.from([0xff, 0xe1, 0xff, 0xfe]), // APP1 claiming ~64KB
      Buffer.alloc(16)
    ])
    const result = await deepValidate(tmp(buf), Container.jpeg)
    expect(result.rejection).toContain('past the end')
  })

  it('rejects desynchronised marker segments', async () => {
    const buf = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(32, 0x42)])
    const result = await deepValidate(tmp(buf), Container.jpeg)
    expect(result.rejection).toContain('desynchronised')
  })
})

describe('containers without a walker', () => {
  it('reports no rejection and no codecs, rather than implying validation', async () => {
    const result = await deepValidate(tmp(Buffer.alloc(64, 1)), Container.tiff)
    expect(result.rejection).toBeNull()
    expect(result.codecs).toEqual([])
    expect(result.nodes).toBe(0)
  })

  it('rejects an empty file', async () => {
    const result = await deepValidate(tmp(Buffer.alloc(0)), Container.png)
    expect(result.rejection).toContain('empty')
  })
})
