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

### Finding dispositions at the checkout baseline

The checkout started at `ecd1fe7b1a`. These line references are to that commit.

| Finding | Baseline and disposition |
| --- | --- |
| F001 | `packages/billing/src/services/pdfGenerationService.ts:621` still selected by document name. The filing transaction now reserves a tenant-qualified source/variant/decision key. A reused row and its external file both need PDF MIME and a matching SHA-256. New rows supersede invalid keys while preserving association history. |
| F002 | `packages/billing/src/lib/invoice-template-ast/componentPricing.ts:60,89-92` returned one boolean. The query now selects the authorized detail columns independently. The client action serializes derived component rows without the raw map. |
| F003 | `packages/billing/src/lib/invoice-template-ast/server-render.ts:407` still substituted URLs across the full HTML text. The renderer now captures only evaluated image-node sources, including row-scope bindings. The resolver checks the explicit tenant and principal before opening storage. |
| F004, verify first | `packages/billing/src/services/labelPdfService.ts:43-51` already prepared HTML and configured an isolated context at baseline. Labels and registered documents used a separate lifecycle. Both now use the shared factory. |
| F005, verify first | `packages/billing/src/services/browserPoolService.ts:16` already supplied the dead-proxy arguments. The server pool remained duplicated and page isolation depended on each caller. The unused pool was removed. Scheduled reports and preview pagination also moved through the factory. |
| F006, verify first | `packages/billing/src/lib/invoice-template-ast/react-renderer.tsx:165,720` emitted declarations verbatim. `packages/billing/src/components/invoice-designer/preview/PreviewSheetFrame.tsx:133` had no sandbox. The markup builder escapes stylesheet text, validates values, and adds CSP. The frame retains same-origin for layout measurement. |
| F007, verify first | Already mitigated at `packages/billing/src/services/pdfGenerationService.ts:1557-1559,1587,1617`. The only interpolated document metadata is the title, which is escaped in the head and body. Markdown and BlockNote both converge on the HTML sanitizer. Existing Chromium export tests protect the title, real document formatting, image policy, and isolated contexts. |
| F008, verify first | `packages/billing/src/lib/invoice-template-ast/react-renderer.tsx:142` accepted arbitrary schemes. The server prepass limits images to verified inline data, authorized document images, and public raster responses fetched through safeFetch. |
| F009, verify first | Saves at `packages/billing/src/actions/invoiceTemplates.ts:279` and `packages/billing/src/actions/documentTemplateActions.ts:141` skipped validation. Class and token string values bypassed contextual checks. Save and preview now use the same schema. Stored templates omit invalid style declarations during rendering. |
| F010 | The spend writer had already moved to `downloadCsv` at `packages/billing/src/components/billing-dashboard/reports/SpendByBillingProfileReport.tsx:205`. The UI helper at `packages/ui/src/lib/csv.ts:36,46` guessed numeric columns from string content. The report now declares decimal columns and shares the core formula guard. |
| F011 | The core PDF resolver at `packages/core/src/lib/rendering/isolatedRendering.ts:141` had no aggregate budget. Both PDF and PNG now use one implementation for count, bytes, encoded output and cancellation. |
| F012 | The baseline PNG path at `packages/documents/src/lib/renderHtmlToPng.ts:344,505` already had count and byte limits. It lacked shared cancellation and document-level deduplication. PNG fallback waits for the cooperative fetch to settle. Handler registry deduplicates by tenant and document and releases entries after success or failure. |

### Implementation decisions and compatibility

