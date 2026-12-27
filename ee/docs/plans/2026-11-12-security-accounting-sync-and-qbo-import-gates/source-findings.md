# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `1da178ed-6c1c-5e8a-a3c6-5694a41418d4`: Security: authz in createAccountingExportBatch

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4271** · merge `b76cde2c62ba` · review card `e34e205c-cea7-52c8-9ed4-dbc4d96d40c1`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `packages/billing/src/actions/accountingExportActions.ts:187-187` (`createAccountingExportBatch`)
   - Check: Accounting export operators can forge another user's artifact and workflow attribution
   - Fingerprint: `packages/billing/src/actions/accountingExportActions.ts#createAccountingExportBatch`

   **Evidence**
   The REST controller accepts `created_by` from the request body and preserves it instead of binding it to the authenticated API user (`server/src/lib/api/controllers/ApiAccountingExportController.ts:125-130`). The client-callable server action has the same defect: after checking only `accounting_integrations:exports_execute`, it uses `input.created_by` when supplied (`packages/billing/src/actions/accountingExportActions.ts:173-188`); the public input explicitly contains that field (`packages/billing/src/repositories/accountingExportRepository.ts:125-133`). The value is persisted on the batch (`packages/billing/src/services/accountingExportInvoiceSelector.ts:453-462`) and later used as `uploaded_by_id` when an export artifact is stored (`packages/billing/src/services/accountingExportService.ts:450-469`). Storage consequently publishes `FILE_UPLOADED` with the forged user as actor (`packages/storage/src/StorageService.ts:350-370`). A Finance-role export operator can therefore create and execute a CSV/Desktop export while attributing its batch, stored artifact, and workflow event to another same-tenant user. The merged PR did not introduce this; the investigation found it in the adjacent accounting permission surface. Risk check returned `accepted=[]` and `sameFile=[]`.

   **Suggested fix**
   Remove `created_by` from every browser/API-facing export input and always set it from the authenticated context. Keep trusted scheduled/system creation as a separate internal entry point with an explicit actor policy rather than sharing the public DTO.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `8c5b0b32-3e9e-5da6-91b7-cc9f40d08908`: Security: authz in resolveCreditSyncEnqueueDecision

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4076** · merge `b8256a14e4a8` · review card `ac7947dc-301d-5a1e-a4b1-181f6abb08e4`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/actions/creditActions.ts:128-128` (`resolveCreditSyncEnqueueDecision`)
   - Check: Act-as service principals can trigger remote credit applications without remote-mutate permission
   - Fingerprint: `packages/billing/src/actions/creditActions.ts#resolveCreditSyncEnqueueDecision`

   **Evidence**
   Both credit-application REST paths pass only the effective context.user into applyCreditToInvoiceInternal: server/src/lib/api/services/InvoiceService.ts:1774-1807 and server/src/lib/api/services/FinancialService.ts:719-744. Their controller/service permission gates use the API-context intersection, but resolveCreditSyncEnqueueDecision later checks accounting_integrations:remote_mutate solely with hasPermission(user, ...) at packages/billing/src/actions/creditActions.ts:102-132. On an EE tenant with auto-sync, a connected provider, and credit originating from a credit-note invoice, a service principal holding the endpoint's baseline permission but lacking remote_mutate can act as a human who has remote_mutate. The check succeeds on the human, the transaction commits the credit application, and lines 1320-1367 authorize and enqueue the remote money-moving operation. This was found elsewhere in the existing canonical credit engine; the PR's remote-mutation design led to it.

   **Suggested fix**
   Pass the complete ServiceContext or a precomputed context-aware authorization decision into the credit engine. For user-driven calls, evaluate remote_mutate with hasApiContextPermission so act-as authorization remains the intersection of both subjects.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `c94b07bc-a023-53bc-8927-e5d4466cb8b0`: Security: 2 findings in qboOnboardingActions.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4124** · merge `aaa9c94fa499` · review card `44aa05a7-5f17-5aee-88b8-5f7ac055fcf6`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `packages/billing/src/actions/qboOnboardingActions.ts:155-155` (`getCustomerMatchCandidates`)
   - Check: Catalog-only roles can enumerate clients and billing profiles
   - Fingerprint: `packages/billing/src/actions/qboOnboardingActions.ts#getCustomerMatchCandidates`

   **Evidence**
   The permission catalog defines accounting_integrations:catalog_read as access to remote catalogs and integration status, while client:read separately governs client information (server/migrations/utils/permissions/catalog.cjs:80,119). getCustomerMatchCandidates checks only catalog_read at packages/billing/src/actions/qboOnboardingActions.ts:155, then selects every active tenant client and its name at lines 163-167, enumerates separately-billing profiles at lines 273-289, and returns their IDs, names, and mapping information at line 298. Consequently, an MSP custom role explicitly granted catalog_read but denied client:read can invoke the reconciliation wizard/action and enumerate the tenant's client and billing-profile directory beyond its authority. The merged PR did not originate the missing client authorization; the investigation found it in the touched action, whose response the PR further expanded with mapping IDs.

   **Suggested fix**
   Require both accounting_integrations:catalog_read and client:read before querying or returning client/profile candidates. Keep mappings_manage as the independent mutation gate.
