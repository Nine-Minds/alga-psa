# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `32e5e8c3-5e2d-5fc9-b92e-791f01494753`: Security: authz in createCustomContractLine

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4181** · merge `507cf4ba7f33` · review card `f4a07978-0569-59fe-bac3-b7bca393157f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/actions/contractLinePresetActions.ts:857-857` (`createCustomContractLine`)
   - Check: Client Admin can add arbitrary billable lines to another client's contract
   - Fingerprint: `packages/billing/src/actions/contractLinePresetActions.ts#createCustomContractLine`

   **Evidence**
   Client Admin receives billing:create at server/migrations/utils/permissions/catalog.cjs:97 and can obtain a victim contract ID from the unscoped getContractLines action. createCustomContractLine checks only that generic permission at packages/billing/src/actions/contractLinePresetActions.ts:868-871. It creates an attacker-defined line at :935-954, assigns it to the caller-supplied contractId at :956-979, and creates attacker-controlled service and rate configurations beginning at :981. There is no MSP-principal or contract-owner authorization. The action is exposed from the use-client dialog at packages/billing/src/components/billing-dashboard/contracts/CreateCustomContractLineDialog.tsx:1,13,355. A crafted invocation can therefore add recurring or usage charges to a victim contract. This is an existing path not changed by the merged PR.

   **Suggested fix**
   Authorize the target contract inside the creation transaction before inserting anything, requiring a tenant-matched MSP principal with billing:create. Centralize contract-line creation and attachment behind the same contract ownership boundary used for mutations.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `d01cc4c8-343a-571e-806e-ef0ac45d04b5`: Security: authz in updateContractLineService

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4181** · merge `507cf4ba7f33` · review card `f4a07978-0569-59fe-bac3-b7bca393157f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/actions/contractLineServiceActions.ts:321-321` (`updateContractLineService`)
   - Check: Client Admin can rewrite service-level rates on arbitrary contract lines
   - Fingerprint: `packages/billing/src/actions/contractLineServiceActions.ts#updateContractLineService`

   **Evidence**
   A client Admin's billing:update grant passes the sole authorization check at packages/billing/src/actions/contractLineServiceActions.ts:334-335. The attacker can enumerate line and service IDs using getContractLines and getContractLineServicesWithConfigurations, then invoke updateContractLineService with customRate or rate-bearing typeConfig fields. The action updates template configurations at :343-365 or live configurations at :368-387 without checking the line's owning client or requiring an MSP principal. It is imported by a browser component at packages/billing/src/components/billing-dashboard/ContractLines.tsx:1,20. This permits changing fixed, hourly, or usage pricing used for future billing. The merged PR did not introduce this defect; it was found in an existing sibling mutation surface.

   **Suggested fix**
   Before resolving or updating a service configuration, transactionally authorize the parent line and its owning contract with the shared MSP contract-line authorizer. Apply the same boundary to every service-membership and configuration mutation.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `093ff06e-420c-55e7-ab97-f0a2c36e83ab`: Security: 2 findings in contractLineAction.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4181** · merge `507cf4ba7f33` · review card `f4a07978-0569-59fe-bac3-b7bca393157f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **tenant-scoping** · high — `packages/billing/src/actions/contractLineAction.ts:55-55` (`getContractLines`)
   - Check: Client billing readers can enumerate every contract line and rate in the MSP tenant
   - Fingerprint: `packages/billing/src/actions/contractLineAction.ts#getContractLines`

   **Evidence**
   Client Admin and Client Finance receive client-scoped billing:read at server/migrations/utils/permissions/catalog.cjs:100, and packages/auth/src/lib/rbac.ts:88-103 accepts that grant for client principals. getContractLines checks only billing:read at packages/billing/src/actions/contractLineAction.ts:68-69, then returns ContractLine.getAll at :72; packages/billing/src/models/contractLine.ts:95-103 selects every column from every contract_lines row in the tenant without filtering by user.clientId. The action is exposed to browser code by packages/billing/src/components/billing-dashboard/ContractLines.tsx:1,19. A client user can therefore invoke the server action directly and obtain other clients' contract IDs, line IDs, custom rates, and billing metadata. The merged PR did not introduce this defect; the investigation found it in an existing sibling action.

   **Suggested fix**
   Make the tenant-wide action require a tenant-matched MSP principal through the shared contract authorization layer. If client users need line data, expose a separate action whose query joins client_contracts and enforces client_id = user.clientId.
