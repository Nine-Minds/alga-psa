# PRD - Enforce permission, ownership and lifecycle checks on invoice actions and the invoice API

- Slug: `2026-11-12-security-invoice-lifecycle-and-permissions`
- Date: `2026-11-12`
- Status: Draft
- Standards: `docs/AI_coding_standards.md`
- Source findings (verbatim, lossless): `source-findings.md` in this folder

## Summary

Eleven security findings across the invoice server actions and the invoice REST service share one root cause: a lifecycle transition or data read is gated by a permission that is too coarse (or by none), is not scoped to the caller's principal type or client, or is checked outside the lock that protects the state it guards. This plan applies one consistent mechanism to all of them: every invoice command names the principal type and the specific permission that owns its transition, enforces it inside the action or service before any read or write, and re-validates state under the invoice row lock where a race exists.

## Problem

Findings, grouped by theme (details and evidence in `source-findings.md`):

1. Reads and writes reachable by the wrong principal
   - Invoice annotations (including MSP-internal notes) are readable by any authenticated tenant user, including client-portal users and users of other clients.
   - Manual invoice create and update are gated only by `billing:create` / `billing:update`, which client-portal administrators hold by default, so a client admin can create invoices with negative-rate charges, rewrite paid or finalized manual invoices, and move client balances.
   - Payment-link helpers in a `use server` module accept a caller-supplied tenant id and invoice id with no session, permission or ownership check, allowing cross-tenant link creation or invalidation.
2. Lifecycle transitions gated by the wrong permission
   - `unfinalizeInvoice` needs only `invoice:update` although `invoice:finalize` owns finalization and locking.
   - API `sendInvoice` accepts drafts and writes `status = sent`, bypassing finalization (finalized_at, credit issuance, hour-block activation, audit).
   - API `create` persisted caller-controlled `status` (appears already fixed on main; must be re-confirmed).
   - API `duplicate` checks only `invoice:create` while the read path is a userId-only stub, so a create-only key can read and copy invoices it cannot read.
3. Delegated identities and concurrency
   - API `voidInvoice` checks `accounting_integrations:remote_mutate` only against the effective user, so a service principal lacking it can act as a human who has it and enqueue destructive provider operations.
   - A concurrent payment and void can restore credit and cancel an invoice while a stale-snapshot payment write re-marks it paid.
4. Caller-controlled linkage
   - Recurring invoice generation trusts a caller-supplied `billingCycleId` as the invoice's cycle link, letting a billing user stamp an unrelated cycle onto a prepaid-block or source-record invoice and hide other billable work.

Every finding is a judgment with evidence, not proof. The implementer confirms each by reading the code on current main, then either fixes it with a regression test that fails without the fix, or records why it is not real with file:line evidence. Main has moved since the findings were written; see "Status on main" below.

## Goals

- Every invoice server action and invoice service method named in this plan checks principal type, tenant and the permission that owns its transition, inside the action or service, before any read or mutation.
- Client-portal principals cannot reach MSP-only invoice commands, and see only their own client's non-internal data where a client-scoped read exists.
- Draft to sent happens only through the canonical finalize command and its permission; reopening a finalized invoice requires the finalize authority.
- Tenant-trusting payment helpers are not remotely invocable Server Actions; exposed wrappers derive tenant from the session.
- A void cannot commit alongside a concurrent payment; payment writers and the void serialize on the invoice row.
- Invoice-to-billing-cycle linkage is derived from database facts, never accepted from the caller.
- Each finding is closed with a behavioral regression test (or recorded as refuted).

## Non-goals

- New roles, a permission migration, or restructuring the RBAC catalog (a new `invoice:unfinalize` permission is only introduced if the implementer decides finalize authority is too coarse; default is to reuse `invoice:finalize`).
- Building a client-portal invoice-creation workflow (the source suggests one only if clients genuinely need it).
- Reworking recurring-billing selector semantics beyond removing trust in the caller-supplied cycle id.
- Audit logging, metrics or rollout flags beyond what existing commands already do.

## Shared mechanism

One authorization shape, applied everywhere, built from existing pieces rather than new near-duplicates:

- Principal gate: `isMspPrincipalUserType` / `isClientUserType` (`packages/types/src/constants/userTypes.ts`) and the existing `assertMspContractBillingPermission` pattern in `packages/billing/src/lib/billing/contractAuthorization.ts`: reject wrong principal type and cross-tenant users first, then check the named permission. An invoice-scoped helper (F001) wraps this so actions state `invoice:<action>` once.
- Service gate: `InvoiceService.assertInvoicePermission` already performs a real RBAC check; `validatePermissions` is a userId-only stub. Replace the stub with an API-context-aware check built on `hasApiContextPermission` (`server/src/lib/api/middleware/apiContextPermission.ts`) so act-as requests require both the effective user and the delegating principal to hold the permission. Use it for all service methods and for `getById`.
- Lifecycle ownership: `server/src/lib/invoices/invoiceStatusPolicy.ts` already maps each status transition to its owning command and permission (draft to sent: finalize; to cancelled: void; to paid: payment). Commands that move status must either be that command or require its permission.
- Lock discipline: invoice row `FOR UPDATE` first, credit rows after (existing lock order in `voidInvoice`, `unfinalizeInvoice`, `applyCreditToInvoiceInternal`). Payment writers join this order; void rechecks payments under the lock.
- Server-only boundary: functions that take a tenant id as a parameter live in non-`use server` modules; `use server` modules export only wrappers that derive tenant from the session.
- Derived linkage: canonical resolver computes the billing cycle link from normalized selector plus DB facts and rejects a mismatching caller value.

## Per-area fix approach

| Area | Approach |
| --- | --- |
| Annotations (`invoiceTemplates.ts#getInvoiceAnnotations`) | Require `invoice:read`, load the invoice scoped to tenant, for client users verify invoice belongs to their client and filter `is_internal = false`; MSP users get all rows. |
| Manual invoices (`manualInvoiceActions.ts`) | Add the principal gate (MSP only) to `generateManualInvoice`; remove `updateManualInvoice` (no in-repo caller found on main) or delegate under the invoice lock to the canonical draft-only edit path with `inspectInvoiceEditable`, MSP-only `invoice:update`, client taken from the locked invoice. Keep RMA, restocking and ticket-invoice callers working. |
| Payment links (`paymentActions.ts`) | Move tenant-trusting helpers (`getInvoicePaymentLinkUrlForEmail`, `expireInvoicePaymentLinksForTerminalStatus`, `getPaymentService(tenantId)`) to a server-only module; internal callers (`invoiceEmailLinkContext`, client portal payment actions) import it directly. Exposed wrappers derive tenant from the session and require billing permission or client invoice ownership; terminal-status expiry verifies the real invoice status (a test asserts links stay active when the asserted terminal status does not match); the remaining helpers (`getOrCreateInvoicePaymentLink`, `getInvoicePaymentStatus`, `getActiveInvoicePaymentLinkUrl`) require billing permission or client invoice ownership and are tested for cross-client and no-permission denial. `getInvoicePaymentLinkUrlForEmail` has no in-repo caller on main, so removal is acceptable. |
| Unfinalize (`invoiceModification.ts#unfinalizeInvoice`) | Require `invoice:finalize` first thing in the action. Check whether `finalizeInvoice` should be symmetric (F018); default Admin and Finance roles hold both. |
| API send (`InvoiceService.sendInvoice`) | Reject drafts (`Only finalized invoices can be sent`), or if combined finalize-and-send is wanted, require `invoice:finalize` and call the canonical finalize before delivery. |
| API create | Verify on main that `createDraft` plus `checkInvoicePayload` forbid `status` and force draft; record file:line closure evidence in `SCRATCHPAD.md` (required deliverable) and keep a regression test that is confirmed to fail against a pre-fix baseline (temporarily remove the check). |
| API duplicate | Require both `invoice:create` and `invoice:read` before loading the source; fix `validatePermissions` (F016) so `getById` is a real read gate. |
| API void (`InvoiceService.voidInvoice`) | Use `hasApiContextPermission` for `remote_mutate` in the fast check and the in-transaction check. Consider aligning the base permission with `invoice:void` (F017). |
| Void/payment race (`invoiceVoidCore.ts`, `InvoiceService.recordPayment`, refund) | Recheck recorded payments (sum of `invoice_payments`) inside `voidInvoiceLocally` after the lock and before any reversal; make `recordPayment` and the refund writer (InvoiceService.ts ~:2032-2100) lock the invoice row first (before any credit rows) and compute totals from the locked row; tests cover both writers and assert the lock order. |
| Recurring cycle link (`invoiceGeneration.ts`) | Resolve `billing_cycle_id` after selector normalization: source-record and prepaid-block selectors resolve to null; persisted-period selectors resolve only to a cycle matching tenant, client, exact invoice window and billing profile; reject any supplied value that differs. Stop forwarding `billingCycleId` from recurring-run targets as authority. |

## Status on main

Findings were written against earlier merge commits. A first read on main (see `SCRATCHPAD.md` for per-finding detail) found: most are still present; the `create` lifecycle finding looks already fixed (`createDraft` + `checkInvoicePayload`, forced draft status) and is kept with `verifyFirst: true`; `voidInvoice` now has a client-user and `invoice:update` gate but still no principal-aware remote-mutate check. Features carrying `verifyFirst: true` must be re-confirmed and closed with evidence rather than assumed.