2. **authz** · high — `packages/billing/src/actions/qboOnboardingActions.ts:578-578` (`getHistoricalInvoiceMatches`)
   - Check: Catalog-only roles can read local and QuickBooks invoice details
   - Fingerprint: `packages/billing/src/actions/qboOnboardingActions.ts#getHistoricalInvoiceMatches`

   **Evidence**
   invoice:read separately governs invoice details and history, whereas accounting_integrations:catalog_read is documented for catalogs and status (server/migrations/utils/permissions/catalog.cjs:80,194). getHistoricalInvoiceMatches nevertheless checks only catalog_read at packages/billing/src/actions/qboOnboardingActions.ts:578. It downloads QuickBooks invoices at lines 583-585, reads every unmapped sent or paid local invoice including number, amount, client and currency at lines 599-617, and returns matched local/remote IDs, document numbers, totals, SyncTokens and client IDs through matchHistoricalInvoices at line 639 (the returned fields are assembled in packages/billing/src/services/accountingSync/onboarding/historicalInvoiceMatcher.ts:127-135). Thus a custom MSP role granted catalog_read but deliberately denied invoice:read can use the visible History step or call the server action to disclose transaction data from both systems. The merged PR did not introduce this authorization mismatch; the investigation found it elsewhere in the PR's touched onboarding path.

   **Suggested fix**
   Require invoice:read in addition to accounting_integrations:catalog_read before fetching either local or remote invoices. If remote transaction access must be independently assignable, introduce a dedicated accounting transaction-read capability rather than treating invoices as catalog records.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `f435819b-4b1d-54d2-92f3-7f6392e2383d`: Security: 2 findings in qboItemImportActions.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4031** · merge `e237d1633a08` · review card `73c29c3b-8fab-5ea8-bba6-1b86e0a30fe0`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `packages/billing/src/actions/qboItemImportActions.ts:68-68` (`previewQboItemImport`)
   - Check: QBO import preview exposes service-catalog data without service read permission
   - Fingerprint: `packages/billing/src/actions/qboItemImportActions.ts#previewQboItemImport`

   **Evidence**
   An authenticated Enterprise tenant user with accounting_integrations:catalog_read can invoke previewQboItemImport because that is the only permission checked at packages/billing/src/actions/qboItemImportActions.ts:61-73. The permission catalog describes catalog_read as access to remote accounting catalogs, while service:read is a separate permission and is not granted to the default Finance role (server/migrations/utils/permissions/catalog.cjs:80,264-267). The preview loads every local service's name, SKU, description, rate, cost and status (packages/billing/src/services/accountingSync/qboItemImportService.ts:135-169), puts local values into fieldChanges.from (packages/billing/src/services/accountingSync/qboItemResolver.ts:176-195), and returns those values to the caller (packages/billing/src/services/accountingSync/qboItemImportService.ts:185-198). Thus a Finance user lacking service:read can directly obtain protected local catalog values whenever a connected QBO item differs from its matched service. The merged PR did not introduce this authorization defect; the investigation found it in the pre-existing import action. The risk check returned no accepted or same-file entries.

   **Suggested fix**
   Require service:read in previewQboItemImport before resolving or returning local matches, in addition to accounting_integrations:catalog_read.
