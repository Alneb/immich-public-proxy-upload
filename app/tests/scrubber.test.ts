// @vitest-environment jsdom
import { describe, expect, it, beforeEach, vi, afterEach } from 'vitest'
import { state } from '../src/client/state'
import { setupScrubber, refreshScrubber } from '../src/client/scrubber'
import { GalleryItem } from '../src/shared/types'

/*
  [FORK] The timeline rail.

  The interesting property is the one the plan called out: position on the rail
  is proportional to PHOTO COUNT, not to elapsed time, so the thumb always
  agrees with the scrollbar. Several tests below pin exactly that, because
  "the timeline is uneven" is the likeliest bug report and it is not a bug.

  jsdom reports 0 for every layout measurement, so the rail's height and the
  document's scroll height are stubbed. That is honest here: the code under
  test is arithmetic over `state.layout` plus DOM writes, and neither needs a
  real layout engine - it needs numbers that behave like one.
*/

const RAIL_HEIGHT = 600
const VIEWPORT = 800
const ROW = 200

/*
  Build `count` items spread across the given month keys, in layout order.

  Replaces only the gallery container, never the whole body: the scrubber
  module holds its rail in a module-level `let` and mounts exactly once, so
  wiping the body would detach the rail while the module still believed it was
  mounted. That singleton is correct for a real page, which builds its gallery
  once - the harness works with it rather than adding a reset hook to
  production code for the tests' benefit.
*/
function buildGallery (months: string[], perMonth = 3) {
  document.getElementById('gallery')?.remove()
  const container = document.createElement('div')
  container.id = 'gallery'
  document.body.insertBefore(container, document.body.firstChild)
  state.container = container

  const items: GalleryItem[] = []
  const layout = []
  let top = 0
  for (const month of months) {
    for (let i = 0; i < perMonth; i++) {
      items.push({
        id: month + '-' + i,
        type: 'IMAGE',
        previewUrl: '/p',
        thumbnailUrl: '/t',
        downloadFilename: 'a.jpg',
        localDateTime: month + '-15T12:00:00'
      } as GalleryItem)
      layout.push({ index: layout.length, left: 0, top, width: 100, height: ROW })
      top += ROW
    }
  }
  state.items = items
  state.layout = layout
  state.renderedTiles.clear()
  state.selected.clear()

  // Make the stubbed page exactly as tall as the layout says it is.
  stubHeights(top + VIEWPORT)
}

function stubHeights (scrollHeight: number) {
  Object.defineProperty(document.documentElement, 'scrollHeight', {
    value: scrollHeight, configurable: true
  })
  Object.defineProperty(window, 'innerHeight', { value: VIEWPORT, configurable: true })
}

/** jsdom has no layout, so give the rail a height and a screen position. */
function stubRail () {
  const rail = document.getElementById('scrubber') as HTMLElement
  Object.defineProperty(rail, 'clientHeight', { value: RAIL_HEIGHT, configurable: true })
  rail.getBoundingClientRect = () => ({
    top: 0,
    bottom: RAIL_HEIGHT,
    left: 0,
    right: 56,
    width: 56,
    height: RAIL_HEIGHT,
    x: 0,
    y: 0,
    toJSON: () => ({})
  })
  return rail
}

const scrollMax = () => document.documentElement.scrollHeight - VIEWPORT

function scrollTo (y: number) {
  Object.defineProperty(window, 'scrollY', { value: y, configurable: true })
  window.dispatchEvent(new window.Event('scroll'))
}

const rail = () => document.getElementById('scrubber') as HTMLElement
const thumb = () => document.querySelector('.scrubber-thumb') as HTMLElement
const bubble = () => document.querySelector('.scrubber-bubble') as HTMLElement
const tickLabels = () =>
  Array.from(document.querySelectorAll('.scrubber-tick')).map(t => t.textContent)

/** The bubble / tick text the module should produce, in whatever locale runs. */
const asDate = (key: string) =>
  new Date(Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, 1))
const monthLabel = (key: string) =>
  new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(asDate(key))
const shortMonth = (key: string) =>
  new Intl.DateTimeFormat(undefined, { month: 'short', timeZone: 'UTC' }).format(asDate(key))
