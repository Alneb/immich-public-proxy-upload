import net from 'net'
import { createReadStream } from 'fs'
import { getConfigOption, getNumericConfigOption } from '../config/access'
import { log } from '../utils/log'

/*
  Optional ClamAV scanning, spoken directly to `clamd` over its INSTREAM
  protocol. No dependency: the wire format is a command string followed by
  length-prefixed chunks and a zero-length terminator, which is less code than
  any client library's configuration surface.

  WHY THIS IS HERE
  ----------------
  `screen.ts` enforces well-formedness and bounds. That removes whole classes
  of hostile input but says nothing about a file that is a perfectly valid JPEG
  carrying known malware, or a document crafted for a specific CVE in a parser
  further down the line. Only a signature database knows about those, so when
  an operator wants that assurance, this gives them a real scanner rather than
  a home-grown approximation of one.

  FAIL POLICY
  -----------
  `ipp.upload.clamav.failClosed` (default TRUE) decides what happens when the
  scanner is unreachable. Closed means an upload is refused while clamd is
  down: correct for a security control, because "the scanner was broken" must
  never silently become "the file was clean". An operator who prefers
  availability can set it false, and the log says so on every skipped scan.
*/

const CHUNK_SIZE = 64 * 1024

export interface ClamConfig {
  enabled: boolean
  host: string
  port: number
  socket: string
  timeoutMs: number
  failClosed: boolean
}

export function clamConfig (): ClamConfig {
  const socket = getConfigOption('ipp.upload.clamav.socket', '')
  const host = getConfigOption('ipp.upload.clamav.host', '')
  return {
    enabled: getConfigOption('ipp.upload.clamav.enabled', false) === true,
    host: typeof host === 'string' && host ? host : '127.0.0.1',
    port: Math.max(1, Math.floor(getNumericConfigOption('ipp.upload.clamav.port', 3310))),
    socket: typeof socket === 'string' ? socket : '',
    timeoutMs: Math.max(1000, getNumericConfigOption('ipp.upload.clamav.timeoutMs', 30000)),
    failClosed: getConfigOption('ipp.upload.clamav.failClosed', true) !== false
  }
}

export interface ScanOutcome {
  /** Null when the file is clean or scanning is off; otherwise the rejection reason. */
  rejection: string | null
}

/**
 * Scan a staged file. Returns `{ rejection: null }` when scanning is disabled,
 * so callers can invoke it unconditionally.
 */
export async function scanFile (path: string): Promise<ScanOutcome> {
  const config = clamConfig()
  if (!config.enabled) return { rejection: null }

  try {
    const reply = await instream(path, config)
    // clamd answers "stream: OK" or "stream: <SignatureName> FOUND".
    if (/\bOK\s*$/.test(reply)) return { rejection: null }
    const found = reply.match(/stream:\s*(.+?)\s+FOUND/)
    if (found) {
      return { rejection: 'virus scanner flagged this file (' + found[1] + ')' }
    }
    // An ERROR reply, or anything we don't recognise, is not a clean result.
    throw new Error('unexpected clamd reply: ' + reply.trim())
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    if (config.failClosed) {
      log.error('ClamAV scan failed, refusing upload (failClosed): ' + message)
      return { rejection: 'virus scanning is unavailable' }
    }
    log.warn('ClamAV scan failed, allowing upload (failClosed is off): ' + message)
    return { rejection: null }
  }
}

/**
 * One INSTREAM exchange. The protocol is:
 *   -> "zINSTREAM\0"
 *   -> <uint32be length><chunk> ... repeated
 *   -> <uint32be 0>            (terminator)
 *   <- "stream: OK\0" | "stream: Name FOUND\0" | "... ERROR\0"
 */
function instream (path: string, config: ClamConfig): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = config.socket
      ? net.createConnection(config.socket)
      : net.createConnection(config.port, config.host)

    let reply = ''
    let settled = false
    const finish = (err: Error | null, value?: string) => {
      if (settled) return
      settled = true
      socket.destroy()
      if (err) reject(err); else resolve(value as string)
    }

    socket.setTimeout(config.timeoutMs, () => finish(new Error('clamd timed out')))
    socket.on('error', err => finish(err))
    socket.on('data', buf => { reply += buf.toString('utf8') })
    socket.on('close', () => finish(null, reply))

    socket.on('connect', () => {
      socket.write('zINSTREAM\0')
      const source = createReadStream(path, { highWaterMark: CHUNK_SIZE })
      source.on('error', err => finish(err))
      source.on('data', (chunk: string | Buffer) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        const header = Buffer.alloc(4)
        header.writeUInt32BE(buf.length, 0)
        // Respect backpressure: clamd is slower than the local disk read.
        if (!socket.write(Buffer.concat([header, buf]))) {
          source.pause()
          socket.once('drain', () => source.resume())
        }
      })
      source.on('end', () => {
        const terminator = Buffer.alloc(4)
        terminator.writeUInt32BE(0, 0)
        socket.write(terminator)
      })
    })
  })
}