- The default resolver budget is 64 distinct sources, 16 MiB downloaded, 16 MiB emitted as encoded image data, 5 MiB for one image, five seconds for one fetch and six seconds across the resolution pass. Each data-URI reference is charged even when the source was downloaded once. Image elements have priority over optional CSS resources. A bounded transfer can finish with a placeholder or omit the image, depending on the output path.
- Public HTTP(S) assets go through safeFetch with the raster MIME and signature checks. Local document assets use tenant-scoped file lookups, the public tenant-logo predicate shared with the file route, or `getAuthorizedDocumentByFileId`. Authorized stored SVG branding is retained only in an image context and must pass the image checks. Browser-side requests are intercepted.
- A signed quote acceptance and jobs without an authenticated initiating user render under a logo-only service principal for document references. The user FK still identifies the actor who owns the filed artifact. Quote-line pictures are generated preview derivatives referenced by an already authorized quote. Their render prepass applies the shared resolver bounds.
- Paged.js is installed trusted code and needs native DOM callbacks for layout. The factory loads sanitized HTML with JavaScript disabled and a script-denying CSP, then allows DevTools to evaluate that installed code. The exported HTML has no paginator script tag. The interactive preview retains same-origin so frame-height measurement works.
- A deliberate refresh or an invalid existing key retires the previous row's reuse identity in the same transaction that files the replacement. The document stays associated. Signed decision mail checks the attachment bytes before delivery. Legacy association-based downloads still locate previously issued files without inferring provenance from their names.
- The portal's `bundle_components` data contains template-facing `total` and `unitPrice` values only when permitted. Those values derive from `allocated_amount` and `rate`, respectively. Unit prices remain absent for bundle-basis items. Operator reads retain the full raw map.
- A CSV text value resembling a signed decimal still gets the formula guard. Numeric preservation requires a typed number or a declared decimal column. This matters for expense and credit exports, including amounts provided as decimal strings. Invalid numeric values fail before producing a CSV.

### CSV writer audit

The following production exports share `packages/core/src/lib/csvParser.ts` via `serializeCsvRow`, `serializeCsvCell`, `unparseCSV`, or the UI document serializer.

- Billing profile spend, A/R aging, inventory value, scheduled reports and report-hub downloads route through `packages/ui/src/lib/csv.ts`. Asset audits use its `csvLine` helper at `packages/assets/src/components/audits/AssetAuditDetail.tsx:240-242`. Client-portal usage builds its heterogeneous sections with explicit amount columns in `packages/client-portal/src/components/billing/usageExportCsv.ts`.
- Ticket and project-task exports use the serializer in `ticketExportActions.ts` and `projectTaskExportActions.ts`. Client, contact, co-managed queue, and software inventory exports use `unparseCSV`. The server CSV utility delegates its writer to core.
- QuickBooks CSV and Xero invoice CSV use `packages/billing/src/services/accountingCsv.ts` with declared decimals. Xero client synchronization uses `unparseCSV` in `packages/integrations/src/services/xeroCsvClientSyncService.ts:341`. `packages/integrations/src/lib/csvFieldNormalizer.ts:149-220` only normalizes import headers and validates required columns.
- API invoice, contact, asset, project, time-entry and timesheet downloads are routed through core. Price-book exports, migration reports and downloadable migration bundles, stock-unit exports, workflow audit/run exports, Entra history and Stripe customer-ID proposals are routed as well.
- Import transports preserve the original field values. `shared/lib/recordsImport/file.ts:27-45` writes the server-side staging input and reads it back at lines 101-117. `packages/inventory/src/lib/recordsImport/openingBalanceRows.ts:106-131` normalizes an uploaded CSV for the same ingestion path. `packages/migration-sources/src/framework.ts:274-304` writes `.partNNNN` connector feed parts for conversion. The authorized source-file endpoint at `server/src/app/api/migrations/[jobId]/sources/[fileId]/route.ts:61-77` returns those raw artifacts and original uploads for replay. `packages/migration-connectors/scripts/benchmarkConversion.ts:157` writes generated benchmark data. Development translation utilities and SQL-identifier escaping are outside tenant-facing CSV exports.

#### Export-boundary evidence

The writer contract pins the original 28 call sites and the co-managed queue's server adapter. The tests below run the writer and parse the actual CSV response, attachment, download, or returned artifact. Each text-bearing export lane supplies all six leading characters (`=`, `+`, `-`, `@`, tab and carriage return) with a comma and double quotes. Where the format declares numbers, the tests check the resulting decimal or integer text.

