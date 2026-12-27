# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `3fc58699-37b4-5be5-9a08-fe1a5a2ec401`: Security: authz in CO_MANAGED_PROJECT_COLUMNS

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4040** · merge `afc3ef484b44` · review card `0bcfd420-0390-5dd2-8c2c-18f1fc38ec27`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/co-managed/src/projectFieldMask.ts:49-49` (`CO_MANAGED_PROJECT_COLUMNS`)
   - Check: Joined project values bypass table-qualified redactions
   - Fingerprint: `packages/co-managed/src/projectFieldMask.ts#CO_MANAGED_PROJECT_COLUMNS`

   **Evidence**
   `coManagedColumnHidden` checks a logical column, `values.<column>`, `<base-table>.<column>`, and manually supplied aliases (`packages/co-managed/src/projectFieldMask.ts:39-42`). The `client_name` descriptor reuses organization aliases but omits its actual joined source, `clients.client_name` (`packages/co-managed/src/projectFieldMask.ts:48-55`). Consequently a project/read decision containing `clients.client_name` leaves the value visible: the masked project loader selects `clients.client_name` into the response (`packages/projects/src/models/project.ts:201-229`), while Smart Search selects `c.client_name` and places it in the model candidate (`ee/server/src/services/smartSearch/entities/project.ts:146-181,93-101`). The same descriptor also omits qualified joined sources such as `contacts.full_name` and `statuses.name`. The merged PR did not introduce this; this is a pre-existing omission in another canonical alias set.

   **Suggested fix**
   Model projected fields as canonical dependency descriptors listing every concrete source column, rather than attaching ad hoc aliases to output names. Generate both SQL masking and matcher aliases from those descriptors, including `clients.client_name`, `contacts.full_name`, and status-table sources, with behavioral coverage at the list and Smart Search boundaries.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `ccc5393b-c03e-587d-b415-40ed26f05752`: Security: authz in getCoManagedSharedProjectScreen

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4064** · merge `5bd738de2d07` · review card `acd0d352-bb94-527c-9b75-28466ef067d7`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/co-managed/src/projectScreenRead.ts:122-122` (`getCoManagedSharedProjectScreen`)
   - Check: Shared project screen returns task and phase data explicitly hidden by customer redaction policy
   - Fingerprint: `packages/co-managed/src/projectScreenRead.ts#getCoManagedSharedProjectScreen`

   **Evidence**
   A customer can add arbitrary field names such as `phase_id`, `project_tasks.phase_id`, `wbs_code`, `project_phases`, or timestamp columns to relationship `redacted_fields`; `replaceCoManagedRedactedFields` explicitly accepts this free-form list at packages/co-managed/src/policy.ts:315-320. Admission merges those relationship redactions into `context.redactedFields` at packages/co-managed/src/sharedWork.ts:183. An authenticated MSP technician can invoke `getCoManagedSharedProjectScreenAction` (server/src/lib/actions/coManagedProjectTaskActions.ts:67-73). Although `coManagedHiddenTaskFields` recognizes `phase_id` as hidden at packages/co-managed/src/projectScreenRead.ts:43-56, the reader unconditionally returns phase IDs, WBS codes and ordering keys at lines 87-91, then returns each task's phase ID, WBS code, ordering key, creation timestamp and update timestamp at lines 122-136. Consequently, an MSP user can inspect the server-action response and recover customer data that the customer's live policy expressly denies; redacting the whole `project_phases` resource also leaves phase rows and their metadata present. The merged PR introduced this defect by adding `projectScreenRead.ts`. The required risk check returned no accepted or same-file risk entries for this fingerprint.

   **Suggested fix**
   Project every returned project, phase, status and task field through the effective redaction policy before serialization. Reuse the existing `coManagedProjectFamilyMask`, `coManagedColumnHidden`, and `coManagedHiddenColumns` mechanisms rather than maintaining a partial field list; drop rows when a resource or required identifier is hidden, and null or omit every other hidden value. Add behavioral coverage that invokes the screen reader with relationship redactions for identifiers, whole resources, WBS/order fields and timestamps and verifies none appear in the returned payload.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `c2840b1c-d843-5386-9506-504c45043f05`: Security: authz in assignCoManagedProjectTask

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4079** · merge `3ed9466716bc` · review card `cfb59c6c-8b51-525c-bd01-e6d4096e83b1`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/co-managed/src/projectTaskAssignments.ts:86-86` (`assignCoManagedProjectTask`)
   - Check: Assignment receipts disclose assignee names hidden by the effective policy
   - Fingerprint: `packages/co-managed/src/projectTaskAssignments.ts#assignCoManagedProjectTask`

   **Evidence**
   The update boundary supplies the actor's effective redactions at packages/co-managed/src/projectTaskAssignments.ts:37-41, but the callback passes them into coManagedAssigneeOption in the wrong direction: sharedWorkAssignees.ts:35-38 tests the candidate's home redactions, not whether the acting technician may read the assignee name. The selected user/team name is therefore returned unmasked in new receipts at projectTaskAssignments.ts:86 and :95, while replays return the stored receipt at :60-61. The authenticated action forwards the receipt unchanged at server/src/lib/actions/coManagedProjectTaskActions.ts:102-108. A technician whose relationship or home policy redacts assignee_name, users, or teams can submit a known eligible coworker/team UUID and recover its display name. PR #4079 did not introduce this defect; the investigation found it in the adjacent assignment path.

   **Suggested fix**
   Project both fresh and replayed receipts through the canonical assignee-name masker, making assigneeName nullable or omitting it entirely. Keep candidate eligibility separate from the acting user's response-field projection.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `75ddc34e-c348-533e-a338-9837ae1e0b01`: Security: authz in authorizeRequesterProject

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4055** · merge `e23802c60892` · review card `83dddd6b-68d8-589f-8b35-4e2898385754`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/co-managed/src/requesterTaskAccess.ts:55-55` (`authorizeRequesterProject`)
   - Check: Requester conversation actions bypass contact-scoped project and task visibility
   - Fingerprint: `packages/co-managed/src/requesterTaskAccess.ts#authorizeRequesterProject`

   **Evidence**
   The merged PR introduced the exploitable requester-conversation endpoints. `authorizeRequesterProject` authorizes a project using only `project_id`, the contact's `client_id`, inactivity, and `show_tasks` (`packages/co-managed/src/requesterTaskAccess.ts:42-58`). This omits the canonical contact/visibility-group restriction applied by `applyProjectVisibilityFilter` in `packages/client-portal/src/actions/client-portal-actions/client-project-details.ts:60-72`. `listRequesterSharedTaskIds` then returns every task in the project without the portal's visible-status filter (`requesterTaskAccess.ts:62-70`), and co-managed workspaces classify every supplied task as shared (`packages/co-managed/src/requesterSharedWork.ts:16-24`). A same-client contact whose effective project scope is `contact` can use a copied hidden project ID to call `getRequesterSharedTaskIdsAction`, enumerate its tasks, read an unclaimed staff-started requester thread, or invoke `createRequesterTaskCommentAction` to create a thread on a project the ordinary portal correctly hides from them.

   **Suggested fix**
   Build one canonical requester-visible-task relation inside the transaction: resolve the authenticated contact's portal visibility context, apply `applyProjectVisibilityFilter` to the project, and apply the same visible project-status-mapping predicate used by `getClientProjectTasks`. Use that relation for both batch task-ID listing and single-task read/write admission before taking the required locks.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `01965b7c-83c3-55a2-995b-ac47a3e022f7`: Security: authz in loadCoManagedHomeFacts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4077** · merge `9c3f8579b8e4` · review card `a0b5f27e-54f8-5c70-8df2-b164013cfc0e`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/co-managed/src/sharedWork.ts:108-108` (`loadCoManagedHomeFacts`)
   - Check: Update-only field redactions are discarded before shared-ticket edits
   - Fingerprint: `packages/co-managed/src/sharedWork.ts#loadCoManagedHomeFacts`

   **Evidence**
   Bundle rules are action-specific: BundleAuthorizationKernelProvider filters rules by resource action at packages/authorization/src/kernel/providers/bundleProvider.ts:73-77 and returns their redactedFields at line 140. loadCoManagedHomeFacts evaluates both read and update at packages/co-managed/src/sharedWork.ts:103-107, but line 108 retains only read.redactedFields; withCoManagedSharedPrincipal then supplies that set to update commands at lines 173-183. Consequently, an assigned technician whose ticket:read rule exposes title but whose ticket:update rule redacts title can submit the title through saveSharedTicketEditAction (server/src/lib/actions/coManagedTicketEditActions.ts:30-39): editCoManagedTicket checks the faulty update context at packages/co-managed/src/ticketEditing.ts:200-204 and applies the patch at line 227. This defect predates PR 4077 and was found while tracing its shared-ticket editing and policy paths.

   **Suggested fix**
   Preserve separate read and update redaction sets in loadCoManagedHomeFacts, and select the set matching the requested action in withCoManagedSharedPrincipal. Commands requiring both permissions should explicitly intersect their allowed fields. Add behavioral coverage proving a read-visible but update-redacted field cannot be changed.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `378d98a7-ea18-5e80-8448-da6eaae54a9a`: Security: authz in customerRecipientPermitted

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4094** · merge `d6ddb9e6d923` · review card `a557417f-70e4-57eb-91cc-1304eefa3725`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/co-managed/src/deliveryProvider.ts:45-45` (`customerRecipientPermitted`)
   - Check: Customer hand-back notifications discard ticket field redactions
   - Fingerprint: `packages/co-managed/src/deliveryProvider.ts#customerRecipientPermitted`

   **Evidence**
   For an escalation_returned event, enqueueCoManagedRouting captures the current customer assignee as the recipient (packages/co-managed/src/routingOutbox.ts:35-50). customerRecipientPermitted calls authorizeTicketRecordAccess but reduces the result to a boolean (packages/co-managed/src/deliveryProvider.ts:36-51), while authorizeTicketRecordAccess itself discards decision.redactedFields (packages/tickets/src/lib/ticketRecordAuthorization.ts:247-266). pendingRouting preserves redactions only for sponsorSide recipients and emits customer recipients without them (packages/co-managed/src/deliveryProvider.ts:135-170). deliverRoutingRow consequently defaults to an empty projection and renders the raw ticket title, number, actor name, and organization into email and in-app notifications (server/src/lib/notifications/coManagedRoutingDelivery.ts:40-62). A customer assignee whose ticket-read bundle permits the ticket while hiding those fields therefore receives the hidden values. The merged PR did not introduce this defect; the investigation found the unfixed customer-side counterpart in a file the PR changed.

   **Suggested fix**
   Return the authorization decision and its redactedFields from the ticket authorization boundary instead of collapsing it to a boolean. Carry a current projection on every DeliveryRecipient, customer and sponsor alike, and render all routing notifications through one canonical projection mechanism. An evaluated recipient must not fall back to an unrestricted empty projection when its redactions are unavailable.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `d06fbed7-f046-5515-b87c-48c3945ed133`: Security: authz in getCoManagedTicketScreen

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4077** · merge `9c3f8579b8e4` · review card `a0b5f27e-54f8-5c70-8df2-b164013cfc0e`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `packages/co-managed/src/ticketCollaboration.ts:53-53` (`getCoManagedTicketScreen`)
   - Check: Shared-ticket detail re-discloses a redacted customer organization name
   - Fingerprint: `packages/co-managed/src/ticketCollaboration.ts#getCoManagedTicketScreen`

   **Evidence**
   The canonical organization-name aliases explicitly include client_name and tenants at packages/co-managed/src/sharedWorkProjection.ts:14-22, and the queue correctly masks this value at packages/co-managed/src/ticketQueue.ts:180 and 227. After getCoManagedTicketScreen obtains an admitted, redacted summary at packages/co-managed/src/ticketCollaboration.ts:41, however, it directly reads tenants.client_name at line 53 and returns customerName at line 60 without consulting the effective redactions. An assigned MSP technician can therefore invoke getCoManagedTicketScreenAction (server/src/lib/actions/coManagedSharedWorkActions.ts:104-107) for an admitted ticket whose relationship redacts client_name and recover the name from the action response; when responsibility remains visible, the new component also renders it at server/src/components/co-managed/CoManagedTicketSection.tsx:78-90. The direct-read defect predates PR 4077, but the PR newly wires and renders it in the native shared-ticket screen.

   **Suggested fix**
   Construct screen metadata from the admitted projection and omit or null customerName whenever CO_MANAGED_ORGANIZATION_NAME_ALIASES is hidden. Avoid adding direct tenant metadata reads after the redacted summary has been produced.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `63850143-607c-5318-9034-c5894c15d09b`: Security: authz in readConversation

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4077** · merge `9c3f8579b8e4` · review card `a0b5f27e-54f8-5c70-8df2-b164013cfc0e`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `packages/co-managed/src/ticketConversation.ts:90-90` (`readConversation`)
   - Check: Conversation attribution re-discloses a redacted customer organization name
   - Fingerprint: `packages/co-managed/src/ticketConversation.ts#readConversation`

   **Evidence**
   readConversation reads the customer tenants.client_name at packages/co-managed/src/ticketConversation.ts:68 and projects it as actor_organization_name for customer comments at line 90. Its author-redaction check at line 112 uses coManagedConversationAuthorSources, but that list omits client_name and tenants at packages/co-managed/src/conversationPolicy.ts:6-7 even though those are canonical organization-name sources. Thus, with relationship redacted_fields containing client_name, an admitted MSP technician can call getCoManagedTicketConversationScreenAction (server/src/lib/actions/coManagedTicketConversationActions.ts:17-22) and receive author.organizationName at ticketConversation.ts:113-119 for a customer-authored comment. PR 4077 did not introduce this projection defect; its new native screen reuses the affected conversation action at server/src/components/co-managed/SharedTicketScreen.tsx:49-56.

   **Suggested fix**
   Project conversation author fields independently and apply CO_MANAGED_ORGANIZATION_NAME_ALIASES, including client_name and tenants, to organizationName. Omit or null only that field when hidden while retaining separately authorized author attributes.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `c48bbb25-8d16-5706-b306-d95fb2ff03a5`: Security: authz in replaceCoManagedSlaPriorityMappings

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4022** · merge `732914bb493c` · review card `15d83265-925f-5b54-972e-b50d2011b5b7`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `packages/co-managed/src/slaPriorityMappings.ts:61-61` (`replaceCoManagedSlaPriorityMappings`)
   - Check: SLA priority mappings can be changed after the caller's management permission is revoked
   - Fingerprint: `packages/co-managed/src/slaPriorityMappings.ts#replaceCoManagedSlaPriorityMappings`

   **Evidence**
   The save action reaches this function for a sponsor actor (server/src/lib/actions/coManagedSlaActions.ts:26-33). `replaceCoManagedSlaPriorityMappings` completes relationship authorization through `sponsorContext` and checks `co_management:manage` outside the mutation transaction and without retaining permission rows (packages/co-managed/src/slaPriorityMappings.ts:61-62). It opens a new transaction afterward and deletes/reinserts the mappings without rechecking authority (lines 63-78). An authorized user can repeatedly submit a mapping change while an administrator revokes their role; a request whose unlocked check completes before revocation can execute its writes after revocation commits. This requires a revocation race, limiting severity, but produces a concrete unauthorized policy mutation. The investigation found this pre-existing defect elsewhere; PR #4022 did not introduce it. The required risk check returned `accepted: []` and `sameFile: []`.

   **Suggested fix**
   Move sponsor-context authorization and `hasCoManagedLocalPermission(..., 'manage', true)` into the same transaction as lifecycle admission and the mapping replacement. Retain the identity, relationship, and permission rows until that transaction commits.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
