/*
  [FORK] Startup diagnostics for the *shape* of the loaded config.

  `loader.ts` already shouts when the config cannot be READ at all. This file
  covers the failure one step further in: the file parsed fine, the app started
  fine, and a whole block of it is being ignored because it sits somewhere
  nothing reads from.

  The case that motivated it, from a real deployment:

      {
        "ipp": { "upload": { "enabled": true } },
        "showMetadata": { "exif": { "fileName": true } },
        "gallery":      { "groupByDate": "day" }
      }

  `showMetadata` and `gallery` are siblings of `ipp`, not children of it. Every
  read in this codebase goes through `getConfigOption('ipp....')` - grep the
  source and there is not one path that starts anywhere else - so both blocks
  resolve to `undefined` and fall back to defaults. No error, no warning, and a
  user reasonably concludes the metadata sidebar and date grouping are missing
  features rather than misplaced settings.

  Two problem classes are detected:

    1. MISPLACED / UNKNOWN TOP-LEVEL KEYS. The rule is exact, not heuristic:
       the only top-level keys this app reads are `ipp` and the legacy
       `lightGallery` section (which `migrations.ts` folds into `ipp.lightbox`).
       Anything else at the top level is dead weight, whatever it is called.

    2. DUPLICATE KEYS in the raw JSON text. `JSON.parse` accepts them silently
       and the LAST one wins, so a config can contain a setting that visibly
       says one thing and behaves as another. The same live deployment had
       `"customInvalidResponse"` twice in one object with different values.

  Both are reported, never corrected. Guessing what a misplaced block was meant
  to mean would be a worse failure than naming it.
*/

import { log } from '../utils/log'

/**
 * The only keys the app reads at the top level of the config.
 *
 * `ipp` is the real namespace. `lightGallery` is the 1.x section that
 * `migrations.ts` still maps forward - it prints its own deprecation notice,
 * so it must not also be reported as junk here.
 *
 * Adding a new top-level section means adding it here, otherwise it will be
 * reported as misplaced the first time someone uses it.
 */
const RECOGNISED_TOP_LEVEL = new Set(['ipp', 'lightGallery'])

/**
 * Section names that live under `ipp`. HINT ONLY - this list exists purely to
 * upgrade the message from "nothing reads this" to "this is a real setting in
 * the wrong place, move it". Detection does not depend on it: a key absent
 * from this list is still reported, because the rule is "top level is `ipp`",
 * not "top level is anything not on a list".
 *
 * It is therefore safe for this list to drift slightly behind the code; the
 * worst outcome is a slightly vaguer warning for a brand-new setting.
 */
const KNOWN_IPP_KEYS = new Set([
  'allowDownload', 'allowSlugLinks', 'customInvalidResponse', 'downloadedFilename',
  'gallery', 'lightbox', 'maxDownloadQuality', 'maxZoomQuality', 'motionPhotos',
  'responseHeaders', 'secureCookies', 'securityHeaders', 'showHomePage',
  'showMetadata', 'trustProxy', 'upload'
])

/**
 * A single detected problem. Every variant carries its own `lines` - the
 * human-readable explanation - as a mandatory field, so a new problem kind
 * cannot be added without saying what it means to the operator. The reporter
 * just prints `lines`; it has no per-kind knowledge to keep in sync.
 */
export type ConfigProblem =
  | { kind: 'misplaced-top-level-key', key: string, lines: string[] }
  | { kind: 'unknown-top-level-key', key: string, lines: string[] }
  | { kind: 'no-ipp-section', lines: string[] }
  | { kind: 'duplicate-key', path: string, key: string, lines: string[] }

/**
 * Inspect a parsed config (and, when available, the raw JSON text it came
 * from) and return everything wrong with its shape. Pure: no logging, no
 * mutation, so it can be tested directly.
 *
 * Call AFTER `applyMigrations`, so that keys a shim has already consumed and
 * announced are not reported a second time in a different voice.
 *
 * @param config the parsed, migrated config object
 * @param rawText the exact text that was parsed, if it is still to hand.
 *                Omit it to skip duplicate-key detection.
 */
export function detectConfigProblems (config: Record<string, unknown>, rawText?: string): ConfigProblem[] {
  const problems: ConfigProblem[] = []

  for (const key of Object.keys(config)) {
    if (RECOGNISED_TOP_LEVEL.has(key)) continue

    if (KNOWN_IPP_KEYS.has(key)) {
      problems.push({
        kind: 'misplaced-top-level-key',
        key,
        lines: [
          `"${key}" is at the TOP LEVEL of your config, but it is an \`ipp\` setting.`,
          `  Everything inside it is being IGNORED - the app only ever reads \`ipp.${key}.*\`.`,
          '  Fix: move the whole block inside the "ipp" object, i.e.',
          `      { "ipp": { ..., "${key}": { ... } } }`,
          `  instead of  { "ipp": { ... }, "${key}": { ... } }.`
        ]
      })
      continue
    }

    problems.push({
      kind: 'unknown-top-level-key',
      key,
      lines: [
        `"${key}" is at the top level of your config and nothing reads it.`,
        '  Every setting this app understands lives under "ipp". If this is a real',
        `  setting, it belongs at \`ipp.${key}\`; otherwise it is a typo or a leftover`,
        '  from another tool, and it is having no effect either way.'
      ]
    })
  }

  // A config with no `ipp` at all is almost always a nesting mistake rather
  // than a deliberate "use every default", and it is worth naming as such.
  // `applyMigrations` seeds an empty `ipp` on its way through, so an empty
  // object here counts as absent too.
  const ipp = config.ipp
  const ippIsEmpty = !ipp || typeof ipp !== 'object' || Object.keys(ipp as object).length === 0
  if (ippIsEmpty && Object.keys(config).length > 0) {
    problems.push({
      kind: 'no-ipp-section',
      lines: [
        'Your config has no settings under "ipp", so EVERY option is on its',
        '  built-in default. If you meant to configure something, check that it is',
        '  nested inside the "ipp" object.'
      ]
    })
  }

  if (rawText !== undefined) problems.push(...detectDuplicateKeys(rawText))

  return problems
}

