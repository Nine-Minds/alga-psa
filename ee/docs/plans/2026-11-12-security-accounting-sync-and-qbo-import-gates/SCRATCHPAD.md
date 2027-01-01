# Scratchpad — Accounting sync and QBO import gates

- Plan slug: `2026-11-12-security-accounting-sync-and-qbo-import-gates`
- Created: `2026-11-12`

## Decisions

- (2026-11-12) One feature per finding (F001-F009); supporting infrastructure features F010-F015. All nine findings kept; none dropped.
- (2026-11-12) Findings were written against earlier merge commits. Triage below was done against `origin/main` (c840595492). The local `main` checkout was 154 commits behind and lacks the PR that introduced F008's code, so read that finding on `origin/main` (`git show origin/main:<path>`).

## Triage on current main (still present / moved / apparently fixed)

- F001 export created_by: STILL PRESENT. `accountingExportActions.ts:187` `createdBy: input.created_by ?? user.user_id`; REST controller `ApiAccountingExportController.ts:129` `created_by: body.created_by ?? apiRequest.context.userId`. `runtime.ts:21-27` is the internal worker path (`input.created_by ?? null`).
- F002 credit remote_mutate: STILL PRESENT. `creditActions.ts:128` uses `hasPermission(user, ...)`; REST callers `InvoiceService.ts:~1891` and `FinancialService.ts:~738` pass only the effective user. `hasApiContextPermission` exists in `server/src/lib/api/middleware/apiContextPermission.ts:17`.
- F003 getCustomerMatchCandidates: STILL PRESENT (`qboOnboardingActions.ts:155`, only `checkCatalogReadAccess`). The same helper also gates `getOnboardingWizardState` (:941); review it too.
- F004 getHistoricalInvoiceMatches: STILL PRESENT (`qboOnboardingActions.ts:578`).
- F005 previewQboItemImport: STILL PRESENT (`qboItemImportActions.ts:68`, catalog_read only).
- F006 executeQboItemImport: STILL PRESENT (`qboItemImportActions.ts:89-90`, exports_execute + service:create only).
- F007 voidInvoice: STILL PRESENT. `voidInvoiceActions.ts:88-90,150` and `InvoiceService.ts:1548-1549,1585` still use `hasConnectedQboRealm` (QBO credentials only, `accountingSyncSettings.ts:~153-166`).
- F008 resolveIntendedProvider: MOVED/PRESENT on origin/main. The function lives in `syncTarget.ts` (~85-106) and returns any truthy `preferredAdapterType`; `connectedAccountingIntegration.ts` `selectConnectedAccountingIntegration` has no branch for an unknown adapter so it falls through to realm/default resolution. The three actions in `accountingSyncActions.ts` still take `selection` unvalidated. A stale local checkout shows the older tenant-wide `assertNoActiveProviderDisconnect` instead; do not be misled.
- F009 importTaxForInvoice: STILL PRESENT. `externalTaxImportService.ts:116-123` selects first mapping without `deleted_at`; writes at 200-314 are not in a transaction (plain `knex`/`db`). PARTIAL MITIGATION elsewhere only: the export-side adapter queries (QBO ~1472, Xero ~1018) filter `deleted_at`, but the `fetchExternalInvoice` charge-line metadata lookups (QBO ~1527, Xero ~1078) still do not (F014). `invoiceMappingRepository.findInvoiceMapping` (:60-87) is the live-only API to reuse.

## Discoveries / Constraints

- `importTaxForInvoice` is also called by `batchImportPendingTaxes` (:375) and by `accountingExportService.ts:~864` after delivery, so the fix covers all three paths.
- Invoice external-sync lock lives in `packages/db/src/lib/invoiceExternalSyncLock.ts`; lock-order contract is documented in `creditActions.ts` / `voidInvoiceActions.ts`; keep it.
- Credit `systemPolicy` (finalize auto-apply) intentionally skips the actor remote_mutate gate; leave unchanged.
- Existing tests to extend: `packages/billing/src/actions/{accountingExportActions,qboOnboardingActions,qboItemImportActions,voidInvoiceActions,accountingSyncActions.org}.test.ts`; DB-backed: `server/src/test/integration/accounting/{externalTaxImport,mappingPermissions}.integration.test.ts`, `packages/billing/src/services/accountingSync/*.db.test.ts`.
- Check default role grants in `server/migrations/utils/permissions/catalog.cjs` before tightening (Finance default role does not hold `service:read`).

