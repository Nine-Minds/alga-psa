# Scratchpad — Workflow Scheduling Actions Calendar Sync Events

## Key Code Locations

- `shared/workflow/runtime/actions/businessOperations/scheduling.ts`
  - `scheduling.assign_user` (L375–L517): inserts directly into `schedule_entries` and `schedule_entry_assignees`.
  - `scheduling.create_entry` (L523–L675): inserts directly into `schedule_entries` and `schedule_entry_assignees`.
  - `scheduling.reschedule` (L855–L1064): calls `ScheduleEntry.update(...)`, publishes `APPOINTMENT_RESCHEDULED` inline inside `withTenantTransaction`.
  - `scheduling.reassign` (L1066–L1214): calls `ScheduleEntry.update(...)`, has early no-op return when `no_op_if_already_assigned && isSameUserSet`, publishes `APPOINTMENT_ASSIGNED` inline inside `withTenantTransaction`.
  - `scheduling.cancel` (L1216–L1328): calls `ScheduleEntry.update(..., { status: 'cancelled' })`, publishes `APPOINTMENT_CANCELED` inline inside `withTenantTransaction`.
  - `scheduling.complete` (L1330–L1444): calls `ScheduleEntry.update(..., { status: 'completed' })`, publishes `APPOINTMENT_COMPLETED` inline inside `withTenantTransaction`.
  - `publishWorkflowDomainEvent` (L340–L367): currently typed only for `APPOINTMENT_*`, uses dynamic `await import('@alga-psa/event-bus/publishers')` to keep the workflow worker bundle free of static event-bus imports.
- `shared/workflow/streams/domainEventBuilders/scheduleEntryEventBuilders.ts`
  - Defines `buildScheduleEntryCreatedPayload`, `buildScheduleEntryUpdatedPayload`, `buildScheduleEntryDeletedPayload`.
  - Needs optional `workflowRunId?: string` and `workflowLineage?: string[]` on `ScheduleEntryEventParams`.
- `packages/event-schemas/src/schemas/domain/commonEventPayloadSchemas.ts` (L43–L54) & `packages/event-schemas/src/schemas/domain/schedulingEventSchemas.ts` (L161–L177)
  - `scheduleEntryEventPayloadSchema` already extends `BaseDomainEventPayloadSchema`, which already accepts `workflowRunId` and `workflowLineage`.
- `ee/packages/calendar/src/lib/eventBus/subscribers/calendarSyncSubscriber.ts`
  - `handleScheduleEntryCreated` (L27–L136): reads `changes?.assignedUserIds || []` — if missing/empty, it skips sync entirely! Calls `syncService.syncScheduleEntryToExternal(entryId, provider.id)` which runs `ScheduleEntry.get(knex, tenant, entryId)` on a pooled connection.
  - `handleScheduleEntryUpdated` (L141–L250+): reads `changes?.after?.assignedUserIds || []` and `changes?.before?.assignedUserIds || []`. Uses `userWasAssigned && !userIsAssigned` to call `syncService.removeProviderCopy(entryId, provider.id)`.
- `packages/search/src/indexers/schedule_entry.ts`
  - Subscribes to `SCHEDULE_ENTRY_CREATED`, `SCHEDULE_ENTRY_UPDATED`, `SCHEDULE_ENTRY_DELETED`; queries `schedule_entries` + `schedule_entry_assignees` by `entry_id`.
- `packages/scheduling/src/actions/scheduleActions.ts`
  - Reference implementation for `sanitizeScheduleEntryForEvent` (L1336–L1362) and `buildScheduleEntryCreatedPayload` / `buildScheduleEntryUpdatedPayload` calls (L322–L325, L685–L689).
- `packages/co-managed/src/nativeScheduleCommand.ts` (L194–L203)
  - Reference pattern for recurring occurrence splits: when `saved.entry_id !== row.entry_id`, emit `SCHEDULE_ENTRY_UPDATED` for `row.entry_id` (master) and `SCHEDULE_ENTRY_CREATED` for `saved.entry_id` (new exception or future series).
- `shared/workflow/runtime/actions/businessOperations/shared.ts` (L309–L334)
  - `withTenantTransaction` already wraps in `withTransaction` from `@alga-psa/db` specifically so `registerAfterCommit(tx.trx, ...)` hooks flush after commit. It also passes `workflowId` and `lineage` on `tx`.
- `services/workflow-worker/src/v2/WorkflowRuntimeV2EventStreamWorker.ts` (L416–L450)
  - Reads `payload.workflowLineage` and blocks re-triggering any workflow whose ID is already in the lineage (`lineage_loop_guard`).

## Important Gotchas Discovered

1. **Test mock in `businessOperations.scheduling.db.test.ts` (L32–L45):**
   - Currently mocks `withTenantTransaction` using raw `runtimeState.db.transaction(...)` instead of `withTransaction(runtimeState.db, ...)` from `@alga-psa/db`, and omits `workflowId` / `lineage` from the `tx` object.
   - Raw `knex.transaction` does NOT flush `registerAfterCommit` hooks! Updating the mock to use `withTransaction` (and populating `workflowId` and `lineage`) is mandatory so the DB test exercises real post-commit flushing and rollback suppression.
2. **CamelCase `assignedUserIds` is mandatory in `changes`:**
   - `calendarSyncSubscriber` reads `changes.assignedUserIds` on `SCHEDULE_ENTRY_CREATED` and `changes.before.assignedUserIds` / `changes.after.assignedUserIds` on `SCHEDULE_ENTRY_UPDATED`. Passing snake_case `assigned_user_ids` would silently skip Outlook/Google sync.
3. **Virtual occurrence IDs (`<masterId>_<timestamp>`):**
   - `CalendarSyncService.syncScheduleEntryToExternal` calls `ScheduleEntry.get(knex, tenant, entryId)` which expects a real UUID `entry_id`, not a virtual occurrence reference. Always publish real persisted UUIDs (`masterEntryId` for the updated master, `updatedEntry.entry_id` for the updated/created row).
   - For a `single` or `future` split on a virtual occurrence, double-check that `before.assigned_user_ids` (loaded from the virtual occurrence, which inherits the master's assignees) is used for the master's `SCHEDULE_ENTRY_UPDATED` `before`/`after` snapshot so `calendarSyncSubscriber` sees the master's assignees and updates the recurring series in Outlook/Google.
4. **Contract test registration:**
   - `server/src/test/unit/workflow-event-contracts/contracts/workerSchemaEvents.ts` tracks publish sites for `SCHEDULE_ENTRY_CREATED` and `SCHEDULE_ENTRY_UPDATED`. Add the new `scheduling.ts` sites there and run the workflow event contract test suite.
