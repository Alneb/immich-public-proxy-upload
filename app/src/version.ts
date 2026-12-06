import { readFileSync, readdirSync, statSync } from 'fs'
import { join, resolve } from 'path'
import { createHash } from 'crypto'

/**
 * Resolve the running application version. Prefers the APP_VERSION env var
 * baked in at Docker build time (see Dockerfile); falls back to package.json
 * for local dev (`npm run dev`), and finally to 'dev' if neither is readable.
 */
function resolveVersion (): string {
  if (process.env.APP_VERSION) return process.env.APP_VERSION
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8'))
    return pkg.version || 'dev'
  } catch {
    return 'dev'
  }
}

export const APP_VERSION = resolveVersion()

/*
  [FORK] The static asset root, as an absolute path.

  Upstream passes the relative string `'public'` to `express.static()`, which
  Express resolves against `process.cwd()` - so the served tree depends on the
  directory the process happened to start in. Both the Dockerfile
  (`WORKDIR /app`, `node dist/index.js`) and `npm run dev` happen to start in
  `app/`, so it works; nothing enforces it.

  It matters more here because the fingerprint below must hash EXACTLY the tree
  that gets served. Two independent derivations of "where public/ is" would be
  two things to keep in sync, and a drift between them means the cache-busting
  segment stops tracking the bytes it claims to describe. One exported constant,
  used by both, makes that impossible.
*/
export const PUBLIC_DIR = resolve(__dirname, '..', 'public')

/*
  [FORK] Fingerprint of a directory tree: path, size and mtime of every file
  below `root`, in a stable (sorted) order.

  Deliberately NOT a content hash. The property needed is "changes whenever a
  build writes a file", and size+mtime has it for a fraction of the IO - the
  walk never opens a file. The inverse property (identical bytes always produce
  an identical fingerprint) is not needed: a redundant fingerprint change only
  costs one cache miss.

  Throws if `root` is unreadable - the caller decides what that means.
*/
export function fingerprintDirectory (root: string): string {
  const hash = createHash('sha1')
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      const stats = statSync(full)
      hash.update(full + ':' + stats.size + ':' + stats.mtimeMs + '\n')
    }
  }
  walk(root)
  return hash.digest('hex').slice(0, 8)
}

/*
  [FORK] Cache-busting segment for static asset URLs.

  THE BUG THIS FIXES. Static assets are served with
  `Cache-Control: public, max-age=31536000, immutable`, and the cache key is
  this segment. Upstream set it to the package version alone - which does not
  change when someone edits `style.css` or a client `.ts`. So a rebuild
  republished different bytes at the SAME immutable URL, and every browser that
  had seen the old ones was entitled to keep them for a year and never ask
  again.

  Observed exactly that on a live deployment: after a rebuild the password page
  rendered unstyled, the select button did nothing and the timeline never
  appeared - three separate-looking bugs that were one stale `style.css` and one
  stale `init.js`. `curl` showed the server returning the NEW files perfectly;
  the browser simply never requested them.

  So the segment now includes a fingerprint of the served tree. `immutable` is
  only honest if the URL changes whenever the bytes do.

  Any failure falls back to the bare version, which is upstream's behaviour - a
  stale-cache risk is not worth refusing to boot over.
*/
function resolveAssetVersion (): string {
  try {
    return encodeURIComponent(APP_VERSION + '-' + fingerprintDirectory(PUBLIC_DIR))
  } catch {
    // No readable public/ (unusual, but never a reason not to start).
    return encodeURIComponent(APP_VERSION)
  }
}

/**
 * URL-safe cache-busting segment for static asset paths. Changes whenever any
 * file under `public/` changes, so the `immutable` cache header is truthful.
 */
export const ASSET_VERSION = resolveAssetVersion()