| Writer boundary | Behavioral suite |
| --- | --- |
| QuickBooks and Xero invoice files via `accountingCsv.ts` | `packages/billing/tests/accounting/accountingCsv.test.ts` |
| Catalog price book download | `packages/billing/tests/priceBookCsv.test.ts` |
| Ticket and project task downloads | `ticketExportActions.csv.test.ts`, `projectTaskExportActions.test.ts` |
| MSP clients, contacts, software inventory | `clientActions.listLogos.test.ts`, `contactActions.workArrangement.test.ts`, `ClientSoftwareView.test.tsx` |
| Xero contact synchronization | `xeroCsvClientSyncService.emailSummary.test.ts` |
| Stock units, inventory value, asset audit | `StockUnitsManager.csv.test.tsx`, `inventoryValueCsv.test.ts`, `AssetAuditDetail.test.tsx` |
| Client portal hours, usage and bucket history, segments and charges | `usageExportCsv.test.ts` |
| Asset checkout ledger | `checkoutLedgerCsv.test.ts` |
| AMP spreadsheet bundle | `server/src/test/unit/migrations/csvBundle.test.ts` |
| Migration preflight, outcome, deferred prices, single and paged exclusions, REST report | `migrationReportCsv.test.ts`. The service and server CSV adapter are exercised by these actions. |
| Price book import report | `priceBookMarketplacePreviewFailClosed.test.ts` |
| Report document downloads, spend by billing profile, A/R, scheduled attachments | `csv.test.ts`, `csvWriterContract.test.ts`, `arAgingCsv.test.ts`, `reportScheduleSendHandler.test.ts`. The scheduled document, client service summary and report-hub suites exercise the same output with typed negative values, labelled rows and deferred revenue decimals. |
| Asset, invoice, project and time-sheet REST CSV responses | `apiAssetReadAuthorization.test.ts`, `apiInvoiceController.recurringAuth.unit.test.ts`, `apiProjectRedactionResponses.test.ts`, `timeSheetReadRoutes.test.ts` |
| Contact, project and time-entry API service CSV branches | `csvServiceExports.test.ts` |
| Co-managed ticket queue | `customerTicketsRows.test.ts` |
| Workflow audit, run, run-log and event CSV | `workflow-audit-csv.test.ts`, `workflow-runtime-v2-simulate.test.ts`. The event action also verifies its JSON output preserves the original field. |
| Entra history | `entraConsoleModel.test.ts` |
| Stripe proposal seeding | `stripeCustomerProposalCsv.test.tsx` exercises the real matcher and the assisted preview. Its six prefixed customer names are absent from the CSV. Client and billing profile UUIDs come from Alga, and customer identifiers come from Stripe. All three identifiers survive preview. |

Fixed examples in the client, contact, project-task, ticket opening-balance and tax import templates have no tenant-authored inputs (`clientActions.ts:1544-1588`, `contactActions.tsx:1087-1134`, `phaseTaskImportActions.ts:71-156`, `ticketImportActions.ts:14-99`, `ImportOpeningBalances.tsx:39-46`, `ApiCSVAccountingController.ts:508-521`). Stripe seeds IDs only (`StripeCustomerImport.tsx:108-113`, `StripeCustomerImportService.ts:102-113,138-149`, `StripePaymentProvider.ts:267-270`, `stripeImportClassifier.ts:403-404`). The core guard still applies to that row.

The failed-contact CSV uses the spreadsheet serializer. The dialog's **Retry failed records** action sends the original values and row numbers through the records-import transport with the original duplicate-handling option. `ContactsImportDialog.tagsPresence.test.tsx` reads the downloaded Blob and the retried upload to verify all six formula prefixes, quoted text, signed phone numbers and optional tags. Import staging and raw migration source files also require exact values.

### Verification and environment

