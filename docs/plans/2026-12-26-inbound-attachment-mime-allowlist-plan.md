# Inbound email attachments: enforce the MIME allowlist on content

- **Ticket:** alga-2026-0003795
- **Source:** security review of PR #4323, finding f1 (critical)
- **Base:** `main` @ `0e32eb5133`
- **Status:** plan. The fix is in the commit that follows it.
- This copy leaves out internal review notes.

## 1. Confirmation

**The finding is real, and wider than reported.** Attachment types are checked against the allowlist using only the
sender's label. `persistDocumentForBuffer` then calls `ingestToWriteSession` with `allowedMimeTypes: null`
(`shared/services/email/processInboundEmailArtifacts.ts:937`), which skips sniffing (`packages/storage/src/ingest/pipeline.ts:282`).

A temporary test (since removed) ran the current code with the allowlist `application/pdf,image/png,text/plain`:

| Email contains | Result today | Stored as |
| --- | --- | --- |
| EXE labelled `application/pdf` | stored | `application/pdf` |
| HTML labelled `application/pdf` | stored | `application/pdf` |
| SVG labelled `image/png` | stored | `image/png` |
| SVG labelled `image/svg+xml`, plain attachment | skipped (correct) | - |
| The same SVG, referenced by `<img src="cid:x">` | **stored** | `image/svg+xml` |
| SVG in a `data:` URL | **stored** | `image/svg+xml` |
| EXE labelled `image/png`, by CID or `data:` URL | **stored** | `image/png` |

### Two bypasses the finding does not cover

1. **Inline images are not product-generated.** We generate the row, but the sender supplies both the bytes and the label.
   `extractEmbeddedImageAttachments` copies both from the HTML body or the CID part. The finding's suggested fix (pass `null` for
   "synthetic inline images") would leave this hole open: adding one `<img>` tag avoids the allowlist completely.
2. **Content-type parameters defeat the sniffing rule.** With sniffing on, HTML declared `application/pdf` is rejected, but
   `application/pdf; name=x.pdf` is accepted. `isMimeAllowed` strips parameters; `isDetectableDeclaredType` and the container
   check in `packages/storage/src/ingest/mime.ts` do not. This rule also serves manual uploads.

## 2. Callers of the shared ingest

`ingestToWriteSession` has three production call sites:

| Call site | Policy passed | Verdict |
| --- | --- | --- |
| `processInboundEmailArtifacts.ts:934` | always `null` | **Vulnerable.** Fix here. |
| `packages/storage/src/StorageService.ts:217` | `null` for `origin: 'system-artifact'`, otherwise the policy | Correct. |
| `shared/workflow/runtime/actions/businessOperations/shared.ts:548` | the policy | Correct. |

## 3. Design

### 3.1 Explicit origin

`persistDocumentForBuffer` takes a required origin in place of the implicit `null`:

```ts
type InboundArtifactPolicy =
  | { origin: 'attachment'; allowedMimeTypes: string[] }
  | { origin: 'embedded-image'; allowedMimeTypes: string[] }
  | { origin: 'original-email' };   // the only origin that maps to null
```

| Origin | Types accepted |
| --- | --- |
| `attachment` | The provider upload policy |
| `embedded-image` | Common raster types (PNG, JPEG, GIF, WebP, BMP, HEIC), plus the policy's own `image/` entries. `*/*` counts as `image/*`. |
| `original-email` | Not checked. Our code sets `message/rfc822`. |

- **Embedded images** are now sniffed, so an EXE, HTML or SVG labelled PNG is rejected. Keeping raster types preserves the
  documented behavior that inline images work under a narrow policy (D1). An SVG is accepted only if the policy allows it.
- **The policy is resolved once per attachment** with `getUploadPolicy()` (cached), and the same list goes to the ingest. The
  existing label check stays as an early rejection. If the policy cannot be loaded, the attachment is marked `failed`, never stored.
- Both the policy and the errors load from the narrow `config/storage` and `ingest/*` subpaths. The built email worker cannot
  resolve the package barrel.

### 3.2 A rejection must not break the email

Attachments are already isolated from one another, and a rejected ingest leaves no stored object. One thing must change: the
upload `catch` marks every error `failed`, and the durable artifact worker retries `failed` rows until it runs out of attempts.

- `isUploadContentTypeError` → **`skipped`**, reason `type_not_allowed`, message
  `attachment_type_not_allowed:<detected type, or declared type if none>`.
- `isUploadSizeLimitError` → `skipped`, reason `too_large`.
- Anything else → `failed` and retried, as now.

The ticket, comment, other attachments and `.eml` archive are unaffected. The existing internal trail comment names the skipped
file. This plan does not add a quarantine store.
A rejected inline image is also listed there, and its image stays unresolved in the body.

