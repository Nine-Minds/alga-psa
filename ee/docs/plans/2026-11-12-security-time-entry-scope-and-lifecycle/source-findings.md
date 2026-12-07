# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `fd6a7546-b3fa-5007-9389-9fe54e29d55a`: Security: 2 findings in TimeEntryService.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4305** · merge `16e88d614dbf` · review card `bdfca610-43ab-5a78-a2cd-6ef30a61214c`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `server/src/lib/api/services/TimeEntryService.ts:932-932` (`TimeEntryService.approveTimeEntries`)
   - Check: REST approval bypasses managed-user and self-approval restrictions
   - Fingerprint: `server/src/lib/api/services/TimeEntryService.ts#TimeEntryService.approveTimeEntries`

   **Evidence**
   The approval controller performs only coarse RBAC at server/src/lib/api/controllers/ApiTimeEntryController.ts:624-635. approveTimeEntries then checks that the actor is human and applies the client-only read scope at server/src/lib/api/services/TimeEntryService.ts:929-939 before updating the row at :952-957. It never evaluates `time_entry:approve` through authorizeMutation. Because clientReadScope neutralizes `managed` and `not_self_approver` rules, the shipped Time Manager bundle at packages/authorization/src/bundles/starterBundles.ts:59-65 does not constrain this endpoint. A manager with time_entry:approve RBAC can submit any tenant entry ID, including their own or a non-managed user's submitted entry, and mark it APPROVED. This is a pre-existing action-authorization gap exposed but not fixed by the PR's new client-scope check.

   **Suggested fix**
   For every entry, invoke the shared approval authorization path or kernel authorizeMutation with the actual owner record and `mutation.kind = approve` inside the update transaction. The update itself should carry the same authorized predicate.
2. **authz** · high — `server/src/lib/api/services/TimeEntryService.ts:522-522` (`TimeEntryService.update`)
   - Check: An in-scope time entry can be reassigned to an out-of-scope work item
   - Fingerprint: `server/src/lib/api/services/TimeEntryService.ts#TimeEntryService.update`

   **Evidence**
   The update schema accepts work_item_id and work_item_type. TimeEntryService loads the current entry through scoped getById at server/src/lib/api/services/TimeEntryService.ts:449-458, but merges attacker-controlled work-item fields at :522-550 and persists them without destination authorization. The shared write core calls assertTimeEntryCreateInScope only for new entries at packages/scheduling/src/lib/timeEntryWriteCore.ts:307-316; an entry with entry_id follows the update branch without that check. A client-A-scoped key can update its readable entry to reference a known client-B ticket; the subsequent scoped reread may return null, but the unauthorized association and billing effects have already committed. The PR added scoped pre-state loading but did not introduce this existing post-state authorization gap.

   **Suggested fix**
   Have the shared write core authorize the merged candidate work item for updates, inside the write transaction, so every caller checks both current and destination ownership.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `4f6ea18f-684c-519e-85ba-1762e3047963`: Security: authz in ApiTimeEntryController.export

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4299** · merge `a98bbb64f782` · review card `aec912e1-7987-551d-a247-24670a1a5937`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/controllers/ApiTimeEntryController.ts:297-297` (`ApiTimeEntryController.export`)
   - Check: Time-entry export drops API-key-specific bundle restrictions
   - Fingerprint: `server/src/lib/api/controllers/ApiTimeEntryController.ts#ApiTimeEntryController.export`

   **Evidence**
   The investigation found the controller omission; the merged PR introduced the service-side narrowing that now depends on this context. assertManualProductAccess constructs req.context with keyRecord.api_key_id at ApiTimeEntryController.ts:39-54, but export ignores that context and creates a new object without apiKeyId at lines 295-302. subjectFromServiceContext therefore cannot propagate the key into the authorization subject, and bundles/service.ts:1085-1101 omits assignments targeting that API key. A restricted key with time_entry.read through its owner can export every entry available to the owner.

   **Suggested fix**
   Pass the AuthenticatedApiRequest context created by assertManualProductAccess to exportTimeEntries, preserving apiKeyId, effective identity, and principal metadata. Avoid constructing reduced service contexts inside individual controller methods.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `d744bcd0-b08b-57e5-a4f8-37d36e3ebcdf`: Security: authz in exportTimeEntries

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4299** · merge `a98bbb64f782` · review card `aec912e1-7987-551d-a247-24670a1a5937`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/services/TimeEntryService.ts:829-829` (`exportTimeEntries`)
   - Check: Time-entry export discards owner, manager, and assignee read restrictions
   - Fingerprint: `server/src/lib/api/services/TimeEntryService.ts#exportTimeEntries`

   **Evidence**
   The merged PR introduced the export narrowing call at TimeEntryService.ts:827-830, but resolveTimeEntryReadScope uses resolveClientReadScope. clientReadScope.ts:64-70 deliberately neutralizes every template except same_client, client_portfolio, and selected_clients, and returns an unnarrowed scope when no client template remains at lines 95-98. The shipped Time Manager bundle restricts time_entry.read with the managed template at starterBundles.ts:34-40. A manager assigned that bundle can therefore call GET /api/v1/time-entries/export and receive every tenant time entry from TimeEntryService.ts:808-859 rather than only entries belonging to managed users.

   **Suggested fix**
   Compile the complete time_entry.read rule set for exports through the existing time-entry SQL adapter. The export authorization path must compose client, owner, managed-user, and assignment restrictions instead of using the client-only scope helper.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `c7b8bd8e-4f2e-578a-96ce-d02b03811d10`: Security: 2 findings in TimeEntryService.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4286** · merge `638e54382b3c` · review card `1e3e0cfa-0e47-52fb-a591-46049e0c77f1`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `server/src/lib/api/services/TimeEntryService.ts:184-184` (`TimeEntryService.list`)
   - Check: REST time-entry reads bypass assigned authorization bundles
   - Fingerprint: `server/src/lib/api/services/TimeEntryService.ts#TimeEntryService.list`

   **Evidence**
   An API-key user with coarse `time_entry:read` RBAC but a narrowing bundle can retrieve entries beyond that bundle's authority. `GET /api/v1/time-entries` reaches the generic controller, which performs only the RBAC check before calling the service (server/src/lib/api/controllers/ApiBaseController.ts:226-262). `TimeEntryService.list` then builds a tenant-wide query and returns `time_entries.*`, including notes, user identity, service and billing duration, without resolving the authorization subject or evaluating bundle rules (server/src/lib/api/services/TimeEntryService.ts:184-236). The same bypass exists for direct IDs in `getById` (server/src/lib/api/services/TimeEntryService.ts:239-261). This defeats the existing Time Manager bundle's `managed` restriction on `time_entry:read` (packages/authorization/src/bundles/starterBundles.ts:34-40), as well as closed-bundle denials and client restrictions. The merged PR did not introduce this—the investigation found it elsewhere while tracing the new work-item client resolver.

   **Suggested fix**
   Create one shared time-entry read authorization layer used by list, count and detail paths. Resolve the subject including `apiKeyId`, load bundle narrowing rules, and compile them into both list and count queries before pagination. Map owner/assigned relationships to `time_entries.user_id` and client relationships through `polymorphicClientsHook('time_entries', 'time_entries')`; evaluate the same record through the kernel for detail reads.
