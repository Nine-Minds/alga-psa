import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb, withTransaction } from '@alga-psa/db';
import ScheduleEntry from '../../../../models/scheduleEntry';

import { createTestDbConnection, createTenant, createUser, createServiceUser } from './_dbTestUtils';

const SCHEMA_INTROSPECTION_TENANT = '__workflow_scheduling_db_test_schema__';

function tenantTable(db: Knex, tenantId: string, table: string) {
  return tenantDb(db, tenantId).table(table);
}

function unscopedTable(db: Knex, table: string, reason: string) {
  return tenantDb(db, SCHEMA_INTROSPECTION_TENANT).unscoped(table, reason);
}

const runtimeState = vi.hoisted(() => ({
  db: null as Knex | null,
  tenantId: '',
  actorUserId: '',
  workflowId: '00000000-0000-4000-8000-0000000000aa',
  lineage: ['00000000-0000-4000-8000-0000000000bb'] as string[],
  deniedPermissions: new Set<string>(),
  publishedEvents: [] as Array<Record<string, unknown>>,
}));

vi.mock('../businessOperations/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../businessOperations/shared')>();

  return {
    ...actual,
    withTenantTransaction: async (_ctx: any, fn: any) => {
      if (!runtimeState.db) {
        throw new Error('DB unavailable for test runtime state');
      }

      // withTransaction (not a raw db.transaction) so registerAfterCommit hooks flush on commit and drop on rollback.
      return withTransaction(runtimeState.db, async (trx) => {
        await trx.raw(`select set_config('app.current_tenant', ?, true)`, [runtimeState.tenantId]);
        return fn({
          tenantId: runtimeState.tenantId,
          actorUserId: runtimeState.actorUserId,
          workflowId: runtimeState.workflowId,
          lineage: runtimeState.lineage,
          trx,
        });
      });
    },
    requirePermission: async (ctx: any, _tx: any, permission: { resource: string; action: string }) => {
      const key = `${permission.resource}:${permission.action}`;
      if (!runtimeState.deniedPermissions.has(key)) return;
      throw {
        category: 'ActionError',
        code: 'PERMISSION_DENIED',
        message: `Missing permission ${key}`,
        details: { permission: key },
        nodePath: ctx?.stepPath ?? 'steps.scheduling-action',
        at: new Date().toISOString(),
      };
    },
  };
});

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async (event: Record<string, unknown>) => {
    runtimeState.publishedEvents.push(event);
  }),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import { getActionRegistryV2 } from '../../registries/actionRegistry';
import { registerSchedulingActions } from '../businessOperations/scheduling';

function getAction(actionId: string) {
  const action = getActionRegistryV2().get(actionId, 1);
  if (!action) throw new Error(`Missing action ${actionId}@1`);
  return action;
}

function actionCtx(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    runId: uuidv4(),
    stepPath: 'steps.scheduling-action',
    idempotencyKey: uuidv4(),
    attempt: 1,
    nowIso: () => new Date().toISOString(),
    env: {},
    tenantId: runtimeState.tenantId,
    ...overrides,
  };
}

async function invokeAction(actionId: string, input: Record<string, unknown>, ctxOverrides: Record<string, unknown> = {}) {
  const action = getAction(actionId);
  const parsedInput = action.inputSchema.parse(input);
  return action.handler(parsedInput, actionCtx(ctxOverrides) as any);
}

async function ensureTechnicianRole(db: Knex, tenantId: string, userId: string): Promise<void> {
  const roleId = uuidv4();
  const nowIso = new Date().toISOString();

  const roleColumns = await unscopedTable(db, 'information_schema.columns', 'schema introspection for scheduling role fixture')
    .select('column_name')
    .where({ table_schema: 'public', table_name: 'roles' });
  const roleColumnSet = new Set(roleColumns.map((row: { column_name: string }) => row.column_name));

  const roleRow: Record<string, unknown> = {
    role_id: roleId,
    role_name: 'Technician',
  };
  if (roleColumnSet.has('tenant')) roleRow.tenant = tenantId;
  if (roleColumnSet.has('msp')) roleRow.msp = true;
  if (roleColumnSet.has('created_at')) roleRow.created_at = nowIso;
  if (roleColumnSet.has('updated_at')) roleRow.updated_at = nowIso;

  await tenantTable(db, tenantId, 'roles').insert(roleRow);

  const userRoleColumns = await unscopedTable(db, 'information_schema.columns', 'schema introspection for scheduling user-role fixture')
    .select('column_name')
    .where({ table_schema: 'public', table_name: 'user_roles' });
  const userRoleColumnSet = new Set(userRoleColumns.map((row: { column_name: string }) => row.column_name));

  const userRoleRow: Record<string, unknown> = {
    role_id: roleId,
    user_id: userId,
  };
  if (userRoleColumnSet.has('tenant')) userRoleRow.tenant = tenantId;
  if (userRoleColumnSet.has('created_at')) userRoleRow.created_at = nowIso;
  if (userRoleColumnSet.has('updated_at')) userRoleRow.updated_at = nowIso;

  await tenantTable(db, tenantId, 'user_roles').insert(userRoleRow);
}

