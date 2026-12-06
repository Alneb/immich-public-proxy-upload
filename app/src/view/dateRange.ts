import dayjs from 'dayjs'
import { GalleryItem } from '../shared/types'

/*
  [FORK] The "May 15 - Sep 9, 2026" line an album header carries above its item
  count, in Immich and in the Photos-style header it descends from.

  Derived from the items the view already has rather than computed in
  `gallery/builder.ts` and threaded through as another prop: the view is the
  only consumer, the data is already there, and keeping it here means no
  caller signature changes (and so no upstream merge conflict in builder.ts).

  Every branch degrades to `undefined` rather than to a partial or wrong
  string - a header that silently omits the range is fine, one that shows
  "Invalid Date" is not.
*/

/** An asset's own wall-clock date, preferring the photographer's local time. */
function itemDate (item: GalleryItem): string | undefined {
  return item.localDateTime || item.fileCreatedAt
}

/**
 * Format the span covered by a set of gallery items, or `undefined` when no
 * item carries a usable date.
 *
 * Formats follow what the span actually justifies, so the year is never
 * repeated needlessly:
 *
 *   single date        -> `Sep 9, 2026`
 *   same year          -> `May 15 - Sep 9, 2026`
 *   crossing new year  -> `Dec 15, 2025 - Sep 9, 2026`
 *
 * The separator is an en dash, which is what a date range takes.
 */
export function itemDateRange (items: readonly GalleryItem[]): string | undefined {
  let earliest: dayjs.Dayjs | undefined
  let latest: dayjs.Dayjs | undefined

  for (const item of items) {
    const raw = itemDate(item)
    if (!raw) continue
    const parsed = dayjs(raw)
    // An unparseable timestamp is skipped rather than poisoning the range;
    // one bad asset should not blank the whole header line.
    if (!parsed.isValid()) continue
    if (!earliest || parsed.isBefore(earliest)) earliest = parsed
    if (!latest || parsed.isAfter(latest)) latest = parsed
  }

  if (!earliest || !latest) return undefined

  const DAY = 'MMM D, YYYY'
  if (earliest.isSame(latest, 'day')) return latest.format(DAY)
  if (earliest.isSame(latest, 'year')) {
    return earliest.format('MMM D') + ' – ' + latest.format(DAY)
  }
  return earliest.format(DAY) + ' – ' + latest.format(DAY)
}
