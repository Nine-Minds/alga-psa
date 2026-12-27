# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `865ec913-d1cf-59ac-be74-b82361d7f992`: Security: authz in getAvailableServicesAndTickets

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4309** · merge `d5ee87a174e4` · review card `d3a87cf2-fe11-5a17-a1ef-5aafc6736989`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/client-portal/src/actions/client-portal-actions/appointmentRequestActions.ts:1541-1541` (`getAvailableServicesAndTickets`)
   - Check: Appointment booking leaks tickets hidden by portal visibility groups
   - Fingerprint: `packages/client-portal/src/actions/client-portal-actions/appointmentRequestActions.ts#getAvailableServicesAndTickets`

   **Evidence**
   This predates and was not introduced by the merged PR. A portal contact can be restricted to contact-scoped tickets and selected boards through getClientContactVisibilityContext (visibility.server.ts:156-280), and normal ticket access applies applyTicketVisibilityFilter (client-tickets.ts:185-205). getAvailableServicesAndTickets instead derives only the caller's client and queries every open ticket for that client, returning the latest 50 IDs, numbers, and titles without the visibility filter (appointmentRequestActions.ts:1541-1583,1609-1635). The browser calls this exported action from RequestAppointmentModal.tsx:21,199, so a restricted portal user can invoke it and enumerate tickets belonging to other contacts or hidden boards. Risk check returned no accepted or same-file entries.

   **Suggested fix**
   Resolve the caller's ContactVisibilityContext and apply the same ticket visibility query used by the client-ticket surface before returning booking candidates. Reuse a shared visible-ticket query rather than maintaining a client_id-only appointment-specific query.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `3fd0ed39-254d-51ea-bfe3-3f3868a3642a`: Security: 2 findings in account.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4309** · merge `d5ee87a174e4` · review card `d3a87cf2-fe11-5a17-a1ef-5aafc6736989`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **tenant-scoping** · high — `packages/client-portal/src/actions/account.ts:475-475` (`disableClientPortalAutopay`)
   - Check: Portal user can disable another client's autopay
   - Fingerprint: `packages/client-portal/src/actions/account.ts#disableClientPortalAutopay`

   **Evidence**
   This predates and was not introduced by the merged PR. The action derives the caller's client but does not bind the supplied billingProfileId to it: account.ts:475-481 only rejects the ID when getPermittedBillingProfileIds returns a non-null set. That helper intentionally returns null when no restriction rows exist, meaning unrestricted within the caller's client (clientBillingProfileAccess.ts:8-11,23-45); in that default state, an attacker can tamper with the server-action argument and supply another client's billing-profile UUID. The action then calls disableBillingProfileAutopay directly, whose bridge explicitly performs no authorization and disenrolls the supplied profile (autopayBridge.ts:6-10,75-79). The action is exposed to the browser through PaymentMethodsTab.tsx:12,81. Risk check returned no accepted or same-file entries.

   **Suggested fix**
   Before calling the bridge, load the billing profile using both billing_profile_id and the caller-derived clientId and reject a mismatch. Enforce the portal billing permission as well, and centralize this ownership-plus-permission gate for every autopay profile operation.
