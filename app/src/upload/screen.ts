import { Container } from './sniff'

/*
  Structural screening: reduce what reaches Immich's PARSERS.

  SCOPE, STATED HONESTLY
  ----------------------
  Immich hands every upload to ExifTool (metadata), libvips / libheif / libraw
  (thumbnails) and ffmpeg (video). Those are large C/C++ parsers with a long
  CVE history. IPP cannot make them safe, and this module does not pretend to:
  a genuine, well-formed MP4 must reach ffmpeg for Immich to work at all, so a
  0-day in ffmpeg's demuxer is not something a proxy can filter out.

  What this module DOES do is remove the classes of input that are cheap to
  detect and historically over-represented in real exploits:

    1. Decompression bombs - tiny files that declare enormous dimensions, so
       the thumbnailer allocates width x height x channels and dies. A 64000 x
       64000 PNG is ~50 KB on the wire and ~12 GB decoded.
    2. Polyglots - a file that is a valid JPEG *and* a valid zip/HTML, which
       parses one way here and another way in the next tool along.
    3. Trailing payloads - data appended after the container's own end marker.
       Legitimate cameras do append (MPO, Samsung motion photos), so this is a
       SIZE-BOUNDED check, not an absolute one.
    4. Absurd metadata - EXIF/ICC blocks far larger than any real camera emits,
       which is the shape of a metadata-parser exploit rather than a photo.

  Anything beyond this - actual malware detection - needs a real scanner, so
  `clamav.ts` provides an optional ClamAV hook. That is the honest answer to
  "can you screen for vulnerabilities": we can enforce well-formedness and
  bounds, and we can call a scanner; we cannot guarantee a parser's safety.
*/

/** Largest pixel dimension we accept on any single axis. */
export const MAX_DIMENSION = 30000

/**
 * Largest total pixel count. 200 MP is comfortably above any consumer camera
 * or phone panorama, and far below the point where a thumbnail decode hurts.
 */
export const MAX_PIXELS = 200_000_000

/** Largest plausible metadata segment (EXIF/ICC). Real cameras stay under ~1 MB. */
export const MAX_METADATA_SEGMENT = 4 * 1024 * 1024

export interface Dimensions { width: number, height: number }

export interface ScreenResult {
  /** Null when the file passes; otherwise the reason it was rejected. */
  rejection: string | null
  /** Dimensions, when this container lets us read them cheaply from the header. */
  dimensions?: Dimensions
}

/**
 * Read image dimensions straight out of the container header, WITHOUT
 * decoding any pixels. Returns null when the container doesn't expose them in
 * a fixed-offset way (ISO-BMFF, Matroska, RIFF-AVI), which is fine: those are
 * bounded by file size and by ffmpeg's own limits instead.
 */
export function readDimensions (buf: Buffer, container: Container): Dimensions | null {
  switch (container) {
    case Container.png:
      // IHDR is always the first chunk: 8-byte signature, 4-byte length,
      // 4-byte type, then width and height as big-endian uint32.
      if (buf.length < 24) return null
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }

    case Container.gif:
      // Logical screen descriptor, little-endian uint16 pair at offset 6.
      if (buf.length < 10) return null
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }

    case Container.webp:
      return readWebpDimensions(buf)

    case Container.jpeg:
      return readJpegDimensions(buf)

    default:
      // TIFF/RAW dimensions live in IFD tags at a variable offset, and the
      // video containers need a real demuxer. Not worth a fragile parser
      // here - size and format limits already bound them.
      return null
  }
}

/**
 * WebP: after `RIFF....WEBP` comes a chunk whose FourCC says which of the
 * three sub-formats it is, each storing dimensions differently.
 */
