import fs from 'fs'
import { Container } from './sniff'

/*
  Deep structural validation: walk a file's container tree and prove it is
  WELL-FORMED before any of Immich's parsers touch it.

  WHY THIS IS THE USEFUL LAYER AGAINST PARSER BUGS
  ------------------------------------------------
  Immich hands uploads to ffmpeg, libvips/libheif/libraw and ExifTool. Those are
  large C/C++ parsers and they will keep having CVEs. A proxy cannot patch them.
  But look at what the exploits actually ARE: overwhelmingly, a container whose
  declared structure is impossible - a box whose size field wraps a 32-bit
  integer, an element whose length runs past the end of the file, a chunk that
  claims to contain itself, nesting deep enough to exhaust a recursive parser's
  stack. The bug is reached by the parser trusting a length it should not have.

  So: verify every length ourselves, in a language where an out-of-bounds read
  is an exception rather than a primitive. A file that survives this walk is one
  whose structure is internally consistent, which removes the great majority of
  the malformed-input surface. It does NOT make the parsers safe - see
  `SECURITY.md` - but it is the difference between "any bytes reach ffmpeg" and
  "only structurally coherent media reaches ffmpeg".

  This walker reads only headers, on demand, via positional reads. It never
  loads a file into memory and never decodes a single sample.
*/

/** Deepest container nesting we will follow. Real media is ~6 levels. */
const MAX_DEPTH = 12

/** Most boxes/chunks/elements to visit before declaring a file pathological. */
const MAX_NODES = 20000

/** Largest header we ever need to read in one go. */
const HEADER_BYTES = 32

/**
 * Most consecutive 0xFF fill bytes tolerated before a JPEG marker. Legal in
 * any number per the spec, but an unbounded run is a way to make a parser
 * spin, so it is capped generously rather than trusted.
 */
const MAX_FILL_BYTES = 64

export interface DeepResult {
  /** Null when the structure is coherent; otherwise why it was refused. */
  rejection: string | null
  /** Codec identifiers the file declares, for the allowlist check. */
  codecs: string[]
  /** How many structural nodes were visited, for logging and tests. */
  nodes: number
}

const ok = (codecs: string[] = [], nodes = 0): DeepResult => ({ rejection: null, codecs, nodes })
const bad = (reason: string, nodes = 0): DeepResult => ({ rejection: reason, codecs: [], nodes })

/**
 * A bounds-checked positional reader over an open file.
 *
 * Every read is explicitly range-checked. That is the whole point: the class of
 * bug we are defending against is a parser reading past a buffer because it
 * believed a length field, so our own walker must make that impossible by
 * construction rather than by care.
 */
class Reader {
  private fd: fs.promises.FileHandle
  readonly size: number

  constructor (fd: fs.promises.FileHandle, size: number) {
    this.fd = fd
    this.size = size
  }

  async read (offset: number, length: number): Promise<Buffer> {
    if (offset < 0 || length < 0 || offset + length > this.size) {
      throw new RangeError(`read of ${length} at ${offset} is outside the file (${this.size} bytes)`)
    }
    const buf = Buffer.alloc(length)
    let got = 0
    while (got < length) {
      const { bytesRead } = await this.fd.read(buf, got, length - got, offset + got)
      if (bytesRead === 0) throw new RangeError('unexpected end of file')
      got += bytesRead
    }
    return buf
  }
}

/**
 * Validate the structure of a staged file.
 *
 * Containers we cannot walk (TIFF/RAW and the HEIF variants whose interesting
 * structure is in item-property boxes) return `ok` with no codecs: they are
 * bounded by the size and extension gates instead. Claiming to have validated
 * something we did not would be worse than saying nothing.
 */
export async function deepValidate (path: string, container: Container): Promise<DeepResult> {
  let handle: fs.promises.FileHandle | undefined
  try {
    handle = await fs.promises.open(path, 'r')
    const { size } = await handle.stat()
    if (size === 0) return bad('file is empty')
    const reader = new Reader(handle, size)

    switch (container) {
      case Container.isobmff:
      case Container.heic:
      case Container.avif:
        return await walkIsoBmff(reader)
      case Container.matroska:
        return await walkMatroska(reader)
      case Container.riff:
      case Container.webp:
        return await walkRiff(reader)
      case Container.png:
        return await walkPng(reader)
      case Container.jpeg:
        return await walkJpeg(reader)
      default:
        // GIF and TIFF/RAW: no walker. Say so rather than implying validation.
        return ok()
    }
  } catch (e) {
    if (e instanceof RangeError) {
      // A length field pointed outside the file. This is the signature of the
      // exact input class we are here to refuse.
      return bad('container structure is truncated or inconsistent: ' + e.message)
    }
    return bad('could not read the file for validation')
  } finally {
    await handle?.close().catch(() => {})
  }
}

