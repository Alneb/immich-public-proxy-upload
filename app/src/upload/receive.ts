import busboy from 'busboy'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Transform } from 'stream'
import { pipeline } from 'stream/promises'
import { Request } from 'express-serve-static-core'
import { log } from '../utils/log'
import {
  allowedExtensions, codecAllowlistEnabled, deepValidationEnabled, maxFiles,
  maxFileSize, maxRequestSize as requestSizeLimit, maxStagingBytes,
  requireMagicByteMatch, tempDir
} from './config'
import { extensionOf, safeUploadFilename } from './filename'
import { Container, sniff } from './sniff'
import { screen } from './screen'
import { scanFile } from './clamav'
import { deepValidate, disallowedCodec } from './deep'
import { disallowedProbedCodec, probeFile } from './probe'

/*
  Receiving an upload: parse the multipart body under hard limits, stage each
  file on disk, and validate it COMPLETELY before anyone downstream sees it.

  WHY DISK AND NOT A STRAIGHT PIPE TO IMMICH
  ------------------------------------------
  Piping the visitor's socket directly into a request to Immich is tempting -
  it is what the rest of IPP does for downloads, and it touches no disk. But it
  makes the security checks impossible: the content checks can only see the
  first chunk, there is no sha1 to hand Immich for deduplication, and a
  rejection happens after Immich already holds most of the bytes.

  Staging to a temp file inverts that: nothing reaches Immich until the file
  has been fully written, sniffed, screened and optionally virus-scanned. The
  cost is a disk write, which an operator can make free with a tmpfs mount.

  WHY NOT multer.memoryStorage()
  ------------------------------
  The upstream PR that proposed uploads used `multer.memoryStorage()` with no
  limits configured at all. That buffers every uploaded byte in the proxy's
  heap: one large POST is an out-of-memory kill of the whole process, no
  authentication required beyond knowing a share URL. Nothing here ever holds a
  file in memory - only the first 64 KB, for the header checks.
*/

/**
 * [F4] Bytes currently staged on disk across ALL in-flight requests, and the
 * ceiling. Module-scoped because the budget is a property of the process, not
 * of any one request.
 *
 * The ceiling is `ipp.upload.maxStagingMb`, and it is the number to size the
 * staging volume against. Note that a tmpfs mount is RAM: fine for photos,
 * actively dangerous for multi-gigabyte video. See docker-compose.fork.yml.
 */
let stagingBytesInUse = 0

/** Reserve `bytes` of staging budget. Returns what was reserved, or 0 if full. */
function reserveStagingBytes (bytes: number): number {
  const ceiling = maxStagingBytes()
  if (stagingBytesInUse + bytes > ceiling) return 0
  stagingBytesInUse += bytes
  return bytes
}

function releaseStagingBytes (bytes: number): void {
  stagingBytesInUse = Math.max(0, stagingBytesInUse - bytes)
}

/** Exposed for tests: how much staging budget is currently held. */
export function stagingBytesHeld (): number {
  return stagingBytesInUse
}

/** How much of each file's head we keep for sniffing and structural screening. */
const HEAD_BYTES = 64 * 1024

/** Abort a request that has sent no bytes for this long. */
const IDLE_TIMEOUT_MS = 60_000

export interface StagedFile {
  /** Absolute path of the staged temp file. Caller MUST call cleanup(). */
  tempPath: string
  /** The rebuilt, safe filename to hand Immich. */
  filename: string
  /** The name the uploader supplied, for error messages only. Never trusted. */
  claimedName: string
  size: number
  sha1: string
  container: Container
}

export interface RejectedFile {
  claimedName: string
  reason: string
}

export interface ReceiveResult {
  staged: StagedFile[]
  rejected: RejectedFile[]
  /** Set when the whole request was aborted, not just individual files. */
  fatal: string | null
  /** Deletes every staged temp file. Safe to call more than once. */
  cleanup: () => Promise<void>
}

/**
 * Parse and stage the request body.
 *
 * Never throws for bad input: a hostile body produces a `fatal` reason or
 * per-file rejections, both of which the route turns into an ordinary
 * response. Throwing would route through the generic error handler and lose
 * the staged-file cleanup.
 */