## Commands / Runbooks

- Read a finding on current main: `git show origin/main:<path> | sed -n 'A,Bp'`.
- Citations: `grep -n "hasConnectedQboRealm" -r packages server/src` to find all QBO-only predicates used in permission decisions.

## Links / References

- Source findings (verbatim): `source-findings.md` in this folder.
- Source PRs: 4271, 4076 (two cards), 4124, 4031, 4302, 4219.

## Open Questions

- F004: `invoice:read` vs a dedicated transaction-read capability.
- F001: reject vs strip unknown REST body keys.

## Revision 1 implementation

The working branch and `origin/main` started at `ecd1fe7b1aa18183c29be6270870e53da6ee5051`. Line numbers in the baseline column are pinned to that commit. All nine findings were confirmed. F013 adds mapping revalidation to a financial write transaction that already existed at the baseline.

| Feature | Baseline evidence | Resolution |
| --- | --- | --- |
| F001, F011 | `accountingExportActions.ts:187` and `ApiAccountingExportController.ts:129` preferred the caller's actor. | Browser creation takes the verified user. REST uses the verified request user ID, retains the workspace acceptance check, and strips unknown fields via Zod. The server runtime accepts a trusted actor as a separate argument, and scheduled invoice and vendor bill creation explicitly use system ownership. The persisted batch actor feeds storage and workflow publishing. |
| F002, F015 | `creditActions.ts:135` checked only the effective user. `InvoiceService.ts:1952` and `FinancialService.ts:754` passed only that user. | Both REST services supply a callback that checks the full API context on the credit transaction. Browser calls use their authenticated user. The shared engine now lives in `services/creditApplicationService.ts`, outside the public action module, with the finalize system policy preserved. |
| F003, F004, F010 | `qboOnboardingActions.ts:152,575` checked only the remote catalog permission. | The shared multi-permission guard calls RBAC once. Customer candidates also require `client:read`. Historical matches also require `invoice:read`. |
| F005, F006, F010 | `qboItemImportActions.ts:68,89–90` omitted local catalog read, update, and mapping grants. | Preview requires both read grants. Execute requires all four mutation grants before the feature flag lookup, realm resolution, or import. |
| F007, F012 | `voidInvoiceActions.ts:107,168` and `InvoiceService.ts:1585,1623` consulted QBO credentials only. | Both paths require `invoice:void` and check the connected inventories for both providers at entry and under lock. A connected tenant with an ambiguous default still requires remote-mutate. REST evaluates both acting subjects. The mapping is consulted after authorization. |
| F008 | `syncTarget.ts:119,134` checked an unvalidated intended provider and then resolved the target again. | Three mutating actions validate with the canonical provider enum. The guard resolves once, then checks the selected adapter's active disconnect. If resolution fails, the validated selection and disconnect targets determine whether to report a tombstone. |
| F009, F013, F014 | `externalTaxImportService.ts:121,203` read the first mapping and did not revalidate it in the write transaction. `quickBooksOnlineAdapter.ts:1569` and `xeroAdapter.ts:1175` looked up line metadata independently. | The invoice mapping repository supplies exactly one live row. Post-delivery import specifies the batch's provider and realm. The adapter receives only that row's invoice ID and metadata. After the fetch, tax import takes the shared invoice lock, locks and re-reads the mapping, and checks the fetched external ID and mapping snapshot before applying changes. Batch import continues after a per-invoice failure. |

### Onboarding review and default grants