/** Full day label, as the drag bubble prints it in whatever locale runs. */
const dayLabel = (key: string) =>
  new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, Number(key.slice(8, 10)))))

beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(window, 'scrollY', { value: 0, configurable: true })
  window.scrollTo = vi.fn((opts: never) => {
    const top = (opts as unknown as { top: number }).top
    Object.defineProperty(window, 'scrollY', { value: top, configurable: true })
  }) as never
})

afterEach(() => {
  vi.useRealTimers()
})

/**
 * Lay out the given months, make sure the rail is mounted and measurable, and
 * refresh it. `setupScrubber` is a no-op after the first call, which is what
 * a real page does too.
 */
function mount (months: string[], perMonth = 3) {
  buildGallery(months, perMonth)
  setupScrubber()
  stubRail()
  refreshScrubber()
}

describe('mounting', () => {
  it('builds a rail with a thumb and a date bubble', () => {
    mount(['2026-05', '2026-06', '2026-07'])
    expect(rail()).not.toBeNull()
    expect(thumb()).not.toBeNull()
    expect(bubble()).not.toBeNull()
  })
})

describe('timeline mapping', () => {
  beforeEach(() => {
    mount(['2026-05', '2026-06', '2026-07'])
  })

  it('shows the rail once there are at least two months', () => {
    expect(rail().hidden).toBe(false)
  })

  it('hides itself for a single month, which is a label not a timeline', () => {
    mount(['2026-05'])
    expect(rail().hidden).toBe(true)
  })

  it('puts the thumb at the top when the page is at the top', () => {
    scrollTo(0)
    expect(thumb().style.top).toBe('0px')
  })

  it('puts the thumb at the bottom of the rail at full scroll', () => {
    scrollTo(scrollMax())
    expect(thumb().style.top).toBe(RAIL_HEIGHT + 'px')
  })

  it('tracks the scrollbar proportionally, not by elapsed time', () => {
    // Three months of equal photo COUNT means three equal thirds of rail,
    // regardless of how far apart the months are on a calendar.
    scrollTo(scrollMax() / 2)
    expect(parseFloat(thumb().style.top)).toBeCloseTo(RAIL_HEIGHT / 2, 0)
  })

  it('names the month under the thumb', () => {
    // Asserted against Intl rather than against English: the labels follow
    // the visitor's locale by design, and this machine's is not en-US.
    scrollTo(0)
    expect(bubble().textContent).toBe(monthLabel('2026-05'))
    scrollTo(scrollMax())
    expect(bubble().textContent).toBe(monthLabel('2026-07'))
  })

  it('gives a busy month more rail than a quiet one', () => {
    // The stated trade: position follows photo count. A month with six times
    // the photos occupies six times the rail, and that is what keeps the
    // thumb honest against the scrollbar.
    const months = ['2026-05', ...Array(6).fill('2026-06'), '2026-07']
    mount(months, 1)
    scrollTo(scrollMax() / 2)
    expect(bubble().textContent).toBe(monthLabel('2026-06'))
  })
})

describe('tick labels', () => {
  it('prints the year at a year boundary and the month within a year', () => {
    mount(['2025-12', '2026-01', '2026-02'])
    const labels = tickLabels()
    expect(labels[0]).toBe('2025')
    expect(labels[1]).toBe('2026')
    // Within 2026 the year is not repeated - the label is the month name in
    // the visitor's own locale.
    expect(labels[2]).toBe(shortMonth('2026-02'))
    expect(labels[2]).not.toBe('2026')
  })

  it('thins labels rather than overlapping them', () => {
    // 40 months into a 600px rail cannot show 40 labels with a 32px gap.
    const months = Array.from({ length: 40 }, (_, i) =>
      '20' + String(20 + Math.floor(i / 12)).padStart(2, '0') + '-' + String((i % 12) + 1).padStart(2, '0'))
    mount(months, 1)
    expect(tickLabels().length).toBeLessThanOrEqual(Math.ceil(RAIL_HEIGHT / 32) + 1)
    expect(tickLabels().length).toBeGreaterThan(0)
  })

  it('rebuilds its labels when the layout changes', () => {
    mount(['2026-05', '2026-06'])
    expect(tickLabels()).not.toContain('2024')
    mount(['2024-01', '2025-01', '2026-01'])
    expect(tickLabels()).toContain('2024')
  })
})

