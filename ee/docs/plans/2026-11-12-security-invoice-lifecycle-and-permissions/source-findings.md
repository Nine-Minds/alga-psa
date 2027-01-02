# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `251b002a-0575-53c3-9513-f9b6a561db4c`: Security: authz in getInvoiceAnnotations

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4069** · merge `90458bfcf3e2` · review card `e9daf138-9bac-555e-a2cb-5bd5961930c9`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/actions/invoiceTemplates.ts:393-393` (`getInvoiceAnnotations`)
   - Check: Any authenticated tenant user can read internal invoice annotations
   - Fingerprint: `packages/billing/src/actions/invoiceTemplates.ts#getInvoiceAnnotations`

   **Evidence**
   This investigation found the defect elsewhere; PR 4069 did not introduce it. getInvoiceAnnotations is an exported server action wrapped only by authentication and returns every annotation for a caller-supplied invoiceId without checking invoice:read, client ownership, invoice status, or is_internal (packages/billing/src/actions/invoiceTemplates.ts:393-402). The returned interface includes annotation content and is_internal (packages/types/src/interfaces/invoice.interfaces.ts:471-477), and the search index explicitly treats that flag as isInternalOnly (packages/search/src/indexers/invoice_annotation.ts:20-34). A client-portal user can invoke the action with one of their own known invoice IDs and receive MSP-only notes; possession of another client's invoice ID also permits same-tenant cross-client disclosure. The required risk check returned accepted: [] and sameFile: [].

   **Suggested fix**
   Require invoice:read and scope the invoice before querying annotations. For client users, verify that the invoice belongs to their client and return only is_internal = false rows; internal users may receive all rows after the permission check.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `ee1005f3-8f55-5325-b21d-270e5e6482a2`: Security: authz in generateInvoiceForLockedSelectionInputs

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3723** · merge `a456c85747b0` · review card `48b1e2fc-dd98-5b44-b4be-b6d55f62160a`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/actions/invoiceGeneration.ts:3504-3504` (`generateInvoiceForLockedSelectionInputs`)
   - Check: Caller-controlled cycle metadata can suppress unrelated recurring billing
   - Fingerprint: `packages/billing/src/actions/invoiceGeneration.ts#generateInvoiceForLockedSelectionInputs`

   **Evidence**
   The client-callable recurring-run module is a server-action surface (packages/billing/src/actions/recurringBillingRunActions.ts:1). Its grouped-target normalization preserves caller-supplied billingCycleId at :91-104; after only checking invoice:create/generate at :646-653, generateGroupedInvoicesAsRecurringBillingRun forwards that value at :703-712. The core reads it without deriving it from the normalized selector (packages/billing/src/actions/invoiceGeneration.ts:3503-3507). getCycleBillingProfileId checks only that the cycle belongs to the same client (packages/billing/src/lib/billing/billingProfileInvoiceScope.ts:71-84), not that its dates, profile, or semantic kind match the selection, and the value is persisted at invoiceGeneration.ts:3759-3772 and :4032-4049. A billing user can submit a valid prepaid-block selector while replacing its required null cycle ID with any cycle UUID for that client. prepaidBlockDueWork explicitly documents that block selectors must remain unlinked because a stamped cycle hides unrelated T&M/arrears work and starves later issuances (packages/billing/src/lib/prepaidBlockDueWork.ts:32-38), and emits billingCycleId: null at :249-255. The available-period query then removes the attacker-selected cycle at billingAndTax.ts:314-326. The merged PR did not introduce this defect; moving attention to the selector path exposed the existing trust failure. The required risk check returned accepted: [] and sameFile: [].

   **Suggested fix**
   Stop accepting bridge metadata as authoritative client input. Resolve the cycle link from canonical database facts after selector normalization: source-record and prepaid-block selectors must resolve to null, while persisted-period selectors may resolve only to a cycle matching tenant, client, exact invoice window, and billing profile. Reject any supplied value that differs from that result.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `5e29f638-6e70-563a-9a85-83ed16a24e55`: Security: authz in getInvoicePaymentLinkUrlForEmail

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3887** · merge `38d515007f55` · review card `6bf7275e-705c-5705-b31d-9a34f748d060`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · critical — `packages/billing/src/actions/paymentActions.ts:203-203` (`getInvoicePaymentLinkUrlForEmail`)
   - Check: Tenant-trusting payment helpers are exposed as unauthenticated cross-tenant Server Actions
   - Fingerprint: `packages/billing/src/actions/paymentActions.ts#getInvoicePaymentLinkUrlForEmail`

   **Evidence**
   The module-level `use server` directive makes its exported async functions remotely invocable Server Actions (`packages/billing/src/actions/paymentActions.ts:1`). `getInvoicePaymentLinkUrlForEmail` accepts caller-supplied `tenantId` and `invoiceId` and performs no session, permission, or ownership check before returning a checkout URL (`paymentActions.ts:203-218`). The supplied tenant reaches `PaymentService.create`, while `PaymentService.getOrCreatePaymentLink` loads the arbitrary invoice and creates or reuses its provider checkout session (`ee/server/src/lib/payments/PaymentService.ts:160-180, 220-314`). The sibling exported action `expireInvoicePaymentLinksForTerminalStatus` has the same trust-boundary failure (`paymentActions.ts:229-245`): a cross-tenant caller can supply a victim tenant and invoice, and `expireActiveLinksForInvoice` moves every active link to `expire_pending` and attempts provider expiration without verifying that the invoice actually has the asserted terminal status (`PaymentService.ts:911-968`). Thus a caller who knows ordinary tenant/invoice UUIDs can obtain or invalidate another tenant's checkout session. PR #3887 did not introduce this; the investigation found it in the payment-link path highlighted by the PR. The required risk check returned `accepted: []` and `sameFile: []`.

   **Suggested fix**
   Move tenant-trusting payment helpers out of the `use server` module into a server-only internal service. Expose only action wrappers that derive the tenant from an authenticated session or verified bearer token and enforce billing permission or client invoice ownership before accepting an invoice ID; never accept a browser-supplied tenant ID. Add behavioral tests that invoke the action boundary and prove unauthenticated, cross-tenant, and cross-client requests are rejected.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `045241f8-16b5-51fa-9cb8-f4145bc8f86a`: Security: authz in unfinalizeInvoice

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4059** · merge `45f5bef869ca` · review card `06ecd95f-d2d5-511b-87f5-475b6e95cef6`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/actions/invoiceModification.ts:1614-1614` (`unfinalizeInvoice`)
   - Check: invoice:update can unlock and financially unwind finalized invoices
   - Fingerprint: `packages/billing/src/actions/invoiceModification.ts#unfinalizeInvoice`

   **Evidence**
   unfinalizeInvoice checks only invoice:update at packages/billing/src/actions/invoiceModification.ts:1609-1616, despite invoice:update being described as modifying invoice details and invoice:finalize owning finalization and locking at server/migrations/utils/permissions/catalog.cjs:192-196. A custom-role user lacking lifecycle authority can call this server action on an unexported finalized invoice; it rolls back project-deposit credit, deactivates hour blocks, and reverses applied credit at packages/billing/src/actions/invoiceModification.ts:1663-1678, then clears finalized_at and restores draft status at :1680-1695. That reopens a locked financial document and changes ledger-related state beyond invoice:update authority. The merged PR did not introduce this defect; the investigation found it in the reverse lifecycle command.

   **Suggested fix**
   Require invoice:finalize for unfinalization, or introduce and enforce a dedicated invoice:unfinalize permission if reopening must be independently delegated. Apply the check inside the server action before any reads or mutations.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `a1b2fbe9-10c4-51e9-b4f8-299010adf7bd`: Security: 2 findings in manualInvoiceActions.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3787** · merge `62b5b80f16fa` · review card `727dd533-e323-59cb-a0cf-427bd1059b50`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `packages/billing/src/actions/manualInvoiceActions.ts:168-168` (`generateManualInvoice`)
   - Check: Client-portal administrators can create arbitrary invoices and alter client balances
   - Fingerprint: `packages/billing/src/actions/manualInvoiceActions.ts#generateManualInvoice`

   **Evidence**
   Client administrators receive the client-side billing:create permission by default (server/migrations/utils/permissions/catalog.cjs:91-92), and hasPermission intentionally accepts client-scoped permissions for client users (packages/auth/src/lib/rbac.ts:88-105). The exported server action checks only billing:create (packages/billing/src/actions/manualInvoiceActions.ts:155-174), accepts an arbitrary clientId, and loads that client without checking the caller's user type or associated client (lines 176-178). It then inserts the invoice and caller-controlled charges and records a completed invoice_generated transaction (lines 220-277). Negative rates are explicitly accepted as serviceless manual credits (packages/billing/src/services/invoiceService.ts:1124-1140) and persisted as negative net amounts (lines 1222-1265); the resulting transaction changes balance_after by that negative amount (lines 2711-2749). A client-portal administrator can therefore invoke the server action directly with a large negative-rate item, reducing their client's balance arbitrarily, or target another client in the same tenant if its UUID is known. This defect was found elsewhere and was not introduced by the merged PR.

   **Suggested fix**
   Require an MSP-only invoice:create permission or an explicit MSP-principal check in this action. If clients genuinely need an invoice-creation workflow, implement a separate command that derives client_id from the authenticated contact, uses a strict runtime input schema, and does not permit arbitrary credits or direct ledger posting.
