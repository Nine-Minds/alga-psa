# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `1ce7dad7-655e-5ccc-8102-99eda5872305`: Security: authz in assertInternalReadAccess

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4306** · merge `019480c6d905` · review card `0ff7da1b-fee1-50c0-bece-4908e3a1ce5f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/scheduling/src/actions/clientInteractionLookupActions.ts:12-12` (`assertInternalReadAccess`)
   - Check: Scheduling lookup guard bypasses client-portfolio restrictions
   - Fingerprint: `packages/scheduling/src/actions/clientInteractionLookupActions.ts#assertInternalReadAccess`

   **Evidence**
   This is an existing vulnerability found elsewhere, not introduced by the merged PR. The common guard verifies only internal user_type and coarse client:read or interaction:read RBAC (packages/scheduling/src/actions/clientInteractionLookupActions.ts:8-18); it never invokes the authorization kernel. getSchedulingClientById consequently returns clients.* for any supplied clientId (lines 21-35), including billing, tax, credit, contact, and private notes fields, while getSchedulingInteractionById returns interactions.* plus contact and client names for any supplied interactionId (lines 39-81). An internal user whose authorization bundle restricts them to client A can invoke either client-imported server action with a known client-B or interaction-B UUID and retrieve the out-of-scope record. The required risk check returned no accepted risk or same-file entry for this guard.

   **Suggested fix**
   Replace the coarse helper with a record-aware scheduling lookup boundary: load the candidate record, evaluate the client or interaction read decision through the shared authorization kernel, and apply field projection before returning it. Both lookup actions should use that single boundary.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `75bd5a62-6cbb-59aa-a4a6-e06ea14c6bd9`: Security: authz in getScheduleActivityEntries

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4294** · merge `56bdf235ea9d` · review card `1a2a5e56-d787-50c3-b7b3-bfa8c77070d4`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/scheduling/src/actions/scheduleActivityActions.ts:54-54` (`getScheduleActivityEntries`)
   - Check: User-activity schedule reads bypass the new work-item scope mask
   - Fingerprint: `packages/scheduling/src/actions/scheduleActivityActions.ts#getScheduleActivityEntries`

   **Evidence**
   The investigation found this elsewhere; the PR description acknowledges that this reader remains unmasked. getScheduleActivityEntries allows the self case without a schedule permission or work-item scope evaluation and directly delegates at packages/scheduling/src/actions/scheduleActivityActions.ts:43-55. The core loads complete entries and filters only by assignee at packages/scheduling/src/actions/scheduleActivityCore.ts:30-34. A user assigned to an entry for an out-of-portfolio ticket can call the action for their own ID and receive the title, notes and work_item_id that getScheduleEntries masks as Busy.

   **Suggested fix**
   Pass the authenticated authorization subject into the activity reader and run the same stored-reference schedule read scope and mask after recurrence expansion. Reuse a shared schedule-read pipeline rather than maintaining a separate unmasked reader.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `4a9611eb-c8e7-5f21-838e-573a055e0f1e`: Security: authz in fetchWorkItemsForTimeSheet

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4294** · merge `56bdf235ea9d` · review card `1a2a5e56-d787-50c3-b7b3-bfa8c77070d4`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/scheduling/src/actions/timeEntryWorkItemActions.ts:90-90` (`fetchWorkItemsForTimeSheet`)
   - Check: Time-sheet work-item lookup returns tickets outside the reader's ticket scope
   - Fingerprint: `packages/scheduling/src/actions/timeEntryWorkItemActions.ts#fetchWorkItemsForTimeSheet`

   **Evidence**
   The investigation found this elsewhere, and the merged PR explicitly left it unresolved. After checking time_entry:read and access to the requested sheet at packages/scheduling/src/actions/timeEntryWorkItemActions.ts:59-76, the action queries every referenced ticket and returns its title, URL and number at lines 78-102 without ticket authorization. A scoped user can open their own sheet, or an approver can open another user's permitted sheet, and recover details of tickets that are no longer readable under their client or relationship policy.

   **Suggested fix**
   Authorize the time-entry rows and their referenced work items as one operation. Remove denied entries and their work-item rows together before totals and submission are computed, or return a non-identifying accounting placeholder if product requirements require retaining the time amount.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `edd9e293-2c3e-5f14-945b-b33f029abc34`: Security: authz in updateScheduleEntry

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4294** · merge `56bdf235ea9d` · review card `1a2a5e56-d787-50c3-b7b3-bfa8c77070d4`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/scheduling/src/actions/scheduleActions.ts:630-630` (`updateScheduleEntry`)
   - Check: Entries masked by client scope remain mutable and the update response reveals them
   - Fingerprint: `packages/scheduling/src/actions/scheduleActions.ts#updateScheduleEntry`

   **Evidence**
   The investigation found this in an existing mutation path; the PR added read masking but no corresponding mutation guard. A user who is a sole assignee or has calendar edit access can have an entry masked because its ticket is outside their client scope. updateScheduleEntry runs delegated commands before any local scope check at packages/scheduling/src/actions/scheduleActions.ts:587-589, and the native path checks only user_schedule:read plus calendar access at lines 597-632. It never calls createScheduleEntryReadScope, updates the stored entry at lines 679-680, and returns the complete updated entry at line 926. Sending an innocuous partial update therefore both mutates an entry marked can_edit:false by the read path and returns its hidden title, notes and work-item reference.

   **Suggested fix**
   Create one transaction-scoped schedule mutation authorization operation that evaluates calendar edit access and stored work-item read scope before both delegated and native commands. Deny mutations when the read scope masks the entry and never return an unprojected entry.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `721e809d-0dbf-51f8-b068-7c79e9ad7330`: Security: authz in searchPickerWorkItems

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4205** · merge `a5905b062dd1` · review card `5f0b4b67-c9de-586a-91e8-d2afaeb79e35`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/scheduling/src/actions/workItemActions.ts:370-370` (`searchPickerWorkItems`)
   - Check: Work-item picker enumerates policy-hidden tickets
   - Fingerprint: `packages/scheduling/src/actions/workItemActions.ts#searchPickerWorkItems`

   **Evidence**
   This was found elsewhere and was not introduced by the merged PR. searchPickerWorkItems is an exported withAuth server action but performs no ticket permission or record-policy check (packages/scheduling/src/actions/workItemActions.ts:370-385). An empty search term becomes an unrestricted %% match (lines 378,397-400), and the query returns ticket ID, title, description, client name, primary assignee, and additional-agent IDs (lines 441-460). A policy-restricted authenticated user can invoke the action with an empty search and page through tickets that authorizeTicketRecordAccess would deny.

   **Suggested fix**
   Apply the authorization kernel's compiled ticket scope to the ticket branch before pagination, counting, and unioning results, in addition to coarse ticket:read. Apply the corresponding project-task authorization scope independently rather than treating tenant membership as work-item visibility.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `115cd771-83d3-5d2a-8b06-006709a7e3db`: Security: authz in getScheduleActivityEntriesForUser

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4217** · merge `8bb6383ee3d6` · review card `244f6eee-6a2e-5922-a757-56bcdbcd98a7`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/scheduling/src/actions/scheduleActivityCore.ts:24-24` (`getScheduleActivityEntriesForUser`)
   - Check: Viewing another user's activities exposes private schedule titles and notes
   - Fingerprint: `packages/scheduling/src/actions/scheduleActivityCore.ts#getScheduleActivityEntriesForUser`

   **Evidence**
   The merged PR did not introduce this; the investigation found it in an adjacent activity source. A caller with user_schedule:update or user_schedule:read_all may select another user through resolveActivityTarget (packages/user-activities/src/actions/activityAggregationActions.ts:175-200). fetchScheduleActivities then passes that target to getScheduleActivityEntriesForUser (activityAggregationActions.ts:551-575), which returns every entry assigned to the target without evaluating access or masking private entries (packages/scheduling/src/actions/scheduleActivityCore.ts:24-33). scheduleEntryToActivity exposes entry.title and entry.notes as the activity title and description (packages/types/src/interfaces/activity.interfaces.ts:299-304). This contradicts the canonical policy: evaluateEntryAccess gives a non-assignee only busy-level access to private entries, including canViewAll users, and maskEntry replaces the title with Busy and removes notes/work-item details (packages/scheduling/src/lib/calendarAccess.ts:259-327). Thus an authorized schedule manager can call fetchActivities with the victim's targetUserId and read private calendar content they should only see as a busy block.

   **Suggested fix**
   Make the scheduling-domain activity read viewer-aware: accept both the authenticated viewer and target user, resolve CalendarAccess, and apply evaluateEntryAccess/maskEntry before mapping entries to activities. Route both windowed entries and the separate dateless ad-hoc query through that same privacy-enforcing mechanism, and pass the authenticated user through the web and API-key aggregation paths.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `90c832ce-9c0b-53d6-82fe-a57aea856e3c`: Security: authz in generateICSLink

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4214** · merge `2f6ad40dafcd` · review card `efe563ec-6c8c-5311-a518-e2316f546ca9`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/scheduling/src/actions/appointmentHelpers.ts:222-222` (`generateICSLink`)
   - Check: Exported signing oracle reveals private appointment details
   - Fingerprint: `packages/scheduling/src/actions/appointmentHelpers.ts#generateICSLink`

   **Evidence**
   generateICSLink is a plain export from a 'use server' file and signs any supplied schedule entry ID without authenticating or authorizing it at packages/scheduling/src/actions/appointmentHelpers.ts:222-243. Busy-only calendar results retain the original entry_id because maskEntry spreads the source object before redacting fields (packages/scheduling/src/lib/calendarAccess.ts:313-327). A busy-only user can submit that ID to obtain a valid signed URL. The public ICS route treats the signature as sole authorization, performs an unscoped cross-tenant lookup, and emits the original title, notes, organizer and attendee identities at server/src/app/api/calendar/appointment/[id]/route.ts:36-59 and 124-144. The merged PR did not introduce this defect; it was found elsewhere.

   **Suggested fix**
   Move token generation into a non-action server-only helper used by trusted notification code. If browser-side minting is required, authenticate the caller and verify full visibility of the exact schedule entry before signing.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `835d3292-e1e1-5180-8f28-dec16398d67a`: Security: 3 findings in CalendarSyncService.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4228** · merge `8fa8b8c09978` · review card `b6810777-ce4e-5fb2-b22e-535193b2bd77`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (3)
