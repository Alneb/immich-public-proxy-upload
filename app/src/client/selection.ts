// Selection mode (long-press to enter, checkmarks on tiles, toolbar at the
// bottom). Selected IDs are POSTed to /share/:key/download for a server-side
// zip, or downloaded directly for a single selection.

import { state } from './state.js'
import { CHECK_SVG } from './icons.js'

/**
 * Activate selection mode. Tiles show their checkmark control, the bottom
 * toolbar reveals itself, and tap on a tile toggles selection instead of
 * opening the lightbox. No-op if already active.
 */
export function enterSelectMode () {
  if (state.selectMode) return
  state.selectMode = true
  if (state.container) state.container.classList.add('select-mode')
  if (state.toolbarEl) state.toolbarEl.hidden = false
  syncSelectModeButton()
}

/**
 * Leave selection mode and clear the selection. Removes the visual marker
 * from every tile currently in the DOM. No-op if not in select mode.
 */
export function exitSelectMode () {
  if (!state.selectMode) return
  state.selectMode = false
  // Clear DOM markers on the tiles currently in the DOM
  for (const a of state.renderedTiles.values()) a.classList.remove('selected')
  state.selected.clear()
  if (state.container) state.container.classList.remove('select-mode')
  if (state.toolbarEl) state.toolbarEl.hidden = true
  // [FORK] A range measured from a selection that no longer exists would
  // sweep in items the user never touched, so the anchor dies with the mode.
  setAnchor(null)
  syncSelectModeButton()
  updateSelectionUI()
}

/**
 * Add or remove an item from the selection set. Updates the matching tile's
 * visual marker if that tile is currently rendered, and exits selection
 * mode automatically when the last item is deselected.
 */
export function toggleSelection (id: string) {
  if (state.selected.has(id)) state.selected.delete(id)
  else state.selected.add(id)
  const idx = state.items.findIndex(it => it.id === id)
  const tile = idx >= 0 ? state.renderedTiles.get(idx) : null
  if (tile) tile.classList.toggle('selected', state.selected.has(id))
  /*
    [FORK] Every individual toggle - plain click, checkmark, long-press -
    becomes the anchor a later shift-click measures from. Setting it here
    rather than at each call site means no entry point can forget to.
  */
  setAnchor(idx >= 0 ? idx : null)
  // Auto-exit if user deselected the last item
  if (state.selected.size === 0 && state.selectMode) exitSelectMode()
  else updateSelectionUI()
}

function updateSelectionUI () {
  // [FORK] Date-group controls show "all / some / none" for their run, so any
  // change to the selection can invalidate them - including a single tile.
  syncGroupCheckboxes()
  if (state.countEl) {
    state.countEl.textContent = state.selected.size + ' selected'
  }
  if (state.downloadBtn) state.downloadBtn.disabled = state.selected.size === 0
  if (state.selectAllBtn) {
    state.selectAllBtn.textContent =
      state.selected.size === state.items.length ? 'Deselect all' : 'Select all'
  }
}

function selectAllOrNone () {
  if (state.selected.size === state.items.length) {
    // Deselect all but keep select mode active
    for (const a of state.renderedTiles.values()) a.classList.remove('selected')
    state.selected.clear()
    updateSelectionUI()
  } else {
    if (!state.selectMode) enterSelectMode()
    for (const item of state.items) state.selected.add(item.id)
    for (const a of state.renderedTiles.values()) a.classList.add('selected')
    updateSelectionUI()
  }
}

/**
 * Send the current selection to the download endpoint. A single selection
 * downloads the asset directly (no one-entry zip); two or more selections
 * POST to /share/:key/download and the server streams a zip back.
 */
