# Bound extension bundle decompression at finalize

Ticket: alga-2026-0003780.

## Goal

Finalizing an extension bundle uses a small, fixed amount of memory whatever the
bundle expands to. A bundle over any limit is refused with a clear 4xx before
anything is written to the registry or the canonical bucket path. Bundles made by
today's packers still publish.

## Defect

Finalize read the whole staged object into memory, decompressed it with
`fzstd.decompress` and no output bound, copied the result, then buffered the manifest
entry whatever its size. Only the compressed size was capped, so a very small upload
could expand to gigabytes and exhaust the server's memory.

## Design

A new module, `ee/server/src/lib/extensions/bundles/inspect-bundle.ts`, streams
`S3 -> count compressed -> zstd -> count expanded -> tar-stream`, so a breach at any
stage destroys the source. Only the first manifest entry is kept. It is not a
`"use server"` module.

The decoder is `node:zlib` `createZstdDecompress`, so there is no new dependency. It
needs Node 22.15+ or 23.8+. Without it, finalize fails closed; there is no `fzstd` fallback.

| Limit | Value |
| --- | --- |
| Compressed bytes | 200 MiB (the existing cap) |
| Zstd window | 8 MiB |
| Expanded bytes | 256 MiB |
| Tar entries | 10,000 |
| Tar metadata between entries | 1 MiB, enforced to within a few stream chunks |
| PAX global header records | 16 |
| Entry path | 1,024 bytes; no absolute paths, `..` segments, backslashes or NUL |
| Manifest, bundled or supplied | 1 MiB |

Points that are easy to miss:

- Frames that declare no content size must be accepted: `tar | zstd` produces them.
  The window limit protects memory.
- Every tar entry stream needs an `error` listener before a refusal, or the refusal
  becomes an uncaught exception.
- `tar-stream` buffers PAX and GNU long-name bodies without emitting an entry, and copies
  PAX global records onto every later PAX header, so both need their own bounds.
- The decoder must have consumed every compressed byte: Node 22 stops after the first
  frame, and Node 26 ignores trailing garbage.
- Entry sizes that are not non-negative safe integers are refused.

Inspection runs on every finalize, including when `manifestJson` is supplied.

| Case | Status and code |
| --- | --- |
| Any limit | 413 `BUNDLE_LIMIT_EXCEEDED`, `details: { limit, max }` |
| Bad zstd, bad tar, trailing data, unsafe path | 400 `INVALID_BUNDLE_ARCHIVE` |
| No manifest in the bundle and none supplied | 400 `MANIFEST_NOT_FOUND` |
| No zstd support in the runtime | 500 `ZSTD_UNAVAILABLE` |
| Storage failure while reading | 500 `MANIFEST_EXTRACTION_FAILED` |

## Tests

`inspectBundle.test.ts` covers each limit at its value and one over, malformed archives
and failures outside the archive. `extBundleFinalizeLimits.test.ts` runs finalize with
storage and registry stubbed; the bomb cases run in a child process with a 300 MB peak
RSS ceiling. Fixtures are built from raw tar headers and hand-written zstd frames, so the
repository holds no bombs.

## To confirm in review

- Inspecting uploads that supply their own manifest (implemented).
- The 256 MiB expanded limit, against production bundle sizes.
- The 8 MiB window. Bundles packed with `zstd --ultra` or `--long` may be refused.