export async function receiveUpload (req: Request): Promise<ReceiveResult> {
  const staged: StagedFile[] = []
  const rejected: RejectedFile[] = []
  const tempPaths: string[] = []
  /*
    [F3] Every in-flight stageOne promise.

    The fatal paths (byte cap exceeded, idle timeout) resolve the outer promise
    IMMEDIATELY while files may still be staging. Without waiting for them,
    `cleanup` drains `tempPaths`, and a stageOne that finishes afterwards pushes
    a fresh path that nothing will ever unlink - an orphaned temp file per
    aborted upload, which anyone able to reach the endpoint can accumulate at
    will. So cleanup settles the in-flight set FIRST, and only then unlinks.
  */
  const inFlight: Array<Promise<unknown>> = []
  /* Staging budget held by this request; see reserveStagingBytes. Declared
     before `cleanup` closes over it, because the early content-length return
     below hands `cleanup` to the caller. */
  let charged = 0

  const cleanup = async () => {
    // Settle, don't just wait: a rejected staging promise must not stop the
    // unlink pass, or one failure strands every other file in the batch.
    await Promise.allSettled(inFlight)
    await Promise.all(tempPaths.map(p =>
      fs.promises.unlink(p).catch(() => { /* already gone, or never created */ })
    ))
    tempPaths.length = 0
    releaseStagingBytes(charged)
    charged = 0
  }

  // Reject on the declared size before reading anything. A lying or absent
  // Content-Length is handled by the running byte counter below; this is just
  // the cheap early exit for the honest-but-too-large case.
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > requestSizeLimit()) {
    return { staged, rejected, fatal: 'request body exceeds the configured maximum', cleanup }
  }

  /*
    [F4] Global staging budget.

    Per-request and per-IP limits bound one caller; nothing bounded the SUM.
    Enough simultaneous uploads from enough sources could each stage up to
    maxRequestSize and fill the disk (or the tmpfs, which fails harder). The
    budget is reserved up front from the declared size and released in
    `cleanup`, so it is held for exactly as long as bytes are on disk.
  */
  const reservation = Number.isFinite(declared) && declared > 0 ? declared : requestSizeLimit()
  charged = reserveStagingBytes(reservation)
  if (charged === 0) {
    return { staged, rejected, fatal: 'the server is handling too many uploads right now', cleanup }
  }

  const dir = await ensureTempDir()
  const extensions = allowedExtensions()
  const perFileLimit = maxFileSize()
  const requestLimit = requestSizeLimit()
  let totalBytes = 0

  const result = await new Promise<string | null>((resolve) => {
    let settled = false
    const finish = (fatal: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(idleTimer)
      resolve(fatal)
    }

    // Busboy's own limits are the first line: they stop the parser before our
    // handlers ever run, so a malformed body can't allocate unbounded field
    // names or part headers while we are still deciding what to do with it.
    let bb: busboy.Busboy
    try {
      bb = busboy({
        headers: req.headers,
        limits: {
          files: maxFiles(),
          fileSize: perFileLimit,
          fields: 8,
          fieldSize: 1024,
          fieldNameSize: 64,
          parts: maxFiles() + 8,
          headerPairs: 32
        }
      })
    } catch (e) {
      // Thrown for a missing or unparseable Content-Type boundary.
      finish('malformed multipart request')
      return
    }

    let idleTimer = setTimeout(() => {
      finish('upload stalled')
      req.destroy()
    }, IDLE_TIMEOUT_MS)
    const touch = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        finish('upload stalled')
        req.destroy()
      }, IDLE_TIMEOUT_MS)
    }

    /*
      Count bytes as they actually arrive, independently of Content-Length.

      This is a Transform in the pipeline rather than a `req.on('data')`
      listener, and the difference matters: attaching a 'data' handler puts the
      request into FLOWING mode immediately, so any chunk emitted before
      `req.pipe(bb)` runs is delivered to the counter and never reaches busboy.
      The body then looks truncated - or empty - and busboy closes having seen
      no file part at all, which surfaces to the user as a successful upload
      that did nothing. Counting inside the pipeline cannot lose a byte.
    */
    const counter = new Transform({
      transform (chunk: Buffer, _enc, callback) {
        touch()
        totalBytes += chunk.length
        if (totalBytes > requestLimit) {
          finish('request body exceeds the configured maximum')
          callback(new Error('request body exceeds the configured maximum'))
          return
        }
        callback(null, chunk)
      }
    })
    counter.on('error', () => { /* reported through finish() above */ })

    let pending = 0
    let parserDone = false
    const maybeDone = () => {
      if (parserDone && pending === 0) finish(null)
    }

    bb.on('file', (field, stream, info) => {
      pending++
      const task = stageOne(dir, stream, info, extensions, perFileLimit, tempPaths)
        .then(outcome => {
          if (outcome.staged) staged.push(outcome.staged)
          if (outcome.rejected) rejected.push(outcome.rejected)
        })
        .catch(e => {
          log.warn('Upload staging failed: ' + (e instanceof Error ? e.message : String(e)))
          rejected.push({ claimedName: info.filename || 'file', reason: 'could not be stored' })
        })
        .finally(() => { pending--; maybeDone() })
      inFlight.push(task)
    })

    bb.on('filesLimit', () => {
      rejected.push({ claimedName: '', reason: 'too many files in one request' })
    })
    bb.on('error', (e: unknown) => {
      log.warn('Multipart parse error: ' + (e instanceof Error ? e.message : String(e)))
      finish('malformed multipart request')
    })
    bb.on('close', () => { parserDone = true; maybeDone() })

    req.pipe(counter).pipe(bb)
  })

  /*
    No file part at all, and nothing rejected either. The request was
    well-formed enough for busboy to finish, but it contained no file.

    In practice this means something between the browser and here ate the body:
    a reverse proxy with a small `client_max_body_size`, a CDN upload cap, or a
    buffering proxy that truncated it. Previously this produced a 200 with an
    empty result list, which the client could only describe as "the server gave
    no answer for this file" - true, and useless. Name it instead.
  */
  if (!result && staged.length === 0 && rejected.length === 0) {
    const contentType = String(req.headers['content-type'] || '(none)')
    const declaredLength = String(req.headers['content-length'] || '(none)')
    log.warn(
      'Upload request contained no file part. This usually means a reverse ' +
      'proxy or CDN truncated or rejected the body before it reached IPP - ' +
      'check its upload size limit (e.g. nginx client_max_body_size). ' +
      `content-type=${contentType} content-length=${declaredLength} received=${totalBytes} bytes`
    )
    return {
      staged,
      rejected,
      fatal: 'no file was received - a proxy in front of this server may be limiting upload size',
      cleanup
    }
  }

  return { staged, rejected, fatal: result, cleanup }
}