## Ordering and risk

- Land the shared helpers first (F001, F016), then convert the actions and service methods.
- `generateManualInvoice` is called by RMA charge, restocking fee and ticket invoice actions; an MSP-only gate must not break those internal MSP flows. Confirm each caller runs as an MSP principal.
- Tightening `unfinalizeInvoice` / `finalizeInvoice` / API void permissions can lock out custom roles that relied on `invoice:update`. Default MSP Admin and Finance roles hold finalize, void and update, so defaults are unaffected; call out any custom-role impact in the review guide. No migration is required unless a new `invoice:unfinalize` permission is chosen (then a permission catalog migration plus default grants is needed).
- Replacing the `validatePermissions` stub affects every service method that calls it; internal callers without a user context (workflow, jobs) must be inventoried so they do not start failing.
- `sendInvoice` rejecting drafts is a behavior change for API clients that send drafts directly; the error should be a clear 409 pointing at the finalize command.
- Payment locking changes lock ordering: keep invoice row first, credit rows after, to avoid deadlocks with credit application.
- Removing the tenant-taking payment exports: grep for all importers (client portal, email link context, EE) and update them in the same change; check Next.js action manifest for stale references.
- Citus: stay within existing patterns (`tenantDb`, tenant-scoped queries); no new statement may join a distributed table with a non-distributed one.

## Acceptance criteria

- Each of the 11 source findings (see Source cards) is either fixed with a regression test that fails without the fix, or closed as not real with file:line evidence.
- For `verifyFirst` features (the API `create` lifecycle finding), the closure evidence is a required deliverable: file:line evidence in `SCRATCHPAD.md` that the allowlist/`checkInvoicePayload` rejects `status`, plus a regression test confirmed to fail against a pre-fix baseline (temporarily remove the check) rather than one that merely passes on main.
- `expireInvoicePaymentLinksForTerminalStatus` leaves links active when the invoice does not actually have the asserted terminal status; the other payment helpers reject a client user for another client's invoice and users without billing permission; `getPaymentService(tenantId)` is no longer a Server Action export.
- Act-as requests through the replaced `validatePermissions` gate require both the effective user and the delegating principal to hold the permission; internal callers without a user context are inventoried and still work.
- Payment and refund writers both take the invoice row `FOR UPDATE` before credit rows (invoice row first, credit rows after).
- A client-portal user cannot call `generateManualInvoice`, `updateManualInvoice` or read internal annotations; no ledger or invoice rows change on denial.
- A user with `invoice:update` but not `invoice:finalize` cannot unfinalize; a key with `invoice:send` but not `invoice:finalize` cannot move a draft to sent; a create-only key cannot duplicate.
- Payment-link and terminal-expiry actions are not callable with a caller-supplied tenant id and reject unauthenticated, cross-tenant and cross-client calls at the action boundary.
- A delegating principal without `accounting_integrations:remote_mutate` cannot cause a remote void even when acting as a user who has it.
- A concurrent payment and void cannot leave a cancelled-but-paid or underfunded-paid invoice.
- Recurring generation with a mismatched supplied `billingCycleId` is rejected (an error, never silently ignored) and the persisted link equals the server-derived value.
- Every feature in `features.json` is `implemented: true` or closed with evidence; every test in `tests.json` is implemented.

## Source cards

| Card id | Original title | Original PR |
| --- | --- | --- |
| 251b002a-0575-53c3-9513-f9b6a561db4c | Security: authz in getInvoiceAnnotations | #4069 |
| ee1005f3-8f55-5325-b21d-270e5e6482a2 | Security: authz in generateInvoiceForLockedSelectionInputs | #3723 |
| 5e29f638-6e70-563a-9a85-83ed16a24e55 | Security: authz in getInvoicePaymentLinkUrlForEmail | #3887 |
| 045241f8-16b5-51fa-9cb8-f4145bc8f86a | Security: authz in unfinalizeInvoice | #4059 |
| a1b2fbe9-10c4-51e9-b4f8-299010adf7bd | Security: 2 findings in manualInvoiceActions.ts | #3787 |
| bc1a85e2-63bb-51d2-b356-4406ddaed910 | Security: authz in duplicate | #4074 |
| c1c4c9e3-99f4-5c9f-b647-8862303ef985 | Security: 2 findings in InvoiceService.ts | #4059 |
| 4f6a9e4c-54c2-5818-b142-34d977d82dd1 | Security: other in voidInvoiceLocally | #4076 |
| 632d3a85-5cac-54f8-828f-a6394ea6682e | Security: authz in voidInvoice | #4076 |
