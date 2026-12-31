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

### Render deadline, quote budget, label branding and provenance repair

- The render asset resolver bounds the wait for non-cooperative dependencies as well as passing abort signals. A late DNS result cannot start transport. Late responses and storage streams are destroyed. The resolver ignores late bytes, stops admitting sources after the deadline and clears its timers.
- Quote PDF generation opens one resolver before reading line images and uses it through HTML preparation. Quote line derivatives use a different authorization scope from original template document URLs. The resolver reuses a line file across repeated bindings, charges each emitted inclusion and transfers already charged inclusions to final HTML. Six Chromium cases cover count, downloaded bytes, expanded output, exhausted and remaining time, and deduplication.
- The label renderer retains the original source until the server supplies authorized image bytes. The name fallback uses the outcome of the logo lookup. Poppler rasterization confirmed the SVG and PNG logos in standard ticket labels. Text extraction confirmed fallback for missing, unauthorized, invalid, unavailable and loopback sources. The loopback listener received zero requests.
- The provenance tests use ordinary StorageService.uploadFile uploads with local on-disk PDFs, external file records, client visibility and both entity and client associations. Each fixture satisfies the pre-provenance name and association predicates. The delivery case uses the actual accepted-decision, generation, selection and mail-claim paths with a captured transport. It replaced the stored PDF after selection, verified that no email was sent, then verified the exact refiled bytes and hash on retry. The suite also verifies legacy issued-file selection, reuse of valid artifacts, and replacement after MIME, byte or provenance changes.
- Red-before-green comparison on PostgreSQL 15.19 copied only findStoredPdf from 62efa166f5dcf6339d3d7675f9f6be01404970cf into an isolated copy of the current service. The test fixture and working branch kept the current schema and generation code. The run exited 1 with four assertion failures and 20 filtered cases. Signed quote and both refresh tests returned the competing upload's document ID. The delivery test failed at its initial selection assertion for the same reason. The normal production import passed all four cases in the full run.
- The focused selection passed 152 tests across generated provenance, shared rendering, safe fetch and PNG preview. The same 24 database-backed cases passed on Citus 12.1, including migration retry and rollback, file-backed provenance, and real Chromium output. The application server was outside the verification path.
- An isolated split-budget comparison gave line and template fresh copies of the configured limits and opened a fresh default scope for final HTML. It exited 1 with all six quote cases failing. The count and expanded cases admitted an extra final HTML image, the download case admitted both the template and final HTML images, and the deadline cases continued into later stages. With one scope, the final HTML prints a placeholder when its image is refused by the shared budget.
- The isolated provenance comparison used the Vitest node project with the signed-identity, same-name refresh and delivery tests selected. The red log SHA-256 is 310f3e093dac86ccbbf7dcd848a832b6d4d208ea2f04fdae0452d1ae32fdeabb. The split-budget red log SHA-256 is c26c66b38d7cb80d5a14d5c859beeb3cd8c81dce2d7e161ff08c9266143fc3ec. Both temporary comparison modules were removed.
- The surrounding run passed 1,446 tests across 131 files, with two filesystem-secret tests skipped, and included all 20 signed-quote finalization unit tests. Core, storage, documents, billing and billing tooling typechecks passed. The server typecheck passed on the committed repair with NODE_OPTIONS=--max-old-space-size=16384.
- The executable repair is a03ea00b748b8c8f67eaa16ab0d6fb1de5759db0. After rebuilding the prebuilt dependency graph, the offline Community Turbopack build exited zero and generated all 78 static pages. The final output contains the Community workflows stub and the repaired budget-placeholder guard. The protected tenant secrets directory was masked only inside the build's private mount namespace.
- The offline Enterprise Turbopack build also exited zero and generated all 78 static pages. Cache persistence was disabled inside the private mount for that build. No application server was started or used. The final standalone selection passed 45 neighboring PDF, PNG, isolation, worksheet and finalization cases.

### Shared-deadline ownership and private quote images

- The shared timer owns expiration when the remaining render time is the tighter limit. The transport receives the rounded-up remainder. The PNG regression starts a stalled storage acquisition half a millisecond into a fake-clock tick, verifies no second source starts before or after expiration, and releases the stream after fallback to confirm destruction without a read. A separate test verifies that a genuinely shorter per-asset timeout still allows the next source.
- Quote templates receive a render-local opaque reference per file. The asset cache retains the bytes, and resolving the reference as an image charges each inclusion. The quote regression binds the same picture repeatedly as text, rich text and alt text while printing two image nodes. Only the two image sources serialize the JPEG payload, and the source file is read once.
- The follow-up passed 178 surrounding tests, both deterministic timer cases, and all 24 provenance and rendering cases on each of PostgreSQL and Citus. The database cases include visible SVG and raster branding, file-backed provenance and delivery-byte checks.
- Community and Enterprise Turbopack builds exited zero and generated all 78 static pages using the follow-up executable sources at 4bb20edd7081b6bf3e3e5c0b81d5bc789220ddc1. The emitted bundles contain the opaque quote image references, and both edition workflow guards passed.
- Core, storage, documents, billing, billing tooling and server typechecks exited zero. Verification used standalone test runners and offline builds.

### Issued download and delivery review

| Finding | Implementation and executable coverage |
| --- | --- |
| Invoice downloads (F001, T001) | `downloadClientInvoicePdf` selects the tenant’s published, associated invoice key and returns the verified bytes and document ID. The PostgreSQL and Citus fixture issues a real PDF, adds a newer upload, changes the stored bytes and both MIME records in turn, then changes invoice ownership. An independent historical fixture keeps its stored bytes and never renders. |
| Quote downloads (F001, T001) | `downloadClientQuotePdf` reads the newest sent generation. Each send has a distinct UUID. The signed copy keeps its decision ID. The database test adds a newer same-name upload, checks the selected bytes, and leaves a historical-looking copy on file while testing invalid MIME, bytes and identity. Portal unit cases still deny draft and other-client quotes. |
| Invoice mail (F001, T001) | The queued handler and immediate action pass the filing result to `readGeneratedPdfForDelivery`. The handler tests replace the stored bytes, change the storage MIME, remove the file and simulate a filing exception. Each failed attempt sends zero messages and publishes zero documents. Recovery sends the expected bytes once. The database invoice case verifies real file bytes at the same delivery boundary. |
| Client invoice preview (F003, F011, F014, T005, T012) | `getClientInvoicePreview` runs logo and template resolution in one scope. The real action tests share count, downloaded bytes and expanded output. The same source resolves once, including across document URL aliases, and each serialized inclusion consumes output. Both deadline cases share a signal and prove that expired work cannot start another read. |
| Browser preview isolation (F006, F009, F017, T010) | `previewPagination.pdf.test.ts` builds the normal preview document, paginates it, and mounts the real `PreviewSheetFrame` in standalone Chromium. The marker runs in the positive control. It stays inert with CSP alone, the sandbox alone, and the production combination. The test checks the actual iframe content, sheet numbering and measured height. `PreviewSheetFrame.test.tsx` retains the structural check. |
| Filing before delivery (F001, T001) | Both database fixtures capture a readable rendered PDF at association insertion, reject the insertion, and verify that filing rolls back. The sales-order action returns a filing error with zero sends, then files, attaches and publishes one copy on recovery. The invoice handler checks the matching job status, no send or publication on error, and one verified message after retry. |

Historical lookup uses the server’s reserved storage paths and original file-store names. Document display names and folders can change after issuance. A missing or unreadable expected file, wrong MIME, failed digest, invalid relevant key, or ambiguous historical association ends the download attempt. A truly absent issued copy can be generated. Pre-provenance files have no independent original digest or cryptographic binding to their initial association. An import, reassociation or change to the billing record’s expected original filename may require manual review. Retired artifacts with a digest retain the integrity check.

### Filing failure capture in Prepare Human Review

Use a disposable PostgreSQL review tenant and a captured outbound mailbox. The pre-existing guide and recordings cover earlier flows. This repair adds standalone evidence. The UI and mailbox captures below require the running review application.

| Fixture | Initial state and action | Failure and recovery |
| --- | --- | --- |
| Invoice | Create one manual invoice for the test client with a deliverable test billing contact. Finalize it. Use a new invoice with no previously issued or filed copy, no earlier delivery and no external delivery owner. Open Billing → Invoicing → Finalized, then **Send email**. Use **Schedule** in **Send invoice email** to exercise the job handler. | In **Job History** (`/msp/jobs`), capture the failed attempt and the message `Failed to process Invoice #<number> for <client>: review fixture: document filing refused`, allowing the database driver’s SQL context around the final phrase. After cleanup, let the pending retry finish or schedule once after the failed job is terminal. On **Send** instead of **Schedule**, the immediate path shows `Failed to send 1 invoice` and records the cause in server logs. Retry via the same dialog. |
| Sales order | Create and confirm one sales order for the same test client. Use a fresh order with one valid item and no filed confirmation or prior message. In **Sales Orders** (`/msp/inventory/sales-orders`), open the row menu and select **Email confirmation to client…**. Confirm the send. | Capture the toast `The order confirmation PDF could not be filed or verified. No email was sent. Please try again.` and the failure response from `POST /api/inventory/sales-orders/<id>/email-confirmation`. After cleanup, use the same action once. Capture `Confirmation emailed to <recipient>`. |

Install the following temporary trigger **only in the disposable review database**. Set the three `psql` variables to the fixture tenant, invoice ID, and sales-order ID. The trigger runs after the renderer, upload, external-file creation and document insert have succeeded. Its exception rolls back the filing transaction. The service retires the failed upload after rollback.

```sql
BEGIN;
CREATE FUNCTION public.render_delivery_review_block() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  artifact record;
BEGIN
  SELECT d.file_id, d.file_size, d.generation_sha256
    INTO STRICT artifact
    FROM public.documents d
    JOIN public.external_files f ON f.tenant = d.tenant AND f.file_id = d.file_id
    WHERE d.tenant = NEW.tenant AND d.document_id = NEW.document_id;
  RAISE LOG 'PDF rendered and uploaded before refused filing, file %, bytes %, digest %',
    artifact.file_id, artifact.file_size, artifact.generation_sha256;
  RAISE EXCEPTION 'review fixture: document filing refused';
END;
$$;
CREATE TRIGGER render_delivery_review_block
BEFORE INSERT ON public.document_associations
FOR EACH ROW
WHEN (NEW.tenant = :'review_tenant'::uuid AND
      ((NEW.entity_type = 'invoice' AND NEW.entity_id = :'review_invoice'::uuid) OR
       (NEW.entity_type = 'sales_order' AND NEW.entity_id = :'review_sales_order'::uuid)))
EXECUTE FUNCTION public.render_delivery_review_block();
COMMIT;
```

- During each failure, capture the database log with the rendered object’s positive byte count and recorded digest. Capture the action or job error, zero associated filed PDFs, and zero matching mailbox messages. The standalone fixtures independently parse the staged PDF before the injected failure.
- Remove the trigger and function before the successful attempt. The trigger and function use a dedicated name so the cleanup leaves normal database behavior in place.

```sql
BEGIN;
DROP TRIGGER render_delivery_review_block ON public.document_associations;
DROP FUNCTION public.render_delivery_review_block();
COMMIT;
```

- On recovery, capture the completed job or successful action, one associated generated document with a populated digest and client visibility, and a readable attachment in the test mailbox. Hash that attachment and compare it with `documents.generation_sha256`. Record the message ID and search the captured mailbox across the failure and recovery window. Require one matching message per fixture after the job queue settles. An explicit resend after success is a new send.

### Standalone verification of the delivery repair

The executable repair is `f176ce47da3bfb266729f1753d8ee686c0ea5ba0`. The subsequent invoice-mail fixture commit `69e6b07ab1ee06f22bb14801c514f94601b8e033` changes tests only. Whole-plan evidence for F001–F019 and T001–T021 remains in the earlier sections. This run concentrated on the affected artifact, preview, and delivery boundaries and their adjacent regressions.