describe('drag to seek', () => {
  beforeEach(() => {
    mount(['2026-05', '2026-06', '2026-07'])
  })

  /*
    Every drag below ends with a pointerup. Leaving one open leaks `dragging`
    into the next test - which is exactly what a real browser would do if the
    release were lost, so the discipline belongs in the test rather than in a
    reset hook.
  */
  function pointer (type: string, clientY: number, init: Partial<PointerEventInit> = {}) {
    const event = new window.MouseEvent(type, {
      bubbles: true, cancelable: true, clientY, button: 0, ...init
    }) as unknown as PointerEvent
    Object.defineProperty(event, 'pointerId', { value: 1, configurable: true })
    return event
  }

  /** Stub the pointer-capture API jsdom does not implement. */
  function stubCapture () {
    rail().setPointerCapture = vi.fn()
    rail().hasPointerCapture = vi.fn(() => true)
    rail().releasePointerCapture = vi.fn()
  }

  /** Finish a drag, so `dragging` cannot leak into the next test. */
  const release = (clientY = 0) => rail().dispatchEvent(pointer('pointerup', clientY))

  it('scrolls to the grabbed position', () => {
    stubCapture()
    rail().dispatchEvent(pointer('pointerdown', RAIL_HEIGHT / 2))
    expect(window.scrollTo).toHaveBeenCalled()
    expect(window.scrollY).toBeCloseTo(scrollMax() / 2, 0)
    release()
  })

  it('keeps seeking as the pointer moves', () => {
    stubCapture()
    rail().dispatchEvent(pointer('pointerdown', 0))
    rail().dispatchEvent(pointer('pointermove', RAIL_HEIGHT))
    expect(window.scrollY).toBeCloseTo(scrollMax(), 0)
    release()
  })

  it('ignores a move that is not part of a drag', () => {
    rail().dispatchEvent(pointer('pointermove', RAIL_HEIGHT))
    expect(window.scrollY).toBe(0)
  })

  it('clamps a drag past either end of the rail', () => {
    stubCapture()
    rail().dispatchEvent(pointer('pointerdown', -500))
    expect(window.scrollY).toBe(0)
    rail().dispatchEvent(pointer('pointermove', RAIL_HEIGHT + 500))
    expect(window.scrollY).toBeCloseTo(scrollMax(), 0)
    release()
  })

  it('captures the pointer, so the drag survives leaving the narrow rail', () => {
    stubCapture()
    const capture = rail().setPointerCapture as ReturnType<typeof vi.fn>
    rail().dispatchEvent(pointer('pointerdown', 10))
    expect(capture).toHaveBeenCalledWith(1)
    release()
  })

  it('cancels the event so the page does not scroll as well as seek', () => {
    stubCapture()
    const event = pointer('pointerdown', 10)
    rail().dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    release()
  })
})

describe('idle fade', () => {
  beforeEach(() => {
    mount(['2026-05', '2026-06', '2026-07'])
  })

  it('reveals itself on scroll', () => {
    scrollTo(100)
    expect(rail().classList.contains('visible')).toBe(true)
  })

  it('fades out once scrolling stops', () => {
    scrollTo(100)
    vi.advanceTimersByTime(2000)
    expect(rail().classList.contains('visible')).toBe(false)
  })

  it('does not fade out from under a drag', () => {
    rail().setPointerCapture = vi.fn()
    rail().hasPointerCapture = vi.fn(() => true)
    rail().releasePointerCapture = vi.fn()
    scrollTo(100)
    rail().dispatchEvent(new window.MouseEvent('pointerdown', {
      bubbles: true, cancelable: true, clientY: 10, button: 0
    }))
    vi.advanceTimersByTime(5000)
    expect(rail().classList.contains('visible')).toBe(true)
    rail().dispatchEvent(new window.MouseEvent('pointerup', {
      bubbles: true, cancelable: true, clientY: 10, button: 0
    }))
  })
})