- The provenance migration passed both PostgreSQL 15 and a disposable single-node Citus 12.1 run with an existing distributed-table row, same-tenant key collision, cross-tenant key reuse and down migration. The full-schema billing suite also migrated a clean test database with this change.
- PostgreSQL filing coverage exercised concurrent signed artifact filing, a null-key legacy association, the returned SHA-256, and fresh filing after content or MIME changes. The migrated-schema invoice suite verified total-only, unit-only, quantities-only, and MSP payloads through the invoice read path.
- The first CE build stopped at the protected Seattle tenant-secrets directory. A retry in a private mount namespace mapped an empty directory over that path and completed successfully. The host directory and its permissions were preserved. The first EE build overlapped the CE build lock and exited. The separate Webpack retry exhausted a 9 GiB heap. The Enterprise Turbopack fallback uses the private mount and a separate output directory.
- The Seattle production backend was already running at checkout entry. It was stopped with `alga-workspace-stack stop server`. Direct Chromium and PostgreSQL fixtures did not use it.

### Test-to-evidence map

| Requirements | Executable evidence |
| --- | --- |
| T001–T002 | `generatedDocumentProvenance.db.test.ts` verifies exact key reuse, concurrent filing, legacy names on all three entity types, incorrect MIME and changed bytes. `exportArtifactExposure.integration.test.ts` exercises reserved fields on ordinary create, update and association actions. The migration ran on PostgreSQL and Citus. |
| T003–T004 | The client cases in `invoiceBundleComponentRows.integration.test.ts` ran against a migrated database. `childRows.test.ts` and `standardTemplates.bundleQuantities.test.ts` cover the exact field sets, nested rows, and a renamed row binding with interpolation arguments. |
| T005 | `server-render.inlineImages.test.ts` verifies the real document authorization helper is called with the principal, tenant and file ID. `generatedDocumentProvenance.db.test.ts` also reads actual tenant-scoped database rows with a controlled authorization dependency and compares authorized, denied and cross-tenant output. |
| T006–T007 | `registeredRenderingBoundary.test.ts` calls the production label PDF renderer and registered-document service. A local fixture checks image, CSS, frame and script resource requests. Poppler verifies expected visible text, absent canary text and the embedded public image. The registered AST also exercises a stored local source. `pdfDocumentImages.pdf.test.ts` and `pdfGenerationService.ssrf.test.ts` cover stored Markdown and BlockNote rendering. |
| T008–T010 | `templateActionValidation.test.ts`, document template action tests and `templateCss.test.ts` check validation, omission in legacy ASTs, CSS and CSP. `PreviewSheetFrame.test.tsx` checks the actual iframe sandbox and height update. Real Chromium pagination tests compare the measured sheets to the printed pages. |
| T011 | `csvWriterContract.test.ts`, `csvParser.test.ts` and accounting export tests exercise guarded text and retained negative numeric amounts. |
| T012–T014 | `renderHtmlToPng.test.ts` checks source deduplication, count and byte caps, a timeout that waits for the cooperative fetch, and PNG output. `DocumentHandlerRegistry.preview.test.ts` checks tenant-scoped in-flight cleanup. `isolatedRendering.contract.test.ts` verifies that only the core boundary creates production Chromium pages. |
| T015 | The metadata case in `pdfGenerationService.ssrf.test.ts` parses the escaped title and heading and checks supported Markdown structure. Existing Chromium cases verify document content still renders, including embedded images. |
| T016 | `registeredRenderingBoundary.test.ts` calls `PDFGenerationService.generatePDF` with invoice, quote and sales-order records and stored template fixtures. It checks resolved HTML image sources, visible PDF text, embedded PNG, JPEG, GIF and WebP images and zero loopback requests. The safe-fetch transport stub verifies direct and redirected loopback, private, link-local and metadata destinations are rejected before a transport call to those destinations. `safeFetch.test.ts` exercises the broader address and redirect policy. |
| T017–T020 | Invoice and document preview tests compare the save and preview error paths. The real PNG tests cover each limit override. Core transport tests cover redirected addresses, over-limit responses, and wrong MIME. CSS tests cover class and token paths, valid serialization, and malformed values across color, width and font family. |
| T021 | The export-boundary matrix above records the serializer and replay cases. The behavioral suites parse the resulting files and verify text safety, quoting and declared numbers. The writer contract retains the check for local quoting helpers in billing, tickets and accounting. |

### Executed checks