| Run | Result |
| --- | --- |
| `npm -w @alga-psa/client-portal test -- client-billing InvoiceDetailsDialog InvoicesTab portalBillingDates` | 100 passed in 15 files. This includes both download actions, seven shared-budget cases and the corrected dialog fixtures using the authorized component payload. |
| `npm -w @alga-psa/billing test -- previewPagination.pdf PreviewSheetFrame invoiceDownloadFiling invoiceJobActions.copies invoiceJobActions.statusGate generatedDocumentFiling quoteSignedFiling quoteAcceptanceFinalization templateActionValidation templateCss server-render.inlineImages registeredRenderingBoundary pdfGenerationService.ssrf pdfDocumentImages previewSheetScale previewPan` | 159 passed in 23 files. |
| `npm -w @alga-psa/billing test -- invoiceJobActions.sender invoiceCalendarDate` | 5 passed in the sender suite. The package config excludes the calendar suite, which ran separately below. The immediate send also refuses a changed PDF without calling mail or publication. |
| `cd server && ../node_modules/.bin/vitest run --project node invoiceEmailHandler.test.ts` | 29 passed, including file integrity, failure and recovery. |
| `cd server && ../node_modules/.bin/vitest run --project node invoiceCalendarDate.test.ts` | 7 passed through the in-process SMTP sink, including date formatting in delivered invoice emails. |
| `cd server && ../node_modules/.bin/vitest run --project node invoiceEmailPaymentLinks.journey.integration.test.ts -t 'sends a finalized invoice with a Checkout URL'` | One passed, 24 filtered. Disposable PostgreSQL and an in-process Stripe emulator exercised the actual direct email action. |
| `npm -w @alga-psa/billing test -- previewPagination.pdf -t 'browser-executable marker' --reporter=verbose --silent=false` | Chrome/156.0.8078.47. One passed, six filtered. The production marker, sandbox-only marker and CSP-only marker were inactive. The unprotected marker ran. Three page sheets displayed with a measured iframe height of 2301 px. The full billing run also exercised the six surrounding pagination assertions. |
| `cd server && ../node_modules/.bin/vitest run --project node generatedDocumentProvenance.db.test.ts` | 28 passed on PostgreSQL and 28 passed on Citus 12.1. Set `DB_HOST`, `DB_PORT`, `DB_USER_ADMIN` and `DB_PASSWORD_ADMIN` for a disposable-database-capable connection. Set `TEST_DB_BACKEND=citus` for the Citus run, which creates a four-shard test schema. The suite creates and drops its own database on each engine. |
| `npm -w @alga-psa/core test -- isolatedRendering safeFetch csvParser` | 143 passed in four files. |
| `npm -w @alga-psa/documents test -- renderHtmlToPng DocumentHandlerRegistry.preview documentPreviewProvenance` | 30 passed in four files. |
| `node scripts/generate-pseudo-locales.cjs` and `node scripts/validate-translations.cjs` | Exited zero. Locale validation reported zero errors and warnings. |
| `git diff --check` and `cmp .alga-dev/plan/source-findings.md ee/docs/plans/2026-11-12-security-render-pipeline-hardening/source-findings.md` | Exited zero. The workspace plan was read-only. |

The negative comparisons used private bind mounts to substitute files from `003bbd113865ad0bd8ca2c97966c9f31a78353a9` without modifying the worktree. The three `generatedDocumentProvenance.db.test.ts` portal cases failed with the original portal action. The original client preview action and inlining helpers reproduced seven shared-budget failures. The original `invoiceEmailHandler.ts` completed instead of refusing the changed attachment. The original sales-order action reported a successful send after the filing refusal. With `allow-scripts` added to the test copy of the iframe sandbox, Chrome ran the marker in the sandbox-only control and the regression failed. These comparisons selected only the listed tests.

The live-capture trigger was separately installed and removed in disposable PostgreSQL. It refused both fixture associations, logged the staged file fields, allowed an unrelated association, and allowed both fixture inserts after removal.

The local logs and reproduction scripts are in `/tmp/render-delivery-repair`. The existing guide is `~/.alga-xo/reviews/aba5cc4e-a718-4ce3-8959-da5e61b7f5ff/index.html`. The guide and its prior captures were preserved. Use the filing-failure procedure above for the two new live captures.

### Edition and workspace checks

- `NODE_OPTIONS=--max-old-space-size=12288 npm -w @alga-psa/billing run typecheck` passed, including the tooling test typecheck. `NODE_OPTIONS=--max-old-space-size=12288 npm -w @alga-psa/client-portal run typecheck` passed. `NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck` exited zero after temporary suspension during the Enterprise build to reduce memory contention.
- `NX_DAEMON=false npx nx build-deps server --parallel=3` completed all 74 tasks, including 11 cache hits.
- Next.js 16.4.6 Turbopack completed both edition builds and generated 78 static pages on each. The executable sources stayed identical between the build runs and the published repair. The commands below ran inside private mount namespaces. The protected tenant-secrets directory was masked in those mounts. The mounted copy of the Next config turned off build-cache persistence. The Enterprise retry also mounted a private output directory.

```sh
env USE_PREBUILT=true EDITION=community NEXT_PUBLIC_EDITION=community \
  NEXT_DIST_DIR=.next/render-delivery-repair-ce NEXT_BUILD_CPUS=1 RAYON_NUM_THREADS=3 TURBO_TASKS_WORKERS=3 \
  NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=8192 npm -w server run build:turbo

env USE_PREBUILT=true EDITION=ee NEXT_PUBLIC_EDITION=enterprise \
  NEXT_DIST_DIR=.next/render-delivery-repair-ee NEXT_BUILD_CPUS=1 RAYON_NUM_THREADS=3 TURBO_TASKS_WORKERS=3 \
  NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=8192 npm -w server run build:enterprise:turbo
```

- An optional Community output guard was invoked without its skip-build flag after the successful Community build. It cleared the ignored `server/.next` tree and started its default Webpack build. That extra command and the interrupted Enterprise build were stopped. The Enterprise retry used a private bind-mounted output directory. The successful Community build log remains in `/tmp/render-delivery-repair/final-ce.log`. The completed Enterprise build log is `/tmp/render-delivery-repair/isolated-ee.log`. `node scripts/guard-ee-workflows-next-build.mjs server/.next/render-delivery-repair-ee` passed inside the private output mount.
- The app container was already running at inspection. The user-level reconciliation timer restarted it after the stop commands. Verification used standalone processes, and no check used the app. The reconciliation timer and app container were stopped before final verification and left stopped for Prepare Human Review. The source configuration, secrets permissions and prior review guide were preserved.

### Historical PDF filing after document changes

Both portal actions now select issued candidates using the tenant, visibility, billing association, and either a generation key or evidence of a historical filing. The historical check verifies the reserved storage path against the file-store record and matches the original file-store name. It rejects missing backing files, conflicting associations, aliases and multiple plausible historical copies. The stored MIME and digest requirements still apply. Signed quotes retain their separate delivery path.

The database tests move a historical invoice to `/Archive` and rename it. They also rename and move a historical quote with a separate signed copy. Both portal actions return the original bytes and document ID without calling generation. An inconsistent original invoice filename and a second plausible historical quote cause the actions to refuse delivery without regenerating.

Both new database regressions failed against `39c97785cb06a90cf338e6a81fe541b2c7f4d20a`. The invoice fell through to rendering and the quote returned a freshly generated artifact. The comparison used a private bind mount for the original service and portal action. The focused command was `cd server && ../node_modules/.bin/vitest run --project node generatedDocumentProvenance.db.test.ts -t 'moved or renamed historical invoice|renamed and moved historical quote'`.

For a live review, use an invoice and a sent quote filed before generation keys were recorded. Record each portal download’s SHA-256, move each document to an archive folder, rename it, and download again. Compare fingerprints and confirm the original association and file ID are still present. The app remained stopped during automated verification.

| Follow-up verification | Result |
| --- | --- |
| `cd server && ../node_modules/.bin/vitest run --project node generatedDocumentProvenance.db.test.ts` | 29 passed on PostgreSQL and 29 passed on Citus. The suite creates and drops its own database. The Citus lane sets `TEST_DB_BACKEND=citus`. |
| `npm -w @alga-psa/client-portal test -- client-billing.invoicePdf client-billing.quote` | 33 passed. |
| `npm -w @alga-psa/billing test -- generatedDocumentFiling invoiceDownloadFiling quoteSignedFiling quoteAcceptanceFinalization` | 45 passed. |
| `NODE_OPTIONS=--max-old-space-size=12288 npm -w @alga-psa/billing run typecheck` and `NODE_OPTIONS=--max-old-space-size=12288 npm -w @alga-psa/client-portal run typecheck` | Both passed, including billing tooling types. |
| `NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck` | Passed. |

Follow-up logs are in `/tmp/render-historical-review`.

## Client invoice preview repair

The default, paginated, unavailable-pagination and override previews all use `PreviewSheetFrame`. The template document builder and continuous preview use the same escaped style element and CSP. A pagination result with zero pages uses the caller's paper wrapper. The frame measures continuous content and the portal scales the paper inside its scroll pane.

The portal payload and WASM view-model adapter carry the original stored image references through validation. `renderTemplateOnServer` resolves the logo binding and template image sources together under the viewer's principal. The stored-asset validator, document-view authorization and tenant-logo exemption apply at that boundary. The browser displays the resulting embedded images. Invoice access, template selection and component price selection follow the existing action paths.

### Regression evidence

- Private mount comparison against `bcaf3a72b41ca08f439ae9a3230dbde928a6df98`. `cd packages/billing && ../../node_modules/.bin/vitest run TemplateRenderer.paginated --maxWorkers=1` failed three fragment-path cases and passed the paginated control. `cd packages/client-portal && ../../node_modules/.bin/vitest run client-billing.invoicePreview -t 'keeps both stored SVG references'` failed at the second action with `layout.children.1.src: Invalid image source.` The comparison mounted the original renderer, portal action and server render helper privately.
- Chrome 156.0.8078.47 mounted the production portal preview, template renderer, paper wrapper and iframe. The harness ran the real portal and rendering actions in-process with invoice, principal, authorization and storage fixtures. Eleven branding cases confirmed decoded images with nonzero natural and layout dimensions, including both stored SVGs together and both rasters. Chromium decoded the red logo and blue template image pixels and confirmed opaque raster pixels. The unavailable-asset scenarios confirmed the invoice stayed visible and omitted rejected images. Four layout cases covered the default, paginated, fallback and override modes. The narrow portal scrolled to the final invoice row.
- The standalone browser checks confirmed `sandbox="allow-same-origin"` and the script-denying CSP in all four modes. The positive script marker executed and the preview marker stayed inert. Invoice CSS applied inside the frame, the surrounding computed color stayed unchanged, and the browser issued zero HTTP requests. The pagination PDF suite separately checks sandbox-only and CSP-only controls.
- The asset fixture checks the intermediate references and document authorization arguments. Seven final-render cases cover count, downloaded bytes, encoded output, deduplication and deadline cancellation, including destruction of a storage stream that arrived after expiry. The arbitrary SVG data URI validation regression keeps that input outside the accepted AST policy.
- Test harness corrections during verification addressed the pre-existing JSDOM style tag in the test environment, Chromium's serialization of undefined object fields and a timer race in the test fixture. The completed focused suites include those corrections. The standalone paginated case logged the expected Next cookie-scope warning and rendered with the default locale.
- Prepare Human Review should open the authenticated client invoice with both stored SVG assets first. Then check the fallback paper wrapper and override isolation. The standalone harness used synthetic invoice, document and user fixtures. It did not exercise a deployed authenticated session. The existing Seattle reconciliation hold was engaged with `/run/user/1001/alga-render-repair-hold` to prevent publication from triggering an application rebuild. The application service was not operated during verification.

### Verification commands

