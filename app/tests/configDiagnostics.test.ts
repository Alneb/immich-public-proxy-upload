import { describe, it, expect } from 'vitest'
import { detectConfigProblems, ConfigProblem } from '../src/config/diagnostics'
import { applyMigrations } from '../src/config/migrations'

/*
  These tests are written against the shape of a REAL deployment's config (see
  the "regression" block at the bottom), where `showMetadata` and `gallery` sat
  as siblings of `ipp` and were therefore ignored in full, and where
  `customInvalidResponse` appeared twice in one object.

  `detectConfigProblems` is pure, so everything here asserts on its return
  value rather than on console output. The message text itself is part of the
  contract - it is the entire product of this module - so a few assertions
  check that the warning actually names the key and the fix.
*/

const kinds = (problems: ConfigProblem[]) => problems.map(p => p.kind)
const keys = (problems: ConfigProblem[]) =>
  problems.map(p => ('key' in p ? p.key : null)).filter(Boolean)
const text = (problems: ConfigProblem[]) => problems.flatMap(p => p.lines).join('\n')

describe('top-level key placement', () => {
  it('accepts a correctly nested config with no complaints', () => {
    const config = {
      ipp: {
        upload: { enabled: true },
        showMetadata: { exif: { fileName: true } },
        gallery: { groupByDate: 'day' }
      }
    }
    expect(detectConfigProblems(config)).toEqual([])
  })

  it('accepts the legacy top-level lightGallery section, which a shim owns', () => {
    // migrations.ts maps it to ipp.lightbox and prints its own deprecation
    // notice; reporting it again here would be a second, contradictory voice.
    const config = { ipp: { upload: { enabled: true } }, lightGallery: { controls: true } }
    expect(detectConfigProblems(config)).toEqual([])
  })

  it('reports an ipp setting that was placed at the top level', () => {
    const config = {
      ipp: { upload: { enabled: true } },
      showMetadata: { exif: { fileName: true } }
    }
    const problems = detectConfigProblems(config)
    expect(kinds(problems)).toEqual(['misplaced-top-level-key'])
    expect(keys(problems)).toEqual(['showMetadata'])
    // The operator needs to be told it is being ignored AND where it goes.
    expect(text(problems)).toContain('IGNORED')
    expect(text(problems)).toContain('ipp.showMetadata')
  })

  it('reports every misplaced key, not just the first', () => {
    const config = {
      ipp: { upload: { enabled: true } },
      showMetadata: {},
      gallery: {},
      upload: {}
    }
    expect(keys(detectConfigProblems(config)).sort()).toEqual(['gallery', 'showMetadata', 'upload'])
  })

  it('reports a top-level key it does not recognise at all', () => {
    // The rule is "the top level is `ipp`", not "the top level is anything not
    // on a list" - so a key absent from the hint list is still reported. This
    // is what makes the check survive settings that do not exist yet.
    const config = { ipp: { upload: { enabled: true } }, somethingBrandNew: { a: 1 } }
    const problems = detectConfigProblems(config)
    expect(kinds(problems)).toEqual(['unknown-top-level-key'])
    expect(text(problems)).toContain('ipp.somethingBrandNew')
  })

  it('reports a config whose settings are all outside ipp', () => {
    const config = { showMetadata: { exif: { fileName: true } } }
    expect(kinds(detectConfigProblems(config)).sort())
      .toEqual(['misplaced-top-level-key', 'no-ipp-section'])
  })

  it('stays silent on a completely empty config, which is a valid "all defaults"', () => {
    expect(detectConfigProblems({})).toEqual([])
  })

  it('treats the empty ipp object that applyMigrations seeds as absent', () => {
    // applyMigrations creates `ipp: {}` on its way through even for a config
    // that had none, so the check must look at contents, not presence.
    const config: Record<string, unknown> = { showMetadata: {} }
    applyMigrations(config)
    expect(kinds(detectConfigProblems(config))).toContain('no-ipp-section')
  })
})

