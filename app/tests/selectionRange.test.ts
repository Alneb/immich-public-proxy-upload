// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from 'vitest'
import { state } from '../src/client/state'
import {
  createGroupCheckbox, enterSelectMode, exitSelectMode, selectRange,
  setupToolbar, toggleRange, toggleSelection
} from '../src/client/selection'
import { GalleryItem } from '../src/shared/types'

/*
  [FORK] Range and additive selection.

  This is the first test in the project to exercise a client module, and it
  exists because the feature it covers was reported as broken by a user rather
  than by the suite: shift-click had simply never been implemented, and
  nothing failed to say so. The lesson recorded in HANDOFF.md - "negative
  tests prove nothing about the happy path" - applies exactly here, so these
  tests drive the real DOM handlers rather than calling the helpers directly
  wherever a real click is what the user actually performs.
*/

function buildGallery (count: number) {
  document.body.innerHTML = '<div id="gallery"></div>' +
    '<div id="select-toolbar" hidden>' +
    '  <span id="select-count">0 selected</span>' +
    '  <button id="select-all"></button>' +
    '  <button id="select-cancel"></button>' +
    '  <button id="select-download"></button>' +
    '</div>' +
    '<button id="select-mode"></button>'

  const container = document.getElementById('gallery') as HTMLElement
  state.container = container
  state.items = Array.from({ length: count }, (_, i) => ({
    id: 'item-' + i,
    type: 'IMAGE',
    previewUrl: '/p/' + i,
    thumbnailUrl: '/t/' + i,
    downloadFilename: i + '.jpg'
  })) as GalleryItem[]
  state.renderedTiles.clear()
  state.selected.clear()
  state.selectMode = false

  /*
    Mount every tile the way `createTile` does - an `<a data-index>` - AND
    give it a stand-in for upstream's own bubble-phase click handler.

    That handler is not incidental to these tests, it is the thing being
    integrated with: it is what a PLAIN click runs, and therefore what sets
    the range anchor (via toggleSelection) when selection mode is already on.
    Testing the capture handler in isolation would prove it fires and prove
    nothing about whether shift-click actually works on the page.
  */
  lightboxOpens.length = 0
  for (let i = 0; i < count; i++) {
    const a = document.createElement('a')
    a.dataset.index = String(i)
    a.addEventListener('click', event => {
      event.preventDefault()
      if (state.selectMode) toggleSelection(state.items[i].id)
      else lightboxOpens.push(i)
    })
    container.appendChild(a)
    state.renderedTiles.set(i, a as HTMLAnchorElement)
  }
  setupToolbar()
  return container
}

/** Indices upstream's handler would have opened in the lightbox. */
const lightboxOpens: number[] = []

/** Click a tile the way a browser would, with optional modifier keys. */
function clickTile (index: number, modifiers: Partial<MouseEventInit> = {}) {
  const tile = state.renderedTiles.get(index)
  if (!tile) throw new Error('no tile at ' + index)
  tile.dispatchEvent(new window.MouseEvent('click', {
    bubbles: true, cancelable: true, ...modifiers
  }))
}

const selectedIds = () => Array.from(state.selected).sort()
const markedIndices = () =>
  Array.from(state.renderedTiles.entries())
    .filter(([, el]) => el.classList.contains('selected'))
    .map(([i]) => i)
    .sort((a, b) => a - b)

/** The real desktop flow: press the header button to enter selection mode. */
function pressSelectButton () {
  (document.getElementById('select-mode') as HTMLButtonElement).click()
}

beforeEach(() => {
  buildGallery(10)
})

describe('shift-click range selection', () => {
  it('selects the run between the anchor and the shift-clicked tile', () => {
    pressSelectButton()
    clickTile(2) // plain click selects, and sets the anchor
    clickTile(6, { shiftKey: true })
    expect(selectedIds()).toEqual([
      'item-2', 'item-3', 'item-4', 'item-5', 'item-6'
    ])
  })

  it('works backwards, from a later anchor to an earlier tile', () => {
    pressSelectButton()
    clickTile(6)
    clickTile(2, { shiftKey: true })
    expect(selectedIds()).toEqual([
      'item-2', 'item-3', 'item-4', 'item-5', 'item-6'
    ])
  })

  it('marks every tile in the range in the DOM, not just the set', () => {
    pressSelectButton()
    clickTile(1)
    clickTile(4, { shiftKey: true })
    expect(markedIndices()).toEqual([1, 2, 3, 4])
  })

  it('enters selection mode on the first modified click', () => {
    expect(state.selectMode).toBe(false)
    clickTile(3, { ctrlKey: true })
    expect(state.selectMode).toBe(true)
    expect(state.container?.classList.contains('select-mode')).toBe(true)
  })

  it('keeps the anchor fixed so a range can be widened', () => {
    pressSelectButton()
    clickTile(2)
    clickTile(4, { shiftKey: true })
    clickTile(7, { shiftKey: true })
    // Anchored at 2 throughout: the second shift-click extends from 2, it
    // does not start a new range at 4.
    expect(selectedIds()).toEqual([
      'item-2', 'item-3', 'item-4', 'item-5', 'item-6', 'item-7'
    ])
  })

  it('extends rather than replaces, so several runs can be combined', () => {
    pressSelectButton()
    clickTile(0)
    clickTile(1, { shiftKey: true })
    clickTile(7) // new anchor, previous run stays
    clickTile(8, { shiftKey: true })
    expect(selectedIds()).toEqual(['item-0', 'item-1', 'item-7', 'item-8'])
  })

  it('falls back to a plain toggle when there is no anchor yet', () => {
    // Shift-clicking as the very first action has nothing to measure from.
    clickTile(5, { shiftKey: true })
    expect(selectedIds()).toEqual(['item-5'])
  })

  it('drops the anchor when selection mode ends', () => {
    pressSelectButton()
    clickTile(2)
    exitSelectMode()
    clickTile(6, { shiftKey: true })
    // Anchor is gone, so this is a toggle, not a sweep from 2.
    expect(selectedIds()).toEqual(['item-6'])
  })
})

