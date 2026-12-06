import { describe, expect, it } from 'vitest'
import { Container, detectMarkup, sniff, sniffContainer } from '../src/upload/sniff'

/*
  The content gate. These tests encode the actual threat: Immich types an asset
  from its FILENAME EXTENSION alone, so anything that gets past this module is
  ingested as whatever the uploader claimed it was.
*/

// Minimal but genuine container headers.
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60)])
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from([0, 0, 0, 13]), Buffer.from('IHDR'),
  Buffer.from([0, 0, 0x04, 0x00]), Buffer.from([0, 0, 0x03, 0x00]),
  Buffer.alloc(20)
])
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([0x40, 0x00, 0x30, 0x00]), Buffer.alloc(20)])
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(40)])
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x20, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(40)])
const AVI = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x20, 0, 0, 0]), Buffer.from('AVI LIST'), Buffer.alloc(40)])
const MKV = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(40)])
const TIFF = Buffer.concat([Buffer.from([0x49, 0x49, 0x2a, 0x00]), Buffer.alloc(40)])
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypheic'), Buffer.alloc(40)])
const AVIF = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypavif'), Buffer.alloc(40)])

describe('sniffContainer', () => {
  it('identifies each accepted container from its header', () => {
    expect(sniffContainer(JPEG)).toBe(Container.jpeg)
    expect(sniffContainer(PNG)).toBe(Container.png)
    expect(sniffContainer(GIF)).toBe(Container.gif)
    expect(sniffContainer(MP4)).toBe(Container.isobmff)
    expect(sniffContainer(WEBP)).toBe(Container.webp)
    expect(sniffContainer(AVI)).toBe(Container.riff)
    expect(sniffContainer(MKV)).toBe(Container.matroska)
    expect(sniffContainer(TIFF)).toBe(Container.tiff)
    expect(sniffContainer(HEIC)).toBe(Container.heic)
    expect(sniffContainer(AVIF)).toBe(Container.avif)
  })

  it('separates the ISO-BMFF family by brand rather than lumping it together', () => {
    // heic/avif/mp4 share the ftyp box; only the brand distinguishes them, and
    // getting this wrong would let a .heic upload smuggle arbitrary ftyp data.
    expect(sniffContainer(HEIC)).not.toBe(sniffContainer(MP4))
    expect(sniffContainer(AVIF)).not.toBe(sniffContainer(MP4))
  })

  it('does not mistake a RIFF container for WebP just because it is RIFF', () => {
    expect(sniffContainer(AVI)).toBe(Container.riff)
  })
})

describe('sniff - extension agreement', () => {
  it('accepts a real JPEG called .jpg', () => {
    expect(sniff(JPEG, 'jpg', true).rejection).toBeNull()
  })

  it('accepts the .jpeg spelling for a JPEG', () => {
    expect(sniff(JPEG, 'jpeg', true).rejection).toBeNull()
  })

  it('REJECTS a PNG wearing a .jpg extension', () => {
    const result = sniff(PNG, 'jpg', true)
    expect(result.rejection).toContain('png')
  })

  it('REJECTS an MP4 wearing a .jpg extension', () => {
    expect(sniff(MP4, 'jpg', true).rejection).not.toBeNull()
  })

  it('accepts a RAW file on the TIFF header it really has', () => {
    // CR2/NEF/ARW are TIFF derivatives; rejecting them would break real cameras.
    expect(sniff(TIFF, 'cr2', true).rejection).toBeNull()
    expect(sniff(TIFF, 'nef', true).rejection).toBeNull()
  })
})

describe('sniff - hostile content', () => {
  it('rejects HTML renamed to .jpg', () => {
    const html = Buffer.from('<!DOCTYPE html><script>alert(1)</script>')
    expect(sniff(html, 'jpg', true).rejection).not.toBeNull()
  })

  it('rejects an SVG renamed to .png, even with leading whitespace and a BOM', () => {
    const svg = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('   \n\t<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>')
    ])
    expect(sniff(svg, 'png', true).rejection).not.toBeNull()
    expect(detectMarkup(svg)).toBe('<svg')
  })

  it('rejects a ZIP renamed to .mp4', () => {
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(40)])
    expect(sniff(zip, 'mp4', true).rejection).toContain('ZIP')
  })

  it('rejects a Windows executable renamed to .jpg', () => {
    const exe = Buffer.concat([Buffer.from([0x4d, 0x5a]), Buffer.alloc(60)])
    expect(sniff(exe, 'jpg', true).rejection).toContain('Windows executable')
  })

  it('rejects an ELF binary', () => {
    const elf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(60)])
    expect(sniff(elf, 'png', true).rejection).toContain('ELF')
  })

  it('rejects a shell script', () => {
    expect(sniff(Buffer.from('#!/bin/sh\nrm -rf /'), 'jpg', true).rejection).toContain('shebang')
  })

  it('rejects a DjVu container - the ExifTool CVE-2021-22204 vector', () => {
    const djvu = Buffer.concat([Buffer.from('AT&TFORM'), Buffer.alloc(40)])
    expect(sniff(djvu, 'jpg', true).rejection).toContain('DjVu')
  })

  it('rejects unidentifiable bytes rather than letting them through', () => {
    // Fail closed: an unrecognised container is a rejection, not a shrug.
    const noise = Buffer.alloc(64, 0x5a)
    expect(sniff(noise, 'jpg', true).rejection).not.toBeNull()
  })

  it('still rejects outright-forbidden content when matching is disabled', () => {
    // requireMagicByteMatch:false relaxes the AGREEMENT rule only. A zip or an
    // HTML document must never be accepted on any setting.
    expect(sniff(Buffer.from('<!DOCTYPE html>'), 'jpg', false).rejection).not.toBeNull()
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(40)])
    expect(sniff(zip, 'jpg', false).rejection).not.toBeNull()
  })
})