2. **authz** · high — `server/src/lib/api/services/TimeEntryService.ts:289-289` (`TimeEntryService.create`)
   - Check: Restricted API users can create time entries against out-of-scope work items
   - Fingerprint: `server/src/lib/api/services/TimeEntryService.ts#TimeEntryService.create`

   **Evidence**
   `POST /api/v1/time-entries` performs only coarse `time_entry:create` RBAC in the generic controller (server/src/lib/api/controllers/ApiBaseController.ts:316-335). For ticket-backed entries, `TimeEntryService.create` checks only coarse `ticket:read` RBAC and that the ticket exists in the tenant (server/src/lib/api/services/TimeEntryService.ts:298-328); `hasApiContextPermission` itself evaluates RBAC only (server/src/lib/api/middleware/apiContextPermission.ts:17-31). It never evaluates the ticket row, the new work-item client resolver, a closed bundle, or a `client_portfolio`/`selected_clients` rule before persisting the entry at server/src/lib/api/services/TimeEntryService.ts:398-425. Therefore an authenticated API-key user whose bundle excludes `time_entry:create`, or restricts the user to other clients, can submit an out-of-scope ticket UUID and create billable data and workflow events against it. Project-task creation is even less constrained: only the presence of an ID is checked at lines 331-338. The merged PR did not introduce this; it supplied the ownership mechanism that exposed the existing enforcement gap.

   **Suggested fix**
   Before any write, resolve the authenticated subject including API-key bundle assignments, resolve the target client through the `work_item` resolver, and call the authorization kernel for `time_entry:create` with a complete prospective record. Also require row-level read authorization on the referenced ticket, task, interaction or other work item. Apply the same admission check when updates change `work_item_type` or `work_item_id`.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `c2cf85d4-3b0d-517c-b3ca-41baed863bf7`: Security: 2 findings in ApiTimeEntryController.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4010** · merge `452bc4b4099c` · review card `09d7bb2e-0ada-5369-a363-02eb5bda0646`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `server/src/lib/api/controllers/ApiTimeEntryController.ts:115-115` (`search`)
   - Check: Time-entry search ignores managed-user read scope
   - Fingerprint: `server/src/lib/api/controllers/ApiTimeEntryController.ts#search`

   **Evidence**
   The shipped Time Manager bundle limits time_entry:read to managed users at packages/authorization/src/bundles/starterBundles.ts:34-40. GET /api/v1/time-entries/search checks only coarse RBAC at server/src/lib/api/controllers/ApiTimeEntryController.ts:113-124, then invokes searchTimeEntries at :140-146 without a kernel scope. TimeEntryService builds a tenant-wide query and returns complete entry rows, notes, user names, service names, timestamps, and durations at server/src/lib/api/services/TimeEntryService.ts:1022-1091. A manager assigned this bundle can therefore read entries belonging to unmanaged users. This defect was found outside PR 4010.

   **Suggested fix**
   Compile time_entry:read authorization into every list, search, export, statistics, and get-by-ID query, including managed-user relationship rules and field projection. Fall back to per-row kernel evaluation when a rule cannot be represented in SQL.