2. **authz** · high — `packages/billing/src/actions/contractLineAction.ts:213-213` (`updateContractLine`)
   - Check: Client Admin can change any client's contract-line rate through a sibling update action
   - Fingerprint: `packages/billing/src/actions/contractLineAction.ts#updateContractLine`

   **Evidence**
   Client Admin receives client-scoped billing:update at server/migrations/utils/permissions/catalog.cjs:102. After obtaining a victim line ID from getContractLines, the attacker invokes updateContractLine(lineId, {custom_rate: 0}). The action checks only hasPermission at packages/billing/src/actions/contractLineAction.ts:225-228. packages/billing/src/lib/billing/contractLineUpdate.ts:216-218 removes only tenant and permits custom_rate, while :287-290 passes the payload to ContractLine.update; packages/billing/src/models/contractLine.ts:164-173 spreads those fields into the victim row. The only record guard, packages/billing/src/lib/billing/contractLineUpdate.ts:85-100, rejects system-managed defaults but performs no MSP-principal or client-owner check. The action is browser-exposed at packages/billing/src/components/billing-dashboard/ContractLines.tsx:1,19. The PR fixed updateContractLineRate but did not modify this pre-existing alternate mutation path.

   **Suggested fix**
   Route every line-level mutation through one transactional authorizer that resolves the owning contract or template, verifies exact line membership, and requires a tenant-matched MSP principal with billing:update before any write.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `f8a5c452-9193-5dd9-9396-a1b4eec106ee`: Security: authz in updateBillingCycle

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4095** · merge `0a8afbf2ca74` · review card `4e7f33eb-2abc-521d-b4f8-9ac8259b9720`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/actions/billingCycleActions.ts:96-96` (`updateBillingCycle`)
   - Check: Portal Client Admin users can rewrite any customer's billing cadence
   - Fingerprint: `packages/billing/src/actions/billingCycleActions.ts#updateBillingCycle`

   **Evidence**
   Not introduced by the merged PR; found in another MSP billing action that accepts client-audience permissions. Client Admin receives client-side `billing:update` (server/migrations/utils/permissions/catalog.cjs:101-102), which passes the action's only gate (packages/billing/src/actions/billingCycleActions.ts:90-99). The action accepts an arbitrary tenant client ID, reads that client's billing settings, and calls the cadence-changing engine without comparing the target to the portal user's client (packages/billing/src/actions/billingCycleActions.ts:101-129). That engine updates the client cadence scalar, anchors, billing-cycle windows, and regenerates future recurring service-period ledger entries (shared/billingClients/applyClientCadenceChange.ts:18-59). A portal Client Admin can replay the action against another customer and alter when their recurring obligations are invoiced. The required risk check returned `accepted:[]` and `sameFile:[]`.

   **Suggested fix**
   Require an internal principal with the MSP-audience `billing:update` permission through the shared MSP action guard. Keep any portal billing-schedule capability in a separate action bound to the authenticated contact's client.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `c1cef12b-44ae-51d5-8caf-713edf0dee58`: Security: authz in getContractRevenueReport

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4095** · merge `0a8afbf2ca74` · review card `4e7f33eb-2abc-521d-b4f8-9ac8259b9720`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/actions/contractReportActions.ts:251-251` (`getContractRevenueReport`)
   - Check: Portal billing readers can retrieve revenue data for every MSP customer
   - Fingerprint: `packages/billing/src/actions/contractReportActions.ts#getContractRevenueReport`

   **Evidence**
   Not introduced by the merged PR; found elsewhere by tracing other actions that trust client `billing:read`. Client Admin and Finance receive this permission by default (server/migrations/utils/permissions/catalog.cjs:99-100), and it passes the action's only authorization check (packages/billing/src/actions/contractReportActions.ts:250-253). The query loads all tenant `client_contracts`, contracts, clients, and year-to-date invoice facts without filtering to the portal user's associated client (packages/billing/src/actions/contractReportActions.ts:255-284). The response includes each customer's name, contract name, monthly recurring revenue, YTD billed total, currency, and status (packages/billing/src/actions/contractReportActions.ts:302-349). A portal Finance user can replay the action to disclose competing customers and tenant-wide financial performance. The required risk check returned `accepted:[]` and `sameFile:[]`.

   **Suggested fix**
   Make this report explicitly MSP-only using the shared principal-aware MSP permission guard. If a client-facing report is needed, expose a separate action that derives the client's identity from the authenticated contact and enforces it in every query.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `ac23ff52-69c7-5c36-be86-5275eb5ebb12`: Security: 2 findings in costRateActions.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4095** · merge `0a8afbf2ca74` · review card `4e7f33eb-2abc-521d-b4f8-9ac8259b9720`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `packages/billing/src/actions/costRateActions.ts:110-110` (`listCostRates`)
   - Check: Client-portal finance users can read every internal employee's cost-rate history
   - Fingerprint: `packages/billing/src/actions/costRateActions.ts#listCostRates`

   **Evidence**
   Not introduced by the merged PR; found elsewhere by following the same permission-audience flaw. The permission catalog grants client Admin and Finance roles the client-side `billing:read` permission (server/migrations/utils/permissions/catalog.cjs:99-100), and `hasPermission` deliberately accepts that client permission for a client principal (packages/auth/src/lib/rbac.ts:88-103). `listCostRates` checks only `billing:read` (packages/billing/src/actions/costRateActions.ts:105-112), then loads all tenant cost-rate rows and every internal user's ID, username, name, email, current rate, and full rate history without restricting results to the portal user's client (packages/billing/src/actions/costRateActions.ts:114-150). A portal Finance user can replay this server action and obtain sensitive MSP employee identity and labor-cost data. The required risk check returned `accepted:[]` and `sameFile:[]`.

   **Suggested fix**
   Route MSP-side server actions through a reusable principal-aware authorization boundary that requires an internal user and an MSP-audience permission, rather than accepting a same-named client permission. Apply it to all cost-rate read and mutation actions.