- `npm -w @alga-psa/billing run test` with the invoice AST, registered templates, label batches, export, document template, signed-finalization and accounting selectors ran 731 passing tests across 78 files. A follow-up targeting the subsequently affected rendering and provenance suites ran 91 passing tests across eight files.
- Direct Vitest workspace selections passed 133 core, 23 documents, 32 client-portal CSV, nine UI CSV and ten ticket tests. PostgreSQL passed four generated-provenance and document-image cases, eight document action/share cases and two template-gated client invoice cases. The invoice path selection skipped nine unrelated fixture cases.
- Package builds passed for core, types, billing, documents, inventory, jobs and projects. The client-portal and tickets workspace build scripts invoke tsup without inputs. Their source is compiled through the application build. No package build configuration was changed to compensate.
- The first billing typecheck exhausted the default heap. With more memory it passed, including the tooling test check. The documents and UI typechecks passed. The first client-portal typecheck found that the CSS grammar declaration was not visible through source imports. The billing module now explicitly references it.
- The CE application build passed after the private-mount retry. The first server typecheck exhausted a 10 GiB heap and was retried with 16 GiB. The EE build was retried in a distinct output directory after its first attempt met the CE build lock.
- The final client-portal, billing (including tooling), and documents typechecks passed. The larger server check reached source diagnostics and caught an out-of-scope label principal variable and an impossible CSV value type guard. The label route now binds its renderer dependency to its authenticated principal. The stock-unit exporter serializes the already formatted row directly. A further server typecheck was started on those corrections.
- The stored-source, preview rendering and CSV confirmation run passed 62 cases. The expanded CSV audit passed 34 cases, including contract checks for 27 writer entry points. The document permission lane passed all eight app-independent database action tests, including attempted writes to reserved provenance fields.
- `NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck` passed twice after the label and inventory corrections. The second check included the deferred-price CSV decision. `labels.printLabels.test.ts` passed all 45 cases.
- The added CSV lanes passed billing A/R and writer contract (48 tests, including 28 writer call-site checks), inventory value (11), projects (10), workflow audit (13), asset audit (44), integration CSV normalizer and Xero contact export (16), client CSV columns and software inventory (13), Enterprise Entra (34), and the server migration bundle, preflight and price CSV lanes (39). A fixture initially used a negative AMP catalog price, which the existing schema rejects. The corrected fixture checks typed catalog amounts and inert unparsed source values. Negative amounts are exercised in the accounting, A/R, inventory value and bundle tests.

### Recovery verification

- T021 passed the 29-entry writer contract and the boundary suites above. The server lane passed 145 tests across ten files. The recovery lanes passed 577 tests across 16 suite runs. Billing passed 76, client and contact paths 33, inventory 12, client portal 49, workflow exports 34, and Enterprise Stripe and Entra 58. Core CSV, UI CSV, projects, tickets, Xero synchronization, asset audit and checkout exports, scheduled document and client service summary serialization, and report-hub suites also passed.
- The prior Chromium, PostgreSQL and Citus evidence still applies to T001–T020. The recovery edits affect CSV formatting and fixtures. The migration and Chromium runtime were outside that change. The copied findings match the board file byte for byte.
- Recovery typechecks passed for clients, inventory, billing and its tooling tests, documents, client portal, UI, jobs, projects, integrations, tickets, reporting and Enterprise workflows. The standalone server typecheck passed with `NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck`. Nx completed all 74 Enterprise dependency build tasks, including cached tasks.
- The first recovery Turbopack build was stopped at roughly 25 GiB resident memory during compilation. The sequential Webpack retry used the EE CI settings and exited 1 with a V8 heap limit failure at 18 GiB. The retry reached no source diagnostic. Build outputs were held in separate directories under the ignored `server/.next` tree. The tenant secret directory was masked only inside the build mounts.
- The cold Enterprise Turbopack build used the prebuilt dependency graph, one Next page-data worker, three native tasks and temporary swap. It completed compilation, generated all 78 static pages, wrote the build ID and route manifest, finished cache persistence and exited 0. The complete log is `/tmp/alga-ee-turbo-final.wIalye/build.log`.
- The EE workflows output guard passed against `server/.next/render-ee-turbo-final`.
- The copied-cache Community rerun was stopped during compile after cache I/O slowed progress. A cold Community Turbopack build with cache persistence disabled inside the private mount compiled in 4.9 minutes, generated all 78 static pages, wrote the build ID and route manifest, and exited 0. The complete log is `/tmp/alga-ce-cold-final.lex8JN/build.log`.
- The temporary swap file was removed after both builds. The incomplete dispatch output was moved under the ignored `server/.next` tree. The tracked Next.js configuration and the tenant-secrets directory permissions were preserved.


