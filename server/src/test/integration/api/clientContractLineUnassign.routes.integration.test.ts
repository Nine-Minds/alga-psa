/**
 * DELETE /api/v1/client-contract-lines/{id} against the real schema, removal rule included.
 * The rule used to be stubbed in tests because it queried a column `invoices` never had,
 * which made every real call a 500 (alga-2026-0003741).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { NextRequest } from 'next/server';
import { v4 as uuidv4 } from 'uuid';

import { BaseService, runWithTenant } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createContractLineFixture, dayFromToday, type ContractLineFixture } from '../../../../test-utils/contractLineFixtures';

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

import { DELETE } from '@/app/api/v1/client-contract-lines/[id]/route';
import { DELETE as COMPANY_DELETE } from '@/app/api/v1/company-contract-lines/[id]/route';

const aliases = { 'client-contract-lines': DELETE, 'company-contract-lines': COMPANY_DELETE };

async function remove(id: string, query = '', alias: keyof typeof aliases = 'client-contract-lines') {
  const request = new NextRequest(`http://localhost/api/v1/${alias}/${id}${query}`, { method: 'DELETE' });
  (request as any).context = { tenant: fx.tenant, userId: uuidv4(), user: { user_id: uuidv4() } };
  const response = await aliases[alias](request as any, { params: Promise.resolve({ id }) } as any);
  return { status: response.status, error: response.status === 204 ? undefined : (await response.json()).error };
}

async function clientLine() {
  const clientId = await fx.client();
  const { contractId } = await fx.contract(clientId);
  return { clientId, contractId, lineId: await fx.line(contractId) };
}

describe('DELETE /api/v1/client-contract-lines/{id}', () => {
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

  it('deactivates a line that was never invoiced', async () => {
    const { lineId } = await clientLine();
    expect((await remove(lineId)).status).toBe(204);
    expect(await fx.isActive(lineId)).toBe(false);
    expect(access.permission).toHaveBeenCalledWith(expect.anything(), 'billing', 'update', db);
  });

  it.each(['draft', 'sent'])('refuses a line on a %s invoice whose service period is still running', async (status) => {
    const { clientId, lineId } = await clientLine();
    const end = dayFromToday(10);
    await fx.invoice(clientId, lineId, { start: dayFromToday(-20), end, status });

    const { status: code, error } = await remove(lineId);
    expect(code).toBe(409);
    expect(error).toMatchObject({ code: 'CONFLICT', details: { reason: 'INVOICED_THROUGH', date: end } });
    expect(error.message).toContain(end);
    expect(await fx.isActive(lineId)).toBe(true);
  });

  it('deactivates a line whose invoiced periods have all ended', async () => {
    const { clientId, lineId } = await clientLine();
    await fx.invoice(clientId, lineId, { start: dayFromToday(-30), end: dayFromToday(0), status: 'sent' });
    expect((await remove(lineId)).status).toBe(204);
    expect(await fx.isActive(lineId)).toBe(false);
  });

  it('deactivates a line whose draft for a running period was deleted, though the period is still locked', async () => {
    const { clientId, lineId } = await clientLine();
    const [start, end] = [dayFromToday(-20), dayFromToday(10)];
    const invoiceId = await fx.invoice(clientId, lineId, { start, end });
    await fx.table('invoice_charges').where({ invoice_id: invoiceId }).del();
    await fx.table('invoices').where({ invoice_id: invoiceId }).del();
    await fx.table('recurring_service_periods').insert({
      tenant: fx.tenant, schedule_key: `schedule:${lineId}`, period_key: `period:${start}:${end}`,
      obligation_id: lineId, charge_family: 'fixed', cadence_owner: 'client', due_position: 'advance',
      lifecycle_state: 'locked', service_period_start: start, service_period_end: end,
      invoice_window_start: start, invoice_window_end: end, provenance_kind: 'generated', source_rule_version: 'v1',
    });

    expect((await remove(lineId)).status).toBe(204);
    expect(await fx.isActive(lineId)).toBe(false);
  });

  it.each([
    ['was never invoiced', 'generated'],
    ['was on a draft that is deleted', 'locked'],
  ])('refuses a line with a finished period that %s, unless the caller gives up its fee', async (_name, state) => {
    const { lineId } = await clientLine();
    const [start, end] = [dayFromToday(-31), dayFromToday(0)];
    await fx.table('recurring_service_periods').insert({
      tenant: fx.tenant, schedule_key: `schedule:${lineId}`, period_key: `period:${start}:${end}`,
      obligation_id: lineId, charge_family: 'fixed', cadence_owner: 'client', due_position: 'arrears',
      lifecycle_state: state, service_period_start: start, service_period_end: end,
      invoice_window_start: end, invoice_window_end: dayFromToday(30), provenance_kind: 'generated', source_rule_version: 'v1',
    });

    for (const query of ['', '?discard_unbilled_periods=false']) {
      const { status, error } = await remove(lineId, query);
      expect(status).toBe(409);
      expect(error.details).toEqual({ reason: 'UNBILLED_PERIODS', date: end });
      expect(error.message).toContain('discard_unbilled_periods=true');
      expect(await fx.isActive(lineId)).toBe(true);
    }
    expect((await remove(lineId, '?discard_unbilled_periods=yes')).status).toBe(400);
    expect((await remove(lineId, '?discard_unbilled_periods=true')).status).toBe(204);
    expect(await fx.isActive(lineId)).toBe(false);
  });

  it('is not blocked by another line of the contract invoiced in advance', async () => {
    const { clientId, contractId, lineId } = await clientLine();
    const sibling = await fx.line(contractId);
    await fx.invoice(clientId, sibling, { start: dayFromToday(-1), end: dayFromToday(29), status: 'sent' });

    expect((await remove(lineId)).status).toBe(204);
    expect(await fx.isActive(sibling)).toBe(true);
  });

  it('refuses a line whose own bucket usage is running', async () => {
    const { clientId, lineId } = await clientLine();
    const end = dayFromToday(10);
    await fx.bucketUsage(clientId, lineId, { start: dayFromToday(-20), end });

    const { status, error } = await remove(lineId);
    expect(status).toBe(409);
    expect(error.details).toEqual({ reason: 'ACTIVE_BUCKET_USAGE', date: end });
    expect(await fx.isActive(lineId)).toBe(true);
  });

  it('is not blocked by a running bucket period whose time was all deleted', async () => {
    const { clientId, lineId } = await clientLine();
    await fx.bucketUsage(clientId, lineId, { start: dayFromToday(-20), end: dayFromToday(10), minutes: 0 });
    expect((await remove(lineId)).status).toBe(204);
  });

  it('ignores the running bucket usage of another line of the same client, and its own ended usage', async () => {
    const { clientId, contractId, lineId } = await clientLine();
    await fx.bucketUsage(clientId, await fx.line(contractId), { start: dayFromToday(-20), end: dayFromToday(10) });
    await fx.bucketUsage(clientId, lineId, { start: dayFromToday(-40), end: dayFromToday(-10) });
    expect((await remove(lineId)).status).toBe(204);
  });

  it('refuses a line shared by several active assignments of the client', async () => {
    const { clientId, contractId, lineId } = await clientLine();
    await fx.assign(contractId, clientId);
    const { status, error } = await remove(lineId);
    expect(status).toBe(409);
    expect(error.details.reason).toBe('SHARED_BY_ASSIGNMENTS');
    expect(await fx.isActive(lineId)).toBe(true);
  });

  it('answers 404 for an unknown id and for a line outside any contract', async () => {
    expect((await remove(uuidv4())).status).toBe(404);
    expect((await remove(await fx.line(null))).status).toBe(404);
  });

  it("answers 404 for another tenant's line and leaves it active", async () => {
    const other = fx;
    const { lineId } = await clientLine();
    fx = await createContractLineFixture(db);
    expect((await remove(lineId)).status).toBe(404);
    expect(await other.isActive(lineId)).toBe(true);
  });

  it('succeeds without writing when the line is inactive already', async () => {
    const { clientId, contractId } = await clientLine();
    const lineId = await fx.line(contractId, { is_active: false, updated_at: '2026-01-01T00:00:00Z' });
    await fx.invoice(clientId, lineId, { start: dayFromToday(-20), end: dayFromToday(10) });
    expect((await remove(lineId)).status).toBe(204);
    const { updated_at } = await fx.table('contract_lines').where({ contract_line_id: lineId }).first('updated_at');
    expect(new Date(updated_at).toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('answers 400 for a malformed id', async () => {
    const { status, error } = await remove('not-a-uuid');
    expect(status).toBe(400);
    expect(error.code).toBe('VALIDATION_ERROR');
  });

  it('answers 403 without billing:update', async () => {
    const { lineId } = await clientLine();
    access.permission.mockResolvedValue(false);
    expect((await remove(lineId)).status).toBe(403);
    expect(await fx.isActive(lineId)).toBe(true);
  });

  describe.each(['client-contract-lines', 'company-contract-lines'] as const)('discarding unbilled fees through %s', (alias) => {
    const grant = (...actions: string[]) =>
      access.permission.mockImplementation(async (_context, _resource, action) => actions.includes(action as string));

    async function lineWithUnbilledFee() {
      const { lineId } = await clientLine();
      const [start, end] = [dayFromToday(-31), dayFromToday(0)];
      await fx.table('recurring_service_periods').insert({
        tenant: fx.tenant, schedule_key: `schedule:${lineId}`, period_key: `period:${start}:${end}`,
        obligation_id: lineId, charge_family: 'fixed', cadence_owner: 'client', due_position: 'arrears',
        lifecycle_state: 'generated', service_period_start: start, service_period_end: end,
        invoice_window_start: end, invoice_window_end: dayFromToday(30), provenance_kind: 'generated', source_rule_version: 'v1',
      });
      return lineId;
    }

    const rows = (lineId: string) => Promise.all([
      fx.table('contract_lines').where({ contract_line_id: lineId }),
      fx.table('recurring_service_periods').where({ obligation_id: lineId }),
      fx.table('contract_line_block_issuances').where({ contract_line_id: lineId }),
    ]);

    it('removes a line with nothing unbilled on billing:update alone', async () => {
      const { lineId } = await clientLine();
      grant('update');
      expect((await remove(lineId, '', alias)).status).toBe(204);
      expect(await fx.isActive(lineId)).toBe(false);
    });

    it.each(['update', 'delete'])('answers 403 to billing:%s alone and changes no billing rows', async (action) => {
      const lineId = await lineWithUnbilledFee();
      const before = await rows(lineId);
      grant(action);
      expect((await remove(lineId, '?discard_unbilled_periods=true', alias)).status).toBe(403);
      expect(await rows(lineId)).toEqual(before);
    });

    it('discards with billing:update and billing:delete', async () => {
      const lineId = await lineWithUnbilledFee();
      const before = await rows(lineId);
      grant('update', 'delete');
      expect((await remove(lineId, '?discard_unbilled_periods=true', alias)).status).toBe(204);
      expect(await fx.isActive(lineId)).toBe(false);
      expect((await rows(lineId))[1]).not.toEqual(before[1]);
    });
  });

  it('answers 403 outside the client scope, without naming what blocks the line', async () => {
    const { clientId, lineId } = await clientLine();
    const end = dayFromToday(10);
    await fx.invoice(clientId, lineId, { start: dayFromToday(-20), end });
    access.hiddenClientIds.add(clientId);

    const { status, error } = await remove(lineId);
    expect(status).toBe(403);
    expect(JSON.stringify(error)).not.toContain(end);
    expect(await fx.isActive(lineId)).toBe(true);
  });
});