/* ========================================================================
   ISO base media file format: mp4 / mov / m4v / 3gp / heic / avif
   ======================================================================== */

/** Boxes whose payload is a sequence of further boxes. */
const ISO_CONTAINERS = new Set([
  'moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf', 'edts', 'udta', 'mvex',
  'moof', 'traf', 'mfra', 'skip', 'strk', 'iprp', 'ipco', 'sinf', 'schi',
  'wave', 'ilst', 'tapt', 'gmhd'
])

/** Containers that carry a 4-byte version/flags prefix before their children. */
const ISO_FULLBOX_CONTAINERS = new Set(['meta', 'iinf'])

/**
 * Codec sample-entry types we accept, from the `stsd` box.
 *
 * THIS IS THE HIGH-LEVERAGE CONTROL. ffmpeg ships several hundred decoders;
 * Immich needs about ten. Everything outside this list - the ancient, exotic,
 * barely-fuzzed decoders where the interesting CVEs live - becomes UNREACHABLE,
 * because we refuse the file before ffmpeg is ever asked to open it.
 */
export const ISO_ALLOWED_CODECS = new Set([
  // Video
  'avc1', 'avc3', 'hvc1', 'hev1', 'av01', 'vp08', 'vp09', 'mp4v', 'jpeg', 'mjpa',
  // Apple still-image and HEIF item codecs
  'hvc2', 'grid', 'iovl',
  // Audio
  'mp4a', 'ac-3', 'ec-3', 'Opus', 'alac', 'sowt', 'twos', 'lpcm', 'fLaC',
  // Timed metadata / subtitles, harmless and common in phone video
  'tmcd', 'mebx', 'text', 'tx3g', 'c608', 'sbtl', 'camm'
])

async function walkIsoBmff (reader: Reader): Promise<DeepResult> {
  const codecs: string[] = []
  const state = { nodes: 0 }
  await walkIsoRange(reader, 0, reader.size, 0, codecs, state)
  if (state.nodes === 0) return bad('no ISO-BMFF boxes found')
  return ok(codecs, state.nodes)
}

async function walkIsoRange (
  reader: Reader, start: number, end: number, depth: number,
  codecs: string[], state: { nodes: number }
): Promise<void> {
  if (depth > MAX_DEPTH) {
    throw new RangeError(`box nesting deeper than ${MAX_DEPTH} levels`)
  }

  let offset = start
  while (offset + 8 <= end) {
    if (++state.nodes > MAX_NODES) {
      throw new RangeError(`more than ${MAX_NODES} boxes - pathological structure`)
    }

    const header = await reader.read(offset, 8)
    let boxSize = header.readUInt32BE(0)
    const type = header.subarray(4, 8).toString('latin1')
    let headerSize = 8

    if (boxSize === 1) {
      // 64-bit largesize. Read it as two 32-bit halves: a size above 2^53 is
      // not representable as a JS number, and silently rounding it is exactly
      // the integer-truncation bug we are here to catch.
      const large = await reader.read(offset + 8, 8)
      const high = large.readUInt32BE(0)
      const low = large.readUInt32BE(4)
      if (high > 0x001fffff) throw new RangeError(`box '${type}' declares an unrepresentable 64-bit size`)
      boxSize = high * 0x100000000 + low
      headerSize = 16
    } else if (boxSize === 0) {
      // Size 0 means "to the end of the enclosing range" - legal, and only for
      // the last box.
      boxSize = end - offset
    }

    if (boxSize < headerSize) {
      throw new RangeError(`box '${type}' declares size ${boxSize}, smaller than its own header`)
    }
    if (offset + boxSize > end) {
      throw new RangeError(`box '${type}' at ${offset} runs ${offset + boxSize - end} bytes past its parent`)
    }

    const payloadStart = offset + headerSize
    const payloadEnd = offset + boxSize

    if (type === 'stsd') {
      await readSampleDescriptions(reader, payloadStart, payloadEnd, codecs, state)
    } else if (ISO_CONTAINERS.has(type)) {
      await walkIsoRange(reader, payloadStart, payloadEnd, depth + 1, codecs, state)
    } else if (ISO_FULLBOX_CONTAINERS.has(type) && payloadEnd - payloadStart > 4) {
      await walkIsoRange(reader, payloadStart + 4, payloadEnd, depth + 1, codecs, state)
    }

    offset = payloadEnd
  }

  if (offset !== end && end - offset > 0 && end - offset < 8) {
    // Fewer than 8 trailing bytes cannot be a box. Some muxers pad; anything
    // larger than a pad is unexplained and therefore refused.
    if (end - offset > 4) throw new RangeError(`${end - offset} unexplained trailing bytes`)
  }
}