2. **authz** · high — `packages/client-portal/src/actions/account.ts:409-409` (`removePaymentMethod`)
   - Check: Portal users without billing permission can enumerate and delete saved payment methods
   - Fingerprint: `packages/client-portal/src/actions/account.ts#removePaymentMethod`

   **Evidence**
   This predates and was not introduced by the merged PR. The portal deliberately hides billing navigation unless hasPermission(user, 'billing', 'read') succeeds (clientUserActions.ts:927-955), but getPaymentMethods performs only withAuth and client derivation, returning payment-method IDs and card metadata without that permission (account.ts:364-406). removePaymentMethod likewise performs no billing permission check before deleting the caller's organization's selected method (account.ts:409-421). Both actions are imported into browser code and invoked by PaymentMethodsTab.tsx:12,37,104, so a logged-in portal user whose role lacks billing access can call getPaymentMethods and pass an enumerated ID to removePaymentMethod directly. Risk check returned no accepted or same-file entries.

   **Suggested fix**
   Require the shared hasClientBillingReadPermission gate inside both listing and mutation actions before reading or changing payment data. Keep the existing client and billing-profile ownership checks, and place the permission check in a shared billing-action boundary so every payment/autopay action uses it.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `f23ca215-c76c-5ac7-8a6e-599ae6e076a4`: Security: authz in fetchClientsForDropdown

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4299** · merge `a98bbb64f782` · review card `aec912e1-7987-551d-a247-24670a1a5937`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/reporting/src/actions/clientDropdownActions.ts:12-12` (`fetchClientsForDropdown`)
   - Check: Client-portal users can enumerate every tenant client's ID and name
   - Fingerprint: `packages/reporting/src/actions/clientDropdownActions.ts#fetchClientsForDropdown`

   **Evidence**
   The PR modified this pre-existing server action to add bundle narrowing, but left its authorization boundary incomplete. fetchClientsForDropdown requires only authentication and performs no client.read, reports.read, or internal-user check at clientDropdownActions.ts:12-21. createClientScopeContext handles bundle rules only and returns an unrestricted fast path when the tenant has no published assignment; it does not compile the default client-portal same_client rule defined at builtinProvider.ts:19-32. An authenticated portal contact can invoke the action and receive every tenant client's client_id and client_name.

   **Suggested fix**
   Require the action's intended permission and MSP/internal principal type, or run the query through the complete authorization compiler including built-in same_client rules. Do not expose this reporting dropdown to portal users merely because they are authenticated.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `668c63f2-2c18-5d0e-ab08-e838548a6168`: Security: authz in resolveReportClientScope

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4299** · merge `a98bbb64f782` · review card `aec912e1-7987-551d-a247-24670a1a5937`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/reporting/src/lib/reports/clientScope/reportClientScope.ts:61-61` (`resolveReportClientScope`)
   - Check: Reports apply client rules instead of the rules for the data being reported
   - Fingerprint: `packages/reporting/src/lib/reports/clientScope/reportClientScope.ts#resolveReportClientScope`

   **Evidence**
   The merged PR introduced this design. resolveReportClientScope always resolves resourceType client at reportClientScope.ts:54-64, then maps that one rule set onto every report table at lines 69-90. Bundle rules are resource-specific, so an open bundle can restrict ticket.read with client_portfolio while having no client.read rule; resolveClientReadScope then treats the report subject as unrestricted. A user with reports.read can call getTicketAgingReport, whose only permission gate is reports.read at helpdeskReportActions.ts:577-583, and receive out-of-scope ticket IDs, numbers, titles, and client names from lines 589-668.

   **Suggested fix**
   Plan authorization by the actual resources represented by each report root and anchor, resolving and intersecting every applicable resource read scope. Hand-written reports should declare their data resources and use the same general planner rather than deriving a global scope from client.read.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `c9c7f09f-7f5d-55d8-a560-51e5ba22693b`: Security: authz in clientOutOfScopeError

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4299** · merge `a98bbb64f782` · review card `aec912e1-7987-551d-a247-24670a1a5937`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/reporting/src/actions/report-actions/reportingActionErrors.ts:93-93` (`clientOutOfScopeError`)
   - Check: Client-portal users can query another client's billing and usage reports
   - Fingerprint: `packages/reporting/src/actions/report-actions/reportingActionErrors.ts#clientOutOfScopeError`

   **Evidence**
   The merged PR introduced clientOutOfScopeError, but it returns success for every client user at reportingActionErrors.ts:87-96, assuming callers perform their own-client validation. getHoursByServiceType.ts:42-58, getRemainingBucketUnits.ts:46-62, and getUsageDataMetrics.ts:37-53 accept a caller-controlled clientId and perform neither that validation nor a resource-permission check. They subsequently query the named client's time, contract buckets, or usage data at getHoursByServiceType.ts:63-121, getRemainingBucketUnits.ts:67-96, and getUsageDataMetrics.ts:58-78. An authenticated portal user can invoke one of these server actions with another same-tenant client UUID and receive that client's commercial data; getRecentClientInvoices.ts:46-63 demonstrates the own-client check the other callers are missing.

   **Suggested fix**
   Make the shared per-client authorization mechanism resolve and compare a portal user's client before permitting the requested client ID, failing closed when identity is unavailable. Also require the appropriate reports, billing, or time-entry read permission in each action before querying.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `7df42b74-bf57-5202-a527-124fcadb8b05`: Security: authz in getTicketAgingReport

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4298** · merge `5b6086a639d5` · review card `f88cb3b3-e2a3-5995-ad67-03e4c9afbdc7`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/reporting/src/actions/helpdeskReportActions.ts:576-576` (`getTicketAgingReport`)
   - Check: Ticket aging reports return hidden ticket titles and client names
   - Fingerprint: `packages/reporting/src/actions/helpdeskReportActions.ts#getTicketAgingReport`

   **Evidence**
   The action checks reports:read only (packages/reporting/src/actions/helpdeskReportActions.ts:576-582) and runs all ticket queries without ticket row authorization. Its oldest-ticket query selects ticket IDs, numbers, titles, and client names from the full tenant relation (lines 609-621), then returns those values directly (lines 647-668). An internal user assigned a client- or ticket-restricting bundle but retaining reports:read can therefore retrieve records the ticket list denies. PR #4298 explicitly left reports unchanged; this defect was found in that deferred path.

   **Suggested fix**
   Require ticket:read for ticket-detail report output, apply the canonical ticket read relation to every aggregate and detail query, and project detailed rows through the standard redaction mechanism.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `00eeecb2-4bbe-53d6-b7b7-ab9f66e2f999`: Security: other in acceptClientQuote

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4211** · merge `4132a5f2cd07` · review card `c9f06495-f743-5c9e-886d-298dfaad4c36`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **other** · medium — `packages/client-portal/src/actions/client-portal-actions/client-billing.ts:605-605` (`acceptClientQuote`)
   - Check: Portal acceptance is not bound to the quote content the client reviewed
   - Fingerprint: `packages/client-portal/src/actions/client-portal-actions/client-billing.ts#acceptClientQuote`

   **Evidence**
   Sent quotes remain mutable: generic quote updates accept content changes without restricting the current status (`packages/billing/src/actions/quoteActions.ts:699-740`), and item updates likewise have no draft-only check (`packages/billing/src/actions/quoteActions.ts:939-973`). The portal renders a quote but submits only its ID and selected optional-item IDs (`packages/client-portal/src/components/billing/QuoteDetailPage.tsx:261-269`). On submit, `acceptClientQuote` locks and reloads the current quote, checks only tenant/client/status, and records acceptance without comparing an expected version or content fingerprint (`packages/client-portal/src/actions/client-portal-actions/client-billing.ts:133-164,605-652`). An MSP user can therefore change prices or terms after the client loads the page but before they click Accept; the server records the newer quote as accepted and fires `onQuoteAccepted` even though the client never saw that content. The merged PR did not introduce this defect; its documented public-link fingerprint design exposed the missing equivalent protection in the existing portal path.

   **Suggested fix**
   Use a shared canonical quote-view fingerprint for every decision channel. Send the rendered fingerprint with portal acceptance, lock both the quote and its item rows, recompute the same projection inside the decision transaction, and reject with a changed/reload result unless it matches before persisting selections or acceptance.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `e3a39da9-faea-5865-8e1e-b3bfefabda20`: Security: authz in getRecentActivity

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4206** · merge `6c1f91bcf056` · review card `41054ab2-73a7-5a97-b51b-575332acea8f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/client-portal/src/actions/client-portal-actions/dashboard.ts:303-303` (`getRecentActivity`)
   - Check: Client contacts without billing permission receive invoice totals and quote activity
   - Fingerprint: `packages/client-portal/src/actions/client-portal-actions/dashboard.ts#getRecentActivity`

   **Evidence**
   `getRecentActivity` validates only that the caller is a client-portal contact associated with the requested client (`packages/client-portal/src/actions/client-portal-actions/dashboard.ts:303-337`). It then fetches every finalized invoice for that client, including invoice number, total, currency, and service period (`dashboard.ts:378-400`), fetches sent or decided quotes (`dashboard.ts:420-428`), and returns those financial details in activity descriptions (`dashboard.ts:497-518`). The canonical billing actions explicitly require the contact's role to have billing read permission before returning invoices or quotes (`packages/client-portal/src/actions/client-portal-actions/client-billing.ts:292-322,506-529`), using the role-based check in `packages/client-portal/src/actions/client-portal-actions/clientBillingPermissions.ts:18-33`. Nevertheless, the dashboard calls this action unconditionally (`packages/client-portal/src/components/dashboard/ClientDashboard.tsx:282-307`) and renders the returned activity (`ClientDashboard.tsx:587-613`). Thus a contact whose role intentionally lacks `billing:read` can open the dashboard and learn invoice numbers, totals, currencies, covered periods, and quote status. The merged PR did not introduce the bypass; its modification of this action's currency rendering prompted the authorization trace. The required risk check returned no accepted or same-file risk entry.

   **Suggested fix**
   Evaluate the shared client billing-read policy inside the dashboard transaction before issuing any invoice or quote query, and omit financial activity when authorization is absent. Apply the same capability result to related dashboard metrics and UI composition so every dashboard financial projection is governed by the canonical billing policy.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `5bdfc9c2-a1a6-5581-a742-0ff70214c30f`: Security: 3 findings in client-billing.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3801** · merge `91f474ee3590` · review card `aa524846-1d4f-5c6d-b487-939ddf853704`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (3)