1. **authz** · high — `ee/packages/calendar/src/lib/services/calendar/CalendarSyncService.ts:959-959` (`syncSeriesInstance`)
   - Check: Recurring-occurrence sync bypasses current calendar edit permissions
   - Fingerprint: `ee/packages/calendar/src/lib/services/calendar/CalendarSyncService.ts#syncSeriesInstance`

   **Evidence**
   The merged PR introduced this defect. `syncExternalEventToSchedule` dispatches recurring instances at ee/packages/calendar/src/lib/services/calendar/CalendarSyncService.ts:472-485 before the archived-calendar check at :517-525. `syncSeriesInstance` then routes cancellations and exceptions directly to mutating helpers at :959-1000; these update the master recurrence at :1328-1331 and create, update, or delete overrides at :1349-1353 and :1394-1442 without resolving the provider owner's current access. Unmapped occurrence deletes have the same bypass at :1524-1539. In contrast, ordinary inbound edits enforce `evaluateEntryAccess` at :581-633 and whole-event deletes do so at :1790-1806. A provider owner whose edit share was revoked, or whose mapped group calendar was archived, can edit, move, or cancel an occurrence in Google or Outlook; the webhook retains the existing mapping and modifies the now-protected Alga series.

   **Suggested fix**
   Centralize authorization for every inbound series mutation. Before adding an exception or creating, updating, or deleting an override, reload the provider owner, entry, calendar archival state, and `evaluateEntryAccess` decision; refuse the mutation unless `canEdit` is true. Apply the same guard in `handleInboundExternalDelete` before its direct `addMasterException` call.
