# Scratchpad — Render pipeline hardening

- Plan slug: `2026-11-12-security-render-pipeline-hardening`
- Created: `2026-11-12`
- Verified against: `main` at `88c634d5b5` (findings were written against earlier merge commits; main has moved)

## What This Is

Working log for consolidating twelve security findings (eleven follow-up cards) on the HTML/PDF/PNG rendering pipeline, document-access during rendering, bundle-component price exposure, and spend CSV export. `source-findings.md` is the verbatim, lossless copy of every source card; do not edit it.

## Decisions

- (2026-11-12) One shared "isolated render" boundary in `@alga-psa/core/rendering/isolatedRendering` is the mechanism. Main already has the primitives (`ISOLATED_RENDERER_BROWSER_ARGS`, `configureIsolatedPage`, `prepareHtmlForIsolatedRendering`, `applyRenderingResourcePolicy`); the work is making every renderer go through them and removing the paths that bypass them, not inventing a parallel system.
- (2026-11-12) Image sources in template ASTs are resolved by ONE render-scoped asset resolver (principal-aware for document refs, `fetchPublicBytes` for remote, budgeted). `inlineDocumentImageUrls` whole-HTML regex substitution is retired for untrusted HTML.
- (2026-11-12) Generated-artifact identity moves from "document name" to a server-minted generation key (new column + unique index). Needs a migration; Citus-safe (see citus-migration-gotchas skill).
- (2026-11-12) Cross-reference only (not in scope here): the missing quote-target authorization inside `createDocumentAssociations` is the sibling plan `2026-11-12-security-quote-lifecycle-integrity-authz`; F001 here fixes the substitution at the reuse side regardless of what that plan does.

## Per-finding status on main (88c634d5b5)

Legend: PRESENT = still reproduces by reading code; PARTIAL = main added mitigation but residual path remains; MOVED = code relocated. Per instructions nothing is dropped; PARTIAL items carry `verifyFirst: true`.

