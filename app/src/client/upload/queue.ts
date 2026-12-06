import type { UploadConfig } from '../../shared/types.js'

/*
  The upload queue: one file per request, uploaded one at a time.

  WHY ONE FILE PER REQUEST rather than one batch POST:
    - Real per-file progress. XMLHttpRequest reports upload progress for the
      whole body, so a batched request can only ever show one bar for twenty
      photos.
    - Per-file retry. A single failure in a batch would otherwise mean
      re-sending everything that already succeeded.
    - A failure is isolated. One corrupt file doesn't jeopardise the rest.
  The server still accepts multi-file requests (and caps them), so this is a
  client-side choice, not a protocol restriction.

  `fetch` is not used here for one reason: it still cannot report upload
  progress. XMLHttpRequest can, and progress is the whole point of the UI.
*/

export type ItemStatus = 'queued' | 'uploading' | 'done' | 'duplicate' | 'error'

export interface QueueItem {
  id: number
  file: File
  status: ItemStatus
  /** 0-100 while uploading. */
  progress: number
  /** Shown to the user when status is 'error' or 'duplicate'. */
  message: string
  /** Object URL for the local preview thumbnail; revoked when the item clears. */
  previewUrl?: string
  /** Transient failures so far. Permanent rejections do not count. */
  attempts: number
  /** Taken by a worker, so others skip it. */
  claimed?: boolean
}

export interface QueueCallbacks {
  onChange: (items: QueueItem[]) => void
  /** Called when every item has reached a terminal state. */
  onIdle: (created: number) => void
  /** Called when the server says a PIN is needed; resolves once one is entered. */
  onPinRequired: () => Promise<boolean>
}

/**
 * Uploads in flight at once. Three is the sweet spot: it hides most of the
 * per-request latency without making individual progress bars jump around or
 * saturating a phone's uplink.
 */
const CONCURRENCY = 3

/** Automatic retries for a transient failure before giving up on a file. */
const MAX_TRANSIENT_ATTEMPTS = 5

/** Longest single pause, so a queue never parks for an unexplained age. */
const MAX_BACKOFF_SEC = 60

/** What one upload attempt reports back to the queue. */
interface SendResult {
  status: ItemStatus
  message: string
  pinRequired?: boolean
  /** Set when the server rate-limited us; the queue pauses this long. */
  retryAfterSec?: number
  /** A failure worth retrying automatically (network, timeout, 5xx). */
  transient?: boolean
}

let nextId = 1

export class UploadQueue {
  private items: QueueItem[] = []
  private running = false
  private created = 0
  /** Epoch ms until which every worker holds off. See awaitPause. */
  private pausedUntil = 0

  private config: UploadConfig
  private callbacks: QueueCallbacks

  constructor (config: UploadConfig, callbacks: QueueCallbacks) {
    this.config = config
    this.callbacks = callbacks
  }

  /**
   * Add files, pre-validating each against the limits the server advertised.
   *
   * Rejecting here is a convenience so an obviously-wrong file doesn't cost a
   * round-trip; it is NOT a security boundary. The server re-checks size,
   * extension, content and count, and only its answer decides anything.
   */
  add (files: FileList | File[]): void {
    const allowed = new Set(this.config.allowedExtensions)
    const maxBytes = this.config.maxFileSizeMb * 1024 * 1024

    for (const file of Array.from(files)) {
      const extension = (file.name.toLowerCase().match(/\.([a-z0-9]{1,10})$/) || [])[1] || ''
      const item: QueueItem = {
        id: nextId++,
        file,
        status: 'queued',
        progress: 0,
        message: '',
        attempts: 0,
        previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined
      }

      if (!allowed.has(extension)) {
        item.status = 'error'
        item.message = extension
          ? `.${extension} files aren't accepted here`
          : "that file doesn't have a recognised type"
      } else if (file.size > maxBytes) {
        item.status = 'error'
        item.message = `too large — the limit is ${this.config.maxFileSizeMb} MB`
      } else if (file.size === 0) {
        item.status = 'error'
        item.message = 'the file is empty'
      }

      this.items.push(item)
    }

    this.emit()
    // Not awaited: the queue drains in the background so the caller (a click
    // or drop handler) returns immediately. `run` never rejects.
    this.run()
  }

