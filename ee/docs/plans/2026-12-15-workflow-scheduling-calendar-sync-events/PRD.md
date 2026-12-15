# PRD — Workflow Scheduling Actions Emit Schedule Entry Events for Calendar Sync

- Slug: `2026-12-15-workflow-scheduling-calendar-sync-events`
- Date: `2026-12-15`
- Status: Draft

## Summary

Workflow business-operation actions that create or update schedule entries (`scheduling.create_entry`, `scheduling.assign_user`, `scheduling.reschedule`, `scheduling.reassign`, `scheduling.cancel`, and `scheduling.complete`) currently persist rows to `schedule_entries` and `schedule_entry_assignees` without publishing `SCHEDULE_ENTRY_CREATED` or `SCHEDULE_ENTRY_UPDATED` on the event bus. Because outbound calendar synchronization (e.g., Microsoft Outlook / Google Calendar via `calendarSyncSubscriber`), search indexing (`scheduleEntryIndexer`), and `SCHEDULE_ENTRY_*` workflow triggers listen for those events, workflow-created and workflow-updated schedule entries silently skip automatic external calendar sync and require manual sync.

This change publishes `SCHEDULE_ENTRY_CREATED` and `SCHEDULE_ENTRY_UPDATED` after transaction commit via `registerAfterCommit` from all mutating workflow scheduling actions, includes the `changes` shape expected by downstream subscribers, carries workflow provenance (`workflowRunId` and `workflowLineage`) to prevent self-trigger loops, and moves the existing `APPOINTMENT_*` publications in those actions onto `registerAfterCommit` as well.

## Problem

1. **Missing creation events:** In `shared/workflow/runtime/actions/businessOperations/scheduling.ts`, both `scheduling.assign_user` and `scheduling.create_entry` insert directly into `schedule_entries` and `schedule_entry_assignees` inside `withTenantTransaction` and never publish `SCHEDULE_ENTRY_CREATED`.
2. **Missing update events:** `scheduling.reschedule`, `scheduling.reassign`, `scheduling.cancel`, and `scheduling.complete` call `ScheduleEntry.update(...)` and conditionally publish `APPOINTMENT_*` events, but never publish `SCHEDULE_ENTRY_UPDATED`.
3. **Pre-commit publication risk:** The existing `APPOINTMENT_*` publications in `scheduling.reschedule`, `scheduling.reassign`, `scheduling.cancel`, and `scheduling.complete` execute inside `withTenantTransaction` before the transaction commits. Consumers that read `schedule_entries` on a separate pooled connection (such as `calendarSyncSubscriber` calling `ScheduleEntry.get` and `scheduleEntryIndexer` calling `loadOne`) can miss uncommitted writes, and a late rollback would still have emitted events.
4. **Loop protection:** Once workflow scheduling actions emit `SCHEDULE_ENTRY_CREATED` and `SCHEDULE_ENTRY_UPDATED`, any workflow triggered by those events needs `workflowLineage` on the payload so `WorkflowRuntimeV2EventStreamWorker`'s `lineage_loop_guard` prevents infinite self-trigger loops.

## Goals

- Every schedule entry created by `scheduling.create_entry` or `scheduling.assign_user` automatically publishes `SCHEDULE_ENTRY_CREATED` after transaction commit with `changes.assignedUserIds` and `changes.after`, triggering automatic outbound calendar sync and search indexing just like manual UI creation.
- Every schedule entry updated by `scheduling.reschedule`, `scheduling.reassign`, `scheduling.cancel`, or `scheduling.complete` automatically publishes `SCHEDULE_ENTRY_UPDATED` after transaction commit with `changes.before`, `changes.after` (including camelCase `assignedUserIds` on both snapshots so unassignments remove external copies), and `changes.updateType`.
- Recurring occurrence splits (`recurrence_scope: 'single'` or `'future'` producing a new persisted `entry_id` different from the master) publish both `SCHEDULE_ENTRY_UPDATED` for the master entry and `SCHEDULE_ENTRY_CREATED` for the newly created entry.
- All event emissions from `scheduling.ts` (new `SCHEDULE_ENTRY_*` and existing `APPOINTMENT_*`) run via `registerAfterCommit`, so rolled-back transactions never publish events and subscribers always read committed data.
- Workflow provenance (`workflowRunId` and `workflowLineage`) is carried on emitted `SCHEDULE_ENTRY_*` payloads to prevent workflow trigger loops.

