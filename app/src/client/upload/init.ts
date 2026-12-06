// [FORK] Upload client entry point.
//
// Loaded by the gallery page only when the share accepts uploads, so its mere
// presence means "uploading is permitted here" - there is no feature flag to
// re-check on this side.
//
// The module builds its own DOM rather than relying on server-rendered markup.
// That keeps the entire feature in files upstream doesn't have, which is what
// makes re-merging upstream releases cheap.

import type { UploadConfig } from '../../shared/types.js'
import { UploadQueue } from './queue.js'
import type { QueueItem } from './queue.js'
import {
  confirmUpload, createDropOverlay, createPanel, createUploadButton,
  promptForPin, renderQueue, showRefreshPill
} from './ui.js'

interface InitPayload { upload?: UploadConfig }

function readConfig (): UploadConfig | null {
  const el = document.getElementById('ipp-init')
  if (!el) return null
  try {
    const params = JSON.parse(el.textContent || '{}') as InitPayload
    return params.upload || null
  } catch (e) {
    return null
  }
}

function init () {
  const config = readConfig()
  if (!config) return

  const input = document.createElement('input')
  input.type = 'file'
  input.multiple = true
  input.hidden = true
  // Hint the OS picker toward media, without relying on it: the accept
  // attribute is advisory and the server validates regardless.
  input.accept = config.allowedExtensions.map(e => '.' + e).join(',')
  document.body.appendChild(input)

  const panel = createPanel(() => queue.clearFinished())
  document.body.appendChild(panel.panel)

  const overlay = createDropOverlay()
  document.body.appendChild(overlay)

  const queue = new UploadQueue(config, {
    onChange: (items: QueueItem[]) => renderQueue(panel, items, id => queue.retry(id)),
    onIdle: created => { if (created > 0) showRefreshPill(created) },
    onPinRequired: () => promptForPin(config)
  })

  /*
    [FORK] Every route into the queue goes through here, so the confirmation
    cannot be bypassed by using a different one. There are three - the file
    picker, a drop, and a paste - and before this existed each called
    `queue.add` directly, which is exactly the shape that grows a fourth
    caller later that forgets the gate.

    Files are captured into an array first: `input.files` and
    `dataTransfer.files` are LIVE FileLists, and `input.value = ''` below (or
    a second drag) mutates them out from under an awaited dialog.
  */
  function submitFiles (fileList: FileList | File[] | null | undefined): void {
    const files = Array.from(fileList || [])
    if (!files.length) return
    // Not async: the callers are DOM event handlers, and handing them a
    // promise nobody awaits is how an unhandled rejection gets invented.
    confirmUpload(files).then(confirmed => {
      if (confirmed) queue.add(files)
    })
  }

  // --- picker -------------------------------------------------------------
  const button = createUploadButton(() => input.click())
  mountButton(button)
  input.addEventListener('change', () => {
    const picked = Array.from(input.files || [])
    // Reset first, so picking the same file twice in a row still fires
    // `change` even though the confirmation below is asynchronous.
    input.value = ''
    submitFiles(picked)
  })

  // --- drag and drop ------------------------------------------------------
  // Counted rather than toggled: dragenter/dragleave fire for every child
  // element the pointer crosses, so a boolean flickers the overlay. A depth
  // counter only reaches zero when the drag has genuinely left the window.
  let dragDepth = 0
  window.addEventListener('dragenter', event => {
    if (!hasFiles(event)) return
    event.preventDefault()
    dragDepth++
    overlay.hidden = false
    overlay.style.display = 'flex'
  })
  window.addEventListener('dragover', event => {
    if (hasFiles(event)) event.preventDefault()
  })
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1)
    if (dragDepth === 0) { overlay.hidden = true; overlay.style.display = 'none' }
  })
  window.addEventListener('drop', event => {
    if (!hasFiles(event)) return
    event.preventDefault()
    dragDepth = 0
    overlay.hidden = true
    overlay.style.display = 'none'
    submitFiles(event.dataTransfer?.files)
  })

  // --- paste --------------------------------------------------------------
  window.addEventListener('paste', event => {
    submitFiles(event.clipboardData?.files)
  })
}

/**
 * Put the upload button into the header's action pill.
 *
 * The gallery view renders `#header > .header-bar > .header-actions` on every
 * page - the group is present even when it would be empty, precisely so this
 * function has somewhere to mount and does not have to build a competing one.
 * An empty group is `:empty` and collapses in CSS; appending here makes it
 * stop being empty, so the pill appears with no class toggling.
 *
 * The fallback still builds the structure from scratch, because a page served
 * by an older cached template (or a future upstream that drops the header)
 * must not lose the only control this feature has.
 */
function mountButton (button: HTMLButtonElement): void {
  let header = document.getElementById('header')
  if (!header) {
    header = document.createElement('header')
    header.id = 'header'
    document.body.insertBefore(header, document.body.firstChild)
  }
  let actions = header.querySelector('.header-actions')
  if (!actions) {
    const bar = header.querySelector('.header-bar') || (() => {
      const created = document.createElement('div')
      created.className = 'header-bar'
      header.appendChild(created)
      return created
    })()
    actions = document.createElement('div')
    actions.className = 'header-actions'
    bar.appendChild(actions)
    // Adopt a download link that was rendered outside the group, so both
    // controls sit in one pill rather than the upload button floating beside it.
    const download = header.querySelector('#download-all')
    if (download) actions.appendChild(download)
  }
  actions.appendChild(button)
}

/** True when a drag event is carrying files rather than text or a link. */
function hasFiles (event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types || []).includes('Files')
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init)
} else {
  init()
}
