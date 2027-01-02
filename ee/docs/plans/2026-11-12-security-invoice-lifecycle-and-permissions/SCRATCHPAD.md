# Scratchpad - Enforce permission, ownership and lifecycle checks on invoice actions and the invoice API

- Plan slug: `2026-11-12-security-invoice-lifecycle-and-permissions`
- Created: `2026-11-12`

## What This Is

Rolling notes for implementation. Findings are judgments with evidence, not proofs; confirm each against code, fix with a failing-without-the-fix test, or record why it is not real. `source-findings.md` is the lossless source and must not be edited.

## Per-finding status on main (checked 2026-11-12, read-only, main at 88c634d5b5)

| Feature | Finding | Status |
| --- | --- | --- |
| F002 | getInvoiceAnnotations | Still present. invoiceTemplates.ts:393-402: withSerializableAuth(withAuth(...)) only, queries invoice_annotations by invoice_id, no permission, client scope or is_internal filter. Consumers: InvoiceAnnotations.tsx, InvoicePreviewPanel.tsx (MSP UI). `addInvoiceAnnotation` is a stub that never persists. |
| F003/F019 | generateInvoiceForLockedSelectionInputs | Still present. invoiceGeneration.ts:3557 takes billing_cycle_id from resolveRecurringInvoiceBridgeId(bridgeMetadata) (:679-681) with no derivation. recurringBillingRunActions.ts still preserves group.billingCycleId (:100) and forwards it (:703-712, also per-target :241-263, :588-592). getCycleBillingProfileId only checks same-client (billingProfileInvoiceScope.ts:71-84). Exported actions generateInvoiceForSelectionInput(s) also accept bridgeMetadata directly. |
| F004 | getInvoicePaymentLinkUrlForEmail | Still present (paymentActions.ts:203-218, no auth, takes tenantId). No in-repo caller found, so it can simply be removed. |
| F014 | expireInvoicePaymentLinksForTerminalStatus | Still present (:229-245), takes tenantId and an asserted status. Callers: invoiceEmailLinkContext.ts:80, client-portal clientPaymentActions.ts:151,157 (these run after their own tenant derivation). |
| F015 | other payment helpers | getPaymentService(tenantId) exported (:78); getOrCreateInvoicePaymentLink, getInvoicePaymentStatus, getActiveInvoicePaymentLinkUrl derive tenant from session but check no billing permission or client invoice ownership. Extra, verify reachability before changing. |
| F005 | unfinalizeInvoice | Still present: invoiceModification.ts:1614 checks invoice:update only. Note finalizeInvoice (:1093) also checks invoice:update (F018, extra). No unfinalize REST endpoint exists (service only exposes the audit history). |
| F006 | generateManualInvoice | Still present: manualInvoiceActions.ts:168 billing:create only, no user_type check. Other in-repo callers: restockingFeeActions.ts:90, rmaChargeActions.ts:95, ticketInvoiceActions.ts, ManualInvoices.tsx:1335. |
| F007 | updateManualInvoice | Still present: :326 billing:update only; no status/finalized/export guard; no in-repo caller other than itself found, so removal candidate. |
| F008 | duplicate | Still present: InvoiceService.ts:681-695 asserts create only via assertInvoicePermission then getById, whose validatePermissions is still the userId-only stub (:2896-2903). Controller ApiInvoiceController.ts:945-962. |
| F009 | create | Apparently already fixed: create -> createDraft (:671-707) calls assertInvoicePermission('create'), checkInvoicePayload('create') rejecting lifecycle fields, status hard-coded 'draft'. Marked verifyFirst; keep as regression coverage (see invoiceService.createPolicy.test.ts). |
| F010 | sendInvoice | Still present: InvoiceService.ts:1383-1400 uses validatePermissions('send') stub, accepts ['sent','draft'], writes status sent without finalize. |
| F011 | voidInvoiceLocally | Still present: invoiceVoidCore.ts:44-62 payment sum is unlocked in findLocalVoidBlocker; :105-179 locked core rechecks only consumed credit. |
| F013 | recordPayment lock | Still present: InvoiceService.ts:1681 reads invoice without forUpdate; insert at :1707; status computed from stale credit_applied. recordExternalPayment.ts already locks (:243, :378). refund (:2032+) also unlocked. |
| F012 | voidInvoice act-as | Still present: :1548 and :1584 use hasPermission(user, ...) on context.user only. hasApiContextPermission exists in server/src/lib/api/middleware/apiContextPermission.ts and handles viaPrincipalUserId. voidInvoice now also blocks client users and requires invoice:update (user action requires invoice:void) (F017). |

## Decisions

