import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { ASSET_VERSION, APP_VERSION, PUBLIC_DIR, fingerprintDirectory } from '../src/version'

/*
  [FORK] The cache-busting segment for /share/static.

  These pin the bug of session-003: assets are served `immutable` for a year
  with the version segment as their only cache key, so a rebuild that changed
  `style.css` republished new bytes at an old URL and browsers never asked for
  them again. Three unrelated-looking symptoms (unstyled password page, dead
  select button, missing timeline) were that one stale cache.

  The invariant that must never regress: the served tree changes => the segment
  changes. Everything below is one half of that statement.
*/

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ipp-fingerprint-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/** Write a file with an mtime we control, so the test never races the clock. */
function write (relative: string, content: string, mtimeSec = 1_700_000_000) {
  const full = join(root, relative)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, content)
  utimesSync(full, mtimeSec, mtimeSec)
}

describe('fingerprintDirectory', () => {
  it('is stable for an unchanged tree', () => {
    write('style.css', 'body{}')
    write('js/client/init.js', 'export {}')
    expect(fingerprintDirectory(root)).toBe(fingerprintDirectory(root))
  })

  it('changes when a file is rewritten with the same length', () => {
    // The case that actually bit us: an edit that keeps the byte count. Only
    // the mtime moves, which is why the fingerprint includes it.
    write('style.css', 'body{}')
    const before = fingerprintDirectory(root)
    write('style.css', 'html{}', 1_700_000_999)
    expect(fingerprintDirectory(root)).not.toBe(before)
  })

  it('changes when a file changes size', () => {
    write('style.css', 'body{}')
    const before = fingerprintDirectory(root)
    write('style.css', 'body{color:red}')
    expect(fingerprintDirectory(root)).not.toBe(before)
  })

  it('notices files nested below subdirectories', () => {
    write('js/client/init.js', 'export {}')
    const before = fingerprintDirectory(root)
    write('js/client/scrubber.js', 'export {}')
    expect(fingerprintDirectory(root)).not.toBe(before)
  })

  it('throws on an unreadable root, so the caller can fall back', () => {
    expect(() => fingerprintDirectory(join(root, 'does-not-exist'))).toThrow()
  })
})

describe('ASSET_VERSION', () => {
  it('carries the app version plus a fingerprint suffix', () => {
    expect(ASSET_VERSION.startsWith(encodeURIComponent(APP_VERSION) + '-')).toBe(true)
    expect(ASSET_VERSION).toMatch(/-[0-9a-f]{8}$/)
  })

  it('matches a fresh fingerprint of the directory that is actually served', () => {
    // PUBLIC_DIR is the single constant both the mount and the segment use;
    // if they ever drift, this is the test that fails.
    expect(ASSET_VERSION).toBe(encodeURIComponent(APP_VERSION + '-' + fingerprintDirectory(PUBLIC_DIR)))
  })

  it('stays URL-safe', () => {
    // It becomes a path segment in every asset URL, so it must survive being
    // pasted into one. Not `toBe(encodeURIComponent(ASSET_VERSION))`: that
    // would double-encode an already-escaped version string and fail on a
    // version like `1.0+build`.
    expect(ASSET_VERSION).toMatch(/^[A-Za-z0-9._~%-]+$/)
  })
})