| Command | Result |
| --- | --- |
| `npm -w @alga-psa/client-portal test -- --maxWorkers=2` | 890 passed in 134 files. |
| `cd packages/client-portal && ../../node_modules/.bin/vitest run client-billing.invoicePreview ClientInvoicePreview --maxWorkers=2 --reporter=verbose` | 36 passed in four files, including 15 Chromium cases. |
| `cd packages/billing && ../../node_modules/.bin/vitest run --maxWorkers=2 TemplateRenderer.paginated PreviewSheetFrame previewPagination.pdf templateActionValidation server-render.inlineImages templatePreviewImageInlining pdfDocumentImages inlineWorksheetImages schema.test server-render.test renderTemplateOnServer.ast.integration` | 48 passed in nine files selected by the package configuration. |
| `npm -w @alga-psa/core test -- --maxWorkers=1 isolatedRendering safeFetch` | 109 passed in three files. |
| `npm -w @alga-psa/documents test -- --maxWorkers=1 renderHtmlToPng` | 23 passed in two files. |
| `cd server && ../node_modules/.bin/vitest run --project node generatedDocumentProvenance.db.test.ts` | 29 passed using a disposable database on workspace PostgreSQL. The suite used `DB_HOST=127.0.0.1 DB_PORT=5432 DB_USER_ADMIN=postgres` and the workspace password file. |
| `NODE_OPTIONS=--max-old-space-size=12288 npm -w @alga-psa/billing run typecheck` | Exit 0, including tooling tests. |
| `NODE_OPTIONS=--max-old-space-size=12288 npm -w @alga-psa/client-portal run typecheck` | Exit 0. |
| `NODE_OPTIONS=--max-old-space-size=4096 node_modules/.bin/tsc --noEmit -p packages/core/tsconfig.json` | Exit 0. |
| `NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck` | Exit 0. |
| `NX_DAEMON=false npx nx build-deps server --parallel=3` | All 74 tasks completed, including 11 cache hits. |

A Chromium fallback run with only the original `invoiceTemplates.ts` mounted also failed. It selected the 640px unframed document path when the paginator returned zero pages. The repaired run reached the paper wrapper and measured the full height.

The full billing run included unrelated baseline failures. A private mount restored the starting revision's production modules. `cd packages/billing && ../../node_modules/.bin/vitest run --maxWorkers=1 quotePdfGenerationService.test pdfGenerationService.printSettings.test` reproduced four quote-PDF fixture assertions and one print-options assertion. The separate `pdfGenerationService.locale.test` selection reproduced the workspace `app_user` password error. The `previewPagination.bundle.test` fixture failed to locate the core renderer module from its temporary Webpack tree on the starting revision. Repeating the fixture with `TMPDIR` under the checkout's ignored `node_modules` moved the failure to the standalone Webpack bundle's runtime initialization. The production Turbopack build and Chromium pagination regressions use the normal package paths. The label suite rewrote the tracked paired-label PDF during verification. Its original bytes were restored.

`npm -w @alga-psa/billing test -- --maxWorkers=2` exited 1 after 780.53 seconds. It passed 5,342 tests in 687 files, with six failed tests and two skipped tests across four failing files. The two skips were the cases blocked by setup in the Webpack fixture. Each of the four failing suites reproduced its failure against the starting revision. Full logs and the private baseline commands are under `/tmp/invoice-preview-repair`.

### Offline application builds

The executable revision is `e89f653fd3b7c7047fabd23976e12776afbd5d95`. Both builds use the prebuilt dependency graph and distinct private mount namespaces. The mounts mask the tenant secrets directory, provide separate ignored output directories, and turn off Next's build-cache persistence in the mounted config copy. The tracked config and secret permissions stay intact.

```sh
env USE_PREBUILT=true EDITION=community NEXT_PUBLIC_EDITION=community \
  NEXT_DIST_DIR=.next/invoice-preview-repair-ce NEXT_BUILD_CPUS=1 RAYON_NUM_THREADS=3 TURBO_TASKS_WORKERS=3 \
  NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=8192 npm -w server run build:turbo

env USE_PREBUILT=true EDITION=ee NEXT_PUBLIC_EDITION=enterprise \
  NEXT_DIST_DIR=.next/invoice-preview-repair-ee NEXT_BUILD_CPUS=1 RAYON_NUM_THREADS=3 TURBO_TASKS_WORKERS=3 \
  NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=8192 npm -w server run build:enterprise:turbo
```

Next.js 16.4.6 Turbopack exited zero for both editions and generated 78 static pages each. Community compiled in 3.7 minutes and Enterprise in 4.7 minutes. The existing dynamic filesystem and tracing warnings matched the prior builds in count (19 for Community and 20 for Enterprise). The earlier Community build and interrupted Enterprise compile were superseded after the zero-page fallback was corrected. Final build logs are in `/tmp/invoice-preview-repair/final`.

`node scripts/guard-ce-workflows-next-build.mjs --skip-build` passed with the Community output mounted privately at `server/.next`. `node scripts/guard-ee-workflows-next-build.mjs /tmp/invoice-preview-repair/final/ee-next/invoice-preview-repair-ee` passed. Both client bundles include the invoice preview frame. `git diff --check bcaf3a72b41ca08f439ae9a3230dbde928a6df98` passed after review of the scoped diff.

## PR #5143 review follow-up for stored templates and worksheet images

Executable revision `5b78294ecbcb895c47e0b128a397b376718e6023` builds on `ab5abaec9fea81b73014bf60903dea51a01ae85f`.

- The portal and staff invoice previews request their selected stored template by ID. The server loads it from the tenant template catalog and allows CSS grammar diagnostics that the renderer can safely omit. The AST structure still validates. Submitted ASTs always use strict authoring validation. In the portal Chromium fixture, the invoice total and adjacent font weight remain visible and the invalid width is absent. Invoice save, the submitted-AST render action and authoritative designer preview report the invalid width field. Preview actions return no HTML for that input.
- Schema validation and image normalization recognize protocol-relative document-view references. The server compares their URL origin with the configured application origins before deciding whether to use the tenant-scoped document authorization and storage path. The Chromium portal fixture and generated PDF fixture verify decoded colors with authorized access. The denied viewer receives no protected bytes. The portal fixture checks that an unrelated protocol-relative origin causes no local storage read and that no HTTP requests leave any of the preview frames. Absolute remote images still use the public-image policy.
- The shared asset resolver carries a failure flag for acquisition errors. The worksheet adapter distinguishes it from missing and non-inlinable images, preserving printable markers for both outcomes. The storage provider distinguishes a missing local file from other read failures and preserves the missing-file response. The PostgreSQL and Citus fixtures print both markers during the injected read failure, report one missing and one unavailable, then render the recovered image on retry and report one missing and zero unavailable.

### Regression and verification evidence

Private mount namespaces substituted the starting revision's production files while running the new tests. The portal preview rejected the invalid width and failed to display the invoice. The authorized protocol-relative PDF contained zero expected image pixels. The worksheet printed both markers but reported two missing images and zero unavailable.

| Check | Result |
| --- | --- |
| Full client portal suite | 895 passed in 134 files. |
| Full billing suite | 5,343 passed in 687 files. Six tests failed and the Webpack setup failure skipped two cases across four other files. All four suites reproduced on the starting revision. |
| Focused portal action and component tests | 41 passed in four files, including 20 standalone Chromium cases. |
| Focused billing package tests | 49 passed in nine files covering sandboxed frames, pagination, CSS validation and image resolution. |
| Additional server-config render tests | 27 passed in seven files. The CSS semantics parity fixture failed independently on the starting revision and the repair. |
| Generated-document DB integration | 31 passed on workspace PostgreSQL, and 31 passed on disposable Citus 12.1. The suite includes rendered image pixels, worksheet retry, and existing provenance, delivery and budget cases. |
| Core rendering and safe fetch | 109 passed in three files. |
| Document PNG rendering | 23 passed in two files. |
| Storage package | 103 passed in 14 files. |
| Label PDF route and print response handling | 57 passed in two server files. The staff label print dialog passed 40 tests. |
| Document serving policy and ticket handoff | 11 passed across the two document-view route suites. |

Tests used standalone Chromium, direct server action and service calls, and synthetic fixtures in disposable databases. The Seattle application container was running at entry. The scheduled reconciler brought it back after the initial stop. The reconciliation hold was engaged before the second stop, before edits and test runs. Prepare Human Review should begin with a stored invoice containing invalid CSS, then check authorized protocol-relative branding and finally worksheet outage recovery in the authenticated app.

Billing, billing tooling tests, client portal and storage passed their package typechecks. Core passed `node_modules/.bin/tsc --noEmit -p packages/core/tsconfig.json`. The server typecheck exited zero with `NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck`.

The following residual failures reproduced with starting-revision production files mounted in a private namespace.

| Suite | Baseline result |
| --- | --- |
| `tests/quote/quotePdfGenerationService.test.ts` | Four failures. T083 expects an earlier call signature for page loading. T084, T084b and T084c encounter an unstubbed `documents` table. |
| `src/services/pdfGenerationService.printSettings.test.ts` | One failure in the `page.pdf` print-options assertion. |
| `src/services/pdfGenerationService.locale.test.ts` | One failure in quote and sales-order locale rendering. Workspace PostgreSQL rejects the fixture's `app_user` connection. |
| `tests/previewPagination.bundle.test.ts` | The temporary Webpack project cannot resolve `@alga-psa/core/rendering/isolatedRendering`. Both cases are skipped by the failed setup. |
| `src/actions/invoiceTemplatePreview.cssSemantics.integration.test.ts` under the server runner | One failure. The mixed layout HTML lacks the expected `image-1` element. Its other render suites passed. |

The billing suite rewrote the tracked paired-label evidence PDF. Its original bytes were restored.

The baseline command and outputs are in `/tmp/pr5143/base`. Standalone and build logs are in `/tmp/pr5143`.

### Offline builds

`NX_DAEMON=false npx nx build-deps server --parallel=3` completed all 74 tasks. Both Next.js 16.4.6 Turbopack builds used the prebuilt dependency graph, private output mounts, and a mounted config copy with build-cache persistence disabled. The tenant secrets directory was masked within the private mounts. An initial Community compile was stopped after finding it had captured an earlier core build. The results below use the final implementation.

| Edition | Build result | Output guard |
| --- | --- | --- |
| Community | `npm -w server run build:turbo` exited zero, with 78 static pages and 19 existing build warnings. | `guard-ce-workflows-next-build.mjs --skip-build` passed against the privately mounted Community output. |
| Enterprise | `npm -w server run build:enterprise:turbo` exited zero, with 78 static pages and 20 existing build warnings. | `guard-ee-workflows-next-build.mjs` passed against the Enterprise output. |

GitHub reported conflicts with `main` at the start of the repair. The implementation carries forward the repository plan, original findings, test flags and source-card mapping. The repository's `source-findings.md` matches the immutable board copy byte for byte.

## Review repair from `c3baddbaddf7bef641d25bb681a1189ea269518d`

- Stored invoice validation classifies invalid class rule names and unsupported literal image URLs as omittable. Classes still validate their declarations, including under invalid keys. The stylesheet builder discards the invalid rule. The schema and renderer share the image-source grammar, so a rejected source never reaches the asset resolver. Accepted document references still run through authorization and byte validation. Save, submitted overrides and authoritative designer preview continue to report the offending fields.
- An issued PDF whose bytes cannot be read now raises a retryable verification failure. The invoice delivery helper propagates this failure through its existing integrity guard. A failed verification inside the filing transaction rolls back filing and retires the staged upload through the existing cleanup path. Confirmed missing objects, digest mismatch and wrong MIME still permit replacement. The explicit regeneration bypass remains in place.
- New T023 and T024 cases run against the original production modules in private bind mounts. All four stored-preview cases hit the invalid class or image diagnostic before producing a frame. All three outage calls returned replacement output. The starting branch remained checked out throughout.
- PostgreSQL and Citus each passed all 34 provenance and rendering cases. The outage fixture covers a stream-open error, a partial stream followed by an error, and publication during upload before the locked lookup. It checks original document and file identity, key, digest, associations, visibility and byte-for-byte recovery even after changing source data. The locked lookup case also checks that the staged file is retired and has no document.

| Verification | Result |
| --- | --- |
| Full billing | 5,348 passed in 687 files. Six tests failed in three files. The Webpack fixture failed setup and skipped its two cases. |
| Billing package preview, schema and renderer selection | 54 passed in nine files. |
| Server rendering and delivery selection | 72 passed in six files, including PDF pagination, PNG preview and invoice email. The CSS semantics suite still fails on the missing `image-1` assertion. The identical failure reproduced at the starting SHA. |
| Full client portal | 899 passed in 134 files, including 24 standalone Chromium cases across the portal and staff preview renderers. The new cases retained `INV-1`, `$123.45`, the valid class and both authorized images. The asset fixtures observed zero public fetches for the unsupported source and the frame observed zero unexpected HTTP requests. |
| Full core | 942 passed and two skipped in 58 files. |
| Full storage | 103 passed in 14 files. |
| PostgreSQL and Citus provenance | 34 passed on each database engine using disposable databases and real Chromium PDF output. |

