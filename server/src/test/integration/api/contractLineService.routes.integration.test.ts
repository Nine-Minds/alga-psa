import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { NextRequest } from 'next/server';
import { v4 as uuidv4 } from 'uuid';

import { BaseService, tenantDb } from '@alga-psa/db';
import { sanitizeUserForResponse } from '@alga-psa/types';
import type { ApiContext } from '@/lib/api/middleware/apiMiddleware';
import { handleApiError } from '@/lib/api/middleware/apiMiddleware';
import { ApiContractLineController } from '@/lib/api/controllers/ApiContractLineController';
import { PUT as putFixedConfig } from '@/app/api/v1/contract-lines/[id]/fixed-config/route';
import { setRequestContext } from '@/lib/api/utils/requestContext';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createUser } from '../../../../test-utils/testDataFactory';

// Route handlers must run without a live app server: bypass API-key auth and
// inject the authenticated context the handlers read via requireRequestContext.
vi.mock('@/lib/api/middleware/withApiKeyRouteAuth', () => ({
  withApiKeyRouteAuth: (handler: unknown) => handler,
}));

// The route/controller layer creates its own service instances, so point the
// inherited `getKnex()` at the test database and run the service's own
// `withTransaction` on a real transaction.
let db: Knex;
let tenantId: string;
let apiContext: ApiContext;
const actingPrincipals = new Set<string>();

// CE fixtures store the principal's grants on an internal user row. EE widens
// the user_type constraint; model that part of its authenticated identity here.
vi.mock('@alga-psa/users/actions', async (original) => {
  const actual = await original<typeof import('@alga-psa/users/actions')>();
  return {
    ...actual,
    findUserByIdForApi: async (id: string, tenant: string) => {
      if (!actingPrincipals.has(id)) return actual.findUserByIdForApi(id, tenant);
      const row = await tenantDb(db, tenant).table('users').where({ user_id: id, is_inactive: false }).first();
      return row ? { ...sanitizeUserForResponse(row), user_type: 'service' } : null;
    },
  };
});

vi.mock('@/lib/db/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/db/db')>(),
  getConnection: async () => db,
}));

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return {
    ...actual,
    withTransaction: vi.fn(async (knexOrTrx: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
      (knexOrTrx as Knex).transaction((trx) => callback(trx)),
    ),
  };
});

vi.mock('server/src/lib/eventBus/publishers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('server/src/lib/eventBus/publishers')>();
  return { ...actual, publishUnregisteredEventType: vi.fn(async () => undefined) };
});

vi.mock('@alga-psa/billing/lib/billing/utils/templateClone', () => ({
  cloneTemplateContractLine: vi.fn(async () => ({ appliedCustomRate: null })),
}));

import {
  computeTimeBasedCharges,
  type TimeBasedChargeComputeInputs,
} from '@alga-psa/billing/lib/billing/compute/computeTimeBasedCharges';
import { resolveHourlyMinutes } from '@alga-psa/billing/lib/billing/compute/hourlyTerms';
import { fetchDetailedContractLines } from '@alga-psa/billing/repositories/contractLineRepository';
import { POST as createContractLine, GET as listContractLines } from '@/app/api/v1/contract-lines/route';
import { PUT as updateContractLine } from '@/app/api/v1/contract-lines/[id]/route';
import { PUT as setActivation } from '@/app/api/v1/contract-lines/[id]/activation/route';
import { POST as bulkCreateContractLines } from '@/app/api/v1/contract-lines/bulk/create/route';

const tenantsToCleanup = new Set<string>();

function tenantTable(id: string, table: string) {
  return tenantDb(db, id).table(table);
}

function tenantRows() {
  return tenantDb(db, '__test_tenant_fixture__')
    .unscoped('tenants', 'test fixture creates and removes tenant rows');
}

async function cleanupTenant(id: string): Promise<void> {
  await tenantTable(id, 'contract_lines').del();
  await tenantTable(id, 'contracts').del();
  await tenantTable(id, 'contract_template_lines').del();
  await tenantTable(id, 'contract_templates').del();
  await tenantTable(id, 'user_roles').del();
  await tenantTable(id, 'role_permissions').del();
  await tenantTable(id, 'roles').del();
  await tenantTable(id, 'permissions').del();
  await tenantTable(id, 'users').del();
  await tenantRows().where({ tenant: id }).del();
}