- `getOnboardingWizardState` returns connection state and wizard timestamps. `catalog_read` covers that payload.
- Direct customer linking retains its mapping mutation gate. Bulk exact linking also requires the grants used to read customer and billing-profile candidates. Both customer creation actions read client data and create mappings, so they require client read and mapping management alongside export execution.
- Historical linking queries local invoices and reads a remote invoice, so it requires invoice read and catalog read alongside mapping management. Backfill reads provider payments and local invoices and records payments, so it requires catalog read, invoice read, and invoice payment alongside export execution.
- Wizard completion writes the date, enablement flag, and completion timestamps under export execution. The broader sync-settings action requires connections management because it can change the default company. Wizard completion neither accepts nor changes the selected company.
- The current PSA catalog grants Finance `client:read`, `invoice:read`, `service:read`, `invoice:payment`, and the catalog, export, and mapping capabilities. Admin is the default holder of `service:create`, `service:update`, and `remote_mutate`. Finance can read default onboarding data and preview item changes, but cannot execute item import or void invoices when an integration is connected without additional grants. Custom REST credit callers also need `credit:update` on both acting subjects. Default grants were preserved.
- The former QBO-only connection helper had no other production callers. The separate local-only void action continues to require its explicit remote-mutate permission. Provider-specific enqueue and remote-operation dispatch remain in the existing sync engine.

### Verification matrix

| Test | Evidence |
| --- | --- |
| T001 | `accountingExportActions.test.ts` and `apiAccountingExportController.test.ts` verify trusted actor binding. The REST case in `invoiceSelection.integration.test.ts` persists the verified actor. The IIF case in `accountingExportConnectionSelection.db.test.ts` verifies the browser batch actor, the `external_files.uploaded_by_id` row, and the `FILE_UPLOADED` actor. |
| T002 | The export action suite exercises explicit worker attribution and null system attribution with the same submitted input. The public type and REST schema omit the actor field. |
| T003 | `creditDrawdownConcurrentApply.test.ts` exercises both REST services with permission lookup controlled at the RBAC seam and a real credit transaction. An act-as principal without remote-mutate leaves invoice credit, allocations, ledger rows, available credit and the queue unchanged. |
| T004 | The same suite covers authorized REST queueing pinned to the realm, a remote permission revocation while the transaction waits, local-only behavior, and the system policy. `invoiceFinalization.kindClassification.test.ts` exercises the finalize caller. |
| T005 | `qboOnboardingActions.test.ts` exercises both grants independently, no DB handle or customer call on denial, and exact candidates with both grants. |
| T006 | The same suite verifies no DB handle or QBO client on denial, then matches historical invoice rows when both grants are present. |
| T007 | `qboItemImportActions.test.ts` denies either missing grant before realm resolution and returns protected preview values to the authorized caller. The item import service and resolver suites cover the actual diff. |
| T008 | The item import action suite denies each of the four grants independently with no import invocation. The import service suite covers the authorized updates and links. |
| T009 | The credit concurrency suite exercises browser and REST void against a Xero-only fixture with real invoice, credit and queue rows. It asserts the denial and the subsequent authorized void and enqueue. |
| T010 | The action and REST void suites cover disconnected and connected decisions, including connection or permission changes under lock. The DB suites supplement those cases with fixture-backed local void and Xero-backed decisions. See the ordering follow-up below for the eight pre-lookup cases and the extended DB parity checks. |
| T011 | `accountingSyncActions.disconnectScope.test.ts` sends invalid provider and realm values through all three mutating actions and asserts no credential lookup, cycle or queue write. |
| T012 | The export connection DB suite uses real disconnect records with live credentials, then a tombstoned target, and proves a valid unrelated provider remains available. The action suite also checks a disconnect beginning during target resolution. |
| T013 | `externalTaxImport.integration.test.ts` rejects missing, tombstoned, unlinked, ambiguous, realm-less and wrong-target mappings before the adapter runs, with invoice, charge and audit snapshots intact. |
| T014 | The export connection DB suite commits an unlink on a separate transaction during the provider fetch. The external tax suite verifies revalidation, unchanged financial rows, and success for the next invoice in the same batch. |
| T015 | The QBO discount tax and Xero adapter suites verify that validated charge-line metadata drives matching without another mapping query. |
| T016 | The external tax suite verifies imported charge tax, invoice tax source, header totals, audit record and post-delivery import. It also verifies rollback after a write-time payment reservation refusal. |

### Commands and results

Run the Vitest commands from `server/`. The database commands used a disposable PostgreSQL cluster with `CI=1 REQUIRE_DB=1 EDITION=ee NEXT_PUBLIC_EDITION=enterprise`, explicit admin/application credentials, and isolated `TEST_DB_NAME` and `DB_NAME_SERVER` values.