The six full-billing failures match the starting revision by suite, test name and error. Four are in the quote service fixtures, one checks PDF print options, and one encounters local PostgreSQL authentication in the locale fixture. The fourth suite fails before its tests run because the temporary Webpack project cannot resolve the core renderer module. The full run mounted the label evidence directory privately to keep generated PDFs out of the checkout.

Baseline and repaired logs are under `/tmp/pr5143-review`. The workspace source reconciliation hold stayed engaged. Standalone Chromium and direct action and service calls used synthetic data. Prepare Human Review can start with both authenticated stored invoice previews and then check invoice and signed quote recovery across an issued-file read outage.

### Offline builds and typechecks

The build source is `22ebfdca8c620a29444ee21b5cd3720d66abf542`. The dependency build completed all 74 Nx tasks. Both edition commands use the established private output mounts and a mounted copy of the Next config with build-cache persistence disabled. The tenant-secrets directory is masked only within the private mounts. The schema annotation corrected after the first typecheck emits byte-identical JavaScript. The tracked Next config and host secret permissions were preserved.

| Edition | Turbopack result |
| --- | --- |
| Community | Exit 0, 78 static pages, 19 build warnings. The Community workflows output guard passed. |
| Enterprise | Exit 0, 78 static pages, 20 build warnings. The Enterprise workflows output guard passed. |

Both emitted server bundles contain the stored image-source compatibility and retryable PDF verification paths. Billing with its tooling tests, client portal, core, and storage typechecks passed. The server typecheck passed with `NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck`.

### Stored class reference follow-up

At `dc01c9ec0f9c`, both T023 Chromium cases failed at `layout.children.3.style.tokenIds.1` after the invoice total node was given both `total` and `bad.class`. A private bind mount kept that schema in the baseline run. Stored validation now treats string class identifier diagnostics as omittable, and the existing renderer filters the invalid reference and rule. Non-string entries and malformed arrays still block the action. Designer Save, submitted overrides and authoritative Preview report the invalid reference by its field path.

The repaired portal and staff cases showed `INV-1`, `$123.45`, bold styling and both authorized images. The invalid class was absent from the node and its rule was absent from the stylesheet. The standalone browser observed zero unexpected HTTP requests. The focused runs passed 45 portal tests, 31 billing tests and four authoritative designer preview tests.

Logs are under `/tmp/pr5143-class-reference`. The edition build results above cover the previous executable repair. This follow-up used offline regression tests and passed the billing typecheck, including tooling tests.

## HTTP and HTTPS document images and named component prices

Starting revision `bf2db682c81c2e4d8b70ff86b880729ba88278f2`. For authenticated review, start with a stored mixed-scheme protected image as an authorized and a denied viewer. Then compare the portal preview, client payload, and PDF from the total-only and unit-price-only stored templates.

- T025 exercises the server template asset resolver with a matched application hostname and normalized port across HTTP and HTTPS. The preview fixtures decode the authorized SVG pixel and check that ineligible sources do not reach document authorization. Denied protected references go through the tenant document check and are omitted without a public fetch. The fixtures also cover relative and protocol-relative URLs, explicit ports, credentials, unsupported sources, and the public policy for unrelated absolute URLs.
- T026 exercises named `binding.bindingId` fields through the same value lookup used for typed binding expressions. Both price definitions are present in every fixture. Only references in the layout select amounts. The fixtures use `$72.53` as the allocated total, `$19.47` as the unit price, and `$980.00` as the invoice amount. The database test captures the SQL projection in the real invoice model, checks serialized portal data for omitted fields and the raw map, and reads the rendered Chromium frame and generated PDF.
- The frozen starting modules produced four failing Chromium image cases. Three authorized mixed-scheme cases had no image pixel, and the denied case missed local authorization. The three priced selector cases returned an empty field set. The repaired selection passed 55 focused portal tests and 81 billing tests, including invalid referenced classes, authorized SVG and raster images, unsupported image omission, and invoice adapter coverage.
- Independently reran the four residual billing suites and the CSS semantics fixture at the starting revision. The same six billing assertions failed after the repair, and the temporary Webpack project still failed to resolve the core renderer before its two tests could run. The CSS semantics fixture still expects a missing `image-1`. The failure names and errors are in `/tmp/pr5143-targeted`.

Verification invoked standalone Chromium, direct actions and services, and disposable databases. The Seattle application was running at entry and restarted independently twice after being stopped. The agent stopped it with the workspace wrapper and monitored further restarts. The card service issued its own reconciliation request after the implementation commit. The verification invoked no application endpoints. Supervisor mode and persistent reconciliation settings were untouched. Authenticated review remains for Prepare Human Review. The filing behavior is Wait-and-retry. Human Review Approval owns the policy decision.

The executable repair is `20534c15439566d7363b66cae925ed7ab6e901af`. The eight DB regression cases ran against the two starting production modules in private bind mounts. The three priced variants failed the SQL projection, portal payload, Chromium frame and PDF text assertions. The two mixed-scheme PDFs had zero expected pink pixels and attempted the public fetch path, which was stubbed. The protocol-relative, unpriced and unresolved controls passed.

| Verification | Result |
| --- | --- |
| PostgreSQL generated documents | 41 passed, including the T025 pixel and authorization cases, all five T026 projection and rendering cases, and issued-PDF outage recovery. |
| Citus 12.1 generated documents | Same 41 passed, with the documents and document associations tables distributed. |
| Strict authoring and worksheet preview | 34 passed across the schema, authoritative preview rejection and worksheet suites. |
| Core renderer, safe fetch and CSV | 222 passed. The Chromium lifecycle case passed on the retry after concurrent memory pressure. |
| Authoritative invoice preview integration | Eight passed on the retry after concurrent memory pressure. The separate CSS semantics fixture retains its baseline failure. |

The first DB iteration exposed a test fixture that closed its preview page while retaining the browser pool slot. The final fixture closes the page and returns the browser. The final frozen baseline and repaired runs used that fixture. All new scope used synthetic users, with authentication and document access fixtures in place of a signed-in browser session.

Billing and its tooling tests, client portal, core, types, and storage passed typechecks. The server passed `NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck`. The package typechecks for billing and client portal passed on retry with an 8 GiB Node heap after the default heap was exhausted. The first Community compile was killed during concurrent verification. The two edition builds were restarted sequentially in fresh private output mounts.

Nx prepared all 74 dependency tasks. Both offline Turbopack builds used the established private mounts, prebuilt dependencies, masked tenant secrets and a mounted Next config with build-cache persistence disabled.

| Edition | Build | Output guard |
| --- | --- | --- |
| Community | Exit 0. Compiled in 3.6 minutes, generated 78 static pages and reported 19 build warnings. | Community workflows guard passed and found the stub in two emitted files. |
| Enterprise | Exit 0. Compiled in 5.2 minutes, generated 78 static pages and reported 20 build warnings. | Enterprise workflows guard passed and found no Community stub in the emitted server files. |

The verification logs are under `/tmp/pr5143-targeted`. GitHub reported conflicts with `main` at the starting revision. The repository's `source-findings.md` still matches the board copy byte for byte.

## Exact invoice attachment publication and rendered component columns

Starting revision `cf3e79951290f4b24956746f5c9f9ab36a13eb33`.

- Invoice delivery verifies the stored bytes and reserves the document under the same tenant-scoped filing lock used by refresh. The reservation commits before the mail call. A refresh can render a new file during delivery, but filing retires that staged file and keeps the reservation. Acknowledgement publishes the exact associated document and file with the original key and SHA-256. A mismatch is actionable in the send result or job detail. AlgaPay records the exact local attachment for acknowledgement replay, including deferred delivery. External AlgaPay acknowledgements and sales-order publication keep their existing entity-based paths.
- A reservation survives an interrupted or ambiguous delivery; a retry uses those bytes while they remain unpublished. Once published, an explicit re-render can file a new working document and retains the issued object. The portal continues to verify the issued digest and serve eligible historical files by association.
- Client component price selection walks child cells present in the table's columns. The stored fixture keeps both monetary mappings throughout. Quantity-only selects neither money column. Restoring only Total selects `allocated_amount` and emits `total`. Restoring only Unit Price selects `rate` and emits `unitPrice`. Restoring both permits both. The tests cover SQL, the serialized portal payload, Chromium preview and PDF text using distinct values. Existing named bindings, unknown-template and MSP controls remain covered.

### Baseline replay

Private bind mounts restored the starting production modules while the new test fixtures ran against disposable PostgreSQL.

```sh
cd server
../node_modules/.bin/vitest run --project node generatedDocumentProvenance.db.test.ts \
  -t 'retains the exact|orphaned price cells|restored'
```

Exit 1. Both delivery tests reached acknowledgement with a single PDF A attachment and then found PDF B's file ID and digest on the client-visible document. Quantity-only, Total-only and Unit-Price-only emitted unauthorized fields and projected unauthorized SQL columns. Both-prices passed the control. The frozen replay ran six cases with 41 filtered.

The starting billing run reproduced four quote PDF failures, the pagination Webpack fixture setup error, the print settings timeout expectation and the locale fixture that called the old quote render seam. With the server Vitest configuration, the CSS suite exited 1 because its external image could not be resolved. The repaired fixtures retain rendering assertions and use the current isolated loading and filing interfaces. The pagination fixture resolves both the repository installation and a relocated runtime from both working directories. The CSS fixture supplies a deterministic raster image and checks omission of an unresolved document image.

### Database verification

`cd server && ../node_modules/.bin/vitest run --project node generatedDocumentProvenance.db.test.ts` exited 0 with 48 tests on PostgreSQL and 48 on Citus. Each run creates and drops its own database. Set `DB_HOST`, `DB_PORT`, `DB_USER_ADMIN` and `DB_PASSWORD_ADMIN` for a disposable-database-capable connection. The Citus lane also sets `TEST_DB_BACKEND=citus` and distributes documents, associations and AlgaPay delivery records in the test schema. Both runs include the existing outage, integrity, historical filing and ambiguous-identity cases. `node scripts/ci/migration-lint.mjs --files server/migrations/20261230190000_reserve_invoice_delivery_pdf.cjs` exited 0.

### Review handoff

Use the immediate and background captures to compare the emailed attachment with the issued portal download. Review the four saved-template variants against client permissions. Live authenticated verification belongs to Prepare Human Review. Human Review Approval retains the Wait-and-retry versus Send-now-and-file-later decision. This revision keeps filing before send.

The application was running at entry and source reconciliation restarted it independently during the pass. The server was stopped with `alga-workspace-stack stop server`. The user source timer is inactive and a temporary runtime condition prevents independent reconciliation during offline verification. To release the hold during Prepare Human Review, remove `$XDG_RUNTIME_DIR/alga-render-repair-offline` and its `render-repair-offline.conf` user-unit drop-in, reload user systemd, and re-enable the normal source timer. No application endpoints were used for verification.

The repository copy of `source-findings.md` matches the board copy byte for byte. The raw local logs are in `/tmp/render-repair`.

### Local delivery replay and pagination verification

Executable revision `89db2a8d35fb834b1f3587c5c5da6ac2b9cb3f29` includes both initial repair commits. Its only change since `382cc0328864a1014cd1ae76b7223b90a5bc8627` is the single-attachment assertion in the two database races. An acknowledged PSA delivery can publish again only with its recorded attachment identity. A legacy acknowledgement keeps the successful send result with a publication warning. An intentional resend clears the prior attachment identity when it allocates a new send reference. Late events and snapshots for superseded PSA sends leave the current send untouched. Delegated AlgaPay delivery retains entity-based publication.

The pagination fixture compiles the actual core isolated renderer and externalizes its installed dependencies. It checks the file path and bytes of the Paged.js polyfill from both working directories in the workspace and in a relocated runtime with a separate installation.