2. **authz** · high — `ee/packages/calendar/src/lib/services/calendar/CalendarSyncService.ts:576-576` (`syncExternalEventToSchedule`)
   - Check: External attendees bypass assignee authorization boundaries
   - Fingerprint: `ee/packages/calendar/src/lib/services/calendar/CalendarSyncService.ts#syncExternalEventToSchedule`

   **Evidence**
   This was found elsewhere and was not introduced by the merged PR. For an existing mapping, provider-controlled attendee emails are resolved to tenant user IDs at ee/packages/calendar/src/lib/utils/calendar/eventMapping.ts:238-240 and :277-290; the provider-controlled `alga-assigned-user-ids` property is also trusted at :259-274. CalendarSyncService accepts those IDs into `mergedEntry.assigned_user_ids` at ee/packages/calendar/src/lib/services/calendar/CalendarSyncService.ts:544-579. It verifies only that the provider owner may edit the current entry at :581-633, then writes the new assignees at :636-642. The canonical schedule update path separately rejects newly added assignees for which `canAssignUser` is false at packages/scheduling/src/actions/scheduleActions.ts:619-626. Consequently, a technician who may edit only their own mapped entry can add a coworker as an external-calendar attendee and cause the webhook to assign that coworker in Alga despite lacking permission to schedule them.

   **Suggested fix**
   After resolving provider-owner calendar access, compare incoming assignees with the existing set and require `canAssignUser` for every added user before writing. Reject the inbound assignment change, or preserve the authorized assignee set, when any added assignee falls outside that boundary.
