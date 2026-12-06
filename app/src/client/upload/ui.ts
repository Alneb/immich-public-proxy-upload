import type { UploadConfig } from '../../shared/types.js'
import type { QueueItem } from './queue.js'
import { ICON_ADD_PHOTOS, ICON_WARNING, STROKE_ICON_ATTRS } from '../../shared/icons.js'

/*
  All DOM construction for the upload feature.

  Everything here is built with createElement + textContent, never innerHTML.
  That is the project's existing rule for anything crossing into the client
  (see CONTRIBUTING), and it matters doubly here: filenames and server messages
  are the two strings on this page that a stranger controls.
*/

/*
  Immich's own share view puts its actions in the top-right as circular icon
  buttons. Upstream's "download all" is already exactly that, so the upload
  control copies it rather than introducing a second button language.

  The header icons come from `shared/icons.ts` - the same path data the server
  view renders - so the pill's three controls cannot drift to different
  weights. The small in-panel glyphs below stay filled Material paths: at
  14-16px a 1.75px stroke loses its counters and turns to mush.
*/
const ICON_CLOSE = 'M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12L19,6.41Z'
const ICON_VIDEO = 'M18,4L20,8H17L15,4H13L15,8H12L10,4H8L10,8H7L5,4H4A2,2 0 0,0 2,6V18A2,2 0 0,0 4,20H20A2,2 0 0,0 22,18V4H18Z'
const ICON_CHECK = 'M21,7L9,19L3.5,13.5L4.91,12.09L9,16.17L19.59,5.59L21,7Z'

/** Build the header button that opens the file picker. */
export function createUploadButton (onClick: () => void): HTMLButtonElement {
  const button = document.createElement('button')
  button.id = 'upload-open'
  button.type = 'button'
  button.className = 'header-action'
  button.title = 'Add photos'
  button.setAttribute('aria-label', 'Add photos')
  button.appendChild(strokeIcon(ICON_ADD_PHOTOS))
  button.addEventListener('click', onClick)
  return button
}

/** The full-window drop overlay, hidden until a drag enters the page. */
export function createDropOverlay (): HTMLElement {
  const overlay = document.createElement('div')
  overlay.id = 'upload-dropzone'
  overlay.hidden = true
  // Inline, so it cannot paint even if upload.css has not applied yet.
  overlay.style.display = 'none'
  overlay.setAttribute('aria-hidden', 'true')

  const inner = document.createElement('div')
  inner.className = 'dropzone-inner'
  inner.appendChild(strokeIcon(ICON_ADD_PHOTOS))
  const text = document.createElement('p')
  text.textContent = 'Drop photos and videos to add them'
  inner.appendChild(text)
  overlay.appendChild(inner)
  return overlay
}

export interface PanelHandles {
  panel: HTMLElement
  list: HTMLElement
  summary: HTMLElement
  closeButton: HTMLButtonElement
}

/**
 * The upload queue panel. `aria-live="polite"` on the summary is what makes
 * progress audible to a screen reader without announcing every percentage.
 */
export function createPanel (onClose: () => void): PanelHandles {
  const panel = document.createElement('section')
  panel.id = 'upload-panel'
  panel.hidden = true
  panel.style.display = 'none'
  panel.setAttribute('aria-label', 'Upload progress')

  const header = document.createElement('div')
  header.className = 'upload-panel-header'

  const summary = document.createElement('span')
  summary.className = 'upload-summary'
  summary.setAttribute('aria-live', 'polite')
  header.appendChild(summary)

  const closeButton = document.createElement('button')
  closeButton.type = 'button'
  closeButton.className = 'upload-close'
  closeButton.setAttribute('aria-label', 'Close upload panel')
  closeButton.appendChild(icon(ICON_CLOSE))
  closeButton.addEventListener('click', onClose)
  header.appendChild(closeButton)

  panel.appendChild(header)

  const list = document.createElement('ul')
  list.className = 'upload-list'
  panel.appendChild(list)

  return { panel, list, summary, closeButton }
}