async function createBillingApiContext(
  tenant: string,
  grants = ['read', 'create', 'update'],
  userType: 'internal' | 'service' = 'internal',
): Promise<ApiContext> {
  const userId = await createUser(db, tenant, { user_type: 'internal' });
  if (userType === 'service') actingPrincipals.add(userId);
  const roleId = uuidv4();
  await tenantTable(tenant, 'roles').insert({ tenant, role_id: roleId, role_name: `Route billing ${roleId}`, msp: true, client: false });
  await tenantTable(tenant, 'user_roles').insert({ tenant, user_id: userId, role_id: roleId });

  const permissions = grants.map((action) => ({
    tenant, permission_id: uuidv4(), resource: 'billing', action, msp: true, client: false,
  }));
  for (const permission of permissions) {
    const existing = await tenantTable(tenant, 'permissions')
      .where({ resource: 'billing', action: permission.action, msp: true, client: false }).first();
    if (!existing) await tenantTable(tenant, 'permissions').insert(permission);
  }
  const storedPermissions = await tenantTable(tenant, 'permissions')
    .where({ resource: 'billing', msp: true, client: false }).whereIn('action', grants);
  if (storedPermissions.length) await tenantTable(tenant, 'role_permissions').insert(storedPermissions.map(({ permission_id }) => ({
    tenant, role_id: roleId, permission_id,
  })));

  const user = await tenantTable(tenant, 'users').where({ user_id: userId }).first();
  if (!user) throw new Error('Billing route fixture user was not created');
  return { tenant, userId, user: sanitizeUserForResponse(user) };
}