1. **authz** · high — `packages/client-portal/src/actions/client-portal-actions/client-billing.ts:529-529` (`getClientQuotes`)
   - Check: Client portal exposes quotes before the MSP sends them
   - Fingerprint: `packages/client-portal/src/actions/client-portal-actions/client-billing.ts#getClientQuotes`

   **Evidence**
   An authenticated client user with billing-read permission can call getClientQuotes, which returns every client quote except drafts because the only status filter is `quote.status !== 'draft'` (packages/client-portal/src/actions/client-portal-actions/client-billing.ts:506-529). This includes `pending_approval` and `approved` quotes. The same user can then pass the disclosed ID to getClientQuoteById or downloadClientQuotePdf: getAuthorizedClientQuote excludes only drafts and templates (lines 155-162), and the PDF action uses that guard without a status restriction (lines 1270-1319). The intended publication boundary is explicit in sendQuote, where transitioning to `sent` is described as publishing the quote in the client portal (packages/billing/src/actions/quoteActions.ts:1705-1723). Thus clients can inspect pricing, terms, approval-stage content, and generate/download a PDF before the MSP has sent the quote. PR #3801 did not introduce this defect; the investigation found it in the pre-existing portal visibility rules.

   **Suggested fix**
   Create one client-quote publication policy based on the durable sent/publication state and apply it at query time in listByClient, getAuthorizedClientQuote, PDF download, and related location/detail actions. Pending-approval and approved-but-unsent quotes must be absent from lists and indistinguishable from nonexistent quotes in direct requests. Add behavioral tests covering list, detail, and PDF denial before send and access after send.
