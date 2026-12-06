/*
  [FORK] The timeline scrubber: the date rail down the right edge of the grid
  that shows where you are in time and can be grabbed to jump.

  Design notes that matter, from PLAN-TIMELINE-SCRUBBER.md:

  - The hard part was already solved. `layout.ts` gives every item an absolute
    `top` inside a container of known `totalHeight`, so `date -> y` and
    `y -> date` are both lookups over data that already exists. There is no
    second layout pass and no new geometry.

  - It is deliberately NOT built on `state.headers`. Those exist only when
    `ipp.gallery.groupByDate` is set, so a rail built on them would silently
    vanish for every share that does not group. The buckets are derived from
    `state.items` + `state.layout` using the same
    `localDateTime || fileCreatedAt` fallback as `groupItemsByDate` and
    `view/dateRange.ts`, so the rail works either way.

  - Position on the rail is proportional to PHOTO COUNT, not to elapsed time.
    A holiday week with 400 photos takes more rail than the quiet year around
    it. That is what makes the thumb line up with the scrollbar, which is the
    property people actually rely on; Immich makes the same trade. It is
    stated here because "the timeline is uneven" is the most likely bug report
    and it is not a bug.

  - Self-contained: it reads `state`, writes its own DOM, and calls
    `window.scrollTo`. Nothing else reads its state, so if it breaks, it
    breaks alone.
*/

import { state } from './state.js'

/** A contiguous run of items sharing a month, with its extent on the rail. */
interface Segment {
  /** Bucket key, `YYYY-MM`. */
  key: string
  /** Short label for the rail, e.g. "May" or "2025". */
  label: string
  /** Full label for the drag bubble, e.g. "May 2026". */
  full: string
  /** Fraction of total scroll height where this month starts / ends (0..1). */
  start: number
  end: number
}

/** Fade the rail out this long after the last scroll or pointer interaction. */
const IDLE_HIDE_MS = 1500
/** Never print two tick labels closer together than this, in pixels. */
const MIN_LABEL_GAP_PX = 32
/** Breathing room between the top chrome and the first tick. */
const CHROME_GAP_PX = 10
/** A tick label is centred on its position, so keep this much off each end. */
const LABEL_EDGE_PAD_PX = 9
/** However tall the chrome is, the rail never gives up more than this share. */
const MAX_INSET_FRACTION = 0.4
/** How close to the right edge a mouse has to come to summon the rail. */
const SUMMON_ZONE_PX = 72

/*
  [FORK] How finely the rail buckets time.

  A month rail is right for an album that spans a year. It is useless for the
  common case of one holiday: 140 photos, all of September, bucket into a single
  month, and the rail hides itself because one bucket is a label rather than a
  timeline. That is exactly what a user hit - a perfectly healthy rail deciding
  it had nothing to say.

  So the unit adapts to the span. Immich does the same thing for the same
  reason: what people navigate by is whatever varies across the album in front
  of them.
*/
type Granularity = 'month' | 'day'

/** Characters of an ISO date that identify a bucket at each granularity. */
const KEY_LENGTH: Record<Granularity, number> = { month: 7, day: 10 }
/** Characters identifying the coarser unit above it - the year, or the month. */
const MAJOR_LENGTH: Record<Granularity, number> = { month: 4, day: 7 }
/**
 * Distinct months from which the rail switches to month buckets. Below it, days
 * are what varies, so days are what the rail shows: a fortnight in Italy gets a
 * usable rail instead of one tick, and a two-month trip gets ~40 day buckets
 * rather than two month ones.
 */
const MONTHS_FOR_MONTH_BUCKETS = 3

