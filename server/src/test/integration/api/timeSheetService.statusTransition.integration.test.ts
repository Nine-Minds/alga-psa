import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { TimeSheetService } from '@/lib/api/services/TimeSheetService';
import { ConflictError, ForbiddenError } from '@/lib/api/middleware/apiMiddleware';

/**
 * alga-2026-0003017: time_sheets.approval_status is derived state. PUT /api/v1/time-sheets/:id is a thin wrapper
 * over TimeSheetService.update, so these drive the service against real Postgres. Every status change must run the
 * transition table in services/timeSheetStatus.ts (capability + from-state + side effects).
 */

vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

// RBAC itself is not under test; the permissions each actor holds are set per test.
const grants = vi.hoisted(() => {
  const byUser = new Map<string, Set<string>>();
  return {
    byUser,
    check: async (user: { user_id: string }, resource: string, action: string) =>
      byUser.get(user.user_id)?.has(`${resource}:${action}`) ?? false,
  };
});
vi.mock('server/src/lib/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasPermission: vi.fn(grants.check),
}));
// The delegation core reads permissions through the package's own rbac module.
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasPermission: vi.fn(grants.check),
}));

// Who counts as a seat technician is decided elsewhere (timeEntryMode); only the guard's effect is under test.
const seat = vi.hoisted(() => ({ userIds: new Set<string>() }));
vi.mock('@alga-psa/scheduling/lib/seatTimeAccess', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/scheduling/lib/seatTimeAccess')>();
  return {
    ...actual,
    assertTimesheetSubmissionAvailable: async (...args: Parameters<typeof actual.assertTimesheetSubmissionAvailable>) => {
      if (seat.userIds.has(args[2])) throw new actual.SeatTimeAccessError('SEAT_TIMESHEET_SUBMISSION_UNAVAILABLE');
      return actual.assertTimesheetSubmissionAvailable(...args);
    },
  };
});

let db: Knex;
const tenantsToCleanup = new Set<string>();

const tenantTable = (tenantId: string, table: string) => tenantDb(db, tenantId).table(table);
const tenantRows = () =>
  tenantDb(db, '__test_tenant_fixture__').unscoped('tenants', 'test fixture creates and removes tenant rows');

async function cleanupTenant(tenantId: string) {
  await tenantTable(tenantId, 'time_sheet_comments').del();
  await tenantTable(tenantId, 'time_entries').del();
  await tenantTable(tenantId, 'time_sheets').del();
  await tenantTable(tenantId, 'time_periods').del();
  await tenantTable(tenantId, 'team_members').del();
  await tenantTable(tenantId, 'teams').del();
  await tenantTable(tenantId, 'users').del();
  await tenantRows().where({ tenant: tenantId }).del();
}

async function seedUser(tenantId: string, first: string): Promise<string> {
  const userId = uuidv4();
  await tenantTable(tenantId, 'users').insert({
    tenant: tenantId,
    user_id: userId,
    username: `ts-${userId.slice(0, 8)}`,
    hashed_password: 'not-used',
    user_type: 'internal',
    email: `${userId.slice(0, 8)}@example.com`,
    first_name: first,
    last_name: 'Tester',
  });
  return userId;
}

async function seed() {
  const tenantId = uuidv4();
  tenantsToCleanup.add(tenantId);
  await tenantRows().insert({
    tenant: tenantId,
    client_name: `TS Status Tenant ${tenantId.slice(0, 8)}`,
    email: `tenant-${tenantId.slice(0, 8)}@example.com`,
  });
  const owner = await seedUser(tenantId, 'Owner');
  const approver = await seedUser(tenantId, 'Approver');
  const other = await seedUser(tenantId, 'Other');
  const periodId = uuidv4();
  await tenantTable(tenantId, 'time_periods').insert({
    period_id: periodId,
    tenant: tenantId,
    start_date: '2026-01-05',
    end_date: '2026-01-12',
  });
  grants.byUser.set(owner, new Set(['time_sheet:read', 'time_sheet:update', 'time_sheet:submit']));
  // read_all lets the scoped read admit the sheet, so the denial under test is the missing manage grant.
  grants.byUser.set(other, new Set(['time_sheet:read', 'time_sheet:read_all', 'time_sheet:update', 'time_sheet:submit']));
  grants.byUser.set(approver, new Set(['time_sheet:read', 'time_sheet:read_all', 'time_sheet:update', 'time_sheet:submit', 'time_sheet:approve', 'time_sheet:manage']));
  return { tenantId, owner, approver, other, periodId };
}

