/**
 * Contract line templates over REST, stored as Contract Line Presets, against the real schema:
 * POST /api/v1/contract-line-templates and .../{id}/create-contract-line.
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
// Reported after the commit; no analytics transport in tests.
vi.mock('@alga-psa/analytics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/analytics')>()),
  analytics: { capture: vi.fn() },
}));

import { POST as createTemplate } from '@/app/api/v1/contract-line-templates/route';
import { POST as createLine } from '@/app/api/v1/contract-line-templates/[id]/create-contract-line/route';

async function post(handler: typeof createTemplate | typeof createLine, body: unknown, params: Record<string, string> = {}) {
  const request = new NextRequest('http://localhost/api/v1/contract-line-templates', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  (request as any).context = { tenant: fx.tenant, userId: uuidv4(), user: { user_id: uuidv4() } };
  const response = await handler(request as any, { params: Promise.resolve(params) } as any);
  const json = await response.json();
  return { status: response.status, data: json.data, error: json.error };
}
const template = (body: unknown) => post(createTemplate, body);
const lineFrom = (id: string, body: unknown) => post(createLine, body, { id });

const configs = async (contractLineId: string) => {
  const rows = await fx.table('contract_line_service_configuration').where({ contract_line_id: contractLineId });
  return Object.fromEntries(rows.map((row: any) => [
    row.service_id, { rate: row.custom_rate == null ? null : Number(row.custom_rate), quantity: row.quantity },
  ]));
};

describe('contract line templates API', () => {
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

  it('stores a template as a contract line preset', async () => {
    const [seat, setup] = [await fx.service(), await fx.service()];
    const { status, data } = await template({
      template_name: 'Managed support', contract_line_type: 'Fixed', billing_frequency: 'monthly', base_rate: 90000,
      default_services: [{ service_id: seat, quantity: 3 }, { service_id: setup, default_rate: 2500 }],
    });
    expect(status).toBe(201);
    expect(data).toMatchObject({ template_name: 'Managed support', base_rate: 90000, contract_line_type: 'Fixed' });
    expect(data.default_services).toEqual([
      expect.objectContaining({ service_id: seat, configuration_type: 'Fixed', default_rate: null, quantity: 3 }),
      expect.objectContaining({ service_id: setup, configuration_type: 'Fixed', default_rate: 2500, quantity: 1 }),
    ]);

    const presetId = data.template_id;
    expect(await fx.table('contract_line_presets').where({ preset_id: presetId }).first())
      .toMatchObject({ preset_name: 'Managed support', billing_frequency: 'monthly', cadence_owner: 'client' });
    expect(Number((await fx.table('contract_line_preset_fixed_config').where({ preset_id: presetId }).first()).base_rate))
      .toBe(90000);
    expect(await fx.table('contract_line_preset_services').where({ preset_id: presetId })).toHaveLength(2);
    expect(access.permission).toHaveBeenCalledWith(expect.anything(), 'billing', 'create', db);
  });

  it.each([
    ['a base rate on an hourly template', { contract_line_type: 'Hourly', base_rate: 100 }],
    ['a service configured as another type', { contract_line_type: 'Fixed', default_services: [{ service_id: uuidv4(), configuration_type: 'Bucket' }] }],
    ['an hourly service without a rate', { contract_line_type: 'Hourly', default_services: [{ service_id: uuidv4() }] }],
    ['an unknown service', { contract_line_type: 'Fixed', default_services: [{ service_id: uuidv4() }] }],
  ])('answers 400 for %s and stores nothing', async (_case, body) => {
    const { status, error } = await template({ template_name: 'Bad', billing_frequency: 'monthly', ...body });
    expect(status).toBe(400);
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(await fx.table('contract_line_presets')).toHaveLength(0);
  });

  it('creates a line on the contract with overrides, modify_rates and service periods applied', async () => {
    const [kept, raised] = [await fx.service(), await fx.service()];
    const { data: hourly } = await template({
      template_name: 'Hourly support', contract_line_type: 'Hourly', billing_frequency: 'monthly',
      default_services: [{ service_id: kept, default_rate: 10000 }, { service_id: raised, default_rate: 10005 }],
    });
    const { contractId } = await fx.contract(await fx.client());

    const { status, data } = await lineFrom(hourly.template_id, {
      contract_id: contractId, contract_line_name: 'Support 2027', modify_rates: { percentage_change: 10 },
      override_services: [{ service_id: kept, custom_rate: 7777, quantity: 4 }],
    });
    expect(status).toBe(201);
    expect(data).toMatchObject({ contract_id: contractId, contract_line_name: 'Support 2027', contract_line_type: 'Hourly' });
    expect(await configs(data.contract_line_id)).toEqual({
      [kept]: { rate: 7777, quantity: 4 }, // a rate the request names wins over modify_rates
      [raised]: { rate: 11006, quantity: 1 },
    });
    expect(await fx.table('recurring_service_periods').where({ obligation_id: data.contract_line_id })).not.toHaveLength(0);
  });

  it('copies a preset made on the screen and names the line after it', async () => {
    const presetId = uuidv4();
    const serviceId = await fx.service();
    await fx.table('contract_line_presets').insert({
      tenant: fx.tenant, preset_id: presetId, preset_name: 'Screen preset', contract_line_type: 'Fixed', billing_frequency: 'monthly',
    });
    await fx.table('contract_line_preset_fixed_config').insert({ tenant: fx.tenant, preset_id: presetId, base_rate: 50000 });
    await fx.table('contract_line_preset_services').insert({
      tenant: fx.tenant, preset_id: presetId, service_id: serviceId, quantity: 2, pricing_basis: 'bundle',
    });
    const { contractId } = await fx.contract(await fx.client());

    const { status, data } = await lineFrom(presetId, { contract_id: contractId, modify_rates: { fixed_adjustment: -5000 } });
    expect(status).toBe(201);
    expect(data.contract_line_name).toBe('Screen preset');
    expect(Number(data.custom_rate)).toBe(45000);
    expect((await configs(data.contract_line_id))[serviceId].quantity).toBe(2);
  });

  it('leaves an unset usage rate and the unit of the service to the catalog', async () => {
    const serviceId = await fx.service('gigabyte');
    const { data: usage } = await template({
      template_name: 'Backup', contract_line_type: 'Usage', billing_frequency: 'monthly', default_services: [{ service_id: serviceId }],
    });
    const { contractId } = await fx.contract(await fx.client());
    const { status, data } = await lineFrom(usage.template_id, { contract_id: contractId, modify_rates: { percentage_change: 10 } });
    expect(status).toBe(201);
    expect((await configs(data.contract_line_id))[serviceId].rate).toBeNull();
    const config = await fx.table('contract_line_service_configuration').where({ contract_line_id: data.contract_line_id }).first('config_id');
    expect(await fx.table('contract_line_service_usage_config').where({ config_id: config.config_id }).first())
      .toMatchObject({ unit_of_measure: 'gigabyte', base_rate: null });
  });

  it('asks for a rate when a screen-made hourly preset has none', async () => {
    const [presetId, serviceId] = [uuidv4(), await fx.service()];
    await fx.table('contract_line_presets').insert({
      tenant: fx.tenant, preset_id: presetId, preset_name: 'Unpriced', contract_line_type: 'Hourly', billing_frequency: 'monthly',
    });
    await fx.table('contract_line_preset_services').insert({ tenant: fx.tenant, preset_id: presetId, service_id: serviceId });
    const { contractId } = await fx.contract(await fx.client());

    const refused = await lineFrom(presetId, { contract_id: contractId });
    expect(refused.status).toBe(400);
    expect(refused.error.message).toContain(serviceId);
    expect((await lineFrom(presetId, {
      contract_id: contractId, override_services: [{ service_id: serviceId, custom_rate: 9000 }],
    })).status).toBe(201);
  });

  it('refuses a divergent client-cadence frequency until the caller resolves it', async () => {
    const { data: quarterly } = await template({
      template_name: 'Quarterly', contract_line_type: 'Fixed', billing_frequency: 'quarterly', base_rate: 90000,
    });
    const { contractId } = await fx.contract(await fx.client());

    const refused = await lineFrom(quarterly.template_id, { contract_id: contractId });
    expect(refused.status).toBe(400);
    expect(refused.error.code).toBe('CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED');
    expect(await fx.table('contract_lines')).toHaveLength(0);

    const resolved = await lineFrom(quarterly.template_id, {
      contract_id: contractId, divergent_frequency_resolution: 'contract-cadence',
    });
    expect(resolved.status).toBe(201);
    expect(resolved.data).toMatchObject({ billing_frequency: 'quarterly', cadence_owner: 'contract' });
  });

  it('answers 404 or 400 for a wrong template, contract or service and writes no line', async () => {
    const { data: created } = await template({ template_name: 'T', contract_line_type: 'Fixed', billing_frequency: 'monthly' });
    const { contractId } = await fx.contract(await fx.client());
    const id = created.template_id;

    expect((await lineFrom(uuidv4(), { contract_id: contractId })).status).toBe(404);
    expect((await lineFrom(id, { contract_id: uuidv4() })).status).toBe(404);
    expect((await lineFrom(id, {})).status).toBe(400);
    expect((await lineFrom(id, {
      contract_id: contractId, override_services: [{ service_id: uuidv4(), custom_rate: 1 }],
    })).status).toBe(400);
    expect(await fx.table('contract_lines')).toHaveLength(0);
  });

  it('answers 403 without billing:create or outside the client scope', async () => {
    const { data: created } = await template({ template_name: 'T', contract_line_type: 'Fixed', billing_frequency: 'monthly' });
    const clientId = await fx.client();
    const { contractId } = await fx.contract(clientId);

    access.hiddenClientIds.add(clientId);
    expect((await lineFrom(created.template_id, { contract_id: contractId })).status).toBe(403);
    access.hiddenClientIds.clear();
    access.permission.mockResolvedValue(false);
    expect((await lineFrom(created.template_id, { contract_id: contractId })).status).toBe(403);
    expect((await template({ template_name: 'U', contract_line_type: 'Fixed', billing_frequency: 'monthly' })).status).toBe(403);
    expect(await fx.table('contract_lines')).toHaveLength(0);
  });
});