The application server was stopped at the start of this verification. The existing runtime condition and inactive user source timer held reconciliation throughout. Prepare Human Review owns release of the hold and the live authenticated check. Human Review Approval owns the choice between Wait-and-retry and Send-now-and-file-later. Filing before dispatch is the current behavior.

### Offline verification commands

Run the server Vitest commands from `server/`. Bind each database lane to an isolated localhost port using `DB_HOST`, `DB_PORT`, `DB_USER_ADMIN`, `DB_PASSWORD_ADMIN` and `TEST_DB_PORT`. The provenance harness creates its own database. The Citus lane sets `TEST_DB_BACKEND=citus`. The AlgaPay and invoice journeys use a disposable PostgreSQL instance with pgvector and their own migrated fixture databases.

```sh
../node_modules/.bin/vitest run --project node generatedDocumentProvenance.db.test.ts --maxWorkers=1
../node_modules/.bin/vitest run --project node \
  quotePdfGenerationService.test.ts previewPagination.bundle.test.ts \
  invoiceTemplatePreview.cssSemantics.integration.test.ts childRows.test.ts \
  generatedDocumentFiling.test.ts invoiceEmailHandler.test.ts algapaySyncHandler.test.ts \
  algapayDeliveryHandlers.test.ts invoiceJobActions invoiceCalendarDate.test.ts \
  pdfGenerationService.printSettings.test.ts pdfGenerationService.locale.test.ts --maxWorkers=1
../node_modules/.bin/vitest run --project node \
  invoiceEmailPaymentLinks.journey.integration.test.ts algapayInvoiceDelivery.integration.test.ts \
  algapaySyncEngine.integration.test.ts invoiceRenderToDelivery.journey.integration.test.ts --maxWorkers=1
../node_modules/.bin/vitest run --project node client-billing.invoicePreview.test.ts --maxWorkers=1
```

From `packages/billing/` and `packages/client-portal/`, run `../../node_modules/.bin/vitest run --maxWorkers=2 --reporter=dot`. A private mount sent the billing label test's PDF output to a temporary evidence directory.

Run the migration check and typechecks from the repository root.

```sh
node scripts/ci/migration-lint.mjs --files server/migrations/20261230190000_reserve_invoice_delivery_pdf.cjs
NX_DAEMON=false NX_LOAD_DOT_ENV_FILES=false node_modules/.bin/nx build-deps server --parallel=2
NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck
NODE_OPTIONS=--max-old-space-size=8192 npm -w @alga-psa/billing run typecheck
NODE_OPTIONS=--max-old-space-size=8192 npm -w @alga-psa/documents run typecheck
NODE_OPTIONS=--max-old-space-size=8192 npm -w @alga-psa/client-portal run typecheck
NODE_OPTIONS=--max-old-space-size=8192 node_modules/.bin/tsc --noEmit -p packages/db/tsconfig.json
```

The billing command includes its separate tooling-test typecheck. The edition builds use separate private output mounts under `server/.next`, an empty mount for tenant secrets and a temporary copy of `next.config.mjs` with Turbopack build-cache persistence disabled.

```sh
export USE_PREBUILT=true NEXT_BUILD_CPUS=1 RAYON_NUM_THREADS=3 TURBO_TASKS_WORKERS=3
export NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=8192
EDITION=community NEXT_PUBLIC_EDITION=community NEXT_DIST_DIR=.next/verified-ce npm -w server run build:turbo
EDITION=enterprise NEXT_PUBLIC_EDITION=enterprise NEXT_DIST_DIR=.next/verified-ee npm -w server run build:enterprise:turbo
```

Check the Community output with `node scripts/guard-ce-workflows-next-build.mjs --skip-build` with its output mounted at `server/.next`. Check the Enterprise output with `node scripts/guard-ee-workflows-next-build.mjs "$build_root/next-ee/verified-ee"`. Logs and reproducible lane scripts are under `/tmp/render-repair/verified-0c7d1f588b`.

### Verification results

| Check | Result |
| --- | --- |
| PostgreSQL provenance | 48 passed at `89db2a8d35` |
| Citus 12.1 provenance | 48 passed at `89db2a8d35` with distributed tables, including migration replay and rollback |
| Quote, pagination, CSS, pricing, filing and delivery | 132 passed across 14 focused files at `382cc03288` |
| Invoice filing, payment-link and AlgaPay journeys | 37 passed across four migrated PostgreSQL suites |
| Full billing package | 5,370 passed across 691 files |
| Full client-portal package | 909 passed across 134 files at `382cc03288` |
| Standalone Chromium portal preview | 47 passed with one worker |
| Migration lint | One migration scanned with zero violations |
| Typechecks | Server, billing including tooling tests, database, documents and client portal all exited 0 |
| Translation validation | `node scripts/validate-translations.cjs` exited 0 with zero errors or warnings |
| Community Turbopack | Exit 0. Compiled in 3.2 minutes, generated 78 static pages and emitted 19 build warnings. The output guard found the Community workflows stub. |
| Enterprise Turbopack | Exit 0. Compiled in 4.8 minutes, generated 78 static pages and emitted 20 build warnings. The output guard confirmed that the Enterprise output excludes the Community workflows stub. |

The PostgreSQL and Citus runs each assert one outbound attachment on both delivery paths. The tests distinguish the two actual Chromium PDFs, compare the full attachment and stored file bytes and check the persisted digest against the authorized portal download. The billing and portal package runs exclude the opt-in database suite, which ran separately above. The final commit after the executable revision records only plan evidence.

## Invoice delivery reservation lifecycle

Review replayed the PostgreSQL fixtures at `46a00b8398`. A definitive refusal left a boolean reservation behind. An explicit refresh reused the refused PDF after the invoice changed, and a client download returned those reserved staff bytes. The review logs remain under `/tmp/lead5143-Pbl6q0`.

Each send now appends a UUID to the exact filed document under the invoice filing lock. A confirmed refusal or pre-dispatch cancellation removes only that attempt. Queued and uncertain outcomes retain protection. Acknowledgement checks the exact document, file, key and digest before publishing. Publication preserves the replay marker on the immutable issued file. A rollback conservatively folds active attempts back into the old boolean pin. Existing boolean pins remain protected because they cannot distinguish a historical refusal from a delivery with an unknown outcome.

The authorized portal download serves the verified issued copy when available. Its fallback renders directly for the authenticated principal and leaves the staff document and its reservations alone. The database suite covers changed invoice data after refusal and pre-dispatch cancellation on both delivery paths, successful retries, queued and uncertain outcomes, overlapping attempts, and both original send-versus-refresh races.

Executable revision `8cbc0bcb5d66f17b5b39b5dee81487d0abf47861`. The application server remained stopped under the existing reconciliation hold. Live authenticated review and the billing email policy decision remain in their existing review steps.

Run the database and focused checks from `server/`. The provenance harness ran against disposable PostgreSQL 15 with pgvector and Citus 12.1 with distributed tables. The Citus lane adds `TEST_DB_BACKEND=citus`. Each lane sets the database host, port and administrator credentials for its own instance.

```sh
../node_modules/.bin/vitest run --project node generatedDocumentProvenance.db.test.ts --maxWorkers=1
../node_modules/.bin/vitest run --project node generatedDocumentFiling.test.ts \
  invoiceJobActions invoiceCalendarDate.test.ts invoiceEmailHandler.test.ts \
  algapayDeliveryHandlers.test.ts client-billing.invoicePdf.test.ts --maxWorkers=1
../node_modules/.bin/vitest run --project node invoiceEmailPaymentLinks.journey.integration.test.ts \
  algapayInvoiceDelivery.integration.test.ts algapaySyncEngine.integration.test.ts \
  invoiceRenderToDelivery.journey.integration.test.ts --maxWorkers=1
```

Each package suite used `../../node_modules/.bin/vitest run --maxWorkers=2 --reporter=dot` from its package directory. The billing run wrote label evidence to a temporary directory in a private mount namespace. The typechecks used the same commands and heap settings as the preceding verification and added `NODE_OPTIONS=--max-old-space-size=8192 npm -w @alga-psa/email run typecheck`. Migration lint scanned both `20261230190000_reserve_invoice_delivery_pdf.cjs` and `20261230234000_track_invoice_pdf_delivery_attempts.cjs`. The logs are under `/tmp/render-repair/reservation-lifecycle`.

| Check | Result |
| --- | --- |
| PostgreSQL provenance | 56 passed |
| Citus provenance | 56 passed |
| Focused filing, invoice sending, AlgaPay and portal downloads | 91 passed across eight files |
| Email package | 656 passed across 62 files |
| Client portal package | 909 passed across 134 files |
| Billing package | 5,368 passed across the full run. Both failures were source assertions for the previous inline dispatch syntax. The updated logo and attachment contract and the sender suite passed all eight tests in the isolated rerun. |
| Typechecks | Billing including tooling, documents, email, client portal and server passed |
| Migration lint | Two migrations scanned with zero violations |
| Invoice and AlgaPay journeys | 37 passed across four migrated PostgreSQL suites |
| Community Turbopack | Exit 0. Compiled in 4.0 minutes, generated 78 static pages and emitted 19 warnings. The Community workflows output guard passed. |
| Enterprise Turbopack | Exit 0. Compiled in 4.8 minutes, generated 78 static pages and emitted 20 warnings. The Enterprise guard confirmed the Community workflows stub was absent. |

The edition builds used the preceding verification's commands and CPU settings. Nx prepared all 74 dependency tasks before the sequence. Separate private mounts isolated each output and masked tenant secrets. The app server stayed stopped with no listener on port 3000.

The billing contract rerun used `../../node_modules/.bin/vitest run invoiceEmailBrandLogo.contract.test.ts invoiceJobActions.sender.test.ts --maxWorkers=1` from `packages/billing/`. Commit `5b52c54a8c58e74c680fbd8cca5684350a23263a` changed only the source assertions after the executable revision.

## Delayed invoice email settlement

The review capture at `/tmp/recheckqueue5143-iaz5` exercised the production queue at `f2cfaca23d`. JSON left a plain object in the template-processor slot. The provider received zero calls, and the retry entry was deleted after the pre-dispatch failure.

New queue entries snapshot rendered static content while the processor is callable. Invoice senders include the exact attachment identity and delivery attempt UUID. The delayed worker verifies the tenant, invoice, pending attempt and PDF digest before dispatch. A confirmed success publishes the exact file and retires its attempt atomically. A definitive refusal releases that attempt. Requeueing carries the same identity forward, and an uncertain outcome retains its pin. Other active attempts stay protected even when one copy becomes visible. Locally owned AlgaPay acknowledgements update the original send reference and report the terminal status through the outbox.

Regression cases exercise both invoice send entry points, production queue serialization and processing, the startup callback, the base email service and a controlled provider. They assert the delivered body and attachment, publication after success, release on refusal, and retention on requeueing or uncertainty. Existing queue entries without reservation metadata lack the provenance needed to settle an older pin.

The executable revision is `f5d320a332`. Evidence is under `/tmp/render-repair/delayed-reservation`. The app server remained stopped and the reconciliation hold stayed active.

From `server/`, the database lane ran `../node_modules/.bin/vitest run --project node generatedDocumentProvenance.db.test.ts --maxWorkers=1` with disposable database credentials and `RENDER_PROVENANCE_REDIS_URL` pointing to an isolated Redis instance. The distributed lane also set `TEST_DB_BACKEND=citus`. Both database lanes passed 60 cases. Each exercised the actual Redis queue with a controlled provider.

The focused server command was `../node_modules/.bin/vitest run --project node generatedDocumentFiling.test.ts invoiceJobActions invoiceCalendarDate.test.ts invoiceEmailHandler.test.ts invoiceEmailBrandLogo.contract.test.ts algapayDeliveryHandlers.test.ts client-billing.invoicePdf.test.ts --maxWorkers=1`. It passed 93 tests across nine files. The full email package command, `../../node_modules/.bin/vitest run --maxWorkers=2 --reporter=dot`, passed 656 tests across 62 files. The billing and email workspace typechecks passed with `NODE_OPTIONS=--max-old-space-size=8192`. The server passed `NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck`.

