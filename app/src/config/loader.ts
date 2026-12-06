import { readFileSync } from 'fs'
import { resolve } from 'path'
import { applyMigrations } from './migrations'
import { reportConfigProblems } from './diagnostics'

/**
 * [FORK] Where the active config came from, or null if nothing was loaded and
 * we are on built-in defaults. Reported at startup so "my setting is being
 * ignored" is answerable from the log.
 */
let loadedFrom: string | null = null

/** Where the active config was read from, for startup diagnostics. */
export function configSource (): string {
  return loadedFrom || 'built-in defaults (no config file was loaded)'
}

export type Config = Record<string, unknown>

// Module-level cache populated by `loadConfig()`. Access through
// `getCurrentConfig()` rather than importing directly; that gives
// `config/access.ts` a stable read path even before `loadConfig()` has
// been called (returning an empty object so calls fall back to defaults).
let currentConfig: Config = {}

/**
 * Read the runtime configuration from `process.env.CONFIG` (an inline JSON
 * string, typically set in docker-compose) or from the config file. Applies
 * backward-compatibility migrations, caches the result, and returns it.
 *
 * Called once from `index.ts` at startup. Safe to call again in tests with
 * a fresh env to reset state.
 */
export function loadConfig (): Config {
  let config: Config = {}
  /*
    [FORK] Keep the exact text we parsed. `JSON.parse` discards duplicate keys
    (last one wins) and nothing downstream can recover them, so the shape
    diagnostics need the original to be able to report one. Stays null if the
    read failed, in which case there is nothing to inspect anyway.
  */
  let rawText: string | null = null
  loadedFrom = process.env.CONFIG ? 'the CONFIG environment variable' : null
  try {
    if (process.env.CONFIG) {
      // Attempt to parse docker-compose config string into JSON (if specified)
      rawText = process.env.CONFIG
      config = JSON.parse(process.env.CONFIG)
    } else {
      // Default config.json sits one level above the compiled dist/ output.
      // IPP_CONFIG (if set) is taken as-is for absolute paths, or resolved
      // against the current working directory for relative paths.
      const configPath = process.env.IPP_CONFIG
        ? resolve(process.env.IPP_CONFIG)
        : resolve(__dirname, '../../config.json')
      const configText = readFileSync(configPath, 'utf8')
      const configJson = JSON.parse(configText)
      if (typeof configJson === 'object') {
        config = configJson
        rawText = configText
      }
      loadedFrom = configPath
    }
  } catch (e) {
    /*
      [FORK] Report this properly instead of printing a stack trace and
      carrying on as if nothing happened.

      Upstream logged the raw error and silently fell back to built-in
      defaults. That is how a real deployment ended up with no upload UI and
      no way to find out why: the config was mounted, the container could not
      READ it (a `docker run -v` on SELinux without `:z` gives EACCES), and
      every setting in it was quietly ignored. A stack trace among the startup
      noise is not a signal anyone acts on.

      So name the file, name the cause, and say what it means.
    */
    const err = e as NodeJS.ErrnoException
    const attempted = process.env.IPP_CONFIG || 'the default config.json path'
    console.error('')
    console.error('[IPP] CONFIG NOT LOADED - running on built-in defaults.')
    console.error('[IPP]   tried : ' + attempted)
    if (err?.code === 'EACCES') {
      console.error('[IPP]   cause : permission denied reading the file.')
      console.error('[IPP]           On SELinux systems (Fedora/RHEL/CentOS) a bind mount needs')
      console.error('[IPP]           a relabel: add ",z" to the mount, e.g.')
      console.error('[IPP]             - ./config.json:/app/config.json:ro,z')
      console.error('[IPP]           Otherwise check the file is readable by uid 1000 (node).')
    } else if (err?.code === 'ENOENT') {
      console.error('[IPP]   cause : no such file. Check the mount path and that the file exists')
      console.error('[IPP]           on the host before the container starts.')
    } else if (e instanceof SyntaxError) {
      console.error('[IPP]   cause : the file is not valid JSON - ' + e.message)
    } else {
      console.error('[IPP]   cause : ' + (err?.message || String(e)))
    }
    console.error('[IPP]   effect: EVERY setting in that file is being ignored, including')
    console.error('[IPP]           ipp.upload.enabled. Alternatively pass the config inline:')
    console.error('[IPP]             CONFIG=\'{"ipp":{"upload":{"enabled":true}}}\'')
    console.error('')
  }

  applyMigrations(config)
  /*
    [FORK] Report settings that parsed fine but are in a place nothing reads -
    run AFTER the migrations so keys a shim has already claimed and announced
    are not also reported here. See diagnostics.ts.
  */
  reportConfigProblems(config, rawText ?? undefined)
  currentConfig = config
  return config
}

/**
 * Return the most recently loaded config, or an empty object if
 * `loadConfig()` hasn't been called yet. Used by `getConfigOption`.
 */
export function getCurrentConfig (): Config {
  return currentConfig
}