/**
 * Report config-shape problems at startup. Warnings only - a misplaced key is
 * not fatal, and refusing to boot over one would take down a working install
 * for a setting that was already having no effect.
 */
export function reportConfigProblems (config: Record<string, unknown>, rawText?: string): void {
  for (const problem of detectConfigProblems(config, rawText)) {
    const [first, ...rest] = problem.lines
    log.warn('[IPP] ' + first)
    for (const line of rest) log.warn('[IPP] ' + line)
  }
}

/*
  ---------------------------------------------------------------------------
  Duplicate-key detection
  ---------------------------------------------------------------------------

  This has to work on the raw text: by the time `JSON.parse` has returned, the
  duplicate is gone and only the last value survives. So walk the text with a
  minimal scanner that understands just enough JSON to know which strings are
  in key position and which object they belong to.

  It is deliberately conservative. Anything it does not understand makes it
  stop and report nothing, because a false "you have a duplicate key" warning
  on a correct config is worse than staying quiet - the whole point of this
  file is that operators can trust what it says.
*/

interface ObjectFrame {
  kind: 'object'
  path: string
  seen: Set<string>
  expectKey: boolean
  /** Key currently being assigned, so a nested container inherits the path. */
  pendingKey: string | null
}

interface ArrayFrame {
  kind: 'array'
  path: string
}

type Frame = ObjectFrame | ArrayFrame

function detectDuplicateKeys (rawText: string): ConfigProblem[] {
  const problems: ConfigProblem[] = []
  const stack: Frame[] = []
  let i = 0

  // Path of the container we are about to descend into: the key that the
  // upcoming `{`/`[` is the value of, or '' at the document root.
  const childPath = (): string => {
    const top = stack[stack.length - 1]
    if (!top) return ''
    if (top.kind === 'array') return top.path
    return top.pendingKey === null ? top.path : joinPath(top.path, top.pendingKey)
  }

  while (i < rawText.length) {
    const c = rawText[i]

    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue }

    if (c === '{') {
      stack.push({ kind: 'object', path: childPath(), seen: new Set(), expectKey: true, pendingKey: null })
      i++
      continue
    }

    if (c === '[') {
      stack.push({ kind: 'array', path: childPath() })
      i++
      continue
    }

    if (c === '}' || c === ']') {
      // An unbalanced close means our model of the text is wrong; bail out
      // rather than report from a scanner that has lost its place.
      const top = stack.pop()
      if (!top) return []
      if ((c === '}') !== (top.kind === 'object')) return []
      i++
      continue
    }

    if (c === ':') {
      const top = stack[stack.length - 1]
      if (top?.kind === 'object') top.expectKey = false
      i++
      continue
    }

    if (c === ',') {
      const top = stack[stack.length - 1]
      if (top?.kind === 'object') {
        top.expectKey = true
        top.pendingKey = null
      }
      i++
      continue
    }

    if (c === '"') {
      const parsed = readJsonString(rawText, i)
      if (!parsed) return []
      const top = stack[stack.length - 1]
      if (top?.kind === 'object' && top.expectKey) {
        if (top.seen.has(parsed.value)) {
          problems.push(duplicateKeyProblem(top.path, parsed.value))
        }
        top.seen.add(parsed.value)
        top.pendingKey = parsed.value
      }
      i = parsed.end
      continue
    }

    // Any other token is a scalar value (number, true, false, null). We do not
    // need its value, only to step past it without mistaking its characters
    // for structure.
    i++
  }

  // Trailing unclosed containers mean the text was not the JSON we thought.
  return stack.length === 0 ? problems : []
}

function duplicateKeyProblem (path: string, key: string): ConfigProblem {
  const where = path ? `"${path}"` : 'the top level'
  return {
    kind: 'duplicate-key',
    path,
    key,
    lines: [
      `"${key}" appears more than once inside ${where} in your config.`,
      '  JSON allows this and silently keeps the LAST value, so the earlier one is',
      '  dead text that still reads as if it were in effect. Delete whichever copy',
      '  you did not mean.'
    ]
  }
}

function joinPath (parent: string, key: string): string {
  return parent ? parent + '.' + key : key
}

/**
 * Read the JSON string literal starting at `start` (which must be the opening
 * quote). Returns the decoded value and the index just past the closing quote,
 * or null if the literal is malformed or uses an escape we do not decode.
 *
 * Only the escapes JSON defines are handled, and `\uXXXX` is decoded properly
 * so that an escaped key still compares equal to its unescaped twin.
 */
function readJsonString (text: string, start: number): { value: string, end: number } | null {
  let out = ''
  let i = start + 1
  while (i < text.length) {
    const c = text[i]
    if (c === '"') return { value: out, end: i + 1 }
    if (c !== '\\') { out += c; i++; continue }

    const esc = text[i + 1]
    if (esc === 'u') {
      const hex = text.slice(i + 2, i + 6)
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null
      out += String.fromCharCode(parseInt(hex, 16))
      i += 6
      continue
    }
    const simple: Record<string, string> = {
      '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t'
    }
    if (esc === undefined || !(esc in simple)) return null
    out += simple[esc]
    i += 2
  }
  return null
}
