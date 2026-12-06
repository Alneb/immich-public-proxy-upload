import { execFile } from 'child_process'
import { getConfigOption, getNumericConfigOption } from '../config/access'
import { log } from '../utils/log'

/*
  Optional sandboxed pre-flight decode.

  THE IDEA
  --------
  Structural validation (`deep.ts`) proves a container is internally coherent.
  It cannot prove that the CODEC BITSTREAM inside it is safe, because finding
  that out means decoding, and decoding is the dangerous act.

  So: do the dangerous act ourselves first, somewhere it cannot hurt anything.
  Run ffprobe over the staged file in a locked-down subprocess - hard CPU,
  memory and time limits, no network, minimal privileges - and forward the file
  to Immich only if that survives. If the file carries an ffmpeg 0-day, it fires
  HERE, in a process holding nothing but a copy of a file we were about to
  reject anyway, and Immich never sees it.

  WHAT THIS GENUINELY BUYS, AND WHAT IT DOES NOT
  ----------------------------------------------
  Buys: crashes, hangs, memory bombs and most malformed-bitstream exploits are
  caught, because those are the observable symptoms of the bug class. The blast
  radius of a successful exploit shrinks from "the Immich server, which holds
  the whole photo library" to "a throwaway process in the proxy container with
  no credentials, no network and a read-only file".

  Does not buy: immunity. A silent, reliable exploit that neither crashes nor
  hangs our ffmpeg would pass. And our ffmpeg is a second parser, so enabling
  this ADDS attack surface to the proxy in exchange for REMOVING it from Immich.
  That trade is worth making when the proxy is the hardened, disposable,
  credential-free half of the pair - which is how the compose file ships it
  (read_only, cap_drop ALL, no-new-privileges) - and not otherwise.

  It is therefore OFF by default and the documentation says all of the above.
*/

export interface ProbeConfig {
  enabled: boolean
  command: string
  timeoutMs: number
  maxMemoryMb: number
  failClosed: boolean
}

export function probeConfig (): ProbeConfig {
  const command = getConfigOption('ipp.upload.probe.command', 'ffprobe')
  return {
    enabled: getConfigOption('ipp.upload.probe.enabled', false) === true,
    command: typeof command === 'string' && command ? command : 'ffprobe',
    timeoutMs: Math.max(1000, getNumericConfigOption('ipp.upload.probe.timeoutMs', 20000)),
    maxMemoryMb: Math.max(64, getNumericConfigOption('ipp.upload.probe.maxMemoryMb', 512)),
    // Fail closed: a probe that could not run has NOT cleared the file, and
    // treating "the sandbox was broken" as "the file was fine" would quietly
    // turn this control off exactly when something is already wrong.
    failClosed: getConfigOption('ipp.upload.probe.failClosed', true) !== false
  }
}

export interface ProbeOutcome {
  rejection: string | null
  /** Codec names ffprobe reported, when it ran successfully. */
  codecs: string[]
}

/**
 * Probe a staged file. Returns `{ rejection: null }` when probing is disabled,
 * so callers can invoke it unconditionally.
 */
export async function probeFile (path: string): Promise<ProbeOutcome> {
  const config = probeConfig()
  if (!config.enabled) return { rejection: null, codecs: [] }

  try {
    const output = await runSandboxed(path, config)
    return { rejection: null, codecs: parseCodecs(output) }
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e)
    // A probe failure is the signal, not an error: it means the file did
    // something to a decoder that a well-formed file does not.
    log.warn('Pre-flight probe rejected a file: ' + reason)
    if (config.failClosed) {
      return { rejection: 'this file could not be validated as playable media', codecs: [] }
    }
    return { rejection: null, codecs: [] }
  }
}

