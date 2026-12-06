#!/usr/bin/env bash
#
# Build the LATEST upstream immich-public-proxy with this fork applied on top.
#
# This is the "does our fork still apply?" path. It clones upstream fresh,
# applies overlay/patch.mjs, builds, and runs the suite. It fails loudly and
# specifically when an upstream change has moved something the fork depends on
# - which is the whole point: you want to find that out here, deliberately,
# not during an emergency deploy.
#
#   ./build-upstream.sh                      -> latest upstream release tag
#   ./build-upstream.sh main                 -> upstream tip
#   ./build-upstream.sh v3.3.1 ipp:test      -> a specific tag, custom image tag
#
# Run it nightly in CI and it becomes an early-warning system for upstream
# changes that break the fork.
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

REF="${1:-}"
TAG="${2:-immich-public-proxy-upload:upstream}"
ENGINE="${CONTAINER_ENGINE:-docker}"
UPSTREAM_REPO="${IPP_REPO:-https://github.com/alangrainger/immich-public-proxy.git}"

# This script - unlike build.sh - genuinely needs a host toolchain: it clones
# upstream with git, runs the patcher under node, and typechecks and tests the
# patched tree before building. Check for all of it UP FRONT, so a missing tool
# is a clear message rather than a failure partway through a clone.
#
# build.sh needs nothing but a container engine. Keep it that way.
missing=""
for tool in git node npm; do
  command -v "$tool" >/dev/null 2>&1 || missing="$missing $tool"
done
if [ -n "$missing" ]; then
  echo "error: build-upstream.sh needs a host toolchain, and these are missing:$missing" >&2
  echo "" >&2
  echo "This is the upstream-tracking path: it clones upstream, applies the fork" >&2
  echo "with overlay/patch.mjs, then typechecks and tests the result. All of that" >&2
  echo "runs on the host." >&2
  echo "" >&2
  echo "Two options:" >&2
  echo "  1. Do the same thing entirely in a container, no host toolchain needed:" >&2
  echo "       ${ENGINE} build -f Dockerfile.upstream --build-arg IPP_REF=main -t ipp:upstream ." >&2
  echo "  2. Just build the fork as it stands - this needs only ${ENGINE}:" >&2
  echo "       ./build.sh" >&2
  exit 1
fi

WORK="$(mktemp -d)"
# Clean up the checkout however we exit, including on a failed patch.
trap 'rm -rf "$WORK"' EXIT

echo "==> Resolving upstream"
if [ -z "$REF" ]; then
  # Latest SemVer release tag, not merely the most recent tag: upstream tags
  # only releases as v*, and sorting by version avoids picking up a stray tag.
  REF="$(git ls-remote --tags --refs "$UPSTREAM_REPO" 'v*' \
        | awk -F/ '{print $NF}' \
        | sort -V \
        | tail -1)"
  if [ -z "$REF" ]; then
    echo "error: could not determine the latest upstream tag" >&2
    exit 1
  fi
  echo "    latest release : $REF"
else
  echo "    requested ref  : $REF"
fi

echo ""
echo "==> Cloning upstream"
# Full history: `git apply --3way` needs the fork's base commit blobs to merge
# against, and a shallow clone will not have them.
git clone --quiet "$UPSTREAM_REPO" "$WORK/upstream"
git -C "$WORK/upstream" checkout --quiet "$REF"
UPSTREAM_SHA="$(git -C "$WORK/upstream" rev-parse --short HEAD)"
echo "    upstream at    : $UPSTREAM_SHA ($REF)"

# The fork's base commit must exist in the upstream clone, or the 3-way merge
# has no common ancestor to work from. Fetch it explicitly rather than assuming.
BASE="$(sed -n 's/.*"baseCommit"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' overlay/manifest.json | head -1)"
if ! git -C "$WORK/upstream" cat-file -e "${BASE}^{commit}" 2>/dev/null; then
  echo "    fetching fork base commit $BASE into the clone"
  git -C "$WORK/upstream" fetch --quiet "$ROOT" "$BASE" || {
    echo "error: upstream clone has no commit $BASE and it could not be fetched." >&2
    echo "       The fork's base is not an ancestor of this upstream ref." >&2
    exit 1
  }
fi

# Going BACKWARDS to a release older than the fork's base is a different
# situation from upstream having moved on, and produces the same error for a
# completely different reason. Say so, rather than letting the maintainer hunt
# for an upstream change that never happened.
if git -C "$WORK/upstream" merge-base --is-ancestor "$REF" "$BASE" 2>/dev/null; then
  echo ""
  echo "    WARNING: $REF is OLDER than the fork's base commit ($BASE)."
  echo "             The fork is developed against newer upstream code, so edits"
  echo "             may fail to apply for that reason alone. Building against an"
  echo "             older release is not a supported direction."
fi

echo ""
echo "==> Applying the fork"
# patch.mjs exits non-zero when a REQUIRED edit no longer applies. `set -e`
# turns that into a build failure, which is exactly what we want: no image is
# produced from a half-applied fork.
node "$ROOT/overlay/patch.mjs" "$WORK/upstream"

echo ""
echo "==> Installing and testing the patched tree"
# `npm install`, not `npm ci`: the patch adds busboy to package.json, so the
# lockfile it arrives with is by definition out of date.
( cd "$WORK/upstream/app" && npm install --silent )
( cd "$WORK/upstream/app" && npx tsc --noEmit )
( cd "$WORK/upstream/app" && npx tsc --noEmit -p tsconfig.client.json )
( cd "$WORK/upstream/app" && npx vitest run )

VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$WORK/upstream/app/package.json" | head -1)"

echo ""
echo "==> docker build"
cp Dockerfile.fork "$WORK/upstream/Dockerfile.fork"
"$ENGINE" build \
  --file "$WORK/upstream/Dockerfile.fork" \
  --build-arg "PACKAGE_VERSION=${VERSION}-fork" \
  --tag "$TAG" \
  "$WORK/upstream"

echo ""
echo "==> Built $TAG"
echo "    from upstream  : $REF ($UPSTREAM_SHA)"
echo "    fork base      : $BASE"
echo ""
echo "The fork applies cleanly to this upstream ref. If you intend to move to"
echo "it permanently, merge it into the fork as well:"
echo "    git fetch upstream && git merge $REF"
echo "    # then update baseCommit in overlay/manifest.json"
