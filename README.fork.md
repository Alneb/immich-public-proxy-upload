# immich-public-proxy — upload fork

A fork of [immich-public-proxy](https://github.com/alangrainger/immich-public-proxy)
(IPP) that lets visitors of a shared album **upload photos and videos back into
it** — the "share the link, everyone drops their party photos in" case.

Upstream's `README.md` still applies for everything else; this file covers only
what the fork adds.

## Why this is a fork

Upstream declines the feature on the grounds that writing to Immich requires
privileged access ([issue #18](https://github.com/alangrainger/immich-public-proxy/issues/18),
[PR #213](https://github.com/alangrainger/immich-public-proxy/pull/213)).

**It doesn't.** Immich's `POST /api/assets` accepts a shared-link key and
enforces the link's `allowUpload` flag itself
(`server/src/utils/access.ts:31`), then files the asset into the album on its
own. So this fork holds **no API key and no credential Immich would not give
the visitor** — its privilege is exactly the share URL's.

That distinction is the whole design. The upload authorisation gates and
content checks live in [`app/src/upload/`](app/src/upload/), each with a comment
explaining what it defends against.

## Building

```bash
./build.sh                    # from this repo — deterministic, use in production
./build-upstream.sh main      # latest upstream + the fork applied on top
```

`build-upstream.sh` clones upstream fresh, applies the overlay, typechecks and
runs the suite. It **fails loudly** if upstream has moved something the fork
depends on — run it nightly and it becomes an early-warning system.

`docker-compose.fork.yml` is a ready example, including a `tmpfs` for upload
staging so uploaded bytes never touch persistent storage.

## Enabling uploads

Two independent switches, both required:

1. `ipp.upload.enabled: true` in `app/config.json`
2. **Allow uploads** on the shared link, in Immich

Immich enforces (2) server-side. With either off, the upload endpoint answers
the same 404 as an unknown route — a probe cannot tell the difference.

Optionally set `ipp.upload.pin` to require a PIN before uploading, so you can
hand out a link that most people experience as view-only.

## What the fork adds

**Upload** — drag and drop, paste, or pick files. Per-file progress and retry,
local thumbnail previews, duplicate detection, and a refresh prompt when new
items land.

**A content gate.** Immich types uploads by **filename extension alone**, so
this fork checks magic bytes against the extension, refuses markup/archives/
executables outright, and screens for decompression bombs and polyglots before
Immich's parsers see anything. Optional ClamAV scanning via clamd.

**Rate limiting and CSRF protection**, neither of which IPP had.

**Seven fixes to pre-existing issues**, the most serious being that album-share
downloads were served **inline** with Immich's Content-Type — a stored-XSS path
that uploads would otherwise make reachable by a stranger. All default to
no-ops.

**Interface polish** — a real header action group, an empty state for albums
with nothing in them yet, and mobile spacing fixes.

## Documentation

The upstream docs under [`docs/`](docs/) cover configuration. The fork's upload
authorisation and content-gate design is documented inline in
[`app/src/upload/`](app/src/upload/); [`CONTRIBUTING.md`](CONTRIBUTING.md) covers
the codebase layout and the security rules for changes.

## Licence

AGPL-3.0, same as upstream.
