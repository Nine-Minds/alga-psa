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
| Unfinalization | Confirmed at `invoiceActionCapabilities.ts:8`. Both directions require MSP `invoice:finalize`. Cancellation, a positive recorded-payment balance and accounting export state are checked inside the unfinalize lock before any credit, hour-block or audit write. |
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