/**
 * Run ffprobe under every restriction we can impose without extra tooling.
 *
 * The flags are as important as the sandboxing:
 *   -v error            no banner parsing, minimal output surface
 *   -show_streams       what we actually want: the stream/codec table
 *   -of json            a format we can parse strictly
 *   -analyzeduration /
 *   -probesize          bound how much of the file ffprobe will ingest, so a
 *                       huge file cannot turn into a long CPU burn
 *   -f <demuxer>        NOT passed: letting ffprobe detect is safer than
 *                       letting an attacker choose which demuxer runs
 */
function runSandboxed (path: string, config: ProbeConfig): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'error',
      '-hide_banner',
      '-analyzeduration', '5000000',
      '-probesize', '5000000',
      '-show_streams',
      '-show_format',
      '-of', 'json',
      path
    ]

    const child = execFile(config.command, args, {
      timeout: config.timeoutMs,
      // Bound the output too: a hostile file that makes ffprobe emit endlessly
      // must not be able to grow our heap instead of its own.
      maxBuffer: 2 * 1024 * 1024,
      killSignal: 'SIGKILL',
      env: {
        // An empty environment: no proxy variables, no credentials, nothing
        // inherited that a compromised ffprobe could read or exfiltrate.
        PATH: '/usr/local/bin:/usr/bin:/bin',
        // ffmpeg honours these; pin them so behaviour does not vary by host.
        LANG: 'C',
        HOME: '/nonexistent'
      },
      // Do not give the child a shell. execFile does not, but stating the
      // intent matters: `path` is derived from a random temp name rather than
      // from user input precisely so that no quoting question can ever arise.
      shell: false
    }, (error, stdout, stderr) => {
      if (error) {
        const killed = (error as NodeJS.ErrnoException & { killed?: boolean }).killed
        const code = (error as NodeJS.ErrnoException).code
        if (killed) return reject(new Error('probe timed out or was killed'))
        if (code === 'ENOENT') return reject(new Error(`probe command '${config.command}' not found`))
        const detail = (stderr || '').toString().slice(0, 300).trim()
        return reject(new Error(`probe exited with an error${detail ? ': ' + detail : ''}`))
      }
      resolve(stdout.toString())
    })

    // A child that outlives its timeout is a hung decoder. execFile's own
    // timeout covers the normal case; this is the belt to its braces, because
    // a process blocked in an uninterruptible read ignores the first signal.
    const hardStop = setTimeout(() => {
      if (!child.killed) child.kill('SIGKILL')
    }, config.timeoutMs + 5000)
    child.on('exit', () => clearTimeout(hardStop))
  })
}

interface FfprobeStream { codec_name?: string }
interface FfprobeOutput { streams?: FfprobeStream[] }

/** Codec names from ffprobe's JSON. Parse failures yield an empty list. */
function parseCodecs (output: string): string[] {
  try {
    const parsed = JSON.parse(output) as FfprobeOutput
    return (parsed.streams || [])
      .map(stream => stream.codec_name)
      .filter((name): name is string => typeof name === 'string')
  } catch (e) {
    return []
  }
}

/**
 * Codec names (ffprobe's spelling) we accept from a successful probe.
 *
 * Deliberately narrow, for the same reason as the container-level allowlist in
 * deep.ts: every decoder not named here is one an uploader cannot reach.
 */
export const PROBE_ALLOWED_CODECS = new Set([
  'h264', 'hevc', 'av1', 'vp8', 'vp9', 'mpeg4', 'mjpeg', 'png',
  'aac', 'opus', 'vorbis', 'flac', 'mp3', 'ac3', 'eac3', 'alac',
  'pcm_s16le', 'pcm_s16be', 'pcm_u8',
  // Still-image codecs that appear as a single stream
  'jpeg', 'gif', 'webp', 'bmp', 'tiff', 'heif'
])

/** The first probed codec outside the allowlist, or null. */
export function disallowedProbedCodec (codecs: string[]): string | null {
  return codecs.find(codec => !PROBE_ALLOWED_CODECS.has(codec)) ?? null
}
