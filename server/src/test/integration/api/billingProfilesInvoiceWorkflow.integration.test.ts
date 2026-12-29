process.env.TZ = 'UTC';

import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { v4 as uuidv4 } from 'uuid';

import { TestContext } from '../../../../test-utils/testContext';
import {
  assignServiceTaxRate,
  createFixedPlanAssignment,
  createTestService,
  ensureClientBillingEmail,
  ensureClientPlanBundlesTable,
  ensureDefaultBillingSettings,
  setupClientTaxConfiguration,
} from '../../../../test-utils/billingTestHelpers';
import {
  assignContractLineToProfile,
  convertLineToHourly,
  createApprovedTimeEntry,
  createBillingProfile,
  createTicket,
  ensureDefaultBillingProfile,
  seedBillingCycle,
} from '../../../../test-utils/billingProfileTestHelpers';

/**
 * One client, one contract, several invoices, over REST with a real API key:
 * trace the draft, activate it, list the billable periods, preview and generate
 * each of them.
 */

vi.mock('next-auth', () => ({
  default: () => ({ auth: vi.fn(async () => null), handlers: {}, signIn: vi.fn(), signOut: vi.fn() }),
  getServerSession: vi.fn(async () => null),
}));
vi.mock('next-auth/next', () => ({ getServerSession: vi.fn(async () => null) }));

// Stub Redis / event bus / rate limiters (not under test here).
vi.mock('../../../lib/eventBus/publishers', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    publishEvent: vi.fn().mockResolvedValue(undefined),
    publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
    publishUnregisteredEventType: vi.fn().mockResolvedValue(undefined),
  };
});
vi.mock('../../../lib/api/rateLimit/enforce', () => ({
  enforceApiRateLimit: vi.fn(async () => undefined),
}));
vi.mock('@/lib/productAccess', () => ({
  getTenantProduct: vi.fn(async () => 'psa'),
}));
vi.mock('@alga-psa/workflow-streams', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getRedisStreamClient: () => ({ publishEvent: vi.fn() }),
  toStreamEvent: (event: unknown) => event,
}));
vi.mock('@alga-psa/workflows/persistence', () => ({ WorkflowEventModel: { create: vi.fn() } }));
vi.mock('server/src/lib/analytics/posthog', () => ({
  analytics: { capture: vi.fn(), identify: vi.fn(), trackPerformance: vi.fn(), getClient: () => null },
}));

// Route tenant DB connections to TestContext.db so every real query (API key
// lookup, RBAC, recurring preview/generation) runs on the isolated test DB.
const dbState = vi.hoisted(() => ({
  db: null as any,
  tenantId: '' as string,
}));

vi.mock('../../../lib/db/db', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getConnection: vi.fn(async () => dbState.db),
    getMasterKnex: vi.fn(async () => dbState.db),
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    getConnection: vi.fn(async () => dbState.db),
    createTenantKnex: vi.fn(async () => ({
      knex: dbState.db,
      tenant: actual.getCurrentTenant() || dbState.tenantId,
    })),
    withTransaction: vi.fn(async (knexOrTrx: any, cb: (trx: any) => Promise<unknown>) => {
      if (typeof knexOrTrx?.isTransaction === 'boolean' && knexOrTrx.isTransaction) {
        return cb(knexOrTrx);
      }
      return knexOrTrx.transaction((trx: any) => cb(trx));
    }),
  };
});

import { ApiInvoiceController } from '@/lib/api/controllers/ApiInvoiceController';
import { ContractLineService } from '@/lib/api/services/ContractLineService';
import { InvoiceService } from '@/lib/api/services/InvoiceService';
import { GET as getBillingTrace } from '@/app/api/v1/contracts/[contractId]/billing-trace/route';
import { syncRecurringServicePeriodsForContractLine } from '@alga-psa/billing/actions/recurringServicePeriodSync';
import { updateBillingProfile, type UpdateBillingProfileInput } from '@alga-psa/shared/billingClients/billingProfileMutations';
import { previewProfileCadenceChange } from '@alga-psa/shared/billingClients/billingProfileCadenceSync';
import { createClientContractLineCycles } from '@alga-psa/shared/billingClients/createBillingCycles';

const { beforeAll: setupContext, beforeEach: resetContext, afterEach: rollbackContext, afterAll: cleanupContext } =
  TestContext.createHelpers();

const WINDOW = { from: '2026-03-01', to: '2026-03-31' };