async function createScheduleEntry(
  db: Knex,
  tenantId: string,
  options: {
    title?: string;
    workItemType?: string;
    workItemId?: string;
    status?: string;
    notes?: string | null;
    scheduledStart: string;
    scheduledEnd: string;
    assignedUserIds: string[];
    isRecurring?: boolean;
    recurrencePattern?: Record<string, unknown> | null;
    isPrivate?: boolean;
  }
): Promise<string> {
  const entryId = uuidv4();
  const nowIso = new Date().toISOString();

  await tenantTable(db, tenantId, 'schedule_entries').insert({
    tenant: tenantId,
    entry_id: entryId,
    title: options.title ?? 'Test Entry',
    work_item_id: options.workItemId ?? uuidv4(),
    work_item_type: options.workItemType ?? 'ticket',
    scheduled_start: options.scheduledStart,
    scheduled_end: options.scheduledEnd,
    status: options.status ?? 'scheduled',
    notes: options.notes ?? null,
    is_recurring: options.isRecurring ?? false,
    recurrence_pattern: options.recurrencePattern ? JSON.stringify(options.recurrencePattern) : null,
    is_private: options.isPrivate ?? false,
    created_at: nowIso,
    updated_at: nowIso,
  });

  for (const userId of options.assignedUserIds) {
    await tenantTable(db, tenantId, 'schedule_entry_assignees').insert({
      tenant: tenantId,
      entry_id: entryId,
      user_id: userId,
      created_at: nowIso,
      updated_at: nowIso,
    });
  }

  return entryId;
}