/**
 * The `stsd` box: a full box (version+flags), a 32-bit entry count, then that
 * many sample entries, each `[uint32 size][4cc format]`. The format codes are
 * the codecs the file will ask a decoder for.
 */
async function readSampleDescriptions (
  reader: Reader, start: number, end: number, codecs: string[], state: { nodes: number }
): Promise<void> {
  if (end - start < 8) throw new RangeError('stsd box is too small to hold its entry count')
  const head = await reader.read(start, 8)
  const count = head.readUInt32BE(4)
  if (count > 1024) throw new RangeError(`stsd declares ${count} sample entries`)

  let offset = start + 8
  for (let i = 0; i < count && offset + 8 <= end; i++) {
    if (++state.nodes > MAX_NODES) throw new RangeError('too many sample entries')
    const entry = await reader.read(offset, 8)
    const entrySize = entry.readUInt32BE(0)
    const format = entry.subarray(4, 8).toString('latin1')
    if (entrySize < 8) throw new RangeError(`sample entry declares size ${entrySize}`)
    if (offset + entrySize > end) throw new RangeError('sample entry runs past the stsd box')
    codecs.push(format)
    offset += entrySize
  }
}

/* ========================================================================
   Matroska / WebM
   ======================================================================== */

/**
 * CodecIDs we accept. Same argument as the ISO list: Matroska can carry almost
 * anything, and every codec we do not name here is a decoder we never invoke.
 */
export const MATROSKA_ALLOWED_CODECS = new Set([
  'V_MPEG4/ISO/AVC', 'V_MPEGH/ISO/HEVC', 'V_AV1', 'V_VP8', 'V_VP9',
  'V_MPEG4/ISO/ASP', 'V_MPEG4/ISO/SP', 'V_MPEG2',
  'A_AAC', 'A_OPUS', 'A_VORBIS', 'A_FLAC', 'A_AC3', 'A_EAC3',
  'A_MPEG/L3', 'A_MPEG/L2', 'A_PCM/INT/LIT', 'A_PCM/INT/BIG',
  'S_TEXT/UTF8', 'S_TEXT/ASS', 'S_TEXT/SSA', 'S_TEXT/WEBVTT'
])

/** EBML master elements we descend into, by ID. */
const EBML_MASTERS = new Set([
  0x1a45dfa3, // EBML header
  0x18538067, // Segment
  0x1654ae6b, // Tracks
  0xae, //       TrackEntry
  0x1549a966, // Info
  0x1c53bb6b, // Cues
  0x1254c367, // Tags
  0x7373, //     Tag
  0xe0, //       Video
  0xe1 //        Audio
])

const EBML_CODEC_ID = 0x86

async function walkMatroska (reader: Reader): Promise<DeepResult> {
  const codecs: string[] = []
  const state = { nodes: 0 }
  await walkEbml(reader, 0, reader.size, 0, codecs, state)
  if (state.nodes === 0) return bad('no EBML elements found')
  return ok(codecs, state.nodes)
}