function downloadSelected () {
  if (state.selected.size === 0) return
  // Single selection: download the file directly so the user gets the image
  // (or video) instead of a one-entry zip.
  if (state.selected.size === 1) {
    const id = state.selected.values().next().value
    const item = state.items.find(it => it.id === id)
    if (item && item.downloadUrl) {
      const a = document.createElement('a')
      a.href = item.downloadUrl
      a.download = item.downloadFilename || ''
      document.body.appendChild(a)
      a.click()
      a.remove()
      return
    }
  }
  // Form POST so the browser handles streaming the zip directly to disk.
  const form = document.createElement('form')
  form.method = 'POST'
  form.action = window.location.pathname + '/download'
  const input = document.createElement('input')
  input.type = 'hidden'
  input.name = 'assets'
  input.value = JSON.stringify(Array.from(state.selected))
  form.appendChild(input)
  document.body.appendChild(form)
  form.submit()
  form.remove()
}

/**
 * Look up the selection toolbar in the DOM and wire its buttons (cancel,
 * select-all, download). Called once at init time. If the toolbar element
 * isn't on the page (the share doesn't allow downloads), this short-circuits
 * and selection-related code paths never activate.
 */
export function setupToolbar () {
  state.toolbarEl = document.getElementById('select-toolbar')
  // No toolbar means downloads aren't allowed for this share; nothing to wire
  if (!state.toolbarEl) return
  state.countEl = document.getElementById('select-count')
  state.selectAllBtn = document.getElementById('select-all') as HTMLButtonElement | null
  state.cancelBtn = document.getElementById('select-cancel') as HTMLButtonElement | null
  state.downloadBtn = document.getElementById('select-download') as HTMLButtonElement | null
  if (state.cancelBtn) state.cancelBtn.addEventListener('click', exitSelectMode)
  if (state.selectAllBtn) state.selectAllBtn.addEventListener('click', selectAllOrNone)
  if (state.downloadBtn) state.downloadBtn.addEventListener('click', downloadSelected)
  // [FORK] Modified-click selection and the header's select toggle. Wired here
  // so they exist exactly when selection is possible at all.
  setupRangeSelection()
  setupSelectionShortcuts()
  setAnchor(null)
  syncSelectModeButton()
  updateSelectionUI()
}

/* ===========================================================================
   [FORK] Range and additive selection.

   Upstream wires selection from `tiles.ts`: a plain click toggles, a
   long-press enters select mode. Neither reads modifier keys, so on a desktop
   there was no way to select a run of photos and no way into select mode at
   all - long-press is a touch gesture, and nothing on the page announced it.

   This is deliberately implemented as a CAPTURE-phase listener on the gallery
   container rather than by editing `tiles.ts`. `tiles.ts` is one of upstream's
   most-churned files (see PATCH-MAINTENANCE.md) and every line the fork adds
   to it is a line that can conflict on merge. A capture listener on the
   container runs before the tile's own handlers - ancestor capture precedes
   target capture - so a modified click can be claimed and cancelled without
   upstream's handler ever seeing it, and the tile code stays untouched.
   =========================================================================== */

/**
 * Index of the last individually-selected tile: the fixed end of a shift-range.
 * Kept module-local rather than on `state` so the anchor cannot be read or
 * corrupted by unrelated code. Reset whenever selection mode ends.
 */
let anchorIndex: number | null = null

/** Guards the document-level keydown listener against being bound twice. */
let shortcutsBound = false

/** Remember where a range should be measured from. Called by toggleSelection. */
function setAnchor (index: number | null) {
  anchorIndex = index
}

/**
 * Re-apply `.selected` to every rendered tile from the selection set. Bulk
 * operations (range select, select-all, group select) change many items at
 * once, and touching each tile individually would mean repeated lookups
 * through `state.items`.
 */
function refreshSelectionMarkers () {
  for (const [index, tile] of state.renderedTiles) {
    const item = state.items[index]
    tile.classList.toggle('selected', !!item && state.selected.has(item.id))
  }
}

/**
 * Select every item between two indices inclusive, in either direction.
 *
 * Shift-click EXTENDS rather than replaces - the previously selected items
 * stay selected. That matches Immich, Google Photos and every file manager,
 * and it is the behaviour that lets someone build a selection out of several
 * separate runs.
 */