2. **authz** · high — `server/src/lib/api/controllers/ApiTimeEntryController.ts:626-626` (`approve`)
   - Check: Time-entry approval bypasses managed-user and self-approval constraints
   - Fingerprint: `server/src/lib/api/controllers/ApiTimeEntryController.ts#approve`

   **Evidence**
   The Time Manager bundle defines time_entry:approve as managed plus not_self_approver at packages/authorization/src/bundles/starterBundles.ts:34-40. POST /api/v1/time-entries/approve checks only coarse time_entry:approve RBAC at server/src/lib/api/controllers/ApiTimeEntryController.ts:624-635 and forwards arbitrary entry_ids at :637-655 without invoking authorizeMutation. TimeEntryService loads each tenant entry and changes approval_status to APPROVED at server/src/lib/api/services/TimeEntryService.ts:897-933, with no managed-user or self-approval decision. A manager can therefore approve an unmanaged user's entry or their own submitted entry. This defect was found outside PR 4010.

   **Suggested fix**
   Inside the approval transaction, lock each entry, build a time-entry authorization record containing its owning user, and call the kernel's authorizeMutation for time_entry:approve with mutation kind approve before writing. Enforce the decision for every bulk entry and apply the same mechanism to request-changes and timesheet approval paths.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `56fb9164-bf4e-5046-8de0-8c10eccfccb3`: Security: authz in admitOperational

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4049** · merge `9fea45e89585` · review card `68509bff-3f5d-584d-8926-1391fa406b79`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/co-managed/timeSource.ts:51-51` (`admitOperational`)
   - Check: Operational time admission accepts private, unshared customer work
   - Fingerprint: `server/src/lib/co-managed/timeSource.ts#admitOperational`

   **Evidence**
   The merged PR introduced this defect. saveTimeEntry delegates before native service validation (packages/scheduling/src/actions/timeEntryCrudActions.ts:330-359). admitOperational accepts any service-less ticket or project task, selects an arbitrary active relationship, and checks only customer-local update authority (server/src/lib/co-managed/timeSource.ts:50-66). The customer boundary validates the relationship and local resource permission but not hasEffectiveSharedGrant (packages/co-managed/src/customerWork.ts:25-29,39-75). Consequently, a customer user with time_entry:create and update access to a private ticket/task can submit a blank service_id; admitSave handles it as operational (server/src/lib/co-managed/timeSource.ts:93-121), and writeCoManagedTimeEntry clears its service, contract, tax, and billable duration before inserting it (server/src/lib/co-managed/timeEntryWrite.ts:116-145). This bypasses the native service requirement and enables co-managed time functionality outside shared scope; the intended boundary is corroborated by the test requiring unshared tickets to remain denied at server/src/test/integration/coManagedTimeDeployFix.integration.test.ts:219-231.

   **Suggested fix**
   Resolve all live relationships applicable to the resource and require hasEffectiveSharedGrant inside the admitted customer boundary before returning a provider hit. If no relationship grants the work, return a miss so native service and product-access rules remain authoritative.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `384ab692-5fd4-53e3-9c43-cda3e9d2ee95`: Security: authz in saveTimeEntry

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4049** · merge `9fea45e89585` · review card `68509bff-3f5d-584d-8926-1391fa406b79`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/scheduling/src/actions/timeEntryCrudActions.ts:330-330` (`saveTimeEntry`)
   - Check: Time-entry creators can self-approve invoice-eligible time
   - Fingerprint: `packages/scheduling/src/actions/timeEntryCrudActions.ts#saveTimeEntry`

   **Evidence**
   The investigation found this pre-existing defect elsewhere, and the merged PR extends it to co-managed entries. saveTimeEntry requires only time_entry:create or time_entry:update (packages/scheduling/src/actions/timeEntryCrudActions.ts:330-356), while its input schema permits caller-controlled approval_status including APPROVED (packages/scheduling/src/schemas/timeSheet.schemas.ts:88-105). Native persistence writes that value unchanged (packages/scheduling/src/lib/timeEntryWriteCore.ts:288-303,365-387); the PR's contributed writer does likewise at server/src/lib/co-managed/timeEntryWrite.ts:135-143. This bypasses the dedicated approval operation, which requires time_sheet:approve and assertCanApproveSubject (packages/scheduling/src/actions/timeEntryCrudActions.ts:536-576). An authenticated technician can therefore create or edit a billable entry—optionally without a time sheet—with approval_status set to APPROVED, after which recurring billing and Quick Invoice treat it as invoice-eligible solely from that status (packages/billing/src/lib/billing/billingEngine.ts:5973-6026; packages/billing/src/actions/ticketInvoiceActions.ts:180-199).

   **Suggested fix**
   Remove approval_status from ordinary save input. Force new entries to DRAFT and preserve the stored status during ordinary edits; allow transitions to SUBMITTED, APPROVED, or CHANGES_REQUESTED only through the dedicated lifecycle operations that enforce approval permissions and subject authority. Apply the same invariant in contributed writers.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `926ed732-a8c9-5aba-b381-19f3da183617`: Security: authz in persistTimeEntry

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4205** · merge `a5905b062dd1` · review card `5f0b4b67-c9de-586a-91e8-d2afaeb79e35`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/scheduling/src/lib/timeEntryWriteCore.ts:239-239` (`persistTimeEntry`)
   - Check: Time-entry creation can mutate a policy-hidden ticket
   - Fingerprint: `packages/scheduling/src/lib/timeEntryWriteCore.ts#persistTimeEntry`

   **Evidence**
   This was found elsewhere and was not introduced by the merged PR. The UI action checks only time_entry:create before calling persistTimeEntry (packages/scheduling/src/actions/timeEntryCrudActions.ts:342-373). The REST path adds only coarse ticket:read and tenant-wide existence checks (server/src/lib/api/services/TimeEntryService.ts:298-328), never authorizeTicketRecordAccess. For a caller-supplied ticket work_item_id, persistTimeEntry inserts the time entry and then either inserts the caller into ticket_resources or changes tickets.assigned_to (packages/scheduling/src/lib/timeEntryWriteCore.ts:510-519,576-619). Thus an authenticated user with time-entry creation authority and a known policy-hidden ticket UUID can create billing/time records against that ticket and alter its staffing.

   **Suggested fix**
   Require persistTimeEntry to receive a transaction-scoped work-item authorization context and authorize ticket record access before any time, billing, or assignment write. Treat the automatic staffing mutation as a separate ticket:update-authorized operation, or remove that side effect when the caller has only record-level read access; require every UI, REST, and stopwatch caller to pass an explicit user or system context.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `f7c316ff-c5ad-518b-97d9-43274fa20956`: Security: authz in deleteTimeEntryCore

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3792** · merge `996554f2492a` · review card `e5c5382b-04bb-5604-9fb3-3ef778a73dab`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `packages/scheduling/src/lib/timeEntryWriteCore.ts:707-707` (`deleteTimeEntryCore`)
   - Check: Approved or submitted time entries remain deletable
   - Fingerprint: `packages/scheduling/src/lib/timeEntryWriteCore.ts#deleteTimeEntryCore`

   **Evidence**
   The authenticated deleteTimeEntry server action requires time_entry:delete but its guard checks only subject delegation and entry.invoiced (packages/scheduling/src/actions/timeEntryCrudActions.ts:667-679). deleteTimeEntryCore loads the entry at packages/scheduling/src/lib/timeEntryWriteCore.ts:707-717 and deletes it at lines 770-772 without loading or validating the parent sheet’s lifecycle state or the entry’s approval status. A default Finance user, which has time_entry:delete (server/migrations/utils/permissions/catalog.cjs:343), can submit an entry, have its sheet approved, and invoke the server action before invoicing to delete the approved entry while the sheet remains APPROVED. This defect was found elsewhere during the lifecycle investigation and was not introduced by PR 3792.

   **Suggested fix**
   Enforce the lifecycle invariant in deleteTimeEntryCore itself: lock the parent time sheet and permit deletion only when its status is DRAFT or CHANGES_REQUESTED, while also rejecting invoiced entries there. Keep caller guards for actor-specific authorization, but make immutable workflow states a shared-core rule.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