2. **authz** · high — `packages/billing/src/actions/costRateActions.ts:163-163` (`upsertCostRate`)
   - Check: Client Admin users can create or overwrite MSP employee cost rates
   - Fingerprint: `packages/billing/src/actions/costRateActions.ts#upsertCostRate`

   **Evidence**
   Not introduced by the merged PR; found elsewhere through its permission-boundary pattern. Client Admin receives client-side `billing:update` by default (server/migrations/utils/permissions/catalog.cjs:101-102), which satisfies `hasPermission` for a client principal (packages/auth/src/lib/rbac.ts:88-103). `upsertCostRate` relies solely on that permission and spreads the caller-controlled rate ID, internal user ID, amount, and dates into `UserCostRate.upsert` (packages/billing/src/actions/costRateActions.ts:157-173). The model permits either the tenant-wide default rate or any existing internal user and persists the supplied rate (packages/billing/src/models/userCostRate.ts:179-238). A portal Client Admin can discover user/rate IDs through `listCostRates`, then replay this action to alter MSP profitability and labor-cost records. The required risk check returned `accepted:[]` and `sameFile:[]`.

   **Suggested fix**
   Require an internal principal holding the MSP-audience `billing:update` permission through a shared MSP action guard. Apply the same boundary to `deleteCostRate` and the cost-rate impact action so the mutation family cannot be reached through client permissions.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `374cb5b3-7f8a-533b-8956-cbb0590c906b`: Security: authz in updatePlanService

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4102** · merge `c66f65bb557d` · review card `195a52c9-ca6a-57b6-96f5-afc33d25bdad`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/controllers/ApiContractLineController.ts:329-329` (`updatePlanService`)
   - Check: API-key users can modify contract-line billing configurations without billing:update
   - Fingerprint: `server/src/lib/api/controllers/ApiContractLineController.ts#updatePlanService`

   **Evidence**
   The PUT route applies only API-key authentication (`server/src/app/api/v1/contract-lines/[id]/services/[serviceId]/route.ts:23-31`). `ApiContractLineController.updatePlanService` validates the payload and delegates without calling the controller's existing `requireBillingPermission` helper (`server/src/lib/api/controllers/ApiContractLineController.ts:329-343`; helper at 587-597). The service then finds the tenant-scoped configuration and writes quantity, rates, type-specific fields, and tiers through `updateConfiguration` (`server/src/lib/api/services/ContractLineService.ts:935-990`). A valid API-key owner with no billing permissions can enumerate contract-line IDs through the likewise authentication-only GET routes (`server/src/app/api/v1/contract-lines/route.ts:8` and `server/src/app/api/v1/contract-lines/[id]/services/route.ts:6`), then send a PUT for an existing line/service and change billable pricing. The merged PR did not introduce this defect; tracing its configuration update dependency exposed it elsewhere.

   **Suggested fix**
   Apply API-context RBAC before every contract-line controller operation, using read/create/update/delete according to the mutation rather than authentication alone. Prefer a declarative route-to-permission wrapper using `hasApiContextPermission` so delegated-principal checks are preserved consistently. Add behavioral API tests proving a key whose owner lacks billing:update receives 403 and leaves the configuration unchanged.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `bc304885-7b30-5658-810c-898faee7a1bf`: Security: 2 findings in ApiContractLineController.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4237** · merge `7d63b44ba3b6` · review card `12dba9eb-12b4-57bb-80d7-fedd1f5dc970`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `server/src/lib/api/controllers/ApiContractLineController.ts:925-925` (`bulkDeletePlans`)
   - Check: Any valid internal API key can bulk-delete contract lines
   - Fingerprint: `server/src/lib/api/controllers/ApiContractLineController.ts#bulkDeletePlans`

   **Evidence**
   The bulk-delete route applies withApiKeyRouteAuth but no resource permission check (server/src/app/api/v1/contract-lines/bulk/delete/route.ts:1-10). That wrapper provides authentication, product gating, and rate limiting, not billing authorization (server/src/lib/api/middleware/withApiKeyRouteAuth.ts:11-24). bulkDeletePlans obtains a request context, validates IDs, and calls ContractLineService.bulkDelete without checking billing:delete (server/src/lib/api/controllers/ApiContractLineController.ts:912-939). The service deletes associated services, contract links, and eligible lines (server/src/lib/api/services/ContractLineService.ts:666-687,2297-2307). Thus any valid internal API key, including one with no billing deletion authority, can delete unused or draft contract lines. PR #4237 did not introduce this; referenced PR #4233 added more aliases to an already unauthorized destructive endpoint.

   **Suggested fix**
   Require hasApiContextPermission(context, "billing", "delete") before validating or processing line IDs, and place the permission requirement in the shared controller operation used by every HTTP alias.