- (2026-11-12) One feature per source finding; extra features (F001, F012-F019 extras) are shared infra or adjacent items found while verifying and are marked as extras in their suggestedFix.
- (2026-11-12) `create` (F009) kept with verifyFirst rather than dropped, per plan rules.
- (2026-11-12) Default approach for unfinalize is reuse of `invoice:finalize`; a new `invoice:unfinalize` permission only if reopening must be delegated separately (needs a catalog migration).

- (2026-11-12) Review follow-up: T003 now requires rejection (not ignore) of a differing cycle id and asserts the persisted link equals the derived value; added T014 (terminal-status mismatch keeps links active), T015 (other payment helpers), T016 (validatePermissions act-as and internal no-user callers); T001 covers the client-scoping helper variant; T011 covers refund and lock order; T009 requires closure evidence recorded here with a pre-fix-baseline check.

## Discoveries / Constraints

- `hasPermission` accepts client-scoped permissions for client users (packages/auth/src/lib/rbac.ts), which is why `billing:create`/`update` default grants to client Admin leak into MSP-looking actions. Principal-type check must come before or alongside the permission check.
- Existing helpers to reuse: `isMspPrincipalUserType`/`isClientUserType`, `assertMspContractBillingPermission`, `InvoiceService.assertInvoicePermission`, `hasApiContextPermission`, `inspectInvoiceEditable`, `invoiceStatusPolicy`.
- Lock order contract: invoice row first, credit rows after (voidInvoiceActions.ts, InvoiceService.voidInvoice, creditActions.ts).
- `use server` modules cannot export constants; there is an existing LEVERAGE marker duplicating VOID_REMOTE_MUTATE_DENIAL between voidInvoiceActions and InvoiceService, worth consolidating if the void checks are touched.
- Existing unit tests to extend: server/src/test/unit/api/InvoiceService.voidInvoice.test.ts, invoiceService.createPolicy.test.ts, invoiceServiceUpdateAuthz.test.ts, packages/billing/src/actions/voidInvoiceActions.test.ts; DB-backed infra tests live under server/src/test/infrastructure/billing/credits/.

## Commands / Runbooks

- Grep importers before removing exports: `grep -rn "getInvoicePaymentLinkUrlForEmail\|expireInvoicePaymentLinksForTerminalStatus\|getPaymentService" packages server ee --include='*.ts' --include='*.tsx'`.
- Coverage check for this plan: `python3 <scratchpad>/coverage.py 2026-11-12-security-invoice-lifecycle-and-permissions @invoice-lifecycle-and-permissions` (orchestrator-provided).

## Links / References

- Source cards and PRs: see PRD "Source cards" table and `source-findings.md`.
- Permission catalog: server/migrations/utils/permissions/catalog.cjs (invoice:finalize, invoice:void, invoice:send, accounting_integrations:remote_mutate).

## Open Questions

- Should API void use `invoice:void` (matches user action and status policy) instead of `invoice:update`? (F017, implementer decides and records.)
- Does any non-UI caller legitimately call `sendInvoice` on a draft (e.g. an integration)? If so, provide finalize-and-send with `invoice:finalize`.
- Are there callers of `InvoiceService` methods without a user context (workflows, jobs) that the real `validatePermissions` would break?

## Draft implementation on Seattle

Base `45fb68509a`. The findings below refer to that revision unless noted otherwise.

