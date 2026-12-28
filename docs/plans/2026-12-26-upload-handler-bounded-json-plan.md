# Plan: bound the JSON body of `createUploadHandler`

Ticket alga-2026-0003785. Security review of PR #4323, finding f4 (dos, high),
`server/src/lib/api/documentUploads/handlers.ts#createUploadHandler`.
Read against main at `0e32eb5133`.

**Summary.** The finding is real. Read the create request through a new shared reader that counts
bytes and stops at 16 KiB, then parse.

## 1. Confirmation

- `authenticated()` resolves the session or API key, applies the API-key rate limit, checks the
  co-managed denial and opens a tenant connection. `createUploadHandler` then calls
  `await request.json()` with no size check.
- Permission checks come later: `hasPermission` for `records-import` in the handler, the others in
  `createUploadSession` (`authorizeTarget`, `authorizeSourceFile`). A caller with no upload
  permission therefore gets its whole body read, decoded and parsed first.
- The handler has no endpoint-specific limit of its own.
- API-key callers have been rate limited since `0c98e186ae`; a request count limit does not bound
  bytes.

## 2. Existing helpers

No existing helper reads a JSON request with a streaming byte limit.

| Code | Why it does not fit |
| --- | --- |
| `assertJsonBodyWithinCap` (`services/documents/resolveSource.ts`) | Header check only. Sized for base64 files and answers 411 without a length. |
| `assertMultipartRequestWithinCap` (`multipartCap.ts`) | Header check only, multipart. |
| `readBoundedResponseText` (`lib/webhooks/responseBody.ts`) | Streams, but truncates and returns text. A request must be refused, not cut short. |

Reused: `PayloadTooLargeError` and `BadRequestError` from `middleware/apiErrors.ts`, and
`assertValidCap` from `@alga-psa/storage/ingest/bufferedCap`.

## 3. Design

New file `server/src/lib/api/utils/boundedJson.ts`. It belongs in `server/` because it uses the API
error classes and has no `shared/` consumer.

```ts
export async function readBoundedJson(
  request: Pick<Request, 'headers' | 'body'>,
  maxBytes: number,
): Promise<unknown>
```

1. Validate `maxBytes` with `assertValidCap`.
2. If `Content-Length` is present: not `^\d+$` after trimming is a 400; over the cap is a 413.
   Neither reads the body.
3. If it is absent, continue. The byte count is the limit.
4. Read `request.body` with a reader and add up `byteLength`. Check the total **before** keeping the
   chunk. On overflow, cancel the reader without waiting on it, and throw 413.
5. A null or empty body is a 400.
6. Join the chunks, decode with a default `TextDecoder` (same BOM and invalid-byte handling as
   `request.json()`), then `JSON.parse`. A parse error is a 400.
7. Release the reader lock in `finally`. A stream read failure is a 400, as it is today.

A declared length that is within the cap but differs from the actual size is not an error by itself.
Node's HTTP parser enforces framing on real connections; the counter covers everything else.

In `handlers.ts`, `createUploadHandler` calls the reader with
`CREATE_UPLOAD_MAX_BODY_BYTES = 16 * 1024` and maps the two errors through the existing
`errorResponse`, which keeps the response shape and `Cache-Control: no-store`. The rest of the
handler is unchanged.

### Cap: 16 KiB

The body is up to nine short metadata fields. The long ones are the file name (255 characters on common
filesystems) and `folderPath` (stored in a `VARCHAR(500)`). With every one of those characters
escaped as `\uXXXX` they take about 4.5 KB, so 16 KiB leaves more than three times that.

### Status codes

| Case | Status and code |
| --- | --- |
| Declared or actual size over 16 KiB | 413 `PAYLOAD_TOO_LARGE`, with `limit: 16384` |
| Malformed `Content-Length` | 400 `INVALID_REQUEST` |
| Empty body, invalid JSON, or a non-object value | 400 `INVALID_REQUEST`, message unchanged |
| No `Content-Length`, small valid body | 201, as today |

- `PAYLOAD_TOO_LARGE` is used, not `UPLOAD_TOO_LARGE`. The browser client reads the latter as "file
  too large", which would be wrong here.
- No 411. Chunked clients work today, and `NextRequest` objects built in our tests carry no
  `Content-Length`.

## 4. Sibling handlers

| Handler | Body use | Action |
| --- | --- | --- |
| `createUploadHandler` (POST) | `request.json()`, unbounded | Fix |
| `putChunkHandler` (PUT) | Streams. `receiveChunk` checks the session owner, range, offset, declared length and chunk size first, then `byteCounter` and `exactLength` stop an overrun | None |
| `getUploadHandler` (GET, HEAD) | Not read | None |
| `completeUploadHandler` (POST) | Not read | None |
| `abortUploadHandler` (DELETE) | Not read | None |

The three route files are thin wrappers.

## 5. Compatibility

- The browser client (`uploadSessionClient.ts`) and `scripts/live-chunked-upload.mjs` send only
  these fields, so they are unaffected.
- An API client sending more than 16 KiB of extra or unknown fields now gets 413. Those fields are
  ignored today.
- File size limits and chunk size do not change.
- Add the limit to the create row in `docs/architecture/file_storage_system.md`.
- `documentUploadAuthorization.ts` is not touched. Card ff47fd03 owns it and also edits
  `documentUploadSessions.integration.test.ts` and `documentUploadHarness.ts`, so new tests go in
  separate files.

## 6. Tests, written first

`server/src/test/unit/documentUploadHandlers.bodyLimit.test.ts` drives the real handler, with the
same mocks as `documentUploadHandlers.rateLimit.test.ts`. Streams count the bytes pulled from them.

| Test | Before the fix |
| --- | --- |
| Oversized `Content-Length`: 413, nothing pulled, no session created | Fails |
| No `Content-Length`, 5 MiB stream of valid JSON: 413, pulled at most the cap plus one or two chunks, stream cancelled | Fails |
| `Content-Length: 100` with a 5 MiB stream: same result | Fails |
| Malformed `Content-Length` with a valid small body: 400, nothing pulled | Fails |
| Caller whose `createUploadSession` would answer 403, oversized body: 413, and `createUploadSession` never called | Fails |
| The same caller, small body: still 403 | Passes (guard) |
| Small valid body, with and without `Content-Length`: 201 with the same arguments passed on | Passes (guard) |
| Longest realistic body (255-character name, 500-character folder, all escaped): 201 | Passes (guard) |
| Invalid JSON, empty body, `null`: 400 | Passes (guard) |

`server/src/test/unit/api/utils/boundedJson.test.ts` covers the reader: exactly at the cap and one
byte over, a multibyte character split across chunks, a BOM, a single huge chunk, a stream that
errors, a `cancel()` that never settles, and an invalid cap.

Record the failing run before the fix and the passing run after it. Also run the existing rate-limit
test and the upload session integration tests. For the review guide, send a chunked and a declared
oversized request to the running stack and show the 413s.

## 7. Decisions

- Cap of 16 KiB.
- Scope is the upload session create request only.

## 8. Order of work

1. Add the handler tests and record the failures.
2. Add `boundedJson.ts` with its tests.
3. Switch `createUploadHandler` to it and update the architecture doc.
4. Run the tests above, plus typecheck and lint on the changed files.