describe('ctrl / cmd click', () => {
  it('adds an individual tile without disturbing the rest', () => {
    clickTile(1, { ctrlKey: true })
    clickTile(5, { ctrlKey: true })
    clickTile(9, { metaKey: true })
    expect(selectedIds()).toEqual(['item-1', 'item-5', 'item-9'])
  })

  it('removes an already-selected tile', () => {
    clickTile(1, { ctrlKey: true })
    clickTile(2, { ctrlKey: true })
    clickTile(1, { ctrlKey: true })
    expect(selectedIds()).toEqual(['item-2'])
  })

  it('becomes the new anchor for a following shift-click', () => {
    clickTile(3, { ctrlKey: true })
    clickTile(5, { shiftKey: true })
    expect(selectedIds()).toEqual(['item-3', 'item-4', 'item-5'])
  })
})

describe('an unmodified click is left alone', () => {
  /*
    `defaultPrevented` proves nothing here: upstream's own tile handler calls
    preventDefault() on every click to stop the <a> navigating. The real
    question is whether the click REACHED that handler, so assert on what the
    handler did.
  */
  it('still reaches the tile handler, so the lightbox opens', () => {
    clickTile(3)
    expect(lightboxOpens).toEqual([3])
  })

  it('is swallowed when modified, so the lightbox never opens behind it', () => {
    clickTile(3, { shiftKey: true })
    clickTile(5, { ctrlKey: true })
    expect(lightboxOpens).toEqual([])
    expect(state.selected.size).toBeGreaterThan(0)
  })

  it('ignores a modified click on the container background', () => {
    const event = new window.MouseEvent('click', {
      bubbles: true, cancelable: true, shiftKey: true
    })
    state.container?.dispatchEvent(event)
    expect(state.selected.size).toBe(0)
    expect(event.defaultPrevented).toBe(false)
  })
})

describe('shift-drag text selection', () => {
  it('is suppressed on mousedown, before the browser can start one', () => {
    // The browser decides to paint a drag-selection on mousedown - by the
    // time the click handler runs, the blue smear is already there.
    const tile = state.renderedTiles.get(3) as HTMLElement
    const event = new window.MouseEvent('mousedown', {
      bubbles: true, cancelable: true, shiftKey: true
    })
    tile.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  })

  it('leaves an unmodified mousedown alone', () => {
    const tile = state.renderedTiles.get(3) as HTMLElement
    const event = new window.MouseEvent('mousedown', { bubbles: true, cancelable: true })
    tile.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
  })
})

describe('the header select-mode toggle', () => {
  it('enters and leaves selection mode', () => {
    const button = document.getElementById('select-mode') as HTMLButtonElement
    button.click()
    expect(state.selectMode).toBe(true)
    button.click()
    expect(state.selectMode).toBe(false)
  })

  it('reflects the mode in aria-pressed for assistive tech', () => {
    const button = document.getElementById('select-mode') as HTMLButtonElement
    button.click()
    expect(button.getAttribute('aria-pressed')).toBe('true')
    button.click()
    expect(button.getAttribute('aria-pressed')).toBe('false')
  })
})

describe('keyboard', () => {
  const press = (key: string, modifiers: Partial<KeyboardEventInit> = {}) =>
    document.dispatchEvent(new window.KeyboardEvent('keydown', {
      key, bubbles: true, cancelable: true, ...modifiers
    }))

  it('Escape leaves selection mode', () => {
    clickTile(2, { ctrlKey: true })
    press('Escape')
    expect(state.selectMode).toBe(false)
    expect(state.selected.size).toBe(0)
  })

  it('ctrl-A selects everything while in selection mode', () => {
    clickTile(0, { ctrlKey: true })
    press('a', { ctrlKey: true })
    expect(state.selected.size).toBe(10)
    expect(markedIndices()).toHaveLength(10)
  })

  it('ctrl-A does nothing outside selection mode', () => {
    press('a', { ctrlKey: true })
    expect(state.selected.size).toBe(0)
  })

  it('never steals keys typed into a text field', () => {
    // A PIN prompt or password box on the same page must keep its input.
    clickTile(2, { ctrlKey: true })
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.dispatchEvent(new window.KeyboardEvent('keydown', {
      key: 'Escape', bubbles: true, cancelable: true
    }))
    expect(state.selectMode).toBe(true)
  })
})