3. **authz** · high — `ee/packages/calendar/src/lib/services/calendar/CalendarSyncService.ts:1689-1689` (`resolveConflict`)
   - Check: Conflict merge overwrites entries after the provider owner loses edit access
   - Fingerprint: `ee/packages/calendar/src/lib/services/calendar/CalendarSyncService.ts#resolveConflict`

   **Evidence**
   This was found elsewhere and was not introduced by the merged PR. The public conflict action verifies only that the mapping belongs to the caller's provider at ee/packages/calendar/src/lib/actions/integrations/calendarActions.ts:451-468. A stale mapping remains exploitable after calendar access is revoked: an authorized colleague changes the Alga entry and the former editor changes the external copy, causing conflict detection at ee/packages/calendar/src/lib/services/calendar/CalendarSyncService.ts:593-629 before the later `canEdit` rejection at :631-633. The former editor can then invoke merge resolution with caller-controlled `mergeData`; `resolveConflict` spreads that data over the protected entry and calls `ScheduleEntry.update` directly at :1682-1691 without checking current entry access, archived-calendar state, or assignee authority. This permits arbitrary changes to title, times, notes, recurrence, assignees, and other accepted schedule fields beyond the caller's current authority.

   **Suggested fix**
   Before any conflict resolution, resolve the provider owner's current calendar access and reject archived or non-editable entries. Route merge data through the canonical schedule mutation authorization, including added-assignee and target-calendar checks, instead of calling `ScheduleEntry.update` directly.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `9668d849-8e52-5db4-9f15-88d2fbfe8147`: Security: 2 findings in scheduleEntryReadAuthorization.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4294** · merge `56bdf235ea9d` · review card `1a2a5e56-d787-50c3-b7b3-bfa8c77070d4`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `packages/authorization/src/scheduleEntryReadAuthorization.ts:78-78` (`scheduleEntryReadRules`)
   - Check: Schedule masking erases non-client ticket read restrictions
   - Fingerprint: `packages/authorization/src/scheduleEntryReadAuthorization.ts#scheduleEntryReadRules`

   **Evidence**
   The merged PR introduced this defect. scheduleEntryReadRules changes every ticket:read template other than same_client, client_portfolio or selected_clients to null and removes its constraints at packages/authorization/src/scheduleEntryReadAuthorization.ts:73-83. A null template is treated as matching unconditionally by packages/authorization/src/kernel/providers/bundleProvider.ts:59-65 and adds no SQL predicate in packages/authorization/src/kernel/relationshipTemplates.ts:350-357. Thus a user limited to own_or_assigned, assigned, managed, selected_boards, or another valid ticket rule can view a calendar entry linked to a ticket that the ticket policy denies; getScheduleEntries then leaves its title, notes and work_item_id unmasked because the derived schedule rule says it is readable.

   **Suggested fix**
   Evaluate the underlying work item through its resource read authorization rather than deleting relationship templates. Represent schedule-entry authorization as composition of calendar visibility and the resolved work item's complete read policy, with batched SQL resolvers for list reads.