| Source finding | Current disposition |
| --- | --- |
| Annotations | Confirmed at `invoiceTemplates.ts:404`. The action now checks `invoice:read` and resolves the invoice by tenant, contact ownership and portal profile scope before filtering client-visible rows. T002 uses real permission rows and persisted annotations. |
| Recurring cycle metadata | Confirmed at `invoiceGeneration.ts:3409`. The locked generator independently resolves the exact calendar window and landing billing profile. A supplied ID is a consistency assertion. Source-only and prepaid-only selections have no cycle. A mixed group can use the cycle derived from its persisted client-cadence periods. Persisted contract cadence keeps its own period linkage. |
| Email payment-link export | Confirmed at `paymentActions.ts:392`. The unused export was removed. The service factory and expiry moved to an internal module and the portal, email and share-link callers import it directly. Remaining actions authorize invoice access before loading a payment provider. |
| Unfinalization | Confirmed at `invoiceActionCapabilities.ts:8`. Both directions require MSP `invoice:finalize`. Cancellation and accounting export state are checked inside the unfinalize lock before any credit, hour-block or audit write. Recorded payments do not block reopening. An earlier revision of this branch refused them, which conflicted with alga-2026-0003329 (finalize derives status from payments), so that check was removed when main was merged. |
| Manual creation | Confirmed at `manualInvoiceActions.ts:160–182`. The action keeps the existing `billing:create` grant and requires a same-tenant MSP principal. RMA charges, restocking fees and ticket invoices still call this action. |
| Legacy manual editing | Confirmed at `manualInvoiceActions.ts:334`. Only test and source-coverage references remained, so the action was removed. Replacement tests exercise `updateInvoiceManualItems` and its locked `inspectInvoiceEditable` check. |
| REST duplicate | Confirmed at `InvoiceService.ts:691–695,2951–2956`. The real `getById` read gate runs after the create gate before loading the source. T008 checks the handler, direct read and invoice counts. |
| REST create | The reported non-draft write was already fixed at `InvoiceService.ts:724–741,766–790`. The service checked command-owned fields and projected its own draft insert. `invoiceSchemas.ts:198–224` preserves submitted keys for the classifier. The draft now explicitly sets `finalized_at: null` and classifies `amount_paid` and `total_paid` as payment-owned fields. Caller values for obsolete unknown keys stay outside the insert projection. |
| REST send | Confirmed at `InvoiceService.ts:1418–1453`. The old path changed status and used an empty email function at line 3257. The service now requires `invoice:send`, a locked sent invoice with `finalized_at`, and uses the tenant billing email service for explicit recipients. It returns a conflict for a draft, an in-flight AlgaPay payment or delivery owned by AlgaPay. It does not finalize. |
| Void/payment race | Confirmed in the core. The payment and refund lock half of the finding was already fixed at `InvoiceService.ts:1722,2108`. The core now rechecks net payments using the locked invoice before any mutation. Refund rejects a cancelled invoice. T011 holds an uncommitted writer on one PostgreSQL connection and confirms the void waits on the invoice lock on another. |
| Delegated remote void | Confirmed at `InvoiceService.ts:1584,1622`. Both checks now require the effective and delegating actors to hold the capability. An actor without it cannot enqueue a provider void. The bulk dispatcher already required `invoice:void` at `FinancialService.ts:221`. The canonical void service now requires it too. The bulk service retains the route's `financial:update` requirement. |

### F009 mutation verification

The direct-handler T009 suite passed with the normal classifier. Temporarily replacing `checkInvoicePayload('create', data)` with an empty refusal list made T009 fail on the `status: sent` submission with expected HTTP 400 and actual HTTP 201. The mutation was reverted immediately. No lifecycle status was accepted into the insert because draft status is independently forced. The test uses an isolated local test database.

### Internal callers and compatibility

- `ApiInvoiceController` and `FinancialService.bulkInvoiceOperation` are the production constructors for `InvoiceService`. The REST controller carries the authenticated API key user and any verified `viaPrincipalUserId`. Authorization-free hydration is private and only follows an authorized mutation or read. A bare user ID cannot authorize a service call.
- Jobs, workflow event handlers and accounting-sync appliers use domain commands and models directly. The prepaid auto-replenishment subscriber calls `finalizeInvoiceWithKnex` with a system actor and keeps its payment-gated activation behavior. External accounting void uses the same locked local core. The authenticated recurring generator delegates automatic finalization only for a newly created zero-dollar invoice when the tenant or client policy requests it. The Drafts tab and finalized tab invoke the authenticated finalize and unfinalize commands.
- Default MSP Admin and Finance already hold `invoice:finalize`, `invoice:void` and `financial:update`. Custom roles with update alone need the named lifecycle grants. Default portal roles have no `invoice:read` grant, so annotations require an explicit client-scoped grant as well as ownership. Portal payments continue to authorize ownership and profile scope.
- API integrations must finalize before send. There is no combined finalize-and-send route or in-repository requirement for one. Direct service refunds use the existing `invoice:payment` grant. The generic bulk status writer still refuses command-owned transitions. Legacy specialist permission checks elsewhere in the service now enforce the exact same resource/action names as their controller where they already matched.

### Verification

All API tests invoke handlers in-process. Database suites use disposable PostgreSQL databases on the workspace instance. Payment provider and email transports use test doubles.

