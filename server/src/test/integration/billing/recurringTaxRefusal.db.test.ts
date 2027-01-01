/**
 * A recurring run over a taxable line whose region has no active rate must report the
 * reason and save nothing; tax is never silently zero.
 *
 * The billing engine does not price tax for a fixed-fee line, so the refusal comes from
 * the save transaction, with the invoice and its charges already inserted. The same
 * transaction decides for a client whose default rate cannot be used; a run that does
 * not need that rate bills.
 *
 * A client whose tax is calculated outside Alga (an accounting system or a tax
 * provider) needs no Alga rate, so neither preview nor generation refuses it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import {
  createSeatCatalog,
  createSeatClient,
  ensureFixtureTenant,
  tenantTable,
} from '../../../../test-utils/perSeatFixtures';
import { dayFromToday } from '../../../../test-utils/contractLineFixtures';

const TIMEOUT = 240_000;
const userId = uuidv4();
let db: Knex;
let tenant: string;
const access = { permitted: true };
const taxProviderFlag = { on: true };

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: db, tenant })),
  withTransaction: vi.fn(async (knex: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) => knex.transaction(callback)),
  requireTenantId: vi.fn(async () => tenant),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('@alga-psa/core/features', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/features')>()),
  isFeatureFlagEnabled: async () => taxProviderFlag.on,
}));
vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: unknown[]) =>
    action({ user_id: userId, tenant, user_type: 'internal', roles: [{ role_name: 'Admin' }] }, { tenant }, ...args),
}));
vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../../test-utils/authModuleMock');
  const { withAuth } = await import('@alga-psa/auth/withAuth');
  return { ...createAuthModuleMock(), withAuth, hasPermission: async () => true, localizeActionError: async <T>(result: T) => result };
});
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('../../../../../packages/billing/src/lib/authHelpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../packages/billing/src/lib/authHelpers')>()),
  getCurrentUserAsync: vi.fn(async () => ({ user_id: userId, tenant, user_type: 'internal', roles: [{ role_name: 'Admin' }] })),
  hasPermissionAsync: vi.fn(async () => true),
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/clientScopeAuthorization')>()),
  createClientScopeContext: async () => ({ permits: async () => access.permitted }),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => {}),
  publishWorkflowEvent: vi.fn(async () => {}),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import { getAvailableRecurringDueWork } from '@alga-psa/billing/actions/billingAndTax';
import { previewGroupedInvoicesForSelectionInputs } from '@alga-psa/billing/actions/invoiceGeneration';
import { generateGroupedInvoicesAsRecurringBillingRun } from '@alga-psa/billing/actions/recurringBillingRunActions';
import { registerTaxProvider } from '@alga-psa/billing/lib/tax-provider/registry';
import { createFakeTaxProvider } from '@alga-psa/billing/test-utils/fakeTaxProvider';
import { syncRecurringServicePeriodsForContractLine } from '@alga-psa/billing/actions/recurringServicePeriodSync';
import { syncPrepaidBlockIssuancesForContractLine } from '@alga-psa/billing/services/prepaidBlockIssuanceSync';
import { ContractLineServiceConfigurationService } from '@alga-psa/billing/services/contractLineServiceConfigurationService';
import { upsertContractLinePrepaidBlockInTransaction } from '@alga-psa/billing/services/prepaidBlockConfigService';

const table = (name: string) => tenantTable<any>(db, tenant, name);
const context = () => ({ tenant, userId, user: { user_id: userId, tenant, user_type: 'internal' } }) as any;

type Line = { clientName: string; clientContractId: string; lineId: string };

/** A client whose contract started `monthsAgo` with this one line, scheduled as the product schedules it. */
async function billedLine(
  cadenceOwner: 'client' | 'contract',
  block?: 'consumption' | 'cadence',
  billingTiming: 'advance' | 'arrears' = block ? 'arrears' : 'advance',
  monthsAgo = 3,
): Promise<Line> {
  const clientName = `Removed line ${uuidv4().slice(0, 8)}`;
  const { clientId } = await createSeatClient(db, tenant, { name: clientName });
  const [service] = await createSeatCatalog(db, tenant, [{ name: 'Service', rateCents: 10_000 }]);
  const [contractId, clientContractId, lineId] = [uuidv4(), uuidv4(), uuidv4()];
  const [year, month] = dayFromToday(0).split('-').map(Number);
  const start = new Date(Date.UTC(year, month - 1 - monthsAgo, 1)).toISOString().slice(0, 10);
  await table('contracts').insert({
    tenant, contract_id: contractId, contract_name: clientName, billing_frequency: 'monthly', currency_code: 'USD',
    owner_client_id: clientId, is_template: false, status: 'active', is_active: true,
  });
  await table('client_contracts').insert({
    tenant, client_contract_id: clientContractId, client_id: clientId, contract_id: contractId, start_date: start, is_active: true,
  });
  await table('contract_lines').insert({
    tenant, contract_line_id: lineId, contract_id: contractId, contract_line_name: 'The line',
    contract_line_type: block ? 'Hourly' : 'Fixed', custom_rate: block ? null : 10_000,
    billing_frequency: 'monthly', billing_timing: billingTiming, cadence_owner: cadenceOwner, is_active: true,
  });
  await scheduleLine(lineId, service.serviceId, block);
  return { clientName, clientContractId, lineId };
}

