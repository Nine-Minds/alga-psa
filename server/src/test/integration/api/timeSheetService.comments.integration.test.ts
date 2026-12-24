import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { TimeSheetService } from '@/lib/api/services/TimeSheetService';
import { ForbiddenError, NotFoundError } from '@/lib/api/middleware/apiMiddleware';

/**
 * GitHub #3806: GET/POST /api/v1/time-sheets/:id/comments. The route only checks time_sheet:read, so the service owns
 * who may read or comment on whose sheet, by the same rule as addCommentToTimeSheet / fetchTimeSheetComments.
 */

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

let db: Knex;
const tenantsToCleanup = new Set<string>();

const tenantTable = (tenantId: string, table: string) => tenantDb(db, tenantId).table(table);
const tenantRows = () =>
  tenantDb(db, '__test_tenant_fixture__').unscoped('tenants', 'test fixture creates and removes tenant rows');

async function seedUser(tenantId: string, first: string): Promise<string> {
  const userId = uuidv4();
  await tenantTable(tenantId, 'users').insert({
    tenant: tenantId,
    user_id: userId,
    username: `tc-${userId.slice(0, 8)}`,
    hashed_password: 'not-used',
    user_type: 'internal',
    email: `${userId.slice(0, 8)}@example.com`,
    first_name: first,
    last_name: 'Tester',
  });
  return userId;
}

/** A tenant with a DRAFT sheet of `owner`, and an `other` user holding nothing but read. */
async function seed() {
  const tenantId = uuidv4();
  tenantsToCleanup.add(tenantId);
  await tenantRows().insert({
    tenant: tenantId,
    client_name: `TS Comments Tenant ${tenantId.slice(0, 8)}`,
    email: `tenant-${tenantId.slice(0, 8)}@example.com`,
  });
  const owner = await seedUser(tenantId, 'Owner');
  const other = await seedUser(tenantId, 'Other');
  const periodId = uuidv4();
  await tenantTable(tenantId, 'time_periods').insert({
    period_id: periodId, tenant: tenantId, start_date: '2026-01-05', end_date: '2026-01-12',
  });
  const sheetId = uuidv4();
  await tenantTable(tenantId, 'time_sheets').insert({
    tenant: tenantId, id: sheetId, user_id: owner, period_id: periodId, approval_status: 'DRAFT',
  });
  grants.byUser.set(owner, new Set(['time_sheet:read']));
  grants.byUser.set(other, new Set(['time_sheet:read']));
  return { tenantId, owner, other, sheetId };
}

function serviceFor(tenantId: string): TimeSheetService {
  const service = new TimeSheetService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: tenantId });
  return service;
}

const contextFor = (tenantId: string, userId: string) =>
  ({ tenant: tenantId, userId, user: { user_id: userId, tenant: tenantId, user_type: 'internal' } }) as any;

const storedComments = (tenantId: string) => tenantTable(tenantId, 'time_sheet_comments').select('*');

describe('time sheet comments over REST (real Postgres)', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
  });

  afterEach(async () => {
    grants.byUser.clear();
    for (const tenantId of tenantsToCleanup) {
      for (const table of ['time_sheet_comments', 'time_sheets', 'time_periods', 'team_members', 'teams', 'users']) {
        await tenantTable(tenantId, table).del();
      }
      await tenantRows().where({ tenant: tenantId }).del();
    }
    tenantsToCleanup.clear();
  });

  afterAll(async () => {
    if (db) await db.destroy();
  });

  it('the owner comments on a DRAFT sheet and reads it back, without the sheet changing', async () => {
    const f = await seed();
    // Holding approve does not turn a comment on one's own sheet into an approver's.
    grants.byUser.get(f.owner)!.add('time_sheet:approve');
    const service = serviceFor(f.tenantId);
    const ctx = contextFor(f.tenantId, f.owner);

    const created = await service.addComment(f.sheetId, { comment: 'left early on Friday' }, ctx);
    expect(created).toMatchObject({ comment: 'left early on Friday', user_id: f.owner, is_approver: false });

    const listed = await service.getCommentsForCaller(f.sheetId, ctx);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      comment_id: created.comment_id, comment: 'left early on Friday', is_approver: false, user_name: 'Owner Tester',
    });
    const sheet = await tenantTable(f.tenantId, 'time_sheets').where({ id: f.sheetId }).first();
    expect(sheet).toMatchObject({ approval_status: 'DRAFT', submitted_at: null });
  });

  it('an unknown sheet, or one of another tenant, is 404 for both calls and stores nothing', async () => {
    const f = await seed();
    const foreign = await seed();
    const service = serviceFor(f.tenantId);
    const ctx = contextFor(f.tenantId, f.owner);

    for (const id of [uuidv4(), foreign.sheetId]) {
      await expect(service.addComment(id, { comment: 'x' }, ctx)).rejects.toBeInstanceOf(NotFoundError);
      await expect(service.getCommentsForCaller(id, ctx)).rejects.toBeInstanceOf(NotFoundError);
    }
    expect(await storedComments(f.tenantId)).toHaveLength(0);
    expect(await storedComments(foreign.tenantId)).toHaveLength(0);
  });

  it.each([
    ['without time_sheet:approve', ['time_sheet:read', 'time_sheet:read_all', 'time_sheet:update']],
  ])('a non-owner %s can neither comment nor read (403)', async (_label, held) => {
    const f = await seed();
    grants.byUser.set(f.other, new Set(held));
    const service = serviceFor(f.tenantId);
    const ctx = contextFor(f.tenantId, f.other);

    await expect(service.addComment(f.sheetId, { comment: 'x' }, ctx)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(service.getCommentsForCaller(f.sheetId, ctx)).rejects.toBeInstanceOf(ForbiddenError);
    expect(await storedComments(f.tenantId)).toHaveLength(0);
  });

  it.each([
    ['only time_sheet:read', ['time_sheet:read']],
    ['approve but neither read_all nor a managed owner', ['time_sheet:read', 'time_sheet:approve']],
  ])('a foreign sheet is 404, not 403, for a caller with %s: GET and POST /comments share the read scope', async (_label, held) => {
    const f = await seed();
    grants.byUser.set(f.other, new Set(held));
    const service = serviceFor(f.tenantId);
    const ctx = contextFor(f.tenantId, f.other);

    await expect(service.getCommentsForCaller(f.sheetId, ctx)).rejects.toBeInstanceOf(NotFoundError);
    await expect(service.addComment(f.sheetId, { comment: 'x' }, ctx)).rejects.toBeInstanceOf(NotFoundError);
    expect(await storedComments(f.tenantId)).toHaveLength(0);
  });

  it('the manager of the owner comments as an approver', async () => {
    const f = await seed();
    grants.byUser.get(f.other)!.add('time_sheet:approve');
    const teamId = uuidv4();
    await tenantTable(f.tenantId, 'teams').insert({
      tenant: f.tenantId, team_id: teamId, team_name: 'Comment team', manager_id: f.other,
    });
    await tenantTable(f.tenantId, 'team_members').insert({ tenant: f.tenantId, team_id: teamId, user_id: f.owner });
    const service = serviceFor(f.tenantId);
    const ctx = contextFor(f.tenantId, f.other);

    const created = await service.addComment(f.sheetId, { comment: 'please add the ticket' }, ctx);
    expect(created).toMatchObject({ user_id: f.other, is_approver: true });
    expect(await service.getCommentsForCaller(f.sheetId, ctx)).toHaveLength(1);
  });
});