export function selectRange (from: number, to: number) {
  const start = Math.min(from, to)
  const end = Math.max(from, to)
  for (let i = start; i <= end; i++) {
    const item = state.items[i]
    if (item) state.selected.add(item.id)
  }
  refreshSelectionMarkers()
  updateSelectionUI()
}

/**
 * Select (or deselect) a contiguous run by index, used by the date-group
 * header checkboxes. Selects the whole run unless it is already fully
 * selected, in which case it clears it - so the same control does both.
 */
export function toggleRange (from: number, to: number) {
  const start = Math.min(from, to)
  const end = Math.max(from, to)
  let allSelected = true
  for (let i = start; i <= end && allSelected; i++) {
    const item = state.items[i]
    if (item && !state.selected.has(item.id)) allSelected = false
  }
  for (let i = start; i <= end; i++) {
    const item = state.items[i]
    if (!item) continue
    if (allSelected) state.selected.delete(item.id)
    else state.selected.add(item.id)
  }
  if (!allSelected && !state.selectMode) enterSelectMode()
  refreshSelectionMarkers()
  if (state.selected.size === 0 && state.selectMode) exitSelectMode()
  else updateSelectionUI()
}

/** Enter selection mode if inactive, leave it if active. Wired to the header. */
export function toggleSelectMode () {
  if (state.selectMode) exitSelectMode()
  else enterSelectMode()
}

/**
 * Keep the header's select button in step with the mode it toggles.
 *
 * It is rendered `aria-pressed="false"` and, until this existed, stayed that
 * way forever: a screen reader announced "not pressed" while selection mode
 * was active, and the CSS rule that fills the button in when pressed never
 * matched. Looked up each time rather than cached, because the button is
 * absent entirely on shares that disallow downloads.
 */
function syncSelectModeButton () {
  const button = document.getElementById('select-mode')
  if (button) button.setAttribute('aria-pressed', state.selectMode ? 'true' : 'false')
}

/**
 * Resolve a click target to the index of the tile that contains it, or null
 * when the click landed on the container's own background.
 */
function tileIndexFromEvent (event: MouseEvent): number | null {
  const el = event.target as HTMLElement | null
  const tile = el?.closest?.('a[data-index]') as HTMLElement | null
  if (!tile || !state.container?.contains(tile)) return null
  const index = Number(tile.dataset.index)
  return Number.isInteger(index) && index >= 0 && index < state.items.length ? index : null
}

/**
 * Capture-phase click handler implementing modified-click selection.
 *
 * An UNMODIFIED click returns immediately and is left entirely to upstream's
 * tile handler - opening the lightbox, or toggling when already in select
 * mode. Only shift / ctrl / cmd clicks are intercepted, and those are
 * cancelled outright so the lightbox never opens behind the selection.
 */
function onModifiedClick (event: MouseEvent) {
  const range = event.shiftKey
  const additive = event.ctrlKey || event.metaKey
  if (!range && !additive) return

  const index = tileIndexFromEvent(event)
  if (index === null) return
  const item = state.items[index]
  if (!item) return

  // Claim the click before upstream's handler can act on it. preventDefault
  // alone is not enough: the tile's own listener would still toggle or open.
  event.preventDefault()
  event.stopImmediatePropagation()

  if (!state.selectMode) enterSelectMode()

  if (range && anchorIndex !== null) {
    // Anchor stays put, so the range can be widened or narrowed by
    // shift-clicking again without losing the origin.
    selectRange(anchorIndex, index)
  } else {
    toggleSelection(item.id)
  }
}

/**
 * Suppress the browser's text selection when shift-clicking. Without this the
 * shift-click paints a blue drag-selection across the gallery, because the
 * browser decides on mousedown - before our click handler ever runs.
 */
function onModifiedMouseDown (event: MouseEvent) {
  if (event.shiftKey && tileIndexFromEvent(event) !== null) event.preventDefault()
}