```bash
../node_modules/.bin/vitest run ../packages/billing/src/actions/{accountingExportActions,qboItemImportActions,qboOnboardingActions,accountingSyncActions.disconnectScope,accountingSyncActions.org,voidInvoiceActions}.test.ts ../packages/billing/src/services/accountingSync/{qboItemImportService,qboItemResolver}.test.ts ../packages/billing/tests/{qboDiscountTaxSpread,discountExportTax}.test.ts src/test/unit/accounting/{xeroAdapter.spec,externalTaxConsumers.servicePeriods.test}.ts src/test/unit/api/{apiAccountingExportController,InvoiceService.voidInvoice,FinancialService.bulkInvoiceOperation}.test.ts src/test/unit/billing/{invoiceFinalization.kindClassification,projectDepositCreditExpirationFallback}.test.ts --maxWorkers=2
../node_modules/.bin/vitest run src/test/integration/accounting/externalTaxImport.integration.test.ts src/test/infrastructure/billing/credits/creditDrawdownConcurrentApply.test.ts --maxWorkers=1 --no-file-parallelism
../node_modules/.bin/vitest run --config vitest.workspace-db.config.ts ../packages/billing/src/services/accountingSync/accountingExportConnectionSelection.db.test.ts src/test/integration/api/invoiceService.creditRefundStatus.db.test.ts --hookTimeout=300000
../node_modules/.bin/vitest run src/test/integration/accounting/invoiceSelection.integration.test.ts -t 'persists the verified REST actor' --maxWorkers=1
../node_modules/.bin/vitest run src/test/infrastructure/billing/credits/creditDrawdownConcurrentApply.test.ts --maxWorkers=1
```

The commands above passed 201 unit cases, 42 tax and credit concurrency cases, 15 workspace DB cases, and the targeted REST attribution case. A follow-up run of the credit suite passed 17 cases, including browser authorization and local-only credit application. The initial DB workspace run needed a longer migration hook timeout. Intermediate fixture failures were corrected and rerun.

Two follow-up unit runs passed eight export cases and 26 existing export-target, local-only void and sync-error cases. The focused REST attribution DB case passed again after the workspace acceptance check was retained.

```bash
../node_modules/.bin/vitest run src/test/unit/api/apiAccountingExportController.test.ts ../packages/billing/src/actions/accountingExportActions.test.ts --maxWorkers=1
../node_modules/.bin/vitest run ../packages/billing/src/actions/accountingSyncActions.erroredOps.test.ts ../packages/billing/tests/actions/voidInvoiceInAlgaOnly.test.ts ../packages/billing/tests/accounting/accountingExportTargetValidation.test.ts --maxWorkers=2
```

In a disposable checkout, each original gap was temporarily reintroduced with the corresponding regression tests intact. The following commands produced 18 expected unit failures and seven expected DB failures. The unit control exercised F001 and F003–F006 and F008. The DB control exercised F002, F007 and F009, including the unlink interleaving.

```bash
../node_modules/.bin/vitest run ../packages/billing/src/actions/{accountingExportActions,qboOnboardingActions,qboItemImportActions,accountingSyncActions.disconnectScope}.test.ts -t 'binds the public actor|denies (customer|historical|preview|execution)|rejects invalid selection' --maxWorkers=2
../node_modules/.bin/vitest run src/test/integration/accounting/externalTaxImport.integration.test.ts src/test/infrastructure/billing/credits/creditDrawdownConcurrentApply.test.ts -t 'refuses a (tombstoned|unlinked) mapping|rejects unlink during fetch|intersects both actors|requires remote-mutate on a Xero-only tenant' --maxWorkers=1 --no-file-parallelism
```

From the repository root:

- `npm run build --workspace @alga-psa/billing` passed both tsup builds.
- `NODE_OPTIONS=--max-old-space-size=14336 npm run typecheck --workspace server` passed. The default heap and the 9 GiB attempt ran out of heap. An intermediate 14 GiB run caught QBO's stale mapping variable and the Knex predicate type mismatch. Both were corrected before the clean run.
- `npm run build:ee` built the AssemblyScript dependencies. Its Next Webpack worker exhausted the 8 GiB heap.
- `EDITION=ee NEXT_PUBLIC_EDITION=enterprise npm run build:enterprise:turbo --workspace server` reached the workspace's restricted tenant-secrets directory through the migration conversion worker's module graph and stopped with EACCES. The isolated retry moved dependencies inside the checkout and reached compilation. It was stopped at about 21 GiB RSS while the guest was using swap. The later Webpack result is recorded in the follow-up below.
- `git diff --check` passed. The repository source findings match the board copy byte for byte.