  /** Re-queue a failed item so the user can retry without re-picking the file. */
  retry (id: number): void {
    const item = this.items.find(i => i.id === id)
    if (!item || item.status !== 'error') return
    item.status = 'queued'
    item.message = ''
    item.progress = 0
    item.attempts = 0
    this.emit()
    // See `add` - deliberately not awaited.
    this.run()
  }

  /** Drop finished items, releasing their preview object URLs. */
  clearFinished (): void {
    this.items = this.items.filter(item => {
      const finished = item.status === 'done' || item.status === 'duplicate'
      if (finished && item.previewUrl) URL.revokeObjectURL(item.previewUrl)
      return !finished
    })
    this.emit()
  }

  snapshot (): QueueItem[] {
    return this.items
  }

  private emit (): void {
    this.callbacks.onChange(this.items)
  }

  /**
   * Drain the queue with a few uploads in flight at once.
   *
   * Serial was the wrong call for the actual use case. Someone adding a
   * 500-photo album spends most of the time waiting on round-trips rather than
   * on bandwidth, and one-at-a-time made that feel broken. A small number of
   * workers keeps every progress bar meaningful (unlike six on a phone) while
   * removing most of the dead time. The server gates its own concurrency to
   * Immich regardless, so this cannot overwhelm it.
   */
  private async run (): Promise<void> {
    if (this.running) return
    this.running = true

    try {
      const workers = []
      for (let i = 0; i < CONCURRENCY; i++) workers.push(this.worker())
      await Promise.all(workers)
    } finally {
      this.running = false
      if (this.created > 0) {
        const created = this.created
        this.created = 0
        this.callbacks.onIdle(created)
      }
    }
  }

  /** One worker: take the next queued item until there are none left. */
  private async worker (): Promise<void> {
    for (;;) {
      await this.awaitPause()
      const item = this.items.find(i => i.status === 'queued' && !i.claimed)
      if (!item) return
      item.claimed = true
      await this.upload(item)
      item.claimed = false
    }
  }