2. **authz** · high — `packages/authorization/src/scheduleEntryReadAuthorization.ts:137-137` (`unreadableScheduleEntryIds`)
   - Check: Clientless entries bypass direct and closed-baseline schedule policies
   - Fingerprint: `packages/authorization/src/scheduleEntryReadAuthorization.ts#unreadableScheduleEntryIds`

   **Evidence**
   The merged PR introduced this defect. createScheduleEntryReadScope correctly marks a subject restricted when a closed bundle does not name schedule_entry, but unreadableScheduleEntryIds removes all entries considered clientless before invoking the authorization compiler at packages/authorization/src/scheduleEntryReadAuthorization.ts:126-139. The row path likewise returns true immediately for such entries at lines 189-193. Therefore an authenticated user with user_schedule:read and a closed bundle that denies unnamed resources can still receive complete ad_hoc, non_billable_category, or no-work-item entries, including titles and notes. Direct schedule_entry rules such as assigned are bypassed for the same entries.

   **Suggested fix**
   Separate the absence of a client relationship from authorization success. Evaluate closed-baseline and direct schedule_entry rules for every entry, while exempting explicit clientless types only from derived client predicates.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `37b8efb9-0af5-53f4-8251-2298f1dc9468`: Security: 2 findings in activityAggregationActions.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4235** · merge `50461baacbf1` · review card `42c04e13-7357-5bba-8ab8-1047624704ba`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `packages/user-activities/src/actions/activityAggregationActions.ts:962-962` (`fetchTicketActivities`)
   - Check: Ticket activity feed bypasses ticket permissions and row-level authorization
   - Fingerprint: `packages/user-activities/src/actions/activityAggregationActions.ts#fetchTicketActivities`

   **Evidence**
   Any authenticated internal user can reach the activities page, which checks only that a session exists (server/src/app/msp/user-activities/page.tsx:15-22), and fetchActivities adds only withAuth before delegating (packages/user-activities/src/actions/activityServerActions.ts:51-60). fetchTicketActivities directly selects tickets.* and client/contact data without checking ticket:read or the ticket authorization kernel (packages/user-activities/src/actions/activityAggregationActions.ts:962-993), then returns the ticket title, description, client, and contact (lines 1101-1120). Its predicate also treats ticket_resources.additional_user_id as sufficient (packages/user-activities/src/actions/activityAssignmentScope.ts:18-37), while the canonical ticket authorizer explicitly says that field must not grant read access because time-entry workflows can create it without ticket authority (packages/tickets/src/actions/ticketActions.ts:280-299); normal ticket retrieval requires both ticket:read and authorizeTicketRead (lines 2849-2902). An authenticated user lacking ticket access, or merely present as an additional resource, can therefore request ticket activities and read ticket bodies that the ticket detail endpoint denies. The merged PR did not introduce this defect; the investigation found it in the activity data path the PR renders.

   **Suggested fix**
   Move activity retrieval onto a reusable ticket-domain authorized query that enforces ticket:read and the same row-level authorization kernel used by ticket lists/details before projecting rows into Activity objects. Do not use ticket_resources.additional_user_id as an independent read grant.
2. **authz** · high — `packages/user-activities/src/actions/activityAggregationActions.ts:222-222` (`collectProcessedActivities`)
   - Check: Cross-user activity views disclose private schedule titles and notes
   - Fingerprint: `packages/user-activities/src/actions/activityAggregationActions.ts#collectProcessedActivities`

   **Evidence**
   A caller with user_schedule:update or user_schedule:read_all may select any internal target user (packages/user-activities/src/actions/activityAggregationActions.ts:170-200). collectProcessedActivities then fetches that target's schedule entries (lines 222-259), and fetchScheduleActivities passes only the target identity to getScheduleActivityEntriesForUser (lines 551-587). That core performs no authorization or masking and returns every entry assigned to the target (packages/scheduling/src/actions/scheduleActivityCore.ts:24-34); scheduleEntryToActivity copies the original title and notes into the response (packages/types/src/interfaces/activity.interfaces.ts:299-315). This contradicts the shared schedule policy, which gives non-assignees only busy visibility for private entries and blanks title, notes, and work-item identity (packages/scheduling/src/lib/calendarAccess.ts:259-286,313-327). Thus a schedule manager viewing another user's activity board receives and renders private calendar details instead of Busy. The merged PR did not introduce the authorization defect, although its ActivityCard path makes the leaked description visible.

   **Suggested fix**
   Make the caller, not the selected target, the visibility principal. Resolve the caller's CalendarAccess and apply evaluateEntryAccess/applyEntryAccess, including masking, before converting both timed and ad-hoc schedule entries into activities. Preserve targetUserId only as an assignment filter.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