2. **authz** · high — `packages/billing/src/actions/qboItemImportActions.ts:89-89` (`executeQboItemImport`)
   - Check: QBO import execution bypasses service-update and mapping-management permissions
   - Fingerprint: `packages/billing/src/actions/qboItemImportActions.ts#executeQboItemImport`

   **Evidence**
   executeQboItemImport checks only accounting_integrations:exports_execute and service:create before executing the entire import (packages/billing/src/actions/qboItemImportActions.ts:82-95). service:update and accounting_integrations:mappings_manage are independent permissions specifically governing catalog updates and mapping reconciliation (server/migrations/utils/permissions/catalog.cjs:82-83,264-267). A user assigned a custom role with the two checked permissions but denied those mutation permissions can invoke the server action directly. For a differing mapped item, applyResolution calls Service.update and overwrites the existing service's name, rate, SKU, description, cost or active state (packages/billing/src/services/accountingSync/qboItemImportService.ts:329-343); for matched or created items it also updates or inserts accounting mappings through upsertLedger (packages/billing/src/services/accountingSync/qboItemImportService.ts:276-301). Neither lower layer performs RBAC checks, so the caller performs both classes of forbidden mutation. The merged PR did not introduce the incomplete action guard; the investigation found it while tracing the PR's modified import-apply path. The risk check returned no accepted or same-file entries.

   **Suggested fix**
   Require service:update and accounting_integrations:mappings_manage, alongside the existing exports_execute and service:create checks, before starting an import because any run may create, update and link records based on current QBO state.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `aa32297f-deb5-5731-a343-6470072bc3f5`: Security: authz in voidInvoice

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4076** · merge `b8256a14e4a8` · review card `ac7947dc-301d-5a1e-a4b1-181f6abb08e4`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `packages/billing/src/actions/voidInvoiceActions.ts:88-88` (`voidInvoice`)
   - Check: Xero-connected tenants bypass the remote-mutate void gate and silently desynchronize ledgers
   - Fingerprint: `packages/billing/src/actions/voidInvoiceActions.ts#voidInvoice`

   **Evidence**
   The canonical action conditions its remote-mutate denial on hasConnectedQboRealm at packages/billing/src/actions/voidInvoiceActions.ts:88-90 and 143-151; the PR copied the same check into server/src/lib/api/services/InvoiceService.ts:1458-1460 and 1493-1497. hasConnectedQboRealm reads only QBO credentials at packages/billing/src/services/accountingSync/accountingSyncSettings.ts:153-166, while the outbound resolver explicitly supports Xero-only tenants at packages/billing/src/services/accountingSync/connectedAccountingIntegration.ts:4-15, 150-175, and 184-207. A user with invoice:void but without accounting_integrations:remote_mutate can therefore void a mapped invoice on a Xero-connected tenant: the local cancellation and credit restoration commit, then enqueueInvoiceVoid receives allowRemoteMutate:false and exits at packages/billing/src/services/accountingSync/syncProducers.ts:282-290. The Xero invoice remains active and no synchronization operation is created. The defect existed in the action and was copied into the PR's new API path.

   **Suggested fix**
   Replace the QBO-only predicate with one provider-neutral connected-accounting decision shared by both callers, and deny actors lacking remote_mutate for any connected provider, including Xero.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `69157184-4641-55c9-b7a8-484346ecbcca`: Security: authz in resolveIntendedProvider

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4302** · merge `8845d384bf8d` · review card `b4e1bc1c-e8b3-58eb-ad3d-897d05996644`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `packages/billing/src/services/accountingSync/syncTarget.ts:90-90` (`resolveIntendedProvider`)
   - Check: Unvalidated provider selection bypasses the active-disconnect guard
   - Fingerprint: `packages/billing/src/services/accountingSync/syncTarget.ts#resolveIntendedProvider`

   **Evidence**
   The merged PR introduced this bypass. The three authenticated server actions accept `selection` without runtime validation (`packages/billing/src/actions/accountingSyncActions.ts:135-144`, `182-192`, and `214-224`), while `withAuth` forwards serialized arguments unchanged (`packages/auth/src/lib/withAuth.ts:155-177`). `resolveIntendedProvider` returns any truthy runtime `preferredAdapterType` at `packages/billing/src/services/accountingSync/syncTarget.ts:90-92`; therefore an `exports_execute` user can submit `{ preferredAdapterType: "bogus", preferredTargetRealm: <real realm> }`. `resolveGuardedSyncTarget` checks the disconnect row for that nonexistent provider at `syncTarget.ts:119-123`, which returns no record because the repository queries by the supplied provider (`packages/integrations/src/lib/providerDisconnect/repository.ts:62-71`). The downstream selector only handles `xero` and `quickbooks_online`; an unknown provider falls through and resolves the real supplied realm or default connection (`packages/billing/src/services/accountingSync/connectedAccountingIntegration.ts:99-159`). This becomes exploitable when an active disconnect record coexists with live credentials: the disconnect state machine deliberately commits the blocking row before moving credentials (`packages/integrations/src/lib/providerDisconnect/service.ts:199-205`) and documents that a crash or secret-store failure leaves live credentials alongside that row (`service.ts:376-383`). During that condition, the user can bypass the intended pause, enqueue an export and invoke Sync Now; the latter starts a cycle (`accountingSyncActions.ts:155-163`) whose adapter loads the still-live credentials and calls the provider (`packages/billing/src/services/accountingSync/accountingSyncCycleService.ts:180-184`). The previous tenant-wide guard queried both canonical providers, so a forged provider value could not suppress the real active record. The required risk check returned `accepted: []` and `sameFile: []`.

   **Suggested fix**
   Runtime-parse AccountingIntegrationSelection and reject adapter values outside PROVIDER_TYPES. Resolve the target once, then check the disconnect state of the resolved target's actual integration.adapterType immediately before returning `ready`; preserve the tombstoned-target lookup only for validated canonical providers.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `6406c852-b3d6-5eff-86dc-0b423a96664c`: Security: authz in importTaxForInvoice

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4219** · merge `561b543f4bc6` · review card `98fb381c-cf5e-5246-908a-e0aa314866c8`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/services/externalTaxImportService.ts:117-117` (`importTaxForInvoice`)
   - Check: External-tax import remains usable after an invoice mapping is explicitly unlinked
   - Fingerprint: `packages/billing/src/services/externalTaxImportService.ts#importTaxForInvoice`

   **Evidence**
   An administrator can unlink an invoice mapping, which tombstones it with deleted_at and sync_status='unlinked' (packages/integrations/src/actions/externalMappingActions.ts:1676-1696). The canonical repository treats only deleted_at IS NULL as live and documents that an unlinked document requires explicit relinking or recreation (packages/billing/src/repositories/invoiceMappingRepository.ts:60-87). Nevertheless, importTaxForInvoice selects the first invoice mapping without filtering deleted_at or sync_status (packages/billing/src/services/externalTaxImportService.ts:116-123), then uses its stored external entity and realm to fetch the remote invoice (lines 178-181). Both provider adapters also load charge-line metadata without excluding tombstones (packages/billing/src/adapters/accounting/quickBooksOnlineAdapter.ts:1496-1508; packages/billing/src/adapters/accounting/xeroAdapter.ts:1042-1051). Consequently, a user retaining accounting_integrations:exports_execute but lacking mappings_manage can invoke importExternalTaxForInvoice for a pending invoice after its mapping has been unlinked; the service reads the revoked remote document, applies its tax to charge and invoice rows (externalTaxImportService.ts:208-269), and returns the remote tax total (lines 273-314), bypassing the explicit relink requirement. The merged PR did not introduce the missing live-mapping predicate; the investigation found it in the import path that the PR extended at lines 225-246.

   **Suggested fix**
   Resolve imports exclusively through a live invoice-mapping API that enforces deleted_at IS NULL, the expected provider, realm, and local invoice ID; reject missing, tombstoned, or ambiguous mappings. After the remote fetch, perform the financial writes in one transaction that locks the invoice and the selected mapping row and revalidates that the same mapping is still live, so a concurrent unlink cannot race the check. Pass the validated mapping metadata into the adapter or add the same live/local-invoice predicates to the adapter lookups instead of independently querying tombstones.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
