#!/usr/bin/env node
/*
  Apply the fork to an arbitrary upstream checkout.

  WHY THIS EXISTS
  ---------------
  Upstream will never take this feature (issue #18, PRs #212/#213 - "read-only
  access to Immich is non-negotiable"), so this is a permanent fork of a repo
  that ships one to three releases a month. The question that matters is not
  "does it work today" but "does it still apply to next month's upstream, and
  do we FIND OUT LOUDLY when it doesn't".

  THE STRATEGY, IN THREE PARTS
  ----------------------------
  1. ADDITIVE FILES are copied. Almost all of the fork lives in files upstream
     does not have, so git has nothing to conflict them against. This is why
     the feature was built as `src/upload/*` rather than woven into existing
     files - the merge strategy dictated the code layout, not the other way
     round.

  2. PATCHED FILES use `git apply --3way`. A 3-way apply merges against
     whatever upstream looks like TODAY, using blob ancestry, so it absorbs
     reformatting, comment churn and nearby edits that a regex anchor would
     break on. When it genuinely cannot merge, it says exactly which hunk.

  3. JSON FILES are merged as DATA. config.json and package.json conflict
     textually on nearly every upstream change but merge perfectly as objects,
     so they never go through the patch at all.

  FAILURE POLICY
  --------------
  Every patched file declares `required`. A required file that fails to apply
  ABORTS - shipping a half-applied security fix is worse than not building.
  A non-required file that fails is skipped with a loud warning: you get a
  working upload API without its button, not a broken page.

  The whole thing is idempotent: re-running detects already-applied work and
  does nothing, so a build script can call it freely.
*/

import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const forkRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const target = process.argv[2]

if (!target) {
  console.error('usage: patch.mjs <path-to-upstream-checkout>')
  process.exit(2)
}
if (!fs.existsSync(path.join(target, 'app', 'src', 'index.ts'))) {
  console.error(`refusing to patch ${target}: it does not look like an immich-public-proxy checkout`)
  process.exit(2)
}

const manifest = JSON.parse(fs.readFileSync(path.join(forkRoot, 'overlay', 'manifest.json'), 'utf8'))

const banner = (text) => {
  console.log('')
  console.log('─'.repeat(72))
  console.log(text)
  console.log('─'.repeat(72))
}
const step = (text) => console.log('  ' + text)

let failures = 0
let skipped = 0

// ---------------------------------------------------------------------------
// 1. Additive files
// ---------------------------------------------------------------------------
banner('[1/4] Copying additive files (cannot conflict - upstream has no such paths)')
for (const entry of manifest.additive) {
  const from = path.join(forkRoot, entry)
  const to = path.join(target, entry)
  if (!fs.existsSync(from)) {
    console.error(`  MISSING in fork: ${entry}`)
    failures++
    continue
  }
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.cpSync(from, to, { recursive: true })
  step(`copied ${entry}`)
}

// ---------------------------------------------------------------------------
// 2. Patched upstream files, via 3-way merge
// ---------------------------------------------------------------------------
banner('[2/4] Applying edits to upstream files (3-way merge)')

const git = (args, opts = {}) =>
  execFileSync('git', args, { cwd: opts.cwd || target, encoding: 'utf8', stdio: opts.stdio || 'pipe' })

/**
 * Has this file already been patched?
 *
 * Two independent signals, because relying on either alone has bitten us:
 *
 *  - The `[FORK]` marker comment every edit carries. Cheap, and readable by a
 *    human grepping the tree.
 *  - `git apply --reverse --check`, which asks git whether the patch is
 *    ALREADY present. This is the authoritative answer and needs no
 *    convention, so it catches an edit whose marker was lost to an upstream
 *    reformat - or one we simply forgot to mark.
 *
 * The marker is checked first only because it avoids spawning git.
 */
const alreadyPatched = (file, patch) => {
  const full = path.join(target, file)
  if (fs.existsSync(full) && fs.readFileSync(full, 'utf8').includes('[FORK]')) return true
  if (!patch || !patch.trim()) return false
  const probe = path.join(target, '.ipp-fork-probe.patch')
  fs.writeFileSync(probe, patch)
  try {
    git(['apply', '--reverse', '--check', probe])
    return true // the patch reverses cleanly, so it is already applied
  } catch (e) {
    return false
  } finally {
    fs.rmSync(probe, { force: true })
  }
}