/**
 * Attach the modified-click handlers to the gallery container. Called from
 * `setupToolbar`, so it is active exactly when selection is possible at all.
 */
function setupRangeSelection () {
  const container = state.container
  if (!container) return
  container.addEventListener('mousedown', onModifiedMouseDown, true)
  container.addEventListener('click', onModifiedClick, true)
}

/**
 * Wire the header's select-mode toggle, when the page rendered one. Keyboard
 * shortcuts: Escape leaves select mode, ctrl/cmd-A selects everything while
 * it is active.
 */
function setupSelectionShortcuts () {
  const modeBtn = document.getElementById('select-mode')
  if (modeBtn) modeBtn.addEventListener('click', toggleSelectMode)

  // The keydown handler is on `document`, which outlives any single page
  // setup. Binding it twice would run every shortcut twice - harmless for
  // Escape, wrong for a toggle.
  if (shortcutsBound) return
  shortcutsBound = true

  document.addEventListener('keydown', event => {
    // Never steal keys from a text field or the lightbox's own handlers.
    const target = event.target as HTMLElement | null
    if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return
    if (event.key === 'Escape' && state.selectMode) {
      exitSelectMode()
      return
    }
    if (state.selectMode && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault()
      for (const item of state.items) state.selected.add(item.id)
      refreshSelectionMarkers()
      updateSelectionUI()
    }
  })
}

/**
 * [FORK] Build the round select-all control that sits on a date-group header,
 * as in Immich's timeline and the user's reference screenshot.
 *
 * Lives here rather than in `virtualisation.ts` on purpose. That module owns
 * the render loop and knows nothing about selection; giving it a checkbox
 * would mean giving it an import of this module, the selection set, and the
 * rules for what "the group is already selected" means. Instead it calls this
 * one function with the indices the group covers, and everything selection
 * knows stays on this side of the boundary.
 *
 * @param indices item indices covered by the header's group, in layout order
 */
export function createGroupCheckbox (indices: readonly number[]): HTMLElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'group-check'
  button.setAttribute('aria-label', 'Select all photos in this group')
  button.innerHTML = CHECK_SVG
  button.addEventListener('click', event => {
    // The header is not a tile; stop the click reaching the container's
    // modified-click handler or any future header behaviour.
    event.preventDefault()
    event.stopPropagation()
    if (!indices.length) return
    toggleRange(indices[0], indices[indices.length - 1])
    syncGroupCheckboxes()
  })
  groupCheckboxes.set(button, indices)
  syncGroupCheckbox(button, indices)
  return button
}

/**
 * Live registry of mounted group checkboxes. Headers are virtualised - they
 * are created and destroyed as they scroll - so this is keyed by the element
 * and pruned whenever a mounted control turns out to be detached, rather than
 * requiring `virtualisation.ts` to tell us about removals.
 */
const groupCheckboxes = new Map<HTMLElement, readonly number[]>()

/** Reflect a single group's selected/partial state onto its control. */
function syncGroupCheckbox (button: HTMLElement, indices: readonly number[]) {
  let selected = 0
  for (const i of indices) {
    const item = state.items[i]
    if (item && state.selected.has(item.id)) selected++
  }
  const all = indices.length > 0 && selected === indices.length
  button.classList.toggle('checked', all)
  // "Some but not all" gets its own look, so the control tells you what
  // clicking it will do rather than only what is currently true.
  button.classList.toggle('partial', selected > 0 && !all)
  button.setAttribute('aria-pressed', all ? 'true' : 'false')
}

/**
 * Re-sync every mounted group checkbox. Called after any change to the
 * selection, since selecting a single tile can complete or break a group.
 */
export function syncGroupCheckboxes () {
  for (const [button, indices] of groupCheckboxes) {
    if (!button.isConnected) {
      groupCheckboxes.delete(button)
      continue
    }
    syncGroupCheckbox(button, indices)
  }
}