1. F001 `PDFGenerationService.findStoredPdf` (authz): PRESENT. `pdfGenerationService.ts` ~558-600; lookup keyed by `da.entity_id/entity_type`, `d.document_name == target.documentName`, `d.is_client_visible`, `file_id NOT NULL`; `matchesRequest` returns true when no `templateId`. Signed-quote target uses `refresh` mode with predictable `-signed` name (~L520-535). Same name-based identity also governs invoice and sales-order `refresh` targets, so the fix must cover all three. `createDocumentAssociations` (`documentActions.ts` ~2353) has no quote-target authz.
2. F002 `templateUsesComponentPricing` (secrets): PRESENT. `componentPricing.ts` L60 single boolean; `decideBundleLoad` gives `includeBundleComponentAmounts` boolean; `attachBundleComponentAmounts` (`models/invoice.ts` ~270-307) loads both `allocated_amount` and `rate`; `invoiceAdapters.ts` ~717 emits both; `getInvoiceForRendering` (`invoiceQueries.ts` ~863) returns raw `bundle_component_amounts` map. Also `pdfGenerationService.getInvoiceForRendering` ~1136 uses the same boolean (PDF is fine to carry both only if template binds both). Client portal `InvoiceDetailsDialog.tsx` ~284 consumes the raw map.
3. F003 `inlineDocumentImageUrls` (authz): PRESENT. `server-render.ts` L96; whole-HTML regex over `/api/documents/view/<id>`; `FileStoreModel.findById` (ambient tenant only) or `tenantDb` when `tenant` option set; no principal/document authorization. Called at `server-render.ts` ~291 from `renderTemplateAstHtmlDocument` when `options.knex` is set (callers: `pdfGenerationService` invoice/quote/sales-order, `documentTemplateActions` preview, `registeredDocumentPdfService`). The single-value helpers `inlineDocumentImageUrl`/`inlineTemplateImageSources` are field-scoped but also have no principal check. View route authz is `getAuthorizedDocumentByFileId` (`documentActions.ts` ~323).
4. F004 `renderHtmlToPdf` label (ssrf): PARTIAL. `labelPdfService.ts` L19-31 still `page.setContent(html)` with no `configureIsolatedPage`, no JS disable, no interception, no `prepareHtmlForIsolatedRendering`. Mitigation on main: the pooled browser now launches with `ISOLATED_RENDERER_BROWSER_ARGS` (dead socks5 proxy), which should block network egress, but JS still runs and nothing proves image URLs are rejected. Also used by `registeredDocumentPdfService.ts` L53 (second caller not named in the card).
5. F005 `BrowserPoolService.getBrowser` (ssrf): PARTIAL. `browserPoolService.ts` now launches with `ISOLATED_RENDERER_BROWSER_ARGS`; `generatePDFBuffer` (`pdfGenerationService.ts` ~1377) now uses a fresh browser context + `configureIsolatedPage` + `prepareHtmlForIsolatedRendering`. Residual: (a) pool is not itself the enforcement point, each caller must remember to configure the page (labels do not); (b) `server/src/services/browser-pool.service.ts` is a near-identical duplicate still launching with only `--no-sandbox` flags (no references found outside tests that mock the billing one; confirm and retire); (c) title escaping and Markdown sanitization covered under F007.
6. F006 `styleDeclarationToCss` (xss): PARTIAL/PRESENT at source. `react-renderer.tsx` ~L142 still concatenates raw values; `server-render.ts` ~L271-285 still interpolates CSS into `<style>`. The PDF path is mitigated downstream because `prepareHtmlForIsolatedRendering` re-parses and `applyRenderingResourcePolicy` removes `script`/`iframe` etc. and JS is disabled by `configureIsolatedPage`. Not mitigated: `PreviewSheetFrame.tsx` ~L106-116 renders `srcDoc` in an unsandboxed iframe (no `sandbox`, no CSP) = stored XSS in app origin; `saveDocumentTemplate` (`documentTemplateActions.ts` ~L102) and `saveInvoiceTemplate` (`invoiceTemplates.ts` ~L268) do not run `validateTemplateAst` (`schema.ts` L647); label/registered path (F004) has no sanitizer and JS enabled.
7. F007 `PDFGenerationService.getDocumentHtml` (xss): PARTIAL (likely fixed in the PDF path). `pdfGenerationService.ts` ~L1283-1370 now uses `escapedTitle` in `<title>`, runs `sanitizeEmailHtml` on the fragment, and `generatePDFBuffer` disables JS + intercepts requests. Implementer must confirm with regression tests (title breakout, raw `<script>` in Markdown, `<iframe>`), keep the feature and close with evidence.
8. F008 `normalizeImageSrc` (ssrf): PARTIAL. `react-renderer.tsx` ~L107 still returns any non-empty string; the PDF path now fetches remote images via `fetchPublicBytes` in `prepareHtmlForIsolatedRendering`, and non-data sources are stripped. Residual: label/registered path (F004) and the AST/render boundary itself still accept arbitrary `src`; `<img>` with `/api/documents/view/` stays authz-less (F003).
9. F009 `buildAstCss` (xss): PARTIAL, same shape as F006: `buildAstCss` (`react-renderer.tsx` ~L536-) and token/class CSS still raw-concatenated; mitigated only downstream in the PDF path.
10. F010 `toCsv` (injection): PRESENT. `SpendByBillingProfileReport.tsx` L78-82 only quotes `, " \n`; no formula neutralization. Other CSV writers exist (`packages/billing/tests/accounting/accountingCsv.test.ts`, `ticketExportActions.ts`, `csvFieldNormalizer.ts`): audit whether a shared serializer already exists before adding one.
11. F011 `resolveRemoteAssets` (dos): PRESENT. `isolatedRendering.ts` ~L115-155; per-render cache but no count/byte/deadline budget; each fetch capped only at 5 MiB / 5 s (`safeFetch.ts` L24-26); base64 expansion after download.
12. F012 `renderHtmlToPng` (dos): PRESENT. `renderHtmlToPng.ts` L53-65 `withTimeout` is `Promise.race` only; `prepareHtmlForIsolatedRendering` keeps running after the 6 s timeout; no AbortSignal; no in-flight preview dedupe.

