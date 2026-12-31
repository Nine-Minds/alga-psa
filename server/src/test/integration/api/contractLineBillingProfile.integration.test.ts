/**
 * billing_profile_id on contract lines over REST, against the real schema: every route that writes a
 * line stores it, every route that returns one shows it, and only the owning client's active
 * profiles are accepted.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { NextRequest } from 'next/server';
import { v4 as uuidv4 } from 'uuid';

import { BaseService, runWithTenant } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createContractLineFixture, type ContractLineFixture } from '../../../../test-utils/contractLineFixtures';

let db: Knex;
let fx: ContractLineFixture;

const access = vi.hoisted(() => ({ hiddenClientIds: new Set<string>() }));

vi.mock('@/lib/api/middleware/withApiKeyRouteAuth', async () => {
  const { handleApiError } = await import('@/lib/api/middleware/apiMiddleware');
  return {
    withApiKeyRouteAuth: (handler: (...args: unknown[]) => Promise<Response>) => (...args: unknown[]) =>
      runWithTenant(fx.tenant, () => handler(...args).catch(handleApiError)),
  };
});
vi.mock('@/lib/api/middleware/apiContextPermission', () => ({ hasApiContextPermission: async () => true }));
vi.mock('@/lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/db')>()),
  getConnection: async () => db,
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({
    permits: async (_resource: string, clientId: string) => !access.hiddenClientIds.has(clientId),
  }),
}));
vi.mock('@alga-psa/analytics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/analytics')>()),
  analytics: { capture: vi.fn() },
}));
vi.mock('server/src/lib/eventBus/publishers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('server/src/lib/eventBus/publishers')>()),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import { POST as createLine } from '@/app/api/v1/contract-lines/route';
import { GET as getLine, PUT as updateLine } from '@/app/api/v1/contract-lines/[id]/route';
import { POST as copyLine } from '@/app/api/v1/contract-lines/[id]/copy/route';
import { POST as bulkCreateLines } from '@/app/api/v1/contract-lines/bulk/create/route';
import { PUT as bulkUpdateLines } from '@/app/api/v1/contract-lines/bulk/update/route';
import { POST as createTemplate } from '@/app/api/v1/contract-line-templates/route';
import { POST as createFromTemplate } from '@/app/api/v1/contract-line-templates/[id]/create-contract-line/route';
import { GET as getContract } from '@/app/api/v1/contracts/[contractId]/route';
import { POST as attachLine } from '@/app/api/v1/contracts/[contractId]/contract-lines/route';
import { ContractLineService } from '@/lib/api/services/ContractLineService';
import { GET as listClientLines, POST as assignLine } from '@/app/api/v1/client-contract-lines/route';

async function call(handler: any, method: string, options: { body?: unknown; params?: Record<string, string>; query?: string } = {}) {
  const request = new NextRequest(`http://localhost/api/v1/test${options.query ?? ''}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  (request as any).context = { tenant: fx.tenant, userId: uuidv4(), user: { user_id: uuidv4() } };
  const response: Response = await handler(request, { params: Promise.resolve(options.params ?? {}) });
  const json = await response.json();
  return { status: response.status, data: json.data, error: json.error };
}
const put = (id: string, body: unknown) => call(updateLine, 'PUT', { body, params: { id } });

async function profile(clientId: string, extra: Record<string, unknown> = {}): Promise<string> {
  const id = uuidv4();
  // Every client needs its one default before it can hold another profile.
  if (!await fx.table('client_billing_profiles').where({ client_id: clientId, is_default: true }).first('client_id')) {
    await fx.table('client_billing_profiles').insert({ tenant: fx.tenant, client_id: clientId, name: 'Default', is_default: true });
  }
  await fx.table('client_billing_profiles').insert({
    tenant: fx.tenant, billing_profile_id: id, client_id: clientId, name: `Profile ${id.slice(0, 8)}`,
    is_default: false, bills_separately: true, ...extra,
  });
  return id;
}
const stored = async (lineId: string) =>
  (await fx.table('contract_lines').where({ contract_line_id: lineId }).first()).billing_profile_id;

async function templateLine(): Promise<{ templateId: string; templateLineId: string }> {
  const [templateId, templateLineId] = [uuidv4(), uuidv4()];
  await fx.table('contract_templates').insert({
    tenant: fx.tenant, template_id: templateId, template_name: 'Managed support', currency_code: 'USD',
  });
  await fx.table('contract_template_lines').insert({
    tenant: fx.tenant, template_id: templateId, template_line_id: templateLineId,
    template_line_name: 'Managed support', line_type: 'Fixed', billing_frequency: 'monthly',
  });
  return { templateId, templateLineId };
}

describe('billing profile of a contract line over REST (real DB)', () => {
  let clientId: string;
  let contractId: string;
  let lineId: string;
  let north: string;
  let foreign: string;
  let archived: string;

  beforeAll(async () => {
    db = await createTestDbConnection();
    vi.spyOn(BaseService.prototype as any, 'getKnex').mockImplementation(async () => ({ knex: db, tenant: fx.tenant }));
  }, 180_000);
  afterAll(async () => {
    vi.restoreAllMocks();
    await db?.destroy();
  });
  beforeEach(async () => {
    access.hiddenClientIds.clear();
    fx = await createContractLineFixture(db);
    clientId = await fx.client();
    ({ contractId } = await fx.contract(clientId));
    lineId = await fx.line(contractId);
    north = await profile(clientId);
    foreign = await profile(await fx.client());
    archived = await profile(clientId, { is_active: false });
  });

  it('PUT really assigns and clears the profile, and every read shows it', async () => {
    const assigned = await put(lineId, { billing_profile_id: north });
    expect(assigned.status).toBe(200);
    expect(assigned.data.billing_profile_id).toBe(north);
    expect(await stored(lineId)).toBe(north);

    expect((await call(getLine, 'GET', { params: { id: lineId } })).data.billing_profile_id).toBe(north);
    const list = await call(listClientLines, 'GET', { query: `?client_id=${clientId}` });
    expect(list.data).toEqual([expect.objectContaining({ contract_line_id: lineId, billing_profile_id: north })]);
    const contract = await call(getContract, 'GET', { params: { contractId } });
    expect(contract.data.contract_lines).toEqual([expect.objectContaining({ contract_line_id: lineId, billing_profile_id: north })]);

    // A write that leaves the field out keeps it; null goes back to the contract's profile.
    expect((await put(lineId, { contract_line_name: 'Renamed' })).data).toMatchObject({
      contract_line_name: 'Renamed', billing_profile_id: north,
    });
    expect((await put(lineId, { billing_profile_id: null })).data.billing_profile_id).toBeNull();
    expect(await stored(lineId)).toBeNull();
  });

  it('accepts a line read back as it was returned, archived profile included', async () => {
    await put(lineId, { billing_profile_id: north });
    await fx.table('client_billing_profiles').where({ billing_profile_id: north }).update({ is_active: false });
    const { data } = await call(getLine, 'GET', { params: { id: lineId } });
    const { status } = await put(lineId, { billing_profile_id: data.billing_profile_id, contract_line_name: 'Renamed' });
    expect(status).toBe(200);
    expect(await stored(lineId)).toBe(north);
  });

  it("refuses another client's, an archived and an unknown profile, and writes nothing", async () => {
    for (const [profileId, message] of [
      [foreign, 'different client'], [archived, 'archived'], [uuidv4(), 'no longer exists'],
    ]) {
      const { status, error } = await put(lineId, { billing_profile_id: profileId, contract_line_name: 'Must not stick' });
      expect(status).toBe(400);
      expect(error.message).toContain(message);
    }
    const line = await fx.table('contract_lines').where({ contract_line_id: lineId }).first();
    expect(line.billing_profile_id).toBeNull();
    expect(line.contract_line_name).not.toBe('Must not stick');
  });

  it("is out of reach for a caller who may not see the contract's client", async () => {
    access.hiddenClientIds.add(clientId);
    expect((await put(lineId, { billing_profile_id: north })).status).toBe(403);
    expect(await stored(lineId)).toBeNull();
  });

  it('refuses a profile on a line that is on no contract, and accepts null', async () => {
    const body = { contract_line_name: 'Loose', billing_frequency: 'monthly', contract_line_type: 'Fixed' };
    const refused = await call(createLine, 'POST', { body: { ...body, billing_profile_id: north } });
    expect(refused.status).toBe(400);
    expect(refused.error.message).toContain("not on a client's contract");
    expect((await call(bulkCreateLines, 'POST', { body: { plans: [{ ...body, billing_profile_id: north }] } })).status).toBe(400);

    const created = await call(createLine, 'POST', { body: { ...body, billing_profile_id: null } });
    expect(created.status).toBe(201);
    expect((await put(created.data.contract_line_id, { billing_profile_id: north })).status).toBe(400);
  });

  it('updates several lines in one bulk request', async () => {
    const second = await fx.line(contractId);
    const { status } = await call(bulkUpdateLines, 'PUT', {
      body: { plans: [lineId, second].map((id) => ({ contract_line_id: id, data: { billing_profile_id: north } })) },
    });
    expect(status).toBe(200);
    expect([await stored(lineId), await stored(second)]).toEqual([north, north]);
  });

  describe('together with the schedule, when the profile bills on another cycle', () => {
    const row = (id: string) => fx.table('contract_lines').where({ contract_line_id: id })
      .first('billing_profile_id', 'cadence_owner', 'billing_frequency');
    const firstPeriods = async (id: string) => (await fx.table('recurring_service_periods')
      .where({ obligation_id: id }).whereNot('lifecycle_state', 'superseded').orderBy('service_period_start').limit(2)
      .select(db.raw(`to_char(service_period_start, 'YYYY-MM-DD') as start, to_char(service_period_end, 'YYYY-MM-DD') as "end"`)))
      .map((period: { start: string; end: string }) => [period.start, period.end]);
    const viaBulk = async (id: string, data: Record<string, unknown>) => {
      const { status, data: lines, error } = await call(bulkUpdateLines, 'PUT', { body: { plans: [{ contract_line_id: id, data }] } });
      return { status, data: lines?.[0], error };
    };
    const viaService = async (id: string, data: Record<string, unknown>) => ({
      status: 200,
      data: await runWithTenant(fx.tenant, () => new ContractLineService().update(
        id, data as any, { tenant: fx.tenant, userId: uuidv4(), user: { user_id: uuidv4() } } as any)),
    });
    const MONTHLY = [['2026-01-01', '2026-02-01'], ['2026-02-01', '2026-03-01']];
    const QUARTERLY = [['2026-01-01', '2026-04-01'], ['2026-04-01', '2026-07-01']];
    let quarterlyProfile: string;
    let quarterlyLine: string;

    beforeEach(async () => {
      quarterlyProfile = await profile(clientId, { billing_cycle: 'quarterly' });
      quarterlyLine = await fx.line(contractId);
      const moved = await put(quarterlyLine, { billing_profile_id: quarterlyProfile });
      expect(moved.data).toMatchObject({ cadence_owner: 'client', billing_frequency: 'quarterly' });
    });

    it.each([['PUT', put], ['bulk update', viaBulk], ['service update', viaService]] as const)(
      '%s stores and bills the frequency sent for the contract schedule', async (_label, write) => {
        const leaving = { billing_profile_id: null, cadence_owner: 'contract', billing_frequency: 'quarterly' };
        const left = await write(quarterlyLine, leaving);
        expect(left.status).toBe(200);
        expect(left.data).toMatchObject(leaving);
        expect(await row(quarterlyLine)).toEqual(leaving);
        expect(await firstPeriods(quarterlyLine)).toEqual(QUARTERLY);

        const joining = { billing_profile_id: quarterlyProfile, cadence_owner: 'contract', billing_frequency: 'monthly' };
        const joined = await write(lineId, joining);
        expect(joined.status).toBe(200);
        expect(joined.data).toMatchObject(joining);
        expect(await row(lineId)).toEqual(joining);
        expect(await firstPeriods(lineId)).toEqual(MONTHLY);
      },
    );

    it('keeps the frequency the rate was entered for when only the schedule and profile are sent', async () => {
      const { data } = await put(quarterlyLine, { billing_profile_id: null, cadence_owner: 'contract' });
      expect(data).toMatchObject({ cadence_owner: 'contract', billing_frequency: 'quarterly' });
      expect(await firstPeriods(quarterlyLine)).toEqual(QUARTERLY);
    });

    it("refuses the old cycle on the client's schedule, and follows the new one when it is sent or left out", async () => {
      const refused = await put(quarterlyLine, { billing_profile_id: null, billing_frequency: 'quarterly' });
      expect(refused.status).toBe(400);
      expect(refused.error.code).toBe('CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED');
      expect(await row(quarterlyLine)).toMatchObject({ billing_profile_id: quarterlyProfile, billing_frequency: 'quarterly' });

      expect((await put(quarterlyLine, { billing_profile_id: null })).data.billing_frequency).toBe('monthly');
      expect(await firstPeriods(quarterlyLine)).toEqual(MONTHLY);
      expect((await put(quarterlyLine, { billing_profile_id: quarterlyProfile, billing_frequency: 'quarterly' })).data)
        .toMatchObject({ billing_profile_id: quarterlyProfile, billing_frequency: 'quarterly' });
      expect(await firstPeriods(quarterlyLine)).toEqual(QUARTERLY);
    });

    it("takes the new profile's cycle when the line moves to the client's schedule with it", async () => {
      await put(lineId, { cadence_owner: 'contract' });
      const { status, data } = await put(lineId, {
        billing_profile_id: quarterlyProfile, cadence_owner: 'client', billing_frequency: 'quarterly',
      });
      expect(status).toBe(200);
      expect(data).toMatchObject({ cadence_owner: 'client', billing_frequency: 'quarterly' });
      expect(await firstPeriods(lineId)).toEqual(QUARTERLY);
    });
  });

  it('copies the profile with the line unless the request names another or none', async () => {
    const south = await profile(clientId);
    await put(lineId, { billing_profile_id: north });
    const copy = async (extra: Record<string, unknown>) => call(copyLine, 'POST', {
      params: { id: lineId },
      body: { source_contract_line_id: lineId, new_contract_line_name: `Copy ${uuidv4().slice(0, 8)}`, ...extra },
    });
    for (const [extra, expected] of [
      [{}, north], [{ billing_profile_id: south }, south], [{ billing_profile_id: null }, null],
    ] as const) {
      const { status, data } = await copy(extra);
      expect(status).toBe(201);
      expect(data.billing_profile_id).toBe(expected);
      expect(await stored(data.contract_line_id)).toBe(expected);
    }
    expect((await copy({ billing_profile_id: foreign })).status).toBe(400);
  });

  it('attaches, creates with the contract, assigns and creates from a template with a profile', async () => {
    const { templateId, templateLineId } = await templateLine();
    const attach = (billing_profile_id: string) => call(attachLine, 'POST', {
      params: { contractId }, body: { contract_line_id: templateLineId, billing_profile_id },
    });
    const attached = await attach(north);
    expect(attached.status).toBe(201);
    expect(attached.data.billing_profile_id).toBe(north);
    expect(await stored(attached.data.contract_line_id)).toBe(north);
    const linesBefore = await fx.table('contract_lines').where({ contract_id: contractId });
    expect((await attach(foreign)).status).toBe(400);
    expect(await fx.table('contract_lines').where({ contract_id: contractId })).toHaveLength(linesBefore.length);

    const created: any = await runWithTenant(fx.tenant, () => new ContractLineService().createContract({
      client_id: clientId, contract_name: 'With lines', billing_frequency: 'monthly', start_date: '2026-01-01', status: 'active',
      lines: [{ contract_line_id: templateLineId, billing_profile_id: north }, { contract_line_id: templateLineId }],
    } as any, { tenant: fx.tenant, userId: uuidv4(), user: { user_id: uuidv4() } } as any));
    expect(created.contract_lines.map((line: any) => line.billing_profile_id)).toEqual([north, null]);
    expect(await stored(created.contract_lines[0].contract_line_id)).toBe(north);

    const { contractId: otherContract, clientContractId: otherAssignment } = await fx.contract(clientId);
    await fx.table('client_contracts').where({ client_contract_id: otherAssignment }).update({ template_contract_id: templateId });
    // This route finds the template line through its shadow row in contract_lines.
    await fx.line(null, { contract_line_id: templateLineId });
    const assigned = await call(assignLine, 'POST', {
      body: {
        client_id: clientId, contract_line_id: templateLineId, client_contract_id: otherAssignment,
        start_date: '2026-01-01T00:00:00Z', billing_profile_id: north,
      },
    });
    expect(assigned.status).toBe(201);
    expect(assigned.data).toMatchObject({ contract_id: otherContract, billing_profile_id: north });
    expect(await stored(assigned.data.contract_line_id)).toBe(north);

    const service = await fx.service();
    const template = await call(createTemplate, 'POST', {
      body: { template_name: 'Seats', contract_line_type: 'Fixed', billing_frequency: 'monthly', base_rate: 100, default_services: [{ service_id: service }] },
    });
    const fromTemplate = await call(createFromTemplate, 'POST', {
      params: { id: template.data.template_id }, body: { contract_id: contractId, billing_profile_id: north },
    });
    expect(fromTemplate.status).toBe(201);
    expect(fromTemplate.data.billing_profile_id).toBe(north);
  });
});