describe('scheduling business operation db actions', () => {
  let db: Knex;

  beforeAll(async () => {
    db = await createTestDbConnection();
    runtimeState.db = db;

    const registry = getActionRegistryV2();
    if (!registry.get('scheduling.complete', 1)) {
      registerSchedulingActions();
    }
  }, 120000);

  afterAll(async () => {
    runtimeState.db = null;
    if (db) {
      await db.destroy();
    }
  });

  beforeEach(async () => {
    runtimeState.deniedPermissions.clear();
    runtimeState.publishedEvents.length = 0;

    runtimeState.tenantId = await createTenant(db, 'Scheduling Test Tenant');
    runtimeState.actorUserId = await createUser(db, runtimeState.tenantId, { email: `actor-${Date.now()}@example.com` });
  });

  it('T003: find_entry/search_entries are tenant-scoped with assignee ids and private redaction', async () => {
    const tenantA = runtimeState.tenantId;
    const tenantB = await createTenant(db, 'Other Tenant');
    const assigneeA = await createUser(db, tenantA, { email: 'assignee-a@example.com' });
    const assigneeB = await createUser(db, tenantB, { email: 'assignee-b@example.com' });

    const entryA = await createScheduleEntry(db, tenantA, {
      title: 'Tenant A Private',
      scheduledStart: '2026-05-01T10:00:00.000Z',
      scheduledEnd: '2026-05-01T11:00:00.000Z',
      assignedUserIds: [assigneeA],
      isPrivate: true,
    });

    await createScheduleEntry(db, tenantB, {
      title: 'Tenant B Entry',
      scheduledStart: '2026-05-01T10:00:00.000Z',
      scheduledEnd: '2026-05-01T11:00:00.000Z',
      assignedUserIds: [assigneeB],
    });

    const findResult = await invokeAction('scheduling.find_entry', { entry_id: entryA, include_private_details: false });
    expect(findResult.found).toBe(true);
    expect(findResult.entry.entry_id).toBe(entryA);
    expect(findResult.entry.title).toBe('Busy');
    expect(findResult.entry.assigned_user_ids).toEqual([assigneeA]);

    const ownPrivateEntry = await createScheduleEntry(db, tenantA, {
      title: 'Own Private Details',
      scheduledStart: '2026-05-02T10:00:00.000Z',
      scheduledEnd: '2026-05-02T11:00:00.000Z',
      assignedUserIds: [runtimeState.actorUserId],
      isPrivate: true,
    });
    const ownFindResult = await invokeAction('scheduling.find_entry', { entry_id: ownPrivateEntry, include_private_details: false });
    expect(ownFindResult.found).toBe(true);
    expect(ownFindResult.entry.title).toBe('Own Private Details');

    const hiddenPrivateQuery = await invokeAction('scheduling.search_entries', { query: 'Tenant A Private' });
    expect(hiddenPrivateQuery.entries).toHaveLength(0);

    const ownPrivateQuery = await invokeAction('scheduling.search_entries', { query: 'Own Private Details' });
    expect(ownPrivateQuery.entries).toHaveLength(1);
    expect(ownPrivateQuery.entries[0].entry_id).toBe(ownPrivateEntry);

    const searchResult = await invokeAction('scheduling.search_entries', {
      window: {
        start: '2026-05-01T09:00:00.000Z',
        end: '2026-05-01T12:00:00.000Z',
      },
      limit: 50,
    });

    expect(searchResult.entries).toHaveLength(1);
    expect(searchResult.entries[0].entry_id).toBe(entryA);
  });

  it('T004: find_entry/search_entries require user_schedule:read', async () => {
    runtimeState.deniedPermissions.add('user_schedule:read');

    await expect(invokeAction('scheduling.find_entry', { entry_id: uuidv4() })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });

    await expect(invokeAction('scheduling.search_entries', {
      query: 'anything',
    })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
  });

  it('T005/T006/T007: reschedule handles happy path, fail, shift, and override modes with audit/conflicts/events', async () => {
    const assigneeId = await createUser(db, runtimeState.tenantId, { email: 'reschedule-assignee@example.com' });

    const targetEntryId = await createScheduleEntry(db, runtimeState.tenantId, {
      title: 'Target',
      scheduledStart: '2026-05-01T10:00:00.000Z',
      scheduledEnd: '2026-05-01T11:00:00.000Z',
      assignedUserIds: [assigneeId],
    });

    await createScheduleEntry(db, runtimeState.tenantId, {
      title: 'Conflict',
      scheduledStart: '2026-05-01T11:00:00.000Z',
      scheduledEnd: '2026-05-01T12:00:00.000Z',
      assignedUserIds: [assigneeId],
    });

    await expect(invokeAction('scheduling.reschedule', {
      entry_id: targetEntryId,
      window: {
        start: '2026-05-01T11:15:00.000Z',
        end: '2026-05-01T12:15:00.000Z',
      },
      conflict_mode: 'fail',
    })).rejects.toMatchObject({
      code: 'CONFLICT',
    });

    const shifted = await invokeAction('scheduling.reschedule', {
      entry_id: targetEntryId,
      window: {
        start: '2026-05-01T11:15:00.000Z',
        end: '2026-05-01T12:15:00.000Z',
      },
      conflict_mode: 'shift',
    });

    expect(shifted.new_start).toBe('2026-05-01T12:00:00.000Z');
    expect(shifted.new_end).toBe('2026-05-01T13:00:00.000Z');

    const override = await invokeAction('scheduling.reschedule', {
      entry_id: targetEntryId,
      window: {
        start: '2026-05-01T11:30:00.000Z',
        end: '2026-05-01T12:30:00.000Z',
      },
      conflict_mode: 'override',
      reason: 'dispatcher override',
    });

    expect(override.new_start).toBe('2026-05-01T11:30:00.000Z');

    const conflictRows = await tenantTable(db, runtimeState.tenantId, 'schedule_conflicts')
      .where({ tenant: runtimeState.tenantId, entry_id_1: override.updated_entry_id });
    expect(conflictRows.length).toBeGreaterThan(0);

    const audit = await tenantTable(db, runtimeState.tenantId, 'audit_logs')
      .where({ tenant: runtimeState.tenantId, operation: 'workflow_action:scheduling.reschedule' })
      .orderBy('timestamp', 'desc')
      .first();
    expect(audit).toBeDefined();

    const eventTypes = runtimeState.publishedEvents.map((event) => event.eventType);
    expect(eventTypes).toContain('APPOINTMENT_RESCHEDULED');
  });

  it('T008/T009: reassign validates technician eligibility, supports no-op, and emits one event per new assignee', async () => {
    const originalAssignee = await createUser(db, runtimeState.tenantId, { email: 'original-tech@example.com' });
    const replacementA = await createUser(db, runtimeState.tenantId, { email: 'replacement-a@example.com' });
    const replacementB = await createUser(db, runtimeState.tenantId, { email: 'replacement-b@example.com' });

    await ensureTechnicianRole(db, runtimeState.tenantId, originalAssignee);
    await ensureTechnicianRole(db, runtimeState.tenantId, replacementA);
    await ensureTechnicianRole(db, runtimeState.tenantId, replacementB);

    const entryId = await createScheduleEntry(db, runtimeState.tenantId, {
      title: 'Reassign Target',
      scheduledStart: '2026-05-03T09:00:00.000Z',
      scheduledEnd: '2026-05-03T10:00:00.000Z',
      assignedUserIds: [originalAssignee],
    });

    const noOp = await invokeAction('scheduling.reassign', {
      entry_id: entryId,
      assigned_user_ids: [originalAssignee],
      mode: 'replace',
      no_op_if_already_assigned: true,
    });

    expect(noOp.changed).toBe(false);

    const replaced = await invokeAction('scheduling.reassign', {
      entry_id: entryId,
      assigned_user_ids: [replacementA, replacementB],
      mode: 'replace',
      no_op_if_already_assigned: true,
      reason: 'Escalation',
    });

    expect(replaced.changed).toBe(true);
    expect(replaced.assigned_user_ids.sort()).toEqual([replacementA, replacementB].sort());
    expect(replaced.events_emitted).toBe(2);

    const assignmentRows = await tenantTable(db, runtimeState.tenantId, 'schedule_entry_assignees')
      .where({ tenant: runtimeState.tenantId, entry_id: replaced.updated_entry_id })
      .select('user_id');
    expect(assignmentRows.map((row: { user_id: string }) => row.user_id).sort()).toEqual([replacementA, replacementB].sort());

    const eventTypes = runtimeState.publishedEvents.map((event) => event.eventType);
    expect(eventTypes.filter((value) => value === 'APPOINTMENT_ASSIGNED')).toHaveLength(2);

    const nonTechUser = await createUser(db, runtimeState.tenantId, { email: 'non-tech@example.com' });
    await expect(invokeAction('scheduling.reassign', {
      entry_id: entryId,
      assigned_user_ids: [nonTechUser],
      mode: 'replace',
    })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
  });

  it('T010/T011: cancel and complete mark status, preserve row, write audit, and emit events', async () => {
    const assigneeId = await createUser(db, runtimeState.tenantId, { email: 'status-assignee@example.com' });

    const entryId = await createScheduleEntry(db, runtimeState.tenantId, {
      title: 'Status Target',
      scheduledStart: '2026-05-04T10:00:00.000Z',
      scheduledEnd: '2026-05-04T11:00:00.000Z',
      assignedUserIds: [assigneeId],
    });

    const canceled = await invokeAction('scheduling.cancel', {
      entry_id: entryId,
      reason: 'Customer unavailable',
      note: 'Reschedule next week',
    });

    expect(canceled.status.toLowerCase()).toContain('cancel');
    expect(canceled.event_type).toBe('APPOINTMENT_CANCELED');

    const afterCancel = await tenantTable(db, runtimeState.tenantId, 'schedule_entries')
      .where({ tenant: runtimeState.tenantId, entry_id: canceled.updated_entry_id })
      .first();
    expect(afterCancel).toBeDefined();
    expect(String(afterCancel.status).toLowerCase()).toContain('cancel');

    const completed = await invokeAction('scheduling.complete', {
      entry_id: entryId,
      outcome: 'Work completed successfully',
      note: 'Signed off by customer',
    });

    expect(completed.status.toLowerCase()).toContain('complete');
    expect(completed.event_type).toBe('APPOINTMENT_COMPLETED');

    const afterComplete = await tenantTable(db, runtimeState.tenantId, 'schedule_entries')
      .where({ tenant: runtimeState.tenantId, entry_id: completed.updated_entry_id })
      .first();
    expect(String(afterComplete.status).toLowerCase()).toContain('complete');

    const auditRows = await tenantTable(db, runtimeState.tenantId, 'audit_logs')
      .where({ tenant: runtimeState.tenantId })
      .whereIn('operation', ['workflow_action:scheduling.cancel', 'workflow_action:scheduling.complete']);
    expect(auditRows.length).toBeGreaterThanOrEqual(2);

    const eventTypes = runtimeState.publishedEvents.map((event) => event.eventType);
    expect(eventTypes).toContain('APPOINTMENT_CANCELED');
    expect(eventTypes).toContain('APPOINTMENT_COMPLETED');
  });

  it('T012: single-scope virtual recurrence updates only one occurrence and preserves other generated occurrences', async () => {
    const assigneeId = await createUser(db, runtimeState.tenantId, { email: 'recurrence-tech@example.com' });
    await ensureTechnicianRole(db, runtimeState.tenantId, assigneeId);

    const start = new Date('2026-05-10T09:00:00.000Z');
    const end = new Date('2026-05-10T10:00:00.000Z');

    const masterEntryId = await createScheduleEntry(db, runtimeState.tenantId, {
      title: 'Recurring Entry',
      scheduledStart: start.toISOString(),
      scheduledEnd: end.toISOString(),
      assignedUserIds: [assigneeId],
      isRecurring: true,
      recurrencePattern: {
        frequency: 'daily',
        interval: 1,
        startDate: start.toISOString(),
      },
    });

    const dayTwo = new Date(start.getTime() + 24 * 60 * 60 * 1000);
    const dayThree = new Date(start.getTime() + 2 * 24 * 60 * 60 * 1000);
    const dayTwoVirtualId = `${masterEntryId}_${dayTwo.getTime()}`;

    const result = await invokeAction('scheduling.reassign', {
      entry_id: dayTwoVirtualId,
      assigned_user_ids: [assigneeId],
      mode: 'replace',
      recurrence_scope: 'single',
      no_op_if_already_assigned: false,
      reason: 'Pin one occurrence',
    });

    expect(result.updated_entry_id).not.toBe(masterEntryId);

    const inRange = await ScheduleEntry.getAll(
      db,
      runtimeState.tenantId,
      new Date(start.getTime() - 6 * 60 * 60 * 1000),
      new Date(dayThree.getTime() + 6 * 60 * 60 * 1000)
    );

    const dayThreeVirtualId = `${masterEntryId}_${dayThree.getTime()}`;
    expect(inRange.some((entry: { entry_id: string }) => entry.entry_id === dayThreeVirtualId)).toBe(true);
    expect(inRange.some((entry: { entry_id: string }) => entry.entry_id === result.updated_entry_id)).toBe(true);
  });

  it('T012: rescheduling a virtual recurrence extracts the original occurrence only', async () => {
    const assigneeId = await createUser(db, runtimeState.tenantId, { email: 'recurrence-reschedule-tech@example.com' });

    const start = new Date('2026-05-10T09:00:00.000Z');
    const end = new Date('2026-05-10T10:00:00.000Z');

    const masterEntryId = await createScheduleEntry(db, runtimeState.tenantId, {
      title: 'Weekly Recurring Entry',
      scheduledStart: start.toISOString(),
      scheduledEnd: end.toISOString(),
      assignedUserIds: [assigneeId],
      isRecurring: true,
      recurrencePattern: {
        frequency: 'weekly',
        interval: 1,
        startDate: start.toISOString(),
      },
    });

    const originalOccurrence = new Date(start.getTime() + 7 * 24 * 60 * 60 * 1000);
    const rescheduledStart = new Date(start.getTime() + 3 * 24 * 60 * 60 * 1000);
    const rescheduledEnd = new Date(rescheduledStart.getTime() + 60 * 60 * 1000);
    const nextOccurrence = new Date(start.getTime() + 14 * 24 * 60 * 60 * 1000);
    const originalVirtualId = `${masterEntryId}_${originalOccurrence.getTime()}`;

    const result = await invokeAction('scheduling.reschedule', {
      entry_id: originalVirtualId,
      window: {
        start: rescheduledStart.toISOString(),
        end: rescheduledEnd.toISOString(),
      },
      recurrence_scope: 'single',
    });

    expect(result.updated_entry_id).not.toBe(masterEntryId);
    expect(result.new_start).toBe(rescheduledStart.toISOString());

    const inRange = await ScheduleEntry.getAll(
      db,
      runtimeState.tenantId,
      new Date(start.getTime() - 6 * 60 * 60 * 1000),
      new Date(nextOccurrence.getTime() + 6 * 60 * 60 * 1000)
    );

    const entryIds = inRange.map((entry: { entry_id: string }) => entry.entry_id);
    expect(entryIds).not.toContain(originalVirtualId);
    expect(entryIds).toContain(result.updated_entry_id);
    expect(entryIds).toContain(`${masterEntryId}_${nextOccurrence.getTime()}`);
  });

  it('T013: write actions reject missing user_schedule:update and do not mutate schedule data', async () => {
    const assigneeId = await createUser(db, runtimeState.tenantId, { email: 'guard-assignee@example.com' });
    await ensureTechnicianRole(db, runtimeState.tenantId, assigneeId);

    const entryId = await createScheduleEntry(db, runtimeState.tenantId, {
      title: 'Permission Guard',
      scheduledStart: '2026-05-06T10:00:00.000Z',
      scheduledEnd: '2026-05-06T11:00:00.000Z',
      assignedUserIds: [assigneeId],
    });

    runtimeState.deniedPermissions.add('user_schedule:update');

    await expect(invokeAction('scheduling.reschedule', {
      entry_id: entryId,
      window: {
        start: '2026-05-06T12:00:00.000Z',
        end: '2026-05-06T13:00:00.000Z',
      },
    })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    await expect(invokeAction('scheduling.reassign', {
      entry_id: entryId,
      assigned_user_ids: [assigneeId],
      mode: 'replace',
      no_op_if_already_assigned: false,
    })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    await expect(invokeAction('scheduling.cancel', {
      entry_id: entryId,
    })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    await expect(invokeAction('scheduling.complete', {
      entry_id: entryId,
    })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    const row = await tenantTable(db, runtimeState.tenantId, 'schedule_entries')
      .where({ tenant: runtimeState.tenantId, entry_id: entryId })
      .first();
    expect(row.scheduled_start.toISOString()).toBe('2026-05-06T10:00:00.000Z');

    const assignees = await tenantTable(db, runtimeState.tenantId, 'schedule_entry_assignees')
      .where({ tenant: runtimeState.tenantId, entry_id: entryId });
    expect(assignees).toHaveLength(1);
  });

  it('create_entry: ad-hoc multi-assignee entry persists with assignee rows and audit-friendly output', async () => {
    const techA = await createUser(db, runtimeState.tenantId, { email: `tech-a-${Date.now()}@example.com` });
    const techB = await createUser(db, runtimeState.tenantId, { email: `tech-b-${Date.now()}@example.com` });
    await ensureTechnicianRole(db, runtimeState.tenantId, techA);
    await ensureTechnicianRole(db, runtimeState.tenantId, techB);

    const result = await invokeAction('scheduling.create_entry', {
      assigned_user_ids: [techA, techB],
      title: 'Patch window prep',
      window: { start: '2026-06-20T10:00:00.000Z', end: '2026-06-20T11:00:00.000Z' },
      notes: 'Stage updates before the weekend window',
    });

    expect(result.entry_id).toBeTruthy();
    expect(result.assigned_user_ids).toEqual(expect.arrayContaining([techA, techB]));
    expect(result.work_item_id).toBeNull();
    expect(result.work_item_type).toBe('ad_hoc');

    const row = await tenantTable(db, runtimeState.tenantId, 'schedule_entries')
      .where({ tenant: runtimeState.tenantId, entry_id: result.entry_id })
      .first();
    expect(row.title).toBe('Patch window prep');
    expect(row.work_item_id).toBeNull();
    expect(row.work_item_type).toBe('ad_hoc');
    expect(row.status).toBe('scheduled');

    const assignees = await tenantTable(db, runtimeState.tenantId, 'schedule_entry_assignees')
      .where({ tenant: runtimeState.tenantId, entry_id: result.entry_id });
    expect(assignees.map((assignee: { user_id: string }) => assignee.user_id).sort()).toEqual([techA, techB].sort());
  });

  it('create_entry: validates window order, unknown users, and technician eligibility', async () => {
    const tech = await createUser(db, runtimeState.tenantId, { email: `tech-v-${Date.now()}@example.com` });
    await ensureTechnicianRole(db, runtimeState.tenantId, tech);
    const nonTechnician = await createUser(db, runtimeState.tenantId, { email: `plain-${Date.now()}@example.com` });

    await expect(invokeAction('scheduling.create_entry', {
      assigned_user_ids: [tech],
      title: 'Backwards window',
      window: { start: '2026-06-20T11:00:00.000Z', end: '2026-06-20T10:00:00.000Z' },
    })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await expect(invokeAction('scheduling.create_entry', {
      assigned_user_ids: [uuidv4()],
      title: 'Ghost assignee',
      window: { start: '2026-06-20T10:00:00.000Z', end: '2026-06-20T11:00:00.000Z' },
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(invokeAction('scheduling.create_entry', {
      assigned_user_ids: [nonTechnician],
      title: 'Not a technician',
      window: { start: '2026-06-20T10:00:00.000Z', end: '2026-06-20T11:00:00.000Z' },
    })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('T043 (F054): assign_user and create_entry reject a service user even with the Technician role, and write nothing', async () => {
    const tenantId = runtimeState.tenantId;
    const service = await createServiceUser(db, tenantId);
    await ensureTechnicianRole(db, tenantId, service);
    const tech = await createUser(db, tenantId, { email: `tech-g-${Date.now()}@example.com` });
    await ensureTechnicianRole(db, tenantId, tech);

    const ticketId = uuidv4();

    await expect(invokeAction('scheduling.create_entry', {
      assigned_user_ids: [tech, service],
      title: 'Guarded entry',
      window: { start: '2026-07-01T10:00:00.000Z', end: '2026-07-01T11:00:00.000Z' },
    })).rejects.toMatchObject({ code: 'NOT_FOUND', details: { missing_user_ids: [service] } }); // existing internal-only allow-list

    await expect(invokeAction('scheduling.assign_user', {
      user_id: service,
      link: { type: 'ticket', id: ticketId },
      window: { start: '2026-07-01T10:00:00.000Z', end: '2026-07-01T11:00:00.000Z' },
    })).rejects.toMatchObject({ code: 'HUMAN_WORK_ASSIGNEE_INVALID', userIds: [service] });

    const entries = await tenantTable(db, tenantId, 'schedule_entries').where({ title: 'Guarded entry' });
    expect(entries).toHaveLength(0);
    const assignments = await tenantTable(db, tenantId, 'schedule_entry_assignees').whereIn('user_id', [service]);
    expect(assignments).toHaveLength(0);

    // An internal technician still works.
    const ok = await invokeAction('scheduling.create_entry', {
      assigned_user_ids: [tech],
      title: 'Guarded entry ok',
      window: { start: '2026-07-01T10:00:00.000Z', end: '2026-07-01T11:00:00.000Z' },
    });
    expect((ok as any).assigned_user_ids).toEqual([tech]);
  });

  it('create_entry: conflict fail mode reports conflicting users; shift mode moves past the conflict', async () => {
    const tech = await createUser(db, runtimeState.tenantId, { email: `tech-c-${Date.now()}@example.com` });
    await ensureTechnicianRole(db, runtimeState.tenantId, tech);

    await createScheduleEntry(db, runtimeState.tenantId, {
      title: 'Existing booking',
      scheduledStart: '2026-06-21T10:00:00.000Z',
      scheduledEnd: '2026-06-21T11:00:00.000Z',
      assignedUserIds: [tech],
    });

    await expect(invokeAction('scheduling.create_entry', {
      assigned_user_ids: [tech],
      title: 'Overlapping work',
      window: { start: '2026-06-21T10:30:00.000Z', end: '2026-06-21T11:30:00.000Z' },
      conflict_mode: 'fail',
    })).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { conflicting_user_ids: [tech] },
    });

    const shifted = await invokeAction('scheduling.create_entry', {
      assigned_user_ids: [tech],
      title: 'Shifted work',
      window: { start: '2026-06-21T10:30:00.000Z', end: '2026-06-21T11:30:00.000Z' },
      conflict_mode: 'shift',
    });
    expect(shifted.start).toBe('2026-06-21T11:00:00.000Z');
    expect(shifted.end).toBe('2026-06-21T12:00:00.000Z');
  });

  it('create_entry: requires user_schedule:create and mutates nothing when denied', async () => {
    const tech = await createUser(db, runtimeState.tenantId, { email: `tech-p-${Date.now()}@example.com` });
    await ensureTechnicianRole(db, runtimeState.tenantId, tech);
    runtimeState.deniedPermissions.add('user_schedule:create');

    await expect(invokeAction('scheduling.create_entry', {
      assigned_user_ids: [tech],
      title: 'Denied',
      window: { start: '2026-06-22T10:00:00.000Z', end: '2026-06-22T11:00:00.000Z' },
    })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    const rows = await tenantTable(db, runtimeState.tenantId, 'schedule_entries')
      .where({ tenant: runtimeState.tenantId, title: 'Denied' });
    expect(rows).toHaveLength(0);
  });

  describe('SCHEDULE_ENTRY_* events (after commit, workflow provenance)', () => {
    const scheduleEvents = (type: string) =>
      runtimeState.publishedEvents.filter((event) => event.eventType === type) as Array<any>;
    const allScheduleEntryEvents = () =>
      runtimeState.publishedEvents.filter((event) => String(event.eventType).startsWith('SCHEDULE_ENTRY_'));
    const noEvents = () =>
      runtimeState.publishedEvents.filter((event) => /^(SCHEDULE_ENTRY_|APPOINTMENT_)/.test(String(event.eventType)));

    async function technician(label: string): Promise<string> {
      const id = await createUser(db, runtimeState.tenantId, { email: `${label}-${uuidv4()}@example.com` });
      await ensureTechnicianRole(db, runtimeState.tenantId, id);
      return id;
    }

    function expectProvenance(event: any, runId: string) {
      expect(event.payload.workflowRunId).toBe(runId);
      expect(event.payload.workflowLineage).toEqual([...runtimeState.lineage, runtimeState.workflowId]);
      expect(event.payload.userId).toBe(runtimeState.actorUserId);
    }

    it('T001: create_entry publishes SCHEDULE_ENTRY_CREATED after commit with assignedUserIds and provenance', async () => {
      const techA = await technician('ev-a');
      const techB = await technician('ev-b');
      const runId = uuidv4();

      const result = await invokeAction('scheduling.create_entry', {
        assigned_user_ids: [techA, techB],
        title: 'Event entry',
        window: { start: '2026-08-01T10:00:00.000Z', end: '2026-08-01T11:00:00.000Z' },
      }, { runId });

      const created = scheduleEvents('SCHEDULE_ENTRY_CREATED');
      expect(created).toHaveLength(1);
      expect(created[0].payload.entryId).toBe(result.entry_id);
      expect(created[0].payload.changes.assignedUserIds.sort()).toEqual([techA, techB].sort());
      expect(created[0].payload.changes.after).toMatchObject({
        id: result.entry_id,
        title: 'Event entry',
        status: 'scheduled',
        workItemId: null,
        workItemType: 'ad_hoc',
        isRecurring: false,
        isPrivate: false,
      });
      expect(created[0].idempotencyKey).toBe(`schedule_entry_created:${result.entry_id}`);
      expectProvenance(created[0], runId);
      expect(scheduleEvents('SCHEDULE_ENTRY_UPDATED')).toHaveLength(0);
    });

    it('T001: assign_user publishes SCHEDULE_ENTRY_CREATED after commit', async () => {
      const tech = await technician('ev-assign');
      const clientId = uuidv4();
      const ticketId = uuidv4();
      const nowIso = new Date().toISOString();
      await tenantTable(db, runtimeState.tenantId, 'clients').insert({
        client_id: clientId,
        client_name: 'Event Client',
        tenant: runtimeState.tenantId,
        billing_cycle: 'monthly',
        is_tax_exempt: false,
        url: '',
        created_at: nowIso,
        updated_at: nowIso,
      });
      await tenantTable(db, runtimeState.tenantId, 'tickets').insert({
        ticket_id: ticketId,
        tenant: runtimeState.tenantId,
        ticket_number: `EV-${Date.now()}`,
        title: 'Ticket for event',
        client_id: clientId,
        entered_by: runtimeState.actorUserId,
      });
      const runId = uuidv4();

      const result = await invokeAction('scheduling.assign_user', {
        user_id: tech,
        link: { type: 'ticket', id: ticketId },
        window: { start: '2026-08-02T10:00:00.000Z', end: '2026-08-02T11:00:00.000Z' },
      }, { runId });

      const created = scheduleEvents('SCHEDULE_ENTRY_CREATED');
      expect(created).toHaveLength(1);
      expect(created[0].payload.entryId).toBe(result.schedule_event_id);
      expect(created[0].payload.changes.assignedUserIds).toEqual([tech]);
      expect(created[0].payload.changes.after.workItemId).toBe(ticketId);
      expectProvenance(created[0], runId);
    });

    it('T002: reschedule/cancel/complete publish SCHEDULE_ENTRY_UPDATED with before/after, updateType and provenance', async () => {
      const tech = await technician('ev-upd');
      const entryId = await createScheduleEntry(db, runtimeState.tenantId, {
        scheduledStart: '2026-08-03T10:00:00.000Z',
        scheduledEnd: '2026-08-03T11:00:00.000Z',
        assignedUserIds: [tech],
      });
      const runId = uuidv4();

      await invokeAction('scheduling.reschedule', {
        entry_id: entryId,
        window: { start: '2026-08-03T12:00:00.000Z', end: '2026-08-03T13:00:00.000Z' },
      }, { runId });
      await invokeAction('scheduling.cancel', { entry_id: entryId }, { runId });
      await invokeAction('scheduling.complete', { entry_id: entryId }, { runId });

      const updated = scheduleEvents('SCHEDULE_ENTRY_UPDATED');
      expect(updated).toHaveLength(3);
      for (const event of updated) {
        expect(event.payload.entryId).toBe(entryId);
        expect(event.payload.changes.updateType).toBe('single');
        expect(event.payload.changes.before.assignedUserIds).toEqual([tech]);
        expect(event.payload.changes.after.assignedUserIds).toEqual([tech]);
        expectProvenance(event, runId);
      }
      expect(updated[0].payload.changes.before.scheduledStart).toBe('2026-08-03T10:00:00.000Z');
      expect(updated[0].payload.changes.after.scheduledStart).toBe('2026-08-03T12:00:00.000Z');
      expect(updated[1].payload.changes.after.status).toBe('cancelled');
      expect(updated[2].payload.changes.after.status).toBe('completed');
      expect(scheduleEvents('SCHEDULE_ENTRY_CREATED')).toHaveLength(0);
    });

    it('T002: reassign publishes UPDATED with distinct before/after assignees; no-op publishes nothing', async () => {
      const original = await technician('ev-orig');
      const replacement = await technician('ev-repl');
      const entryId = await createScheduleEntry(db, runtimeState.tenantId, {
        scheduledStart: '2026-08-04T10:00:00.000Z',
        scheduledEnd: '2026-08-04T11:00:00.000Z',
        assignedUserIds: [original],
      });

      const noOp = await invokeAction('scheduling.reassign', {
        entry_id: entryId,
        assigned_user_ids: [original],
        mode: 'replace',
      });
      expect(noOp.changed).toBe(false);
      expect(noEvents()).toHaveLength(0);

      const runId = uuidv4();
      await invokeAction('scheduling.reassign', {
        entry_id: entryId,
        assigned_user_ids: [replacement],
        mode: 'replace',
      }, { runId });

      const updated = scheduleEvents('SCHEDULE_ENTRY_UPDATED');
      expect(updated).toHaveLength(1);
      expect(updated[0].payload.changes.before.assignedUserIds).toEqual([original]);
      expect(updated[0].payload.changes.after.assignedUserIds).toEqual([replacement]);
      expectProvenance(updated[0], runId);
    });

    it('T002: appointment events are published after commit (queued, not inline)', async () => {
      const tech = await technician('ev-appt');
      const entryId = await createScheduleEntry(db, runtimeState.tenantId, {
        scheduledStart: '2026-08-05T10:00:00.000Z',
        scheduledEnd: '2026-08-05T11:00:00.000Z',
        assignedUserIds: [tech],
      });

      await invokeAction('scheduling.reschedule', {
        entry_id: entryId,
        window: { start: '2026-08-05T12:00:00.000Z', end: '2026-08-05T13:00:00.000Z' },
      });

      const types = runtimeState.publishedEvents.map((event) => event.eventType);
      expect(types).toContain('APPOINTMENT_RESCHEDULED');
      expect(types).toContain('SCHEDULE_ENTRY_UPDATED');
    });

    for (const scope of ['single', 'future'] as const) {
      it(`T003: recurring ${scope} split publishes UPDATED for the master and CREATED for the new entry`, async () => {
        const tech = await technician(`ev-rec-${scope}`);
        const start = new Date('2026-09-10T09:00:00.000Z');
        const end = new Date('2026-09-10T10:00:00.000Z');
        const masterId = await createScheduleEntry(db, runtimeState.tenantId, {
          title: 'Recurring',
          scheduledStart: start.toISOString(),
          scheduledEnd: end.toISOString(),
          assignedUserIds: [tech],
          isRecurring: true,
          recurrencePattern: { frequency: 'daily', interval: 1, startDate: start.toISOString() },
        });
        const occurrence = new Date(start.getTime() + 2 * 24 * 60 * 60 * 1000);
        const virtualId = `${masterId}_${occurrence.getTime()}`;
        const runId = uuidv4();

        const result = await invokeAction('scheduling.cancel', {
          entry_id: virtualId,
          recurrence_scope: scope,
        }, { runId });
        expect(result.updated_entry_id).not.toBe(masterId);

        const updated = scheduleEvents('SCHEDULE_ENTRY_UPDATED');
        const created = scheduleEvents('SCHEDULE_ENTRY_CREATED');
        expect(updated).toHaveLength(1);
        expect(created).toHaveLength(1);
        expect(updated[0].payload.entryId).toBe(masterId);
        expect(updated[0].payload.changes.before.assignedUserIds).toEqual([tech]);
        expect(updated[0].payload.changes.after.assignedUserIds).toEqual([tech]);
        expect(updated[0].payload.changes.updateType).toBe(scope);
        expect(created[0].payload.entryId).toBe(result.updated_entry_id);
        expect(created[0].payload.changes.assignedUserIds).toEqual([tech]);
        expect(created[0].payload.changes.after.id).toBe(result.updated_entry_id);
        expectProvenance(updated[0], runId);
        expectProvenance(created[0], runId);
        for (const event of [...updated, ...created]) {
          expect(event.payload.entryId).not.toContain('_');
        }
      });
    }

    it('T004: rejected or rolled-back actions publish no schedule or appointment events', async () => {
      const tech = await technician('ev-rb');
      const entryId = await createScheduleEntry(db, runtimeState.tenantId, {
        scheduledStart: '2026-08-06T10:00:00.000Z',
        scheduledEnd: '2026-08-06T11:00:00.000Z',
        assignedUserIds: [tech],
      });
      await createScheduleEntry(db, runtimeState.tenantId, {
        scheduledStart: '2026-08-06T11:00:00.000Z',
        scheduledEnd: '2026-08-06T12:00:00.000Z',
        assignedUserIds: [tech],
      });

      // Conflict failure.
      await expect(invokeAction('scheduling.reschedule', {
        entry_id: entryId,
        window: { start: '2026-08-06T11:15:00.000Z', end: '2026-08-06T12:15:00.000Z' },
        conflict_mode: 'fail',
      })).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(invokeAction('scheduling.create_entry', {
        assigned_user_ids: [tech],
        title: 'Conflicting',
        window: { start: '2026-08-06T10:30:00.000Z', end: '2026-08-06T11:30:00.000Z' },
      })).rejects.toMatchObject({ code: 'CONFLICT' });

      // Permission denied.
      runtimeState.deniedPermissions.add('user_schedule:update');
      runtimeState.deniedPermissions.add('user_schedule:create');
      for (const [id, input] of [
        ['scheduling.reschedule', { entry_id: entryId, window: { start: '2026-08-07T10:00:00.000Z', end: '2026-08-07T11:00:00.000Z' } }],
        ['scheduling.reassign', { entry_id: entryId, assigned_user_ids: [tech], no_op_if_already_assigned: false }],
        ['scheduling.cancel', { entry_id: entryId }],
        ['scheduling.complete', { entry_id: entryId }],
        ['scheduling.create_entry', { assigned_user_ids: [tech], title: 'Denied', window: { start: '2026-08-07T10:00:00.000Z', end: '2026-08-07T11:00:00.000Z' } }],
      ] as Array<[string, Record<string, unknown>]>) {
        await expect(invokeAction(id, input)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      }

      expect(noEvents()).toHaveLength(0);
      expect(allScheduleEntryEvents()).toHaveLength(0);
    });

    it('T001: an event-bus failure after commit does not fail the committed action', async () => {
      const tech = await technician('ev-fail');
      const publishers = await import('@alga-psa/event-bus/publishers');
      vi.mocked(publishers.publishWorkflowEvent).mockRejectedValueOnce(new Error('bus down'));

      const result = await invokeAction('scheduling.create_entry', {
        assigned_user_ids: [tech],
        title: 'Bus outage',
        window: { start: '2026-08-08T10:00:00.000Z', end: '2026-08-08T11:00:00.000Z' },
      });

      const row = await tenantTable(db, runtimeState.tenantId, 'schedule_entries')
        .where({ tenant: runtimeState.tenantId, entry_id: result.entry_id })
        .first();
      expect(row).toBeDefined();
    });

    it('T005: payloads satisfy the fields calendarSyncSubscriber reads (changes.assignedUserIds; changes.before/after.assignedUserIds)', async () => {
      const original = await technician('ev-cs-a');
      const replacement = await technician('ev-cs-b');
      const created = await invokeAction('scheduling.create_entry', {
        assigned_user_ids: [original],
        title: 'Calendar sync shape',
        window: { start: '2026-08-09T10:00:00.000Z', end: '2026-08-09T11:00:00.000Z' },
      });
      await invokeAction('scheduling.reassign', {
        entry_id: created.entry_id,
        assigned_user_ids: [replacement],
        mode: 'replace',
      });

      // Mirrors the reads in calendarSyncSubscriber (EE) without importing it.
      const createdChanges = scheduleEvents('SCHEDULE_ENTRY_CREATED')[0].payload.changes;
      expect((createdChanges?.assignedUserIds || []) as string[]).toEqual([original]);

      const updatedChanges = scheduleEvents('SCHEDULE_ENTRY_UPDATED')[0].payload.changes;
      const afterIds = (updatedChanges?.after?.assignedUserIds || []) as string[];
      const beforeIds = (updatedChanges?.before?.assignedUserIds || []) as string[];
      expect(beforeIds.includes(original) && !afterIds.includes(original)).toBe(true); // unassigned -> removeProviderCopy
      expect(afterIds.includes(replacement) && !beforeIds.includes(replacement)).toBe(true); // newly assigned -> sync
    });
  });
});