2. **authz** · high — `server/src/lib/api/controllers/ApiContractLineController.ts:989-989` (`bulkRemoveServicesFromPlan`)
   - Check: Any valid internal API key can remove services from contract lines
   - Fingerprint: `server/src/lib/api/controllers/ApiContractLineController.ts#bulkRemoveServicesFromPlan`

   **Evidence**
   The bulk service-removal route has API-key authentication but no billing permission guard (server/src/app/api/v1/contract-lines/bulk/remove-services/route.ts:1-10). bulkRemoveServicesFromPlan obtains the context, validates input, and invokes the service for every requested pair without checking billing:update (server/src/lib/api/controllers/ApiContractLineController.ts:973-1008). ContractLineService removes both service configuration and membership records (server/src/lib/api/services/ContractLineService.ts:895-919). A valid API key without billing modification authority can therefore alter billable service composition. PR #4237 did not introduce the defect; referenced PR #4233 added a POST/query path to the affected operation.

   **Suggested fix**
   Enforce billing:update through hasApiContextPermission before processing any requested removal, with the guard in the shared controller operation so all route aliases inherit it.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `3e63617c-05ca-528e-947b-73b9aaf1370d`: Security: authz in upsertPlanServiceConfiguration

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4006** · merge `0dc0730dcd31` · review card `3e48a18c-ad60-5e9a-b21e-2f90185cb80e`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/actions/contractLineServiceConfigurationActions.ts:415-415` (`upsertPlanServiceConfiguration`)
   - Check: Create-only users can overwrite existing usage-service billing configuration
   - Fingerprint: `packages/billing/src/actions/contractLineServiceConfigurationActions.ts#upsertPlanServiceConfiguration`

   **Evidence**
   This pre-existing defect was found elsewhere by following the PR's create-versus-update upsert pattern. The client component invokes this server action with caller-controlled rates, units, minimum usage and tiers (packages/billing/src/components/billing-dashboard/contract-lines/UsageContractLineConfiguration.tsx:480-509). The action requires only billing:create (packages/billing/src/actions/contractLineServiceConfigurationActions.ts:409-417), reads whether a configuration already exists at lines 423-424, and, when it does, calls updateConfiguration with the supplied pricing, measurement mode and rate tiers at lines 458-464. Consequently, an authenticated user with billing:create but without billing:update can overwrite an existing member's billing behavior.

   **Suggested fix**
   Move classification and authorization into the write transaction under the contract-line lock. Require billing:update when the configuration exists and billing:create when it does not. Reuse this shared classifier across all configuration upsert actions, with behavioral tests for create-only and update-only users.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `cb3f78cd-a3b3-56ae-92e0-31d39c815926`: Security: 2 findings in ApiContractLineController.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3774** · merge `73e18658ad16` · review card `cc9a8cc9-9277-5c34-8ddc-61baa9f9268b`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `server/src/lib/api/controllers/ApiContractLineController.ts:494-494` (`ApiContractLineController.listContracts`)
   - Check: Contract collection discloses billing data without billing:read permission
   - Fingerprint: `server/src/lib/api/controllers/ApiContractLineController.ts#ApiContractLineController.listContracts`

   **Evidence**
   Any internal user can create an API key for themselves because createApiKey only excludes client users (server/src/lib/actions/apiKeyActions.ts:76-97). GET /api/v1/contracts authenticates that key but directly invokes listContracts (server/src/app/api/v1/contracts/route.ts:9-11). listContracts loads and returns tenant contract names, descriptions, owning clients, dates, statuses and plan counts without calling requireBillingPermission (server/src/lib/api/controllers/ApiContractLineController.ts:494-519), although the adjacent detail endpoint explicitly checks billing:read at line 607. Thus an internal user whose role is denied billing read can enumerate financial contract data through their API key. The merged PR did not introduce this collection-route omission; the investigation found it in the adjacent pre-existing endpoint while reviewing the PR's new RBAC checks.

   **Suggested fix**
   Call requireBillingPermission(context, 'read') in listContracts before querying, and add a behavioral API test proving an authenticated API-key owner without billing:read receives 403 while an authorized owner succeeds.