let rail: HTMLElement | null = null
let thumb: HTMLElement | null = null
let bubble: HTMLElement | null = null
let segments: Segment[] = []
/** Bucket size of the current `segments`, chosen in `buildTimeline`. */
let granularity: Granularity = 'month'
let hideTimer: ReturnType<typeof setTimeout> | null = null
let dragging = false
/** Tick elements by segment key, so the current month can be highlighted. */
const ticks = new Map<string, HTMLElement>()
/** Which segment the thumb is currently in; only redraw when it changes. */
let currentKey: string | null = null
/*
  Scrollable height, cached.

  It is a `scrollHeight` read, which forces layout, and the drag path wants it
  on every pointermove. The value only changes when the layout does, and
  `refreshScrubber` runs on every layout pass, so caching it there is exact
  rather than merely cheap. `null` means "not measured yet".
*/
let cachedScrollMax: number | null = null
/** Rail geometry captured at pointerdown, so a drag does not re-measure. */
let dragBox: { top: number, height: number } | null = null

/** The photographer's date for an item, as the ISO string both fallbacks share. */
function itemDate (index: number): string {
  const item = state.items[index]
  return (item.localDateTime || item.fileCreatedAt || '')
}

/**
 * Pick the bucket size from how many distinct months the album actually covers.
 *
 * Counts only items that have a layout entry, because those are the ones that
 * occupy scroll height - the rail describes the page, not the album.
 */
function chooseGranularity (): Granularity {
  const months = new Set<string>()
  for (let i = 0; i < state.items.length; i++) {
    if (!state.layout[i]) continue
    const key = itemDate(i).slice(0, KEY_LENGTH.month)
    if (key) months.add(key)
    if (months.size >= MONTHS_FOR_MONTH_BUCKETS) return 'month'
  }
  return 'day'
}

/**
 * Bucket the items by date and record where each bucket sits as a fraction of
 * total scroll height.
 *
 * Runs over `state.layout` rather than over dates alone, because the rail has
 * to agree with the scrollbar: a bucket's position is where its photos actually
 * are on the page, not where it falls on a calendar.
 */
function buildTimeline (): Segment[] {
  const totalHeight = scrollableHeight()
  if (totalHeight <= 0) return []

  granularity = chooseGranularity()
  const out: Segment[] = []
  let current: Segment | null = null

  for (let i = 0; i < state.items.length; i++) {
    const entry = state.layout[i]
    if (!entry) continue
    const key = itemDate(i).slice(0, KEY_LENGTH[granularity])
    // Undated items still occupy scroll height, so they extend whatever
    // segment they fall in rather than being dropped - otherwise the rail
    // and the scrollbar drift apart.
    if (!key) {
      if (current) current.end = (entry.top + entry.height) / totalHeight
      continue
    }
    if (!current || current.key !== key) {
      current = {
        key,
        label: '',
        full: '',
        start: entry.top / totalHeight,
        end: (entry.top + entry.height) / totalHeight
      }
      out.push(current)
    } else {
      current.end = (entry.top + entry.height) / totalHeight
    }
  }

  return labelSegments(out, granularity)
}

/** Parse a bucket key (`YYYY-MM` or `YYYY-MM-DD`) as a UTC date. */
function keyToDate (key: string): Date {
  const [year, month, day] = key.split('-')
  return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day || 1)))
}

/**
 * Give each segment its labels.
 *
 * The short label drops the coarser unit while it is unchanged, and prints it
 * when it changes - so a month rail reads "2026 · May · Jun · Jul · 2025 · Dec"
 * rather than repeating the year twelve times, and a day rail reads
 * "Sep · 2 · 3 · 4 … Oct · 1" rather than repeating the month thirty times. The
 * full label, used by the drag bubble, always says everything.
 */
function labelSegments (list: Segment[], granularity: Granularity): Segment[] {
  const format = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(undefined, { ...options, timeZone: 'UTC' })
  const monthShort = format({ month: 'short' })
  const isMonthRail = granularity === 'month'

  // Printed when the coarser unit changes: the year on a month rail ("2026"),
  // the month on a day rail ("Sep").
  const majorLabel = isMonthRail
    ? (key: string) => key.slice(0, MAJOR_LENGTH.month)
    : (key: string) => monthShort.format(keyToDate(key))
  // Printed while it has not: the month, or the day of the month.
  const minorFormat = isMonthRail ? monthShort : format({ day: 'numeric' })
  // The drag bubble always says everything.
  const fullFormat = isMonthRail
    ? format({ month: 'long', year: 'numeric' })
    : format({ day: 'numeric', month: 'long', year: 'numeric' })

  let lastMajor: string | null = null
  for (const segment of list) {
    const date = keyToDate(segment.key)
    const majorKey = segment.key.slice(0, MAJOR_LENGTH[granularity])
    segment.full = fullFormat.format(date)
    segment.label = majorKey === lastMajor ? minorFormat.format(date) : majorLabel(segment.key)
    lastMajor = majorKey
  }
  return list
}