## Non-goals

- Adding a new `scheduling.delete_entry` workflow action or changing `SCHEDULE_ENTRY_DELETED` behavior.
- Changing calendar provider sync rules, OAuth/Graph adapters, or `CalendarSyncService` internals (the existing EE subscriber already consumes `SCHEDULE_ENTRY_CREATED` and `SCHEDULE_ENTRY_UPDATED`).
- Introducing new database migrations, feature flags, or UI changes.
- Adding `APPOINTMENT_CREATED` / `TECHNICIAN_DISPATCHED` / `CAPACITY_THRESHOLD_REACHED` emission to `scheduling.create_entry` or `scheduling.assign_user` unless already emitted by those actions.

## Users and Primary Flows

1. **Automated ticket scheduling with Outlook/Google sync:** An MSP configures a workflow (e.g., triggered on `TICKET_CREATED`) that calls `scheduling.create_entry` or `scheduling.assign_user`. After commit, `SCHEDULE_ENTRY_CREATED` fires with `changes.assignedUserIds`, and `calendarSyncSubscriber` automatically pushes the new entry to each assigned technician's active `to_external` / `bidirectional` calendar provider without requiring manual sync.
2. **Automated reschedule, reassignment, cancellation, or completion:** A workflow updates an existing entry using `scheduling.reschedule`, `scheduling.reassign`, `scheduling.cancel`, or `scheduling.complete`. After commit, `SCHEDULE_ENTRY_UPDATED` fires with `before` and `after` snapshots (including `assignedUserIds`). `calendarSyncSubscriber` updates the external calendar event for assigned users and removes provider copies for any unassigned users.
3. **No-op reassignment:** `scheduling.reassign` called with `no_op_if_already_assigned: true` when the assignee set is unchanged returns early (`changed: false`) and emits no `SCHEDULE_ENTRY_UPDATED` event.
4. **Recurring occurrence split:** A workflow reschedules, reassigns, cancels, or completes a virtual occurrence (`<masterId>_<timestamp>`) with `recurrence_scope: 'single'` or `'future'`. The master entry's recurrence pattern updates (`SCHEDULE_ENTRY_UPDATED` for `masterEntryId`) and the newly created exception/series entry is synced (`SCHEDULE_ENTRY_CREATED` for `updatedEntry.entry_id`).
5. **Chained workflows without loops:** A workflow triggered by `SCHEDULE_ENTRY_CREATED` or `SCHEDULE_ENTRY_UPDATED` that invokes a scheduling action cannot re-trigger itself because the emitted payload includes `workflowRunId` and `workflowLineage: [...tx.lineage, tx.workflowId]`.

## UX / UI Notes

No UI changes are required. Workflow-created and workflow-updated schedule entries will begin syncing automatically to connected calendars through the existing calendar sync pipeline.

## Requirements

### Functional Requirements

1. **Builder provenance support (`shared/workflow/streams/domainEventBuilders/scheduleEntryEventBuilders.ts`):**
   - Extend `ScheduleEntryEventParams` to accept optional `workflowRunId?: string` and `workflowLineage?: string[]`.
   - Include `workflowRunId` and `workflowLineage` on the returned payload when provided (both fields are already defined on `BaseDomainEventPayloadSchema` in `packages/event-schemas/src/schemas/domain/commonEventPayloadSchemas.ts`).
