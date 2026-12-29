# PRD — Render pipeline hardening (SSRF, script injection, document access, bounded memory)

- Slug: `2026-11-12-security-render-pipeline-hardening`
- Date: `2026-11-12`
- Status: Draft
- Verified against: `main` at `88c634d5b5`
- Standards: `docs/AI_coding_standards.md`. Reuse existing shared helpers (`@alga-psa/core/rendering/isolatedRendering`, `fetchPublicBytes`, `getAuthorizedDocumentByFileId`, `validateTemplateAst`) rather than adding near-duplicates.

## Summary

Twelve findings across eleven security follow-up cards share one root: Alga turns tenant-authored content (template ASTs, document names and bodies, billing-profile names, BlockNote/Markdown image URLs) into HTML, then feeds that HTML to headless Chromium or to a browser iframe, and ships results (PDF, PNG, CSV, portal view model) to people who may not be entitled to everything the renderer touched. This plan introduces no new subsystem. It makes the existing isolated-render primitives the single mandatory path, adds a render-scoped asset resolver with authorization and resource budgets, gives generated PDFs real provenance, tightens the invoice component-price gate to exact fields, and fixes the spend CSV export.

Every finding is a judgment with evidence, not proof. The implementer confirms each by reading the code on current `main`, then either fixes it and adds a regression test that fails without the fix, or records why it is not real (file:line facts). Several findings are partially mitigated on main already (see `SCRATCHPAD.md`); those features carry `verifyFirst: true` and must be closed with evidence, never silently dropped.

## Problem

1. Generated artifact identity is a name: a user can pre-position a client-visible document with the predictable `-signed.pdf` name and have it mailed as the signed quote (same name-based lookup applies to invoice and sales-order refresh targets).
2. Image sources in templates are unrestricted; whole-HTML regex inlining of `/api/documents/view/<id>` ignores the requesting principal and document access policy, exposing protected same-tenant images in downloaded PDFs.
3. Chromium rendering paths differ: document PDFs go through the isolated pipeline (JS off, request interception, dead proxy, fresh context), but the label and registered-document renderer (`renderHtmlToPdf`) does not, and a duplicate unused pool in `server/` has no isolation flags. Any future caller that forgets to configure its page re-opens SSRF.
4. Template CSS values are string-concatenated into a `<style>` element and into preview iframes without validation; saves skip `validateTemplateAst`; the preview iframe is unsandboxed. PDF output is largely protected downstream on main, but the preview and the unsanitized label path are not.
5. Document PDF export interpolated unescaped metadata and unsanitized Markdown; main appears to have fixed the PDF path, but the fix must be verified and locked by tests.
6. Remote image inlining has no aggregate count, byte or time budget, and the PNG preview path's timeout leaves the fetch chain running, so one editor can exhaust memory/sockets.
7. A one-bit "template uses component pricing" gate exposes both component unit rates and allocated totals to client viewers when only one is displayed, and the raw map is serialized to the portal.
8. The spend-by-billing-profile CSV does not neutralize formula prefixes in text cells.

## Goals

- One enforced network-closed render boundary used by every Chromium path (document, invoice, quote, sales-order, label, registered-document, PNG preview).
- Image sources resolved by one asset resolver: document references authorized for the requesting principal, remote images only through `fetchPublicBytes`, everything else dropped, all bounded by a per-render budget and cancellable.
- CSS and HTML emitted from the AST by serializers that cannot break out of their context; ASTs validated on save and preview; previews sandboxed.
- Generated PDFs identified by server-minted provenance, not by name.
- Client-facing invoice data carries exactly the component money fields the template binds.
- CSV exports of user-controlled text are formula-inert.

## Non-goals

- Replacing Puppeteer/Chromium, or redesigning the template AST language.
- Authorizing quote-association writes inside `createDocumentAssociations` (tracked by `2026-11-12-security-quote-lifecycle-integrity-authz`); this plan only guarantees that such an association can never be mistaken for a generated artifact.
- Customer-specific remediation; no tenant data fixes.
- Observability/metrics work and performance tuning beyond the abuse bounds below.