/** Height the page can actually scroll through, in CSS pixels. */
function scrollableHeight (): number {
  if (cachedScrollMax === null) {
    cachedScrollMax = Math.max(0, document.documentElement.scrollHeight - window.innerHeight)
  }
  return cachedScrollMax
}

/** Current scroll position as a 0..1 fraction. */
function scrollFraction (): number {
  const max = scrollableHeight()
  return max <= 0 ? 0 : clamp(window.scrollY / max, 0, 1)
}

function clamp (value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** The segment covering a 0..1 position on the rail. */
function segmentAt (fraction: number): Segment | null {
  if (!segments.length) return null
  for (const segment of segments) {
    if (fraction <= segment.end) return segment
  }
  return segments[segments.length - 1]
}

/**
 * Print the tick labels, thinning them to whatever the rail is tall enough to
 * show without them colliding.
 *
 * Deliberately keeps the FIRST label of each year over the month labels around
 * it when thinning: a rail that shows "May Jun Jul" with no year on it is less
 * useful than one showing "2026 ... 2025".
 */
function renderTicks () {
  if (!rail) return
  for (const old of rail.querySelectorAll('.scrubber-tick')) old.remove()
  ticks.clear()
  currentKey = null
  const railHeight = rail.clientHeight
  if (railHeight <= 0 || !segments.length) return

  /*
    Major boundaries first - the year on a month rail, the month on a day rail.
    They are the labels worth keeping under pressure: a rail showing "May Jun
    Jul" with no year tells you less than one showing "2026 … 2025", and a day
    rail of bare numbers tells you nothing at all without its months.
  */
  const width = MAJOR_LENGTH[granularity]
  const isMajorStart = (s: Segment, i: number) =>
    i === 0 || s.key.slice(0, width) !== segments[i - 1].key.slice(0, width)

  let lastY = -Infinity
  const place = (segment: Segment) => {
    // A label is centred on its position, so one at y=0 loses its top half off
    // the end of the rail. Clamp into the rail rather than dropping it: the
    // first label is usually the year, which is the one worth reading.
    const y = clamp(segment.start * railHeight, LABEL_EDGE_PAD_PX, railHeight - LABEL_EDGE_PAD_PX)
    if (y - lastY < MIN_LABEL_GAP_PX) return
    lastY = y
    const tick = document.createElement('span')
    tick.className = 'scrubber-tick'
    tick.style.top = y + 'px'
    tick.textContent = segment.label
    ticks.set(segment.key, tick)
    rail?.appendChild(tick)
  }

  const majorStarts = segments.filter(isMajorStart)
  // If even the major labels cannot all fit, show those alone and let the gap
  // rule thin them; otherwise interleave the finer buckets between them.
  const candidates = majorStarts.length * MIN_LABEL_GAP_PX > railHeight
    ? majorStarts
    : segments
  for (const segment of candidates) place(segment)
}

/** Move the thumb to the current scroll position. */
function syncThumb () {
  if (!thumb || !rail) return
  const fraction = scrollFraction()
  thumb.style.top = (fraction * rail.clientHeight) + 'px'
  const segment = segmentAt(fraction)
  if (!dragging && segment && bubble) bubble.textContent = segment.full
  markCurrent(segment)
}

/**
 * Light up the tick for the month the thumb is in, and dim the one it left.
 *
 * Without this the rail tells you where you are only while you are dragging
 * (the bubble) - during a normal scroll the thumb slides past a column of
 * equally grey labels and none of them is "here". Keyed by segment, so a
 * thinned-out month with no tick of its own simply leaves the year label lit.
 */
function markCurrent (segment: Segment | null) {
  const key = segment ? nearestTickKey(segment) : null
  if (key === currentKey) return
  if (currentKey) ticks.get(currentKey)?.classList.remove('current')
  currentKey = key
  if (key) ticks.get(key)?.classList.add('current')
}

/** The printed tick at or above this segment - labels get thinned, segments do not. */
function nearestTickKey (segment: Segment): string | null {
  if (ticks.has(segment.key)) return segment.key
  let candidate: string | null = null
  for (const item of segments) {
    if (item.key === segment.key) break
    if (ticks.has(item.key)) candidate = item.key
  }
  return candidate
}

/**
 * Keep the rail clear of the chrome across the top of the page: the album's
 * action pill (select / download / upload) and, in select mode, the fixed
 * toolbar.
 *
 * THE BUG THIS FIXES: the rail is a fixed 56px-wide column running the full
 * height of the viewport, and those buttons live in its top-right corner. Once
 * a scroll made the rail `visible` it also made it click-catching, so the
 * buttons under it stopped responding, and its ticks drew across them.
 *
 * Measured once per layout pass, NOT per scroll event. A scroll-dependent inset
 * would grow and shrink the rail as the header scrolled away, sliding every
 * tick with it and - much worse - changing the pointer-to-date mapping in the
 * middle of a drag. Reserving the worst case costs a few dozen pixels of rail
 * and is stable.
 */
function chromeInset (): number {
  let inset = 0
  // The toolbar is `hidden` until select mode starts, so it measures 0 and its
  // height has to come from the stylesheet that owns it. Reading the custom
  // property keeps one definition of "how tall is the select toolbar" instead
  // of a magic 56 sitting here waiting to drift.
  const toolbar = document.getElementById('select-toolbar')
  if (toolbar) {
    const declared = parseFloat(getComputedStyle(document.documentElement)
      .getPropertyValue('--select-toolbar-height'))
    inset = Math.max(inset, toolbar.offsetHeight, Number.isFinite(declared) ? declared : 0)
  }
  const actions = document.querySelector('.header-actions')
  if (actions) {
    // Document coordinates, not viewport: the pill sits at the top of the page
    // and scrolls away, but the rail is fixed, so what must be reserved is
    // where the pill is when you are AT the top - the worst case.
    // A zero-height box means the pill is not displayed (the action group is
    // rendered even when empty), and reserves nothing.
    const box = actions.getBoundingClientRect()
    if (box.height > 0) inset = Math.max(inset, box.top + window.scrollY + box.height)
  }
  if (inset > 0) inset += CHROME_GAP_PX
  return Math.round(clamp(inset, 0, window.innerHeight * MAX_INSET_FRACTION))
}

/** Show the rail, and arm the idle timer that will fade it again. */
function reveal () {
  rail?.classList.add('visible')
  if (hideTimer) clearTimeout(hideTimer)
  // While dragging or hovering, the rail must not vanish under the pointer.
  if (dragging) return
  hideTimer = setTimeout(() => {
    hideTimer = null
    if (!dragging) rail?.classList.remove('visible')
  }, IDLE_HIDE_MS)
}

/**
 * Translate a pointer position on the rail into a scroll position.
 *
 * Uses the box captured at pointerdown rather than re-measuring: the rail is
 * `position: fixed`, so its geometry cannot move under a drag, and
 * `getBoundingClientRect()` on every pointermove is a forced layout per frame
 * on a page that is already re-virtualising the grid at the same time.
 */
function scrollToPointer (clientY: number) {
  if (!rail) return
  const box = dragBox || railBox()
  const fraction = clamp((clientY - box.top) / box.height, 0, 1)
  window.scrollTo({ top: fraction * scrollableHeight() })
  const segment = segmentAt(fraction)
  if (segment && bubble) bubble.textContent = segment.full
  markCurrent(segment)
}

function railBox (): { top: number, height: number } {
  const box = rail?.getBoundingClientRect()
  return { top: box?.top || 0, height: box?.height || 0 }
}

function onPointerDown (event: PointerEvent) {
  if (!rail || event.button !== 0) return
  dragging = true
  dragBox = railBox()
  rail.classList.add('dragging')
  // Capture, so the drag survives the pointer leaving the narrow rail - which
  // it will, constantly, because the rail is ~14px wide.
  rail.setPointerCapture(event.pointerId)
  scrollToPointer(event.clientY)
  event.preventDefault()
}

function onPointerMove (event: PointerEvent) {
  if (!dragging) return
  scrollToPointer(event.clientY)
  event.preventDefault()
}

function onPointerUp (event: PointerEvent) {
  if (!dragging) return
  dragging = false
  dragBox = null
  rail?.classList.remove('dragging')
  if (rail?.hasPointerCapture(event.pointerId)) rail.releasePointerCapture(event.pointerId)
  reveal()
}

/**
 * Rebuild the timeline after the layout changed. Every tile's `top` moves when
 * the container width changes, so the fractions are all stale.
 *
 * Exported for `virtualisation.ts` to call after `computeLayout`.
 */
export function refreshScrubber () {
  if (!rail) return
  // The layout just changed, so the cached page height is stale. Invalidate
  // before building the timeline, which measures it.
  cachedScrollMax = null
  segments = buildTimeline()
  // Fewer than two months is not a timeline, it is a label. Hide rather than
  // show a rail that cannot tell the visitor anything.
  rail.hidden = segments.length < 2
  /*
    Reserve the rail's column in the grid, rather than floating the rail over
    the last tile of every row. The class widens `#gallery`'s right margin, the
    container's ResizeObserver in `init.ts` notices and lays out again - and
    that second pass finds the class already set, so it settles immediately
    instead of oscillating. Segment count does not depend on the width, which
    is what makes that true.
  */
  document.body.classList.toggle('has-timeline', !rail.hidden)
  if (rail.hidden) return
  rail.style.setProperty('--scrubber-top', chromeInset() + 'px')
  renderTicks()
  syncThumb()
}

/**
 * Build the rail and wire it up. No-op when the gallery has no container or
 * the share opted out.
 *
 * Called from `init.ts` after the first layout pass, so `state.layout` is
 * already populated.
 */
export function setupScrubber () {
  if (!state.container || rail) return
  if (!state.items.length) return

  rail = document.createElement('div')
  rail.id = 'scrubber'
  rail.hidden = true
  // The rail is decorative duplication of the scrollbar for assistive tech -
  // everything it reaches is reachable by scrolling.
  rail.setAttribute('aria-hidden', 'true')

  thumb = document.createElement('div')
  thumb.className = 'scrubber-thumb'
  bubble = document.createElement('span')
  bubble.className = 'scrubber-bubble'
  thumb.appendChild(bubble)
  rail.appendChild(thumb)
  document.body.appendChild(rail)

  rail.addEventListener('pointerdown', onPointerDown)
  rail.addEventListener('pointermove', onPointerMove)
  rail.addEventListener('pointerup', onPointerUp)
  rail.addEventListener('pointercancel', onPointerUp)
  rail.addEventListener('mouseenter', reveal)

  window.addEventListener('scroll', () => {
    syncThumb()
    reveal()
  }, { passive: true })

  /*
    Summon the rail by moving towards it.

    Without this a mouse user cannot reach the rail at all except during the
    1.5s after a scroll: it is `pointer-events: none` while faded, so the
    `mouseenter` above never fires on a rail that is not already showing. The
    check is a cheap comparison on a passive listener, and only fine pointers
    get it - on touch there is no hovering, and scrolling already reveals it.
  */
  if (window.matchMedia?.('(hover: hover)').matches) {
    window.addEventListener('pointermove', (event: PointerEvent) => {
      if (rail?.hidden || dragging) return
      if (event.clientX >= window.innerWidth - SUMMON_ZONE_PX) reveal()
    }, { passive: true })
  }

  /*
    A viewport resize that does not change the container's width never reaches
    `computeLayout` (the ResizeObserver watches the container), but it does
    change the rail's height, the scrollable height and how much chrome sits
    above it. Refresh from here so the rail is not left describing the old
    window.
  */
  window.addEventListener('resize', refreshScrubber, { passive: true })

  refreshScrubber()
}
