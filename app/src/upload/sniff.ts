/*
  Magic-byte detection, and the extension-agreement rule.

  WHY THIS EXISTS
  ---------------
  Immich decides an uploaded asset's type from its FILENAME EXTENSION alone.
  See Immich's `server/src/utils/mime-types.ts`:

      const lookup = (filename: string) =>
        types[getFilenameExtension(filename).toLowerCase()]?.[0] ?? 'application/octet-stream'

  So a file called `holiday.jpg` whose bytes are HTML, or a Windows PE, or a
  zip, is ingested as an image and handed to the image pipeline. Nothing in
  Immich cross-checks the content against the name.

  This module closes that gap on IPP's side: we read the leading bytes,
  identify the real container, and require it to AGREE with the extension the
  uploader supplied. Disagreement is rejected outright - we never "fix up" the
  extension to match the content, because silently renaming an attacker's file
  into a type we do accept is not a defence, it is an obedience.
*/

/** Containers we can positively identify. */
export enum Container {
  jpeg = 'jpeg',
  png = 'png',
  gif = 'gif',
  webp = 'webp',
  avif = 'avif',
  heic = 'heic',
  tiff = 'tiff',
  isobmff = 'isobmff', // mp4 / mov / m4v / 3gp - distinguished by ftyp brand
  matroska = 'matroska', // mkv / webm
  riff = 'riff', // avi
  unknown = 'unknown'
}

/**
 * Extensions each container legitimately backs. An upload is accepted only
 * when its extension appears under the container we actually detected.
 *
 * TIFF covers the RAW family because nearly every camera RAW format is a TIFF
 * derivative sharing the `II*\0` / `MM\0*` header (CR2, NEF, ARW, DNG, ...).
 */
const CONTAINER_EXTENSIONS: Record<Container, string[]> = {
  [Container.jpeg]: ['jpg', 'jpeg', 'jpe', 'insp', 'mpo'],
  [Container.png]: ['png', 'apng'],
  [Container.gif]: ['gif'],
  [Container.webp]: ['webp'],
  [Container.avif]: ['avif'],
  [Container.heic]: ['heic', 'heif', 'hif'],
  [Container.tiff]: ['tif', 'tiff', 'dng', 'cr2', 'nef', 'arw', 'orf', 'rw2', 'raf',
    'pef', 'srw', 'sr2', 'srf', 'erf', 'kdc', 'dcr', 'mrw', 'nrw', '3fr', 'iiq', 'x3f'],
  [Container.isobmff]: ['mp4', 'mov', 'm4v', '3gp', '3gpp', 'insv'],
  [Container.matroska]: ['mkv', 'webm'],
  [Container.riff]: ['avi'],
  [Container.unknown]: []
}

/**
 * Byte prefixes that must NEVER be accepted, whatever the extension says.
 * These are the shapes that turn "an image in someone's album" into code
 * execution or script injection somewhere downstream, so they are rejected
 * before the per-container logic even runs.
 */
const FORBIDDEN_PREFIXES: Array<{ bytes: number[], what: string }> = [
  { bytes: [0x4d, 0x5a], what: 'Windows executable (MZ)' },
  { bytes: [0x7f, 0x45, 0x4c, 0x46], what: 'ELF executable' },
  { bytes: [0xca, 0xfe, 0xba, 0xbe], what: 'Mach-O / Java class' },
  { bytes: [0x50, 0x4b, 0x03, 0x04], what: 'ZIP archive' },
  { bytes: [0x50, 0x4b, 0x05, 0x06], what: 'empty ZIP archive' },
  { bytes: [0x1f, 0x8b], what: 'gzip archive' },
  { bytes: [0x42, 0x5a, 0x68], what: 'bzip2 archive' },
  { bytes: [0xfd, 0x37, 0x7a, 0x58, 0x5a], what: 'xz archive' },
  { bytes: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], what: '7z archive' },
  { bytes: [0x52, 0x61, 0x72, 0x21], what: 'RAR archive' },
  { bytes: [0x23, 0x21], what: 'script shebang (#!)' },
  { bytes: [0x25, 0x50, 0x44, 0x46], what: 'PDF document' },
  { bytes: [0x41, 0x54, 0x26, 0x54], what: 'DjVu container (AT&T) - CVE-2021-22204 vector' }
]