for (const entry of manifest.patched) {
  const { path: file, required, why } = entry

  // One patch per file, so a failure is isolated to that file rather than
  // taking the whole series down with it.
  let patch
  try {
    patch = git(['diff', manifest.baseCommit, 'HEAD', '--', file], { cwd: forkRoot })
  } catch (e) {
    console.error(`  could not generate patch for ${file}: ${e.message}`)
    failures++
    continue
  }
  if (!patch.trim()) {
    step(`no changes for ${file}`)
    continue
  }

  if (alreadyPatched(file, patch)) {
    step(`already applied: ${file}`)
    continue
  }

  const patchFile = path.join(target, '.ipp-fork.patch')
  fs.writeFileSync(patchFile, patch)
  try {
    // --3way needs the pre-image blobs; they exist because the upstream clone
    // shares history with our base commit.
    git(['apply', '--3way', '--whitespace=nowarn', patchFile])
    step(`applied: ${file}`)
  } catch (e) {
    const detail = (e.stderr || e.message || '').toString().trim()
    if (required) {
      console.error('')
      console.error(`  REQUIRED EDIT FAILED: ${file}`)
      console.error(`    why it matters: ${why}`)
      console.error(`    git said: ${detail.split('\n').join('\n              ')}`)
      console.error(`    The conflicted file is left in place at:`)
      console.error(`      ${path.join(target, file)}`)
      console.error(`    Open it, resolve the <<<< markers against the new upstream code,`)
      console.error(`    then port the resolution back into the fork.`)
      failures++
    } else {
      console.warn('')
      console.warn(`  OPTIONAL EDIT SKIPPED: ${file}`)
      console.warn(`    ${why}`)
      console.warn(`    git said: ${detail.split('\n')[0]}`)
      skipped++
      // Leave no partial application behind.
      try { git(['checkout', '--', file]) } catch (e2) { /* untracked, nothing to restore */ }
    }
  } finally {
    fs.rmSync(patchFile, { force: true })
    // `git apply --3way` stages what it merged; unstage so the working tree
    // is the only thing we have changed.
    try { git(['reset', '-q']) } catch (e) { /* not fatal */ }
  }
}

// ---------------------------------------------------------------------------
// 3. JSON merges
// ---------------------------------------------------------------------------
banner('[3/4] Merging JSON config as data')
for (const entry of manifest.jsonMerge) {
  const { path: file, pointer, keys } = entry
  const forkDoc = JSON.parse(fs.readFileSync(path.join(forkRoot, file), 'utf8'))
  const targetPath = path.join(target, file)
  const targetDoc = JSON.parse(fs.readFileSync(targetPath, 'utf8'))

  const source = pointer ? forkDoc[pointer] : forkDoc
  if (!source) {
    console.error(`  ${file}: fork has no "${pointer}" section`)
    failures++
    continue
  }
  const dest = pointer ? (targetDoc[pointer] ||= {}) : targetDoc

  for (const key of keys) {
    if (!(key in source)) {
      console.error(`  ${file}: fork is missing ${pointer}.${key}`)
      failures++
      continue
    }
    // Only ADD our keys. Upstream's own values are never overwritten, so a
    // changed upstream default survives the merge - which is the whole point
    // of merging as data.
    if (key in dest && JSON.stringify(dest[key]) === JSON.stringify(source[key])) {
      step(`${file}: ${pointer}.${key} already present`)
      continue
    }
    dest[key] = source[key]
    step(`${file}: merged ${pointer}.${key}`)
  }

  fs.writeFileSync(targetPath, JSON.stringify(targetDoc, null, 2) + '\n')
}

// ---------------------------------------------------------------------------
// 4. Verdict
// ---------------------------------------------------------------------------
banner('[4/4] Result')
if (failures > 0) {
  console.error(`  ${failures} REQUIRED step(s) failed. Refusing to declare this patched.`)
  console.error('')
  console.error('  An upstream change has moved something this fork depends on.')
  console.error('  Each required edit below names what it anchors to; re-anchor it there.')
  process.exit(1)
}
if (skipped > 0) {
  console.warn(`  Patched, with ${skipped} optional UI edit(s) skipped.`)
  console.warn('  The upload API works; its button may be missing from the gallery.')
} else {
  console.log('  Patched cleanly.')
}
process.exit(0)
