# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `af48a1b5-af08-5b19-8531-9fd575de2ef7`: Security: tenant-scoping in updateUsageRecord

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4181** · merge `507cf4ba7f33` · review card `f4a07978-0569-59fe-bac3-b7bca393157f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **tenant-scoping** · high — `packages/billing/src/actions/usageActions.ts:346-346` (`updateUsageRecord`)
   - Check: Client Admin can rewrite another client's usage records and billable quantity
   - Fingerprint: `packages/billing/src/actions/usageActions.ts#updateUsageRecord`

   **Evidence**
   Client Admin has billing:read and billing:update. getUsageRecords returns usage_tracking.* for the entire tenant when no filter is supplied at packages/billing/src/actions/usageActions.ts:587-620, disclosing victim usage IDs, client IDs, service IDs, and contract-line IDs. updateUsageRecord then checks only billing:update at :346-349, loads any tenant usage_id at :353-358, and writes attacker-supplied client, service, quantity, date, and attribution fields at :426-443 without client ownership validation. It also reverses and reapplies bucket consumption beginning at :451. The billing engine consumes matching uninvoiced usage rows when calculating charges at packages/billing/src/lib/billing/billingEngine.ts:6506-6558. The actions are browser-exposed at packages/billing/src/components/billing-dashboard/UsageTracking.tsx:1,24. Thus a client Admin can inflate another client's usage charges or consume their bucket entitlement. The PR did not introduce this defect; the investigation found it elsewhere.

   **Suggested fix**
   Require an MSP principal for the MSP usage dashboard actions. If client-originated usage editing is intentional, enforce user.clientId against both the existing and resulting record, validate the selected contract line and service belong to that client, and apply the same scope to listing, creation, update, and deletion.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `edba2ebe-3150-575f-9aec-ae67904a9b84`: Security: authz in authorizeMembershipWrite

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4006** · merge `0dc0730dcd31` · review card `3e48a18c-ad60-5e9a-b21e-2f90185cb80e`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `packages/billing/src/lib/billing/contractLineMembership.ts:411-411` (`authorizeMembershipWrite`)
   - Check: Unlocked removal can race authorization and let an update-only user recreate a template membership
   - Fingerprint: `packages/billing/src/lib/billing/contractLineMembership.ts#authorizeMembershipWrite`

   **Evidence**
   The merged PR introduced reachability by removing addServiceToContractLine's billing:create pre-check and relying solely on this helper (packages/billing/src/actions/contractLineServiceActions.ts:275-307). authorizeMembershipWrite locks only the parent line, observes the membership/configuration, and grants billing:update when both exist (packages/billing/src/lib/billing/contractLineMembership.ts:411-450). The delete-authorized removal path does not acquire that parent lock (lines 329-360 and 501-512). An attacker with billing:update and billing:delete but no billing:create can issue concurrent add and remove actions against an existing configured template member: add first classifies the operation as an update; removal then deletes both child rows; addServiceToTemplateLine subsequently re-reads the now-absent rows and inserts new membership and configuration rows with attacker-controlled values at lines 130-180. The race requires concurrent requests, hence medium severity, but the post-authorization path performs several queries and has no shared lock preventing removal.

   **Suggested fix**
   Route every membership mutation, including removals and REST mutations, through one transaction primitive that acquires the same parent-line lock before inspecting or changing child rows. Add a behavioral concurrency test covering add-versus-remove for both template and live lines.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `723866ba-93b3-5636-b94e-330b50ab3fd4`: Security: 6 findings in billingHelpers.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4230** · merge `7cadd3ce71e4` · review card `41c96c81-b319-54b0-b7ad-4c3b9723dc19`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (6)
1. **authz** · high — `packages/clients/src/lib/billingHelpers.ts:472-472` (`updateClientTaxSettingsAsync`)
   - Check: Client readers can change another client's tax delegation and reverse-charge state
   - Fingerprint: `packages/clients/src/lib/billingHelpers.ts#updateClientTaxSettingsAsync`

   **Evidence**
   The client details screen renders TaxSettingsForm without a billing permission gate (packages/clients/src/components/clients/ClientDetails.tsx:1538), and its Save handler calls updateClientTaxSettingsAsync (packages/clients/src/components/clients/TaxSettingsForm.tsx:170). That server action discards _user and performs no permission or record-scope check (packages/clients/src/lib/billingHelpers.ts:472), then the shared writer updates the caller-selected client's is_reverse_charge_applicable and tax_source_override (shared/billingClients/taxSettings.ts:17). Thus an internal user allowed to read a client but lacking billing:update can set reverse charge or external tax delegation. Reverse charge makes TaxService return zero tax (packages/billing/src/services/taxService.ts:260), while the merged conversion now trusts tax_source_override (packages/billing/src/services/quoteConversionService.ts:1174) and zeroes converted invoice tax for external delegation (packages/billing/src/services/quoteConversionService.ts:1227). The canonical action requires billing:update at packages/billing/src/actions/taxSettingsActions.ts:138. The merged PR did not introduce the missing authorization; the investigation found it elsewhere, and the PR made the tampered setting authoritative during quote conversion.

   **Suggested fix**
   Remove the duplicate clients-package mutation and route the form through the canonical authorized tax-settings action. Centralize client tax-setting mutation behind one function that enforces billing:update plus action-aware access to the target client before writing.