function makeRequest(url: string, method: string, body?: unknown) {
  const request = new NextRequest(url, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  setRequestContext(request, apiContext);
  return request;
}

async function readJson(response: Response): Promise<any> {
  return response.json();
}

async function insertContractLine(name: string, lineType = 'Fixed', contractId?: string): Promise<string> {
  const contractLineId = uuidv4();
  await tenantTable(tenantId, 'contract_lines').insert({
    tenant: tenantId,
    contract_line_id: contractLineId,
    contract_line_name: name,
    billing_frequency: 'monthly',
    contract_line_type: lineType,
    ...(contractId ? { contract_id: contractId } : {}),
  });
  return contractLineId;
}

/** A contract the line below can hang off, so the detailed read has something to select. */
async function insertContract(name: string): Promise<string> {
  const contractId = uuidv4();
  await tenantTable(tenantId, 'contracts').insert({
    tenant: tenantId,
    contract_id: contractId,
    contract_name: name,
    billing_frequency: 'monthly',
  });
  return contractId;
}

/** The hourly terms the compute reads from the line, as stored in the DB. */
function lineTerms(row: { minimum_billable_time: unknown; round_up_to_nearest: unknown }) {
  return {
    minimum_billable_time: Number(row.minimum_billable_time),
    round_up_to_nearest: Number(row.round_up_to_nearest),
  };
}

const NO_TAX_PORTS = {
  getTaxInfoFromService: () => ({ taxRegion: null, isTaxable: false }),
  getLocationTaxRegionCode: () => null,
  getClientDefaultTaxRegionCode: () => null,
  isTaxExemptForProfile: () => false,
  calculateTax: () => ({ taxAmount: 0, taxRate: 0 }),
};

/** Bills one 5-minute entry under the terms the REST call persisted. No compute changes. */
function billedMinutesFor(plan: { minimum_billable_time: number; round_up_to_nearest: number }): number {
  const start = '2026-08-01T00:00:00Z';
  const end = '2026-09-01T00:00:00Z';
  const result = computeTimeBasedCharges(
    {
      billingPeriod: { startDate: start, endDate: end },
      clientContractLine: { client_contract_line_id: 'ccl-1', contract_line_type: 'Hourly' } as any,
      timing: {
        duePosition: 'arrears',
        servicePeriodStart: start,
        servicePeriodEnd: end,
        servicePeriodStartExclusive: start,
        servicePeriodEndExclusive: end,
        coverageRatio: 1,
      },
      client: { client_id: 'client-1' },
      plan,
      serviceConfigMap: new Map(),
      contractCurrency: 'USD',
      timeEntries: [
        {
          entry_id: 'entry-1',
          user_id: 'user-1',
          start_time: new Date(start),
          end_time: new Date(start),
          service_id: 'svc-h',
          service_name: 'Remote support',
          custom_rate: 12000,
          billable_duration: 5,
        },
      ],
    } as TimeBasedChargeComputeInputs,
    NO_TAX_PORTS as any,
  );
  return Math.round(result.charges[0].duration * 60);
}

describe('contract line route endpoints (no app server)', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
    // The route layer builds its own services; route their reads/writes here.
    vi.spyOn(BaseService.prototype as any, 'getKnex').mockImplementation(async () => ({ knex: db, tenant: tenantId }));
  }, 180_000);

  beforeEach(async () => {
    tenantId = uuidv4();
    tenantsToCleanup.add(tenantId);
    await tenantRows().insert({
      tenant: tenantId,
      client_name: `Route Tenant ${tenantId.slice(0, 8)}`,
      email: `tenant-${tenantId.slice(0, 8)}@example.com`,
    });
    apiContext = await createBillingApiContext(tenantId);
  });

  afterEach(async () => {
    for (const id of tenantsToCleanup) {
      await cleanupTenant(id);
    }
    tenantsToCleanup.clear();
    actingPrincipals.clear();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (db) {
      await db.destroy();
    }
  });

  const controller = new ApiContractLineController();
  describe.each([
    ['upsertFixedPlanConfig', controller.upsertFixedPlanConfig()],
    ['upsertFixedContractLineConfig', controller.upsertFixedContractLineConfig()],
    ['exported PUT fixed-config route', putFixedConfig],
  ] as const)('%s authorization and persistence', (_name, put) => {
    it.each([
      ['create-only owner', ['create'], null, 403],
      ['update-only owner', ['update'], null, 200],
      ['only effective user has update', ['update'], ['create'], 403],
      ['only acting principal has update', ['create'], ['update'], 403],
      ['both identities have update', ['update'], ['update'], 200],
      ['owner has no billing grants', [], null, 403],
    ] as const)('%s', async (_caller, ownerGrants, principalGrants, status) => {
      const id = await insertContractLine('Stored fixed line', 'Fixed', await insertContract('Fixed contract'));
      const initial = { base_rate: 12500, enable_proration: false, billing_cycle_alignment: 'start' };
      const updated = { base_rate: 17000, enable_proration: true, billing_cycle_alignment: 'prorated' };
      const fixedLine = () => tenantTable(tenantId, 'contract_lines').where({ contract_line_id: id });
      await fixedLine().update({
        custom_rate: initial.base_rate,
        rate_provenance: 'custom',
        enable_proration: initial.enable_proration,
        billing_cycle_alignment: initial.billing_cycle_alignment,
      });
      const readConfig = async () => {
        const row = await fixedLine().first('custom_rate', 'enable_proration', 'billing_cycle_alignment');
        expect(row).toBeDefined();
        return {
          base_rate: Number(row.custom_rate),
          enable_proration: row.enable_proration,
          billing_cycle_alignment: row.billing_cycle_alignment,
        };
      };
      expect(await readConfig()).toEqual(initial);

      apiContext = await createBillingApiContext(tenantId, [...ownerGrants]);
      if (principalGrants) {
        const acting = await createBillingApiContext(tenantId, [...principalGrants], 'service');
        apiContext.viaPrincipalUserId = acting.userId;
      }
      const request = makeRequest(`http://localhost/api/v1/contract-lines/${id}/fixed-config`, 'PUT', updated);
      const response = await put(request, { params: Promise.resolve({ id }) }).catch(handleApiError);
      expect(response.status).toBe(status);
      expect(await readConfig()).toEqual(status === 200 ? updated : initial);
      if (status === 200) {
        expect(await response.json()).toMatchObject({
          success: true, data: { ...updated, base_rate: expect.anything(), contract_line_id: id },
        });
      }
    });
  });

  it('POST /api/v1/contract-lines creates a contract line', async () => {
    const request = makeRequest('http://localhost/api/v1/contract-lines', 'POST', {
      contract_line_name: 'Route created line',
      billing_frequency: 'monthly',
      contract_line_type: 'Fixed',
    });

    const response = await createContractLine(request as any);
    expect(response.status).toBe(201);
    const body = await readJson(response);
    expect(body.success).toBe(true);
    expect(body.data.contract_line_id).toBeTruthy();

    const row = await tenantTable(tenantId, 'contract_lines')
      .where({ contract_line_id: body.data.contract_line_id })
      .first();
    expect(row.contract_line_name).toBe('Route created line');
  });

  it('POST /api/v1/contract-lines/bulk/create creates multiple contract lines', async () => {
    const request = makeRequest('http://localhost/api/v1/contract-lines/bulk/create', 'POST', {
      plans: [
        { contract_line_name: 'Route bulk A', billing_frequency: 'monthly', contract_line_type: 'Fixed' },
        { contract_line_name: 'Route bulk B', billing_frequency: 'monthly', contract_line_type: 'Hourly' },
      ],
    });

    const response = await bulkCreateContractLines(request as any);
    expect(response.status).toBe(201);
    const body = await readJson(response);
    expect(body.data).toHaveLength(2);
  });

  it('PUT /api/v1/contract-lines/{id} updates a contract line', async () => {
    const contractLineId = await insertContractLine('Route update source');
    const request = makeRequest(`http://localhost/api/v1/contract-lines/${contractLineId}`, 'PUT', {
      contract_line_name: 'Route updated line',
    });

    const response = await updateContractLine(request as any, { params: Promise.resolve({ id: contractLineId }) } as any);
    expect(response.status).toBe(200);
    const body = await readJson(response);
    expect(body.data.contract_line_name).toBe('Route updated line');
  });

  it('PUT /api/v1/contract-lines/{id} persists an hourly line minimum and rounding, and the next charge bills under them', async () => {
    const contractLineId = await insertContractLine('Route hourly terms line', 'Hourly');

    const request = makeRequest(`http://localhost/api/v1/contract-lines/${contractLineId}`, 'PUT', {
      minimum_billable_time: 30,
      round_up_to_nearest: 10,
    });
    const response = await updateContractLine(request as any, { params: Promise.resolve({ id: contractLineId }) } as any);
    expect(response.status).toBe(200);
    const body = await readJson(response);
    expect(Number(body.data.minimum_billable_time)).toBe(30);
    expect(Number(body.data.round_up_to_nearest)).toBe(10);

    const row = await tenantTable(tenantId, 'contract_lines')
      .where({ contract_line_id: contractLineId })
      .first();
    expect(lineTerms(row)).toEqual({ minimum_billable_time: 30, round_up_to_nearest: 10 });
    // A 5-minute entry now bills the 30-minute minimum (already a multiple of 10).
    expect(billedMinutesFor(lineTerms(row))).toBe(30);
  });

  it('PUT /api/v1/contract-lines/{id} accepts 0 rounding and the charge then bills raw minutes', async () => {
    const contractLineId = await insertContractLine('Route hourly zero terms line', 'Hourly');

    const seed = makeRequest(`http://localhost/api/v1/contract-lines/${contractLineId}`, 'PUT', {
      minimum_billable_time: 30,
      round_up_to_nearest: 10,
    });
    await updateContractLine(seed as any, { params: Promise.resolve({ id: contractLineId }) } as any);

    const request = makeRequest(`http://localhost/api/v1/contract-lines/${contractLineId}`, 'PUT', {
      minimum_billable_time: 0,
      round_up_to_nearest: 0,
    });
    const response = await updateContractLine(request as any, { params: Promise.resolve({ id: contractLineId }) } as any);
    expect(response.status).toBe(200);
    const body = await readJson(response);
    expect(Number(body.data.minimum_billable_time)).toBe(0);
    expect(Number(body.data.round_up_to_nearest)).toBe(0);

    const row = await tenantTable(tenantId, 'contract_lines')
      .where({ contract_line_id: contractLineId })
      .first();
    expect(lineTerms(row)).toEqual({ minimum_billable_time: 0, round_up_to_nearest: 0 });
    expect(billedMinutesFor(lineTerms(row))).toBe(5);
  });

  // Real SQL, because the defect was a projection: the draft-resume read and the
  // template detail page resolve the terms line-first, and they only can if the
  // detailed read selects the line's own columns.
  it('the detailed contract-line read returns the line terms the PUT persisted', async () => {
    const contractId = await insertContract('Route hourly terms contract');
    const contractLineId = await insertContractLine('Route hourly terms line', 'Hourly', contractId);

    const request = makeRequest(`http://localhost/api/v1/contract-lines/${contractLineId}`, 'PUT', {
      minimum_billable_time: 30,
      round_up_to_nearest: 10,
    });
    expect((await updateContractLine(request as any, { params: Promise.resolve({ id: contractLineId }) } as any)).status).toBe(200);

    const [line] = await fetchDetailedContractLines(db, tenantId, contractId);
    expect(line.contract_line_id).toBe(contractLineId);
    expect(Number(line.minimum_billable_time)).toBe(30);
    expect(Number(line.round_up_to_nearest)).toBe(10);
    // Line-first, like the engine: these beat a per-service copy of 15.
    expect(resolveHourlyMinutes(line.minimum_billable_time, 15)).toBe(30);
    expect(resolveHourlyMinutes(line.round_up_to_nearest, 15)).toBe(10);
    expect(billedMinutesFor(lineTerms(line as any))).toBe(30);
  });

  it('the detailed read returns a template line as 0/0 when that is what is stored', async () => {
    const templateId = uuidv4();
    await tenantTable(tenantId, 'contract_templates').insert({
      tenant: tenantId,
      template_id: templateId,
      template_name: 'Route hourly terms template',
      default_billing_frequency: 'monthly',
      template_status: 'published',
      currency_code: 'USD',
    });
    const templateLineId = uuidv4();
    await tenantTable(tenantId, 'contract_template_lines').insert({
      tenant: tenantId,
      template_line_id: templateLineId,
      template_id: templateId,
      template_line_name: 'Template hourly line',
      billing_frequency: 'monthly',
      line_type: 'Hourly',
      minimum_billable_time: 0,
      round_up_to_nearest: 0,
    });

    const [line] = await fetchDetailedContractLines(db, tenantId, templateId);
    expect(line.contract_line_id).toBe(templateLineId);
    // An explicit 0 survives the read as 0 ("none"), and still beats a per-service 15.
    expect(line.minimum_billable_time).toBe(0);
    expect(line.round_up_to_nearest).toBe(0);
    expect(resolveHourlyMinutes(line.minimum_billable_time, 15)).toBe(0);
    expect(billedMinutesFor({ minimum_billable_time: 0, round_up_to_nearest: 0 })).toBe(5);
  });

  it('PUT /api/v1/contract-lines/{id}/activation toggles activation', async () => {
    const contractLineId = await insertContractLine('Route activation line');
    const request = makeRequest(`http://localhost/api/v1/contract-lines/${contractLineId}/activation`, 'PUT', {
      is_active: false,
    });

    const response = await setActivation(request as any, { params: Promise.resolve({ id: contractLineId }) } as any);
    expect(response.status).toBe(200);
    const body = await readJson(response);
    expect(body.data.is_active).toBe(false);

    const row = await tenantTable(tenantId, 'contract_lines')
      .where({ contract_line_id: contractLineId })
      .first();
    expect(row.is_active).toBe(false);
  });

  it('GET /api/v1/contract-lines?updated_from= filters the list', async () => {
    const contractLineId = await insertContractLine('Route filter line');
    const row = await tenantTable(tenantId, 'contract_lines')
      .where({ contract_line_id: contractLineId })
      .first();
    const updatedAt = new Date(row.updated_at).getTime();

    const included = makeRequest(
      `http://localhost/api/v1/contract-lines?updated_from=${encodeURIComponent(new Date(updatedAt - 60_000).toISOString())}`,
      'GET',
    );
    const includedResponse = await listContractLines(included as any);
    expect(includedResponse.status).toBe(200);
    const includedBody = await readJson(includedResponse);
    expect(includedBody.data.map((line: any) => line.contract_line_id)).toContain(contractLineId);

    const excluded = makeRequest(
      `http://localhost/api/v1/contract-lines?updated_from=${encodeURIComponent(new Date(updatedAt + 60_000).toISOString())}`,
      'GET',
    );
    const excludedResponse = await listContractLines(excluded as any);
    expect(excludedResponse.status).toBe(200);
    const excludedBody = await readJson(excludedResponse);
    expect(excludedBody.data.map((line: any) => line.contract_line_id)).not.toContain(contractLineId);
  });
});
