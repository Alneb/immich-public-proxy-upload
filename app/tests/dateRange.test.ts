import { describe, expect, it } from 'vitest'
import { itemDateRange } from '../src/view/dateRange'
import { GalleryItem } from '../src/shared/types'

/*
  [FORK] The album header's "May 15 - Sep 9, 2026" line.

  The formatting rules exist to avoid repeating the year when the span does
  not justify it, so each branch is asserted explicitly - the whole value of
  the helper is in choosing the right one.
*/

function item (date?: string, overrides: Partial<GalleryItem> = {}): GalleryItem {
  return {
    id: 'a' + Math.random(),
    type: 'IMAGE',
    previewUrl: '/p',
    thumbnailUrl: '/t',
    downloadFilename: 'a.jpg',
    localDateTime: date,
    ...overrides
  } as GalleryItem
}

describe('itemDateRange', () => {
  it('returns undefined for an empty album', () => {
    expect(itemDateRange([])).toBeUndefined()
  })

  it('returns undefined when no item carries a date', () => {
    expect(itemDateRange([item(), item()])).toBeUndefined()
  })

  it('renders a single formatted date when everything is on one day', () => {
    const range = itemDateRange([
      item('2026-09-09T08:00:00'),
      item('2026-09-09T19:30:00')
    ])
    expect(range).toBe('Sep 9, 2026')
  })

  it('omits the repeated year when the span stays inside one year', () => {
    const range = itemDateRange([
      item('2026-05-15T10:00:00'),
      item('2026-09-09T10:00:00')
    ])
    expect(range).toBe('May 15 – Sep 9, 2026')
  })

  it('states both years when the span crosses a new year', () => {
    const range = itemDateRange([
      item('2025-12-15T10:00:00'),
      item('2026-09-09T10:00:00')
    ])
    expect(range).toBe('Dec 15, 2025 – Sep 9, 2026')
  })

  it('finds the true extremes regardless of item order', () => {
    const range = itemDateRange([
      item('2026-07-01T10:00:00'),
      item('2026-05-15T10:00:00'),
      item('2026-09-09T10:00:00'),
      item('2026-06-02T10:00:00')
    ])
    expect(range).toBe('May 15 – Sep 9, 2026')
  })

  it('falls back to fileCreatedAt when localDateTime is absent', () => {
    const range = itemDateRange([
      item(undefined, { fileCreatedAt: '2026-05-15T10:00:00' }),
      item(undefined, { fileCreatedAt: '2026-09-09T10:00:00' })
    ])
    expect(range).toBe('May 15 – Sep 9, 2026')
  })

  it('prefers localDateTime over fileCreatedAt', () => {
    // localDateTime is the photographer's wall clock, which is what the date
    // grouping buckets by - the header must agree with the group headers.
    const range = itemDateRange([
      item('2026-01-02T10:00:00', { fileCreatedAt: '2020-01-01T10:00:00' })
    ])
    expect(range).toBe('Jan 2, 2026')
  })

  it('skips an unparseable timestamp instead of blanking the whole range', () => {
    // One corrupt asset must not cost the header its date line.
    const range = itemDateRange([
      item('not a date'),
      item('2026-05-15T10:00:00'),
      item('2026-09-09T10:00:00')
    ])
    expect(range).toBe('May 15 – Sep 9, 2026')
  })

  it('returns undefined when every date is unparseable', () => {
    expect(itemDateRange([item('nope'), item('also nope')])).toBeUndefined()
  })
})