/** A line billed in advance on a contract that started this month: no finished period is left to invoice. */
const currentLine = (cadenceOwner: 'client' | 'contract') => billedLine(cadenceOwner, undefined, 'advance', 0);

/** Prices the line and schedules its billing, as the line editor does. */
async function scheduleLine(lineId: string, serviceId: string, block?: 'consumption' | 'cadence'): Promise<void> {
  await table('contract_line_services').insert({ tenant, contract_line_id: lineId, service_id: serviceId });
  await db.transaction(async (trx) => {
    await new ContractLineServiceConfigurationService(trx, tenant).createConfiguration(
      {
        contract_line_id: lineId, service_id: serviceId, tenant, quantity: 1,
        configuration_type: block ? 'Hourly' : 'Fixed', custom_rate: 10_000,
      } as any,
      (block ? { hourly_rate: 10_000, minimum_billable_time: 15, round_up_to_nearest: 15 } : { base_rate: 10_000, base_rate_basis: 'per_unit' }) as any,
    );
    if (block) {
      await upsertContractLinePrepaidBlockInTransaction(trx, tenant, lineId, {
        block_minutes: 600, block_price: 120_000, issue_mode: block,
      } as any);
    }
    await syncRecurringServicePeriodsForContractLine(trx, { tenant, contractLineId: lineId, sourceRunPrefix: 'test' });
    await syncPrepaidBlockIssuancesForContractLine(trx, tenant, lineId);
  });
}


async function generate(candidate: any) {
  const selectorInputs = candidate.members.map((member: any) => member.selectorInput);
  return await generateGroupedInvoicesAsRecurringBillingRun({ groupedTargets: [{ groupKey: 'g', selectorInputs }] } as any) as any;
}

/** A new tenant with the acting user; the mocks read `tenant` at call time. */
async function freshTenant(): Promise<string> {
  tenant = await ensureFixtureTenant(db);
  await table('users').insert({
    tenant, user_id: userId, username: `tax-refusal-${tenant.slice(0, 8)}`, email: `tax-refusal-${tenant.slice(0, 8)}@example.com`,
    hashed_password: 'x', first_name: 'Tax', last_name: 'Refusal', user_type: 'internal', is_inactive: false,
  });
  return tenant;
}

async function preview(candidate: any) {
  const selectorInputs = candidate.members.map((member: any) => member.selectorInput);
  return await previewGroupedInvoicesForSelectionInputs([{ previewGroupKey: 'g', selectorInputs }] as any) as any;
}

registerTaxProvider(createFakeTaxProvider().definition);