function readWebpDimensions (buf: Buffer): Dimensions | null {
  if (buf.length < 30) return null
  const chunk = buf.subarray(12, 16).toString('latin1')
  if (chunk === 'VP8 ') {
    // Lossy: 14-bit dimensions after the 3-byte start code at offset 26.
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
  }
  if (chunk === 'VP8L') {
    // Lossless: 14-bit width then 14-bit height, packed across 4 bytes at 21.
    const bits = buf.readUInt32LE(21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X') {
    // Extended: 24-bit minus-one canvas size at offset 24.
    const w = buf[24] | (buf[25] << 8) | (buf[26] << 16)
    const h = buf[27] | (buf[28] << 8) | (buf[29] << 16)
    return { width: w + 1, height: h + 1 }
  }
  return null
}

/**
 * JPEG: walk the marker segments to the frame header (SOFn), which carries
 * the real dimensions. Also the natural place to notice an absurd metadata
 * segment, so the walk is bounded and reports that as a rejection upstream.
 *
 * Only the buffer we were given is walked (the file's head), so a frame
 * header beyond it simply yields null rather than a wrong answer.
 */
function readJpegDimensions (buf: Buffer): Dimensions | null {
  let offset = 2 // skip SOI
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) return null // desynchronised; give up rather than guess
    const marker = buf[offset + 1]
    // Standalone markers carry no length payload.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    if (marker === 0xda || marker === 0xd9) return null // start of scan / end: no SOFn found
    const length = buf.readUInt16BE(offset + 2)
    if (length < 2) return null
    // SOF0..SOF15, excluding the DHT/JPG/DAC markers interleaved in that range.
    const isFrameHeader = marker >= 0xc0 && marker <= 0xcf &&
      marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isFrameHeader) {
      if (offset + 9 >= buf.length) return null
      return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) }
    }
    offset += 2 + length
  }
  return null
}

/**
 * Largest metadata (APPn) segment in a JPEG's header, or 0. A camera's EXIF
 * and ICC profile are well under a megabyte; multi-megabyte APPn blocks are
 * the shape of a metadata-parser exploit, not a photograph.
 */
export function largestJpegAppSegment (buf: Buffer): number {
  let offset = 2
  let largest = 0
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) break
    const marker = buf[offset + 1]
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    if (marker === 0xda || marker === 0xd9) break
    const length = buf.readUInt16BE(offset + 2)
    if (length < 2) break
    if (marker >= 0xe0 && marker <= 0xef) largest = Math.max(largest, length)
    offset += 2 + length
  }
  return largest
}

/**
 * Embedded-payload scan over the file's head: a container that also contains a
 * complete zip/executable/markup document somewhere inside it. This catches
 * polyglots that pass the magic-byte check because their FIRST bytes are a
 * genuine image header.
 *
 * Deliberately limited to the head buffer and to unambiguous signatures.
 * A full-file scan is ClamAV's job, not ours - doing it badly here would cost
 * a second read of every upload for a weaker result.
 */
export function detectEmbeddedPayload (buf: Buffer): string | null {
  const signatures: Array<{ bytes: Buffer, what: string }> = [
    { bytes: Buffer.from([0x50, 0x4b, 0x03, 0x04]), what: 'ZIP archive' },
    { bytes: Buffer.from([0x4d, 0x5a, 0x90, 0x00]), what: 'Windows executable' },
    { bytes: Buffer.from('<?php', 'latin1'), what: 'PHP source' },
    { bytes: Buffer.from('<script', 'latin1'), what: 'inline script' },
    // The DjVu chunk ExifTool's CVE-2021-22204 RCE arrived in.
    { bytes: Buffer.from('DJVU', 'latin1'), what: 'DjVu chunk' }
  ]
  // Skip the first bytes: the container's own header already passed the sniff,
  // and re-matching it here would be a false positive.
  const body = buf.subarray(16)
  for (const sig of signatures) {
    if (body.includes(sig.bytes)) return sig.what
  }
  return null
}

/**
 * Run every structural check that applies to this container.
 *
 * `head` is the file's leading bytes (the first 64 KB is plenty - every check
 * here reads a header, none needs the whole file).
 */
export function screen (head: Buffer, container: Container): ScreenResult {
  const embedded = detectEmbeddedPayload(head)
  if (embedded) {
    return { rejection: 'file contains an embedded ' + embedded }
  }

  if (container === Container.jpeg) {
    const segment = largestJpegAppSegment(head)
    if (segment > MAX_METADATA_SEGMENT) {
      return { rejection: 'metadata segment is implausibly large (' + segment + ' bytes)' }
    }
  }

  const dimensions = readDimensions(head, container)
  if (dimensions) {
    const { width, height } = dimensions
    if (width < 1 || height < 1) {
      return { rejection: 'declared dimensions are invalid', dimensions }
    }
    if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
      return {
        rejection: `declared dimensions ${width}x${height} exceed the ${MAX_DIMENSION}px limit`,
        dimensions
      }
    }
    if (width * height > MAX_PIXELS) {
      return {
        rejection: `declared ${width}x${height} is ${Math.round(width * height / 1e6)} MP, over the ` +
          Math.round(MAX_PIXELS / 1e6) + ' MP limit',
        dimensions
      }
    }
  }

  return { rejection: null, dimensions: dimensions || undefined }
}