2. **secrets** · high — `packages/client-portal/src/actions/client-portal-actions/client-billing.ts:593-593` (`getClientQuoteById`)
   - Check: Quote detail returns the complete internal quote aggregate to clients
   - Fingerprint: `packages/client-portal/src/actions/client-portal-actions/client-billing.ts#getClientQuoteById`

   **Evidence**
   After authorizing a client-owned quote, getClientQuoteById returns `updatedQuote` wholesale (packages/client-portal/src/actions/client-portal-actions/client-billing.ts:576-593). Quote.getById hydrates every quote item and every activity (packages/billing/src/models/quote.ts:90-120); QuoteItem.listByQuoteId selects complete rows and preserves `cost` and `cost_currency` (packages/billing/src/models/quoteItem.ts:14-28, 118-132), while IQuote itself contains `internal_notes` and the activity collection (packages/types/src/interfaces/quote.interfaces.ts:91-137). Activities include internal approval comments and approver IDs—for example approveQuote stores the comment in both description and metadata (packages/billing/src/actions/quoteActions.ts:1531-1544). A client billing user can inspect the server-action response to recover MSP product cost/markup inputs, internal notes, audit identifiers, and internal approval discussion even though the page does not render them. PR #3801 did not introduce the broad aggregate response; it only augmented that response with preview tax data.

   **Suggested fix**
   Replace the internal IQuote return type with a dedicated client-portal quote DTO built through explicit column allowlists. Exclude internal_notes, cost/cost_currency, created_by/updated_by, and quote activities; if any activity is intentionally client-visible, map only explicitly approved event fields. Preserve the new tax preview value only on the client-safe item DTO and add a behavioral serialization test proving sensitive fields are absent.
3. **authz** · high — `packages/client-portal/src/actions/client-portal-actions/client-billing.ts:1238-1238` (`getCurrentUsage`)
   - Check: Current-usage action bypasses billing permission and exposes MSP catalog costs
   - Fingerprint: `packages/client-portal/src/actions/client-portal-actions/client-billing.ts#getCurrentUsage`

   **Evidence**
   getCurrentUsage checks only that the authenticated user belongs to a client (packages/client-portal/src/actions/client-portal-actions/client-billing.ts:1209-1223); unlike adjacent billing actions, it never calls hasBillingPermission. It then selects `service_catalog.*` and returns those rows directly (lines 1236-1251). IService confirms those rows contain MSP commercial fields including product `cost`, `cost_currency`, vendor, and manufacturer (packages/types/src/interfaces/billing.interfaces.ts:622-644). Consequently, any portal contact for the client—including one whose role lacks `billing:read`—can invoke this exported server action and retrieve current usage plus internal service/product cost data for the client's plan. PR #3801 did not introduce this defect; it was found elsewhere in the touched client-billing boundary.

   **Suggested fix**
   Fail closed with hasClientBillingReadPermission before querying usage, and return dedicated portal DTOs selected through explicit column allowlists rather than bucket_usage `*` and service_catalog `*`. Exclude cost, cost_currency, vendor, manufacturer, tenant/audit fields, and unrelated catalog metadata. Add behavioral tests showing a contact without billing-read receives a permission error and an authorized response contains no MSP-only commercial fields.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