/*
  [FORK] Session-004: the rail used to run the full height of the viewport and
  the full width of its 56px hit area, over the top-bar buttons and over the
  last tile of every row. Once a scroll made it `visible` it also made it
  click-catching, so "the select photos button does not work" was the rail
  quietly eating the click.

  These pin the two halves of the fix - reserve a column, and start below the
  chrome - plus the polish that came with it.
*/

/** Put an album action pill on the page, sized like the real one. */
function addHeaderActions (top: number, height: number) {
  const pill = document.createElement('div')
  pill.className = 'header-actions'
  pill.getBoundingClientRect = () => ({
    top, bottom: top + height, left: 0, right: 100, width: 100, height, x: 0, y: top, toJSON: () => ({})
  })
  document.body.insertBefore(pill, document.body.firstChild)
  return pill
}

describe('clearing the top bar', () => {
  afterEach(() => {
    document.querySelector('.header-actions')?.remove()
    document.getElementById('select-toolbar')?.remove()
  })

  it('starts below the album action pill', () => {
    addHeaderActions(12, 44)
    mount(['2026-05', '2026-06', '2026-07'])
    // 12 + 44 of pill, plus the 10px gap the module adds.
    expect(rail().style.getPropertyValue('--scrubber-top')).toBe('66px')
  })

  it('reserves nothing for an action group that renders empty', () => {
    addHeaderActions(0, 0)
    mount(['2026-05', '2026-06', '2026-07'])
    expect(rail().style.getPropertyValue('--scrubber-top')).toBe('0px')
  })

  it('measures the pill in document coordinates, so scrolling does not shrink the reservation', () => {
    // The pill has scrolled 200px off the top; the rail is fixed, so what must
    // stay clear is still where the pill sits when the page is at the top.
    Object.defineProperty(window, 'scrollY', { value: 200, configurable: true })
    addHeaderActions(-188, 44)
    mount(['2026-05', '2026-06', '2026-07'])
    expect(rail().style.getPropertyValue('--scrubber-top')).toBe('66px')
    Object.defineProperty(window, 'scrollY', { value: 0, configurable: true })
  })

  it('never gives up more than 40% of the viewport, whatever it measures', () => {
    addHeaderActions(0, VIEWPORT)
    mount(['2026-05', '2026-06', '2026-07'])
    expect(rail().style.getPropertyValue('--scrubber-top')).toBe(VIEWPORT * 0.4 + 'px')
  })
})

describe('reserving the grid column', () => {
  it('reserves the column while the rail is showing', () => {
    mount(['2026-05', '2026-06', '2026-07'])
    expect(document.body.classList.contains('has-timeline')).toBe(true)
  })

  it('gives the column back when there is no timeline to show', () => {
    mount(['2026-05', '2026-06'])
    expect(document.body.classList.contains('has-timeline')).toBe(true)
    mount(['2026-05'])
    expect(document.body.classList.contains('has-timeline')).toBe(false)
  })
})

describe('the current month', () => {
  beforeEach(() => {
    mount(['2026-05', '2026-06', '2026-07'])
  })

  it('lights up the tick the thumb is in', () => {
    scrollTo(0)
    expect(document.querySelector('.scrubber-tick.current')?.textContent)
      .toBe(tickLabels()[0])
  })

  it('moves the highlight as the page scrolls', () => {
    scrollTo(scrollMax())
    expect(document.querySelectorAll('.scrubber-tick.current')).toHaveLength(1)
    expect(document.querySelector('.scrubber-tick.current')?.textContent)
      .toBe(shortMonth('2026-07'))
  })
})

describe('tick placement', () => {
  it('keeps the first label inside the rail instead of clipping it in half', () => {
    mount(['2026-05', '2026-06', '2026-07'])
    const first = document.querySelector('.scrubber-tick') as HTMLElement
    expect(parseFloat(first.style.top)).toBeGreaterThanOrEqual(1)
  })
})

