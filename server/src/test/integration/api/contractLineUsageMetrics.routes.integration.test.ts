/** GET /api/v1/contract-lines/{id}/usage-metrics against the real schema. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { NextRequest } from 'next/server';
import { v4 as uuidv4 } from 'uuid';

import { BaseService, runWithTenant } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createContractLineFixture, type ContractLineFixture } from '../../../../test-utils/contractLineFixtures';

let db: Knex;
let fx: ContractLineFixture;

const access = vi.hoisted(() => ({
  permission: vi.fn(async (..._args: unknown[]) => true),
  hiddenClientIds: new Set<string>(),
}));

// Authentication only: like the real wrapper, the handler runs in the caller's tenant and its errors are mapped.
vi.mock('@/lib/api/middleware/withApiKeyRouteAuth', async () => {
  const { handleApiError } = await import('@/lib/api/middleware/apiMiddleware');
  return {
    withApiKeyRouteAuth: (handler: (...args: unknown[]) => Promise<Response>) => (...args: unknown[]) =>
      runWithTenant(fx.tenant, () => handler(...args).catch(handleApiError)),
  };
});
vi.mock('@/lib/api/middleware/apiContextPermission', () => ({ hasApiContextPermission: access.permission }));
vi.mock('@/lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/db')>()),
  getConnection: async () => db,
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({
    permits: async (_resource: string, clientId: string) => !access.hiddenClientIds.has(clientId),
  }),
}));

import { GET } from '@/app/api/v1/contract-lines/[id]/usage-metrics/route';

const JANUARY = '?period_start=2026-01-01T00:00:00Z&period_end=2026-02-01T00:00:00Z';

async function metrics(id: string, query = JANUARY) {
  const request = new NextRequest(`http://localhost/api/v1/contract-lines/${id}/usage-metrics${query}`);
  (request as any).context = { tenant: fx.tenant, userId: uuidv4(), user: { user_id: uuidv4() } };
  const response = await GET(request as any, { params: Promise.resolve({ id }) } as any);
  const body = await response.json();
  return { status: response.status, data: body.data, error: body.error };
}

async function user(): Promise<string> {
  const userId = uuidv4();
  await fx.table('users').insert({
    tenant: fx.tenant, user_id: userId, username: userId, email: `${userId}@example.com`, hashed_password: 'x',
  });
  return userId;
}

async function logTime(contractLineId: string, userId: string, serviceId: string, startTime: string, minutes: number) {
  await fx.table('time_entries').insert({
    tenant: fx.tenant, entry_id: uuidv4(), user_id: userId, service_id: serviceId, contract_line_id: contractLineId,
    start_time: startTime, end_time: new Date(new Date(startTime).getTime() + minutes * 60_000).toISOString(),
    billable_duration: minutes, work_date: startTime.slice(0, 10), work_timezone: 'UTC',
  });
}

describe('GET /api/v1/contract-lines/{id}/usage-metrics', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
    vi.spyOn(BaseService.prototype as any, 'getKnex').mockImplementation(async () => ({ knex: db, tenant: fx.tenant }));
  }, 180_000);

  beforeEach(async () => {
    access.permission.mockReset().mockResolvedValue(true);
    access.hiddenClientIds.clear();
    fx = await createContractLineFixture(db);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await db?.destroy();
  });

  it("sums the line's own time per service and user, and its own bucket apart", async () => {
    const clientId = await fx.client();
    const { contractId } = await fx.contract(clientId);
    const [lineId, otherLineId] = [await fx.line(contractId), await fx.line(contractId)];
    const [ann, bob] = [await user(), await user()];
    const [support, projects] = [await fx.service(), await fx.service()];

    await logTime(lineId, ann, support, '2026-01-05T09:00:00Z', 60);
    await logTime(lineId, bob, support, '2026-01-06T09:00:00Z', 30);
    await logTime(lineId, ann, projects, '2026-01-07T09:00:00Z', 15);
    await logTime(lineId, ann, support, '2026-02-01T00:00:00Z', 500); // the window excludes its end
    await logTime(otherLineId, ann, support, '2026-01-05T09:00:00Z', 900);
    await fx.bucketUsage(clientId, lineId, { start: '2026-01-01', end: '2026-01-31', minutes: 640, overage: 40 });
    await fx.bucketUsage(clientId, otherLineId, { start: '2026-01-01', end: '2026-01-31', minutes: 999, overage: 99 });

    const { status, data } = await metrics(lineId);
    expect(status).toBe(200);
    expect(data).toEqual({
      period_start: '2026-01-01T00:00:00.000Z',
      period_end: '2026-02-01T00:00:00.000Z',
      billable_usage: 105,
      usage_by_service: { [support]: 90, [projects]: 15 },
      usage_by_user: { [ann]: 75, [bob]: 30 },
      bucket_minutes_used: 640,
      overage_usage: 40,
    });
    expect(access.permission).toHaveBeenCalledWith(expect.anything(), 'billing', 'read', db);
  });

  it('answers zeros for a line without usage, over the last 30 days by default', async () => {
    const { contractId } = await fx.contract(await fx.client());
    const { status, data } = await metrics(await fx.line(contractId), '');
    expect(status).toBe(200);
    expect(data).toMatchObject({ billable_usage: 0, bucket_minutes_used: 0, overage_usage: 0, usage_by_user: {} });
    expect(Date.parse(data.period_end) - Date.parse(data.period_start)).toBe(30 * 86_400_000);
  });

  it.each([
    ['an unreadable date', '?period_start=yesterday'],
    ['an empty window', '?period_start=2026-02-01T00:00:00Z&period_end=2026-01-01T00:00:00Z'],
  ])('answers 400 for %s', async (_case, query) => {
    const { contractId } = await fx.contract(await fx.client());
    const { status, error } = await metrics(await fx.line(contractId), query);
    expect(status).toBe(400);
    expect(error.code).toBe('VALIDATION_ERROR');
  });

  it('answers 400 for a malformed id and 404 for an unknown line', async () => {
    expect((await metrics('not-a-uuid')).status).toBe(400);
    expect((await metrics(uuidv4())).status).toBe(404);
  });

  it('answers 403 without billing:read or outside the client scope', async () => {
    const clientId = await fx.client();
    const { contractId } = await fx.contract(clientId);
    const lineId = await fx.line(contractId);
    access.hiddenClientIds.add(clientId);
    expect((await metrics(lineId)).status).toBe(403);
    access.hiddenClientIds.clear();
    access.permission.mockResolvedValue(false);
    expect((await metrics(lineId)).status).toBe(403);
  });
});
