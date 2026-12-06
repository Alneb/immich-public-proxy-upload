import { describe, expect, it } from 'vitest'
import { Container } from '../src/upload/sniff'
import { extensionOf, safeUploadFilename } from '../src/upload/filename'

/*
  Filename hygiene. This string is fully attacker-controlled and ends up on the
  Immich host's filesystem, in the gallery UI, and in a Content-Disposition
  header, so it is rebuilt from a safe alphabet rather than escaped per-use.
*/

describe('extensionOf', () => {
  it('lowercases and strips the dot', () => {
    expect(extensionOf('Photo.JPG')).toBe('jpg')
  })

  it('returns empty for a name with no extension', () => {
    expect(extensionOf('photo')).toBe('')
  })

  it('ignores an absurdly long trailing segment', () => {
    expect(extensionOf('photo.' + 'a'.repeat(50))).toBe('')
  })
})

describe('safeUploadFilename', () => {
  it('keeps an ordinary name intact', () => {
    expect(safeUploadFilename('beach day.jpg', Container.jpeg)).toBe('beach day.jpg')
  })

  it('keeps non-ASCII letters - people name photos in their own language', () => {
    expect(safeUploadFilename('平和.jpg', Container.jpeg)).toBe('平和.jpg')
    expect(safeUploadFilename('niños.jpg', Container.jpeg)).toBe('niños.jpg')
  })

  it('strips a directory path, forward or back slashed', () => {
    expect(safeUploadFilename('../../etc/passwd.jpg', Container.jpeg)).toBe('passwd.jpg')
    expect(safeUploadFilename('C:\\Windows\\System32\\evil.jpg', Container.jpeg)).toBe('evil.jpg')
  })

  it('strips bidi overrides that disguise the real extension', () => {
    // "photo\u202Egnp.exe" renders to a human as "photo exe.png" while being
    // an .exe on disk. utils/sanitize.ts does not catch this; we must.
    const deceptive = 'photo\u202Egnp.exe'
    const result = safeUploadFilename(deceptive, Container.png)
    expect(result).not.toContain('\u202E')
    expect(result.endsWith('.png')).toBe(true)
  })

  it('strips zero-width characters', () => {
    const result = safeUploadFilename('inv\u200Bisible.jpg', Container.jpeg)
    expect(result).not.toContain('\u200B')
  })

  it('removes control characters and NUL', () => {
    const result = safeUploadFilename('bad\u0000name\u001F.jpg', Container.jpeg)
    // Checked by code point rather than a regex: eslint's no-control-regex
    // rule exists because control characters in a pattern are unreviewable,
    // and the rule is right - this reads better anyway.
    const codes = [...result].map(c => c.charCodeAt(0))
    expect(codes.every(code => code > 0x1f)).toBe(true)
  })

  it('neutralises Windows reserved names', () => {
    expect(safeUploadFilename('CON.jpg', Container.jpeg)).not.toMatch(/^CON\./i)
  })

  it('never produces a hidden file', () => {
    expect(safeUploadFilename('.hidden.jpg', Container.jpeg).startsWith('.')).toBe(false)
  })

  it('always yields a usable name, even from an empty one', () => {
    expect(safeUploadFilename('', Container.jpeg)).toBe('upload.jpg')
    expect(safeUploadFilename('.jpg', Container.jpeg)).toBe('upload.jpg')
  })

  it('caps the length', () => {
    const result = safeUploadFilename('a'.repeat(500) + '.jpg', Container.jpeg)
    expect(result.length).toBeLessThanOrEqual(110)
  })

  it('forces the extension to match the DETECTED container, not the claim', () => {
    // A file whose bytes are PNG cannot keep a .jpg name, whatever the
    // uploader asked for. The sniffer would already have rejected this
    // combination; this is the second line if it is ever relaxed.
    expect(safeUploadFilename('trick.jpg', Container.png)).toBe('trick.png')
  })

  it('keeps a valid alternative spelling for the detected container', () => {
    expect(safeUploadFilename('photo.jpeg', Container.jpeg)).toBe('photo.jpeg')
  })

  it('keeps the RAW extension for a TIFF-family file', () => {
    expect(safeUploadFilename('DSC_0001.nef', Container.tiff)).toBe('DSC_0001.nef')
  })
})