The migrated PostgreSQL journey command `../node_modules/.bin/vitest run --project node invoiceEmailPaymentLinks.journey.integration.test.ts algapayInvoiceDelivery.integration.test.ts algapaySyncEngine.integration.test.ts invoiceRenderToDelivery.journey.integration.test.ts --maxWorkers=1` passed 37 tests. The AlgaPay journey confirmed delayed acknowledgement, exact-file publication, a terminal remote status, and no duplicate on acknowledged retry.

## Delivery repair for sales-order confirmations and queued invoices

Sales confirmations use the invoice filing lock and per-attempt PDF reservations. Preparation verifies the stored bytes and binds the tenant, sales order, confirmation variant, document, file and digest before transport dispatch. A concurrent staff download can render fresh bytes while the reservation protects the attachment and its filing. Acknowledgement publishes that exact document and clears its attempt. Other confirmations, packing slips and pick lists keep their existing visibility. Filing failure stops the email. Publication failure appears as a separate warning after acknowledged delivery.

Confirmation email declines queueing when the tenant reaches its mail quota. That definitive refusal releases the current reservation and asks staff to retry later. An uncertain result retains the reservation and tells staff to check delivery before sending again.

Immediate invoice results and background job summaries distinguish sent, pending delivery, definitive failure and uncertain delivery. Uncertain delivery prompts staff to verify the outcome. Background jobs finish mixed and uncertain batches without automatically dispatching the same messages again. The completed email step records pending delivery when queueing succeeds. AlgaPay keeps the original local send reference pending for a non-resend retry and settles it on delayed acknowledgement. The safe retry and intentional resend paths retain their existing behavior.

Redis keeps reserved invoice email content through preflight under an atomic lease. The production callback checks the attempt and the saved attachment before acquiring the dispatch claim. A database error before that claim retains the payload and schedules a retry with capped backoff. When preflight retries run out, later passes can settle the failure and clear the affected attempt after database recovery. Definitive exhaustion is logged with invoice and attempt identifiers and updates the original AlgaPay record when applicable. The dispatch claim is consumed immediately before the provider call, after tenant and message preflight. A definitive provider refusal moves the same attempt into cleanup-only work before settlement starts. An uncertain provider or acknowledgement outcome keeps the PDF reserved for reconciliation. Static template content is serialized before processing and carried forward with the same attachment.

No schema change was needed. The existing document reservation fields retain the original deployment and rollback rules. Human Review Approval still owns the **Wait-and-retry** filing-policy decision. Start review with the confirmation regeneration race, variant visibility, mixed invoice results and delayed reservation recovery.

### Regression and verification evidence

Executable revision `e86d04002c6613faec3386076900cf36110ee4c0`. The six database controls failed against `acdfdb56b73794299450530ecd606abbca4dd6db`. The confirmation refresh replaced the filing, variant publication exposed unrelated documents, a rate-limited confirmation appeared sent, both invoice paths treated queue acceptance as failure, and the Redis worker dropped the entry after the injected database error. The staff dialog control also failed against the original dialog. The original background handler rejected the uncertain-delivery case, which would allow a job retry. Both controls used private bind mounts for the original modules.

| Check | Result |
| --- | --- |
| Full provenance on PostgreSQL with real Redis | 67 passed, including the previous 60 cases |
| Full provenance on distributed Citus with real Redis | 67 passed, including the previous 60 cases |
| Focused server filing, background handler, invoice actions, Redis recovery and portal downloads | 94 passed across ten suites |
| Billing sender and staff dialog suites | 40 passed across seven suites |
| Sales-order manager suites | 10 passed across three suites |
| Email package | 656 passed across 62 suites |
| Client portal package | 909 passed across 134 suites |
| Invoice and AlgaPay journeys | 37 passed across four migrated PostgreSQL suites |
| Community Turbopack | Compiled in 4.5 minutes, generated 78 static pages, emitted 19 warnings and passed the Community workflows guard |
| Enterprise Turbopack | Compiled in 4.7 minutes, generated 78 static pages, emitted 20 warnings and passed the Enterprise workflows guard |
| Package typechecks | Billing including tooling, email, inventory, jobs and client portal passed |
| Server typecheck | `NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck` passed |
| Translation validation | All 11 locale variants passed with zero errors or warnings |
| Migration lint | Three existing provenance and reservation migrations scanned with zero violations. Both provenance lanes exercise the existing migration and rollback controls. |

Run `../node_modules/.bin/vitest run --project node generatedDocumentProvenance.db.test.ts --maxWorkers=1` from `server/` with a disposable database and `RENDER_PROVENANCE_REDIS_URL` for the isolated Redis instance. Add `TEST_DB_BACKEND=citus` for Citus. The Redis cases drain production queue entries and exercise lease recovery, terminal exhaustion, overlapping attempts, refusal, requeue and uncertainty. The recovered message dispatches once and publishes the originally verified PDF.

The first Community build was killed under memory pressure while two server typechecks ran. The final edition builds ran sequentially with a private Next output mount and tenant secrets masked. They completed before the final server typecheck.

Logs are under `/tmp/delivery-5143` and `/tmp/delivery-5143/final`. The source reconciler briefly restarted the workspace app before an offline hold was installed. Verification used standalone fixtures throughout. The app is stopped, the source timer is inactive, and a runtime condition guards reconciliation. Prepare Human Review can clear the runtime `alga-delivery-repair-5143.hold` marker and restore the timer before live review.

### Follow-up on transport preflight

The previous delivery revision dropped recoverable Redis work before tenant email checked database-backed settings. The follow-up holds the lease through tenant routing, rate limiting and message preparation. The worker acquires the dispatch claim immediately before calling the provider. A preflight refusal eligible for retry keeps the original serialized email and reservation on the same queue entry. A definitive refusal records cleanup-only work so a database outage during settlement cannot cause another provider call or strand the attempt.

The two new controls failed against `df753e261fe01fbb7354031756202736973d8988` because the queue became empty while both PDF attempts remained reserved. The preflight case uses the actual tenant service with a failing database connection. The provider-refusal case makes reservation cleanup unavailable after the provider confirms the message was unsent. Both restore database access before draining the original queue again.

All 69 provenance cases passed on both PostgreSQL and distributed Citus with real Redis. Preflight recovery sent the original verified attachment once and published it. Definitive refusal recovery performed settlement only. Both preserved the overlapping reservation. The email package passed 656 tests, the focused queue and background handler suites passed 31 tests, and the invoice and AlgaPay journeys passed 37 tests. Email, billing including tooling, and server typechecks passed. Logs are under `/tmp/delivery-5143-followup`. The app remained stopped.

## Delivery recovery and issued invoice identity

The PDF reservation identifies the tenant, source, variant, file, digest and attempt. Redis records the dispatch claim before transport. The queue can lease and retry preparation before dispatch. Once transport starts, a lost provider response leaves a non-dispatchable claim and the reservation stays pinned for reconciliation. Provider acceptance and definitive refusal transition the same claim to separately retryable settlement. PostgreSQL recovery replays the accepted email audit, any AlgaPay acknowledgement and exact-file publication. Refusal recovery removes only the refused attempt. Neither settlement enters the transport callback.

The PostgreSQL audit row is unique by tenant and attempt. Publication verifies the reserved document identity and association under the same filing lock used by generation. Publishing a new invoice version assigns its issued identity in the same transaction. Retiring a generation key for a private render preserves the latest published identity. Earlier publications retain their file and digest, and historical downloads still use the existing evidence checks. Historical rows whose previous publication order cannot be established remain ambiguous.

The provider and Redis cannot make a single atomic commit. A worker loss before a definitive provider result is durably recorded requires reconciliation. Automatic recovery after a PostgreSQL outage depends on the Redis claim and receipt surviving. Job and AlgaPay delivery intents use stable claim keys to protect retries.

The staff send dialog and job progress use the same outcome labels. Accepted mail keeps its sent status while settlement retries. Confirmed failures receive retry guidance and delivery uncertainty calls for checking the outcome first.

The baseline was `5ce07797e3874001f79347103d481a3c58756ae7`. The focused baseline probes failed for refusal recovery, latest-issued selection, delayed acceptance, the three local AlgaPay acknowledgement paths and both staff presentations. The baseline runs used the same fixtures against the original implementation, including a private mount for the later test cases. Logs are under `/tmp/5143-final-repair` in `red.log`, `red-refusals.log`, `red-algapay-real.log` and `red-dialog.log`.

The repaired provenance suite passed 76 tests on PostgreSQL and 76 on distributed Citus with disposable Redis. The run exercises concurrent generation, overlapping attempts, historical issuance, pre-dispatch outages, definitive refusal cleanup, accepted settlement, migration replay and tenant-scoped uniqueness. The mixed background batch compares the handler result with job progress read from PostgreSQL. The focused server suites passed 94 tests, the email package passed 656 tests and the dialog suites passed 22 tests. Translation validation passed for eleven locales with no errors or warnings. Migration lint passed.

The migrated database journeys passed 40 cases across invoice payment links, AlgaPay delivery and sync, and invoice render-to-delivery. The AlgaPay recovery fixtures file a PDF and compare its stored bytes and digest with the accepted attachment after replay. The additional rendering suites passed 90 tests, including the isolated page factory, PNG fallback, quote PDF and invoice preview paths. The managed server had a listener when checked. It was stopped, and a local reconciliation hold kept it stopped for the offline verification.

Both offline Turbopack builds passed for executable revision `a1c7c3897492021afcb7a9a3853c64ecb65dc31c` with 78 static pages each. The Community edition guard found the workflow stub. The Enterprise edition guard found no Community workflow stub. The build emitted 19 Community and 20 Enterprise warnings. The server typecheck with the 16 GiB heap, billing including tooling, documents, email and jobs typechecks passed. The edition and typecheck logs are under `/tmp/5143-final-repair/exact`.

## Compiled runtime, refusal timing and resend review

The production billing action and instrumentation can load different copies of the queue class. Both now resolve the same process-wide queue. The offline guard loads the emitted factories and checks that a billing claim reaches the Redis client initialized by instrumentation. It reproduces the split singleton against both prior edition builds.

Redis records an outstanding refusal for the generation identity in the same transition that schedules cleanup. Delivery checks the refusal before PDF generation and when acquiring an immediate dispatch claim. An early retry stops while cleanup is pending, even if PostgreSQL is already available. Only the worker that finishes the affected cleanup removes that attempt’s marker.

An intentional local AlgaPay resend checks the original journal under the connection transaction lock before replacing its reference. After claiming a send, the dispatcher rechecks that reference under the same lock. Accepted or queued work keeps its original reference until settlement completes, and a superseded sender cannot dispatch.

The new compiled guard failed on both `86f12bd6ad` edition bundles and passed on both repaired bundles. The build and edition-output guards passed for CE and EE. PostgreSQL and distributed Citus each passed 76 cases, including all three early retry cases using the production backoff. All seven AlgaPay delivery cases passed, including intervening resends before immediate, background and delayed settlement. The broader migrated journeys passed 40 cases. The 94 focused server tests, 90 rendering tests and 656 email tests passed. The application remained stopped. Logs are under `/tmp/delivery-round2`.

Server, email and billing typechecks passed, including billing tooling. Localization validation passed for all eleven locales. No database migration was added in this follow-up.

## Queue content across compiled module graphs

The journal can receive a template processor from a different compiled module graph. Enqueue renders through the processor interface before writing to Redis. The serialized message carries the rendered subject, HTML and text alongside its original attachment and reservation. The compiled guard constructs the processor imported by the billing action and checks the serialized payload. The database regression sends through a processor from another JavaScript realm and verifies provider dispatch, audit and publication.

Both `10d4a16044615ba1dc6834bee07fe79b3492d637` edition outputs failed the extended guard because the Redis JSON contained a processor object. The PostgreSQL and Redis regression failed on the same revision with `params.templateProcessor.process is not a function` before the provider call. The repair passed all 76 provenance cases on PostgreSQL and all 76 on distributed Citus. Delayed replay called the provider once, recorded the delivery, published the original PDF bytes and digest, cleared the queue entry, and released the completed reservation while preserving the overlapping attempt.

The email package passed 656 tests. The focused server and rendering suites passed 94 and 90 tests. The server typecheck with a 16 GiB heap and the billing, billing tooling and email typechecks passed. Both offline Turbopack builds generated 78 static pages and passed their edition-output checks and compiled round-trip guard. The application server remained stopped.