2. **authz** · high — `packages/clients/src/lib/billingHelpers.ts:497-497` (`updateClientTaxExemptStatusAsync`)
   - Check: Client readers can mark arbitrary same-tenant clients tax exempt
   - Fingerprint: `packages/clients/src/lib/billingHelpers.ts#updateClientTaxExemptStatusAsync`

   **Evidence**
   TaxSettingsForm submits exemption changes directly at packages/clients/src/components/clients/TaxSettingsForm.tsx:157. updateClientTaxExemptStatusAsync ignores the authenticated user and accepts a caller-selected clientId without any client:update or record authorization (packages/clients/src/lib/billingHelpers.ts:497). Its shared writer directly changes clients.is_tax_exempt and the certificate at shared/billingClients/taxSettings.ts:68. TaxService treats that flag as authoritative and returns zero tax at packages/billing/src/services/taxService.ts:243-257, so a client reader can suppress tax on later quotes and invoices for another client. The canonical audited implementation requires client:update at packages/billing/src/actions/taxSettingsActions.ts:633-676. The merged PR did not introduce this defect; the investigation found it elsewhere.

   **Suggested fix**
   Use the canonical updateClientTaxExemptStatus action from the clients UI, or move its client:update check, target-client authorization, and audit logging into a single shared mutation used by every caller.
3. **authz** · high — `packages/clients/src/lib/billingHelpers.ts:272-272` (`addTaxRateAsync`)
   - Check: Client readers can create tenant-wide tax rates
   - Fingerprint: `packages/clients/src/lib/billingHelpers.ts#addTaxRateAsync`

   **Evidence**
   The client billing screen exposes a Create New Rate control without a billing-create gate (packages/clients/src/components/clients/ClientTaxRates.tsx:208), and TaxRateCreateForm invokes addTaxRateAsync at packages/clients/src/components/clients/TaxRateCreateForm.tsx:152. The action ignores _user and performs no authorization (packages/clients/src/lib/billingHelpers.ts:272), while the shared writer inserts the supplied rate into the tenant-wide tax_rates table (shared/billingClients/taxRates.ts:59-79). An internal user with client:read but without billing:create can therefore insert an arbitrary rate in any non-overlapping date interval; TaxService selects such active rates and uses their combined percentage when calculating invoice tax (packages/billing/src/services/taxService.ts:273-323). The canonical action requires billing:create and performs additional validation at packages/billing/src/actions/taxRateActions.ts:182-220. The merged PR did not introduce this defect; the investigation found it while following the tax-configuration trust boundary.

   **Suggested fix**
   Replace addTaxRateAsync with the canonical authorized addTaxRate action. Keep permission enforcement and tax-rate validation in one server-side mutation rather than exposing the raw shared database writer through UI helpers.
4. **authz** · high — `packages/clients/src/lib/billingHelpers.ts:190-190` (`updateClientBillingScheduleAsync`)
   - Check: Client readers can rewrite another client's billing cadence and service-period ledger
   - Fingerprint: `packages/clients/src/lib/billingHelpers.ts#updateClientBillingScheduleAsync`

   **Evidence**
   BillingConfiguration always mounts ClientBillingSchedule (packages/clients/src/components/clients/BillingConfiguration.tsx:265), whose save path sends a caller-controlled clientId, cycle, anchor, and history start date to updateClientBillingScheduleAsync (packages/clients/src/components/clients/ClientBillingSchedule.tsx:344). That action ignores _user and calls applyClientCadenceChange without checking billing:update or target-client scope (packages/clients/src/lib/billingHelpers.ts:190). The shared operation rewrites the client cadence scalar, anchor, billing-cycle windows, and recurring_service_periods ledger (shared/billingClients/applyClientCadenceChange.ts:18-59), changing which work becomes invoiceable and when. The canonical action requires billing:update at packages/billing/src/actions/billingScheduleActions.ts:105-118. The merged PR did not introduce this defect; the investigation found it elsewhere in the same client billing boundary.

   **Suggested fix**
   Route the component through the canonical updateClientBillingSchedule action, and centralize billing:update plus action-aware target-client authorization in the cadence mutation entry point.