## Users and primary flows

- Billing/MSP users saving, previewing, printing templates, labels, quotes, invoices.
- Document editors exporting PDFs and previews.
- Client-portal viewers reading invoices and downloading quotes.
- Report readers exporting spend CSV.
- Attackers modeled as: a same-tenant authenticated user with a narrow permission (billing:update, document:create/update, client:update) targeting a user with higher access, or the server's own network/memory.

## Shared mechanism

### Network-closed PDF page factory

Main already provides `ISOLATED_RENDERER_BROWSER_ARGS`, `configureIsolatedPage`, `prepareHtmlForIsolatedRendering` and `applyRenderingResourcePolicy` in `@alga-psa/core/rendering/isolatedRendering`. Add one exported factory (for example `renderIsolatedHtmlToPdf(browserProvider, html, printOptions, assetOptions)`) that: prepares HTML (inlines allowed images, strips everything else), takes a browser from the pool, creates a fresh browser context, applies `configureIsolatedPage`, `setContent`, prints, and always tears down page and context. `generatePDFBuffer` and `renderHtmlToPdf` both become thin callers. The pool no longer hands raw pages to code that can forget to configure them. The unused duplicate `server/src/services/browser-pool.service.ts` is deleted (confirm no importer) and the LEVERAGE marker resolved.

### Template asset resolver