/**
 * Re-render the queue list.
 *
 * Rebuilt wholesale rather than diffed: a queue is at most a few dozen rows,
 * and a full rebuild is far easier to reason about than partial updates that
 * have to stay in sync with the model.
 */
export function renderQueue (handles: PanelHandles, items: QueueItem[], onRetry: (id: number) => void): void {
  handles.list.textContent = ''

  for (const item of items) {
    const row = document.createElement('li')
    row.className = 'upload-item upload-item-' + item.status

    const thumb = document.createElement('div')
    thumb.className = 'upload-thumb'
    if (item.previewUrl) {
      const img = document.createElement('img')
      img.src = item.previewUrl
      img.alt = ''
      thumb.appendChild(img)
    } else {
      thumb.appendChild(icon(ICON_VIDEO))
    }
    row.appendChild(thumb)

    const body = document.createElement('div')
    body.className = 'upload-item-body'

    const name = document.createElement('span')
    name.className = 'upload-name'
    // textContent, not innerHTML: this string came from a stranger's filesystem.
    name.textContent = item.file.name
    name.title = item.file.name
    body.appendChild(name)

    if (item.status === 'uploading') {
      const track = document.createElement('div')
      track.className = 'upload-progress'
      const bar = document.createElement('div')
      bar.className = 'upload-progress-bar'
      bar.style.width = item.progress + '%'
      track.appendChild(bar)
      body.appendChild(track)
    } else {
      const status = document.createElement('span')
      status.className = 'upload-status'
      status.textContent = statusText(item)
      body.appendChild(status)
    }

    row.appendChild(body)

    if (item.status === 'done') {
      const tick = document.createElement('span')
      tick.className = 'upload-tick'
      tick.appendChild(icon(ICON_CHECK))
      row.appendChild(tick)
    }

    if (item.status === 'error') {
      const retry = document.createElement('button')
      retry.type = 'button'
      retry.className = 'upload-retry'
      retry.textContent = 'Retry'
      retry.setAttribute('aria-label', 'Retry uploading ' + item.file.name)
      retry.addEventListener('click', () => onRetry(item.id))
      row.appendChild(retry)
    }

    handles.list.appendChild(row)
  }

  const done = items.filter(i => i.status === 'done').length
  const dupes = items.filter(i => i.status === 'duplicate').length
  const failed = items.filter(i => i.status === 'error').length
  const active = items.filter(i => i.status === 'uploading' || i.status === 'queued').length

  // Immich phrases this as "Uploading <n>" while busy and reports the outcome
  // when finished; mirror that rather than inventing new wording.
  if (active > 0) {
    handles.summary.textContent = `Uploading ${active} of ${items.length}`
  } else {
    const parts = []
    if (done) parts.push(`${done} added`)
    if (dupes) parts.push(`${dupes} already here`)
    if (failed) parts.push(`${failed} failed`)
    handles.summary.textContent = parts.join(' · ') || 'Nothing to upload'
  }
  handles.panel.hidden = items.length === 0
  handles.panel.style.display = items.length === 0 ? 'none' : 'flex'
}

function statusText (item: QueueItem): string {
  switch (item.status) {
    case 'done': return 'Uploaded'
    case 'duplicate': return item.message || 'Already in this album'
    case 'error': return item.message || 'Failed'
    case 'queued': return item.message || 'Waiting'
    default: return ''
  }
}

/**
 * The "N new items — refresh" pill.
 *
 * A reload rather than injecting tiles: the gallery's virtualisation manager
 * owns the item list and its layout, and reaching into it from here would
 * couple this feature to internals that upstream rewrites often.
 */
export function showRefreshPill (count: number): void {
  const existing = document.getElementById('upload-refresh')
  if (existing) existing.remove()

  const pill = document.createElement('button')
  pill.id = 'upload-refresh'
  pill.type = 'button'
  pill.textContent = count === 1 ? '1 new item — refresh' : `${count} new items — refresh`
  pill.addEventListener('click', () => {
    /*
      A plain location.reload() can still be answered from the HTTP cache, and
      IPP's own share cache holds the asset list for ~2 minutes. So bust the URL
      instead: a changed query string is a different cache entry, which forces a
      genuine round-trip and a freshly built gallery.
    */
    const url = new URL(window.location.href)
    url.searchParams.set('t', Date.now().toString())
    window.location.replace(url.toString())
  })
  document.body.appendChild(pill)
}