2. **authz** · high — `packages/billing/src/actions/manualInvoiceActions.ts:326-326` (`updateManualInvoice`)
   - Check: Client users can rewrite paid or finalized manual invoices and post balance adjustments
   - Fingerprint: `packages/billing/src/actions/manualInvoiceActions.ts#updateManualInvoice`

   **Evidence**
   Client administrators receive billing:update by default (server/migrations/utils/permissions/catalog.cjs:96-97). updateManualInvoice checks only that broad permission (packages/billing/src/actions/manualInvoiceActions.ts:320-328), then looks up any tenant manual invoice without checking the caller's user type, client ownership, status, finalized_at, or accounting-export state (lines 330-344). It deletes every existing charge, inserts caller-controlled replacements, and recalculates the invoice (lines 346-381). Recalculation updates totals and calls reconcileInvoiceAdjustmentTransaction without a lifecycle guard (packages/billing/src/lib/billing/billingEngine.ts:7822-7912), which posts a completed invoice_adjustment delta to the client's balance (packages/billing/src/services/invoiceService.ts:2662-2690). The canonical editability policy explicitly rejects paid, finalized, exporting, and exported invoices (packages/billing/src/services/invoiceAdjustmentEditability.ts:67-125), but this legacy action bypasses it. A client administrator can therefore replace the charges on a known paid manual invoice with negative or reduced amounts and alter the financial ledger. This defect was found elsewhere and was not introduced by the merged PR.

   **Suggested fix**
   Remove the legacy mutation path or make it delegate, under the invoice lock, to the canonical draft-only invoice editing command and inspectInvoiceEditable. Require MSP-only invoice:update, derive the client from the locked invoice rather than request.clientId, and retain the finalized/exported lifecycle checks.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `bc1a85e2-63bb-51d2-b356-4406ddaed910`: Security: authz in duplicate

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4074** · merge `9369ab0f6722` · review card `af83c72f-fabd-501b-9ee5-34c2e0dbce7a`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/services/InvoiceService.ts:681-681` (`duplicate`)
   - Check: Create-only users can duplicate and disclose invoices they cannot read
   - Fingerprint: `server/src/lib/api/services/InvoiceService.ts#duplicate`

   **Evidence**
   An authenticated user or API key granted invoice:create but not invoice:read can POST /api/v1/invoices/{known-same-tenant-invoice-id}/duplicate. ApiInvoiceController checks only create at server/src/lib/api/controllers/ApiInvoiceController.ts:949-960. InvoiceService.duplicate likewise checks only create and then loads the source through getById at server/src/lib/api/services/InvoiceService.ts:681-695. Although getById nominally requests read permission at line 609, validatePermissions only verifies that userId exists and performs no RBAC check at lines 2896-2903. getById loads the source line items and client billing details at lines 614-649; duplicate copies those items into a new invoice and returns the populated copy, exposing descriptions, quantities, prices, tax, totals, client billing email/address, and related identifiers. invoice:create and invoice:read are explicitly separate permissions at docs/security/action-security-updates.md:211-212. The missing read check predates this PR; the merged PR moved duplication into InvoiceService and enabled cookie-free API-key execution without closing the gap. The required risk check returned accepted:[] and sameFile:[].

   **Suggested fix**
   Require both invoice:create and invoice:read before loading the source invoice. Replace InvoiceService.validatePermissions with a real API-context-aware permission check and use that common gate consistently, so direct service callers and restricted API keys cannot bypass grants. Add a behavioral API test showing that a key with only invoice:create receives 403 and creates no duplicate.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `c1c4c9e3-99f4-5c9f-b647-8862303ef985`: Security: 2 findings in InvoiceService.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4059** · merge `45f5bef869ca` · review card `06ecd95f-d2d5-511b-87f5-475b6e95cef6`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `server/src/lib/api/services/InvoiceService.ts:684-684` (`create`)
   - Check: Invoice creation accepts privileged lifecycle states with only invoice:create
   - Fingerprint: `server/src/lib/api/services/InvoiceService.ts#create`

   **Evidence**
   POST /api/v1/invoices is routed to the generic create controller at server/src/app/api/v1/invoices/route.ts:14-16, which checks only invoice:create through the controller configuration at server/src/lib/api/controllers/ApiInvoiceController.ts:60-70. The request schema retains the caller-controlled status field at server/src/lib/api/schemas/invoiceSchemas.ts:155-190, and InvoiceService.create persists it verbatim at server/src/lib/api/services/InvoiceService.ts:678-707. An API-key user with invoice:create but without invoice:finalize or invoice:void can therefore create an invoice directly as sent, paid, or cancelled; this produces lifecycle state without finalized_at, payment records, credit handling, void reversal, or the dedicated command's authorization and side effects. The merged PR did not introduce this defect; the investigation found it in the adjacent create path.

   **Suggested fix**
   Make invoice creation use an explicit field allowlist that excludes status and other lifecycle-owned fields, reject attempts to submit them, and force the initial status to draft in InvoiceService.create as defense in depth. Non-draft initialization should be exposed only through dedicated import/lifecycle commands with explicit permissions and complete ledger side effects.