### Review focus

1. Trace the tenant connection gate before invoice lookup in `voidInvoiceActions.ts` and `InvoiceService.ts`, then compare their under-lock checks. Review the eight ordering cases, including the shared denial for missing and finalized invoices. Check the REST acting principal case and the Xero queue's pinned realm in the DB suite.
2. Trace both REST credit callers through the in-transaction authorization callback before checking the post-commit enqueue. Review the separate finalize policy path.
3. Inspect tax import's lock order and the independent unlink transaction in the DB test. Review invoices with multiple live mappings, including historical Xero realm aliases, which require reconciliation before tax import proceeds.

Provider HTTP calls were mocked. Verification used direct test execution and an isolated database.

### Void authorization review follow-up

Both void entry points check `invoice:void` and then evaluate remote-mutate against the tenant connection before loading the invoice. The action uses the authenticated user. REST uses the verified effective user and any acting principal. The transaction takes the invoice lock before rechecking authorization and uses that decision for the post-commit enqueue. Disconnected tenants can still void with `invoice:void`.

Eight regression cases cover missing, draft, cancelled, and finalized invoices across the browser action and REST service. Each expects the same generic denial with zero table access, financial writes, or enqueues. The earlier control run used the implementation in `e25fe49256` with the ordering tests in place. All eight failed. The first three states disclosed invoice status or existence, and the finalized case denied only after an invoice read.

Run from `server/`:

```bash
../node_modules/.bin/vitest run ../packages/billing/src/actions/voidInvoiceActions.test.ts src/test/unit/api/InvoiceService.voidInvoice.test.ts -t 'denies a connected tenant void before reading' --maxWorkers=2
../node_modules/.bin/vitest run ../packages/billing/src/actions/voidInvoiceActions.test.ts src/test/unit/api/{InvoiceService.voidInvoice,FinancialService.bulkInvoiceOperation}.test.ts ../packages/billing/tests/actions/voidInvoiceInAlgaOnly.test.ts --maxWorkers=2
../node_modules/.bin/vitest run src/test/infrastructure/billing/credits/creditDrawdownConcurrentApply.test.ts --maxWorkers=1
```

The focused ordering run passed all eight cases. The broader unit run passed all 57 cases, including the bulk cancel and local-only void paths. Both billing tsup builds passed and server typechecking passed with `NODE_OPTIONS=--max-old-space-size=14336`.

The isolated PostgreSQL run passed all 17 cases. The extended T009/T010 fixtures verify that a Xero-only tenant preserves invoice status and applied credit on entry denial and under-lock revocation through both entry points. The REST fixture keeps the effective user's grant while removing the acting principal's grant. Authorized voids restore credit and enqueue to the mapped Xero realm. With both providers disconnected, `invoice:void` alone restores credit and cancels locally with no queue row. The unit suites also cover a connection appearing after the initial check.

The original implementation commit `e25fe49256d1d23287c3f002c24c2e7bf7da2363` remains the evidence for T001–T008 and T011–T016. The follow-up changes affect the invoice-void portion of T009 and T010.

The production build retry used an isolated source snapshot with workspace dependencies and the existing AssemblyScript outputs. Run these checks from the repository root or from the snapshot for the last command.

```bash
npm run build --workspace @alga-psa/billing
NODE_OPTIONS=--max-old-space-size=14336 npm run typecheck --workspace server
git diff --check
NEXT_BUILD_CPUS=2 NEXT_TELEMETRY_DISABLED=1 EDITION=ee NEXT_PUBLIC_EDITION=enterprise NODE_OPTIONS=--max-old-space-size=16384 npm run build:enterprise --workspace server
```

The isolated Enterprise Webpack build exited successfully. It compiled the application, generated all 78 static pages, and collected the build traces. The build ID, billing page bundle, and bulk invoice API bundle were present. Server typechecking ran separately in the primary checkout. Verification used direct commands without starting the application server.