/**
 * Prompt for the upload PIN. Resolves true once the server accepts one, false
 * if the visitor cancels.
 *
 * Deliberately shown only on the first upload attempt, not at page load: a
 * visitor who is only here to look should never be asked for anything.
 */
export function promptForPin (config: UploadConfig): Promise<boolean> {
  return new Promise(resolve => {
    const backdrop = document.createElement('div')
    backdrop.className = 'upload-pin-backdrop'

    const dialog = document.createElement('form')
    dialog.className = 'upload-pin-dialog'
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    dialog.setAttribute('aria-label', 'Enter upload PIN')

    const label = document.createElement('label')
    label.textContent = 'Enter the upload PIN'
    label.htmlFor = 'upload-pin-input'
    dialog.appendChild(label)

    const input = document.createElement('input')
    input.id = 'upload-pin-input'
    input.type = 'password'
    input.autocomplete = 'off'
    input.required = true
    dialog.appendChild(input)

    const error = document.createElement('p')
    error.className = 'upload-pin-error'
    error.setAttribute('aria-live', 'assertive')
    dialog.appendChild(error)

    const actions = document.createElement('div')
    actions.className = 'upload-pin-actions'

    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.textContent = 'Cancel'
    cancel.className = 'upload-pin-cancel'
    actions.appendChild(cancel)

    const submit = document.createElement('button')
    submit.type = 'submit'
    submit.textContent = 'Unlock'
    submit.className = 'upload-pin-submit'
    actions.appendChild(submit)

    dialog.appendChild(actions)
    backdrop.appendChild(dialog)
    document.body.appendChild(backdrop)

    // Remember what had focus so it can be restored - a modal that strands
    // keyboard focus is a modal that traps the user.
    const previouslyFocused = document.activeElement as HTMLElement | null
    input.focus()

    const close = (result: boolean) => {
      backdrop.remove()
      previouslyFocused?.focus()
      resolve(result)
    }

    cancel.addEventListener('click', () => close(false))
    backdrop.addEventListener('keydown', event => {
      if (event.key === 'Escape') close(false)
    })

    dialog.addEventListener('submit', async event => {
      event.preventDefault()
      submit.disabled = true
      error.textContent = ''
      try {
        const res = await fetch(config.pinEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-IPP-Upload-Token': config.token
          },
          body: JSON.stringify({ pin: input.value })
        })
        if (res.ok) return close(true)
        const body = await res.json().catch(() => null)
        error.textContent = body?.error || 'That PIN was not accepted'
      } catch (e) {
        error.textContent = 'Could not reach the server'
      }
      submit.disabled = false
      input.select()
    })
  })
}

/** An inline SVG icon from a Material Design path, matching the gallery's set. */
/**
 * Build one of the stroked chrome icons from `shared/icons.ts`.
 *
 * The presentation attributes are applied from `STROKE_ICON_ATTRS` rather than
 * typed out, so this and the server-side `<StrokeIcon>` cannot render the same
 * icon at two different weights.
 */
function strokeIcon (paths: readonly string[]): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  for (const [name, value] of Object.entries(STROKE_ICON_ATTRS)) {
    svg.setAttribute(name, value)
  }
  svg.setAttribute('aria-hidden', 'true')
  for (const d of paths) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    node.setAttribute('d', d)
    svg.appendChild(node)
  }
  return svg
}

function icon (path: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  node.setAttribute('fill', 'currentColor')
  node.setAttribute('d', path)
  svg.appendChild(node)
  return svg
}