/**
 * Text prefixes that indicate a markup/script document. Checked case-
 * insensitively after skipping a UTF-8 BOM and leading whitespace, because
 * `  <SVG ...` and a BOM-prefixed `<!doctype html>` are the same threat as `<svg`.
 */
const FORBIDDEN_TEXT_PREFIXES = ['<?xml', '<!doctype', '<html', '<svg', '<script', '<?php']

function startsWith (buf: Buffer, bytes: number[]): boolean {
  if (buf.length < bytes.length) return false
  return bytes.every((b, i) => buf[i] === b)
}

/**
 * A markup/script document masquerading as media. Returns the matched prefix,
 * or null. Leading BOM and ASCII whitespace are skipped first so padding
 * can't hide the tag.
 */
export function detectMarkup (buf: Buffer): string | null {
  let start = 0
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) start = 3
  while (start < buf.length && (buf[start] === 0x20 || (buf[start] >= 0x09 && buf[start] <= 0x0d))) start++
  const head = buf.subarray(start, start + 64).toString('latin1').toLowerCase()
  return FORBIDDEN_TEXT_PREFIXES.find(p => head.startsWith(p)) || null
}

/**
 * An outright-forbidden binary format, whatever extension it was given.
 * Returns a human description, or null.
 */
export function detectForbidden (buf: Buffer): string | null {
  const hit = FORBIDDEN_PREFIXES.find(p => startsWith(buf, p.bytes))
  if (hit) return hit.what
  return detectMarkup(buf)
}

/**
 * Identify the container from the leading bytes. Needs ~32 bytes; anything
 * shorter can only ever be `unknown`.
 *
 * ISO-BMFF (mp4/mov/heic/avif) all share a `....ftyp` box at offset 4 and are
 * separated by their brand, so that family is decoded together.
 */
export function sniffContainer (buf: Buffer): Container {
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return Container.jpeg
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return Container.png
  if (startsWith(buf, [0x47, 0x49, 0x46, 0x38])) return Container.gif // GIF8(7|9)a
  if (startsWith(buf, [0x1a, 0x45, 0xdf, 0xa3])) return Container.matroska // EBML

  // RIFF family: RIFF....WEBP is an image, RIFF....AVI_ is a video.
  if (startsWith(buf, [0x52, 0x49, 0x46, 0x46]) && buf.length >= 12) {
    const form = buf.subarray(8, 12).toString('latin1')
    if (form === 'WEBP') return Container.webp
    if (form === 'AVI ') return Container.riff
    return Container.unknown
  }

  // TIFF and its RAW derivatives: little-endian `II*\0` or big-endian `MM\0*`.
  if (startsWith(buf, [0x49, 0x49, 0x2a, 0x00]) || startsWith(buf, [0x4d, 0x4d, 0x00, 0x2a])) {
    return Container.tiff
  }

  // ISO base media file format: a `ftyp` box at offset 4, brand at offset 8.
  if (buf.length >= 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('latin1')
    if (brand === 'avif' || brand === 'avis') return Container.avif
    if (brand.startsWith('hei') || brand === 'mif1' || brand === 'msf1') return Container.heic
    return Container.isobmff
  }

  return Container.unknown
}

export interface SniffResult {
  container: Container
  /** Null when the file is acceptable; otherwise why it was rejected. */
  rejection: string | null
}

/**
 * The full content check for one file's leading bytes.
 *
 * Order matters: the outright-forbidden shapes are tested FIRST, so a zip or
 * an HTML document is reported as what it is rather than as "unrecognised".
 * That keeps the operator's log honest about what someone tried to upload.
 */
export function sniff (buf: Buffer, extension: string, requireMatch: boolean): SniffResult {
  const forbidden = detectForbidden(buf)
  if (forbidden) {
    return { container: Container.unknown, rejection: 'content is a ' + forbidden }
  }

  const container = sniffContainer(buf)
  if (!requireMatch) {
    return { container, rejection: null }
  }

  if (container === Container.unknown) {
    return { container, rejection: 'content does not match any accepted media format' }
  }
  if (!CONTAINER_EXTENSIONS[container].includes(extension)) {
    return {
      container,
      rejection: `content is ${container} but the filename claims .${extension}`
    }
  }
  return { container, rejection: null }
}

/** Exposed for tests and for the screening module's dimension parsing. */
export const containerExtensions = CONTAINER_EXTENSIONS