async function seedSheet(
  f: { tenantId: string; periodId: string },
  userId: string,
  status: string,
  opts: { entries?: number; notes?: string; periodId?: string } = {}
) {
  const id = uuidv4();
  await tenantTable(f.tenantId, 'time_sheets').insert({
    tenant: f.tenantId,
    id,
    user_id: userId,
    period_id: opts.periodId ?? f.periodId,
    approval_status: status,
    notes: opts.notes ?? null,
  });
  const entryIds: string[] = [];
  for (let i = 0; i < (opts.entries ?? 1); i++) {
    const entryId = uuidv4();
    entryIds.push(entryId);
    await tenantTable(f.tenantId, 'time_entries').insert({
      tenant: f.tenantId,
      entry_id: entryId,
      user_id: userId,
      time_sheet_id: id,
      start_time: '2026-01-05T09:00:00Z',
      end_time: '2026-01-05T10:00:00Z',
      work_date: '2026-01-05',
      work_timezone: 'UTC',
      approval_status: status === 'DRAFT' ? 'DRAFT' : 'SUBMITTED',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
  }
  return { id, entryIds };
}

const sheetRow = (tenantId: string, id: string) => tenantTable(tenantId, 'time_sheets').where({ id }).first();
const entryRows = (tenantId: string, id: string) =>
  tenantTable(tenantId, 'time_entries').where({ time_sheet_id: id }).orderBy('entry_id').select('*');

function serviceFor(tenantId: string): TimeSheetService {
  const service = new TimeSheetService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: tenantId });
  return service;
}

const contextFor = (tenantId: string, userId: string) =>
  ({ tenant: tenantId, userId, user: { user_id: userId, tenant: tenantId, user_type: 'internal' } }) as any;