2. **Snapshot and publisher helper (`shared/workflow/runtime/actions/businessOperations/scheduling.ts`):**
   - Widen `publishWorkflowDomainEvent` to accept `'SCHEDULE_ENTRY_CREATED' | 'SCHEDULE_ENTRY_UPDATED'` in addition to the existing `'APPOINTMENT_*'` event types.
   - Add a `toScheduleEntryEventSnapshot(entry: SchedulingEntrySummary)` helper matching the shape used by `sanitizeScheduleEntryForEvent` in `packages/scheduling/src/actions/scheduleActions.ts`:
     ```ts
     {
       id: entry.entry_id,
       title: entry.title,
       scheduledStart: entry.scheduled_start,
       scheduledEnd: entry.scheduled_end,
       status: entry.status,
       workItemId: entry.work_item_id ?? null,
       workItemType: entry.work_item_type ?? null,
       isRecurring: entry.is_recurring,
       assignedUserIds: entry.assigned_user_ids,
       isPrivate: entry.is_private,
     }
     ```
   - Add a helper that queues domain event publication through `registerAfterCommit(tx.trx, async () => { ... }, label)` from `@alga-psa/db`, preserving best-effort error isolation so a bus outage never fails a committed workflow action.
3. **Create actions (`scheduling.assign_user`, `scheduling.create_entry`):**
   - Register an after-commit publication of `SCHEDULE_ENTRY_CREATED` built via `buildScheduleEntryCreatedPayload`:
     - `entryId`: the inserted `entry_id`
     - `userId`: `tx.actorUserId`
     - `changes`: `{ after: toScheduleEntryEventSnapshot(createdEntry), assignedUserIds }`
     - `workflowRunId`: `ctx.runId`
     - `workflowLineage`: `[...tx.lineage, tx.workflowId]`
     - `idempotencyKey`: `schedule_entry_created:${entryId}`
