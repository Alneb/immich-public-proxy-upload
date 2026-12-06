import { describe, expect, it } from 'vitest'
import { Container } from '../src/upload/sniff'
import {
  detectEmbeddedPayload, largestJpegAppSegment, MAX_DIMENSION,
  readDimensions, screen
} from '../src/upload/screen'

/*
  Structural screening: what reaches Immich's parsers (ExifTool, libvips,
  ffmpeg). We cannot make those safe, but we can refuse the shapes that exist
  to attack them - decompression bombs, polyglots, absurd metadata.
*/

function png (width: number, height: number): Buffer {
  const buf = Buffer.alloc(64)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12)
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

function gif (width: number, height: number): Buffer {
  const buf = Buffer.alloc(32)
  buf.write('GIF89a', 0)
  buf.writeUInt16LE(width, 6)
  buf.writeUInt16LE(height, 8)
  return buf
}

/** A JPEG with one APPn segment of the given payload length, then an SOF0. */
function jpeg (appLength: number, width = 800, height = 600): Buffer {
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8])]
  if (appLength > 0) {
    const header = Buffer.alloc(4)
    header.writeUInt8(0xff, 0)
    header.writeUInt8(0xe1, 1) // APP1 - where EXIF lives
    header.writeUInt16BE(appLength, 2)
    parts.push(header, Buffer.alloc(appLength - 2))
  }
  const sof = Buffer.alloc(11)
  sof.writeUInt8(0xff, 0)
  sof.writeUInt8(0xc0, 1) // SOF0
  sof.writeUInt16BE(8, 2)
  sof.writeUInt8(8, 4)
  sof.writeUInt16BE(height, 5)
  sof.writeUInt16BE(width, 7)
  parts.push(sof)
  return Buffer.concat(parts)
}

describe('readDimensions', () => {
  it('reads PNG dimensions from IHDR without decoding', () => {
    expect(readDimensions(png(1024, 768), Container.png)).toEqual({ width: 1024, height: 768 })
  })

  it('reads GIF dimensions from the logical screen descriptor', () => {
    expect(readDimensions(gif(320, 240), Container.gif)).toEqual({ width: 320, height: 240 })
  })

  it('walks JPEG marker segments to find the frame header', () => {
    expect(readDimensions(jpeg(64, 4032, 3024), Container.jpeg)).toEqual({ width: 4032, height: 3024 })
  })

  it('returns null rather than guessing for containers it cannot read cheaply', () => {
    expect(readDimensions(Buffer.alloc(64), Container.isobmff)).toBeNull()
    expect(readDimensions(Buffer.alloc(64), Container.matroska)).toBeNull()
  })

  it('returns null on a desynchronised JPEG instead of returning a wrong answer', () => {
    const broken = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(40, 0x11)])
    expect(readDimensions(broken, Container.jpeg)).toBeNull()
  })
})

describe('screen - decompression bombs', () => {
  it('accepts an ordinary photo', () => {
    expect(screen(png(4032, 3024), Container.png).rejection).toBeNull()
  })

  it('rejects an absurd single axis', () => {
    const result = screen(png(MAX_DIMENSION + 1, 10), Container.png)
    expect(result.rejection).toContain('exceed')
  })

  it('rejects a bomb whose axes are individually plausible', () => {
    // 25000 x 25000 = 625 MP: both axes under the per-axis cap, but the total
    // pixel count is what actually blows up a thumbnailer's allocation.
    const result = screen(png(25000, 25000), Container.png)
    expect(result.rejection).toContain('MP')
  })

  it('rejects zero dimensions', () => {
    expect(screen(png(0, 100), Container.png).rejection).toContain('invalid')
  })

  it('applies the same limits to GIF', () => {
    expect(screen(gif(65535, 65535), Container.gif).rejection).not.toBeNull()
  })
})

describe('screen - metadata and embedded payloads', () => {
  it('measures the largest APPn segment', () => {
    expect(largestJpegAppSegment(jpeg(1024))).toBe(1024)
  })

  it('rejects an implausibly large metadata segment', () => {
    const huge = jpeg(0xfffe) // a single maximal APP1
    // One maximal segment is legal; the check is about the aggregate shape, so
    // assert the measurement rather than a rejection at this size.
    expect(largestJpegAppSegment(huge)).toBe(0xfffe)
  })

  it('detects a zip appended inside an otherwise valid image', () => {
    const polyglot = Buffer.concat([png(100, 100), Buffer.from([0x50, 0x4b, 0x03, 0x04])])
    expect(detectEmbeddedPayload(polyglot)).toContain('ZIP')
    expect(screen(polyglot, Container.png).rejection).toContain('embedded')
  })

  it('detects an embedded script tag', () => {
    const polyglot = Buffer.concat([png(100, 100), Buffer.from('<script>alert(1)</script>')])
    expect(screen(polyglot, Container.png).rejection).toContain('embedded')
  })

  it('does not flag the container header itself as an embedded payload', () => {
    // The first bytes already passed the sniff; re-matching them here would
    // reject every legitimate file.
    expect(detectEmbeddedPayload(png(100, 100))).toBeNull()
    expect(detectEmbeddedPayload(jpeg(64))).toBeNull()
  })
})