| Specs | Evidence |
| --- | --- |
| T001, T004, T014, T015 | `paymentActions.authorization.test.ts`, `paymentActions.collectionOwner.test.ts` and `payments/paymentActions.test.ts`. Boundary, tenant and profile scope, terminal-status mismatch, server-action export removal, and provider error handling. The client portal payment regressions cover balance and profile restrictions. |
| T002, T006, T007 | `invoiceActionsScope.integration.test.ts` and `manualInvoice.test.ts`. Tenant and client annotation access, ledger-preserving manual denial, legacy export removal, legitimate callers and the canonical adjustment path. |
| T003 | `clientCadenceGenerationGuard.test.ts`, `billingInvoiceTiming.integration.test.ts` (T047) and `prepaidBlockInvoicing.db.test.ts`. Persisted groups, wrong window and profile, selected source records and scheduled prepaid issuances. Each positive case checks the stored cycle link. |
| T005 | `finalizeInvoice.authorization.test.ts`, `invoiceCreditReversalLifecycle.test.ts` and `invoiceGeneration.zeroDollarFinalization.test.ts`. Denials before the engine, default role grants, credit accounting and the zero-dollar exception. |
| T008, T009, T010, T013 | `financialBulkInvoiceLifecycle.integration.test.ts` plus `invoiceService.createPolicy.test.ts`. Scoped handler permissions, insert projection, persisted draft state, finalized delivery and bulk cancellation. |
| T011 | `invoiceCreditReversalConcurrency.test.ts`. Real invoice locks witnessed in `pg_stat_activity`. Payment and refund writers run on separate connections from void, with a committed-state check on a third connection. The payment case refuses cancellation and preserves allocated credit. The refund case sees the committed refund before voiding and restores credit exactly once. Existing credit-application and reversal races pass in the same suite. |
| T012, T016 | `InvoiceService.voidInvoice.test.ts`, `FinancialService.bulkInvoiceOperation.test.ts` and `prepaidAutoReplenishmentScheduling.test.ts`. Delegating principal revocation at the transaction check, effective/principal grant combinations, explicit refusal without an actor, and preservation of the system scheduling path. |

- `SKIP_DB_TESTS=1 vitest run --coverage.enabled=false` with the invoice, payment, recurring run, fixed-fee and lifecycle filters from the verification above passed 233 tests in 24 files. The separate external-void, system replenishment, default grant and read-coverage filters passed 20 tests in four files.
- `vitest run --maxWorkers=1 --coverage.enabled=false invoiceCreditReversalConcurrency` passed seven tests. `financialBulkInvoiceLifecycle.integration` passed nine tests, including duplicate, create and send. `manualInvoice.test` passed 17 tests. The targeted recurring fixtures passed, including seven prepaid-block tests with `HOUR_BLOCK_DB_TESTS=1`. The discount recalculation regression passed through the canonical manual edit action.
- `npm -w server run typecheck` and `npm -w @alga-psa/billing run build` passed. `npm run generate:openapi` and `npm run mcp:registry:generate` updated both editions' send and void descriptions. Turbopack could not read the tenant secret directory under the workstation user. No secret permissions were changed.
- The initially deployed reference manifest was built from the base revision and still contains the legacy exports. The workspace source timer and Compose watcher are paused so the web service stays stopped during the draft.

The prepaid-block lifecycle suite passed 16 database tests, including activation, reopening, active and expired block handling, and void. The replenishment subscriber suite passed 17 database tests, including unattended finalization without a session actor. The client-portal amount-due suite passed six database tests, including profile restrictions. The source-record, persisted-group and prepaid linkage tests do not require a running Next.js server.

From `server/`, representative commands are:

```sh
SKIP_DB_TESTS=1 npx vitest run --coverage.enabled=false --maxWorkers=3 \
  invoiceService.createPolicy invoiceServiceUpdateAuthz InvoiceService.voidInvoice \
  finalizeInvoice.authorization voidInvoiceActions FinancialService.bulkInvoiceOperation \
  recurringBillingRunActions paymentActions invoiceFieldPolicy

TEST_DB_PORT=5432 npx vitest run --coverage.enabled=false --maxWorkers=1 \
  financialBulkInvoiceLifecycle.integration invoiceActionsScope.integration \
  invoiceCreditReversalConcurrency invoiceCreditReversalLifecycle
```

Point the database test harness at a disposable database. The prepaid suites also use `HOUR_BLOCK_DB_TESTS=1` and the `HOUR_BLOCK_DB_*` connection variables.

Review the server-action export boundary and terminal expiry, the effective/delegating remote permission checks and the PostgreSQL lock traces first. The REST send test captures the tenant email transport without sending email. Citus deployment and live accounting or payment providers were outside this local draft verification. Legacy send-only clients must finalize first. Callers using null as a placeholder for an unknown cycle should omit the assertion.

The final ownership suite passed all three PostgreSQL tests. The MSP case used real role grants and exercised manual creation, the RMA status and invoice reference, physical restocking and its fee invoice, and a quick ticket invoice that claimed a fixed-fee source. The denial case retained its client-scoped billing grants and verified that invoices, charges, transactions, credits and clients were unchanged.

### T005 persisted-total verification

The recurring generator applies the automatic finalization policy only to the draft it just created. It checks the persisted total after charge and tax reconciliation. The canonical finalizer checks the total again under the invoice lock and skips lifecycle writes and post-finalization work if the total has changed.