describe('toggleRange, used by the date-group headers', () => {
  it('selects a whole run that is not yet fully selected', () => {
    toggleRange(2, 5)
    expect(selectedIds()).toEqual(['item-2', 'item-3', 'item-4', 'item-5'])
    expect(state.selectMode).toBe(true)
  })

  it('clears a run that is already fully selected', () => {
    toggleRange(2, 5)
    toggleRange(2, 5)
    expect(state.selected.size).toBe(0)
  })

  it('completes a partially selected run rather than clearing it', () => {
    clickTile(3, { ctrlKey: true })
    toggleRange(2, 5)
    expect(selectedIds()).toEqual(['item-2', 'item-3', 'item-4', 'item-5'])
  })

  it('leaves items outside the run untouched', () => {
    clickTile(9, { ctrlKey: true })
    toggleRange(2, 4)
    expect(selectedIds()).toContain('item-9')
    toggleRange(2, 4)
    expect(selectedIds()).toEqual(['item-9'])
  })
})

describe('selectRange bounds', () => {
  it('accepts its arguments in either order', () => {
    enterSelectMode()
    selectRange(7, 3)
    expect(selectedIds()).toEqual(['item-3', 'item-4', 'item-5', 'item-6', 'item-7'])
  })

  it('ignores indices past the end of the album', () => {
    enterSelectMode()
    selectRange(8, 99)
    expect(selectedIds()).toEqual(['item-8', 'item-9'])
  })
})

describe('date-group select-all control', () => {
  /*
    The control `virtualisation.ts` mounts on each date-group header. It has
    three states, because it must say what clicking it will DO, not only what
    is currently true: none / partial / all.
  */
  function mountGroup (indices: number[]) {
    const button = createGroupCheckbox(indices)
    // Headers are children of the gallery container, and the sync pass skips
    // controls that are no longer connected - so it has to actually be in the
    // document for these assertions to mean anything.
    state.container?.appendChild(button)
    return button
  }

  it('selects the whole group on first click', () => {
    const button = mountGroup([2, 3, 4])
    button.click()
    expect(selectedIds()).toEqual(['item-2', 'item-3', 'item-4'])
    expect(state.selectMode).toBe(true)
  })

  it('clears the group on a second click', () => {
    const button = mountGroup([2, 3, 4])
    button.click()
    button.click()
    expect(state.selected.size).toBe(0)
  })

  it('shows "all selected" once its group is complete', () => {
    const button = mountGroup([2, 3, 4])
    button.click()
    expect(button.classList.contains('checked')).toBe(true)
    expect(button.classList.contains('partial')).toBe(false)
    expect(button.getAttribute('aria-pressed')).toBe('true')
  })

  it('shows "partial" when only some of its group is selected', () => {
    const button = mountGroup([2, 3, 4])
    clickTile(3, { ctrlKey: true })
    expect(button.classList.contains('partial')).toBe(true)
    expect(button.classList.contains('checked')).toBe(false)
    expect(button.getAttribute('aria-pressed')).toBe('false')
  })

  it('completes a partially selected group rather than clearing it', () => {
    const button = mountGroup([2, 3, 4])
    clickTile(3, { ctrlKey: true })
    button.click()
    expect(selectedIds()).toEqual(['item-2', 'item-3', 'item-4'])
  })

  it('reacts to selection made elsewhere, not just to its own clicks', () => {
    // Selecting the last tile of a group by hand must complete its control.
    const button = mountGroup([8, 9])
    clickTile(8, { ctrlKey: true })
    expect(button.classList.contains('partial')).toBe(true)
    clickTile(9, { ctrlKey: true })
    expect(button.classList.contains('checked')).toBe(true)
  })

  it('leaves items outside its own group alone', () => {
    const button = mountGroup([2, 3])
    clickTile(9, { ctrlKey: true })
    button.click()
    expect(selectedIds()).toEqual(['item-2', 'item-3', 'item-9'])
  })

  it('does not open the lightbox or reach the tile handlers', () => {
    const button = mountGroup([2, 3])
    button.click()
    expect(lightboxOpens).toEqual([])
  })

  it('tracks two groups independently', () => {
    const first = mountGroup([0, 1])
    const second = mountGroup([5, 6])
    first.click()
    expect(first.classList.contains('checked')).toBe(true)
    expect(second.classList.contains('checked')).toBe(false)
    expect(second.classList.contains('partial')).toBe(false)
  })

  it('survives its header being virtualised away', () => {
    // Headers are created and destroyed as they scroll. A detached control
    // must be dropped from the registry rather than kept and re-synced.
    const button = mountGroup([2, 3])
    button.remove()
    expect(() => clickTile(2, { ctrlKey: true })).not.toThrow()
  })

  it('does nothing for an empty group', () => {
    const button = mountGroup([])
    button.click()
    expect(state.selected.size).toBe(0)
  })
})