All 40 migrated journey cases passed across the payment link, render-to-delivery, AlgaPay sync and AlgaPay delivery suites. The initial run hit a Redis snapshot write error. With a writable snapshot directory, the remaining AlgaPay case exposed a processor test double missing `process()`. The fixture now uses the real processor and checks rendered content at delayed dispatch. The dedicated rerun passed all seven AlgaPay delivery cases, including a single delayed dispatch and settlement after an acknowledgement outage and intervening resends. Logs are under `/tmp/delivery-round3`.

## Delivery state after edited amounts and delayed settlement

A distinct email request compares its newly rendered PDF with any verified PDF pinned by an earlier delivery. When the content differs, the request stops before dispatch and asks staff to resolve the earlier delivery. Chromium's render timestamps in the PDF information dictionary are excluded from this comparison. The protected file, digest, associations and reservations still refer to the original bytes. The same scheduled or AlgaPay operation can replay its journal state, and downloads continue to use the established issuance rules.

The delayed queue carries the owning job ID, invoice number and attachment attempt alongside the existing tenant and invoice identity. The worker records acceptance, refusal, exhausted preflight or an unconfirmed outcome on the owning job. Both writers lock the job row. A late initial summary preserves a settlement for the same attempt, and the counts are derived from the merged rows. Legacy queue entries can still settle their attachments. Entries created without job identity cannot update a job by inference.

Redis claims guard provider dispatch for the generation while the outcome remains unresolved. Scheduled dispatch claims can resume job reconciliation without the queued message or PDF payload. An accepted delivery is marked as finishing automatically only after Redis confirms that it retained the receipt and indexed the settlement. When both retention and settlement fail, the action reports acceptance and shows the attempt reference for manual reconciliation. The reference identifies the pinned attempt in the journal and invoice or sales-order document. If acceptance itself was never persisted, a later process can still recognize the dispatch claim and prevent another provider call.

Acknowledged delegated and local AlgaPay outcomes are recorded as sent before the handler attempts progress writes. A failed progress write leaves a separate marker in the summary. A replay can restore the progress details using the existing acknowledgement. Explicit scheduled delegation resends reuse the job's delivery reference on replay.

Review the edited-amount overlap first on immediate invoices, scheduled invoices and sales-order confirmations. Then review a provider acceptance with both recovery writes unavailable and compare the staff guidance with the durable-receipt case. The Wait-and-retry decision stays with Human Review Approval. Merge conflicts with main remain for Resolve Conflicts.

The executable revision is `92937a053390bf64c932a0a641e7a5f771f8fc27`. The baseline at `261616f0ae699f753095b04739938fb95b534e12` failed six PostgreSQL/Redis regressions and four acknowledgement fault-injection cases. The controlled baseline provider received the original `10000` PDF with the pinned digest on all three distinct sends after the amount changed to `20000`. The logs are `/tmp/delivery-round4/baseline-transport-proof.log` and `/tmp/delivery-round4/baseline-ack.log`.

| Verification | Result | Evidence under `/tmp/delivery-round4` |
| --- | --- | --- |
| Full generated document provenance with real Redis | 82 PostgreSQL cases and 82 distributed Citus cases passed | `final-tests/pg.log`, `final-tests/citus.log` |
| Migrated invoice and AlgaPay journeys | 44 passed, including 11 AlgaPay delivery cases | `final-tests/journey.log` |
| Focused server and billing regressions | 98 passed | `final-tests/focused.log` |
| Email package | 657 passed | `verified-tests/email.log` |
| Rendering and preview regressions | 90 passed, with 224 additional rendering and safe-fetch tests passed | `verified-tests/rendering.log`, `rendering.log` |
| Staff dialogs and reopened job progress | 18 passed | `verified-tests/dialog.log` |
| Billing and its tooling, email, jobs and server typechecks | Passed. Server used a 16 GiB heap | `verified-tests/type-*.log` |
| Translation validation | 11 locales, zero errors and warnings | `verified-tests/translations.log` |

Job progress uses the existing metadata column. Existing attachment and audit migration replay and rollback cases remain in the passing provenance suite. No schema change was required.

The Seattle application was running at entry. Source reconciliation independently restarted it from 01:37:38 to 01:52:58 EST after the initial stop. The server was stopped again, the user source timer was stopped, and the existing `alga-delivery-repair-5143.hold` marker was set. Verification used standalone processes, isolated databases and controlled providers. No application endpoints or live browser checks were used.

The Community and Enterprise offline Turbopack builds each generated 78 static pages and passed their edition-output guard and compiled PDF journal and processor round-trip check. Each compiled bundle round-tripped the scheduled job identity alongside rendered content and the attachment. The 19 Community warnings and 20 Enterprise warnings match the preceding build counts. Build and guard evidence is under `/tmp/delivery-round4/build-artifacts`.

## Publication during a concurrent email render

When an earlier delivery settles between the start of an email render and acquisition of the filing lock, the newly issued PDF is reusable only if it matches the new render. If the content differs, filing keeps the fresh PDF and retains the earlier issued document, file and digest. The invoice's issued identity advances when the new delivery is accepted. The ordinary download path can still reuse a PDF issued during its render.

The three regression cases settle the original delivery at the next upload, after the edited PDF has rendered and before filing. At `e8180401765b93437ab28825ebff40207d0f4548`, all three provider captures contained the old total of 10000 for the second delivery. The reproducible baseline is in `/tmp/delivery-round5/baseline.log`. The reviewer’s original invoice cases and evidence are in `/tmp/review5143-r4-ORGbvm`.

Executable `86398809971779bd9600b7ddd04bb8d6374abd36` passed all 85 provenance cases on PostgreSQL and all 85 on distributed Citus with real Redis. Each new provider capture contained 20000, and the original issued file and digest survived. The 90 rendering tests passed. Billing, billing tooling and server typechecks passed. The expanded focused run passed 103 cases. Its rendered-locale test failed because its database mock throws during filing, with the same failure reproduced against the baseline. Logs are under `/tmp/delivery-round5`.

All 44 migrated journeys passed, including the AlgaPay progress-write fault cases and delayed receipt recovery. The email package passed 657 tests and the staff components passed 18 tests. Email and jobs typechecks and translation validation also passed. The Seattle application and its source timer remained stopped throughout this follow-up.

Both offline Turbopack builds generated 78 static pages and passed the edition-output and compiled PDF journal and processor round-trip guards. Build and guard logs are in `/tmp/delivery-round5/build`.

## Publication before the initial issued lookup

Email delivery renders before it can reuse an issued PDF. The comparison runs under the filing lock even when the earlier delivery settled before rendering began. Ordinary downloads retain the pre-render lookup. Scheduled and local AlgaPay operations check the journal for an existing outcome before filing, and the dispatch claim still protects against concurrent replay.

The initial-lookup fixtures complete the original delivery inside the refusal check. The separate blocked-send fixtures retry after the original delivery succeeds. Both sets cover immediate invoices, scheduled invoices and sales confirmations. The scheduled fixture also replays the original operation after acknowledgement and verifies that it keeps the issued file and never uploads or sends again. All six distinct-delivery cases attached the old total of 10000 at `4ea54397e8648286db832d5f6e938319ccf3469c`. Evidence is under `/tmp/delivery-round6/baseline.log`. The reviewer’s original invoice cases and log are under `/tmp/lead5143-r5-HWvGHf`.

Executable `992a927fd69508135e38011251e3e64f723734ab` passed all 88 provenance cases on PostgreSQL and on distributed Citus with real Redis. Each of the six regressions attached 20000. The during-render overlaps, delayed settlement, receipt recovery and progress fault cases remain covered. All 44 migrated journeys, 103 focused tests, 90 rendering tests, 657 email tests and 18 dialog tests passed. Billing and its tooling, server, jobs and email typechecks passed. Translation validation passed for 11 locales with no errors or warnings. Logs are under `/tmp/delivery-round6`. The Seattle application and source timer stayed stopped throughout this follow-up.

Both offline Turbopack editions generated 78 static pages and passed their edition-output and compiled PDF journal and processor round-trip guards. The build and guard logs are under `/tmp/delivery-round6/build`.

## PostgreSQL delivery recovery and scheduled replay

The tenant-scoped journal records the immutable attempt, original reservation, operation identity and recovery schedule before dispatch. A provider verdict moves the attempt to accepting or refusing before filing or release. Settlement matches the original document, file and digest. Recovery can settle a stored verdict without dispatching again. Redis keys still coordinate with older queue entries during rollout. Cleanup compares the attempt on the key before clearing it.

The queue keeps the rendered envelope for queued attempts in PostgreSQL. Recovery reads the pinned PDF by its original identity and verifies the digest before recreating a missing Redis entry. A dispatch lease can expire without authorizing another provider call. If both stores are unavailable through outcome recording, the journal retains the original attempt and its recovery deadline. Reconcile that attempt with the provider before releasing its reservation. If PostgreSQL recorded the verdict and only the release failed, the worker settles it automatically.

Scheduled jobs bind their operation to the attempt they observe. Settlement updates their invoice outcome, counts and detail rows under row locks. Reopening a mixed batch preserves the other invoices and a late summary write preserves the confirmed result. Replay checks the operation before creating delivery steps. A second lookup before filing and another before email preparation cover a delivery that becomes visible while the handler is resolving the invoice.

Migrate the database before starting the new worker. Existing Redis entries without a journal row can still settle from their retained receipt or be adopted before a delayed provider call. An old unresolved dispatch still needs provider reconciliation. Keep the Redis queue and document reservations through rollout and drain in-flight deliveries before rolling back the journal tables.

Review dual-service refusal recovery first, then late provider acceptance after callback timeout, and then acceptance and refusal across linked AlgaPay jobs. Decision 6, Wait-and-retry on PDF filing failure, remains open for the captain at Human Review Approval. The Seattle application stays stopped under the existing `alga-delivery-repair-5143.hold` marker. Resolve Conflicts owns the merge against main.

## Delivery recovery verification

Executable revision `ce99f6094a94af3ee2a0ed58f3e2832b42259084` includes the tenant-scoped journal migration in `74187b49fd` and the delivery and replay changes in `ce99f6094a`. The journal leases dispatch and recovery, retains provider verdicts and the original reservation, and links scheduled operations to their attempt. Terminal settlement updates every linked job while preserving newer outcomes and other invoices in a mixed batch. Scheduled replay checks the operation before filing or creating detail rows.

| Regression | Persisted and provider evidence |
| --- | --- |
| T041 | With Redis disconnected after the claim, PostgreSQL settled both acceptance and refusal. Restart cleared the stale claim. The provider received the original once and the edited PDF once. |
| T042 | Refusal with failed Redis retention and failed release returned the attempt reference. Recovery settled a retained PostgreSQL refusal. When both stores missed the verdict, the reservation stayed protected until provider-confirmed reconciliation. The corrected send reached the provider once. |
| T043 | Acceptance after the queue callback timeout settled the original attempt by ID. The reopened job showed Sent and the published document and file digest matched the original attachment. The worker cleared the claim and a later distinct send succeeded. |
| T044 | Four cases linked a distinct resend job to a queued AlgaPay send originating from an immediate action or another job. After acceptance or refusal, every existing job reopened with its terminal summary and matching email and PDF details. The controlled provider ran once for the original. |
| T045 | Accepted replay showed Sent with completed steps. Queued replay showed Pending with completed steps and settled when the original did. The tests assert one render and one original provider dispatch, including recovery after the Redis payload is lost. |

When a verdict could not be retained, use the staff-visible attempt ID to check the outcome with the provider. After the lease expires, the server-side `reconcilePdfDelivery(tenant, attemptId, outcome)` in `pdfDeliverySettlement.ts` applies the confirmed verdict to the original reservation. Pass `'failed'` only for a confirmed refusal. A confirmed acceptance takes its provider receipt. A retained refusal can settle automatically.

The earlier PostgreSQL and Citus timeouts did not recur when each lane ran alone on its original seed. The initial Round 9 Redis container exited before collection because it used the image's default entrypoint. The retry started Redis directly and verified it with `PING`. The earlier AlgaPay sync failure came from running the Community AI-schema placeholder in the Enterprise overlay. Knex failed before the S1 simulator and left an admin pool connected during failed teardown. The verified journey overlay takes the Enterprise file on filename collisions and isolated the PostgreSQL, Redis and S1 fixtures.

