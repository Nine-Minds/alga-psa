# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `de4e55e2-031f-5d91-b23d-afda88a47ea2`: Security: authz in createQuoteAuthorizationKernel

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4280** · merge `b2cbeacab01d` · review card `28361a9d-a90e-5839-93e8-9d5da0b47196`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `packages/billing/src/actions/quoteActions.ts:327-327` (`createQuoteAuthorizationKernel`)
   - Check: Quote authorization failures expose out-of-portfolio and unredacted billing data
   - Fingerprint: `packages/billing/src/actions/quoteActions.ts#createQuoteAuthorizationKernel`

   **Evidence**
   This pre-existing defect was found elsewhere and was not introduced by PR #4280. createQuoteAuthorizationKernel converts every bundle-rule query exception to [] at packages/billing/src/actions/quoteActions.ts:324-330, which the provider treats as unrestricted. The finance-reviewer bundle normally restricts reads to client_portfolio and redacts internal_cost and margin at packages/authorization/src/bundles/starterBundles.ts:53-58. During an authorization-rule query fault, an authenticated billing reader can request an out-of-portfolio quote through getQuote at packages/billing/src/actions/quoteActions.ts:952-987 or listQuotes at lines 1011-1070 and receive it without those redactions. The same fail-open read decision gates update/delete/item mutations through assertQuoteReadAllowedForMutation at lines 379-397.

   **Suggested fix**
   Use the shared fail-closed bundle provider or load one immutable rule snapshot before authorization and propagate snapshot failures. For listQuotes, reuse the same successful decision for filtering and redaction; never return a row when the redaction-phase decision is denied or unavailable.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `caeea95a-2eec-56a8-a1aa-57e4a06d0570`: Security: authz in addQuoteItem

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4245** · merge `318074ff3094` · review card `249d0962-70dd-5687-ad34-3a3813214eab`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/actions/quoteActions.ts:1140-1140` (`addQuoteItem`)
   - Check: UI quote-item actions permit cross-client location IDOR and address disclosure
   - Fingerprint: `packages/billing/src/actions/quoteActions.ts#addQuoteItem`

   **Evidence**
   The merged PR did not introduce this path; it added a location/client ownership check only to the REST QuoteService while the existing UI server actions remained unchanged. The UI schema accepts arbitrary tenant location UUIDs at packages/billing/src/schemas/quoteSchemas.ts:117-120. addQuoteItem() checks billing:update and authorization to the quote but never checks that location_id belongs to the quote's client before persisting it at packages/billing/src/actions/quoteActions.ts:1116-1140; updateQuoteItem() has the same omission at lines 1144-1178. The database constraint enforces only location_id plus tenant, not client ownership, at server/migrations/20260415120000_add_location_to_quote_items.cjs:69-76. An authenticated user authorized for client A can tamper with the server-action payload and supply a known location UUID belonging to unauthorized client B. getQuoteForRendering() then resolves the accessible quote at packages/billing/src/actions/quoteActions.ts:994-1008, and fetchQuoteItemLocations() loads client B's location name and complete postal address solely by UUID at packages/billing/src/lib/adapters/quoteAdapters.ts:187-224. The risk check returned no accepted entry.

   **Suggested fix**
   Move the quote-item location invariant into a shared write boundary used by every REST, server-action, copy, and template flow: load the quote client and require each non-null location to have the same tenant and client_id before insert or update. Also scope render-time location resolution to the quote's client as defense in depth, and revalidate existing items whenever a quote's client changes.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `ec83750c-555f-5522-a130-e1e64d3c08c6`: Security: secrets in DEFINITIONS.quote

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4245** · merge `318074ff3094` · review card `249d0962-70dd-5687-ad34-3a3813214eab`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **secrets** · high — `server/src/lib/api/controllers/apiRecordProjection.ts:84-84` (`DEFINITIONS.quote`)
   - Check: Finance Reviewer redaction exposes quote-item internal costs
   - Fingerprint: `server/src/lib/api/controllers/apiRecordProjection.ts#DEFINITIONS.quote`

   **Evidence**
   This projection defect existed before the merged PR, but the PR makes cost an explicit persisted REST field at server/src/lib/api/schemas/quoteSchemas.ts:78-82. The Finance Reviewer bundle promises sensitive-field redaction and supplies internal_cost and margin at packages/authorization/src/bundles/starterBundles.ts:53-58. Quote.getById() loads complete quote_items at packages/billing/src/models/quote.ts:96-126, including IQuoteItem.cost, but the quote projection definition at server/src/lib/api/controllers/apiRecordProjection.ts:81-100 contains no alias connecting internal_cost to quote_items.cost. Recursive projection therefore retains cost at server/src/lib/api/controllers/apiRecordProjection.ts:190-207. A Finance Reviewer can GET an authorized quote and read each product's catalog cost despite the bundle's explicit internal-cost restriction. The risk check returned no accepted entry.

   **Suggested fix**
   Define canonical sensitive-field aliases for quote item cost data, mapping internal_cost to cost, quote_items.cost, and derived margin inputs, and use that registry in every quote projection. Verify behaviorally that a Finance Reviewer response omits cost and cost-derived values.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `b8cd712f-1a20-5b1f-991e-337e9b6e0e48`: Security: authz in archive

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4245** · merge `318074ff3094` · review card `249d0962-70dd-5687-ad34-3a3813214eab`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/controllers/ApiQuoteController.ts:720-720` (`archive`)
   - Check: Archive responses bypass quote field-level redactions
   - Fingerprint: `server/src/lib/api/controllers/ApiQuoteController.ts#archive`

   **Evidence**
   The merged PR introduced this endpoint. authorizeQuoteRead() computes the caller's redactedFields and projects the quote at server/src/lib/api/controllers/ApiQuoteController.ts:110-137, but archive() calls assertQuoteReadAllowed() only as a boolean guard, discards the projected record, and returns the raw QuoteService result at server/src/lib/api/controllers/ApiQuoteController.ts:714-720. Quote.update() returns the complete quotes row via returning('*') and a final unprojected SELECT at packages/billing/src/models/quote.ts:306-329. An authenticated principal with billing:update whose read bundle hides a field such as internal_notes can POST the archive command and receive that hidden field in the response. The risk check returned no accepted entry.

   **Suggested fix**
   Centralize mutation-response authorization: after every quote mutation, re-evaluate read authorization against the resulting record and serialize it through projectApiRecord using the returned redactedFields. Apply the mechanism to all quote command and CRUD responses, not only archive.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `0e4c8e9d-8c1e-5967-88f0-b8edb967b512`: Security: authz in archive

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4245** · merge `318074ff3094` · review card `249d0962-70dd-5687-ad34-3a3813214eab`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · critical — `server/src/lib/api/services/QuoteService.ts:502-502` (`archive`)
   - Check: Archived rejected quotes remain accessible through public bearer links
   - Fingerprint: `server/src/lib/api/services/QuoteService.ts#archive`

   **Evidence**
   The merged PR introduced the rejected-to-archived transition at shared/lib/quotes/quoteStatusTransitions.ts:15 and QuoteService.archive() at server/src/lib/api/services/QuoteService.ts:498-507. Quote.update() revokes public links only for cancelled or expired transitions at packages/billing/src/models/quote.ts:312-327. Consequently, QuoteAccessLinks.resolve() accepts an unrevoked archived quote and returns status ok at packages/billing/src/services/quoteAccessLinks.ts:274-297; archived is also absent from its read-only statuses. A recipient can retain the token from a rejected quote, wait for the MSP to archive it, and anonymously retrieve the archived quote or PDF: loadPublicQuoteView() rejects only templates and drafts at packages/billing/src/services/publicQuoteView.ts:141-150, while the public PDF route similarly rejects only templates and drafts at server/src/app/api/quote/[token]/pdf/route.ts:31-48. The risk check returned no accepted entry.

   **Suggested fix**
   Make external-link disposition a shared lifecycle-transition side effect. Transitioning to archived must revoke every quote access link in the same transaction, and the link resolver should independently allow-list externally viewable statuses so archived or future terminal statuses fail closed.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `2bd73714-b4de-5147-95c0-7568eae1be30`: Security: authz in createQuoteBaseSchema

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4041** · merge `630452867a50` · review card `f3fa5f4d-afff-5b52-a010-2b26939f0cb7`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/schemas/quoteSchemas.ts:49-49` (`createQuoteBaseSchema`)
   - Check: Caller-controlled quote ownership defeats the self-approval policy
   - Fingerprint: `packages/billing/src/schemas/quoteSchemas.ts#createQuoteBaseSchema`

   **Evidence**
   An approver whose own-quote approval should be denied can first call updateQuote on their quote with {created_by:null}, then submit and approve it normally. createQuoteBaseSchema exposes nullable created_by (packages/billing/src/schemas/quoteSchemas.ts:49), updateQuoteSchema inherits it at line 70, and updateQuote parses and persists it (packages/billing/src/actions/quoteActions.ts:1071-1074,1111; packages/billing/src/models/quote.ts:309-310). The database column is nullable (server/migrations/20260320100000_create_quotes_tables.cjs:43). approveQuote derives ownerUserId from created_by (quoteActions.ts:287-293,1915-1938), while isSelfApprovalBlocked denies only when ownerUserId is a string equal to the actor (packages/authorization/src/kernel/selfApproval.ts:23-24); forged null therefore makes a real self-approval appear non-self. createQuote also honors caller-supplied created_by at quoteActions.ts:1011-1014. The merged PR did not introduce this defect; the investigation found it in the shared caller-facing schema.

   **Suggested fix**
   Remove created_by and updated_by from all caller-facing quote schemas. Always stamp immutable creation provenance from the authenticated actor, and represent any legitimate ownership transfer through an explicitly authorized command.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `c040bf4b-7b8d-50ae-bd11-1db9cf9bbdc0`: Security: authz in deliverQuoteEmails

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4073** · merge `e7e1eabc5f91` · review card `07490946-72a9-5cbc-8946-473050ab751a`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `packages/billing/src/actions/quoteActions.ts:881-881` (`deliverQuoteEmails`)
   - Check: Concurrent resends can leave multiple supposedly superseded bearer links valid
   - Fingerprint: `packages/billing/src/actions/quoteActions.ts#deliverQuoteEmails`

   **Evidence**
   The merged PR introduced this defect. For each recipient, deliverQuoteEmails revokes current links and inserts a replacement in a transaction at packages/billing/src/actions/quoteActions.ts:880-889, but it takes no lock on a stable quote/recipient row. Two concurrent resend or reminder transactions can both begin their revoke statements before either replacement is visible; after waiting on any old link update, each inserts a new link, leaving both live. The schema only enforces token-hash uniqueness, not one live link per quote and normalized recipient (server/migrations/20261108000000_create_quote_access_links.cjs:47-58). A holder of the first concurrently delivered link can therefore still view and decide the quote after the later resend was expected to supersede it.

   **Suggested fix**
   Serialize replacement by a stable key before revoking and minting, such as locking the quote row or a dedicated quote-recipient authority row. Add a partial unique index over tenant, quote_id, and normalized recipient email where revoked_at is null, and retry the transaction on uniqueness conflicts so the database enforces exactly one live link.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `b7517274-4030-592e-8613-6064a2bee5ab`: Security: authz in submitInTransaction

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4073** · merge `e7e1eabc5f91` · review card `07490946-72a9-5cbc-8946-473050ab751a`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/services/quoteLinkDecisionService.ts:247-247` (`submitInTransaction`)
   - Check: Signed quote content remains mutable after acceptance
   - Fingerprint: `packages/billing/src/services/quoteLinkDecisionService.ts#submitInTransaction`

   **Evidence**
   The investigation found this in the pre-existing decision path on which the merged PR depends. submitInTransaction verifies the current public-view fingerprint at packages/billing/src/services/quoteLinkDecisionService.ts:222-250, but decideQuote persists only that hash at packages/billing/src/services/quoteDecisionService.ts:381-407, not the content that was signed. The accepted quote page subsequently reconstructs its view from current records, including live client_locations rows at packages/billing/src/services/publicQuoteView.ts:142-178. A client-portal user needs only client:update—not quote update or approval—to modify one of those rows through packages/clients/src/actions/clientLocationActions.ts:310-360. Because accepted links deliberately remain readable, the altered address then appears on the already accepted quote while the original decision and signer remain attached, allowing a user outside quote authority to change signed document content.

   **Suggested fix**
   Persist an immutable, versioned snapshot of the complete public quote projection in the decision transaction and bind the decision to that snapshot ID and hash. Serve accepted/rejected public views and signed PDFs exclusively from the snapshot; subsequent quote, item, tax, or location edits should create a new revision rather than mutate the signed representation.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `c60c8279-9b57-5356-a841-17d853e29d0d`: Security: authz in updateItem

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4237** · merge `7d63b44ba3b6` · review card `12dba9eb-12b4-57bb-80d7-fedd1f5dc970`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/services/QuoteService.ts:375-375` (`updateItem`)
   - Check: API permits modifying accepted quote lines before financial conversion
   - Fingerprint: `server/src/lib/api/services/QuoteService.ts#updateItem`

   **Evidence**
   ApiQuoteController.updateItem checks billing:update and quote read access but never verifies that the quote remains editable (server/src/lib/api/controllers/ApiQuoteController.ts:445-476). QuoteService.updateItem verifies only that the item belongs to the quote, then updates it (server/src/lib/api/services/QuoteService.ts:362-379); QuoteItem.update likewise changes financial fields and recalculates totals without checking the parent status (packages/billing/src/models/quoteItem.ts:297-390). The workflow implementation explicitly permits edits only for draft quotes (shared/workflow/runtime/actions/handlers/crm.ts:1437-1459). Conversion accepts accepted quotes and reloads their current item rows (packages/billing/src/services/quoteConversionService.ts:1066-1084), with internal-client conversion intended to preserve accepted quote tax and lines (lines 1168-1179). A billing API user can therefore change quantity, price, or taxability after customer acceptance and then convert the silently altered quote into an invoice or contract. PR #4237 did not introduce the defect; its documentation of accepted-quote conversion and line-for-line preservation exposed the violated lifecycle assumption.

   **Suggested fix**
   Enforce quote mutability in the shared quote-item mutation core: lock and load the parent quote transactionally, permit item create/update/delete/reorder only in explicitly editable states, and route intentional revisions through a state transition that invalidates prior acceptance.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `edbc6e91-ea89-53c1-a20e-b4b333e4e8c7`: Security: authz in QuoteService.send

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4234** · merge `90526c35a3fa` · review card `d6e8197e-3dd9-5f8b-a1e1-37bf9b309d68`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/services/QuoteService.ts:450-450` (`QuoteService.send`)
   - Check: Quote API can publish drafts without required approval
   - Fingerprint: `server/src/lib/api/services/QuoteService.ts#QuoteService.send`

   **Evidence**
   When quote approval is enabled, the UI send path explicitly requires the quote to be `approved` before publishing it (packages/billing/src/actions/quoteActions.ts:1705-1715). The API `POST /api/v1/quotes/{id}/send` path checks only `billing:update` and quote-read authorization (server/src/lib/api/controllers/ApiQuoteController.ts:538-552); `QuoteService.send` then changes the status directly to `sent` (server/src/lib/api/services/QuoteService.ts:450-468). The shared transition map permits `draft -> sent` (shared/lib/quotes/quoteStatusTransitions.ts:7), and neither API layer reads the tenant's approval setting or requires `quotes:approve`. Thus an API principal with billing update access but no approval authority can publish an unapproved quote to the client portal. The generic PUT endpoint supplies a second route because `updateQuoteApiSchema` accepts `status` (server/src/lib/api/schemas/quoteSchemas.ts:105-107) and `QuoteService.update` also applies `sent` directly. This is an existing API lifecycle defect found elsewhere, not introduced by the merged PR.

   **Suggested fix**
   Remove lifecycle-controlled fields such as `status` and lifecycle timestamps from generic quote-update DTOs. Route API and server-action transitions through one shared quote lifecycle command service that atomically enforces tenant approval settings, transition-specific permissions, state constraints, audit metadata, publication, and notification behavior.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `0b23f4e6-6308-51be-a3f2-01883101af0b`: Security: authz in convert

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4230** · merge `7cadd3ce71e4` · review card `41c96c81-b319-54b0-b7ad-4c3b9723dc19`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/controllers/ApiQuoteController.ts:720-720` (`convert`)
   - Check: Quote conversion bypasses create permission and record-level update restrictions
   - Fingerprint: `server/src/lib/api/controllers/ApiQuoteController.ts#convert`

   **Evidence**
   POST /api/v1/quotes/{id}/convert checks billing:update and then authorizes only a read of the quote (server/src/lib/api/controllers/ApiQuoteController.ts:720-735). It never checks billing:create, although QuoteService.convert creates a contract, invoice, or both (server/src/lib/api/services/QuoteService.ts:506-521), and the server-action equivalent explicitly requires billing:create and billing:update (packages/billing/src/actions/quoteActions.ts:2042-2059). Record-level bundle authorization is also evaluated with action:'read' in the server-action helper (packages/billing/src/actions/quoteActions.ts:335-353) and workflow helper (shared/workflow/runtime/actions/businessOperations/crm.ts:994-1017), even though bundle rules are action-specific and mutations must use their mutation action (server/src/lib/api/controllers/authorizationKernel.ts:98-120). An API-key principal with read/update but no create can therefore create downstream billing records, and a user whose read scope is broader than their update scope can convert an accepted quote outside their permitted update portfolio through the REST, server-action, or workflow path. Conversion also marks the quote converted. The merged PR did not introduce this authorization defect; it was found in the entry points feeding the conversion code touched by the PR.

   **Suggested fix**
   Introduce one shared quote-conversion authorizer used by REST, server actions, and workflows. It should require billing:read, billing:create, and billing:update, reject client principals, and evaluate the target quote against action:'update' bundle rules before invoking any conversion service; preview should remain read-authorized.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `7de9beb4-67d9-569f-9491-f2e2947385f8`: Security: authz in updateQuoteItem

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4060** · merge `efaa44962c7e` · review card `92bce213-598a-5876-8c65-20589ae7a96d`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/actions/quoteActions.ts:939-939` (`updateQuoteItem`)
   - Check: Client portal administrators can rewrite issued quote prices before accepting them
   - Fingerprint: `packages/billing/src/actions/quoteActions.ts#updateQuoteItem`

   **Evidence**
   Client Admin receives the client-side billing:update permission by default (server/migrations/utils/permissions/catalog.cjs:102). updateQuoteItem checks only that permission and read access to the quote (packages/billing/src/actions/quoteActions.ts:939-973); same-client portal users intentionally pass that read check (packages/authorization/src/kernel/providers/builtinProvider.ts:18-30,159-173). Its schema permits unit_price, discount, and tax changes (packages/billing/src/schemas/quoteSchemas.ts:86-118,146-148), and QuoteItem.update writes them and recalculates totals without checking quote status (packages/billing/src/models/quoteItem.ts:276-376). A Client Admin can obtain a sent quote's item IDs through the portal, invoke updateQuoteItem(itemId, {unit_price: 0}), and then accept the now-zero-value quote through acceptClientQuote (packages/client-portal/src/actions/client-portal-actions/client-billing.ts:611-660). The merged PR did not introduce this; the investigation found it elsewhere in the quote path.

   **Suggested fix**
   Make MSP quote-authoring actions reject client principals and authorize mutations with an explicit internal quote-update capability rather than client billing:update plus read authorization. Apply the boundary consistently to updateQuote, addQuoteItem, updateQuoteItem, removeQuoteItem, and reorderQuoteItems; preserve the narrowly scoped portal optional-selection action. Add behavioral tests proving a Client Admin cannot mutate sent or draft quote content.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `c68c8c7b-3b87-54fc-939e-a0fdb02a90c5`: Security: authz in update

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4220** · merge `f2cb411ba027` · review card `9ed097a1-17f0-5a07-ba53-4b4af55c5f02`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/services/QuoteService.ts:265-265` (`update`)
   - Check: Billing-only quote update can mutate protected opportunities through an unchecked link
   - Fingerprint: `server/src/lib/api/services/QuoteService.ts#update`

   **Evidence**
   `opportunity_id` is accepted by the generic quote update schema (`server/src/lib/api/schemas/quoteSchemas.ts:87,103`), and `QuoteService.update` passes it directly to `Quote.update` without checking `opportunities:update`, confirming that the opportunity exists, or verifying that it belongs to the quote's client (`server/src/lib/api/services/QuoteService.ts:265-280`). The sanctioned link endpoint requires `opportunities:update` (`server/src/lib/api/controllers/ApiOpportunityController.ts:340-349`) and verifies opportunity existence and same-client ownership (`server/src/lib/api/services/OpportunityService.ts:619-639`). A Finance API-key user, who receives billing permissions but no opportunity permissions by default (`server/migrations/utils/permissions/catalog.cjs:94-100,215-218`), can obtain an opportunity UUID from quote results and PUT that UUID onto an accepted quote from another client. Because the service invokes `onQuoteAccepted` whenever the resulting quote is accepted, even when status was not changed (`server/src/lib/api/services/QuoteService.ts:274-280`), the hook records evidence, can advance the target opportunity's stage, overwrites its monetary values/currency and value lock, and updates its activity timestamp (`packages/opportunities/src/lib/quoteLifecycleHooks.ts:75-96,113-125`; `packages/opportunities/src/lib/stageEngine.ts:69-82`). The merged PR did not introduce this defect; its decision to leave the relationship logical on Citus exposed the missing application-level association boundary.

   **Suggested fix**
   Remove `opportunity_id` from generic quote mutation data and expose a shared link/unlink command used by every API and server-action surface. That command should require `opportunities:update`, lock and load both records in the tenant, enforce equal client IDs, correctly unwind evidence and values from any previous link, then apply the new link and lifecycle effects atomically.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `e48bf14a-ea0a-5466-a04b-d7450ab3e36e`: Security: authz in send

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4211** · merge `4132a5f2cd07` · review card `c9f06495-f743-5c9e-886d-298dfaad4c36`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/services/QuoteService.ts:450-450` (`send`)
   - Check: REST send endpoint publishes draft quotes despite mandatory approval
   - Fingerprint: `server/src/lib/api/services/QuoteService.ts#send`

   **Evidence**
   `POST /api/v1/quotes/[id]/send` delegates to `ApiQuoteController.send` (`server/src/app/api/v1/quotes/[id]/send/route.ts:1-13`), which requires only `billing:update` (`server/src/lib/api/controllers/ApiQuoteController.ts:538-552`). `QuoteService.send` loads the quote and transitions it directly to `sent` without loading or checking the tenant's approval setting (`server/src/lib/api/services/QuoteService.ts:450-468`). Because the status machine always permits `draft -> sent` (`shared/lib/quotes/quoteStatusTransitions.ts:7`), an authenticated Finance/API principal with `billing:update` but without `quotes:approve` can publish an unapproved draft and fire `onQuoteSent`. The corresponding UI action correctly rejects this when `approvalRequired` is enabled (`packages/billing/src/actions/quoteActions.ts:1705-1713`), demonstrating the missing REST invariant. The merged documentation PR did not introduce this defect; it was found elsewhere during the investigation.

   **Suggested fix**
   Make REST and UI sending call the same centralized send/transition command. Inside the transaction, lock and reload the quote, load the tenant approval setting, require `approved` when approval is mandatory, validate the allowed source state, then perform the transition and event emission.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `65026cea-6800-5d0a-b242-d4ecc8c49b9f`: Security: authz in updateQuote

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4211** · merge `4132a5f2cd07` · review card `c9f06495-f743-5c9e-886d-298dfaad4c36`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/actions/quoteActions.ts:699-699` (`updateQuote`)
   - Check: Generic quote updates bypass approval permission and self-approval controls
   - Fingerprint: `packages/billing/src/actions/quoteActions.ts#updateQuote`

   **Evidence**
   The default MSP Finance role receives `billing:update` but only MSP Admin receives `quotes:approve` (`server/migrations/utils/permissions/catalog.cjs:91-97,238`). Nevertheless, the client-exposed `updateQuote` server action checks only `billing:update` and record-read access, then accepts a caller-provided status (`packages/billing/src/actions/quoteActions.ts:699-740`). Its schema permits `approved` and caller-controlled `updated_by` (`packages/billing/src/schemas/quoteSchemas.ts:70-84`), and the lifecycle map permits `pending_approval -> approved` (`shared/lib/quotes/quoteStatusTransitions.ts:7-9`). A Finance user can therefore invoke `updateQuote(quoteId, {status:'approved'})` directly, bypassing the dedicated action's `quotes:approve` and self-approval checks at `packages/billing/src/actions/quoteActions.ts:1475-1527`; supplying another user's UUID as `updated_by` also falsifies the generic transition activity's actor. The merged documentation PR did not introduce this defect; the investigation found it in the existing quote lifecycle.

   **Suggested fix**
   Remove status, lifecycle timestamps, conversion IDs, and audit actor fields from generic quote-update inputs. Route every state transition through one centralized quote-transition service that owns actor attribution and applies transition-specific permission, self-approval, workflow-setting, evidence, and state checks for both server actions and REST callers.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `7743b9d7-5728-5f3b-9c46-870e391e42f2`: Security: authz in update

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4023** · merge `1688b9a2a13a` · review card `d85d1b21-05a3-58dd-83e2-11020a906f2f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/controllers/ApiQuoteController.ts:338-338` (`update`)
   - Check: Quote mutations ignore billing update and delete bundle scopes
   - Fingerprint: `server/src/lib/api/controllers/ApiQuoteController.ts#update`

   **Evidence**
   PUT /api/v1/quotes/{id} reaches ApiQuoteController.update at server/src/app/api/v1/quotes/[id]/route.ts:18-22. The handler checks coarse billing:update permission but then calls assertQuoteReadAllowed before QuoteService.update (server/src/lib/api/controllers/ApiQuoteController.ts:338-359). That assertion always evaluates resource billing with action read (server/src/lib/api/controllers/ApiQuoteController.ts:108-127), so a published billing:update bundle rule excluding the target quote is never consulted. An API-key user with coarse billing:update, readable access to the quote, and a narrower update bundle can therefore modify the excluded quote. Delete and the quote-item/lifecycle mutation handlers repeat the same pattern. The merged PR did not introduce this defect; it identified the analogous quote pattern.

   **Suggested fix**
   Replace the read-only mutation guard with a shared quote action guard that evaluates read plus the actual billing action, and use it consistently for update, delete, item mutations, lifecycle transitions, revisions, and conversions.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