  /**
   * Block while the queue is paused.
   *
   * The pause is SHARED across workers on purpose: a rate limit is per IP, so
   * one worker being told to wait means every worker would be refused too.
   * Racing ahead would just burn the budget and make the wait longer.
   */
  private async awaitPause (): Promise<void> {
    while (this.pausedUntil > Date.now()) {
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  }

  private async upload (item: QueueItem): Promise<void> {
    item.status = 'uploading'
    item.progress = 0
    this.emit()

    const result = await this.send(item)

    /*
      Rate limited. This PAUSES, it never cancels.

      The server refuses a rate-limited request before reading the body, so
      nothing was uploaded and nothing is lost - the file just has not had its
      turn yet. Uploading a whole album is precisely when this happens, so
      turning it into a failure the user must chase file-by-file would make the
      feature useless at the one moment it matters.

      The wait holds the WHOLE queue rather than skipping ahead: the budget is
      per IP, so the next file would be refused for the same reason. There is
      no attempt limit here - a rate limit is a "not yet", not an error - but
      the sleep is clamped so an absurd Retry-After cannot park the queue for
      hours with no explanation.
    */
    if (result.retryAfterSec !== undefined) {
      const waitSec = Math.min(Math.max(result.retryAfterSec, 1), MAX_BACKOFF_SEC)
      item.status = 'queued'
      item.attempts = 0 // being told to wait is not a failure
      // Shared: every worker holds off, because the budget is per IP.
      await this.pause(item, waitSec, 'paused %s — the server is rate limiting uploads', true)
      return
    }

    /*
      A transient failure: the connection dropped, timed out, or the server had
      a moment. Retry with backoff rather than making the user click Retry on
      each of two hundred files after a Wi-Fi blip. Bounded, because a file
      that fails this many times is failing for a real reason.
    */
    if (result.transient && item.attempts < MAX_TRANSIENT_ATTEMPTS) {
      item.attempts++
      const waitSec = Math.min(2 ** item.attempts, MAX_BACKOFF_SEC)
      item.status = 'queued'
      // Not shared: this file had a problem, the others are fine.
      await this.pause(item, waitSec, `${result.message} — retrying in %s`, false)
      return
    }

    if (result.pinRequired) {
      // Pause, collect a PIN, and put the item back in the queue so the
      // caller's next pass retries it transparently.
      const unlocked = await this.callbacks.onPinRequired()
      item.status = unlocked ? 'queued' : 'error'
      item.message = unlocked ? '' : 'a PIN is needed to upload here'
      this.emit()
      return
    }

    item.status = result.status
    item.message = result.message
    if (result.status === 'done') this.created++
    this.emit()
  }

  /**
   * Hold this item (and so the queue) for `seconds`, keeping the UI honest
   * about why. A silent pause is indistinguishable from a hang.
   */
  private async pause (item: QueueItem, seconds: number, template: string, shared: boolean): Promise<void> {
    if (shared) this.pausedUntil = Date.now() + seconds * 1000
    for (let left = seconds; left > 0; left--) {
      item.message = template.replace('%s', left + 's')
      this.emit()
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
    item.message = ''
    this.emit()
  }

  /** One XHR. Resolves with a terminal status; never rejects. */
  private send (item: QueueItem): Promise<SendResult> {
    return new Promise(resolve => {
      const form = new FormData()
      form.append('assetData', item.file, item.file.name)

      // The file's own modification time is the best capture-time guess we
      // have in the browser. The server validates it and falls back to now.
      const capturedAt = item.file.lastModified
        ? new Date(item.file.lastModified).toISOString()
        : ''
      const url = this.config.endpoint + (capturedAt ? '?capturedAt=' + encodeURIComponent(capturedAt) : '')

      const xhr = new XMLHttpRequest()
      xhr.open('POST', url)
      // The custom header is what forces a CORS preflight, which is what stops
      // a third-party page from driving this endpoint with the visitor's
      // browser. Its value is also checked server-side.
      xhr.setRequestHeader('X-IPP-Upload-Token', this.config.token)

      xhr.upload.onprogress = event => {
        if (!event.lengthComputable) return
        item.progress = Math.round((event.loaded / event.total) * 100)
        this.emit()
      }

      // Transient: worth retrying automatically.
      xhr.onerror = () => resolve({ status: 'error', message: 'the connection failed', transient: true })
      xhr.ontimeout = () => resolve({ status: 'error', message: 'the upload timed out', transient: true })
      xhr.onabort = () => resolve({ status: 'error', message: 'the upload was interrupted', transient: true })

      xhr.onload = () => {
        if (xhr.status === 401) {
          const body = parse(xhr.responseText)
          if (body?.pinRequired) return resolve({ status: 'queued', message: '', pinRequired: true })
          return resolve({ status: 'error', message: 'this album needs to be unlocked first' })
        }
        if (xhr.status === 429) {
          // Rate limited. Uploading a whole album is exactly when this happens,
          // and it is a "wait a moment", not a failure - so honour Retry-After
          // and re-queue, instead of making the user click Retry on every file.
          const retryAfter = Number(xhr.getResponseHeader('Retry-After')) || 30
          return resolve({ status: 'queued', message: '', retryAfterSec: retryAfter })
        }
        if (xhr.status === 413) {
          // The server explains WHY when it can (its own size cap, versus a
          // proxy in front of it having eaten the body). Prefer its wording.
          const body = parse(xhr.responseText)
          return resolve({ status: 'error', message: body?.error || 'that file is too large' })
        }
        if (xhr.status >= 500) {
          // The server had a problem, not the file. Retry.
          return resolve({ status: 'error', message: 'the server had a problem', transient: true })
        }
        if (xhr.status < 200 || xhr.status >= 300) {
          // A 4xx is a judgement about this file; retrying changes nothing.
          return resolve({ status: 'error', message: 'the server refused this file' })
        }

        const body = parse(xhr.responseText)
        const first = body?.results?.[0]
        if (!first) {
          return resolve({
            status: 'error',
            message: body?.error || 'the upload did not reach the server intact'
          })
        }
        if (first.status === 'created') return resolve({ status: 'done', message: 'Uploaded' })
        if (first.status === 'duplicate') return resolve({ status: 'duplicate', message: 'Already in this album' })
        return resolve({ status: 'error', message: first.message || 'that file was not accepted' })
      }

      xhr.send(form)
    })
  }
}

interface UploadResponse {
  ok?: boolean
  pinRequired?: boolean
  /** Present on a refusal; the server's own explanation, preferred over ours. */
  error?: string
  results?: Array<{ status?: string, message?: string }>
}

function parse (text: string): UploadResponse | null {
  try { return JSON.parse(text) as UploadResponse } catch (e) { return null }
}