| Check | Result | Evidence under `/tmp/delivery-round9` |
| --- | --- | --- |
| Server typecheck | Exit 0 with a 16 GiB Node heap | `type-server.log`, `type-server.status` |
| PostgreSQL 15.20 and real Redis | 96 passed, 0 failed, 0 skipped | `pg-verified.log`, `pg-verified.status` |
| Distributed Citus 12.1.6 and real Redis | 96 passed, 0 failed, 0 skipped. Migration retry and rollback passed. Each journal table used 32 tenant shards with all expected indexes valid. | `citus-final.log`, `citus-final.results.json`, `citus-catalog.log`, `citus-shard-indexes.log` |
| Migrated delivery journeys | 48 passed, 0 failed, 0 skipped. Includes all 7 AlgaPay sync cases and all 4 distinct intervening-resend cases. | `journey-final.log`, `journey-final.results.json` |
| Community Turbopack | Exit 0, 78 of 78 static pages, workflows and compiled PDF queue guards passed. The 19 warnings match the earlier Community build. | `build/build-ce.log`, `build/guard-ce.log`, `build/bundle-ce.log` |
| Enterprise Turbopack | Exit 0 on retry, 78 of 78 static pages, workflows and compiled PDF queue guards passed. The 20 warnings match the earlier Enterprise build. | `build/build-ee.log`, `build/guard-ee.log`, `build/bundle-ee.log` |
| Focused delivery and rendering | 101 passed across ten files, including attempt-scoped Redis claim cleanup | `focused-final.log`, `focused-final.status` |
| Billing and jobs typechecks | Exit 0, including billing tooling tests | `type-billing.log`, `type-jobs.log` |

The first Enterprise compile exhausted host memory and exited 137 with both editions' output directories on tmpfs. The OOM receipt is in `build/oom-build-ee.log` and `build/oom-kernel.log`. The Community archive passed its integrity check at `build/next-ce.tar.zst`. The verified Enterprise output directory is recorded in `build/next-ee.path`. The disk-backed retry kept more than 10 GiB free on root and used the same private mounts.

The Round 8 receipts predate the repair commit and came from the worktree based on `74187b49fd`. They have no separate immutable source snapshot. The email package (657), rendering (90), staff dialogs (18), email typecheck, migration lint and translation validation (11 locales, zero errors and warnings) remain applicable to their tested paths. The earlier 96-case PostgreSQL result remains in `/tmp/delivery-round8/pg-final.log`. The new run tests the committed executable, which includes later scheduled-handler and job-progress edits.

The managed server and source-reconciliation units stayed stopped with the reconciliation hold engaged. Decision #6 remains open at Human Review Approval. The active filing-failure policy is Wait-and-retry.

## Dispatch recovery and operation identity

The delayed worker takes a tenant-scoped lock on the journal row before claiming Redis. Transport can start after the transition to `dispatching` commits. A rolled-back dispatch write leaves a `queued` row with its original envelope. A recovery sweep verifies the stored PDF and takes the same row lock before restoring a stranded entry. Redis transitions compare attempt IDs so the worker can replace its own stale claim while preserving unrelated claims and retained verdicts.

A ready worker can replace an initial lock left behind after durable enqueue. The enqueue caller can move only its own immediate dispatch to `queued`. A delayed worker that has already committed its claim keeps that state when the enqueue caller returns.

The journal distinguishes a matching operation or explicit job binding from contention on the PDF generation key. A distinct blocked send reports the existing previous-delivery guidance and keeps its own job separate. It can be retried after the earlier attempt settles. Existing accepted replay and explicit AlgaPay resend links still follow their recorded attempts.

The new PostgreSQL and Citus cases use real Redis. They cover a failed database dispatch write after Redis claims, an interrupted Redis acknowledgement after durable enqueue, an enqueue caller returning while the delayed provider is already in flight, and a distinct scheduled send during accepted publication. Each case verifies provider calls and durable attempt state. The recovery cases also verify the exact reserved attachment and the final Redis claim state.

Verified executable revision `70da04efd6528ac07695998cfe57bd30d1cd6bbb`. PostgreSQL and distributed Citus each passed 100 tests with real Redis. The migrated journeys passed all 48 tests with zero failures or skips, including seven AlgaPay sync tests. The focused suite passed 101 tests and the email package passed 657 tests. Server, billing, billing tooling, and email typechecks passed. Both Turbopack editions generated 78 static pages and passed their workflows and compiled PDF queue guards.

Logs, exit receipts, and both verified edition archives are under `/tmp/delivery-round10`. The managed server stayed stopped under the reconciliation hold. Decision #6 remains open. The active filing-failure policy is Wait-and-retry.

## Recovering prepared and legacy deliveries

Filing a delivery reservation now writes a `prepared` journal row in the same transaction as the PDF pin. A failed journal insert rolls back the pin. An eligible sender must activate the prepared attempt before calling transport. On lease expiry, the worker fences the prepared attempt by moving it to cleanup before releasing that exact reservation. Dispatches with an unknown provider outcome retain their existing reconciliation behavior.

The worker adopts a pre-migration queued envelope in PostgreSQL before leasing the Redis entry. A failed adoption leaves the payload, ready score, and retry count intact. Once adopted, the entry follows the same locked dispatch transition and verified attachment recovery as a new queued delivery.

Apply `20261231102000_allow_prepared_pdf_delivery_attempts.cjs` before deploying workers that write prepared attempts. Replace older recovery workers before prepared leases can expire. On rollback, the migration converts prepared attempts into cleanup-only refusals with their recovery schedule intact, so the prior worker can release them.

The new cases inject a database failure immediately after preparation, reject the prepared journal insert, and fail legacy adoption and dispatch writes separately. After worker restarts, the corrected send reaches the provider once with the edited PDF. Legacy recovery delivers the original verified attachment once. The rollback case checks how the previous worker can recover expired preparations.

Verified executable revision `2482f23ef281c7693be103e362b272be2ad70521`. The test receipts record the starting HEAD and the changed files match `/tmp/delivery-round11/source-files.sha256`.

| Check | Result |
| --- | --- |
| PostgreSQL with real Redis | 105 passed, 0 failed, 0 skipped |
| Distributed Citus with real Redis | 105 passed, 0 failed, 0 skipped, including migration retry and rollback |
| Migrated delivery journeys | 48 passed, 0 failed, 0 skipped, including all 7 AlgaPay sync cases |
| Focused delivery and email suites | 101 focused tests and 657 email tests passed |
| Typechecks and migration lint | Server, billing, billing tooling and email typechecks passed. Migration lint found zero violations. |
| Community offline Turbopack | 78 of 78 static pages. Workflows and compiled PDF queue guards passed. |
| Enterprise offline Turbopack | 78 of 78 static pages. Workflows and compiled PDF queue guards passed. |

The initial Citus run rejected the compound constraint change. Splitting the two ALTER statements within the migration transaction resolved it. The final PostgreSQL and Citus runs both include the rollback and restart cases. Logs, exit receipts and verified edition archives are under `/tmp/delivery-round11`. Earlier rendering, dialog and translation evidence still applies.

The managed server and both source-reconciliation units stayed stopped under the reconciliation hold. Wait-and-retry remains active on filing failure. Decision #6 remains open for Human Review Approval.

## Invoice delivery outcomes

`mapInvoiceDeliveryOutcome` classifies immediate sends, scheduled sends, and replays from transport and journal evidence. Provider acceptance counts as Sent, including acceptance that requires manual reconciliation. Explicit resends waiting for the original send to finish filing remain pending. An uncertain delivery or a refusal with cleanup outstanding shows Unconfirmed and retains the original reference. A refusal with cleanup complete counts as Failed.

The queue retains the original envelope and PDF reservation before acknowledging enqueue. A PostgreSQL failure in the follow-up write leaves the invoice Pending. A restarted worker dispatches and files the same PDF under the original attempt. Scheduled observer registration and job detail writes can fail independently of the delivery verdict. The summary keeps that verdict and records the progress error.

The regressions in T047 through T050 reproduced the problems at `b09aa35b78a786a8b91c5ac88356966400afddcc`: two false Sent resends, two false failures after durable enqueue, an observer exception replacing Unconfirmed, and four numeric placeholders in the staff views. The AlgaPay cases mix the original attempt with a successful send to verify the totals. The pseudo-locales use the English provider-reconciliation instruction and retain `{{reference}}`.

Review the explicit uncertain and refusing AlgaPay resends first. Then review recovery after durable enqueue and scheduled replay after observer registration fails. Wait-and-retry remains active for filing failure. Decision #6 remains open for Human Review Approval.

Verified executable revision `4a34c541e00bb228c914140a40d65d9ea4001a4f`. Logs and build outputs are under `/tmp/invoice-outcomes`.

| Check | Result |
| --- | --- |
| PostgreSQL and distributed Citus, each with real Redis | 108 passed on each backend, zero failures or skips |
| Migrated Enterprise delivery journeys | 50 passed, zero failures or skips, including uncertain and refusing AlgaPay resends |
| Focused suites | 101 delivery and queue checks, 657 email tests, and 12 staff UI tests passed |
| Typechecks | Billing and billing tooling, jobs, email, and server with a 16 GiB heap passed |
| Translations | 11 locales passed validation without errors or warnings. The invoicing pseudo-locales match the generator exactly and preserve both reconciliation placeholders. The broader parity suite flags existing inventory namespace drift in both pseudo-locales. |
| Sequential Community and Enterprise offline Turbopack | Each generated 78 static pages on disk-backed output. Both edition-output guards and compiled PDF queue guards passed. |

The source reconciler briefly restarted the application after the initial stop. The server was stopped again before baseline verification, the reconciliation hold was restored, and the source timer was stopped. All verification used standalone fixtures and offline builds. The managed server remains stopped.

### Scheduled AlgaPay resend replay

A job alias resolves the original AlgaPay operation before reading Redis. The receipt must match the registered attempt ID. An explicit resend observing a prior attempt retains its deferred status while that attempt is filing. A matching manual acceptance receipt retains Sent and its original reconciliation reference on both invocations.

The two regressions failed independently on `183946f00f` and passed on `f2b72478a03935514445aad193ec36e9a208f9f2`. Four isolated recovery runs exercised immediate, background, delayed, and Redis manual acceptance scenarios with two invocations per resend. The runs checked returned and persisted outcomes and verified zero extra dispatches. The receipt regression also checked that a mismatched attempt ID cannot establish acceptance.

The remaining 47 migrated journeys passed. PostgreSQL and distributed Citus each passed 108 provenance tests with real Redis. All 101 focused and 657 email tests passed. Billing, billing tooling, jobs, email, and the 16 GiB server typechecks passed. Both disk-backed Turbopack builds generated 78 static pages and passed their edition-output and compiled PDF queue guards. Logs are under `/tmp/invoice-alias-replay`. The application stayed stopped.

### Observer persistence with Redis-only acceptance

A resend observer registers against the locked attempt row. When the row is still dispatching or uncertain, the observer can use a previously verified acceptance for the same attempt to record job progress. Deferred resends remain Pending until settlement. A worker verdict already recorded in the journal takes precedence over the observer's earlier read.

On baseline `998ea8bc24`, a PostgreSQL constraint blocked the transition to accepting while Redis retained the receipt. A resend returned Pending but stored Unconfirmed. On executable `2ea53019e4988df27c6218ce3386710f5ae4312c`, both resend runs returned and stored Pending with the original attempt and no extra dispatch. The original worker settlement changed the job to Sent. Replaying with the pre-settlement evidence kept the newer worker result. The mismatched-attempt test passed in its own fixture.

Five isolated recovery cases and 47 surrounding migrated cases passed. PostgreSQL and distributed Citus each passed 108 provenance tests with real Redis. All 101 focused checks and 657 email tests passed. Billing, billing tooling, jobs, email, and the 16 GiB server typechecks passed. The disk-backed Community and Enterprise Turbopack builds each generated 78 static pages and passed their edition-output and compiled PDF queue guards. Evidence is under `/tmp/invoice-observer-receipt`. The application stayed stopped.
