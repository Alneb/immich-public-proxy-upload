import fs from 'fs'
import { apiUrl, authHeaders, buildUrl } from '../immich'
import { KeyType } from '../types'
import { log } from '../utils/log'
import { StagedFile } from './receive'

/*
  The one place that talks to Immich's write endpoint.

  THE CENTRAL SECURITY PROPERTY
  -----------------------------
  This uses NO API key and NO privileged credential. The only thing it presents
  is the visitor's own share key (and, for a password-protected share, the
  short-lived shared-link cookie that IPP already mints for reads). Immich's
  `POST /assets` accepts `?key=` / `?slug=` precisely for shared-link uploads,
  and enforces the link's `allowUpload` flag itself:

      // Immich: server/src/utils/access.ts
      if (!auth || (auth.sharedLink && !auth.sharedLink.allowUpload)) { ... }

  So IPP's privilege here is exactly the visitor's capability and nothing more.
  Immich then files the asset into the shared album on its own
  (`asset-media.service.ts` -> addToSharedLink), which is why there is no
  second, album-modifying call to make.

  WHAT IS SENT
  ------------
  The outgoing body is REBUILT from a fixed set of fields. The uploader's own
  form fields are never forwarded: a passthrough would let someone set
  `visibility`, `livePhotoVideoId` or arbitrary `metadata` on an asset in
  someone else's library.
*/

export enum UploadStatus {
  created = 'created',
  duplicate = 'duplicate',
  failed = 'failed'
}

export interface UploadOutcome {
  status: UploadStatus
  /** Immich's asset id, when it gave us one. */
  id?: string
  /** Operator-facing detail. Never returned to the client verbatim. */
  detail?: string
}

/**
 * Upload one staged file to Immich.
 *
 * `fileCreatedAt` is the caller-supplied capture time when it survived
 * validation, else now. It is a plain timestamp on an asset the uploader is
 * adding themselves, so an implausible value is a data-quality problem rather
 * than a security one - which is why an invalid value degrades to `now`
 * instead of failing the upload.
 */
export async function uploadToImmich (
  file: StagedFile,
  key: string,
  keyType: KeyType,
  password: string | undefined,
  fileCreatedAt: string
): Promise<UploadOutcome> {
  const url = buildUrl(apiUrl() + '/assets', { [keyType]: key })

  const form = new FormData()
  // Node's File/Blob over a stream: the file is never read into memory here,
  // only streamed from the staged path as the request body is consumed.
  form.append('assetData', await fileAsBlob(file.tempPath), file.filename)
  form.append('fileCreatedAt', fileCreatedAt)
  form.append('fileModifiedAt', fileCreatedAt)
  form.append('filename', file.filename)
  // deviceAssetId / deviceId were REQUIRED by Immich 1.x and are simply
  // ignored by 3.x's schema. Sending them always is what lets one build of
  // IPP work across both, without version-sniffing the Immich server.
  form.append('deviceAssetId', file.sha1)
  form.append('deviceId', 'immich-public-proxy')

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        ...(await authHeaders(keyType, key, password)),
        // Lets Immich short-circuit a file it already has, without reading
        // the body. We computed this while staging, so it costs nothing.
        'x-immich-checksum': file.sha1
      },
      body: form,
      /*
        [F5] Bound the upstream leg.

        Without a timeout, an Immich that accepts the connection and then stops
        responding pins a staged temp file, a slot in the global concurrency
        gate, and the caller's request - indefinitely. A handful of those and
        uploads stop working for everyone, with nothing in the logs to say why.
        The budget scales with file size so a genuinely large upload over a slow
        link is not cut off, with a floor for the small-file case.
      */
      signal: AbortSignal.timeout(uploadTimeoutMs(file.size))
    })

    if (!res.ok) {
      // Immich's status and message go to the operator's log only. Surfacing
      // them would turn this route into an oracle about the Immich instance.
      const detail = await res.text().catch(() => '')
      log.warn(`Immich rejected upload (${res.status}): ${detail.slice(0, 500)}`)
      return { status: UploadStatus.failed, detail: `immich returned ${res.status}` }
    }

    const body = await res.json().catch(() => null) as { id?: string, status?: string } | null
    if (body?.status === 'duplicate') {
      return { status: UploadStatus.duplicate, id: body.id }
    }
    return { status: UploadStatus.created, id: body?.id }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    log.warn('Upload to Immich failed: ' + detail)
    return { status: UploadStatus.failed, detail }
  }
}

/**
 * How long to allow for one upload to Immich.
 *
 * Modelled as a MINIMUM ACCEPTABLE THROUGHPUT rather than a flat timeout,
 * because the files range from a 2 MB photo to a 4 GB video and no single
 * number suits both. We assume the proxy-to-Immich link manages at least
 * 0.5 MB/s - pessimistic for a LAN, which is where Immich usually is - and
 * allow the time that implies, plus a floor for connection setup.
 *
 * A 4 GB upload therefore gets ~2.3 hours before being cut off, while a stalled
 * connection on a small file still fails in minutes. The cap stops a
 * pathological size from parking a slot indefinitely.
 */
function uploadTimeoutMs (size: number): number {
  const assumedBytesPerSecond = 512 * 1024
  const implied = (size / assumedBytesPerSecond) * 1000
  // Math.round is load-bearing, not cosmetic: AbortSignal.timeout rejects a
  // fractional delay outright ("The value of \"delay\" is out of range. It must
  // be an integer."), and the division above almost never yields a whole
  // number. Without it every upload threw before the request was even sent.
  return Math.round(Math.min(120_000 + implied, 6 * 60 * 60_000))
}

/**
 * The staged file, as a Blob that FormData will accept and stream.
 *
 * MUST be a real Blob. An earlier version returned a Blob-SHAPED object -
 * `{ size, type, stream, arrayBuffer, ... } as unknown as Blob` - which
 * TypeScript happily accepted and undici rejected at runtime with
 * "Expected value to be an instance of Blob". Every upload threw there, so
 * uploading could never have worked; the cast silenced exactly the check that
 * would have caught it, and no test exercised the happy path.
 *
 * `fs.openAsBlob` gives a genuine Blob backed by the file on disk, read lazily
 * as the request body is consumed. That keeps the original property this code
 * was written for - a multi-gigabyte upload is never held in memory - without
 * pretending to be a type we are not.
 */
async function fileAsBlob (tempPath: string): Promise<Blob> {
  return await fs.openAsBlob(tempPath, { type: 'application/octet-stream' })
}

/**
 * Validate a client-supplied capture timestamp.
 *
 * Accepts an ISO-8601 string within a plausible range - after 1970 and not
 * more than a day in the future (clock skew on a phone is real). Anything else
 * returns null so the caller can substitute the current time.
 */
export function validCaptureTime (value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 40) return null
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return null
  const tomorrow = Date.now() + 24 * 60 * 60 * 1000
  if (parsed < 0 || parsed > tomorrow) return null
  return new Date(parsed).toISOString()
}
