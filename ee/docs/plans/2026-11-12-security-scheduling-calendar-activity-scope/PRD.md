# PRD — Apply record-scope authorization and masking across scheduling, calendar sync and activity feeds

- Slug: `security-scheduling-calendar-activity-scope`
- Date: `2026-11-12`
- Status: Draft
- Verbatim source findings: `source-findings.md` (10 cards, 14 findings). Do not edit that file.
- Standards: `docs/AI_coding_standards.md`. Use the existing shared helpers named below; do not write near-duplicates.

## Summary

Schedule entries are the one record type that inherits its sensitivity from somewhere else: an entry's title, notes and work-item reference are as sensitive as the ticket, task or interaction it points at, and its visibility on a calendar is further limited by calendar sharing and private-entry rules. `getScheduleEntries` and `getScheduleEntryById` already compose both decisions (calendar visibility, then the stored work item's read scope) and return a busy block when either says "not in full". Every other path that reads, writes, searches, signs or syncs a schedule entry (or a work item reached through a schedule or activity surface) re-implements a weaker version of that decision, or none.

This project makes the two-part decision (calendar access x work-item read scope) a single shared pipeline, a single shared mutation authorization built on the same decision, and applies both to every surface listed in the findings: the activity readers, the work-item pickers and time-sheet lookups, the client/interaction lookup actions, the ICS link signer, and inbound calendar sync.

## Problem

Each finding is a judgment with evidence, not proof (see "How to work each finding"). Grouped by the invariant they violate:

1. **The schedule read decision itself is too permissive** (the core of the project).
   - `scheduleEntryReadRules` turns every non-client-scope `ticket:read` template (own_or_assigned, assigned, managed, selected_boards, ...) into a null template, and a null template matches unconditionally, so a user limited by one of those ticket rules can read a calendar entry for a ticket the ticket policy denies (F011).
   - `unreadableScheduleEntryIds` / `isScheduleEntryReadable` drop "clientless" entries (ad hoc, non-billable, no work item) before the compiler runs, so a closed bundle that names no `schedule_entry` rule, or a direct `schedule_entry` rule such as `assigned`, never applies to them (F012).
2. **Schedule readers that bypass the pipeline.**
   - `getScheduleActivityEntries` (self case, no check at all) and `getScheduleActivityEntriesForUser` (loads every entry assigned to the target) return unmasked title, notes and work-item id to the assignee for out-of-scope work items and to a schedule manager for another user's private entries; the dateless ad hoc query and `collectProcessedActivities` have the same gap with the target user, not the caller, as the only principal (F002, F006, F014).
3. **Mutations that ignore the read scope.** `updateScheduleEntry` runs delegated commands before any check, never consults the work-item read scope, and returns the complete unprojected updated entry, so an entry the read path marks `can_edit: false` is still mutable and its hidden fields come back in the response (F004).
4. **Work-item surfaces that enumerate or disclose records the reader cannot read.** The work-item picker (project-task, ad hoc and interaction branches; the ticket branch is already narrowed on main), the time-sheet work-item lookup, and the activity ticket feed (including `ticket_resources.additional_user_id` as an independent read grant) return titles, descriptions, clients and contacts without the ticket/task policy (F005, F003, F013).
5. **Lookup actions with only coarse RBAC.** `getSchedulingClientById` and `getSchedulingInteractionById` return full client and interaction rows for any supplied id behind `client:read` / `interaction:read` only (F001).
6. **A signing oracle.** `generateICSLink` is exported from a `'use server'` file, so any authenticated caller can mint a valid signed public URL for any entry id; the public route then trusts the signature as sole authorization and emits title, notes, organizer and attendees. Busy-masked entries keep their `entry_id` (F007).
7. **Inbound calendar sync bypasses current authority.** Recurring occurrence cancel/exception/override and unmapped-occurrence delete skip the provider owner's current edit access and the archived-calendar rule; provider-controlled attendee emails and `alga-assigned-user-ids` add assignees without `canAssignUser`; `resolveConflict` merge applies caller-supplied data with a direct `ScheduleEntry.update` (F008, F009, F010).