- The new regression failed on `d6366c2f14` because generation called the finalizer after reconciliation changed a calculated zero amount to 125 cents. The repaired path leaves that invoice in draft. The positive test denies `invoice:finalize` in RBAC and asserts that only the new zero-dollar draft reaches the finalizer. A separate engine test checks that the locked nonzero draft produces no status change, ledger entries, credit changes, audit or workflow events.
- The focused `invoiceGeneration.zeroDollarFinalization` and `finalizeInvoice.authorization` run passed all 18 tests. The affected `invoiceGeneration.defaultBillingSettingsFallback`, `invoiceFinalization.kindClassification` and `prepaidAutoReplenishmentScheduling` suites passed another 11 tests.
- `invoiceCreditReversalLifecycle` and `prepaidBalanceAlertSubscriber.integration` passed all 53 tests on disposable PostgreSQL database `invoice_t005_recovery_fe09e6be`. This covers direct lifecycle effects and unattended system finalization. The billing workspace build passed.
- Server typecheck passed with `NODE_OPTIONS=--max-old-space-size=8192 npm -w server run typecheck` after the default Node heap ran out of memory. `git diff --check` passed.
- The saved enterprise invoice-route manifest contains the authorized actions and excludes all four retired exports. It also contains the existing `finalizeInvoiceWithKnex` entry, whose callers supply a live server-side Knex connection. The T005 changes preserve the export surface.

## December 28 repair verification

The repair starts at published PR #5111 head `c0f76e6d68b9c7da1ea2e8418493a293a649c2d0`. The checks below apply to the repair commit that contains this section. The earlier entries and the original review guide describe earlier revisions.

### Permissions and invoice email

- **Invoice → Finalize** now describes finalizing and reopening eligible invoices through supported application and API operations. **Invoice → Update** describes permitted detail edits and directs administrators to Finalize for lifecycle changes. The Settings → Security → Permissions matrix reads the stored description through `getPermissions` in `packages/auth/src/actions/policyActions.ts`. The description refresh updates existing PSA permission rows and preserves their identifiers and grants. Update-only custom roles still cannot finalize or reopen. Default MSP Admin and Finance retain their grants.
- `POST /api/v1/invoices/{id}/send` returns a lifecycle conflict for a draft before PDF generation or email delivery. A complete send retains the invoice response. It records one send audit and attempts to publish the existing send event once per operation. A partial result returns HTTP 409 with `error.details` containing the delivery ID and the delivered, outstanding, retryable and unconfirmed recipient lists. Each recipient's outcome is committed to `invoice_email_deliveries` independently. The invoice status and financial state are outside this delivery update.
- For a retry, repeat the request with the same recipient list, subject, message and PDF choice. Reuse the original `delivery_id` if supplied. Identical requests without an ID also share an operation. Use a fresh UUID for a deliberate resend. A supplied ID binds to one payload and invoice finalization. If the invoice is reopened and finalized again, review the new version and use a new ID.
- The invoice lock covers validation and the recipient claim. Email submission happens after that transaction commits. Later claims recheck invoice eligibility and AlgaPay ownership. A lifecycle change can stop the remaining recipients while a message already handed to the provider is still in flight.
- A retry may claim a recipient that has never been attempted or that the provider confirmed was unsent. The transport returns rate-limit failures directly so the invoice ledger owns retries. An interrupted process, uncertain provider response or failed result write can leave a `sending` row. The system never automatically reclaims that row. Check the outbound email logs and provider records before starting a fresh operation for any recipient confirmed unsent. Provider acceptance does not establish inbox delivery. The final audit is transactional with the completion marker. Workflow publishing still happens after commit. If it fails, the request can fail after delivery is recorded. A retry skips delivery and does not replay the event.
- The prior guide remains under `/home/alga/reviews/fe09e6be-5d22-496a-b024-d071f63a5301`. Current test logs are in its `repair/` directory. The server process was already running at checkout inspection. These checks used direct handlers, actions and PostgreSQL, and did not start or switch the server. Prepare Human Review should verify the served revision against the repaired PR head before capturing a new HTML walkthrough. Start by comparing the two permission tooltips and trying the same finalized invoice with update-only and finalize-capable actors. Then show A's successful ledger row, B's outstanding status, the retry of B alone and the captured PDF. The Chromium run uses a deterministic transport substitute. No customer email, accounting-provider mutation or live payment was exercised.

### Source finding evidence

Commands below run from `server/`. Use disposable PostgreSQL databases. Each database command uses `DB_HOST=127.0.0.1 DB_PORT=5432 TEST_DB_PORT=5432` and its own `TEST_DB_NAME`. Use `npx vitest run --maxWorkers=1 --coverage.enabled=false` followed by the filters in the command list. The logs cited here are current runs unless marked historical.