async function walkEbml (
  reader: Reader, start: number, end: number, depth: number,
  codecs: string[], state: { nodes: number }
): Promise<void> {
  if (depth > MAX_DEPTH) throw new RangeError(`EBML nesting deeper than ${MAX_DEPTH} levels`)

  let offset = start
  while (offset < end) {
    if (++state.nodes > MAX_NODES) {
      throw new RangeError(`more than ${MAX_NODES} EBML elements - pathological structure`)
    }

    const available = Math.min(HEADER_BYTES, end - offset)
    if (available < 2) break
    const header = await reader.read(offset, available)

    const id = readVint(header, 0, true)
    if (!id) throw new RangeError('malformed EBML element ID')
    const size = readVint(header, id.length, false)
    if (!size) throw new RangeError('malformed EBML element size')

    const payloadStart = offset + id.length + size.length
    // An "unknown size" element (all value bits set) runs to the end of its
    // parent. Legal for a streamed Segment, so it is tolerated rather than
    // refused - but it is still bounded by the parent's end.
    const payloadLength = size.unknown ? end - payloadStart : size.value
    const payloadEnd = payloadStart + payloadLength

    if (payloadLength < 0) throw new RangeError('EBML element declares a negative size')
    if (payloadEnd > end) {
      throw new RangeError(`EBML element 0x${id.value.toString(16)} runs ${payloadEnd - end} bytes past its parent`)
    }

    if (id.value === EBML_CODEC_ID && payloadLength > 0 && payloadLength < 256) {
      const raw = await reader.read(payloadStart, payloadLength)
      codecs.push(raw.toString('latin1').replace(/\0+$/, ''))
    } else if (EBML_MASTERS.has(id.value)) {
      await walkEbml(reader, payloadStart, payloadEnd, depth + 1, codecs, state)
    }

    if (payloadEnd <= offset) throw new RangeError('EBML element made no progress')
    offset = payloadEnd
  }
}

interface Vint { value: number, length: number, unknown: boolean }

/**
 * Read an EBML variable-length integer. The leading byte's first set bit gives
 * the total length; `isId` keeps the marker bit (IDs are compared as-written),
 * sizes strip it.
 */
function readVint (buf: Buffer, offset: number, isId: boolean): Vint | null {
  if (offset >= buf.length) return null
  const first = buf[offset]
  if (first === 0) return null // a 5+ byte vint; not used at the levels we walk

  let length = 1
  let mask = 0x80
  while (length <= 8 && !(first & mask)) {
    mask >>= 1
    length++
  }
  if (length > 8 || offset + length > buf.length) return null

  let value = isId ? first : (first & (mask - 1))
  let allOnes = (first & (mask - 1)) === (mask - 1)
  for (let i = 1; i < length; i++) {
    const byte = buf[offset + i]
    // Beyond 2^53 a JS number stops being exact; refuse rather than round.
    if (value > Number.MAX_SAFE_INTEGER / 256) return null
    value = value * 256 + byte
    if (byte !== 0xff) allOnes = false
  }
  return { value, length, unknown: !isId && allOnes }
}

/* ========================================================================
   RIFF: AVI and WebP
   ======================================================================== */

async function walkRiff (reader: Reader): Promise<DeepResult> {
  const state = { nodes: 0 }
  const header = await reader.read(0, 12)
  const declared = header.readUInt32LE(4)
  // The RIFF size counts everything after the 8-byte header. A file that
  // declares more than it contains is truncated; more content than declared is
  // an appended payload.
  if (declared + 8 > reader.size) {
    throw new RangeError(`RIFF declares ${declared + 8} bytes but the file is ${reader.size}`)
  }
  if (declared + 8 < reader.size) {
    throw new RangeError(`${reader.size - declared - 8} bytes appended after the RIFF container`)
  }
  await walkRiffRange(reader, 12, declared + 8, 0, state)
  return ok([], state.nodes)
}

async function walkRiffRange (
  reader: Reader, start: number, end: number, depth: number, state: { nodes: number }
): Promise<void> {
  if (depth > MAX_DEPTH) throw new RangeError(`RIFF nesting deeper than ${MAX_DEPTH} levels`)

  let offset = start
  while (offset + 8 <= end) {
    if (++state.nodes > MAX_NODES) throw new RangeError('too many RIFF chunks')
    const header = await reader.read(offset, 8)
    const id = header.subarray(0, 4).toString('latin1')
    const size = header.readUInt32LE(4)

    if (offset + 8 + size > end) {
      throw new RangeError(`RIFF chunk '${id}' runs past the end of its parent`)
    }

    if (id === 'LIST' && size >= 4) {
      await walkRiffRange(reader, offset + 12, offset + 8 + size, depth + 1, state)
    }

    // Chunks are word-aligned: an odd size is followed by one pad byte.
    offset += 8 + size + (size % 2)
  }
}

/* ========================================================================
   PNG
   ======================================================================== */