/*
  ===========================================================================
  [FORK] Upload confirmation.

  Uploading to a public share is a ONE-WAY action for the person doing it.
  Immich files the asset into the album under the share owner's account; the
  visitor has no session, no asset list and no delete permission, so nothing in
  this UI can ever take it back. The proxy could not offer a delete button even
  if it wanted to - the fork's whole security argument is that it holds exactly
  the visitor's privileges and no more (see SECURITY.md).

  A visitor cannot be expected to infer that from a drag-and-drop target. So
  say it, once, before the first byte leaves the browser: this is permanent,
  and only the album's owner can undo it.

  Shown per batch rather than once per session. Each batch is a separate
  irreversible act of publishing, and a "don't ask again" checkbox would defeat
  the one thing the dialog exists to communicate.
  ===========================================================================
*/

/** Human-readable byte size for the confirmation summary. */
function formatBytes (bytes: number): string {
  if (bytes < 1024) return bytes + ' B'
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return (value >= 10 ? Math.round(value) : value.toFixed(1)) + ' ' + units[unit]
}

/**
 * Ask the visitor to confirm a batch before it is queued. Resolves true to
 * proceed, false if they back out.
 *
 * Deliberately plain DOM and plain text: filenames are attacker-controlled on
 * this page, so nothing here goes near innerHTML.
 */
export function confirmUpload (files: readonly File[]): Promise<boolean> {
  return new Promise(resolve => {
    const backdrop = document.createElement('div')
    backdrop.className = 'upload-pin-backdrop'

    const dialog = document.createElement('div')
    dialog.className = 'upload-pin-dialog upload-confirm-dialog'
    dialog.setAttribute('role', 'alertdialog')
    dialog.setAttribute('aria-modal', 'true')
    dialog.setAttribute('aria-labelledby', 'upload-confirm-title')
    dialog.setAttribute('aria-describedby', 'upload-confirm-warning')

    const heading = document.createElement('div')
    heading.className = 'upload-confirm-heading'
    heading.appendChild(strokeIcon(ICON_WARNING))
    const title = document.createElement('h2')
    title.id = 'upload-confirm-title'
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0)
    title.textContent = files.length === 1
      ? 'Add 1 file to this album?'
      : 'Add ' + files.length + ' files to this album?'
    heading.appendChild(title)
    dialog.appendChild(heading)

    const size = document.createElement('p')
    size.className = 'upload-confirm-size'
    size.textContent = formatBytes(totalBytes) + ' total'
    dialog.appendChild(size)

    const warning = document.createElement('p')
    warning.id = 'upload-confirm-warning'
    warning.className = 'upload-confirm-warning'
    warning.textContent =
      'Uploads are permanent. Once a file is added you cannot remove it, ' +
      'and neither can anyone else with this link - only the album’s ' +
      'owner can delete it in Immich. Please make sure you are uploading ' +
      'the right files.'
    dialog.appendChild(warning)

    const actions = document.createElement('div')
    actions.className = 'upload-pin-actions'

    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.textContent = 'Cancel'
    cancel.className = 'upload-pin-cancel'
    actions.appendChild(cancel)

    const confirm = document.createElement('button')
    confirm.type = 'button'
    confirm.textContent = files.length === 1 ? 'Upload file' : 'Upload ' + files.length + ' files'
    confirm.className = 'upload-pin-submit'
    actions.appendChild(confirm)

    dialog.appendChild(actions)
    backdrop.appendChild(dialog)
    document.body.appendChild(backdrop)

    // Focus starts on Cancel, not on the confirm button: the safe option
    // should be the one a stray Enter keypress lands on.
    const previouslyFocused = document.activeElement as HTMLElement | null
    cancel.focus()

    const close = (result: boolean) => {
      backdrop.remove()
      previouslyFocused?.focus()
      resolve(result)
    }

    cancel.addEventListener('click', () => close(false))
    confirm.addEventListener('click', () => close(true))
    backdrop.addEventListener('keydown', event => {
      if (event.key === 'Escape') close(false)
    })
    // A click on the backdrop itself (not the dialog) dismisses, matching the
    // PIN prompt's behaviour.
    backdrop.addEventListener('click', event => {
      if (event.target === backdrop) close(false)
    })
  })
}