2. **authz** · high — `server/src/lib/api/services/InvoiceService.ts:1296-1296` (`sendInvoice`)
   - Check: invoice:send can move a draft invoice to sent without invoice:finalize
   - Fingerprint: `server/src/lib/api/services/InvoiceService.ts#sendInvoice`

   **Evidence**
   ApiInvoiceController checks only invoice:send for POST /api/v1/invoices/{id}/send at server/src/lib/api/controllers/ApiInvoiceController.ts:297-315. InvoiceService.sendInvoice explicitly accepts draft invoices at server/src/lib/api/services/InvoiceService.ts:1281-1298 and then writes status='sent' directly at server/src/lib/api/services/InvoiceService.ts:1308-1315. The PR's policy classifies draft-to-sent as owned by finalizeInvoice and invoice:finalize at server/src/lib/invoices/invoiceStatusPolicy.ts:48-49 and :59-62. Thus a custom-role/API-key user with invoice:send but not invoice:finalize can bypass finalization validation, finalized_at stamping, credit issuance, hour-block activation, and finalization auditing. The merged PR did not introduce this defect; the investigation found it in another lifecycle writer.

   **Suggested fix**
   Do not let sendInvoice directly transition a draft. Permit sending only an already-finalized invoice, or require invoice:finalize and invoke finalizeInvoiceWithKnex before delivery when combined finalize-and-send behavior is intended.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `4f6a9e4c-54c2-5818-b142-34d977d82dd1`: Security: other in voidInvoiceLocally

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4076** · merge `b8256a14e4a8` · review card `ac7947dc-301d-5a1e-a4b1-181f6abb08e4`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **other** · medium — `packages/billing/src/lib/invoiceVoidCore.ts:105-105` (`voidInvoiceLocally`)
   - Check: Concurrent payment and void can restore credit while leaving an underfunded invoice marked paid
   - Fingerprint: `packages/billing/src/lib/invoiceVoidCore.ts#voidInvoiceLocally`

   **Evidence**
   Void callers check recorded payments before starting the authoritative transaction at server/src/lib/api/services/InvoiceService.ts:1463-1473 and packages/billing/src/actions/voidInvoiceActions.ts:93-106. After locking the invoice, voidInvoiceLocally rechecks credit consumption but never recorded payments at packages/billing/src/lib/invoiceVoidCore.ts:105-179. Concurrently, InvoiceService.recordPayment reads the invoice without FOR UPDATE, inserts invoice_payments, and only later updates the invoice row using its stale invoice snapshot at server/src/lib/api/services/InvoiceService.ts:1588-1617 and 1656-1684. A payment transaction can insert an uncommitted payment and pause; the void's unlocked sum cannot see it, so void locks and commits cancellation plus credit restoration. The payment then resumes, calculates totalPaid using its stale credit_applied value, and overwrites status to paid. For a $100 invoice with $50 applied credit and a concurrent $50 payment, credit reversal restores the $50 pool and sets credit_applied=0 at packages/billing/src/lib/creditReversal.ts:180-238, while the payment still marks the invoice paid with only $50 actually remaining against it. This pre-existing race was found in the shared core; the PR exposes it through the new bulk void path.

   **Suggested fix**
   Make every payment writer acquire the invoice row FOR UPDATE before checking status or inserting payment, and perform an authoritative recorded-payment recheck inside the locked void transaction before any reversal or cancellation write.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `632d3a85-5cac-54f8-828f-a6394ea6682e`: Security: authz in voidInvoice

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4076** · merge `b8256a14e4a8` · review card `ac7947dc-301d-5a1e-a4b1-181f6abb08e4`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/services/InvoiceService.ts:1458-1458` (`voidInvoice`)
   - Check: Act-as service principals can borrow a human user's remote-accounting mutation authority
   - Fingerprint: `server/src/lib/api/services/InvoiceService.ts#voidInvoice`

   **Evidence**
   For service-principal act-as requests, the selected human becomes context.user while the service principal is recorded in viaPrincipalUserId at ee/server/src/lib/service-principals/boundary.ts:90-124. The API authorization contract requires both identities to hold each permission, as implemented by hasApiContextPermission at server/src/lib/api/middleware/apiContextPermission.ts:17-31. A principal and human that both hold financial:update and invoice:update pass the controller and dispatcher, but voidInvoice checks accounting_integrations:remote_mutate only against context.user through hasPermission at server/src/lib/api/services/InvoiceService.ts:1458-1460 and 1493-1497. Therefore a principal lacking remote_mutate can act as a human who has it; actorCanRemoteMutateUnderLock becomes true, the local void commits, and allowRemoteMutate:true is passed to enqueueInvoiceVoid at lines 1558-1563, which can enqueue the destructive provider operation at packages/billing/src/services/accountingSync/syncProducers.ts:271-320. The merged PR introduced this bypass in the new API void wrapper.

   **Suggested fix**
   Use hasApiContextPermission(context, 'accounting_integrations', 'remote_mutate', connection) for both the fast and in-transaction checks so the effective human and delegating principal must each hold the capability.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