| Source finding | Features and tests | Observed result | Command and evidence |
| --- | --- | --- | --- |
| Invoice annotations | F001, F002 · T001, T002 | Missing read permission and cross-client access are denied. Owning clients see public annotations. Authorized MSP users see both kinds. | Scope and unit · `scope.log`, `unit-rerun.log` |
| Recurring cycle linkage | F003, F019 · T003 | The server derives the persisted cycle. Conflicting assertions are rejected. Source-only and prepaid-only invoices persist a null cycle. Two timing tests now check the derived cycle that the fixture supplies. T029 checks both wrong-window and wrong-profile IDs. | Scope, unit and prepaid · `scope-checks.log`, `scope-timing-final.log`, `unit-rerun.log`, `hour-blocks-final.log` |
| Tenant-taking payment helpers | F004, F014, F015 · T004, T014, T015 | Retired action exports stay absent. Foreign tenant and client invoice access is refused. Terminal-status mismatch skips payment-link expiry. Ownership and proper MSP grants allow the corresponding operations. | Unit · `unit-rerun.log` |
| Reopening with Invoice → Update | F005, F018 · T005 | Update-only denial preserves invoice, credit and hour-block rows. Finalize authority permits eligible transitions. Admin and Finance grants are intact. The generation exception still requires a newly persisted zero-total draft and a locked total recheck. | Permissions and prepaid · `permissions.log`, `hour-blocks-final.log` |
| Client-side manual creation | F001, F006 · T006 | Client admins holding client billing grants are denied with unchanged invoice and ledger state. MSP manual, RMA, restocking and ticket flows create their invoices. | Scope · `scope.log` |
| Legacy manual editing | F007 · T007 | Legacy editor export is absent. The canonical DB editability policy protects finalized, paid and exported invoices. | Scope and unit · `scope.log`, `unit-rerun.log` |
| Create-only duplication | F008, F016 · T008, T016 | Create-only duplicate and direct read are refused without additional invoice rows. Create plus read succeeds. Delegated reads require both grants. Bare user IDs are refused. | Delivery and unit · `delivery-clean.log`, `unit-rerun.log` |
| Caller-controlled lifecycle in create | F009 · T009 | Refuted at `c0f76e6d`, `InvoiceService.ts:704–725,753–767` rejects command-owned fields and forces draft with a null finalization timestamp. `invoiceSchemas.ts:198–225` preserves keys for classification. Current create regressions pass. The historical negative control above returned HTTP 201 instead of 400 when the classifier was bypassed. | Delivery and unit · `delivery-clean.log`, `unit-rerun.log` |
| Draft send bypass | F010 · T010 | Draft delivery returns 409 with zero attempts. A finalized send succeeds. Simulated A success and B rejection persisted, and recovery attempted B alone. The default PDF was rendered by Chromium and captured by the simulated transport. | Delivery · `baseline.log`, `delivery-clean.log`, `delivery-rows.log` |
| Payment or refund racing with void | F011, F013 · T011 | Independent connections and `pg_stat_activity` confirmed invoice-first serialization in both cases. Committed payment and refund outcomes are below. | Locks · `locks.log`, `financial-rows.log` |
| Delegated remote void | F012, F016, F017 · T012, T013, T016 | Both actors must hold remote mutation authority at both checks. Denial produces no enqueue. Both grants permit enqueue. Local and bulk void require Invoice → Void. | Unit and delivery · `unit-rerun.log`, `delivery-clean.log` |

Verification commands and database names:

- **Permissions** · `TEST_DB_NAME=invoice_repair_permissions_fe09` with filters `permissionCatalogSync.integration permissionCatalog.test permissionCatalog.contract finalizeInvoice.authorization invoiceGeneration.zeroDollarFinalization invoiceCreditReversalLifecycle`. The final sync-only rerun uses `invoice_repair_catalog_final_fe09` and is recorded in `catalog-final.log`.
- **Delivery** · `TEST_DB_NAME=invoice_repair_delivery_final_fe09 INVOICE_REAL_PDF_TEST=1` with `financialBulkInvoiceLifecycle.integration`. Set `PUPPETEER_EXECUTABLE_PATH` to a local Chromium binary. For the standard test run, omit `INVOICE_REAL_PDF_TEST` to substitute deterministic PDF bytes. The baseline run uses the same direct handler and new partial regression at the original service revision. It failed with actual 500 and expected 409.
- **Scope** · `TEST_DB_NAME=invoice_repair_scope_fe09` with `invoiceActionsScope.integration manualInvoice.test`. Run `billingInvoiceTiming.integration` against `invoice_repair_scope_final_fe09` for the full timing suite. T029 checks the persisted cycle and T047 checks the source-record selector. The focused rerun covers T029, T047, T016/T018/T049/T076/T080/T087 and T-REST-STATUS-1.
- **Unit** · `SKIP_DB_TESTS=1` with `invoiceService.createPolicy invoiceServiceUpdateAuthz InvoiceService.voidInvoice voidInvoiceActions FinancialService.bulkInvoiceOperation recurringBillingRunActions paymentActions invoiceFieldPolicy prepaidAutoReplenishmentScheduling workspaceTableCoverage migrationPullTenantTables`.
- **Locks** · `TEST_DB_NAME=invoice_repair_locks_fe09` with `invoiceCreditReversalConcurrency`. Inspect committed rows on a separate connection by querying the two test clients named `Payment serialization payment` and `Payment serialization refund` and joining invoices, invoice payments, transactions and credit tracking by tenant and their corresponding IDs.
- **Prepaid** · `HOUR_BLOCK_DB_TESTS=1 HOUR_BLOCK_DB_HOST=127.0.0.1 HOUR_BLOCK_DB_PORT=5432 HOUR_BLOCK_DB_NAME=invoice_repair_locks_fe09 DB_NAME_SERVER=invoice_repair_locks_fe09` with `hourBlockUnfinalize.db hourBlockFinalize.db prepaidBlockInvoicing.db prepaidBlockLifecycle.db`. Use the local isolated database connection credentials in `HOUR_BLOCK_DB_*` and `DB_*`. The update-only case compares stored invoice and block rows before and after each denial.

Persisted financial results from the independent connection:

| Race | Invoice | Payment rows in cents | Applied credit / available credit in cents | Ledger amounts in cents |
| --- | --- | --- | --- | --- |
| Payment versus void | Paid, 100-cent total, finalized timestamp retained. Void returns 409. | +50 | 50 / 0 | Credit application −50. No adjustment or cancellation. |
| Refund versus void | Cancelled, 100-cent total, finalized timestamp retained. Void sees the committed refund. | +50, −50 | 0 / 50 | Credit application −50, linked credit adjustment +50, cancellation −100. |

- **Unattended replenishment** · `TEST_DB_NAME=invoice_repair_replenishment_fe09` with `prepaidBalanceAlertSubscriber.integration clientCadenceGenerationGuard`. 51 tests passed, including system finalization and payment-gated entitlement — `recurring.log`.
- **Builds and tooling** · From the repository root, `npm -w @alga-psa/billing run build`, `npm -w @alga-psa/db run build`, `npm run generate:openapi`, `npm run mcp:registry:generate` and migration lint for the two new migrations passed. `billing-build.log`, `db-build.log`, `openapi.log` and `mcp-registry.log` record those runs. PostgreSQL ran the migrations and delivery concurrency locally. Distributed Citus execution and live providers were outside these checks.

- **Server typecheck** · `NODE_OPTIONS=--max-old-space-size=12288 npm -w server run typecheck` passed — `typecheck-final.log`. The 8192 MiB run exhausted the heap.
- **Run totals** · 102 focused catalog and T005 checks passed, including the persisted-total negative and positive cases. The final synchronization rerun passed all 10 tests. The authorization and lifecycle unit group passed 157, the direct-handler delivery group passed 14, both lock cases passed in the seven-test race suite, and the prepaid and hour-block group passed 31. The three ownership tests and 17 manual-invoice tests passed. The final full timing rerun passed 84 tests.

### Same-day finalization identity follow-up

The F010/T010 follow-up starts from PR head `d7a8eef222626b7a7f2773a3a2bfdfea1f5c44e1`. The canonical finalizer writes calendar dates into `finalized_at` and `updated_at`. A draft can be reopened, edited and finalized again on the same day with both dates intact. On the published code, all three direct-handler PostgreSQL regressions returned HTTP 200 where the stale operation needed HTTP 409. The scenarios covered a partial send, a completed send and a change between recipient claims.

The canonical finalizer now writes a fresh UUID with the finalized invoice under the existing row lock. Reopening clears the UUID. A send records the current identity on each recipient row and checks it both when reopening an operation and when claiming each recipient. The existing timestamp check still detects additional changes during a send. A provider call already in flight can finish for its claimed version. The next claim stops if the invoice was finalized again.

Already-finalized invoices without a UUID use their persisted invoice ID until their next canonical finalization. Delivery records created before version tracking retain their original outcomes with a null version. A retry of one of those records returns 409 and requires reconciliation before an operator starts a fresh delivery. The migration does not infer a version from dates or change any recipient outcome.