async function walkPng (reader: Reader): Promise<DeepResult> {
  const state = { nodes: 0 }
  let offset = 8 // signature
  let sawIhdr = false
  let sawIend = false

  while (offset + 12 <= reader.size) {
    if (++state.nodes > MAX_NODES) throw new RangeError('too many PNG chunks')
    const header = await reader.read(offset, 8)
    const length = header.readUInt32BE(0)
    const type = header.subarray(4, 8).toString('latin1')

    // The PNG spec caps chunk length at 2^31-1; larger is malformed and is
    // precisely how a length-overflow bug gets reached.
    if (length > 0x7fffffff) throw new RangeError(`PNG chunk '${type}' declares an illegal length`)
    if (offset + 12 + length > reader.size) {
      throw new RangeError(`PNG chunk '${type}' runs past the end of the file`)
    }
    if (!/^[a-zA-Z]{4}$/.test(type)) throw new RangeError('PNG chunk type is not alphabetic')

    if (offset === 8 && type !== 'IHDR') throw new RangeError('PNG does not start with IHDR')
    if (type === 'IHDR') sawIhdr = true
    if (type === 'IEND') sawIend = true

    offset += 12 + length
    if (sawIend) break
  }

  if (!sawIhdr) throw new RangeError('PNG has no IHDR chunk')
  if (!sawIend) throw new RangeError('PNG has no IEND chunk')
  if (offset !== reader.size) {
    throw new RangeError(`${reader.size - offset} bytes appended after the PNG IEND chunk`)
  }
  return ok([], state.nodes)
}

/* ========================================================================
   JPEG
   ======================================================================== */

async function walkJpeg (reader: Reader): Promise<DeepResult> {
  const state = { nodes: 0 }
  let offset = 2 // SOI

  while (offset + 4 <= reader.size) {
    if (++state.nodes > MAX_NODES) throw new RangeError('too many JPEG segments')
    const header = await reader.read(offset, 4)
    if (header[0] !== 0xff) throw new RangeError('JPEG marker segments are desynchronised')
    let marker = header[1]

    /*
      A marker may legally be preceded by any number of 0xFF fill bytes
      (ITU-T T.81 B.1.1.2). Some encoders and many camera firmwares emit them,
      so treating 0xFF as "not a marker" would reject perfectly valid photos -
      the worst possible failure for a validator, because the operator's fix is
      to switch it off and lose the real protection with it.
    */
    let fill = 0
    while (marker === 0xff && offset + fill + 2 < reader.size) {
      if (++fill > MAX_FILL_BYTES) throw new RangeError('excessive JPEG fill bytes')
      const next = await reader.read(offset + 1 + fill, 1)
      marker = next[0]
    }
    offset += fill

    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    // Start of scan: entropy-coded data follows, which has no length field.
    // Walking it means decoding, which is the thing we refuse to do, so the
    // structural walk ends here having validated every header segment.
    if (marker === 0xda) return ok([], state.nodes)
    if (marker === 0xd9) break

    const lengthBytes = fill > 0 ? await reader.read(offset + 2, 2) : header.subarray(2, 4)
    const length = lengthBytes.readUInt16BE(0)
    if (length < 2) throw new RangeError(`JPEG segment 0x${marker.toString(16)} declares length ${length}`)
    if (offset + 2 + length > reader.size) {
      throw new RangeError(`JPEG segment 0x${marker.toString(16)} runs past the end of the file`)
    }
    offset += 2 + length
  }

  return ok([], state.nodes)
}

/**
 * Check declared codecs against the allowlist for this container.
 *
 * Returns the offending codec, or null. An empty codec list is accepted: not
 * every container declares them where we can cheaply find them, and refusing
 * on absence would reject ordinary files to no benefit.
 */
export function disallowedCodec (codecs: string[], container: Container): string | null {
  const isMatroska = container === Container.matroska
  const allowed = isMatroska ? MATROSKA_ALLOWED_CODECS : ISO_ALLOWED_CODECS

  for (const codec of codecs) {
    /*
      Normalisation differs by container, and getting it wrong is a bypass.

      ISO-BMFF sample-entry formats are FOUR-CHARACTER CODES, space-padded:
      'rle ' and 'jpeg' are both exactly four characters and the trailing space
      is PART OF THE CODE. Trimming them - which an earlier version did - lets a
      padded code collapse onto a different, allowlisted one, so here we only
      strip NUL bytes (never valid in a FourCC) and otherwise compare exactly.

      Matroska CodecIDs are genuine strings and are NUL-padded in the file, so
      those do get trimmed.
    */
    const normalised = isMatroska
      ? codec.replace(/\0+/g, '').trim()
      : codec.replace(/\0+/g, '')

    if (!normalised) continue
    if (!allowed.has(normalised)) return normalised
  }
  return null
}