describe('several invoices from one contract over REST', () => {
  let context: TestContext;
  let apiKey: string;
  let userId: string;
  const invoices = new ApiInvoiceController();

  beforeAll(async () => {
    context = await setupContext({ runSeeds: false });
  }, 120_000);

  beforeEach(async () => {
    context = await resetContext();
    dbState.db = context.db;
    dbState.tenantId = context.tenantId;
    for (const service of [InvoiceService, ContractLineService]) {
      vi.spyOn(service.prototype as any, 'getKnex').mockImplementation(async () => ({ knex: context.db, tenant: context.tenantId }));
    }
    ({ apiKey, userId } = await seedApiKey([
      ['invoice', 'create'], ['invoice', 'generate'], ['invoice', 'read'], ['billing', 'read'],
    ]));
    await ensureDefaultBillingSettings(context);
    await ensureClientPlanBundlesTable(context);
    await context.db('next_number')
      .insert({
        tenant: context.tenantId, entity_type: 'INVOICE', prefix: 'INV-', last_number: 0, initial_value: 1, padding_length: 6,
      })
      .onConflict(['tenant', 'entity_type']).ignore();
  }, 60_000);

  afterEach(async () => {
    await rollbackContext();
  }, 30_000);

  afterAll(async () => {
    await cleanupContext();
  }, 120_000);

  async function seedApiKey(grants: Array<[resource: string, action: string]>) {
    const [roleId, newUserId] = [uuidv4(), uuidv4()];
    const plaintext = `alga_test_${uuidv4().replace(/-/g, '')}`;
    const { db, tenantId: tenant } = context;
    await db('roles').insert({ tenant, role_id: roleId, role_name: `Role ${roleId.slice(0, 8)}`, msp: true, client: false });
    for (const [resource, action] of grants) {
      const known = await db('permissions').where({ tenant, resource, action }).first('permission_id');
      const permissionId = known?.permission_id ?? uuidv4();
      if (!known) await db('permissions').insert({ tenant, permission_id: permissionId, resource, action });
      await db('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
    }
    await db('users').insert({
      tenant, user_id: newUserId, username: `api-${newUserId.slice(0, 8)}`, email: `api-${newUserId.slice(0, 8)}@example.com`,
      first_name: 'Api', last_name: 'User', hashed_password: 'not-used', user_type: 'internal', is_inactive: false,
    });
    await db('user_roles').insert({ tenant, user_id: newUserId, role_id: roleId });
    await db('api_keys').insert({
      tenant, api_key_id: uuidv4(), user_id: newUserId, active: true, purpose: 'api', usage_count: 0,
      api_key: crypto.createHash('sha256').update(plaintext).digest('hex'),
    });
    return { apiKey: plaintext, userId: newUserId };
  }

  function request(path: string, body?: unknown, key = apiKey) {
    return new NextRequest(`http://localhost${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'x-tenant-id': context.tenantId },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function listPeriods(clientId: string, extra: Record<string, string> = {}, key?: string) {
    const query = new URLSearchParams({ client_id: clientId, ...WINDOW, ...extra });
    const response = await invoices.listBillablePeriods()(request(`/api/v1/invoices/billable-periods?${query}`, undefined, key));
    return { status: response.status, body: await response.json() };
  }

  async function post(kind: 'preview' | 'generate', body: unknown) {
    const handler = kind === 'preview' ? invoices.previewRecurringInvoice() : invoices.generateRecurringInvoice();
    const response = await handler(request(`/api/v1/invoices/${kind}`, body));
    return { status: response.status, body: await response.json() };
  }

  async function prepareClient(clientId: string) {
    await context.db('clients').where({ tenant: context.tenantId, client_id: clientId })
      .update({ billing_cycle: 'monthly', region_code: 'US-NY', is_tax_exempt: false });
    await setupClientTaxConfiguration(context, {
      regionCode: 'US-NY', regionName: 'New York', description: 'NY Zero Tax',
      startDate: '2023-01-01T00:00:00.000Z', taxPercentage: 0, clientId,
    });
    await ensureClientBillingEmail(context, clientId);
    await seedBillingCycle(context.db, context.tenantId, {
      billing_cycle_id: uuidv4(), client_id: clientId, billing_cycle: 'monthly', effective_date: '2026-03-01',
      period_start_date: '2026-03-01', period_end_date: '2026-04-01', is_active: true,
    });
  }

  /** One contract with a line per entry of `lineProfiles`; each line bills its own amount. */
  async function createContract(clientId: string, lineProfiles: Array<string | null>, options: { draft?: boolean; startDate?: string; billingTiming?: 'advance' | 'arrears' } = {}) {
    const ids = { contractId: uuidv4(), clientContractId: uuidv4() };
    const lines: Array<{ lineId: string; profileId: string | null; amount: number }> = [];
    for (const [index, profileId] of lineProfiles.entries()) {
      const amount = 1000 * (index + 1);
      const serviceId = await createTestService(context, {
        service_name: `Service ${index + 1}`, billing_method: 'fixed', default_rate: amount, tax_region: 'US-NY',
      });
      await assignServiceTaxRate(context, '*', 'US-NY', { onlyUnset: true });
      const { contractLineId } = await createFixedPlanAssignment(context, serviceId, {
        ...ids, clientId, planName: `Line ${index + 1}`, baseRateCents: amount, billingTiming: options.billingTiming ?? 'advance', startDate: options.startDate ?? '2026-03-01',
        materializeServicePeriods: !options.draft,
        ...(options.draft
          ? { contractHeaderIsActive: false, contractHeaderStatus: 'draft', assignmentIsActive: false }
          : {}),
      });
      await assignContractLineToProfile(context, contractLineId, profileId);
      lines.push({ lineId: contractLineId, profileId, amount });
    }
    return { ...ids, lines };
  }

  async function createSeparateProfile(name: string) {
    const profileId = await createBillingProfile(context, context.clientId, name);
    await context.db('client_billing_profiles')
      .where({ tenant: context.tenantId, billing_profile_id: profileId }).update({ bills_separately: true });
    return profileId;
  }

  it('traces the draft, then lists, previews and generates one invoice per billing profile', async () => {
    await prepareClient(context.clientId);
    const defaultProfile = await ensureDefaultBillingProfile(context, context.clientId);
    const separate = [
      await createSeparateProfile('North office'),
      await createSeparateProfile('South office'),
      await createSeparateProfile('Projects'),
    ];
    const contract = await createContract(
      context.clientId,
      [null, ...separate, null, ...separate],
      { draft: true },
    );
    const profiles = [defaultProfile, ...separate];
    const linesOf = (profileId: string) => contract.lines
      .filter((line) => (line.profileId ?? defaultProfile) === profileId);

    const traceRequest = request(`/api/v1/contracts/${contract.contractId}/billing-trace`);
    const trace = await getBillingTrace(traceRequest, { params: Promise.resolve({ contractId: contract.contractId }) });
    expect(trace.status).toBe(200);
    const { data: traced } = await trace.json();
    expect(Object.fromEntries(traced.lines.map((line: any) => [line.contract_line_id, line.invoice_profile.billing_profile_id])))
      .toEqual(Object.fromEntries(contract.lines.map((line) => [line.lineId, line.profileId ?? defaultProfile])));
    expect((await listPeriods(context.clientId)).body.data).toEqual([]);

    await new ContractLineService().updateContractAssignment(
      contract.contractId, contract.clientContractId, { is_active: true }, { tenant: context.tenantId, userId },
    );

    const listed = await listPeriods(context.clientId);
    expect(listed.status).toBe(200);
    expect(listed.body.pagination.total).toBe(4);
    const periods = new Map<string, any>(listed.body.data.map((period: any) => [period.billing_profile.billing_profile_id, period]));
    expect([...periods.keys()].sort()).toEqual([...profiles].sort());
    for (const profileId of profiles) {
      expect(periods.get(profileId)).toMatchObject({
        invoice_window_start: '2026-03-01', invoice_window_end: '2026-04-01', can_generate: true,
      });
      expect(periods.get(profileId).lines.map((line: any) => line.contract_line_id).sort())
        .toEqual(linesOf(profileId).map((line) => line.lineId).sort());
    }

    const mixed = profiles.slice(0, 2).flatMap((profileId) => periods.get(profileId).selector_inputs);
    for (const kind of ['preview', 'generate'] as const) {
      const refused = await post(kind, { selector_inputs: mixed });
      expect(refused.status).toBe(400);
      expect(refused.body.error.message).toContain('cannot combine lines');
    }

    for (const profileId of profiles) {
      const { selector_inputs } = periods.get(profileId);
      const subtotal = linesOf(profileId).reduce((sum, line) => sum + line.amount, 0);

      const preview = await post('preview', { selector_inputs });
      expect(preview.status).toBe(200);
      expect(preview.body.data).toMatchObject({
        success: true,
        billing_profile: { billing_profile_id: profileId },
        data: { subtotal },
      });

      const generated = await post('generate', { selector_inputs });
      expect(generated.status).toBe(201);
      const invoice = await context.db('invoices')
        .where({ tenant: context.tenantId, invoice_id: generated.body.data.invoice_id }).first('billing_profile_id', 'subtotal');
      expect(invoice.billing_profile_id).toBe(profileId);
      expect(Number(invoice.subtotal)).toBe(subtotal);
    }

    expect(await context.db('invoices').where({ tenant: context.tenantId, client_id: context.clientId })).toHaveLength(4);
    expect((await listPeriods(context.clientId)).body.data).toEqual([]);
  }, 180_000);

  it('previews a single obligation in the single form, with its billing profile', async () => {
    await prepareClient(context.clientId);
    const profileId = await createSeparateProfile('North office');
    await createContract(context.clientId, [profileId]);

    const { body: { data: [period] } } = await listPeriods(context.clientId);
    const preview = await post('preview', { selector_input: period.selector_inputs[0] });

    expect(preview.body.data).toMatchObject({
      success: true, billing_profile: { billing_profile_id: profileId, name: 'North office' }, data: { subtotal: 1000 },
    });
    expect((await post('preview', { ...period })).status).toBe(400);
  }, 120_000);

  it('answers a refused single preview with 200 and the reason, and only a selector_inputs one with 400', async () => {
    await prepareClient(context.clientId);
    const separate = await createSeparateProfile('North office');
    // An hourly line without a profile, and its time on a ticket of a profile with its own invoice.
    const { lines: [{ lineId }] } = await createContract(context.clientId, [null], { billingTiming: 'arrears' });
    const { service_id: serviceId } = await context.db('contract_line_services')
      .where({ tenant: context.tenantId, contract_line_id: lineId }).first('service_id');
    await convertLineToHourly(context, { contractLineId: lineId, serviceId, hourlyRateCents: 6000 });
    await context.db.transaction((trx) => syncRecurringServicePeriodsForContractLine(trx, {
      tenant: context.tenantId, contractLineId: lineId, sourceRunPrefix: 'hourly-line',
    }));
    const ticketId = await createTicket(context, {
      clientId: context.clientId, title: 'Site work', ticketNumber: 'T-SITE', billingProfileId: separate,
    });
    await createApprovedTimeEntry(context, { userId, ticketId, serviceId, contractLineId: lineId, workDate: '2026-03-10', minutes: 60 });
    const { body: { data: [period] } } = await listPeriods(context.clientId);
    expect(period.lines).toMatchObject([{ contract_line_id: lineId, service_period_start: '2026-03-01' }]);

    const single = await post('preview', { selector_input: period.selector_inputs[0] });
    expect(single.status).toBe(200);
    expect(single.body.data).toMatchObject({
      success: false,
      error: expect.stringContaining('would exclude'),
      code: 'BILLING_PROFILE_MISMATCH',
      params: { count: '1' },
      executionIdentityKey: period.selector_inputs[0].executionWindow.identityKey,
    });

    const several = await post('preview', { selector_inputs: period.selector_inputs });
    expect(several.status).toBe(400);
    expect(several.body.error.message).toContain('would exclude');
  }, 120_000);

  it('filters by client before it pages', async () => {
    const otherClientId = await context.createEntity('clients', { client_name: 'Another client', billing_cycle: 'monthly' }, 'client_id');
    for (const clientId of [context.clientId, otherClientId]) {
      await prepareClient(clientId);
      await createContract(clientId, [null]);
    }

    for (const clientId of [context.clientId, otherClientId]) {
      const { body } = await listPeriods(clientId, { limit: '1' });
      expect(body.pagination.total).toBe(1);
      expect(body.data).toHaveLength(1);
      expect(body.data[0].selector_inputs[0].clientId).toBe(clientId);
    }
  }, 120_000);

  it('needs billing:read, and answers 404 for a client that does not exist', async () => {
    const reader = await seedApiKey([['invoice', 'read']]);
    expect((await listPeriods(context.clientId, {}, reader.apiKey)).status).toBe(403);
    expect((await listPeriods(uuidv4())).status).toBe(404);
  }, 60_000);

  describe('a billing profile with its own billing cycle', () => {
    const QUARTER = { from: '2026-04-01', to: '2026-06-30' };

    const updateProfile = (billingProfileId: string, change: Partial<UpdateBillingProfileInput>) =>
      context.db.transaction((trx) => updateBillingProfile(trx, context.tenantId, {
        clientId: context.clientId, billingProfileId, actorUserId: null, ...change,
      }));

    /** One contract from 2026-04-01: a 10.00 line on the default profile, a 20.00 line on `profileId`. */
    async function startContract(profileId: string) {
      const { contractId, clientContractId, lines } = await createContract(
        context.clientId, [null, profileId], { draft: true, startDate: '2026-04-01' },
      );
      await new ContractLineService().updateContractAssignment(
        contractId, clientContractId, { is_active: true }, { tenant: context.tenantId, userId },
      );
      return lines.map((line) => line.lineId);
    }

    async function unbilledPeriods(lineId: string, count: number) {
      const rows = await context.db('recurring_service_periods')
        .where({ tenant: context.tenantId, obligation_id: lineId })
        .whereNotIn('lifecycle_state', ['archived', 'superseded', 'billed'])
        .orderBy('service_period_start').limit(count)
        .select(context.db.raw("service_period_start::date::text || '/' || service_period_end::date::text as period"));
      return rows.map((row: { period: string }) => row.period);
    }

    async function invoiceWindows(profileId: string) {
      const { body } = await listPeriods(context.clientId, QUARTER);
      return body.data
        .filter((period: any) => period.billing_profile.billing_profile_id === profileId)
        .sort((a: any, b: any) => a.invoice_window_start.localeCompare(b.invoice_window_start));
    }
    const windowsOf = (periods: any[]) =>
      periods.map((period) => `${period.invoice_window_start}/${period.invoice_window_end}`);

    async function generate(period: any) {
      const generated = await post('generate', { selector_inputs: period.selector_inputs });
      expect(generated.status).toBe(201);
      const invoice = await context.db('invoices')
        .where({ tenant: context.tenantId, invoice_id: generated.body.data.invoice_id }).first('subtotal');
      return Number(invoice.subtotal);
    }

    it('invoices its lines once per quarter next to monthly lines of the same contract', async () => {
      await prepareClient(context.clientId);
      const defaultProfile = await ensureDefaultBillingProfile(context, context.clientId);
      const quarterly = await createSeparateProfile('Head office');
      await updateProfile(quarterly, { settings: { billing_cycle: 'quarterly' } });
      const [monthlyLine, quarterlyLine] = await startContract(quarterly);

      expect(await unbilledPeriods(monthlyLine, 2)).toEqual(['2026-04-01/2026-05-01', '2026-05-01/2026-06-01']);
      expect(await unbilledPeriods(quarterlyLine, 2)).toEqual(['2026-04-01/2026-07-01', '2026-07-01/2026-10-01']);

      const quarter = await invoiceWindows(quarterly);
      expect(windowsOf(quarter)).toEqual(['2026-04-01/2026-07-01']);
      expect(await generate(quarter[0])).toBe(2000);

      // The invoiced quarter must not hide the months of the other line.
      const months = await invoiceWindows(defaultProfile);
      expect(windowsOf(months)).toEqual(['2026-04-01/2026-05-01', '2026-05-01/2026-06-01', '2026-06-01/2026-07-01']);
      expect(await generate(months[0])).toBe(1000);
      await updateProfile(defaultProfile, { settings: { billing_cycle: 'monthly' } });
      expect(windowsOf(await invoiceWindows(defaultProfile))).toEqual(['2026-05-01/2026-06-01', '2026-06-01/2026-07-01']);
      expect(await invoiceWindows(quarterly)).toEqual([]);
    }, 180_000);

    it('keeps what is invoiced when the cycle changes, and starts the next period there', async () => {
      await prepareClient(context.clientId);
      const defaultProfile = await ensureDefaultBillingProfile(context, context.clientId);
      const site = await createSeparateProfile('Site');
      const [defaultLine, siteLine] = await startContract(site);
      expect(await generate((await invoiceWindows(site))[0])).toBe(2000);
      const siblingPeriods = await unbilledPeriods(defaultLine, 100);

      await updateProfile(site, { settings: { billing_cycle: 'quarterly' } });
      expect(await unbilledPeriods(siteLine, 2)).toEqual(['2026-05-01/2026-07-01', '2026-07-01/2026-10-01']);
      expect(await unbilledPeriods(defaultLine, 100)).toEqual(siblingPeriods);
      const [transition] = await invoiceWindows(site);
      const preview = await post('preview', { selector_inputs: transition.selector_inputs });
      expect(preview.body.data).toMatchObject({ success: true, data: { subtotal: 2000 } });

      // An archived profile invoices nothing, so its lines follow the default profile again.
      await updateProfile(site, { isActive: false });
      expect(await unbilledPeriods(siteLine, 2)).toEqual(['2026-05-01/2026-06-01', '2026-06-01/2026-07-01']);

      await updateProfile(defaultProfile, { settings: { billing_cycle: 'quarterly' } });
      // Both lines are on one cycle now, and the contract is billed through April: April stays as it was.
      expect(await unbilledPeriods(defaultLine, 2)).toEqual(['2026-04-01/2026-05-01', '2026-05-01/2026-07-01']);
      expect(await unbilledPeriods(siteLine, 1)).toEqual(['2026-05-01/2026-07-01']);

      await updateProfile(defaultProfile, { settings: { billing_cycle: null } });
      expect(await unbilledPeriods(defaultLine, 100)).toEqual(siblingPeriods);
    }, 180_000);

    it('previews what a cycle change does to the price, for the lines it moves only', async () => {
      await prepareClient(context.clientId);
      const defaultProfile = await ensureDefaultBillingProfile(context, context.clientId);
      const site = await createSeparateProfile('Site');
      const unused = await createSeparateProfile('Unused');
      const lines = await startContract(site);
      await generate((await invoiceWindows(site))[0]);
      const stored = () => Promise.all([
        ...lines.map((line) => unbilledPeriods(line, 100)),
        context.db('client_billing_profiles').where({ tenant: context.tenantId, client_id: context.clientId })
          .orderBy('billing_profile_id').select('billing_profile_id', 'billing_cycle', 'bills_separately'),
      ]);
      const before = await stored();
      const preview = (billingProfileId: string, settings: Record<string, unknown>) =>
        context.db.transaction((trx) => previewProfileCadenceChange(trx, context.tenantId, {
          clientId: context.clientId, billingProfileId, settings,
        }));

      // April is invoiced, so the first quarterly period is May and June, at the full 20.00.
      expect(await preview(site, { billing_cycle: 'quarterly' })).toEqual({
        linesAffected: 1, clientCadenceLineCount: 1, exampleLinePeriodCents: 2000,
        shortFirstPeriod: { lineCount: 1, start: '2026-05-01', end: '2026-07-01' },
        previousBillingCycle: 'monthly', billingCycle: 'quarterly',
      });
      // The other profile has its own invoices, so only the default profile's line moves with it.
      expect(await preview(defaultProfile, { billing_cycle: 'quarterly' })).toMatchObject({
        linesAffected: 1, exampleLinePeriodCents: 1000, billingCycle: 'quarterly',
      });
      for (const [profileId, settings] of [
        [site, { billing_cycle: null }], [site, { billing_cycle: 'monthly' }], [site, { bills_separately: false }],
        [unused, { billing_cycle: 'quarterly' }],
      ] as const) {
        expect(await preview(profileId, settings)).toBeNull();
      }
      expect(await stored()).toEqual(before);

      // Without its own invoices the site's line goes back to the cycle of the default profile.
      await updateProfile(site, { settings: { billing_cycle: 'quarterly' } });
      expect(await preview(site, { bills_separately: false })).toMatchObject({
        linesAffected: 1, exampleLinePeriodCents: 2000, previousBillingCycle: 'quarterly', billingCycle: 'monthly',
      });
    }, 180_000);

    describe('work outside a contract', () => {
      let serviceId: string;

      beforeEach(async () => {
        await prepareClient(context.clientId);
        serviceId = await createTestService(context, {
          service_name: 'Ad hoc work', billing_method: 'hourly', default_rate: 6000, unit_of_measure: 'hour', tax_region: 'US-NY',
        });
        await assignServiceTaxRate(context, '*', 'US-NY', { onlyUnset: true });
      });

      const createWindows = () => createClientContractLineCycles(
        context.db, { client_id: context.clientId, tenant: context.tenantId, billing_cycle: 'monthly' } as any, { effectiveDate: '2026-04-01' },
      );

      async function logTime(billingProfileId: string | null, workDate: string) {
        const ticketId = await createTicket(context, {
          clientId: context.clientId, title: 'Work', ticketNumber: `T-${uuidv4().slice(0, 8)}`, billingProfileId,
        });
        return createApprovedTimeEntry(context, { userId, ticketId, serviceId, contractLineId: null, workDate, minutes: 60 });
      }

      async function recordUsage(usageDate: string) {
        const usageId = uuidv4();
        await context.db('usage_tracking').insert({
          tenant: context.tenantId, usage_id: usageId, client_id: context.clientId, service_id: serviceId,
          usage_date: usageDate, quantity: 1, contract_line_id: null, invoiced: false,
        });
        return usageId;
      }

      async function listed(range: { from: string; to: string } = QUARTER) {
        const { body } = await listPeriods(context.clientId, range);
        return (body.data as any[]).flatMap((period) => period.selector_inputs.map((input: any) => ({
          recordId: input.executionWindow.scheduleKey.split(':').pop() as string,
          window: `${period.invoice_window_start}/${period.invoice_window_end}`,
          profile: period.billing_profile?.billing_profile_id ?? null,
        })));
      }
      const sorted = <T extends { recordId: string }>(rows: T[]) =>
        [...rows].sort((a, b) => a.recordId.localeCompare(b.recordId));

      it('is listed once, in the window of the profile that invoices it, and billed once', async () => {
        const defaultProfile = await ensureDefaultBillingProfile(context, context.clientId);
        const quarterly = await createSeparateProfile('Head office');
        await updateProfile(quarterly, { settings: { billing_cycle: 'quarterly' } });
        await createWindows();
        const siteTime = await logTime(quarterly, '2026-04-10');
        const defaultTime = await logTime(null, '2026-04-11');
        const usage = await recordUsage('2026-04-12');

        const APRIL = '2026-04-01/2026-05-01';
        expect(sorted(await listed({ from: '2026-04-01', to: '2026-07-01' }))).toEqual(sorted([
          { recordId: siteTime, window: '2026-04-01/2026-07-01', profile: quarterly },
          { recordId: defaultTime, window: APRIL, profile: defaultProfile },
          { recordId: usage, window: APRIL, profile: defaultProfile },
        ]));
        // While the quarter is outside the searched range its work is not shown under another window.
        expect(sorted(await listed({ from: '2026-04-01', to: '2026-05-31' })).map((row) => row.recordId))
          .toEqual([defaultTime, usage].sort());

        const periods = (await listPeriods(context.clientId, { from: '2026-04-01', to: '2026-07-01' })).body.data;
        expect(periods).toHaveLength(2);
        const totals: number[] = [];
        for (const period of periods) totals.push(await generate(period));
        expect(totals.sort()).toEqual([12000, 6000]);
        expect(await listed({ from: '2026-04-01', to: '2026-07-01' })).toEqual([]);
        const billed = await context.db('invoice_time_entries').where({ tenant: context.tenantId }).select('entry_id');
        expect(billed.map((row: any) => row.entry_id).sort()).toEqual([siteTime, defaultTime].sort());
        expect(await context.db('invoice_usage_records').where({ tenant: context.tenantId, usage_id: usage })).toHaveLength(1);
      }, 180_000);

      it('is one entry per invoice when no profile has a cycle of its own, together with the lines it is billed with', async () => {
        const defaultProfile = await ensureDefaultBillingProfile(context, context.clientId);
        const north = await createSeparateProfile('North office');
        const south = await createSeparateProfile('South office');
        const reportingOnly = await createBillingProfile(context, context.clientId, 'Reporting only');
        await createWindows();
        const [defaultLine, northLine] = await startContract(north);
        const work = {
          [defaultProfile]: [await logTime(null, '2026-04-10'), await logTime(reportingOnly, '2026-04-11'), await recordUsage('2026-04-12')],
          [north]: [await logTime(north, '2026-04-13'), await logTime(north, '2026-04-14')],
          [south]: [await logTime(south, '2026-04-15')],
        };

        // April ends on the 1st of May, which also lists the contract lines' May.
        const range = { from: '2026-04-01', to: '2026-05-01' };
        const inApril = (period: any) => period.invoice_window_start === '2026-04-01';
        const april = (await listPeriods(context.clientId, range)).body.data.filter(inApril);
        const periods = new Map<string, any>(april.map((period: any) => [period.billing_profile?.billing_profile_id, period]));
        expect(april).toHaveLength(3);
        expect([...periods.keys()].sort()).toEqual(Object.keys(work).sort());

        const mixed = [north, south].flatMap((profileId) => periods.get(profileId).selector_inputs
          .filter((input: any) => input.executionWindow.scheduleKey.includes(':unresolved:')));
        for (const kind of ['preview', 'generate'] as const) {
          const refused = await post(kind, { selector_inputs: mixed });
          expect(refused.status).toBe(400);
          expect(refused.body.error.message).toContain('would exclude');
        }

        // Each record is one hour or one unit at 60.00, next to the contract line of its profile.
        const subtotals = { [defaultProfile]: 1000 + 3 * 6000, [north]: 2000 + 2 * 6000, [south]: 6000 };
        const lineOf: Record<string, string | undefined> = { [defaultProfile]: defaultLine, [north]: northLine };
        for (const [profileId, recordIds] of Object.entries(work)) {
          const period = periods.get(profileId);
          expect(period.can_generate).toBe(true);
          expect(period.lines.flatMap((line: any) => line.contract_line_id ?? [])).toEqual(lineOf[profileId] ? [lineOf[profileId]] : []);
          expect(period.selector_inputs.map((input: any) => input.executionWindow.scheduleKey)
            .filter((key: string) => key.includes(':unresolved:')).map((key: string) => key.split(':').pop()).sort())
            .toEqual([...recordIds].sort());

          const preview = await post('preview', { selector_inputs: period.selector_inputs });
          expect(preview.body.data).toMatchObject({
            success: true, billing_profile: { billing_profile_id: profileId }, data: { subtotal: subtotals[profileId] },
          });
          expect(await generate(period)).toBe(subtotals[profileId]);
        }
        expect((await listPeriods(context.clientId, range)).body.data.filter(inApril)).toEqual([]);
      }, 180_000);

      it('bills a selected usage record without the time that is billed elsewhere', async () => {
        const quarterly = await createSeparateProfile('Head office');
        await updateProfile(quarterly, { settings: { billing_cycle: 'quarterly' } });
        await createWindows();
        const siteTime = await logTime(quarterly, '2026-04-10');
        const usage = await recordUsage('2026-04-12');

        const { body } = await listPeriods(context.clientId, { from: '2026-04-01', to: '2026-05-31' });
        expect(body.data).toHaveLength(1);
        expect(await generate(body.data[0])).toBe(6000);
        expect(await context.db('usage_tracking').where({ usage_id: usage }).first('invoiced')).toMatchObject({ invoiced: true });
        expect(await context.db('time_entries').where({ entry_id: siteTime }).first('invoiced')).toMatchObject({ invoiced: false });
      }, 180_000);

      it('moves from a retired window to the new one, and stays listed where no new window covers it', async () => {
        const defaultProfile = await ensureDefaultBillingProfile(context, context.clientId);
        await createWindows();
        const before = await logTime(null, '2026-03-10');
        const april = await logTime(null, '2026-04-10');
        const usage = await recordUsage('2026-04-12');
        const range = { from: '2026-03-01', to: '2026-07-01' };
        expect(sorted(await listed(range))).toEqual(sorted([
          { recordId: before, window: '2026-03-01/2026-04-01', profile: defaultProfile },
          { recordId: april, window: '2026-04-01/2026-05-01', profile: defaultProfile },
          { recordId: usage, window: '2026-04-01/2026-05-01', profile: defaultProfile },
        ]));

        await updateProfile(defaultProfile, { settings: { billing_cycle: 'quarterly' } });
        await createWindows();
        const windows = await context.db('client_billing_cycles')
          .where({ tenant: context.tenantId, client_id: context.clientId, is_active: false })
          .where('period_start_date', '2026-04-01');
        expect(windows).toHaveLength(1);
        const QUARTER_WINDOW = '2026-04-01/2026-07-01';
        expect(sorted(await listed(range))).toEqual(sorted([
          { recordId: before, window: '2026-03-01/2026-04-01', profile: defaultProfile },
          { recordId: april, window: QUARTER_WINDOW, profile: defaultProfile },
          { recordId: usage, window: QUARTER_WINDOW, profile: defaultProfile },
        ]));
      }, 180_000);
    });

    it('refuses a cycle that does not exist', async () => {
      const site = await createSeparateProfile('Site');
      await expect(updateProfile(site, { settings: { billing_cycle: 'fortnightly' } }))
        .rejects.toMatchObject({ code: 'invalidBillingCycle' });
    }, 60_000);
  });
});