## Goals

- One schedule entry read decision (calendar visibility composed with the stored work item's complete read policy) used by schedule reads, activity reads, mutation guards, ICS signing and inbound sync.
- One transaction-scoped schedule mutation authorization (calendar edit access, stored work-item read scope, added-assignee and target-calendar rules) used by `updateScheduleEntry` (native and delegated), sibling mutations, and inbound calendar sync.
- Activity feeds (schedule, ticket) take the authenticated viewer as the visibility principal on every path (web action, API-key aggregation, grouped view).
- Work-item pickers/lookups and the time-sheet lookup apply the same per-resource read authorization that lists and details use.
- No server action mints or returns a capability (signed link) or full record for an object the caller cannot fully read.
- Every finding is either fixed with a regression test that fails without the fix, or refuted with file:line evidence recorded in SCRATCHPAD.md.

## Non-goals

- Redesigning the authorization kernel, bundle templates or the calendar-sharing model.
- Changing what a legitimately authorized reader sees. A viewer whose policy does not restrict schedule entries must keep today's behavior and cost (`scope.restricted === false` stays a no-query fast path).
- Hardening the stale `CalendarSyncService` copies (`packages/integrations`, `server/src/services/calendar`); they are test-only and marked "do not fix bugs here".
- Audit logging, metrics, feature flags or rollout machinery for the new checks.
- Reworking the ICS file format or public route contract beyond what F007 requires.

## Users and primary flows

- MSP users whose authorization bundle restricts tickets or clients (own_or_assigned, managed, selected boards/clients, client portfolio): schedule calendar, dispatch, time sheets, activities page, work-item picker. They must see busy blocks (not details) for anything they cannot read, and must not be able to mutate such entries.
- Schedule managers (`user_schedule:update` / `read_all`) viewing another user's activities: busy-level visibility for private entries, same as the calendar.
- Technicians with edit on one calendar syncing it with Google/Outlook: inbound changes bounded by their current access.
- Email recipients opening the signed ICS link from an appointment email: unchanged.
- API-key / mobile callers of `/api/v1/activities`: same behavior as the web path, viewer resolved from the key's user.

## Shared mechanism

### 1. Schedule entry read decision (authorization layer)

Replace the "re-label the ticket rules and null what cannot be expressed" approach in `packages/authorization/src/scheduleEntryReadAuthorization.ts` with composition:

- An entry is readable in full when (a) calendar visibility says full (existing `evaluateEntryAccess`, unchanged) AND (b) its STORED work item passes that work item's own read authorization. The second leg dispatches by `work_item_type` to the existing resource authorizers rather than deriving a synthetic rule set: ticket via `createTicketReadScope` / `narrowTicketQueryToReadable` (list, batched SQL) and the row authorizer (`authorizeTicketRecordAccess`), project task via the project-task scope the project actions use, interaction and client-owned types via the client read scope (`resolveClientReadScope`, builtin work-item client resolvers). Batched SQL resolvers for lists, row resolvers for single entries, both driven by the same compiled policy, as the ticket list/detail pair already is.
- Direct `schedule_entry` rules (assigned, closed-baseline "does not name schedule_entry") are evaluated for every entry, with one exemption (F012): an entry with no work item type, or of type `ad_hoc` or `non_billable_category`, is readable by any user assigned to it (stored `schedule_entry_assignees` rows, tenant-scoped), whatever the bundle. That covers a closed bundle that does not name `schedule_entry`, "Single-client technician", and rules with an unsupported constraint. Other users' clientless entries follow the policy; private-entry and calendar-edit rules still apply. An entry with any other type but no `work_item_id` fails closed.
- A rule or template the SQL compiler cannot express falls back to the row facet for each entry (existing behavior) and never to "allow" (F011).
- The decision is made on stored data, never on the caller's already-projected view. `maskEntriesOutsideReadScope` keeps that contract and stays the single place an entry becomes a busy block.

Public API stays: `createScheduleEntryReadScope`, `unreadableScheduleEntryIds`, `isScheduleEntryReadable`, `maskEntriesOutsideReadScope`, `canReadScheduleEntry`. They gain the corrected semantics; callers do not change.

### 2. Viewer-aware schedule activity reader (scheduling domain)

Make `getScheduleActivityEntriesForUser` take the authenticated viewer and target: resolve the viewer's `CalendarAccess`, run `ScheduleEntry.getAll` with `buildVisibilityFilter`, apply `evaluateEntryAccess` / `applyEntryAccess`, then run `maskEntriesOutsideReadScope`, THEN filter by assignee (target) and map to activities. This is the same pipeline as `getScheduleEntries`, extracted so both call one function (a `readScheduleEntriesForViewer` core shared by calendar and activity readers). The dateless ad hoc query in `activityAggregationActions.ts` (`fetchAdHocEntriesForUser`) goes through the same function rather than a raw `schedule_entries` select. The self case is no longer exempt: masking applies to the assignee too when the work item is out of their scope. `getScheduleActivityEntries` passes `user`; `collectProcessedActivities` and `fetchScheduleActivities` thread the authenticated user (web `fetchUserActivities` and API `fetchUserActivitiesForApi` / grouped) down; `targetUserId` stays only an assignment filter.

### 3. Schedule mutation authorization (scheduling domain)

One transaction-scoped function (`authorizeScheduleEntryMutation`) that loads the stored master entry and returns allow/deny for a requested mutation: calendar edit access (`evaluateEntryAccess(...).canEdit`), stored work-item read scope (a masked entry is not mutable), `canAssignUser` for added assignees, `assertEditableGroupCalendar` for a target calendar, and the private-entry rule. It runs BEFORE the delegated command and before any native write, and every mutating action returns a projected view (`maskEntriesOutsideReadScope` / `maskEntry`) on success, never the raw stored row. `updateScheduleEntry`, `deleteScheduleEntry` and inbound sync call it. Inbound sync passes the provider owner as principal (resolved via `resolveProviderUserAccess` plus a read scope for that user) instead of a session user.

### 4. Work-item and activity lookups use the resource's own authorizer

No lookup builds its own visibility predicate. Tickets: `narrowTicketsToReadable` (picker, already used) or `createTicketReadScope` + `narrowTicketQueryToReadable` before pagination/count/union. Interactions and clients: `resolveClientReadScope` / `createClientScopeContext(...).permits`. Project tasks: the project-task read scope used by the project actions. Row lookups load the record, evaluate the kernel decision, and apply field projection before returning.

### 5. Capabilities are minted server-side only

Signing code is a non-action server-only module (the signing helpers already live in one, `appointmentIcsSigning.ts`, with an explicit "never use server" note); the exported `generateICSLink` becomes a plain server helper used by the trusted appointment-approval path, or is removed from the `'use server'` file. If a browser-side mint is genuinely needed, it authenticates and verifies full visibility of the exact entry (`canReadScheduleEntry` plus calendar `access === 'full'`) before signing.

## Per-area fix approach

### A. Authorization core (F011, F012, F015)
Rewrite `scheduleEntryReadRules` / `unreadableScheduleEntryIds` / `isScheduleEntryReadable` per Shared mechanism 1. Both bypass sites (the list path in `unreadableScheduleEntryIds` and the single-row path in `isScheduleEntryReadable`, used by `getScheduleEntryById` / `canReadScheduleEntry`) must change together and agree. Extend `packages/authorization/src/__tests__/scheduleEntryReadRules.test.ts` (and its DB-backed counterpart) with every ticket template (own_or_assigned, assigned, managed, selected_boards, same_client, client_portfolio, selected_clients), closed baseline, and direct `schedule_entry` rules against ticket-linked, project-task-linked, ad hoc, non-billable and no-work-item entries.

### B. Activity feeds (F002, F006, F013, F014, F015, F019)
Shared mechanism 2 for schedule. Recurrence handling in the activity reader: the read decision and mask are made on the stored master row (`original_entry_id ?? entry_id`, same resolution as the mutation guard), then applied to every expanded occurrence, so a virtual `_` occurrence id of a masked recurring series is masked in the feed exactly as the master is, and unmasked series stay unmasked (also update the `getScheduleActivityEntries` doc comment, lines 22-24, that documents 'No caller-private masking', to describe the masked semantics); for tickets move `fetchTicketActivities` onto `narrowTicketsToReadable`-style narrowing (coarse `ticket:read` plus compiled row policy, in SQL, before projection to `Activity`) and delete `ticket_resources.additional_user_id` as an independent read grant in the ticket activity path (`whereTicketOnUsersList` may keep it as a LIST-MEMBERSHIP rule for group membership, but membership never substitutes for read authorization; the read narrowing is applied on top). The ticket activity viewer is the authenticated user; with `targetUserId` set, tickets visible to the viewer and on the target's list. Audit the sibling feeds (project, opportunity, time entry) for the same gap and record the result (F019).

### C. Work-item lookups (F005, F003, F001)
- `searchPickerWorkItems`: keep ticket narrowing; add project-task narrowing, ad hoc branch via the shared schedule read decision (or restrict to the viewer's own ad hoc entries per calendar rules), and interaction narrowing via client read scope. Narrow before the union, count and pagination.
- Time-sheet readers (`fetchWorkItemsForTimeSheet` and both `fetchTimeEntriesForTimeSheet` actions): authorize the time entries and their referenced work items as one operation (Shared mechanism 4). An entry the reader cannot read comes back as an anonymous placeholder that keeps its hours and nothing that identifies the work, and counts in totals. Placeholders are display-only on screen; sheet-level submit and approval still work. `submitTimeSheet` covers every entry on the sheet. Operational entries hidden from non-owners stay absent.
- `getSchedulingClientById` / `getSchedulingInteractionById`: one record-aware lookup boundary replacing `assertInternalReadAccess`. Load the candidate, evaluate the client / interaction read decision through the kernel (`createClientScopeContext(...).permits('client', id)`, interaction via `resolveClientReadScope`), and apply field projection (redactions) before returning; both actions use that boundary. Keep the internal-only user_type rule.

### D. Mutations (F004, F016, F017)
`updateScheduleEntry`: call `authorizeScheduleEntryMutation` before `scheduleSeam.delegate(...)` and before the native write, using the stored entry (resolve virtual `_` ids to the master). Deny when the read scope masks the entry, including when the id is a virtual recurrence occurrence id (resolved to the master first, so it cannot bypass the mask check). Return a projected entry identical to what `getScheduleEntryById` returns for the same viewer. Apply the same guard to `deleteScheduleEntry` and any other action that mutates by entry id (F017 verifyFirst).

### E. ICS link (F007)
Shared mechanism 5. Update `server/src/test/unit/appointmentHelpers.test.ts` and the approval flow import. Verify while here: token has no expiry or tenant binding; the public route's unscoped lookup only runs after verification (keep). Do not widen the token's authority.

### F. Inbound calendar sync, live copy only (F008, F009, F010, F018)
In `ee/packages/calendar/src/lib/services/calendar/CalendarSyncService.ts` add one private authorization step used by every inbound mutation path: reload provider owner, entry (master), calendar archived state and `evaluateEntryAccess`; refuse unless `canEdit`.
- F008: apply it in `cancelSeriesOccurrence`, `applySeriesException` (before adding an exception or creating/updating/deleting an override), the unmapped-occurrence delete in `handleInboundExternalDelete` (before `addMasterException`), and move the archived-calendar check ahead of the `syncSeriesInstance` dispatch.
- F009: after resolving provider-owner access, diff incoming assignees against the existing set and require `canAssignUser` for every ADDED user; on failure keep the existing authorized set (default) or reject the assignment change; never write the unauthorized assignee. Also ignore `alga-assigned-user-ids` ids the provider owner could not assign.
- F010: `resolveConflict` resolves the provider owner's current access first, rejects archived or non-editable entries, and applies this guard to every resolution (`alga`, `external` and `merge`) so a revoked editor cannot force either direction, routes merge data through the schedule mutation authorization (allow-listed fields, added-assignee and target-calendar checks) instead of a direct `ScheduleEntry.update`; also ensure a revoked editor cannot drive an entry into the `conflict` state (evaluate `canEdit` before conflict detection writes).

## Ordering and risk

1. Land the authorization-core correction (A) first. It tightens what restricted users see: entries previously shown in full because their ticket template was dropped (or because they were clientless) become busy blocks. Expect existing tests that pin the old behavior to change; verify each change is intentional.
2. Then the shared pipeline extraction (B part 1) and mutation authorization (D). These are refactors behind existing public actions; keep return shapes.
3. Lookup/picker changes (C) can proceed in parallel; they touch separate files.
4. ICS (E) changes an exported action signature or removes it: grep all importers (`appointmentRequestManagementActions.ts`, tests) in the same change.
5. Calendar sync (F) last; it depends on the mutation authorization and must keep legitimate behaviors: an unrestricted editor's inbound edits still apply; an archived calendar still freezes; revoked editor's changes are skipped with a mapping note and the Alga value re-pushed (existing `rePushEntryId` behavior), not an error loop.
6. Performance: restricted readers add one batched query per request (existing `unreadableScheduleEntryIds`); unrestricted readers add none. Activity reads previously did one query per feed and now share the schedule read pipeline; keep a single policy resolution per request via the shared `RequestLocalAuthorizationCache`.
7. No migrations are expected. If the work-item leg for project tasks needs a new SQL hook, put it in the authorization package, not in a migration.
8. Legitimate callers that could break: schedule managers who rely on seeing another user's private entry titles in the activities board (policy says busy only); users who relied on the picker to find interactions/tasks outside their scope; email clients that call the ICS action directly (none in repo).

## Data / API / Integrations

- Server actions touched: `updateScheduleEntry`, `deleteScheduleEntry`, `getScheduleActivityEntries`, `fetchActivities` family, `searchPickerWorkItems`, `fetchWorkItemsForTimeSheet`, `getSchedulingClientById`, `getSchedulingInteractionById`, `generateICSLink`, calendar `resolveConflict` action.
- REST: `/api/v1/activities` (API-key principal must reach the viewer-aware readers; the identity-explicit core exists precisely because `withAuth` is null under API-key auth, so pass the key's user explicitly).
- Return shapes stay; fields of masked entries/records become the existing busy projection (`title: 'Busy'`, empty notes, null work item).
- No schema changes.

## Security / Permissions

This whole plan is the security change. Principles: authorize on stored data; decide per record with the resource's own policy; the viewer, never the target, is the principal; deny by default when a rule cannot be expressed or a record cannot be resolved; never return an unprojected record; never mint a capability for an object the caller cannot fully read.

## Observability

Out of scope (see Non-goals).

## Rollout / Migration

No flags and no data migration. Behavior tightens for restricted users only; unrestricted users and tenants with no published authorization assignment are untouched (the tenant probe fast path is retained).

## Open Questions

See SCRATCHPAD.md (F003 placeholder vs drop, F007 browser-side mint, F009 reject vs preserve).

## How to work each finding

Every finding in `features.json` is a judgment with evidence, not proof. The implementer confirms it by reading the code at the cited location on current `origin/main`, then either (a) fixes it and adds a regression test that fails without the fix, or (b) records in SCRATCHPAD.md why it is not real (file:line fact). Features marked `verifyFirst: true` looked fully or partly fixed on `origin/main` when this plan was written (see SCRATCHPAD.md "Per-finding status") and must be re-confirmed first; none may be dropped without that recorded evidence. The findings were written against earlier merge commits and `main` has moved.

## Acceptance Criteria (Definition of Done)

- Every F001-F014 closed: fixed with a behavioral regression test that fails without the fix, or refuted with pinned code evidence in SCRATCHPAD.md.
- A user whose bundle restricts tickets by ANY template (own_or_assigned, assigned, managed, selected_boards, same_client, client_portfolio, selected_clients) sees a busy block, not title/notes/work_item_id, for a calendar entry linked to a ticket the ticket policy denies, in `getScheduleEntries`, `getScheduleEntryById`, `getScheduleActivityEntries`, the activities feed (including the ad hoc path) and dispatch.
- A closed bundle that does not name `schedule_entry`, and a direct `schedule_entry` rule, apply to other users' ad hoc, non-billable and no-work-item entries. A user's own such entries stay readable, editable and deletable.
- Submitting a time sheet marks every entry `SUBMITTED`; entries the viewer cannot read show as anonymous rows with their hours.
- `updateScheduleEntry` (delegated and native) denies a mutation of an entry the viewer sees as masked and returns a projected entry; same for delete.
- Schedule manager viewing another user's activities receives Busy-level private entries; ticket activities require `ticket:read` and the ticket row policy; `additional_user_id` is not a read grant.
- Picker, time-sheet lookup, client and interaction lookups never return a record the corresponding detail endpoint would deny.
- `generateICSLink` is not callable as a server action by an arbitrary authenticated user; a busy-only user cannot obtain a signed URL for an entry.
- Inbound occurrence cancel/exception/override/delete, attendee-driven assignee additions and conflict merge are all bounded by the provider owner's CURRENT calendar edit access, archived state and `canAssignUser`.
- DB-backed tests exercise the above against a migrated schema; existing schedule, activity and calendar-sync suites pass.

## Source cards

| Card id | Original title | Original PR |
| --- | --- | --- |
| `1ce7dad7-655e-5ccc-8102-99eda5872305` | Security: authz in assertInternalReadAccess | https://github.com/Nine-Minds/alga-psa/pull/4306 |
| `75bd5a62-6cbb-59aa-a4a6-e06ea14c6bd9` | Security: authz in getScheduleActivityEntries | https://github.com/Nine-Minds/alga-psa/pull/4294 |
| `4a9611eb-c8e7-5f21-838e-573a055e0f1e` | Security: authz in fetchWorkItemsForTimeSheet | https://github.com/Nine-Minds/alga-psa/pull/4294 |
| `edd9e293-2c3e-5f14-945b-b33f029abc34` | Security: authz in updateScheduleEntry | https://github.com/Nine-Minds/alga-psa/pull/4294 |
| `721e809d-0dbf-51f8-b068-7c79e9ad7330` | Security: authz in searchPickerWorkItems | https://github.com/Nine-Minds/alga-psa/pull/4205 |
| `115cd771-83d3-5d2a-8b06-006709a7e3db` | Security: authz in getScheduleActivityEntriesForUser | https://github.com/Nine-Minds/alga-psa/pull/4217 |
| `90c832ce-9c0b-53d6-82fe-a57aea856e3c` | Security: authz in generateICSLink | https://github.com/Nine-Minds/alga-psa/pull/4214 |
| `835d3292-e1e1-5180-8f28-dec16398d67a` | Security: 3 findings in CalendarSyncService.ts | https://github.com/Nine-Minds/alga-psa/pull/4228 |
| `9668d849-8e52-5db4-9f15-88d2fbfe8147` | Security: 2 findings in scheduleEntryReadAuthorization.ts | https://github.com/Nine-Minds/alga-psa/pull/4294 |
| `37b8efb9-0af5-53f4-8251-2298f1dc9468` | Security: 2 findings in activityAggregationActions.ts | https://github.com/Nine-Minds/alga-psa/pull/4235 |