From `server/`, run `TEST_DB_NAME=invoice_repair_identity_final_fe09 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 npx vitest run --maxWorkers=1 --coverage.enabled=false financialBulkInvoiceLifecycle.integration finalizeInvoice.authorization invoiceGeneration.zeroDollarFinalization invoiceCreditReversalLifecycle invoiceCreditReversalConcurrency`. Set `INVOICE_REAL_PDF_TEST=1` and `PUPPETEER_EXECUTABLE_PATH` for real PDF rendering. Email transport is simulated. The earlier evidence matrix still covers the other findings. Logs for this follow-up are under `/home/alga/reviews/fe09e6be-5d22-496a-b024-d071f63a5301/finalization-identity/`. Review the three same-day scenarios first, including the version stored on the original and fresh delivery rows.

The repaired run passed 47 tests across the five suites (`verified.log`). The final rerun uses `TEST_DB_NAME=invoice_repair_identity_publish_fe09` and records its results in `publish.log`. The delivery cases compare the unchanged calendar dates and the distinct finalization UUIDs on the old and fresh recipient rows. The migration passed rollout lint. On the isolated baseline database, rollback and two successive upgrades preserved all six prior recipient outcomes and left their version fields null. The billing build and the server typecheck with `NODE_OPTIONS=--max-old-space-size=12288` passed (`billing-build.log` and `typecheck-final.log`). The application server was outside this verification.

## January 1 repair round: merge main

Starts at `d67e89bf23`; merges `main` at `c03d825596`. `main` moved to `487cb6821c` during the round. The newer commits touch no file this branch changes and use no retired export, so there is one merge commit.

### Merge decisions

- **Recurring profile and cycle.** The profile is resolved before billing, the cycle is derived from it, and a wrong asserted cycle is refused. A selection made up only of source records or prepaid blocks resolves the profile again from the computed charges, as the preview path does. Such a selection derives a null cycle, so the scope, persisted profile and persisted cycle agree. A client-cadence period selector always contributes a profile or throws, so charges cannot move the profile of a selection that has a cycle.
- **Refund correction notes in the manual editor.** `updateManualInvoice` stays removed. `main` refused refund notes there; `updateInvoiceManualItems` and `addManualItemsToInvoice` now refuse them under the invoice lock with the same message (`findLinkedRefundNoteRefusal`, in `assertInvoiceEditableUnderLock`). Source invoices of an adjustment are finalized and cannot be reopened, so the editability check already covers them.
- **`voidInvoiceLocally`** takes the locked row as `invoice`. Draft refusal reads `finalized_at`, so an outside `draft` status write keeps its draw until the following `cancelled`.
- **Migrations** are `20270101001200`, `20270101001300` and `20270101001400`. A database that ran them under the old names needs those three `knex_migrations` rows renamed; the `up` steps are safe to run again.
- **Send refusal.** An unfinalized invoice is told to finalize. A finalized invoice in another status is told that only status `sent` can be sent.
- **Test adaptations.** `manualInvoiceTax.db.test.ts` gives its fake user a tenant and MSP type. `invoiceService.tenantLocalDates.test.ts` stubs `loadInvoice`, which hydrates a command response without requiring read permission.

### Commands

Database suites need disposable databases: `DB_HOST=127.0.0.1 DB_PORT=5432 TEST_DB_PORT=5432`, `TEST_DB_NAME` and `DB_NAME_SERVER` set to the same name. `manualInvoiceTax.db.test.ts` requires a name starting with `test_`. The full server unit run with the billing and client-portal packages exceeds an hour in one process; run it with `--shard`. Logs are in `/home/alga/reviews/fe09e6be-5d22-496a-b024-d071f63a5301/merge-repair/`.

`main` then moved to `5e461ac1fc` with exported-draft voiding, which conflicted in three invoice files, so there is a second merge. Operator voids (`voidInvoice`, `InvoiceService.voidInvoice`) pass `allowExportedDraft` to `voidInvoiceLocally`, which then applies main's `findInvoiceVoidStateRefusal` to a draft that was never finalized. External, inbound and Alga-only voids keep refusing such drafts. `exportedInvoiceDeletion.integration.test.ts` needed a tenant on its fake user, because the invoice permission checks require one.

A third merge took `f4267b0048` for a conflict in `voidInvoiceInAlgaOnly.test.ts`, and removed the retired argument from two new calls in `algapayMoneyPosting.integration.test.ts`. After it, the database groups and the server typecheck passed. A shuffled unit run of the billing package and the server billing, API, product and docs tests failed five tests that fail the same way on `main`: `invoiceJobActions.sender.test.ts` (three, order-dependent, seed `1798824216998`), `userTypeRawChecks.static.test.ts` (`invoiceQueries.ts`) and `workspaceTransferPreflight.test.ts`.