describe('TimeSheetService.update approval_status is a requested transition (real Postgres)', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
  });

  afterEach(async () => {
    grants.byUser.clear();
    seat.userIds.clear();
    for (const tenantId of tenantsToCleanup) await cleanupTenant(tenantId);
    tenantsToCleanup.clear();
  });

  afterAll(async () => {
    if (db) await db.destroy();
  });

  it('1. an owner without time_sheet:approve cannot approve their own DRAFT sheet via update (403, nothing touched)', async () => {
    const f = await seed();
    const sheet = await seedSheet(f, f.owner, 'DRAFT');
    const before = { sheet: await sheetRow(f.tenantId, sheet.id), entries: await entryRows(f.tenantId, sheet.id) };

    await expect(
      serviceFor(f.tenantId).update(sheet.id, { approval_status: 'APPROVED' }, contextFor(f.tenantId, f.owner))
    ).rejects.toBeInstanceOf(ForbiddenError);

    expect(await sheetRow(f.tenantId, sheet.id)).toEqual(before.sheet);
    expect(await entryRows(f.tenantId, sheet.id)).toEqual(before.entries);
  });

  it('2. an approver updating a SUBMITTED sheet to APPROVED yields exactly the state the approve verb produces', async () => {
    const f = await seed();
    const viaUpdate = await seedSheet(f, f.owner, 'SUBMITTED', { entries: 2 });
    const distinctPeriodId = uuidv4();
    await tenantTable(f.tenantId, 'time_periods').insert({
      tenant: f.tenantId, period_id: distinctPeriodId, start_date: '2026-01-13', end_date: '2026-01-20',
    });
    const viaVerb = await seedSheet(f, f.owner, 'SUBMITTED', { entries: 2, periodId: distinctPeriodId });
    const svc = serviceFor(f.tenantId);
    const ctx = contextFor(f.tenantId, f.approver);

    await svc.update(viaUpdate.id, { approval_status: 'APPROVED' }, ctx);
    await svc.approveTimeSheet(viaVerb.id, {} as any, ctx);

    const normSheet = (r: any, id: string) => {
      const { id: _id, period_id: _periodId, approved_at, ...rest } = r;
      expect(approved_at).toBeInstanceOf(Date);
      expect(r.id).toBe(id);
      return rest;
    };
    const normEntries = (rows: any[]) =>
      rows.map(({ entry_id, time_sheet_id, updated_at, created_at, ...rest }) => rest);

    const a = await sheetRow(f.tenantId, viaUpdate.id);
    const b = await sheetRow(f.tenantId, viaVerb.id);
    expect(a.approval_status).toBe('APPROVED');
    expect(a.approved_by).toBe(f.approver);
    expect(normSheet(a, viaUpdate.id)).toEqual(normSheet(b, viaVerb.id));
    const ea = await entryRows(f.tenantId, viaUpdate.id);
    expect(ea.every((e) => e.approval_status === 'APPROVED')).toBe(true);
    expect(normEntries(ea)).toEqual(normEntries(await entryRows(f.tenantId, viaVerb.id)));
  });

  it('3. an owner submits their own DRAFT sheet with entries (submitted_at set); the same PUT on another user\'s sheet is 403', async () => {
    const f = await seed();
    const mine = await seedSheet(f, f.owner, 'DRAFT');
    const theirs = await seedSheet(f, f.other, 'DRAFT');
    const svc = serviceFor(f.tenantId);

    const updated = await svc.update(mine.id, { approval_status: 'SUBMITTED' }, contextFor(f.tenantId, f.owner));
    expect(updated.approval_status).toBe('SUBMITTED');
    expect((await sheetRow(f.tenantId, mine.id)).submitted_at).toBeInstanceOf(Date);

    // PUT keeps its own guard: another user's sheet needs time_sheet:manage, whatever /submit would allow.
    grants.byUser.get(f.owner)!.add('time_sheet:approve').add('time_sheet:read_all');
    await expect(
      svc.update(theirs.id, { approval_status: 'SUBMITTED' }, contextFor(f.tenantId, f.owner))
    ).rejects.toBeInstanceOf(ForbiddenError);
    const row = await sheetRow(f.tenantId, theirs.id);
    expect(row.approval_status).toBe('DRAFT');
    expect(row.submitted_at).toBeNull();
  });

  describe('submit follows the UI rule: time_sheet:submit, on one\'s own sheet or one the caller may act on', () => {
    const submitAs = (f: { tenantId: string }, sheetId: string, userId: string) =>
      serviceFor(f.tenantId).submitTimeSheet(sheetId, {} as any, contextFor(f.tenantId, userId));

    async function makeManagerOf(tenantId: string, managerId: string, memberId: string) {
      const teamId = uuidv4();
      await tenantTable(tenantId, 'teams').insert({
        tenant: tenantId, team_id: teamId, team_name: 'Submit team', manager_id: managerId,
      });
      await tenantTable(tenantId, 'team_members').insert({ tenant: tenantId, team_id: teamId, user_id: memberId });
    }

    it('an owner holding only time_sheet:submit can submit', async () => {
      const f = await seed();
      grants.byUser.set(f.owner, new Set(['time_sheet:submit']));
      const sheet = await seedSheet(f, f.owner, 'DRAFT');

      expect((await submitAs(f, sheet.id, f.owner)).approval_status).toBe('SUBMITTED');
    });

    it('an owner holding only time_sheet:update is 403 through submit and through PUT, and the row is unchanged', async () => {
      const f = await seed();
      grants.byUser.set(f.owner, new Set(['time_sheet:update']));
      const sheet = await seedSheet(f, f.owner, 'DRAFT');
      const before = await sheetRow(f.tenantId, sheet.id);

      await expect(submitAs(f, sheet.id, f.owner)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        serviceFor(f.tenantId).update(sheet.id, { approval_status: 'SUBMITTED' }, contextFor(f.tenantId, f.owner))
      ).rejects.toBeInstanceOf(ForbiddenError);
      expect(await sheetRow(f.tenantId, sheet.id)).toEqual(before);
    });

    it('a delegate with approve and read_all can submit another user\'s sheet', async () => {
      const f = await seed();
      grants.byUser.set(f.other, new Set(['time_sheet:submit', 'time_sheet:approve', 'time_sheet:read_all']));
      const sheet = await seedSheet(f, f.owner, 'DRAFT');

      expect((await submitAs(f, sheet.id, f.other)).approval_status).toBe('SUBMITTED');
    });

    it('an approver without read_all can submit only for a user they manage', async () => {
      const f = await seed();
      grants.byUser.set(f.other, new Set(['time_sheet:submit', 'time_sheet:approve']));
      const sheet = await seedSheet(f, f.owner, 'DRAFT');

      await expect(submitAs(f, sheet.id, f.other)).rejects.toBeInstanceOf(ForbiddenError);
      expect((await sheetRow(f.tenantId, sheet.id)).approval_status).toBe('DRAFT');

      await makeManagerOf(f.tenantId, f.other, f.owner);
      expect((await submitAs(f, sheet.id, f.other)).approval_status).toBe('SUBMITTED');
    });

    it.each([
      ['without time_sheet:approve', ['time_sheet:submit', 'time_sheet:read_all']],
      ['without time_sheet:submit', ['time_sheet:update', 'time_sheet:approve', 'time_sheet:read_all']],
    ])('a delegate %s is 403', async (_label, held) => {
      const f = await seed();
      grants.byUser.set(f.other, new Set(held));
      const sheet = await seedSheet(f, f.owner, 'DRAFT');

      await expect(submitAs(f, sheet.id, f.other)).rejects.toBeInstanceOf(ForbiddenError);
      expect((await sheetRow(f.tenantId, sheet.id)).approval_status).toBe('DRAFT');
    });

    it('a co-managed seat technician can never submit, even their own sheet', async () => {
      const f = await seed();
      const sheet = await seedSheet(f, f.owner, 'DRAFT');
      seat.userIds.add(f.owner);

      await expect(submitAs(f, sheet.id, f.owner)).rejects.toMatchObject({
        statusCode: 403, message: expect.stringContaining('not available for operational time'),
      });
      expect((await sheetRow(f.tenantId, sheet.id)).approval_status).toBe('DRAFT');
    });
  });

  it('4. supplying the current status is a no-op', async () => {
    const f = await seed();
    const sheet = await seedSheet(f, f.owner, 'DRAFT');
    const before = await sheetRow(f.tenantId, sheet.id);

    const updated = await serviceFor(f.tenantId).update(
      sheet.id,
      { approval_status: 'DRAFT' },
      contextFor(f.tenantId, f.owner)
    );

    expect(updated.approval_status).toBe('DRAFT');
    expect(await sheetRow(f.tenantId, sheet.id)).toEqual(before);
  });

  it('5. a refused transition preserves the existing sheet', async () => {
    const f = await seed();
    const sheet = await seedSheet(f, f.owner, 'DRAFT', { notes: 'original' });
    const before = await sheetRow(f.tenantId, sheet.id);

    await expect(
      serviceFor(f.tenantId).update(
        sheet.id,
        { approval_status: 'APPROVED' },
        contextFor(f.tenantId, f.owner)
      )
    ).rejects.toBeInstanceOf(ForbiddenError);

    expect(await sheetRow(f.tenantId, sheet.id)).toEqual(before);
  });

  it('6. APPROVED from CHANGES_REQUESTED is 409, and so is re-opening to DRAFT', async () => {
    const f = await seed();
    const sheet = await seedSheet(f, f.owner, 'CHANGES_REQUESTED');
    const svc = serviceFor(f.tenantId);

    await expect(
      svc.update(sheet.id, { approval_status: 'APPROVED' }, contextFor(f.tenantId, f.approver))
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      svc.update(sheet.id, { approval_status: 'DRAFT' }, contextFor(f.tenantId, f.approver))
    ).rejects.toBeInstanceOf(ConflictError);
    expect((await sheetRow(f.tenantId, sheet.id)).approval_status).toBe('CHANGES_REQUESTED');
  });

  it('7. an approver approves a SUBMITTED sheet and every commercial entry on it', async () => {
    const f = await seed();
    const sheet = await seedSheet(f, f.owner, 'SUBMITTED', { entries: 2 });

    await serviceFor(f.tenantId).approveTimeSheet(sheet.id, {} as any, contextFor(f.tenantId, f.approver));

    const row = await sheetRow(f.tenantId, sheet.id);
    expect(row.approval_status).toBe('APPROVED');
    expect(row.approved_by).toBe(f.approver);
    expect(row.approved_at).toBeInstanceOf(Date);
    expect((await entryRows(f.tenantId, sheet.id)).every((e) => e.approval_status === 'APPROVED')).toBe(true);
  });

  it('8. approve is a 409 from CHANGES_REQUESTED and nothing moves', async () => {
    const f = await seed();
    const sheet = await seedSheet(f, f.owner, 'CHANGES_REQUESTED');

    await expect(
      serviceFor(f.tenantId).approveTimeSheet(sheet.id, {} as any, contextFor(f.tenantId, f.approver))
    ).rejects.toBeInstanceOf(ConflictError);
    expect((await sheetRow(f.tenantId, sheet.id)).approval_status).toBe('CHANGES_REQUESTED');
  });

  // canManageTimeSheets is the "act on another user's sheet" guard. time_sheet:update is a default Technician
  // permission (catalog.cjs), so it must NOT be what grants cross-user write; time_sheet:manage is.
  describe('cross-user authority needs time_sheet:manage, not time_sheet:update', () => {
    it('a. update-only user cannot edit another user\'s DRAFT sheet (403, notes unchanged)', async () => {
      const f = await seed();
      const sheet = await seedSheet(f, f.owner, 'DRAFT', { notes: 'original' });

      await expect(
        serviceFor(f.tenantId).update(sheet.id, { approval_status: 'SUBMITTED' }, contextFor(f.tenantId, f.other))
      ).rejects.toBeInstanceOf(ForbiddenError);

      expect((await sheetRow(f.tenantId, sheet.id)).notes).toBe('original');
    });

    it('b. update-only user cannot delete another user\'s DRAFT sheet (403, row remains)', async () => {
      const f = await seed();
      const sheet = await seedSheet(f, f.owner, 'DRAFT');

      await expect(
        serviceFor(f.tenantId).delete(sheet.id, contextFor(f.tenantId, f.other))
      ).rejects.toBeInstanceOf(ForbiddenError);

      expect(await sheetRow(f.tenantId, sheet.id)).toBeTruthy();
    });

    it('c. update-only owner cannot edit their own APPROVED sheet (409 immutability, notes unchanged)', async () => {
      const f = await seed();
      const sheet = await seedSheet(f, f.owner, 'APPROVED', { notes: 'original' });

      await expect(
        serviceFor(f.tenantId).update(sheet.id, { approval_status: 'APPROVED' }, contextFor(f.tenantId, f.owner))
      ).rejects.toBeInstanceOf(ConflictError);

      expect((await sheetRow(f.tenantId, sheet.id)).notes).toBe('original');
    });

    it('d. a manager with submit and read_all can submit another user\'s sheet', async () => {
      const f = await seed();
      grants.byUser.set(f.other, new Set(['time_sheet:update', 'time_sheet:manage', 'time_sheet:submit', 'time_sheet:read_all']));
      const sheet = await seedSheet(f, f.owner, 'DRAFT', { notes: 'original' });
      const input = { approval_status: 'SUBMITTED' as const, notes: 'ignored' };

      const updated = await serviceFor(f.tenantId).update(sheet.id, input, contextFor(f.tenantId, f.other));

      expect(updated).not.toHaveProperty('notes');
      expect(await sheetRow(f.tenantId, sheet.id)).toMatchObject({
        user_id: f.owner, approval_status: 'SUBMITTED', notes: 'original',
      });
    });
  });

  describe('transition notes live in time_sheet_comments, not time_sheets columns', () => {
    const commentsFor = (tenantId: string, id: string) =>
      tenantTable(tenantId, 'time_sheet_comments').where({ time_sheet_id: id }).select('*');

    it('submitTimeSheet with submission_notes stores a non-approver comment', async () => {
      const f = await seed();
      const sheet = await seedSheet(f, f.owner, 'DRAFT');

      await serviceFor(f.tenantId).submitTimeSheet(
        sheet.id,
        { submission_notes: 'please review' } as any,
        contextFor(f.tenantId, f.owner)
      );

      const row = await sheetRow(f.tenantId, sheet.id);
      expect(row.approval_status).toBe('SUBMITTED');
      expect(row.submitted_at).toBeInstanceOf(Date);
      const comments = await commentsFor(f.tenantId, sheet.id);
      expect(comments).toHaveLength(1);
      expect(comments[0].comment).toBe('please review');
      expect(comments[0].is_approver).toBe(false);
      expect(comments[0].user_id).toBe(f.owner);
    });

    it('requestChanges with change_reason and detailed_feedback stores the approver comment', async () => {
      const f = await seed();
      const sheet = await seedSheet(f, f.owner, 'SUBMITTED');

      await serviceFor(f.tenantId).requestChanges(
        sheet.id,
        { change_reason: 'r', detailed_feedback: 'd' } as any,
        contextFor(f.tenantId, f.approver)
      );

      expect((await sheetRow(f.tenantId, sheet.id)).approval_status).toBe('CHANGES_REQUESTED');
      const comments = await commentsFor(f.tenantId, sheet.id);
      expect(comments).toHaveLength(1);
      expect(comments[0].comment).toBe('Changes requested: r\n\nDetails: d');
      expect(comments[0].is_approver).toBe(true);
    });

    it('update to CHANGES_REQUESTED without a reason is a 400 and writes nothing', async () => {
      const f = await seed();
      const sheet = await seedSheet(f, f.owner, 'SUBMITTED', { notes: 'original' });

      await expect(
        serviceFor(f.tenantId).update(
          sheet.id,
          { approval_status: 'CHANGES_REQUESTED' },
          contextFor(f.tenantId, f.approver)
        )
      ).rejects.toMatchObject({ statusCode: 400, name: 'ValidationError' });

      const row = await sheetRow(f.tenantId, sheet.id);
      expect(row.approval_status).toBe('SUBMITTED');
      expect(row.notes).toBe('original');
      expect(await commentsFor(f.tenantId, sheet.id)).toHaveLength(0);
    });
  });
});