### Review follow-up verification

- The contact import dialog passed 19 tests. The failed-record CSV is formula-safe across all six prefixes. Direct retry preserves the original values in the machine upload.
- The billing regression lane passed 54 tests across five suites, including the five production-entry Chromium cases. The core lane passed 133 CSV, safe-fetch and renderer contract tests.
- Both project staging label integration cases passed on PostgreSQL with the requesting user as the manifest principal. The app server was outside the test path.
- The clients package typecheck passed. Both edition build results above apply to the preceding draft revision. This follow-up used targeted suites and the clients typecheck.

### Provenance rollout and contact locale repair

- Baseline `de00dd7d443cffe464de3090ded4d296db8d38dc` failed migration lint on R1 and two R7 findings. Replaying the baseline migration on PostgreSQL raised duplicate-column SQLSTATE `42701`. The enforced locale scan reported `contactsImportDialog.results.retryFailedRecords` as the sole missing English key.
- Each nullable column now has its own existence guard. The migration builds the tenant-qualified partial index concurrently outside a transaction. It checks the PostgreSQL catalog for an invalid index and drops that index concurrently through the coordinator before rebuilding. Rollback can remove a partial schema and preserves historical documents and their associations.
- The provenance suite runs the migration against disposable PostgreSQL 15.20 and Citus 12.1.6 on PostgreSQL 16.6. The Citus fixture uses a single node with four shards distributed by `tenant` and colocated document associations. A deliberate duplicate causes a real concurrent index build to fail. After removing the synthetic duplicate, retry and rollback/reapplication verify index validity and enforcement. The Citus test checks all four shard indexes. Portal reads still resolve the original issued file through its association, while generation requires valid provenance.
- The English contact retry label resolves from `msp/contacts`. The locale consistency gate also requires the same key in nine translated packs and two generated pseudo-locales. Production namespace loading and i18next resolved the label in all 12 packs. The contact component regression checks all six formula prefixes in spreadsheet downloads and verifies the retry submits the exact staged values. The signed quote unit fixture now supplies the recorded decision, PDF MIME and storage hash required by the existing production path.
- The migration self-tests passed all 57 cases. File-level lint and change-set lint against refreshed `origin/main` at `f3594d9066e527bd36c91f85d5831eec0813e344` reported zero violations. The PR's existing merge ref used base `2538a4e3de50cfc07d5f57cfe23de4f8a4a7b1f8`. A temporary checkout of that ref with the repaired migration passed the CI baseline resolver and migration lint. The English key scan and translation consistency check passed with enforcement enabled. The glossary, template parity, hard-coded English and translation tooling checks also passed.
- The provenance suite passed 10 tests on each database. A separate Knex `latest → rollback → latest` run passed on both engines and preserved the historical fixture. The PostgreSQL document action and association suites passed 20 tests, including writes to reserved fields. The contact, document download and signed quote selection passed 120 tests, including all 19 contact import dialog cases.
- The rendering selection passed 35 tests, including Chromium runs for the document, label, registered-document, invoice, quote, sales-order and PNG preview paths.
- Clients, documents and billing typechecks passed, including billing tooling tests. The standalone server typecheck passed with `NODE_OPTIONS=--max-old-space-size=16384`. Community and Enterprise Turbopack builds both exited zero and generated 78 static pages. The build results cover the repair's executable sources. The final parity additions are public locale assets copied separately for deployment and verified through the production namespace loader. The contact dialog suite passed all 19 tests again after those additions.