2. **authz** · high — `server/src/lib/api/controllers/ApiContractLineController.ts:233-233` (`ApiContractLineController.create`)
   - Check: Contract-line APIs allow billing mutations without billing permissions
   - Fingerprint: `server/src/lib/api/controllers/ApiContractLineController.ts#ApiContractLineController.create`

   **Evidence**
   The contract-line routes apply only API-key authentication (server/src/app/api/v1/contract-lines/route.ts:8-9 and server/src/app/api/v1/contract-lines/[id]/route.ts:6-8). ApiContractLineController.create performs no billing:create check before calling the service (server/src/lib/api/controllers/ApiContractLineController.ts:233-249), and ContractLineService.create inserts the contract_lines row at server/src/lib/api/services/ContractLineService.ts:459-500. The same omission exists for update/delete at controller lines 256-287 and for attaching/removing lines from contracts at lines 547-580. Consequently, any internal user can mint an API key (server/src/lib/actions/apiKeyActions.ts:76-97) and create, alter, delete, or attach billing lines despite lacking the corresponding billing permissions. The merged PR did not introduce these legacy endpoints, but it added requireBillingPermission for adjacent contract operations at controller lines 530 and 603-735, exposing the inconsistent trust boundary.

   **Suggested fix**
   Enforce billing read/create/update/delete centrally for every ApiContractLineController operation, mapping each HTTP action to the matching permission so individual routes cannot omit the check. Add behavioral API tests using an API-key owner without each permission and verify that no database mutation occurs after the 403.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `0b1ef23b-ac1f-570e-bc26-667fa0b673a5`: Security: authz in ApiContractLineController

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4137** · merge `4010ca1dd03e` · review card `6c5d0469-a8e5-55d2-b59b-9c237a6e2b8d`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/controllers/ApiContractLineController.ts:86-86` (`ApiContractLineController`)
   - Check: Contract-line API permits billing reads and mutations with any valid tenant API key
   - Fingerprint: `server/src/lib/api/controllers/ApiContractLineController.ts#ApiContractLineController`

   **Evidence**
   An attacker needs only a valid API key belonging to any user in the tenant, even one without billing permissions. API-key authentication loads the key owner's user and roles but performs no authorization (server/src/lib/api/middleware/apiMiddleware.ts:242-269), while withApiKeyRouteAuth only authenticates and invokes the handler (server/src/lib/api/middleware/withApiKeyRouteAuth.ts:11-24). The exposed routes wrap GET/POST and GET/PUT/DELETE solely with that authentication wrapper (server/src/app/api/v1/contract-lines/route.ts:8-9; server/src/app/api/v1/contract-lines/[id]/route.ts:6-8), and ApiContractLineController forwards every operation to the service without checking billing permissions (server/src/lib/api/controllers/ApiContractLineController.ts:96-141,176-193,199-230). GET returns cl.*, exposing contract pricing and billing configuration (server/src/lib/api/services/ContractLineService.ts:1925-1942). More seriously, the same restricted key can send PUT /api/v1/contract-lines/{id} with {"is_active":false}; the schema accepts is_active and billing-rate fields (server/src/lib/api/schemas/contractLineSchemas.ts:76-106,124-125), and the service writes them directly (server/src/lib/api/services/ContractLineService.ts:506-544). The billing engine requires cl.is_active and consumes these line values (packages/billing/src/lib/billing/billingEngine.ts:3599-3642), so this can suppress future billing or alter billing behavior. The merged PR did not introduce this defect; the investigation found it in the adjacent contract API surface.

   **Suggested fix**
   Enforce RBAC centrally for every ApiContractLineController operation after API-key authentication: billing:read for reads, billing:create for creation/assignment, billing:update for updates/activation/unassignment, and billing:delete for deletion. Apply the same mapping to client-contract-line, contract, template, bulk, service-configuration, and analytics aliases backed by this controller, including an explicit authorization policy for service principals. Add behavioral API tests proving restricted API-key users receive 403 and appropriately authorized users retain access.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `48655113-fbf3-51fe-9db4-d55d7ff23e1a`: Security: authz in saveDocumentTemplate

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4197** · merge `acb79ed5a883` · review card `c6524ddc-9c34-5ce5-a78c-fe985d5305ee`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/actions/documentTemplateActions.ts:109-109` (`saveDocumentTemplate`)
   - Check: Client-portal administrators can modify and activate MSP document templates
   - Fingerprint: `packages/billing/src/actions/documentTemplateActions.ts#saveDocumentTemplate`

   **Evidence**
   saveDocumentTemplate checks only billing:update at packages/billing/src/actions/documentTemplateActions.ts:102-125. The permission catalog grants the client-scoped billing:update permission to client:Admin at server/migrations/utils/permissions/catalog.cjs:91-97, and the action never rejects client principals. The resulting template is unconditionally upserted into the tenant's document_templates table at packages/billing/src/lib/document-templates/storage.ts:104-129. A client administrator can list existing templates using the similarly client-reachable billing:read action, overwrite an active custom template by ID, or create one and activate it through setDefaultDocumentTemplate, which repeats the same authorization error and can set a tenant-wide default at packages/billing/src/actions/documentTemplateActions.ts:139-208. Subsequent sales-order PDFs select that tenant default at packages/billing/src/lib/sales-order-template-ast/templateSelection.ts:29-43, allowing the client user to alter MSP-generated customer documents, including payment instructions or branding. PR 4197 did not introduce this defect; the template-engine documentation prompted its discovery elsewhere.

   **Suggested fix**
   Require an MSP principal plus a dedicated MSP-only document-template or billing-settings permission for every template list, save, default, clear, and delete action. Do not reuse billing permissions that intentionally exist in the client portal.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `f03373e5-240c-5afa-b3b0-a0bd26a4066e`: Security: authz in requireBillingPermission

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4075** · merge `ee98059053eb` · review card `2c5f58ab-01c8-58ce-a649-dab5a6ad7032`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/controllers/ApiContractLineController.ts:595-595` (`requireBillingPermission`)
   - Check: Multiple REST handlers authorize only the act-as user and ignore the service principal's roles
   - Fingerprint: `server/src/lib/api/controllers/ApiContractLineController.ts#requireBillingPermission`

   **Evidence**
   The service-principal boundary intentionally places the impersonated human in context.user and the principal in viaPrincipalUserId (ee/server/src/lib/service-principals/boundary.ts:95-123), requiring authorization to intersect both identities. Several authenticated REST handlers instead call hasPermission(context.user, ...) directly. ApiContractLineController.requireBillingPermission does so at server/src/lib/api/controllers/ApiContractLineController.ts:587-597, permitting contract updates/deletes and assignment mutations at lines 616-733 using only the impersonated human's billing permissions. The same concrete bypass exists in ApiAssetAuditController.requireAssetPermission at server/src/lib/api/controllers/ApiAssetAuditController.ts:44-56, ApiAssetCustodyController.requirePermission at server/src/lib/api/controllers/ApiAssetCustodyController.ts:77-84, ApiDocumentController.attach at server/src/lib/api/controllers/ApiDocumentController.ts:41-77, and the RMM sync/settings handlers at server/src/app/api/v1/integrations/rmm/[provider]/sync/route.ts:37-59 and server/src/app/api/v1/integrations/rmm/[provider]/device-sync/route.ts:46-63. A low-privilege principal with allow-act-as can name an active administrator and then modify billing contracts, asset audit/custody records, documents, or RMM synchronization even when the principal itself lacks the corresponding permission. The merged PR did not introduce these handlers; its promised principal/human permission intersection inspired the audit. Risk checks for every named symbol returned no accepted risks.

   **Suggested fix**
   Replace every API-layer hasPermission(context.user, ...) call with one context-aware authorization function that always intersects the effective user and via principal. Migrate the listed handlers together and add behavioral coverage where the impersonated administrator has permission but the principal does not; each operation must return 403.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
