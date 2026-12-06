import path from 'path'
import { sanitize } from '../utils/sanitize'
import { Container, containerExtensions } from './sniff'

/*
  Filename hygiene for uploads.

  The uploader controls this string completely, and it travels a long way: into
  Immich's `originalFileName`, onto the Immich host's filesystem, into the
  gallery UI, and back out through Content-Disposition on download. Every one
  of those is a different escaping context, so the name is rebuilt from a safe
  alphabet here rather than escaped at each destination.

  `utils/sanitize.ts` (upstream) already handles the illegal-character and
  Windows-reserved-name cases. It does NOT handle Unicode bidirectional
  overrides, which is the gap that matters most for a name a stranger supplies:
  "photo‮gnp.exe" renders to a reader as "photo exe.png" while remaining an
  .exe on disk. So we strip those first, then delegate.
*/

/** Longest filename we keep, before the extension is re-appended. */
const MAX_STEM = 96

/**
 * Unicode characters that reorder how text renders without changing the bytes:
 * the bidi embedding/override/isolate controls, plus the zero-width joiners
 * used to the same effect. Stripped outright - no legitimate filename needs
 * to control its own rendering direction.
 */
const DECEPTIVE_CHARS = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g

/**
 * Derive the filename to send to Immich.
 *
 * `container` is the type we actually DETECTED, not the one claimed. The
 * extension is taken from the uploader's name only when it is already a valid
 * extension for that container; otherwise it is replaced with the container's
 * canonical one. That keeps the name honest without rejecting the ".jpeg" vs
 * ".jpg" kind of harmless variation.
 */
export function safeUploadFilename (original: string, container: Container): string {
  const claimedExtension = extensionOf(original)
  const extension = resolveExtension(claimedExtension, container)

  // basename() first: the uploader may send a path, and multipart parsers
  // differ on whether they strip it. Handle both separator conventions,
  // because a Windows client can send backslashes to a Linux server.
  const base = path.basename(original.replace(/\\/g, '/'))
  const stem = base.slice(0, base.length - (claimedExtension ? claimedExtension.length + 1 : 0))

  const cleaned = sanitize(stem.replace(DECEPTIVE_CHARS, ''))
    // Collapse anything outside a conservative alphabet. Unicode letters are
    // kept (people name photos in their own language); punctuation is not.
    .replace(/[^\p{L}\p{N}._ -]/gu, '_')
    .replace(/\s+/g, ' ')
    .replace(/_{2,}/g, '_')
    .trim()
    .slice(0, MAX_STEM)
    // A leading dot would make a hidden file; trailing dots break on Windows.
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')

  return (cleaned || 'upload') + '.' + extension
}

/** Lowercased extension without the dot, or '' when there isn't a usable one. */
export function extensionOf (filename: string): string {
  const match = filename.toLowerCase().match(/\.([a-z0-9]{1,10})$/)
  return match ? match[1] : ''
}

/**
 * Keep the claimed extension when it genuinely belongs to the detected
 * container; otherwise fall back to that container's canonical extension.
 */
function resolveExtension (claimed: string, container: Container): string {
  const valid = containerExtensions[container] || []
  if (claimed && valid.includes(claimed)) return claimed
  return valid[0] || 'bin'
}