4. **Update actions (`scheduling.reschedule`, `scheduling.reassign`, `scheduling.cancel`, `scheduling.complete`):**
   - Do not publish any event when `scheduling.reassign` returns early on `no_op_if_already_assigned` (`changed: false`).
   - Derive `masterEntryId = before.original_entry_id ?? (input.entry_id.includes('_') ? input.entry_id.split('_')[0] : before.entry_id)` (specifically, the persisted master UUID when `input.entry_id` is a virtual occurrence).
   - When `updatedEntry.entry_id === masterEntryId` (in-place update): register an after-commit publication of `SCHEDULE_ENTRY_UPDATED` built via `buildScheduleEntryUpdatedPayload`:
     - `entryId`: `updatedEntry.entry_id`
     - `userId`: `tx.actorUserId`
     - `changes`: `{ before: toScheduleEntryEventSnapshot(before), after: toScheduleEntryEventSnapshot(updatedEntry), updateType: toRecurrenceScope(recurrenceScope) }`
     - `workflowRunId`: `ctx.runId`
     - `workflowLineage`: `[...tx.lineage, tx.workflowId]`
   - When `updatedEntry.entry_id !== masterEntryId` (recurring occurrence split via `single` or `future`): register after-commit publications for BOTH:
     1. `SCHEDULE_ENTRY_UPDATED` for `masterEntryId` (with `before` and `after` snapshots carrying the master's `assignedUserIds` and `updateType: toRecurrenceScope(recurrenceScope)`).
     2. `SCHEDULE_ENTRY_CREATED` for `updatedEntry.entry_id` (with `changes: { after: toScheduleEntryEventSnapshot(updatedEntry), assignedUserIds: updatedEntry.assigned_user_ids }`).
     Both carry `workflowRunId` and `workflowLineage`.
   - Move existing `APPOINTMENT_RESCHEDULED`, `APPOINTMENT_ASSIGNED`, `APPOINTMENT_CANCELED`, and `APPOINTMENT_COMPLETED` publications in these four actions into `registerAfterCommit` as well so they share the same post-commit guarantee.
5. **Contract and DB-backed tests:**
   - Update `shared/workflow/runtime/actions/__tests__/businessOperations.scheduling.db.test.ts` so its `withTenantTransaction` mock delegates to `withTransaction` from `@alga-psa/db` (ensuring `registerAfterCommit` hooks flush on commit and do not fire on rollback) and supplies `workflowId` and `lineage` on `tx`.
   - Add DB-backed assertions covering create actions, update actions, no-op reassign, recurring split, rollback silence, and `workflowRunId`/`workflowLineage` provenance.
   - Register the workflow scheduling publish sites in `server/src/test/unit/workflow-event-contracts/contracts/workerSchemaEvents.ts` under `SCHEDULE_ENTRY_CREATED` and `SCHEDULE_ENTRY_UPDATED`.
   - Verify payload compatibility with `ee/packages/calendar/src/lib/eventBus/subscribers/calendarSyncSubscriber.ts` (including create sync and update/unassignment handling).

### Non-functional Requirements

- **CE / EE boundary:** All runtime changes live in CE (`shared/workflow/`). No CE code may import from `ee/`. EE calendar sync works automatically through the existing `SCHEDULE_ENTRY_CREATED` / `SCHEDULE_ENTRY_UPDATED` event-bus subscription.
- **Worker-bundle safety:** Keep the existing dynamic `await import('@alga-psa/event-bus/publishers')` pattern in `scheduling.ts` so the Temporal workflow worker graph avoids static event-bus coupling.
- **Atomicity & fault isolation:** Events never emit on transaction rollback; event-bus errors inside after-commit callbacks are caught and never fail the workflow action.

## Data / API / Integrations

- No database schema or migration changes.
- Uses existing `SCHEDULE_ENTRY_CREATED` (`payload.ScheduleEntryCreated.v1`) and `SCHEDULE_ENTRY_UPDATED` (`payload.ScheduleEntryUpdated.v1`) schemas from `@alga-psa/event-schemas`.
- Existing consumers that immediately benefit:
  - `ee/packages/calendar/src/lib/eventBus/subscribers/calendarSyncSubscriber.ts` (reads `changes.assignedUserIds` on create; `changes.before.assignedUserIds` and `changes.after.assignedUserIds` on update; queries `ScheduleEntry.get` post-commit).
  - `packages/search/src/indexers/schedule_entry.ts` (queries `schedule_entries` + `schedule_entry_assignees` by `entryId` post-commit).
  - `services/workflow-worker/src/v2/WorkflowRuntimeV2EventStreamWorker.ts` (checks `payload.workflowLineage` for loop prevention).

## Security / Permissions

- Unchanged RBAC checks (`user_schedule:create` / `user_schedule:update`) and technician eligibility / human-work assignee guards run inside the transaction before commit; failed permission checks roll back and emit no events.
- `calendarSyncSubscriber` re-evaluates provider-owner visibility (`evaluateEntryAccess`) inside `CalendarSyncService.syncScheduleEntryToExternal` before exporting to any external calendar.

## Observability

- Existing `calendarSyncSubscriber` info/warn/error logs and `writeRunAudit` audit records remain unchanged. No new metrics or log channels required.

## Rollout / Migration

- Zero migrations and zero tenant configuration changes. Tenants with active user-level calendar sync (`to_external` or `bidirectional`) will automatically sync workflow-created and workflow-updated schedule entries upon deployment.

## Open Questions

None. All payload contracts, subscriber requirements, `withTenantTransaction` after-commit mechanics, and `workflowLineage` loop-guard semantics were verified against `main`.

## Acceptance Criteria (Definition of Done)

- [ ] `scheduling.create_entry` and `scheduling.assign_user` publish `SCHEDULE_ENTRY_CREATED` after commit with `changes.assignedUserIds`, `changes.after`, `workflowRunId`, and `workflowLineage`.
- [ ] `scheduling.reschedule`, `scheduling.reassign`, `scheduling.cancel`, and `scheduling.complete` publish `SCHEDULE_ENTRY_UPDATED` after commit with `changes.before`, `changes.after` (including `assignedUserIds`), `changes.updateType`, `workflowRunId`, and `workflowLineage`.
- [ ] Recurring splits (`single` / `future` yielding a new persisted `entry_id`) emit `SCHEDULE_ENTRY_UPDATED` for the master entry and `SCHEDULE_ENTRY_CREATED` for the new entry.
- [ ] `scheduling.reassign` no-op (`changed: false`) and rolled-back / rejected transactions publish zero events.
- [ ] Existing `APPOINTMENT_*` events in `scheduling.ts` also publish via `registerAfterCommit`.
- [ ] DB-backed scheduling action tests, workflow event contract tests, and calendar sync subscriber compatibility tests pass.
- [ ] CE tests and typecheck pass with no CE→EE imports introduced.