describe('recurring generation when the tax region has no active rate', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
    await freshTenant();
  }, TIMEOUT);

  afterAll(async () => {
    vi.restoreAllMocks();
    await db?.destroy();
  });

  it('reports NO_TAX_RATE, rolls the inserted invoice back and bills once the rate is active', async () => {
    await freshTenant();
    // A period that ended before today: advance-billed from two months back.
    const line = await billedLine('client', undefined, 'advance', 2);
    const { client_id: clientId } = await table('client_contracts').where({ client_contract_id: line.clientContractId }).first();
    await table('clients').where({ client_id: clientId }).update({ is_tax_exempt: false });
    await table('tax_rates').where({ region_code: 'US-NY' }).update({ is_active: false });

    const due = (await getAvailableRecurringDueWork({ clientName: line.clientName, pageSize: 100 } as any) as any)
      .invoiceCandidates.sort((a: any, b: any) => a.windowStart.localeCompare(b.windowStart))[0];
    const periods = () => table('recurring_service_periods').where({ obligation_id: line.lineId })
      .orderBy('service_period_start').select('lifecycle_state', 'invoice_id', 'invoice_charge_id');
    const periodsBefore = await periods();
    const saved = async () => ({
      invoices: await table('invoices').where({ client_id: clientId }),
      charges: await table('invoice_charges').where({ client_contract_id: line.clientContractId }),
      transactions: await table('transactions').where({ client_id: clientId }),
    });
    const inserted: string[] = [];
    const onQuery = ({ sql }: { sql: string }) => { if (/^insert into "invoices"/i.test(sql)) inserted.push(sql); };
    db.on('query', onQuery);

    const refused = await generate(due);
    db.removeListener('query', onQuery);

    expect(refused).toMatchObject({
      invoicesCreated: 0,
      failures: [{ code: 'NO_TAX_RATE', errorMessage: expect.stringContaining('US-NY') }],
    });
    // The refusal is inside the save transaction, so there was something to roll back.
    expect(inserted).toHaveLength(1);
    expect(await saved()).toEqual({ invoices: [], charges: [], transactions: [] });
    expect(await periods()).toEqual(periodsBefore);
    expect(periodsBefore.every((period: any) => period.invoice_id === null)).toBe(true);

    await table('tax_rates').where({ region_code: 'US-NY' }).update({ is_active: true });
    expect(await generate(due)).toMatchObject({ invoicesCreated: 1, failures: [] });
    const after = await saved();
    // 100.00 at 8.875%.
    expect(after.invoices).toHaveLength(1);
    expect(Number(after.invoices[0].tax)).toBe(888);
    expect(after.charges.map((charge: any) => Number(charge.tax_amount))).toEqual([888]);
  }, TIMEOUT);

  // Each case changes tenant-wide tax setup, so each gets its own tenant.
  const ENDED = '2024-06-01';
  const NY_LABEL = 'New York Tax 8.875% (US-NY)';

  /** A due fixed-fee period for a taxable client whose default is the NY rate. */
  async function dueLine() {
    tenant = await freshTenant();
    const line = await billedLine('client', undefined, 'advance', 2);
    const { client_id: clientId } = await table('client_contracts').where({ client_contract_id: line.clientContractId }).first();
    await table('clients').where({ client_id: clientId }).update({ is_tax_exempt: false });
    const ny = await table('tax_rates').where({ region_code: 'US-NY', is_active: true }).first();
    const due = (await getAvailableRecurringDueWork({ clientName: line.clientName, pageSize: 100 } as any) as any)
      .invoiceCandidates.sort((a: any, b: any) => a.windowStart.localeCompare(b.windowStart))[0];
    return { ...line, clientId: clientId as string, nyRateId: ny.tax_rate_id as string, due };
  }

  const endRate = (taxRateId: string) => table('tax_rates').where({ tax_rate_id: taxRateId }).update({ end_date: ENDED });
  const removeClientDefault = (clientId: string) => table('client_tax_rates').where({ client_id: clientId }).del();
  const setTenantDefault = (taxRateId: string) => table('tenant_settings')
    .insert({ tenant, default_tax_rate_id: taxRateId })
    .onConflict('tenant').merge({ default_tax_rate_id: taxRateId });
  const invoicesOf = async (clientId: string) =>
    (await table('invoices').where({ client_id: clientId })).map((invoice: any) => Number(invoice.tax));

  async function expectBilled(line: Awaited<ReturnType<typeof dueLine>>, tax: number) {
    expect(await generate(line.due)).toMatchObject({ invoicesCreated: 1, failures: [] });
    expect(await invoicesOf(line.clientId)).toEqual([tax]);
  }

  it('bills a client with no tax setup at $0', async () => {
    const line = await dueLine();
    await removeClientDefault(line.clientId);
    await table('client_tax_settings').where({ client_id: line.clientId }).del();
    await table('service_catalog').update({ tax_rate_id: null });
    await table('tax_rates').del();

    await expectBilled(line, 0);
  }, TIMEOUT);

  it.each([
    ['an exempt client', (clientId: string) => table('clients').where({ client_id: clientId }).update({ is_tax_exempt: true })],
    ['a reverse-charge client', (clientId: string) => table('client_tax_settings').where({ client_id: clientId })
      .update({ is_reverse_charge_applicable: true })],
    ['only non-taxable lines', () => table('service_catalog').update({ tax_rate_id: null })],
  ])('bills %s, with no default of its own, while the tenant default has ended', async (_name, arrange) => {
    const line = await dueLine();
    await arrange(line.clientId);
    await removeClientDefault(line.clientId);
    await endRate(line.nyRateId);
    await setTenantDefault(line.nyRateId);

    await expectBilled(line, 0);
  }, TIMEOUT);

  it.each([
    ['with', false],
    ['without', true],
  ])('taxes a service rated in another active region, %s a settings row, although the default has ended', async (_name, removeSettings) => {
    const line = await dueLine();
    const txRateId = uuidv4();
    await table('tax_regions').insert({ tenant, region_code: 'US-TX', region_name: 'Texas', is_active: true });
    await table('tax_rates').insert({
      tenant, tax_rate_id: txRateId, region_code: 'US-TX', tax_percentage: 10, start_date: '2020-01-01', is_active: true,
    });
    await table('service_catalog').update({ tax_rate_id: txRateId });
    await removeClientDefault(line.clientId);
    if (removeSettings) await table('client_tax_settings').where({ client_id: line.clientId }).del();
    await endRate(line.nyRateId);
    await setTenantDefault(line.nyRateId);

    await expectBilled(line, 1000);
  }, TIMEOUT);

  it('refuses an ended client default by name, leaves the period due and bills once it is extended', async () => {
    const line = await dueLine();
    await endRate(line.nyRateId);

    expect(await generate(line.due)).toMatchObject({
      invoicesCreated: 0,
      failures: [{
        code: 'NO_TAX_RATE',
        errorMessage: expect.stringContaining(`This client's default rate, ${NY_LABEL}, ended on ${ENDED}.`),
        params: { rate: NY_LABEL, rateProblem: 'ended', rateDate: ENDED },
      }],
    });
    expect(await invoicesOf(line.clientId)).toEqual([]);
    const periods = await table('recurring_service_periods').where({ obligation_id: line.lineId });
    expect(periods.every((period: any) => period.invoice_id === null)).toBe(true);

    await table('tax_rates').where({ tax_rate_id: line.nyRateId }).update({ end_date: null });
    await expectBilled(line, 888);
  }, TIMEOUT);

  it('refuses and rolls back a taxable charge with no region while the default has ended', async () => {
    const line = await dueLine();
    await removeClientDefault(line.clientId);
    await endRate(line.nyRateId);
    await setTenantDefault(line.nyRateId);
    // Current line types take their region from the service's rate; older
    // fixed-price charges carry none. Strip it as the charges are written.
    await db.raw(`
      CREATE OR REPLACE FUNCTION test_strip_tax_region() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW.tax_region := NULL;
        NEW.is_taxable := true;
        RETURN NEW;
      END $$`);
    for (const name of ['invoice_charges', 'invoice_charge_fixed_details']) {
      await db.raw(`CREATE TRIGGER test_strip_tax_region BEFORE INSERT ON ${name} FOR EACH ROW EXECUTE FUNCTION test_strip_tax_region()`);
    }

    try {
      expect(await generate(line.due)).toMatchObject({
        invoicesCreated: 0,
        failures: [{ code: 'INVALID_DEFAULT_TAX_RATE', params: { rate: NY_LABEL, rateProblem: 'ended' } }],
      });
      expect(await invoicesOf(line.clientId)).toEqual([]);
      expect(await table('invoice_charges').where({ client_contract_id: line.clientContractId })).toEqual([]);
    } finally {
      for (const name of ['invoice_charges', 'invoice_charge_fixed_details']) {
        await db.raw(`DROP TRIGGER IF EXISTS test_strip_tax_region ON ${name}`);
      }
    }
  }, TIMEOUT);

  // The line that needs tax is a project milestone: with no tax region of its own
  // and no client default it carries no region at all. The fixed line is untaxed.
  async function dueWithMilestone(taxRegion: string | null = null) {
    const line = await dueLine();
    await removeClientDefault(line.clientId);
    await table('service_catalog').update({ tax_rate_id: null });
    await endRate(line.nyRateId);
    await setTenantDefault(line.nyRateId);

    const [statusId, projectId, configId] = [uuidv4(), uuidv4(), uuidv4()];
    await table('statuses').insert({
      tenant, status_id: statusId, name: 'Planned', status_type: 'project', item_type: 'project', order_number: 1,
    });
    await table('projects').insert({
      tenant, project_id: projectId, client_id: line.clientId, project_name: 'Rollout',
      project_number: `P-${projectId.slice(0, 8)}`, status: statusId, wbs_code: projectId.slice(0, 8),
    });
    await table('project_billing_configs').insert({
      tenant, config_id: configId, project_id: projectId, billing_model: 'fixed_price', total_price: 5_000,
      currency: 'USD', invoice_mode: 'recurring', is_taxable: true, tax_region: taxRegion,
    });
    await table('project_billing_schedule_entries').insert({
      tenant, schedule_entry_id: uuidv4(), config_id: configId, entry_type: 'milestone', description: 'Installed',
      amount: 5_000, trigger_type: 'manual', status: 'approved', frozen_amount: 5_000,
    });
    return line;
  }

  /** A ticket fixed fee for a service rated in the region whose only rate has ended. */
  async function dueWithTicketFee() {
    const line = await dueLine();
    await removeClientDefault(line.clientId);
    await endRate(line.nyRateId);
    const service = await table('service_catalog').where({ tax_rate_id: line.nyRateId }).first();
    const ticketId = uuidv4();
    await table('tickets').insert({
      tenant, ticket_id: ticketId, client_id: line.clientId, title: 'Fixed fee work', ticket_number: `T-${ticketId.slice(0, 8)}`,
    });
    await table('ticket_fixed_fee_services').insert({
      tenant, entry_id: uuidv4(), ticket_id: ticketId, client_id: line.clientId, service_id: service.service_id,
      quantity: 1, rate: 5_000, currency_code: 'USD', created_at: '2024-01-01',
    });
    return line;
  }

  const useExternalTax = (clientId: string) => table('client_tax_settings')
    .where({ client_id: clientId }).update({ tax_source_override: 'external' });
  const useTaxProvider = () => table('tenant_settings')
    .insert({ tenant, default_tax_provider: 'fake' })
    .onConflict('tenant').merge({ default_tax_provider: 'fake' });
  const OUTSIDE_ALGA = [
    ['an external-tax client', useExternalTax, { tax_source: 'pending_external', tax_provider: null }],
    ['a tax-provider client', useTaxProvider, { tax_source: 'internal', tax_provider: 'fake' }],
  ] as const;

  /** A PO ceiling makes generation total the invoice, tax included, before saving it. */
  const addPurchaseOrderAmount = (clientContractId: string) => table('client_contracts')
    .where({ client_contract_id: clientContractId }).update({ po_number: 'PO-1', po_amount: 1_000_000 });

  async function expectGeneratedWithoutAlgaTax(line: Awaited<ReturnType<typeof dueLine>>, invoice: object) {
    expect(await generate(line.due)).toMatchObject({ invoicesCreated: 1, failures: [] });
    const invoices = await table('invoices').where({ client_id: line.clientId });
    expect(invoices).toMatchObject([invoice]);
    expect(Number(invoices[0].tax)).toBe(0);
  }

  it.each(OUTSIDE_ALGA)('previews and generates %s with a line that has no region', async (_name, arrange, invoice) => {
    const line = await dueWithMilestone();
    await arrange(line.clientId);

    expect(await preview(line.due)).toMatchObject({ success: true, previews: [{ data: { tax: 0 } }] });
    await expectGeneratedWithoutAlgaTax(line, invoice);
  }, TIMEOUT);

  it.each(OUTSIDE_ALGA)('generates %s through the purchase-order total', async (_name, arrange, invoice) => {
    const line = await dueWithMilestone();
    await arrange(line.clientId);
    await addPurchaseOrderAmount(line.clientContractId);

    await expectGeneratedWithoutAlgaTax(line, invoice);
  }, TIMEOUT);

  // The engine prices these two charge kinds itself whenever it knows their region.
  it.each(OUTSIDE_ALGA.flatMap(([name, arrange, invoice]) => [
    [name, 'project milestone', () => dueWithMilestone('US-NY'), arrange, invoice],
    [name, 'ticket fixed fee', dueWithTicketFee, arrange, invoice],
  ] as const))('bills %s a %s in a region with no active rate', async (_name, _kind, setup, arrange, invoice) => {
    const line = await setup();
    await arrange(line.clientId);

    expect(await preview(line.due)).toMatchObject({ success: true, previews: [{ data: { tax: 0 } }] });
    await expectGeneratedWithoutAlgaTax(line, invoice);
  }, TIMEOUT);

  it.each([
    ['on Alga tax', true, async () => undefined],
    ['whose tax provider is behind a switched-off flag', false, useTaxProvider],
  ] as const)('still refuses the preview for a client %s', async (_name, flagOn, arrange) => {
    const line = await dueWithMilestone();
    await arrange();
    taxProviderFlag.on = flagOn;

    try {
      expect(await preview(line.due)).toMatchObject({
        success: false,
        error: expect.stringContaining(`The default tax rate ${NY_LABEL} ended on ${ENDED}`),
      });
    } finally {
      taxProviderFlag.on = true;
    }
  }, TIMEOUT);
});