Replace whole-HTML regex substitution (`inlineDocumentImageUrls`) with an AST-level resolver that visits only `image` node sources (extending `inlineTemplateImageSources`). Inputs: the requesting principal, tenant, and an authorize callback backed by `getAuthorizedDocumentByFileId` (the same policy as `/api/documents/view/[fileId]`). Outcomes per source: authorized tenant document image becomes a data URI; data:image passes after validation; remote http(s) goes through `fetchPublicBytes` (public-only, redirect-checked, size and MIME limited); anything else, and anything unauthorized or unresolved, is dropped. Document URLs appearing in text fields (descriptions, client names) are never resolved. Every `renderTemplateAstHtmlDocument` caller supplies the principal (the render request's user id).

### Render-scoped asset budget

`resolveRemoteAssets` gains a per-render `AssetBudget`: maximum asset count, aggregate downloaded bytes, aggregate encoded bytes (charged before base64), and one total deadline with a shared `AbortSignal` passed to each `fetchPublicBytes`. Exhaustion yields placeholders, never an exception. `renderHtmlToPng` creates the signal, aborts and awaits resolution on timeout, and deduplicates in-flight preview generation per tenant and document. Limits are named constants with option overrides, chosen conservatively (document in the PR; for example tens of assets, tens of MiB aggregate, single-digit-second deadline).

### Safe template document builder

Treat the AST as a language. Validate with `validateTemplateAst` in `saveInvoiceTemplate`, `saveDocumentTemplate` and preview actions (reject with field-level errors). Serialize each CSS property through a property-specific grammar and an HTML-safe emitter that CSS-escapes every `<` and cannot terminate the style element; the same builder feeds preview HTML and PDF HTML. Add a CSP meta (no scripts, `img-src data:`) to generated documents and render the preview iframe with `sandbox` lacking `allow-scripts` (keep `allow-same-origin` only if frame-height measurement needs `contentDocument`; without scripts that is safe).

### Generated-artifact provenance

Add a nullable `generation_key` to `documents` (tenant, source type, source id, artifact variant, decision id; deterministic string or hash) with a unique partial index on `(tenant, generation_key)` where not null. Only `fileGeneratedDocument` writes it. `fileGeneratedDocument` also records a SHA-256 of the stored PDF bytes (in the document's generation metadata) and `findStoredPdf` reuses a document only when it carries the exact server-created key AND `mime_type = application/pdf` AND the stored content hash matches the recorded hash; a mismatch on any of the three means the row is not reused and a fresh keyed document is filed. It never matches on `document_name`. Document create/update/association actions strip or reject the column. Existing already-issued generated documents have no key: define the transition (for example, backfill by exact name plus `source_template_id` plus creator being the generating service path is unreliable, so legacy rows are treated as "not reusable"; a re-render files a new keyed document and does not mutate the legacy issued one). The migration must follow the Citus guidance (distributed table, unique index including the distribution column).

### Formula-safe CSV

One serializer in core: text cells starting with `=`, `+`, `-`, `@`, tab or carriage return get an apostrophe prefix; columns declared numeric are exempt; standard quoting retained. The spend report adopts it; every other CSV writer in the repo (ticket export, accounting export, field normalizer) is audited for user-controlled text, and each is either routed through the serializer or recorded in `SCRATCHPAD.md` with file:line evidence that it emits no user-controlled text (T021).

## Per-area fixes

- A. Provenance (F001): the mechanism above, applied to signed quote, invoice and sales-order refresh targets in `pdfGenerationService.ts` and the quote finalization path. Add tests for the pre-positioned-document attack.
- B. Component prices (F002): replace `templateUsesComponentPricing` boolean with a field set (`total`, `unitPrice`). `decideBundleLoad` returns which of `allocated_amount`/`rate` to load; `attachBundleComponentAmounts` selects only those; `invoiceAdapters` emits only authorized fields; client-facing readers (`getInvoiceForRendering`, portal actions) strip the raw `bundle_component_amounts` before serialization and pass only the adapter-built component rows. Unknown template still fails closed. MSP viewers unchanged. The PDF path loads the same field set for the resolved template.
- C. Image sources (F003, F008): the asset resolver; restrict accepted `src` at the AST/render boundary (`normalizeImageSrc`) so remote/arbitrary schemes cannot pass through as raw `<img src>`. The remote-image path enforces HTTP(S) only, rejection of loopback, private, link-local and cloud-metadata (169.254.0.0/16, including 169.254.169.254) addresses on every redirect hop, a per-response size cap and an image-MIME allowlist (non-image Content-Type such as `text/html` is dropped to a placeholder); covered by T016 and T019.
- D. Label and registered PDFs (F004, F005): route `renderHtmlToPdf` through the page factory; retire the duplicate pool; verify `ISOLATED_RENDERER_BROWSER_ARGS` effectiveness with a real-Chromium test (loopback is not bypassed).
- E. Style/markup injection (F006, F009): safe builder, validation on save/preview, sandboxed preview, CSP. Class values and style tokens (`schema.ts` token values) go through the same property-specific grammar and rejection of structural delimiters as per-property style values (T020).
- F. Document export (F007): verify the existing `escapedTitle`/`sanitizeEmailHtml`/isolated-page fixes on main against adversarial names and Markdown; add the regression tests; fix any gap found.
- G. CSV (F010, F018): shared serializer and test; audit of the other hand-rolled CSV writers (ticket export, accounting export, `csvFieldNormalizer`) with each either routed through the serializer or recorded in `SCRATCHPAD.md` as not carrying user-controlled text (T021).
- H. DoS (F011, F012): budget, deadline, abort, in-flight dedupe.

## Scope, coherence and delivery (one PR)

This plan is one PR with one mechanism: **the render pipeline is a closed, principal-aware, bounded boundary between tenant-authored content and delivered output.** Everything tenant-authored (template ASTs, document names and bodies, billing-profile names, BlockNote/Markdown image URLs, bundle component data) enters the pipeline as data, is turned into HTML/CSS/CSV by serializers that cannot break out of their context, is rendered by headless Chromium or a browser iframe only through the shared network-closed factory, and leaves as PDF, PNG, CSV or portal view model carrying only what the recipient is entitled to and only artifacts the server itself minted. All twelve findings are one failure (the boundary is advisory and per-caller) seen at different points of the same pipeline, so they are fixed by one set of shared pieces (page factory, asset resolver and budget, safe builder, provenance key, field-set gate, formula-safe serializer) rather than twelve local patches.

The three findings that sit on the outbound edge of the pipeline are part of the mechanism, not separate work:

- F001: generated-artifact provenance is the identity of the renderer's output; the reuse check decides which bytes ship. Its `generation_key` column is the pipeline's output-identity primitive.
- F002: the component price gate decides which fields the render/view-model stage loads and emits for client viewers; it is the same "emit only what the template binds" rule the asset resolver applies to images.
- F010: CSV is the pipeline's other export serializer fed by user-controlled text; the shared formula-safe serializer is the CSV counterpart of the safe CSS/HTML builder (F018 generalizes it to the other hand-rolled CSV writers).

Delivery is a single PR, reviewed and merged as one unit, organized as an ordered commit series (each commit builds and passes its own tests so review and bisect stay easy, but none is a separately shipped slice):

1. Migration commit: nullable `documents.generation_key` and the partial unique index (Citus-safe). It sits first in the PR so the code that uses it never runs against a schema without it.
2. Render boundary: F013, F004, F005, F019, F007 (page factory, label and registered-document path, pool retirement, document export tests).
3. Assets: F003, F008, F011, F012, F014, F015 (AST asset resolver, budget, abort, dedupe).
4. Markup/CSS: F006, F009, F016, F017 (safe builder, validation on save and preview, sandboxed preview).
5. Provenance: F001 (code using the key, hash and mime checks).
6. Component pricing: F002 (field-set gate and the portal view-model shape change, together with the `InvoiceDetailsDialog` consumer).
7. CSV: F010, F018 (core serializer, spend report adoption, audit of other writers).

The migration and the view-model change are therefore not independently releasable; they ship with the code that depends on them. Rollout safety comes from the compatibility rules below (null-key tolerance for legacy rows, render-time tolerance before save-time rejection), not from splitting the delivery.

## Risks, ordering and compatibility

- Break risk for legitimate callers: tenants may have templates with remote http(s) logo images or arbitrary CSS strings. Remote images keep working through `fetchPublicBytes` inlining; invalid CSS values are rejected on save and, for already-stored templates, dropped at render time (declaration omitted) rather than failing the render. Add a render-time tolerance path before enabling save-time rejection.
- Document-image authorization: quote/invoice PDFs rendered by a user who cannot view a document image they chose (for example a logo uploaded by an admin) will now lose the image. The tenant logo is already served without document authz in the view route; preserve that exemption (`isTenantLogo`) in the resolver to avoid regressing branding. Decide the principal for system-triggered renders (acceptance finalization, scheduled sends): use a service principal limited to the template's own tenant-owned images, documented in the PR.
- Provenance migration: legacy generated documents are not reusable; a download of an already-issued legacy PDF must continue to serve the stored file by its association (do not re-render issued artifacts the client already received). The migration is the first commit of the PR, so it is applied before the code that requires the key; make the code tolerate a null key on read for legacy rows in download-only paths.
- Component pricing change alters portal view-model shape (the raw map disappears); update `InvoiceDetailsDialog` consumers in the same change.
- Budget limits could truncate a legitimate document with many images; placeholders are visible and limits are constants easy to tune.
- Integration tests that mock `browserPoolService` must keep working or be updated.

### Issued download and delivery compatibility

The portal returns the PDF bytes it reads and verifies. Invoice downloads select a published invoice artifact. The quote download selects the newest filed sent variant, whose key ends in a server-generated UUID. The signed copy keeps its decision-bound key and separate delivery path.

Historical download candidates require a visible entity association, the original file-store name for the billing record and variant, and the PDF service’s tenant storage path on both document and external-file records. Staff can move or rename the document without disrupting its download. The reserved path or a recorded digest identifies an existing filing before validation. Ambiguous copies, file aliases and competing billing associations fail closed. When a retired key leaves a recorded digest, the download still checks it. The historical PDF signature and MIME checks establish format. An original content digest is unavailable for files issued before provenance was recorded. Ordinary uploads use a different object namespace.

Invoice email and sales-order confirmation email check the PDF attachment digest using the filing result. Sales-order confirmation can be retried after a failed filing without sending a message on the failed attempt. The sales-order download retains its unfiled render fallback. The client invoice preview uses one resolver for the tenant logo and literal template images.

## Acceptance criteria (definition of done)

1. For each of the twelve findings, `features.json` has `implemented: true` only with either a failing-without-the-fix regression test (listed in `tests.json` and passing) or recorded refutation evidence (file:line) in `SCRATCHPAD.md`. `verifyFirst` features are explicitly re-confirmed.
2. No Chromium page in the repo is created outside the shared page factory; real-Chromium tests (T006, T007, T016) show 0 requests to a loopback canary for img/iframe/CSS/script vectors on document (including img and remote-image vectors in BlockNote/Markdown content), label, registered-document, invoice, quote and sales-order PDFs and PNG previews, and data:image payloads are validated while remote-image redirects to loopback/private/link-local/metadata addresses are rejected, and remote responses with a non-image MIME or over the size cap become placeholders (T016, T019).
3. A user without access to a same-tenant document cannot obtain its bytes through any template-rendered PDF; tenant logo rendering still works.
4. A pre-positioned same-name document is never returned or emailed as a generated artifact, and a document with the right key but wrong mime type or mismatched content hash is not reused.
5. A client viewer's invoice payload contains only the component money fields its template binds, and no raw `bundle_component_amounts`.
6. Template CSS/HTML adversarial inputs cannot produce script or additional style/iframe elements in preview or PDF; class values, style tokens and property values are all covered, and saves and previews of invalid ASTs are rejected with clear field-level errors (T008, T017, T020).
7. A render with hundreds of image URLs is bounded in count, bytes and time on both the PDF and PNG paths (T012, T018), and no fetches start after a timeout.
8. Spend CSV formula-prefixed names are inert; numeric columns unchanged; every other CSV writer is routed through the serializer or documented as not user-controlled (T011, T021).
9. `source-findings.md` retained unmodified; `grep -rn "LEVERAGE: friction browser-pool-duplication"` resolved.

## Source cards

| Card id | Original title | Original PR |
| --- | --- | --- |
| `3dddaec2-8724-53ea-a211-5ee63ab575dd` | Security: authz in PDFGenerationService.findStoredPdf | #4072 |
| `423954d4-a633-50dc-a159-d0d40e5421a6` | Security: secrets in templateUsesComponentPricing | #4069 |
| `a27307c6-e46e-5548-9c65-95fda25b7728` | Security: authz in inlineDocumentImageUrls | #4234 |
| `52ec1689-765e-59ce-9374-226ee8552634` | Security: ssrf in renderHtmlToPdf | #4164 |
| `bc1c5082-e539-5c84-8a3b-2834a6c492ee` | Security: ssrf in BrowserPoolService.getBrowser | #4213 |
| `f4eea795-fa4f-5898-8ea2-56aa3a12ed85` | Security: xss in styleDeclarationToCss | #3887 |
| `8533fd2c-5047-5e44-95c7-4d803269ed44` | Security: xss in PDFGenerationService.getDocumentHtml | #4206 |
| `8cfb65f7-f70b-50b6-84dc-762b51bbac9e` | Security: 2 findings in react-renderer.tsx (normalizeImageSrc ssrf; buildAstCss xss) | #3704 |
| `e62ae88f-2c01-5ce2-8b9d-118ee7ff4eac` | Security: injection in toCsv | #4016 |
| `30627fe2-2855-5bae-b3d3-554cc5bedcd6` | Security: dos in resolveRemoteAssets | #4186 |
| `08913ff7-33a4-53a1-8867-5a27bf6fae22` | Security: dos in renderHtmlToPng | #4110 |

Verbatim findings: `source-findings.md`. Per-finding code status on main: `SCRATCHPAD.md`.