### 3.3 Shared sniffing rule (`ingest/mime.ts`)

- Strip parameters and lowercase the declared type before every comparison. This closes the second bypass.
- Treat a UTF-16LE byte-order mark as text when the declared type is textual (D3).

The returned `contentType` in the attachment result becomes the stored type, not the sender's label.

## 4. Compatibility

Results from running the real sniffer and ingest rule:

| File | `*/*` | Allowlist contains only the declared type |
| --- | --- | --- |
| PDF, DOCX, XLSX, DOC, MSG, XLSM, DOCM | kept | kept |
| TXT, CSV, ICS, JSON, EML, TNEF, S/MIME signature | kept | kept |
| `audio/x-wav`, `audio/mp3`, `image/jpg` | kept, stored under the standard name | **rejected** unless the standard name is listed |
| XLSB | stored as `application/zip` | **rejected** |
| VSDX declared `application/vnd.ms-visio.drawing` | stored as `application/vnd.visio` | **rejected** |
| RTF declared `application/msword` | stored as `application/rtf` | **rejected** |
| Text starting with a UTF-16LE byte-order mark | stored as `audio/mpeg` | **rejected**; fixed by D3 |
| PDF with junk before the header, or a damaged image | **rejected** | **rejected** |

**The last row affects default installs.** Today an odd PDF from a customer is attached; with sniffing alone it would be
dropped even under `*/*`. Proposed handling for `attachment` only (D2): when content does not match the label, retry the ingest
once as `application/octet-stream`. Under `*/*` the file is kept with an honest type; under a list without
`application/octet-stream` it is still rejected.

The other rejections match manual uploads, which already use this rule. Admins can list the standard type names.

## 5. Files

| File | Change |
| --- | --- |
| `shared/services/email/processInboundEmailArtifacts.ts` | Origin type, policy resolution, sniffed ingest, rejection mapping, D2 retry, corrected comments |
| `packages/storage/src/ingest/mime.ts` | Parameter stripping; UTF-16 rule |
| `packages/storage/src/ingest/pipeline.ts` | Pass the byte-order-mark signal from `sniffHead`; correct the `null` comment |
| `shared/services/email/__tests__/processInboundEmailArtifacts.test.ts` | New cases. The storage mock needs `getUploadPolicy`. Fixtures that use `abc` as a PNG need real PNG bytes. |
| `packages/storage/tests/streamIngest.test.ts` | Parameter and UTF-16 cases |

No migration and no new setting. The `mime.ts` change also applies to manual uploads.

## 6. Regression tests

Write these first. Tests 1-5 must fail on the base commit. They use the real ingest pipeline, not a mocked sniffer.

1. EXE, HTML and SVG labelled `application/pdf` or `image/png`, under a narrow allowlist: no document or stored object, row
   `skipped`, one internal trail comment.
2. EXE and SVG labelled `image/png`, by CID and by `data:` URL: rejected, and no URL mapping is returned.
3. SVG by CID and by `data:` URL: rejected under the narrow list.
4. HTML declared `application/pdf; name=x.pdf`: rejected, both in the shared rule and through the inbound path.
5. UTF-16LE text declared `text/plain`: kept as `text/plain`.
6. One bad attachment beside a valid PDF: the PDF and `.eml` are stored, and a second run adds no duplicate or retry.
7. Valid PDF, plain text and DOCX: stored with the right type.
8. `.eml` archive: stored as `message/rfc822` under a PDF-only list.
9. Real inline PNG: stored and mapped under a PDF-only list.
10. PDF with leading junk: kept as `application/octet-stream` under `*/*`, rejected under a PDF-only list.
11. Policy cannot be loaded: row `failed`, nothing stored.
12. Durable artifact worker: a type rejection ends as `skipped` and is not retried.

Also run the shared email, storage and native-import suites. For review, send a spoofed email through the running stack and
capture the ticket, the trail comment and the stored rows.

## 7. Decisions for the captain

| # | Question | Recommendation |
| --- | --- | --- |
| D1 | Should real raster inline images be kept when the allowlist excludes them? | **Yes.** It preserves current behavior, and content is now verified. Saying no applies the policy strictly but breaks inline screenshots and logos on narrow installs. |
| D2 | Keep mismatched attachments as `application/octet-stream` when the policy allows that type? | **Yes.** Otherwise default installs start dropping malformed customer files. |
| D3 | Include the UTF-16 text fix? | **Yes.** Without it, Windows "Unicode" text files are mislabelled or dropped. |

## 8. Operational note

- Deploy the web server and email worker together, since both run this code.
- After release, installs with a narrow allowlist will see more `attachment_type_not_allowed` skips in
  `email_processed_attachments` and in ticket trail comments. The usual remedy is to list the standard type name.