- (2026-11-12) Review follow-up: F001 reuse requires key AND mime_type AND content hash (hash recorded at filing time); T002 linked to F001 only; added T015 (metadata escaping, allowlist preserves formatting), T016 (render-boundary image src, data:image validation, remote redirect/loopback rejection), T017 (preview-path AST validation), T018 (PNG count/byte budgets); T006/T007/T008/T012/T013 clarified. PRD gained "Scope, coherence and delivery slices" (superseded below).

## Discoveries / Constraints

- (2026-11-12) `renderHtmlToPng` and `generatePDFBuffer` both rely on `prepareHtmlForIsolatedRendering`; a budget added in `resolveRemoteAssets` (F011) fixes both once the signal is threaded through (F012).
- (2026-11-12) `ISOLATED_RENDERER_BROWSER_ARGS` includes `--proxy-bypass-list=<-loopback>`: confirm with a real Chromium test that loopback is truly blocked (the proxy bypass list syntax `<-loopback>` means "do NOT bypass loopback", which is what we want).
- (2026-11-12) Renderers in play: `pdfGenerationService.generatePDFBuffer` (isolated), `labelPdfService.renderHtmlToPdf` (NOT isolated; also used by `registeredDocumentPdfService`), `renderHtmlToPng` (isolated, own browser launch), `server/src/services/browser-pool.service.ts` (unused duplicate).
- (2026-11-12) Integration tests that mock `browserPoolService` exist (`labelsPrintNoSideEffects`, `projectStagingLabels`); keep the exported surface stable or update mocks.

## Commands / Runbooks

- `grep -rn "LEVERAGE:" packages/billing/src/services` to find the browser-pool duplication marker.
- Real-Chromium SSRF test: serve a loopback HTTP server returning a secret, render HTML referencing it via `<img>`, `<iframe>`, CSS `url()`, then assert the secret never appears in `pdftotext` output and the server saw 0 requests.
- Plan coverage: `python3 <scratchpad>/coverage.py 2026-11-12-security-render-pipeline-hardening @render-pipeline-hardening`.

## Links / References

- Standards: `docs/AI_coding_standards.md`
- Source cards: see `PRD.md` "Source cards" and `source-findings.md`.
- Sibling plan for related quote authz: `ee/docs/plans/2026-11-12-security-quote-lifecycle-integrity-authz/`.

## Open Questions

- Should remote (non-document) images remain supported in invoice/quote templates at all? Default in this plan: allow only data:image and authorized document images at the AST boundary; remote http(s) only through `fetchPublicBytes` inlining. Product decision if any tenant relies on arbitrary remote logos.
- Generation-key column: new column on `documents` vs. a side table. Default: nullable column `generation_key` with partial unique index (tenant, generation_key) WHERE NOT NULL. Confirm Citus distribution-column compatibility when authoring the migration.

- (2026-11-12) Coherence review: the earlier "six independent slices / may split into separate cards" framing contradicted the single-PR requirement. PRD section rewritten as ONE PR with one mechanism (the render pipeline as a closed, principal-aware, bounded boundary from tenant-authored input to delivered output); F001 (output identity), F002 (what the view-model stage emits) and F010/F018 (export serializers) stay in the group as the outbound edge of that mechanism. The migration is the first commit of the same PR; the portal view-model change ships with its consumer. The ordered commit list is for review/bisect only, not separate releases.
- (2026-11-12) Review follow-up: added T019 (remote-image MIME and size limits, link-local/metadata 169.254.x rejection; F008), T020 (class values and style tokens, structural-delimiter rejection across properties; F009), T021 (audit and routing of other CSV writers; F018); T016 extended with link-local/cloud-metadata targets.

## Draft implementation on ecd1fe7b1a

- The CE migration adds the nullable key and a dedicated SHA-256 column. The partial index includes the Citus distribution column. Both columns are new and therefore excluded from the index for every existing row, including historical parent-heap rows.
- Executed migration up and down in a temporary PostgreSQL database with a fresh documents fixture. Legacy rows and duplicate null keys survived. Same-tenant duplicate non-null keys returned SQLSTATE 23505, and different tenants accepted the same key. Rollback removed both columns and preserved the rows. Local Postgres has no Citus extension. Full schema and Citus validation are pending.
