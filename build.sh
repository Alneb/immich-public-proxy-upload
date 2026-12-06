#!/usr/bin/env bash
#
# Build the fork image from THIS repository, exactly as it stands.
#
# This is the production path: deterministic, and what you tested is what you
# ship. For "does the fork still apply to today's upstream?", use
# build-upstream.sh instead.
#
#   ./build.sh                     -> immich-public-proxy-upload:local
#   ./build.sh myregistry/ipp:1.2  -> that tag
#
set -euo pipefail

# Resolve the repo root from this script's own location, so it runs from
# anywhere rather than only from the directory it happens to live in.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

TAG="${1:-immich-public-proxy-upload:local}"
ENGINE="${CONTAINER_ENGINE:-docker}"

if ! command -v "$ENGINE" >/dev/null 2>&1; then
  echo "error: '$ENGINE' not found. Set CONTAINER_ENGINE=podman if you use podman." >&2
  exit 1
fi

# Read the version with sed rather than `node -p`.
#
# The entire point of a containerised build is that the HOST needs nothing but
# a container engine - requiring a Node toolchain just to read a string out of
# a JSON file defeats that, and on a bare server it fails with a baffling
# "node: command not found" before anything has been attempted.
#
# The pattern matches the first `"version": "..."` in package.json, which is
# the top-level one; dependency versions are values keyed by package NAME, so
# they cannot match.
VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' app/package.json | head -1)"
if [ -z "$VERSION" ]; then
  echo "error: could not read the version from app/package.json" >&2
  exit 1
fi

echo "==> Building fork image"
echo "    engine    : $ENGINE"
echo "    tag       : $TAG"
echo "    version   : $VERSION"
echo "    source    : this working tree ($(git rev-parse --short HEAD 2>/dev/null || echo 'not a git repo'))"

# Warn, don't block: building from a dirty tree is a normal thing to do while
# developing, but you should know that the image is not reproducible from a
# commit.
if [ -n "$(git status --porcelain 2>/dev/null)" ]; then
  echo "    NOTE      : working tree has uncommitted changes"
fi

echo ""
# Run tests on the host first, so a failure costs seconds rather than a full
# image build. This is a CONVENIENCE, not the gate: the Dockerfile runs the
# suite again inside the image, and that copy is what actually blocks a bad
# build.
#
# A freshly extracted tarball or clone has no node_modules, so `npm test` would
# die with a bare "vitest: not found" (exit 127) before the real build ever
# starts. Skip the host run in that case rather than failing, and say why.
if [ -d app/node_modules ] && command -v npm >/dev/null 2>&1; then
  echo "==> Running the test suite before building"
  ( cd app && npm test )
else
  echo "==> Skipping the host test run (no npm, or app/node_modules is absent)"
  echo "    The suite still runs inside the image, which is the real gate."
  echo "    For a fast local loop instead: (cd app && npm ci && npm test)"
fi

echo ""
echo "==> docker build"
"$ENGINE" build \
  --file Dockerfile.fork \
  --build-arg "PACKAGE_VERSION=$VERSION" \
  --tag "$TAG" \
  .

echo ""
echo "==> Built $TAG"
echo ""
echo "Run it with:"
echo "  $ENGINE run --rm -p 3000:3000 \\"
echo "    -e IMMICH_URL=http://your-immich:2283 \\"
echo "    -e PUBLIC_BASE_URL=https://share.example.com \\"
echo "    --tmpfs /tmp/ipp-uploads:mode=700,uid=1000,gid=1000 \\"
echo "    $TAG"
echo ""
echo "Uploads are OFF until you set ipp.upload.enabled = true in config.json,"
echo "AND enable 'Allow uploads' on the shared link in Immich itself."