describe('drag geometry', () => {
  it('holds the box it captured at pointerdown, rather than re-measuring per move', () => {
    mount(['2026-05', '2026-06', '2026-07'])
    const el = rail()
    el.setPointerCapture = vi.fn()
    el.hasPointerCapture = vi.fn(() => true)
    el.releasePointerCapture = vi.fn()
    el.dispatchEvent(new window.MouseEvent('pointerdown', {
      bubbles: true, cancelable: true, clientY: 0, button: 0
    }))
    // Something re-measures the rail mid-drag and gets a different answer -
    // a resize, or a chrome inset that moved. The drag must not jump.
    el.getBoundingClientRect = () => ({
      top: 300, bottom: 900, left: 0, right: 56, width: 56, height: 600, x: 0, y: 300, toJSON: () => ({})
    })
    el.dispatchEvent(new window.MouseEvent('pointermove', {
      bubbles: true, cancelable: true, clientY: RAIL_HEIGHT / 2, button: 0
    }))
    expect(window.scrollY).toBe(scrollMax() / 2)
    el.dispatchEvent(new window.MouseEvent('pointerup', {
      bubbles: true, cancelable: true, clientY: RAIL_HEIGHT / 2, button: 0
    }))
  })
})

/*
  [FORK] Session-003, part 5: bucket size adapts to the album's span.

  A user's 140-photo album was all one month, so the rail bucketed it into a
  single segment and hid itself — "fewer than two months is a label, not a
  timeline" was true and useless. Below three distinct months the rail buckets
  by DAY instead, because days are what varies in the album in front of you.
*/

/** Lay out `days` consecutive days of one month, `perDay` photos each. */
function buildDays (month: string, days: number, perDay = 4) {
  buildDaysAcross([month], days, perDay)
}

/** The same, spread over several months - `days` consecutive days in each. */
function buildDaysAcross (months: string[], days: number, perDay = 4) {
  document.getElementById('gallery')?.remove()
  const container = document.createElement('div')
  container.id = 'gallery'
  document.body.insertBefore(container, document.body.firstChild)
  state.container = container

  const items: GalleryItem[] = []
  const layout = []
  let top = 0
  for (const month of months) {
    for (let d = 1; d <= days; d++) {
      const day = String(d).padStart(2, '0')
      for (let i = 0; i < perDay; i++) {
        items.push({
          id: month + '-' + day + '-' + i,
          type: 'IMAGE',
          previewUrl: '/p',
          thumbnailUrl: '/t',
          downloadFilename: 'a.jpg',
          localDateTime: month + '-' + day + 'T12:00:00'
        } as GalleryItem)
        layout.push({ index: layout.length, left: 0, top, width: 100, height: ROW })
        top += ROW
      }
    }
  }
  state.items = items
  state.layout = layout
  state.renderedTiles.clear()
  state.selected.clear()
  stubHeights(top + VIEWPORT)

  setupScrubber()
  stubRail()
  refreshScrubber()
}

describe('bucket size follows the span', () => {
  it('shows a day rail for an album inside a single month', () => {
    buildDays('2026-09', 8)
    expect(rail().hidden).toBe(false)
    expect(tickLabels().length).toBeGreaterThan(1)
  })

  it('names the month once and then counts days', () => {
    buildDays('2026-09', 8)
    const labels = tickLabels()
    // First label is the month it is in; the rest are day numbers.
    expect(labels[0]).toBe(shortMonth('2026-09'))
    expect(labels.slice(1).every(l => /^\d+$/.test(l || ''))).toBe(true)
  })

  it('says the whole date in the drag bubble, not just the month', () => {
    buildDays('2026-09', 8)
    scrollTo(0)
    expect(bubble().textContent).toBe(dayLabel('2026-09-01'))
  })

  it('still hides when even the days are one bucket', () => {
    buildDays('2026-09', 1)
    expect(rail().hidden).toBe(true)
  })

  it('uses day buckets for a two-month span, where month buckets would give two ticks', () => {
    buildDaysAcross(['2026-08', '2026-09'], 6)
    const labels = tickLabels()
    expect(rail().hidden).toBe(false)
    // Both month names appear as major labels, with days between them.
    expect(labels).toContain(shortMonth('2026-08'))
    expect(labels).toContain(shortMonth('2026-09'))
    expect(labels.length).toBeGreaterThan(2)
  })

  it('switches to month buckets once three months are involved', () => {
    mount(['2026-05', '2026-06', '2026-07'])
    // Month rail: the year leads, then month names - no bare day numbers.
    expect(tickLabels()[0]).toBe('2026')
    expect(tickLabels().slice(1)).toContain(shortMonth('2026-06'))
  })
})