5. **authz** · high — `packages/clients/src/lib/billingHelpers.ts:177-177` (`createNextBillingCycleAsync`)
   - Check: Client readers can create successive billing cycles without permission or eligibility checks
   - Fingerprint: `packages/clients/src/lib/billingHelpers.ts#createNextBillingCycleAsync`

   **Evidence**
   ClientBillingSchedule calls createNextBillingCycleAsync directly at packages/clients/src/components/clients/ClientBillingSchedule.tsx:364. The action ignores _user, checks neither billing:create nor client scope, and invokes the low-level cycle writer (packages/clients/src/lib/billingHelpers.ts:177). For an existing cycle, that writer advances from the last period end and creates the next period (shared/billingClients/createBillingCycles.ts:289-301), allowing repeated calls to manufacture future cycles. The canonical action requires billing:create and calls canCreateNextBillingCycle before writing (packages/billing/src/actions/billingCycleActions.ts:255-287); the helper bypasses both controls. The merged PR did not introduce this defect; the investigation found it elsewhere.

   **Suggested fix**
   Delete this direct wrapper and use the canonical createNextBillingCycle action so billing:create, target-client authorization, and the can-create eligibility decision cannot be bypassed.
6. **authz** · high — `packages/clients/src/lib/billingHelpers.ts:424-424` (`setClientTemplateAsync`)
   - Check: Client readers can change the template used for another client's invoices
   - Fingerprint: `packages/clients/src/lib/billingHelpers.ts#setClientTemplateAsync`

   **Evidence**
   BillingConfiguration calls setClientTemplateAsync when its general form is saved (packages/clients/src/components/clients/BillingConfiguration.tsx:137). The server action ignores _user and updates the selected client's invoice_template_id without a billing:update or record-scope check (packages/clients/src/lib/billingHelpers.ts:424; shared/billingClients/invoiceTemplates.ts:65-77). PDF generation subsequently treats that client field as authoritative when choosing the invoice template (packages/billing/src/services/pdfGenerationService.ts:936-944). Consequently, a user who may read a client but cannot modify billing configuration can change the presentation used for future customer invoices. The canonical action requires billing:update at packages/billing/src/actions/invoiceTemplates.ts:238-255. The merged PR did not introduce this defect; the investigation found it elsewhere.

   **Suggested fix**
   Use the canonical setClientTemplate action from the component and consolidate template assignment behind a mutation that enforces billing:update and action-aware access to the target client.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `832e119d-d833-599d-8eb7-63887dcc7931`: Security: tenant-scoping in loadChargeComputeTaxContext

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3853** · merge `3b1e9d437f3b` · review card `a72a6267-5210-5e44-9d1c-9403316bb9c5`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **tenant-scoping** · high — `packages/billing/src/lib/billing/billingEngine.ts:1059-1059` (`loadChargeComputeTaxContext`)
   - Check: Ticket editors can apply another client's tax identity to billable time
   - Fingerprint: `packages/billing/src/lib/billing/billingEngine.ts#loadChargeComputeTaxContext`

   **Evidence**
   An internal user with client:read can obtain another same-tenant client's profile ID through getClientBillingProfiles (packages/tickets/src/actions/clientLookupActions.ts:113-123). The client-exposed updateTicketWithCache server action requires only ticket:update (packages/tickets/src/actions/optimizedTicketActions.ts:3282-3310); ticketUpdateSchema accepts billing_profile_id (packages/tickets/src/schemas/ticket.schema.ts:48,83), and updateTicketInTransaction writes the validated object without checking that the profile belongs to the ticket's client (packages/tickets/src/actions/optimizedTicketActions.ts:2652,2882-2885). This differs from the primary updateTicket path, which performs that ownership check (packages/tickets/src/actions/ticketActions.ts:1388-1402), while the database FK checks only tenant and profile ID (server/migrations/20260816010000_add_billing_profile_assignment_columns.cjs:173-178). PR #3853 newly consumes this attacker-controlled value as the work-item profile (packages/billing/src/lib/billing/billingEngine.ts:6107-6114), then loadChargeComputeTaxContext loads client_billing_profiles solely by profile ID, without client_id (packages/billing/src/lib/billing/billingEngine.ts:1059-1062), and maps the foreign profile's is_tax_exempt value into the charge context (packages/billing/src/lib/billing/billingEngine.ts:1103-1109). computeTimeBasedCharges selects that profile and suppresses or enables tax according to its exemption (packages/billing/src/lib/billing/compute/computeTimeBasedCharges.ts:409-420), recording the foreign profile on the charge (lines 534-535). The merged PR's integration test explicitly establishes that a ticket carrying another client's profile is still billed and routed onto the current client's default invoice (server/src/test/integration/billing/contractBillingTrace.integration.test.ts:538-565). Consequently, a ticket editor without billing:update can make Client A's taxable labor inherit Client B's explicit exemption, or negate Client A's exemption using a foreign explicitly non-exempt profile. The unsafe write was found elsewhere rather than introduced by the PR; the PR introduced the downstream tax consumption that makes it financially exploitable.

   **Suggested fix**
   Enforce profile ownership as a shared invariant at both persistence and consumption boundaries. Add a composite database relationship from work items to client_billing_profiles using tenant, client_id, and billing_profile_id; have every ticket/project mutation use one shared validator that requires an active profile owned by the effective client and revalidates or clears the profile when client_id changes. In loadChargeComputeTaxContext, constrain profileRows by input.client.client_id, exclude unowned IDs from tax-setting provisioning, and reject any resolved work-item profile absent from the client's validated profile set rather than applying its tax identity.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `843b6377-c382-5f85-9804-046cc4023cf0`: Security: authz in updateTaxRate

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3787** · merge `62b5b80f16fa` · review card `727dd533-e323-59cb-a0cf-427bd1059b50`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/actions/taxRateActions.ts:241-241` (`updateTaxRate`)
   - Check: Client-portal administrators can change tenant-wide tax rates
   - Fingerprint: `packages/billing/src/actions/taxRateActions.ts#updateTaxRate`

   **Evidence**
   Client administrators receive billing:update, while client administrators and finance users receive billing:read (server/migrations/utils/permissions/catalog.cjs:95-97). getTaxRates uses billing:read to return every tenant tax-rate row (packages/billing/src/actions/taxRateActions.ts:159-170). updateTaxRate then relies only on billing:update (lines 234-243), accepts a supplied tax-rate ID, and spreads caller-controlled fields such as tax_percentage, region, dates, and active state into the tenant-wide row (lines 245-319). These rates are subsequently consumed when invoice tax is calculated and distributed (packages/billing/src/services/invoiceService.ts:2452-2474). A client-portal administrator can enumerate rate IDs and change the percentage used for other customers' invoices throughout the tenant. The product-access guard does not restrict the principal type; it only verifies that the tenant is a PSA tenant (shared/services/productAccessGuard.ts:19-25). This defect was found elsewhere and was not introduced by the merged PR.

   **Suggested fix**
   Protect tax-rate mutations with a dedicated MSP-only tax-configuration permission and an explicit MSP-principal check. Apply the same authorization boundary to create, update, and delete tax-rate actions.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `26a05fc9-a694-5bd5-9c0a-bc529aa7d8a3`: Security: authz in updateTenantTaxSettings

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3787** · merge `62b5b80f16fa` · review card `727dd533-e323-59cb-a0cf-427bd1059b50`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/actions/taxSettingsActions.ts:1044-1044` (`updateTenantTaxSettings`)
   - Check: Client-portal administrators can redirect tenant-wide tax calculation to external delegation
   - Fingerprint: `packages/billing/src/actions/taxSettingsActions.ts#updateTenantTaxSettings`

   **Evidence**
   updateTenantTaxSettings is an exported server action that checks only billing:update (packages/billing/src/actions/taxSettingsActions.ts:1035-1046), a permission granted to client administrators by default (server/migrations/utils/permissions/catalog.cjs:96-97). It writes default_tax_source and allow_external_tax_override directly to the tenant_settings row (packages/billing/src/actions/taxSettingsActions.ts:1052-1072). Clients without an override inherit this tenant default (packages/billing/src/actions/taxSourceActions.ts:75-78); selecting external makes their new invoices start as pending_external (lines 94-108). Pending-external calculation zeroes every charge's tax (packages/billing/src/services/invoiceService.ts:2261-2279), and finalization is blocked until external tax is imported (packages/billing/src/actions/taxSourceActions.ts:158-165). A client administrator can therefore disrupt tax calculation and invoice finalization for other customers whose invoices inherit the tenant default. This defect was found elsewhere and was not introduced by the merged PR.

   **Suggested fix**
   Require a dedicated MSP-only tax-settings permission and explicit MSP-principal validation for tenant tax-source changes. Client-facing billing permissions must not authorize writes to tenant_settings.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