interface StageOutcome {
  staged?: StagedFile
  rejected?: RejectedFile
}

/**
 * Stage one file: stream it to disk while hashing it, then run every content
 * check. A file that fails any check is deleted immediately rather than left
 * for the caller's cleanup, so a batch of hostile files doesn't occupy disk
 * while the rest of the batch is still arriving.
 */
async function stageOne (
  dir: string,
  stream: NodeJS.ReadableStream & { truncated?: boolean },
  info: { filename?: string, mimeType?: string },
  extensions: Set<string>,
  perFileLimit: number,
  tempPaths: string[]
): Promise<StageOutcome> {
  const claimedName = info.filename || ''
  const extension = extensionOf(claimedName)

  // Extension allowlist first: it is the cheapest check and rejecting here
  // means we never write the file at all. The stream must still be drained,
  // or busboy stalls waiting for it to be consumed.
  if (!extension || !extensions.has(extension)) {
    stream.resume()
    return { rejected: { claimedName, reason: extension ? `.${extension} files are not accepted here` : 'file has no usable extension' } }
  }

  const tempPath = path.join(dir, 'ipp-' + crypto.randomBytes(16).toString('hex'))
  tempPaths.push(tempPath)

  const hash = crypto.createHash('sha1')
  const head: Buffer[] = []
  let headLength = 0
  let size = 0

  // `wx` is O_CREAT|O_EXCL: refuse to reuse an existing path, so a predicted
  // or symlinked temp name cannot redirect the write. 0o600 keeps the staged
  // file unreadable by other users on the host for its short life.
  const sink = fs.createWriteStream(tempPath, { flags: 'wx', mode: 0o600 })

  stream.on('data', (chunk: Buffer) => {
    size += chunk.length
    hash.update(chunk)
    if (headLength < HEAD_BYTES) {
      head.push(chunk.subarray(0, HEAD_BYTES - headLength))
      headLength += Math.min(chunk.length, HEAD_BYTES - headLength)
    }
  })

  try {
    await pipeline(stream, sink)
  } catch (e) {
    await fs.promises.unlink(tempPath).catch(() => {})
    return { rejected: { claimedName, reason: 'upload was interrupted' } }
  }

  // busboy sets `truncated` when its fileSize limit cut the stream short. The
  // partial file on disk is worthless and must not reach Immich.
  if (stream.truncated || size > perFileLimit) {
    await fs.promises.unlink(tempPath).catch(() => {})
    return {
      rejected: {
        claimedName,
        reason: `too large - the limit is ${Math.round(perFileLimit / 1048576)} MB`
      }
    }
  }
  if (size === 0) {
    await fs.promises.unlink(tempPath).catch(() => {})
    return { rejected: { claimedName, reason: 'file is empty' } }
  }

  const headBuffer = Buffer.concat(head, headLength)

  // 1. Is it what it says it is?
  const sniffed = sniff(headBuffer, extension, requireMagicByteMatch())
  if (sniffed.rejection) {
    await fs.promises.unlink(tempPath).catch(() => {})
    log.warn('Upload rejected by content check: ' + sniffed.rejection)
    return { rejected: { claimedName, reason: 'file content does not match its type' } }
  }

  // 2. Is it structurally sane - no bombs, no embedded payloads?
  const screened = screen(headBuffer, sniffed.container)
  if (screened.rejection) {
    await fs.promises.unlink(tempPath).catch(() => {})
    log.warn('Upload rejected by screening: ' + screened.rejection)
    return { rejected: { claimedName, reason: screened.rejection } }
  }

  /*
    3. Is the container STRUCTURALLY coherent?

    This is the layer that does most of the work against parser 0-days. Walk the
    whole box/chunk/element tree and verify every declared length against the
    real file. A box that runs past its parent, a 32-bit length that wraps,
    nesting deep enough to blow a recursive parser's stack - these are the
    shapes real ffmpeg/libvips CVEs are reached through, and none of them
    survives a walk that bounds-checks every read.
  */
  if (deepValidationEnabled()) {
    const deep = await deepValidate(tempPath, sniffed.container)
    if (deep.rejection) {
      await fs.promises.unlink(tempPath).catch(() => {})
      log.warn('Upload rejected by structural validation: ' + deep.rejection)
      return { rejected: { claimedName, reason: 'the file structure is malformed' } }
    }

    /*
      4. Does it ask for a codec we are willing to invoke?

      ffmpeg ships several hundred decoders and Immich needs about ten. Refusing
      the rest makes a CVE in the exotic, barely-fuzzed ones UNREACHABLE by an
      uploader - the single highest-leverage thing here, because it removes
      surface rather than inspecting it.
    */
    if (codecAllowlistEnabled()) {
      const offending = disallowedCodec(deep.codecs, sniffed.container)
      if (offending) {
        await fs.promises.unlink(tempPath).catch(() => {})
        log.warn(`Upload rejected: codec '${offending}' is not on the allowlist`)
        return { rejected: { claimedName, reason: 'that media format is not accepted here' } }
      }
    }
  }

  /*
    5. Does it survive a real decoder, in a cell? (No-op unless enabled.)

    If the file carries an ffmpeg 0-day it fires here, in a throwaway process
    with no credentials and no network, rather than inside Immich.
  */
  const probed = await probeFile(tempPath)
  if (probed.rejection) {
    await fs.promises.unlink(tempPath).catch(() => {})
    return { rejected: { claimedName, reason: probed.rejection } }
  }
  if (codecAllowlistEnabled()) {
    const offendingProbed = disallowedProbedCodec(probed.codecs)
    if (offendingProbed) {
      await fs.promises.unlink(tempPath).catch(() => {})
      log.warn(`Upload rejected: probed codec '${offendingProbed}' is not on the allowlist`)
      return { rejected: { claimedName, reason: 'that media format is not accepted here' } }
    }
  }

  // 6. Does a signature scanner object? (No-op unless ClamAV is configured.)
  const scanned = await scanFile(tempPath)
  if (scanned.rejection) {
    await fs.promises.unlink(tempPath).catch(() => {})
    return { rejected: { claimedName, reason: scanned.rejection } }
  }

  return {
    staged: {
      tempPath,
      filename: safeUploadFilename(claimedName, sniffed.container),
      claimedName,
      size,
      sha1: hash.digest('hex'),
      container: sniffed.container
    }
  }
}

/**
 * The staging directory, created on demand with owner-only permissions.
 * Defaults to a dedicated subdirectory of the system temp dir so staged
 * uploads are never mixed in with anything else living there.
 */
async function ensureTempDir (): Promise<string> {
  const configured = tempDir()
  const dir = configured || path.join(os.tmpdir(), 'ipp-uploads')
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })
  return dir
}