## PR reconciliation

GitHub reported a conflict at `f98af636e06e8c8c18744d040986a8ac6af1f966`. The branch merges `9a41f92d3b710ca37bbd18fc0b2a7775936857e7` once. All five plan files were already tracked. The board copy remains at revision 1.

The moved engine was compared with main's `creditActions.ts` from the original base `ecd1fe7b1aa18183c29be6270870e53da6ee5051`. The engine carries main's direct Checkout and debit exposure checks, refund-credit finalization cutoff and eligibility, whole-minor-unit checks, locked credit pool, project deposit eligibility, and expanded invoice selection. The application action retains main's term and date snapshots, payment-link handling, and error messages. Apart from whitespace cleanup, the moved code differs through the transaction-scoped remote-mutate callback and the exports needed by the action. The callback retains the default browser check and allows trusted REST callers to intersect both actors. The same transaction rolls back when the callback denies remote mutation.

T007 now also checks the serialized preview with and without `service:update`, including zero-valued incoming cost, prior cost in changes, and cost on new products. The UI renders the permission notice and preserves other visible changes. T008 now covers an actor missing only `billing:read`, with no feature flag lookup, realm resolution, provider import or write. T013 also covers the Xero-assigned invoice number from #4424. Tax import fetches the mapped external UUID in its pinned realm, and a mismatched provider or realm leaves finances unchanged.

Fresh reconciliation runs passed 275 focused unit/UI cases and 416 PostgreSQL cases. The latter include 43 refund-credit cases, 25 delegation, 24 CE delivery/autopay/confirmation, 191 money posting, 22 credit concurrency, 27 external tax, 25 Xero numbering and pinned export delivery, 58 workspace cases, and one targeted REST attribution case. The external-tax suite uses the real Xero adapter with a mocked vendor client for #4424 and a separate database pool to commit an unlink during a provider fetch. CE AlgaPay delivery, autopay and confirmation use the CE schema and provision their direct-payment fixtures themselves. Other accounting test databases used the suite's prescribed schema and an isolated PostgreSQL instance.

Both billing tsup builds, 14 GiB server typechecking and locale validation passed. The first CI lint run on the reconciled product code found two imports in the QuickBooks onboarding and DB disconnect tests. The onboarding test now reads the hoisted mock directly. The disconnect test documents its narrow fixture-only import from the provider repository.

The infrastructure shard found an outdated RBAC mock in the invoice-void/export mapping race. Its bulk permission check now uses the same mock as the single checks. The onboarding audit and simulator catalog fixtures also supply the bulk permission-check method. The simulator gives the authorized historical matching actor both catalog and invoice read. Forty-one cases passed across the mapping concurrency, role matrix, audit persistence, and simulator catalog suites after these fixture changes.

## Reconciliation with main 86a582c44d

GitHub reported PR #5116 conflicting on `c0366b8bed84733cebd61a3933dc222ec46538c5`. Merge `0c3790c25ac03d90e993c728b4e5ace668f5ecd2` brings in `86a582c44d3bd912cde2395b6e4295b970356138`. The conflicts were the browser void action, REST invoice service, and service-period inventory contract.

Browser and REST void authorize against the tenant connection before loading the invoice. The locked path checks both permissions, then uses main's shared lifecycle guard to refuse cancellation during export and preserve the exported-draft exception. Main's AlgaPay credit protection on Alga-only void remains effective. The service-period inventory retains both the moved credit engine and main's exported-invoice deletion fixture.

The moved credit engine is byte-identical to the preceding PR revision. Comparing its declarations to main confirmed the locked linked-refund-note check, project deposit eligibility, protected-credit rules, and financial calculations. The authorization difference is the transaction-scoped callback supplied by both REST callers. Browser calls use the default user check. Trusted finalize calls retain the system policy.

The PR diff passes `git diff --check` against the merged main revision. The only change under the migration directories is permission-catalog wording. The PR introduces no migration or default grant change. The five tracked plan files retain their completion records.

The transfer-preflight fixture correction is included via `916cdff499`. See the [review guide](http://100.126.213.43:8097/index.html) for revision-specific local and CI receipts. Earlier recording and CI results remain associated with the revisions that produced them.
