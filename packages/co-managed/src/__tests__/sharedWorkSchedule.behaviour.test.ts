/**
 * Behavioural tests for the co-managed schedule and appointment-request commands.
 *
 * They run the REAL command code (validation, occurrence-scope resolution, the in-use refusal,
 * appointment state transitions, workspace gate) over the in-memory table store used by the other
 * co-managed tests. Mocked, and only these: the authorization boundary (identity lock, RBAC, kernel
 * decision, write admission), the schedule-entry model's SQL mutators (replaced by a store-backed
 * double that runs the model's real `validateAllDayInterval`), and the relation sync. No Postgres
 * is involved: the tables these commands need (the new meeting-operation table, time_tracking_sessions
 * columns) are not all present in the dev-stack schema.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFake, type FakeStore } from './fakeCoManagedDb';

const gate = vi.hoisted(() => ({
  hooks: [] as Array<() => Promise<void>>,
  admissionCalls: 0,
  denyKernel: false,
  canUpdateOthers: true,
  model: { create: [] as any[], update: [] as any[], delete: [] as any[] },
}));

vi.mock('@alga-psa/db', async () => {
  const fake = await import('./fakeCoManagedDb');
  return {
    tenantDb: (db: any, tenant: string) => fake.fakeTenantDb(db, tenant),
    tenantTableMetadata: {},
    withTransaction: async (db: any, work: any) => {
      gate.hooks.length = 0;
      const result = await db.transaction(work);
      for (const hook of gate.hooks.splice(0)) await hook();
      return result;
    },
    registerAfterCommit: (_trx: any, hook: () => Promise<void>) => { gate.hooks.push(hook); },
  };
});
vi.mock('@alga-psa/licensing/lifecycle', () => ({ assertCoManagedOperationalWrite: async () => { gate.admissionCalls += 1; } }));
vi.mock('../localAuthentication', () => ({
  snapshotCoManagedAuthenticatedActor: (actor: any) => ({ ...actor }),
  lockCoManagedLocalAuthentication: async (_trx: any, actor: any) => ({ actor, subject: { tenant: actor.tenant, userId: actor.userId, teamIds: [], roleIds: [] }, assertCurrent: async () => undefined }),
}));
vi.mock('../localPermission', () => ({ hasCoManagedLocalPermission: async (_trx: any, _actor: any, _resource: any, action: string) => action !== 'update' || gate.canUpdateOthers }));
vi.mock('@alga-psa/authorization', () => {
  const decision = () => gate.denyKernel ? { allowed: false, redactedFields: [], scope: { constraints: [] } } : { allowed: true, redactedFields: [], scope: { constraints: [] } };
  return {
    createAuthorizationKernel: () => ({ authorizeResource: async () => decision() }),
    BuiltinAuthorizationKernelProvider: class {}, BundleAuthorizationKernelProvider: class {},
    resolveBundleNarrowingRulesForEvaluation: async () => [],
  };
});
vi.mock('../nativeScheduleRelations', async () => {
  const actual = await vi.importActual<typeof import('../nativeScheduleRelations')>('../nativeScheduleRelations');
  return { ...actual, applyNativeScheduleRelations: async () => undefined };
});
vi.mock('@alga-psa/shared/models/scheduleEntry', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/shared/models/scheduleEntry')>('@alga-psa/shared/models/scheduleEntry');
  const store = () => (globalThis as any).__scheduleStore as FakeStore;
  const { randomUUID } = await import('node:crypto');
  const model = {
    async create(_trx: any, tenant: string, entry: any, options: any) {
      actual.validateAllDayInterval(entry);
      const row = { tenant, entry_id: options.entryId ?? randomUUID(), is_recurring: false, ...entry, work_item_id: entry.work_item_type === 'ad_hoc' ? null : entry.work_item_id };
      delete row.assigned_user_ids;
      store().rows('schedule_entries').push(row);
      for (const user_id of options.assignedUserIds) store().rows('schedule_entry_assignees').push({ tenant, entry_id: row.entry_id, user_id });
      gate.model.create.push({ entry, options });
      return { ...row };
    },
    async update(_trx: any, tenant: string, id: string, patch: any, scope?: string) {
      const master = id.split('_')[0];
      const row = store().rows('schedule_entries').find(item => item.entry_id === master && item.tenant === tenant)!;
      actual.validateAllDayInterval({ is_all_day: patch.is_all_day ?? row.is_all_day, scheduled_start: patch.scheduled_start ?? row.scheduled_start, scheduled_end: patch.scheduled_end ?? row.scheduled_end });
      gate.model.update.push({ id, patch, scope });
      return { ...row };
    },
    async delete(_trx: any, tenant: string, id: string, scope?: string) {
      gate.model.delete.push({ id, scope });
      if (scope === 'single' || scope === 'future') return true;
      store().tables.schedule_entries = store().rows('schedule_entries').filter(item => item.entry_id !== id.split('_')[0]);
      return true;
    },
  };
  return { ...actual, default: model };
});

import { commandCoManagedNativeSchedule, NativeScheduleError } from '../nativeScheduleCommand';
import { approveCoManagedNativeAppointment } from '../nativeAppointmentApproval';
import { declineCoManagedNativeAppointment, rescheduleCoManagedNativeAppointment } from '../nativeAppointmentRequestCommand';
import { CoManagedSharedWorkError } from '../sharedWorkIdentity';
import { NativeScheduleRelationError } from '../nativeScheduleRelations';
import { readCoManagedNativeSchedules } from '../nativeScheduleRead';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TENANT = id(1), USER = id(2), TECH = id(3), SESSION = id(4), ENTRY = id(10), REQUEST = id(20), TICKET = id(30), SERVICE = id(40), CLIENT = id(50), OTHER_ENTRY = id(11);
const actor = { kind: 'session' as const, tenant: TENANT, userId: USER, sessionId: SESSION };
const identify = async () => actor;
const DAY = 86_400_000;

let store: FakeStore, db: any, published: any[];
const publish = async (event: any) => { published.push(event); };

function seedWorkspace(productCode = 'co_managed', suspendedAt: string | null = null) {
  store.seed('tenants', { tenant: TENANT, product_code: productCode, suspended_at: suspendedAt });
  store.seed('users', { tenant: TENANT, user_id: USER, user_type: 'internal', is_inactive: false }, { tenant: TENANT, user_id: TECH, user_type: 'internal', is_inactive: false });
}
function seedEntry(overrides: Record<string, any> = {}, assignees = [USER]) {
  const entry_id = overrides.entry_id ?? ENTRY;
  store.seed('schedule_entries', { tenant: TENANT, entry_id, title: 'Visit', notes: '', status: 'scheduled', work_item_type: 'ad_hoc', work_item_id: null,
    is_private: false, is_all_day: false, is_recurring: false, recurrence_pattern: null, scheduled_start: new Date('2026-11-02T09:00:00Z'), scheduled_end: new Date('2026-11-02T10:00:00Z'), ...overrides });
  for (const user_id of assignees) store.seed('schedule_entry_assignees', { tenant: TENANT, entry_id, user_id });
}

beforeEach(() => {
  ({ store, db } = createFake());
  (globalThis as any).__scheduleStore = store;
  published = []; gate.hooks.length = 0; gate.admissionCalls = 0; gate.denyKernel = false; gate.canUpdateOthers = true;
  gate.model = { create: [], update: [], delete: [] };
});

describe('workspace gate', () => {
  const commands: Array<[string, () => Promise<any>]> = [
    ['schedule', () => commandCoManagedNativeSchedule(db, TENANT, { action: 'delete', id: ENTRY }, identify, publish)],
    ['approve', () => approveCoManagedNativeAppointment(db, TENANT, { id: REQUEST, assignedUserId: TECH }, identify, publish)],
    ['decline', () => declineCoManagedNativeAppointment(db, TENANT, { id: REQUEST, reason: 'no' }, identify, publish)],
    ['reschedule', () => rescheduleCoManagedNativeAppointment(db, TENANT, { id: REQUEST, date: '2026-11-06', time: '10:00' }, identify, publish)],
  ];

  it.each(commands)('%s answers handled:false for a non-co_managed workspace and touches nothing', async (_name, run) => {
    seedWorkspace('psa');
    seedEntry();
    const before = JSON.stringify(store.tables);
    expect(await run()).toEqual({ handled: false });
    expect(JSON.stringify(store.tables)).toBe(before);
    expect(gate.admissionCalls).toBe(0);
    expect(gate.model).toEqual({ create: [], update: [], delete: [] });
    expect(store.locks.filter(lock => !lock.endsWith(':tenants:share'))).toEqual([]);
  });

  it.each(commands)('%s refuses a suspended co_managed workspace', async (_name, run) => {
    seedWorkspace('co_managed', '2026-10-01T00:00:00.000Z');
    await expect(run()).rejects.toBeInstanceOf(CoManagedSharedWorkError);
    expect(gate.admissionCalls).toBe(0);
  });
});

describe('native calendar read work bounds', () => {
  const calendarActor = { kind: 'session' as const, tenant: TENANT, userId: USER, sessionId: SESSION };
  const readWindow = (start: string, end: string) => readCoManagedNativeSchedules(db, TENANT, async () => calendarActor,
    { calendar: { start, end } });

  it('rejects the 1970–9999 range before opening a transaction', async () => {
    const transaction = vi.spyOn(db, 'transaction');
    await expect(readWindow('1970-01-01T00:00:00.000Z', '9999-12-31T00:00:00.000Z'))
      .rejects.toBeInstanceOf(CoManagedSharedWorkError);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('rejects a malformed continuation cursor before querying', async () => {
    seedWorkspace();
    const transaction = vi.spyOn(db, 'transaction');
    await expect(readCoManagedNativeSchedules(db, TENANT, async () => calendarActor, { calendar: {
      start: '2025-01-01T00:00:00.000Z', end: '2025-01-02T00:00:00.000Z', afterEntryId: 'not-a-uuid',
    } })).rejects.toBeInstanceOf(CoManagedSharedWorkError);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('rejects a well-formed cursor when the range or filters change before querying', async () => {
    const { createScheduleReadCursor } = await import('@alga-psa/shared/utils/scheduleReadCursor');
    const cursor = createScheduleReadCursor([TENANT, '2025-01-01T00:00:00.000Z', '2025-01-02T00:00:00.000Z', [TECH], []], { entryId: ENTRY });
    const transaction = vi.spyOn(db, 'transaction');
    await expect(readCoManagedNativeSchedules(db, TENANT, async () => calendarActor, { calendar: {
      start: '2025-01-02T00:00:00.000Z', end: '2025-01-03T00:00:00.000Z', technicianIds: [TECH], afterEntryId: cursor,
    } })).rejects.toBeInstanceOf(CoManagedSharedWorkError);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('accepts the exact shared window boundary and rejects one millisecond beyond it', async () => {
    seedWorkspace();
    seedEntry();
    const start = Date.parse('2025-01-01T00:00:00.000Z');
    const boundary = new Date(start + 366 * DAY).toISOString();
    expect((await readWindow(new Date(start).toISOString(), boundary)).handled).toBe(true);
    const transaction = vi.spyOn(db, 'transaction');
    transaction.mockClear();
    await expect(readWindow(new Date(start).toISOString(), new Date(Date.parse(boundary) + 1).toISOString())).rejects.toBeInstanceOf(CoManagedSharedWorkError);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('provider review fixture returns a bounded page and keyset continuation for 501 eligible candidates', async () => {
    seedWorkspace();
    for (let n = 0; n < 501; n++) seedEntry({ entry_id: id(1000 + n), scheduled_start: new Date('2025-01-01T09:00:00.000Z'), scheduled_end: new Date('2025-01-01T10:00:00.000Z') });
    seedEntry({ entry_id: id(999), scheduled_start: new Date('2024-12-31T09:00:00.000Z'), scheduled_end: new Date('2024-12-31T10:00:00.000Z') });
    seedEntry({ entry_id: id(1501), scheduled_start: new Date('2025-01-02T09:00:00.000Z'), scheduled_end: new Date('2025-01-02T10:00:00.000Z') });
    const page = await readWindow('2025-01-01T00:00:00.000Z', '2025-01-02T00:00:00.000Z');
    expect(page).toMatchObject({ handled: true, hasMore: true });
    expect(typeof (page as any).nextCursor).toBe('string');
    expect((page as any).entries).toHaveLength(500);
    const next = await readCoManagedNativeSchedules(db, TENANT, async () => calendarActor, { calendar: {
      start: '2025-01-01T00:00:00.000Z', end: '2025-01-02T00:00:00.000Z', afterEntryId: (page as any).nextCursor,
    } });
    expect(next).toMatchObject({ handled: true, hasMore: false, nextCursor: null });
    expect((next as any).entries).toHaveLength(1);
  });

  it('applies list-mode date bounds before selecting the bounded candidate page', async () => {
    seedWorkspace();
    for (let n = 0; n < 501; n++) seedEntry({ entry_id: id(2000 + n), scheduled_start: new Date('2025-01-01T09:00:00.000Z'), scheduled_end: new Date('2025-01-01T10:00:00.000Z') });
    seedEntry({ entry_id: id(3000), scheduled_start: new Date('2025-01-02T09:00:00.000Z'), scheduled_end: new Date('2025-01-02T10:00:00.000Z') });
    const result = await readCoManagedNativeSchedules(db, TENANT, async () => calendarActor, {
      start: '2025-01-02T00:00:00.000Z', end: '2025-01-03T00:00:00.000Z',
    });
    expect(result).toMatchObject({ handled: true, hasMore: false });
    expect((result as any).entries.map((entry: any) => entry.entry_id)).toEqual([id(3000)]);
  });

  it('reads a full candidate page of old daily COUNT series within the shared budget', async () => {
    seedWorkspace();
    for (let n = 0; n < 500; n++) seedEntry({ entry_id: id(6000 + n), is_recurring: true,
      scheduled_start: new Date('2018-01-01T12:15:00.000Z'), scheduled_end: new Date('2018-01-01T12:45:00.000Z'),
      recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '2018-01-01T00:00:00.000Z', count: 100000 } });
    const result = await readWindow('2026-11-03T12:00:00.000Z', '2026-11-03T13:00:00.000Z');
    expect(result).toMatchObject({ handled: true, hasMore: false, nextCursor: null });
    expect((result as any).entries).toHaveLength(500);
    expect((result as any).entries.every((entry: any) => entry.scheduled_start === '2026-11-03T12:15:00.000Z')).toBe(true);
  });

  it('continues the same calendar query after a page filtered to no authorized entries', async () => {
    seedWorkspace();
    gate.canUpdateOthers = false;
    for (let n = 0; n < 501; n++) seedEntry({ entry_id: id(4000 + n), scheduled_start: new Date('2025-01-01T09:00:00.000Z'), scheduled_end: new Date('2025-01-01T10:00:00.000Z') }, [TECH]);
    const first = await readWindow('2025-01-01T00:00:00.000Z', '2025-01-02T00:00:00.000Z');
    expect(first).toMatchObject({ handled: true, entries: [], hasMore: true });
    const second = await readCoManagedNativeSchedules(db, TENANT, async () => calendarActor, { calendar: {
      start: '2025-01-01T00:00:00.000Z', end: '2025-01-02T00:00:00.000Z', afterEntryId: (first as any).nextCursor,
    } });
    expect(second).toMatchObject({ handled: true, entries: [], hasMore: false, nextCursor: null });
  });

  it('continues normally at the projected occurrence page boundary across recurring masters', async () => {
    seedWorkspace();
    const first = new Date('2025-01-01T09:00:00.000Z');
    for (let n = 0; n < 30; n++) seedEntry({ entry_id: id(100 + n), is_recurring: true,
      scheduled_start: first, scheduled_end: new Date(first.getTime() + 60 * 60 * 1000),
      recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '2025-01-01T00:00:00.000Z' } }, [TECH]);
    const firstPage = await readCoManagedNativeSchedules(db, TENANT, async () => calendarActor, { calendar: {
      start: '2025-01-01T00:00:00.000Z', end: '2026-01-01T00:00:00.000Z', technicianIds: [TECH],
    } });
    expect(firstPage).toMatchObject({ handled: true, hasMore: true });
    expect((firstPage as any).entries).toHaveLength(2000);
    expect((firstPage as any).nextCursor).toBeTruthy();
  });

  it('returns all 3,100 daily occurrences for a dense month through occurrence-aware pages', async () => {
    seedWorkspace();
    const monthStart = new Date('2025-01-01T09:00:00.000Z');
    for (let n = 0; n < 100; n++) seedEntry({ entry_id: id(10000 + n), is_recurring: true,
      scheduled_start: monthStart, scheduled_end: new Date(monthStart.getTime() + 60 * 60 * 1000),
      recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '2025-01-01T00:00:00.000Z' } });
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 5; pageNumber++) {
      const page = await readCoManagedNativeSchedules(db, TENANT, async () => calendarActor, { calendar: {
        start: '2025-01-01T00:00:00.000Z', end: '2025-02-01T00:00:00.000Z', afterEntryId: cursor,
      } });
      expect(page).toMatchObject({ handled: true });
      if (pageNumber === 0) {
        const cursorState = JSON.parse(Buffer.from((page as any).nextCursor, 'base64url').toString());
        expect(cursorState.occurrenceStart).toEqual(expect.any(Number));
      }
      if (pageNumber === 1) expect((page as any).entries.some((entry: any) => entry.original_entry_id === id(10066))).toBe(true);
      for (const entry of (page as any).entries) {
        expect(seen.has(entry.entry_id)).toBe(false);
        seen.add(entry.entry_id);
      }
      if (!(page as any).hasMore) break;
      cursor = (page as any).nextCursor;
    }
    expect(seen.size).toBe(3100);
  });

  it('bounds relevant holiday reads and retains historical recurring holiday exclusions', async () => {
    seedWorkspace();
    for (let n = 0; n < 501; n++) store.seed('holidays', { tenant: TENANT, holiday_id: id(20000 + n),
      schedule_id: null, holiday_date: '2020-01-01', is_recurring: false });
    store.seed('holidays', { tenant: TENANT, holiday_id: id(21000), schedule_id: null,
      holiday_date: '1980-07-04', is_recurring: true });
    const start = new Date('2025-07-01T09:00:00.000Z');
    seedEntry({ is_recurring: true, scheduled_start: start, scheduled_end: new Date(start.getTime() + 3600000),
      recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '2025-07-01T00:00:00.000Z' } });
    const result = await readCoManagedNativeSchedules(db, TENANT, async () => calendarActor, { calendar: {
      start: '2025-07-01T00:00:00.000Z', end: '2025-08-01T00:00:00.000Z', technicianIds: [USER],
    } });
    expect((result as any).entries).toHaveLength(30);
    expect((result as any).entries.some((entry: any) => entry.scheduled_start.startsWith('2025-07-04'))).toBe(false);
  });

  it('fails before authorization when direct schedule lookup sees assignee overflow', async () => {
    seedWorkspace();
    const entryId = id(22000);
    seedEntry({ entry_id: entryId, scheduled_start: new Date('2025-01-01T09:00:00.000Z'),
      scheduled_end: new Date('2025-01-01T10:00:00.000Z') }, Array.from({ length: 101 }, (_, i) => id(23000 + i)));
    await expect(readCoManagedNativeSchedules(db, TENANT, async () => calendarActor, { id: entryId }))
      .rejects.toMatchObject({ name: 'NativeScheduleLimitError' });
  });

  it('filters unrelated expensive recurrence candidates before charging the request budget', async () => {
    seedWorkspace();
    const oldStart = new Date('0001-01-01T09:00:00.000Z');
    seedEntry({ entry_id: id(101), is_recurring: true, scheduled_start: oldStart, scheduled_end: new Date(oldStart.getTime() + 60 * 60 * 1000),
      recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '0001-01-01T00:00:00.000Z', monthOfYear: 2, dayOfMonth: 29 } }, [USER]);
    seedEntry({ entry_id: id(102), scheduled_start: new Date('2025-01-15T09:00:00.000Z'), scheduled_end: new Date('2025-01-15T10:00:00.000Z') }, [TECH]);
    const result = await readCoManagedNativeSchedules(db, TENANT, async () => calendarActor, { calendar: {
      start: '2025-01-01T00:00:00.000Z', end: '2025-02-01T00:00:00.000Z', technicianIds: [TECH],
    } });
    expect(result).toMatchObject({ handled: true, hasMore: false });
    expect((result as any).entries.map((entry: any) => entry.entry_id)).toEqual([id(102)]);
  });

  it('fails explicitly when one selected recurrence exceeds the bounded calendar work budget', async () => {
    seedWorkspace();
    const oldStart = new Date('0001-01-01T09:00:00.000Z');
    seedEntry({ is_recurring: true, scheduled_start: oldStart, scheduled_end: new Date(oldStart.getTime() + 60 * 60 * 1000),
      recurrence_pattern: { frequency: 'monthly', interval: 1, startDate: '0001-01-01T00:00:00.000Z', dayOfMonth: 1 } }, [TECH]);
    await expect(readCoManagedNativeSchedules(db, TENANT, async () => calendarActor, { calendar: {
      start: '2025-01-01T00:00:00.000Z', end: '2025-01-02T00:00:00.000Z', technicianIds: [TECH],
    } })).rejects.toMatchObject({ name: 'NativeScheduleLimitError' });
  });

  it('keeps unassigned appointment requests in technician-filtered results for schedule managers', async () => {
    seedWorkspace();
    store.seed('tickets', { tenant: TENANT, ticket_id: TICKET, title: 'Printer down', client_id: CLIENT, board_id: id(60), assigned_to: TECH, entered_by: USER });
    store.seed('appointment_requests', { tenant: TENANT, appointment_request_id: REQUEST, ticket_id: TICKET, client_id: CLIENT });
    seedEntry({ work_item_type: 'appointment_request', work_item_id: REQUEST,
      scheduled_start: new Date('2025-01-01T09:00:00.000Z'), scheduled_end: new Date('2025-01-01T10:00:00.000Z') }, []);
    const result = await readCoManagedNativeSchedules(db, TENANT, async () => calendarActor, { calendar: {
      start: '2025-01-01T00:00:00.000Z', end: '2025-01-02T00:00:00.000Z', technicianIds: [TECH],
    } });
    expect((result as any).entries.map((entry: any) => entry.work_item_type)).toEqual(['appointment_request']);
  });

  it('accounts filtered recurrence periods across sparse schedules even when overlay filtering removes every result', async () => {
    seedWorkspace();
    const first = new Date('1900-01-01T09:00:00.000Z');
    for (let n = 0; n < 8; n++) seedEntry({ entry_id: id(200 + n), is_recurring: true,
      scheduled_start: first, scheduled_end: new Date(first.getTime() + 60 * 60 * 1000),
      recurrence_pattern: { frequency: 'monthly', interval: 1, startDate: '1900-01-01T00:00:00.000Z', monthOfYear: 2, dayOfMonth: 29 } }, [TECH]);
    await expect(readCoManagedNativeSchedules(db, TENANT, async () => calendarActor, { calendar: {
      start: '2025-01-01T00:00:00.000Z', end: '2025-01-02T00:00:00.000Z', technicianIds: [TECH],
    } })).rejects.toBeInstanceOf(CoManagedSharedWorkError);
  });

  it('returns ordinary overlapping recurrence occurrences inside an allowed interval', async () => {
    seedWorkspace();
    const start = new Date('2025-01-01T23:00:00.000Z');
    seedEntry({ is_recurring: true, scheduled_start: start, scheduled_end: new Date(start.getTime() + 2 * 60 * 60 * 1000),
      recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '2025-01-01T00:00:00.000Z', count: 4 } });
    const result = await readWindow('2025-01-02T00:00:00.000Z', '2025-01-04T00:00:00.000Z');
    expect(result).toMatchObject({ handled: true });
    expect((result as any).entries.map((entry: any) => entry.scheduled_start.slice(0, 10))).toEqual(['2025-01-01', '2025-01-02', '2025-01-03']);
  });

  it('resolves one recurring occurrence by stable master id and exact UTC start', async () => {
    seedWorkspace();
    const start = new Date('2025-01-01T09:00:00.000Z');
    seedEntry({ is_recurring: true, scheduled_start: start, scheduled_end: new Date(start.getTime() + 60 * 60 * 1000),
      recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '2025-01-01T00:00:00.000Z', count: 5 } });

    const result = await readCoManagedNativeSchedules(db, TENANT, async () => calendarActor, {
      id: ENTRY, occurrenceStart: '2025-01-04T09:00:00.000Z',
    });

    expect(result).toMatchObject({ handled: true, hasMore: false, entries: [{
      entry_id: `${ENTRY}_${Date.parse('2025-01-04T09:00:00.000Z')}`,
      original_entry_id: ENTRY,
      scheduled_start: '2025-01-04T09:00:00.000Z',
    }] });
  });

  it('returns no record for an occurrence that is off pattern and refuses cross-tenant actors', async () => {
    seedWorkspace();
    seedEntry({ is_recurring: true, recurrence_pattern: { frequency: 'weekly', interval: 1, startDate: '2026-11-02T00:00:00.000Z', daysOfWeek: [0] } });
    const offPattern = await readCoManagedNativeSchedules(db, TENANT, async () => calendarActor, {
      id: ENTRY, occurrenceStart: '2026-11-04T09:00:00.000Z',
    });
    expect(offPattern).toMatchObject({ handled: true, entries: [] });

    await expect(readCoManagedNativeSchedules(db, TENANT, async () => ({ ...calendarActor, tenant: id(99) }), {
      id: ENTRY, occurrenceStart: '2026-11-02T09:00:00.000Z',
    })).rejects.toBeInstanceOf(CoManagedSharedWorkError);
  });

  it('does not resolve a linked occurrence when the authenticated viewer lacks access', async () => {
    seedWorkspace();
    gate.canUpdateOthers = false;
    seedEntry({ entry_id: ENTRY, is_recurring: true, recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '2026-11-02T00:00:00.000Z' } }, [TECH]);

    await expect(readCoManagedNativeSchedules(db, TENANT, async () => calendarActor, {
      id: ENTRY, occurrenceStart: '2026-11-03T09:00:00.000Z',
    })).rejects.toBeInstanceOf(CoManagedSharedWorkError);
  });

  it('reads an old daily COUNT master for a recent month', async () => {
    seedWorkspace();
    const start = new Date('2018-01-01T09:00:00.000Z');
    seedEntry({ is_recurring: true, scheduled_start: start, scheduled_end: new Date(start.getTime() + 30 * 60 * 1000),
      recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '2018-01-01T00:00:00.000Z', count: 100000 } });
    const result = await readWindow('2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    expect((result as any).entries.map((entry: any) => entry.scheduled_start.slice(0, 10))).toEqual(
      Array.from({ length: 30 }, (_, day) => `2026-11-${String(day + 1).padStart(2, '0')}`));
  });

  it.each([
    ['month selector', { monthOfYear: 11 }, Array.from({ length: 30 }, (_, day) => `2026-11-${String(day + 1).padStart(2, '0')}`)],
    ['day selector', { dayOfMonth: 1 }, ['2026-11-01']],
  ])('seeks old daily COUNT masters with a %s using bounded calendar counting', async (_label, selector, expectedDays) => {
    seedWorkspace();
    const start = new Date('2018-01-01T09:00:00.000Z');
    seedEntry({ is_recurring: true, scheduled_start: start, scheduled_end: new Date(start.getTime() + 30 * 60 * 1000),
      recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '2018-01-01T00:00:00.000Z', count: 100000, ...selector } });
    const result = await readWindow('2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    expect((result as any).entries.map((entry: any) => entry.scheduled_start.slice(0, 10))).toEqual(expectedDays);
  });

  it('reads four old weekly series under the shared request work budget', async () => {
    seedWorkspace();
    for (let n = 0; n < 4; n++) {
      const start = new Date(Date.UTC(2020, 0, 6 + n, 9));
      seedEntry({ entry_id: id(5000 + n), is_recurring: true, scheduled_start: start,
        scheduled_end: new Date(start.getTime() + 30 * 60 * 1000),
        recurrence_pattern: { frequency: 'weekly', interval: 1, startDate: new Date(Date.UTC(2020, 0, 6 + n)).toISOString(), daysOfWeek: [(start.getUTCDay() + 6) % 7] } });
    }
    const result = await readWindow('2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    expect((result as any).entries.length).toBeGreaterThan(12);
  });
});

describe('schedule command: all-day rule', () => {
  beforeEach(() => seedWorkspace());
  const allDay = { title: 'Offsite', is_all_day: true, work_item_type: 'ad_hoc', assigned_user_ids: [USER] };

  it('creates a valid all-day entry (UTC-midnight, exclusive end) and publishes after commit', async () => {
    const result = await commandCoManagedNativeSchedule(db, TENANT, { action: 'create', data: { ...allDay,
      scheduled_start: '2026-11-03T00:00:00.000Z', scheduled_end: '2026-11-04T00:00:00.000Z' } }, identify, publish);
    expect(result).toMatchObject({ handled: true, entry: { title: 'Offsite', is_all_day: true } });
    expect(gate.model.create).toHaveLength(1);
    expect(store.rows('schedule_entries')).toHaveLength(1);
    expect(published).toEqual([{ eventType: 'SCHEDULE_ENTRY_CREATED', payload: { tenantId: TENANT, userId: USER, entryId: store.rows('schedule_entries')[0].entry_id } }]);
    expect(gate.admissionCalls).toBeGreaterThan(0);
  });

  it.each([
    ['a timed boundary', '2026-11-03T09:00:00.000Z', '2026-11-04T00:00:00.000Z'],
    ['a zero-length day', '2026-11-03T00:00:00.000Z', '2026-11-03T00:00:00.000Z'],
    ['an inclusive end on the same day', '2026-11-03T00:00:00.000Z', '2026-11-03T23:59:59.000Z'],
  ])('rejects create with %s and writes nothing', async (_label, scheduled_start, scheduled_end) => {
    await expect(commandCoManagedNativeSchedule(db, TENANT, { action: 'create', data: { ...allDay, scheduled_start, scheduled_end } }, identify, publish))
      .rejects.toThrow(/UTC-midnight|invalid/i);
    expect(store.rows('schedule_entries')).toHaveLength(0);
    expect(published).toEqual([]);
  });

  it('validates a partial edit against the merged row, so the existing all-day flag still governs', async () => {
    seedEntry({ is_all_day: true, scheduled_start: new Date('2026-11-03T00:00:00Z'), scheduled_end: new Date('2026-11-04T00:00:00Z') });
    await expect(commandCoManagedNativeSchedule(db, TENANT, { action: 'update', id: ENTRY, data: { scheduled_end: '2026-11-04T08:00:00.000Z' } }, identify, publish))
      .rejects.toThrow(/UTC-midnight/);
    expect(gate.model.update).toHaveLength(0);
    const ok = await commandCoManagedNativeSchedule(db, TENANT, { action: 'update', id: ENTRY, data: { scheduled_end: '2026-11-05T00:00:00.000Z' } }, identify, publish);
    expect(ok).toMatchObject({ handled: true });
    expect(gate.model.update).toHaveLength(1);
  });

  it('refuses a caller the kernel denies, before any model write', async () => {
    gate.denyKernel = true;
    await expect(commandCoManagedNativeSchedule(db, TENANT, { action: 'create', data: { ...allDay,
      scheduled_start: '2026-11-03T00:00:00.000Z', scheduled_end: '2026-11-04T00:00:00.000Z' } }, identify, publish)).rejects.toBeInstanceOf(CoManagedSharedWorkError);
    expect(gate.model.create).toHaveLength(0);
  });
});

describe('schedule command: recurring scope', () => {
  const pattern = { frequency: 'daily', interval: 1, startDate: '2026-11-02T09:00:00.000Z' };
  const occurrence = new Date('2026-11-04T09:00:00Z').getTime();
  beforeEach(() => {
    seedWorkspace();
    seedEntry({ is_recurring: true, recurrence_pattern: pattern });
  });

  it('single update targets the virtual occurrence id with scope single', async () => {
    await commandCoManagedNativeSchedule(db, TENANT, { action: 'update', id: `${ENTRY}_${occurrence}`, scope: 'single', data: { title: 'Moved' } }, identify, publish);
    expect(gate.model.update).toMatchObject([{ id: `${ENTRY}_${occurrence}`, scope: 'single' }]);
  });

  it('all update on a virtual occurrence rewrites the master, keeping the series anchor date', async () => {
    await commandCoManagedNativeSchedule(db, TENANT, { action: 'update', id: `${ENTRY}_${occurrence}`, scope: 'all', data: { title: 'Series' } }, identify, publish);
    expect(gate.model.update).toHaveLength(1);
    expect(gate.model.update[0].id).toBe(ENTRY);
    expect(new Date(gate.model.update[0].patch.scheduled_start).getDate()).toBe(new Date('2026-11-02T09:00:00Z').getDate());
  });

  it('future delete on a later occurrence keeps the master and passes the occurrence id', async () => {
    await commandCoManagedNativeSchedule(db, TENANT, { action: 'delete', id: `${ENTRY}_${occurrence}`, scope: 'future' }, identify, publish);
    expect(gate.model.delete).toEqual([{ id: `${ENTRY}_${occurrence}`, scope: 'future' }]);
    expect(store.rows('schedule_entries')).toHaveLength(1);
  });

  it('future delete from the first occurrence widens to the whole series', async () => {
    const first = new Date('2026-11-02T09:00:00Z').getTime();
    await commandCoManagedNativeSchedule(db, TENANT, { action: 'delete', id: `${ENTRY}_${first}`, scope: 'future' }, identify, publish);
    expect(gate.model.delete).toEqual([{ id: ENTRY, scope: 'all' }]);
    expect(store.rows('schedule_entries')).toHaveLength(0);
  });

  it('an occurrence the pattern never generates is not found and writes nothing', async () => {
    const offPattern = new Date('2026-11-04T13:30:00Z').getTime();
    await expect(commandCoManagedNativeSchedule(db, TENANT, { action: 'delete', id: `${ENTRY}_${offPattern}`, scope: 'single' }, identify, publish))
      .rejects.toMatchObject({ code: 'SCHEDULE_OCCURRENCE_NOT_FOUND' });
    expect(gate.model.delete).toHaveLength(0);
  });

  it('rejects an unknown scope before opening a transaction', async () => {
    await expect(commandCoManagedNativeSchedule(db, TENANT, { action: 'delete', id: ENTRY, scope: 'bogus' as any }, identify, publish)).rejects.toBeInstanceOf(NativeScheduleError);
  });
});

describe('schedule command: recurrence bounds', () => {
  const start = '2027-01-05T03:00:00.000Z'; // January 4, 10 PM in New York.
  const scheduled_end = '2027-01-05T04:00:00.000Z';
  const createSeries = (endDate: string, endDateKind: string) => commandCoManagedNativeSchedule(db, TENANT, {
    action: 'create', data: {
      title: 'New York evening', scheduled_start: start, scheduled_end,
      recurrence_pattern: { startDate: start, frequency: 'daily', interval: 1, timeZone: 'America/New_York', endDate, endDateKind },
    },
  }, identify, publish);

  beforeEach(() => seedWorkspace());

  it('accepts the same calendar day and keeps its date kind on the stored series', async () => {
    await createSeries('2027-01-04', 'date');
    const [row] = store.rows('schedule_entries');
    expect(row.recurrence_pattern).toMatchObject({ endDate: new Date('2027-01-04T00:00:00Z'), endDateKind: 'date' });
  });

  it('keeps exact UTC midnight as an instant when writing the series', async () => {
    await createSeries('2027-01-06T00:00:00Z', 'instant');
    const [row] = store.rows('schedule_entries');
    expect(row.recurrence_pattern).toMatchObject({ endDate: new Date('2027-01-06T00:00:00Z'), endDateKind: 'instant' });
  });

  it.each([['2027-01-03', 'date'], ['2027-01-05T00:00:00Z', 'instant'], ['2027-01-06', 'unknown']])(
    'rejects the bound %s with kind %s before writing', async (endDate, kind) => {
      await expect(createSeries(endDate, kind)).rejects.toMatchObject({ code: 'SCHEDULE_INVALID' });
      expect(store.rows('schedule_entries')).toEqual([]);
    },
  );
});

describe('schedule command: delete is refused while time points at the entry', () => {
  beforeEach(() => { seedWorkspace(); seedEntry(); });
  const remove = () => commandCoManagedNativeSchedule(db, TENANT, { action: 'delete', id: ENTRY }, identify, publish);

  it('refuses when a time entry references the entry', async () => {
    store.seed('time_entries', { tenant: TENANT, entry_id: id(90), work_item_type: 'ad_hoc', work_item_id: ENTRY });
    await expect(remove()).rejects.toMatchObject({ code: 'SCHEDULE_IN_USE' });
    expect(gate.model.delete).toHaveLength(0);
    expect(store.rows('schedule_entries')).toHaveLength(1);
  });

  it.each(['running', 'paused'])('refuses while a %s timer references the entry', async status => {
    store.seed('time_tracking_sessions', { tenant: TENANT, session_id: id(91), work_item_type: 'ad_hoc', work_item_id: ENTRY, status });
    await expect(remove()).rejects.toMatchObject({ code: 'SCHEDULE_IN_USE' });
    expect(gate.model.delete).toHaveLength(0);
  });

  it('allows deletion once the timer is logged or discarded, and for an unrelated entry\'s time', async () => {
    store.seed('time_tracking_sessions', { tenant: TENANT, session_id: id(91), work_item_type: 'ad_hoc', work_item_id: ENTRY, status: 'logged' },
      { tenant: TENANT, session_id: id(92), work_item_type: 'ad_hoc', work_item_id: ENTRY, status: 'discarded' });
    store.seed('time_entries', { tenant: TENANT, entry_id: id(90), work_item_type: 'ad_hoc', work_item_id: OTHER_ENTRY });
    expect(await remove()).toMatchObject({ handled: true });
    expect(gate.model.delete).toEqual([{ id: ENTRY, scope: undefined }]);
    expect(published).toMatchObject([{ eventType: 'SCHEDULE_ENTRY_DELETED' }]);
  });

  it('time in another tenant does not block', async () => {
    store.seed('time_entries', { tenant: id(999), entry_id: id(90), work_item_type: 'ad_hoc', work_item_id: ENTRY });
    expect(await remove()).toMatchObject({ handled: true });
  });
});

describe('appointment requests on a shared ticket', () => {
  const baseRequest = (overrides: Record<string, any> = {}) => ({ tenant: TENANT, appointment_request_id: REQUEST, ticket_id: TICKET, client_id: null, service_id: SERVICE,
    requested_date: '2026-11-05', requested_time: '10:00:00', requested_duration: 60, requester_timezone: 'UTC', status: 'pending', preferred_assigned_user_id: TECH,
    schedule_entry_id: null, is_authenticated: false, requester_name: 'Pat', requester_email: 'pat@example.com', ...overrides });
  beforeEach(() => {
    seedWorkspace();
    store.seed('tickets', { tenant: TENANT, ticket_id: TICKET, title: 'Printer down', client_id: CLIENT, board_id: id(60), assigned_to: TECH, entered_by: USER });
    store.seed('service_catalog', { tenant: TENANT, service_id: SERVICE, service_name: 'On-site visit' });
  });

  it('approve creates the calendar entry under the reserved id, binds client from the ticket, and publishes CREATED', async () => {
    store.seed('appointment_requests', baseRequest());
    const result: any = await approveCoManagedNativeAppointment(db, TENANT, { id: REQUEST, assignedUserId: TECH, internalNotes: 'bring toner' }, identify, publish);
    expect(result.handled).toBe(true);
    expect(result.request).toMatchObject({ status: 'approved' });
    const [entry] = store.rows('schedule_entries');
    expect(entry).toMatchObject({ work_item_type: 'appointment_request', work_item_id: REQUEST, title: 'Appointment: On-site visit' });
    expect(entry.notes).toContain('bring toner');
    expect(new Date(entry.scheduled_start).toISOString()).toBe('2026-11-05T10:00:00.000Z');
    expect(gate.model.create[0].options).toMatchObject({ entryId: entry.entry_id, assignedUserIds: [TECH], assignedByUserId: USER });
    expect(store.rows('appointment_requests')[0]).toMatchObject({ status: 'approved', schedule_entry_id: entry.entry_id, client_id: CLIENT, ticket_id: TICKET, approved_by_user_id: USER, preferred_assigned_user_id: TECH });
    expect(published).toEqual([{ eventType: 'SCHEDULE_ENTRY_CREATED', payload: { tenantId: TENANT, userId: USER, entryId: entry.entry_id } }]);
  });

  it('approve honours a final date/time override (UTC) and refuses a request that is no longer pending', async () => {
    store.seed('appointment_requests', baseRequest());
    await approveCoManagedNativeAppointment(db, TENANT, { id: REQUEST, assignedUserId: TECH, finalDate: '2026-11-09', finalTime: '14:30' }, identify, publish);
    expect(new Date(store.rows('schedule_entries')[0].scheduled_start).toISOString()).toBe('2026-11-09T14:30:00.000Z');
    await expect(approveCoManagedNativeAppointment(db, TENANT, { id: REQUEST, assignedUserId: TECH }, identify, publish)).rejects.toBeInstanceOf(NativeScheduleRelationError);
    expect(store.rows('schedule_entries')).toHaveLength(1);
  });

  it('approve with an unknown technician rolls back and publishes nothing', async () => {
    store.seed('appointment_requests', baseRequest());
    await expect(approveCoManagedNativeAppointment(db, TENANT, { id: REQUEST, assignedUserId: id(777) }, identify, publish)).rejects.toBeInstanceOf(CoManagedSharedWorkError);
    expect(store.rows('appointment_requests')[0].status).toBe('pending');
    expect(published).toEqual([]);
  });

  describe('with an approved request on the calendar', () => {
    beforeEach(() => {
      seedEntry({ work_item_type: 'appointment_request', work_item_id: REQUEST, scheduled_start: new Date('2026-11-05T10:00:00Z'), scheduled_end: new Date('2026-11-05T11:00:00Z') }, [TECH]);
      store.seed('appointment_requests', baseRequest({ status: 'approved', schedule_entry_id: ENTRY, client_id: CLIENT }));
    });

    it('decline removes the entry and its assignees, records the reason, and publishes DELETED', async () => {
      expect(await declineCoManagedNativeAppointment(db, TENANT, { id: REQUEST, reason: 'No capacity' }, identify, publish)).toEqual({ handled: true });
      expect(store.rows('schedule_entries')).toHaveLength(0);
      expect(store.rows('schedule_entry_assignees')).toHaveLength(0);
      expect(store.rows('appointment_requests')[0]).toMatchObject({ status: 'declined', declined_reason: 'No capacity', approved_by_user_id: USER });
      expect(published).toEqual([{ eventType: 'SCHEDULE_ENTRY_DELETED', payload: { tenantId: TENANT, userId: USER, entryId: ENTRY } }]);
    });

    it('decline needs a reason, and an already declined request cannot be declined again', async () => {
      await expect(declineCoManagedNativeAppointment(db, TENANT, { id: REQUEST, reason: '   ' }, identify, publish)).rejects.toBeInstanceOf(CoManagedSharedWorkError);
      await declineCoManagedNativeAppointment(db, TENANT, { id: REQUEST, reason: 'x' }, identify, publish);
      await expect(declineCoManagedNativeAppointment(db, TENANT, { id: REQUEST, reason: 'again' }, identify, publish)).rejects.toBeInstanceOf(NativeScheduleRelationError);
    });

    it('decline is refused while a running timer points at the calendar entry', async () => {
      store.seed('time_tracking_sessions', { tenant: TENANT, session_id: id(91), work_item_type: 'ad_hoc', work_item_id: ENTRY, status: 'running' });
      await expect(declineCoManagedNativeAppointment(db, TENANT, { id: REQUEST, reason: 'nope' }, identify, publish)).rejects.toBeInstanceOf(NativeScheduleRelationError);
      expect(store.rows('schedule_entries')).toHaveLength(1);
      expect(store.rows('appointment_requests')[0].status).toBe('approved');
    });

    it('reschedule moves the entry and the request in the requester timezone and publishes UPDATED', async () => {
      const result: any = await rescheduleCoManagedNativeAppointment(db, TENANT, { id: REQUEST, date: '2026-11-06', time: '09:15', timezone: 'America/New_York', duration: 30 }, identify, publish);
      expect(result.handled).toBe(true);
      const [entry] = store.rows('schedule_entries');
      expect(new Date(entry.scheduled_start).toISOString()).toBe('2026-11-06T14:15:00.000Z');
      expect(new Date(entry.scheduled_end).toISOString()).toBe('2026-11-06T14:45:00.000Z');
      expect(store.rows('appointment_requests')[0]).toMatchObject({ requested_date: '2026-11-06', requested_time: '09:15', requester_timezone: 'America/New_York', requested_duration: 30, status: 'approved' });
      expect(published).toMatchObject([{ eventType: 'SCHEDULE_ENTRY_UPDATED', payload: { entryId: ENTRY } }]);
    });

    it('reschedule of a declined request is refused and leaves the calendar alone', async () => {
      store.rows('appointment_requests')[0].status = 'declined';
      await expect(rescheduleCoManagedNativeAppointment(db, TENANT, { id: REQUEST, date: '2026-11-06', time: '09:15' }, identify, publish)).rejects.toBeInstanceOf(NativeScheduleRelationError);
      expect(new Date(store.rows('schedule_entries')[0].scheduled_start).toISOString()).toBe('2026-11-05T10:00:00.000Z');
    });
  });
});


describe('bounded calendar read regressions', () => {
  it('resumes a pre-1970 occurrence cursor without rejecting negative timestamps', async () => {
    seedWorkspace();
    const entryId = id(45000);
    seedEntry({ entry_id: entryId, scheduled_start: new Date('1969-01-01T09:00:00.000Z'), scheduled_end: new Date('1969-01-01T10:00:00.000Z'),
      is_recurring: true, recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '1969-01-01T00:00:00.000Z' } });
    const { createScheduleReadCursor } = await import('@alga-psa/shared/utils/scheduleReadCursor');
    const start = '1969-01-01T00:00:00.000Z', end = '1969-02-01T00:00:00.000Z';
    const cursor = createScheduleReadCursor([TENANT, start, end, [], []], { entryId, occurrenceStart: Date.parse('1969-01-10T09:00:00.000Z') });
    const result = await readCoManagedNativeSchedules(db, TENANT, identify, { calendar: { start, end, afterEntryId: cursor } }) as any;
    expect(result.entries.map((entry: any) => new Date(entry.scheduled_start).getUTCDate())).toEqual(Array.from({ length: 21 }, (_, i) => i + 11));
  });

  it('returned cursors remain usable for the maximum technician and calendar filters', async () => {
    seedWorkspace();
    const calendarIds = Array.from({length:100}, (_, n) => id(30000+n));
    for (let n = 0; n < 501; n++) seedEntry({ entry_id: id(10000 + n), calendar_id: calendarIds[n % calendarIds.length], scheduled_start: new Date('2025-01-01T09:00:00Z'), scheduled_end: new Date('2025-01-01T10:00:00Z') }, [TECH]);
    const calendar = { start: '2025-01-01T00:00:00.000Z', end: '2025-01-02T00:00:00.000Z',
      technicianIds: [USER, ...Array.from({length:99}, (_, n) => id(20000+n))],
      calendarIds };
    const first = await readCoManagedNativeSchedules(db, TENANT, identify, {calendar}) as any;
    expect(first.entries).toHaveLength(500);
    expect(first.nextCursor.length).toBeLessThan(2048);
    const second = await readCoManagedNativeSchedules(db, TENANT, identify, {calendar: {...calendar, afterEntryId: first.nextCursor}}) as any;
    expect(second.entries).toHaveLength(1);
  });
  it('collective work exhaustion continues instead of rejecting individually inexpensive series', async () => {
    seedWorkspace();
    for (let n = 0; n < 400; n++) seedEntry({ entry_id: id(10000 + n), is_recurring: true, scheduled_start: new Date('2025-02-01T09:00:00Z'), scheduled_end: new Date('2025-02-01T10:00:00Z'), recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '2025-02-01T00:00:00Z', daysOfWeek: [0] } });
    const calendar = { start: '2025-02-01T00:00:00.000Z', end: '2025-03-01T00:00:00.000Z' };
    const seen = new Set<string>();
    let cursor: string | undefined, pageCount = 0;
    for (;;) {
      const page = await readCoManagedNativeSchedules(db, TENANT, identify, { calendar: { ...calendar, afterEntryId: cursor } }) as any;
      expect(page.handled).toBe(true);
      for (const entry of page.entries) {
        expect(seen.has(entry.entry_id)).toBe(false);
        seen.add(entry.entry_id);
      }
      pageCount++;
      if (!page.hasMore) break;
      cursor = page.nextCursor;
      expect(cursor).toBeTruthy();
    }
    expect(pageCount).toBeGreaterThan(1);
    expect(seen.size).toBe(1600);
  });
});