describe('duplicate key detection', () => {
  const dupes = (raw: string) =>
    detectConfigProblems(JSON.parse(raw), raw).filter(p => p.kind === 'duplicate-key')

  it('finds a key repeated in the same object and names its path', () => {
    const raw = '{"ipp":{"customInvalidResponse":null,"trustProxy":1,"customInvalidResponse":404}}'
    const problems = dupes(raw)
    expect(problems).toHaveLength(1)
    const [problem] = problems
    expect(problem.kind).toBe('duplicate-key')
    if (problem.kind !== 'duplicate-key') throw new Error('unreachable')
    expect(problem.key).toBe('customInvalidResponse')
    expect(problem.path).toBe('ipp')
    expect(problem.lines.join('\n')).toContain('LAST value')
  })

  it('finds a duplicate at the top level and says so', () => {
    const problems = dupes('{"ipp":{"a":1},"ipp":{"b":2}}')
    expect(problems).toHaveLength(1)
    expect(problems[0].lines.join('\n')).toContain('the top level')
  })

  it('does not confuse the same key name in two different objects', () => {
    expect(dupes('{"ipp":{"gallery":{"showTitle":true},"lightbox":{"showTitle":true}}}')).toEqual([])
  })

  it('does not treat repeated string VALUES as keys', () => {
    expect(dupes('{"ipp":{"a":"x","b":"x","c":"a"}}')).toEqual([])
  })

  it('handles arrays, including arrays of objects with the same keys', () => {
    const raw = '{"ipp":{"upload":{"allowedExtensions":["jpg","jpg"],"list":[{"k":1},{"k":2}]}}}'
    expect(dupes(raw)).toEqual([])
  })

  it('sees through escaped characters in keys and values', () => {
    // A brace or a quote inside a string must not be read as structure.
    const raw = '{"ipp":{"a":"}{\\"","a":2}}'
    const problems = dupes(raw)
    expect(problems).toHaveLength(1)
    if (problems[0].kind !== 'duplicate-key') throw new Error('unreachable')
    expect(problems[0].key).toBe('a')
  })

  it('treats a \\u-escaped key as equal to its plain twin', () => {
    const raw = '{"ipp":{"ab":1,"\\u0061b":2}}'
    expect(dupes(raw)).toHaveLength(1)
  })

  it('reports nothing when no raw text is supplied', () => {
    expect(detectConfigProblems({ ipp: { a: 1 } })).toEqual([])
  })

  it('stays silent rather than guessing when the text is not the JSON we parsed', () => {
    // Conservative by design: a false duplicate warning on a correct config
    // would undermine the one thing this module sells, which is trust.
    const dupesOf = (raw: string) =>
      detectConfigProblems({ ipp: { a: 1 } }, raw).filter(p => p.kind === 'duplicate-key')
    expect(dupesOf('{"ipp":{"a":1,"a":2}')).toEqual([]) // never closed
    expect(dupesOf('{"ipp":{"a":1,"a":2}}}')).toEqual([]) // one close too many
    expect(dupesOf('{"ipp":["a":1,"a":2}}')).toEqual([]) // mismatched bracket
  })
})

describe('regression: the live deployment config that motivated this', () => {
  /*
    Pasted from the user's docker-compose CONFIG. Two independent faults that
    together made three configured features look like missing ones:
      - showMetadata / gallery / lightGallery are siblings of ipp
        (lightGallery is legitimately handled by a shim; the other two are not)
      - customInvalidResponse is written twice inside ipp
  */
  const raw = `{
    "ipp": {
      "singleImageGallery": false,
      "downloadOriginalPhoto": true,
      "showGalleryTitle": true,
      "allowDownloadAll": 1,
      "showHomePage": false,
      "customInvalidResponse": null,
      "trustProxy": 1,
      "upload": { "enabled": true },
      "customInvalidResponse": 404
    },
    "showMetadata": {
      "description": { "caption": true, "sidebar": true },
      "exif": { "dateTimeOriginal": true, "fileName": true },
      "location": { "city": true, "gps": true }
    },
    "gallery": { "groupByDate": "day" },
    "lightGallery": { "controls": true, "download": true, "mobileSettings": { "controls": false } }
  }`

  it('names both misplaced blocks and the duplicated key, and nothing else', () => {
    const config = JSON.parse(raw)
    applyMigrations(config)
    const problems = detectConfigProblems(config, raw)

    expect(kinds(problems).sort()).toEqual([
      'duplicate-key', 'misplaced-top-level-key', 'misplaced-top-level-key'
    ])
    expect(keys(problems).sort()).toEqual(['customInvalidResponse', 'gallery', 'showMetadata'])
  })

  it('does not fire once the config is corrected', () => {
    const fixed = {
      ipp: {
        showHomePage: false,
        customInvalidResponse: 404,
        trustProxy: 1,
        maxDownloadQuality: 'original',
        allowDownload: 1,
        upload: { enabled: true },
        gallery: { singleImage: false, showTitle: true, groupByDate: 'day' },
        lightbox: { showArrows: true, showDownload: true, mobileArrows: false },
        showMetadata: {
          description: { caption: true, sidebar: true },
          exif: { dateTimeOriginal: true, fileName: true },
          location: { city: true, gps: true }
        }
      }
    }
    const fixedRaw = JSON.stringify(fixed)
    applyMigrations(fixed)
    expect(detectConfigProblems(fixed, fixedRaw)).toEqual([])
  })
})
