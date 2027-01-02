import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import knexLib from 'knex';
import type { Knex } from 'knex';
import { computeRenewalTermEndDate } from '@alga-psa/shared/billingClients/clientContracts';
import { BillingEngine } from '@alga-psa/billing/lib/billing/billingEngine';
import { runAutoRenewalExtensionPass } from '@alga-psa/jobs/handlers/processRenewalQueueHandler';
import { createRenewalDraftForQueueItem } from '@alga-psa/billing/actions/renewalsQueueActions';
import { activateClientContractForBilling } from '@alga-psa/billing/actions/billingClientsActions';
import { syncRecurringServicePeriodsForContract } from '@alga-psa/billing/actions/recurringServicePeriodSync';

// Guarded DB test for the money claim behind auto-renew: once the term has been extended by the
// renewal queue job, the billing engine bills the period AFTER the old end date, which it refuses
// to do while the assignment still ends there. The partial-cycle and draft handoff cases
// run the actual extension pass; the date helper also seeds expected successor dates.
// Run with HOUR_BLOCK_DB_TESTS=1 (see packages/billing/tests/prepaidBlockInvoicing.db.test.ts for
// the env vars).
//
// Lives under server/, not packages/billing/tests, because it drives the renewal queue job
// (packages/jobs) directly instead of duplicating its extension logic; server already depends
// on both billing and jobs, so this is the one project that can reach both without billing
// reaching back into its own dependent and creating a cycle.
const enabled = process.env.HOUR_BLOCK_DB_TESTS === '1';

const config = {
  host: process.env.HOUR_BLOCK_DB_HOST || '127.0.0.1',
  port: Number(process.env.HOUR_BLOCK_DB_PORT || 6472),
  user: process.env.HOUR_BLOCK_DB_USER || 'app_user',
  password: process.env.HOUR_BLOCK_DB_PASSWORD || '',
  database: process.env.HOUR_BLOCK_DB_NAME || 'server',
};

let db: Knex;
let tenant: string;
let userId: string;

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(), publishNonCatalogWorkflowEvent: vi.fn(),
  publishEvent: vi.fn(), publishStoredWorkflowEvent: vi.fn(), publishBuiltWorkflowPayload: vi.fn(),
  publishNonCatalogEventByName: vi.fn(), publishUnregisteredEventType: vi.fn(),
}));
vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<any>('@alga-psa/db');
  return { ...actual, createTenantKnex: vi.fn(async () => ({ knex: db, tenant })) };
});
// The draft-vs-extension case below creates a real renewal draft through the queue action.
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: userId, user_type: 'internal', tenant }, { tenant }, ...args),
  getSession: vi.fn(async () => ({ user: { id: userId } })),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({
  getClientLogoUrlsBatch: vi.fn(async () => new Map()),
  getClientLogoUrl: vi.fn(async () => null),
}));

interface World {
  clientId: string;
  contractId: string;
  clientContractId: string;
  lineId: string;
  billingCycleId: string;
  oldEndDate: string;
  newTermStart: string;
  newTermEnd: string;
  nextPeriodEnd: string;
}

const OLD_END = '2026-12-31';
const NEXT_PERIOD_START = '2027-01-01';
const NEXT_PERIOD_END = '2027-02-01';

async function setup(options: { endDate?: string } = {}): Promise<World> {
  db = knexLib({ client: 'pg', connection: config, pool: { min: 0, max: 4 } });
  tenant = uuidv4();
  userId = uuidv4();
  const clientId = uuidv4();
  const typeId = uuidv4();
  const serviceId = uuidv4();
  const contractId = uuidv4();
  const clientContractId = uuidv4();
  const lineId = uuidv4();
  const configId = uuidv4();
  const profileId = uuidv4();
  const billingCycleId = uuidv4();

  await db('tenants').insert({ tenant, client_name: 'ART Tenant', email: 'art@test.local', billing_source: 'test' });
  await db('default_billing_settings').insert({
    tenant, zero_dollar_invoice_handling: 'normal', suppress_zero_dollar_invoices: true,
  });
  await db('clients').insert({ tenant, client_id: clientId, client_name: 'ART Client' });
  await db('users').insert({
    user_id: userId, tenant, username: `art_${userId.slice(0, 8)}`, hashed_password: 'x',
    email: `art_${userId.slice(0, 8)}@test.local`, user_type: 'internal', first_name: 'A', last_name: 'R',
  });
  await db('client_billing_profiles').insert({ tenant, billing_profile_id: profileId, client_id: clientId, name: 'ART Profile', is_default: true });
  await db('client_billing_cycles').insert({
    tenant, billing_cycle_id: billingCycleId, billing_profile_id: profileId, client_id: clientId,
    billing_cycle: 'monthly', period_start_date: NEXT_PERIOD_START, period_end_date: NEXT_PERIOD_END,
    effective_date: NEXT_PERIOD_START,
  });
  await db('service_types').insert({ id: typeId, tenant, name: 'ART Type', is_active: true, order_number: 1 });
  await db('service_catalog').insert({
    service_id: serviceId, tenant, service_name: 'Managed Support', custom_service_type_id: typeId,
    billing_method: 'fixed', default_rate: 150000, unit_of_measure: 'unit',
    category_id: null, tax_rate_id: null, item_kind: 'service', is_active: true, is_license: false,
  });
  await db('contracts').insert({
    tenant, contract_id: contractId, contract_name: 'Gold Support', owner_client_id: clientId,
    billing_frequency: 'monthly', currency_code: 'EUR', status: 'active', is_active: true,
    created_at: '2026-01-01T00:00:00Z',
  });
  await db('client_contracts').insert({
    tenant, client_contract_id: clientContractId, client_id: clientId, contract_id: contractId,
    start_date: '2026-01-01', end_date: options.endDate ?? OLD_END, is_active: true, status: 'pending',
    renewal_mode: 'auto', notice_period_days: 30, renewal_term_months: 12, use_tenant_renewal_defaults: false,
    billing_profile_id: profileId,
  });
  await db('contract_lines').insert({
    tenant, contract_line_id: lineId, contract_id: contractId, contract_line_name: 'Monthly Fee',
    contract_line_type: 'Fixed', billing_frequency: 'monthly', is_active: true,
    custom_rate: 150000, rate_provenance: 'custom', display_order: 1,
    billing_timing: 'advance', cadence_owner: 'client', billing_cycle_alignment: 'start',
    created_at: '2026-01-01T00:00:00Z',
  });
  await db('contract_line_services').insert({ tenant, contract_line_id: lineId, service_id: serviceId, quantity: 1, custom_rate: 150000 });
  await db('contract_line_service_configuration').insert({
    tenant, config_id: configId, contract_line_id: lineId, service_id: serviceId,
    configuration_type: 'Fixed', custom_rate: null, quantity: 1,
  });
  await db('contract_line_service_fixed_config').insert({
    tenant, config_id: configId, base_rate: 150000, base_rate_basis: 'share',
    pricing_basis: 'bundle', rate_provenance: 'custom',
  });

  const oldEndDate = options.endDate ?? OLD_END;
  const term = computeRenewalTermEndDate({
    currentStartDate: '2026-01-01',
    currentEndDate: oldEndDate,
    renewalTermMonths: 12,
  })!;

  return {
    clientId, contractId, clientContractId, lineId, billingCycleId,
    oldEndDate, newTermStart: term.startDate, newTermEnd: term.endDate, nextPeriodEnd: NEXT_PERIOD_END,
  };
}

// Pin today inside the fixture's 2026 term so renewal drafts open on 2027-01-01
// rather than clamping to wall-clock today once 2026-12-31 has lapsed.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-15T12:00:00Z') });
});

afterEach(async () => {
  vi.useRealTimers();
  if (!db) return;
  for (const table of [
    'audit_logs', 'recurring_service_periods', 'contract_line_service_fixed_config', 'contract_line_service_configuration',
    'contract_line_services', 'contract_lines', 'client_billing_cycles',
  ]) {
    await db(table).where({ tenant }).delete();
  }
  // The assignment references the billing profile, so profiles only empty after it.
  for (const table of [
    'client_contracts', 'client_billing_profiles', 'contracts', 'service_catalog',
    'service_types', 'users', 'clients', 'default_billing_settings', 'tenants',
  ]) {
    await db(table).where({ tenant }).delete();
  }
  await db.destroy();
});

const toDateOnly = (value: unknown): string | null => {
  if (!value) return null;
  if (value instanceof Date) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  }
  return String(value).slice(0, 10);
};

/** Service periods of the line that still claim their days (superseded/archived excluded). */
const livePeriods = async (w: World): Promise<Array<{ start: string; end: string; invoiceId: string | null }>> => {
  const rows = await db('recurring_service_periods')
    .where({ tenant, obligation_id: w.lineId })
    .whereNotIn('lifecycle_state', ['superseded', 'archived'])
    .select('service_period_start', 'service_period_end', 'activity_window_start', 'activity_window_end', 'invoice_id');
  return rows.map((row: any) => ({
    start: toDateOnly(row.activity_window_start ?? row.service_period_start)!,
    end: toDateOnly(row.activity_window_end ?? row.service_period_end)!,
    invoiceId: row.invoice_id ?? null,
  }));
};

/** Every day in [from, to), as YYYY-MM-DD. */
const daysBetween = (from: string, to: string): string[] => {
  const days: string[] = [];
  for (let day = new Date(`${from}T00:00:00.000Z`); day < new Date(`${to}T00:00:00.000Z`); day.setUTCDate(day.getUTCDate() + 1)) {
    days.push(day.toISOString().slice(0, 10));
  }
  return days;
};

const chargesForLine = async (w: World) => {
  const result: any = await db.transaction((trx) =>
    BillingEngine.forTransaction(trx as any, tenant)
      .calculateBilling(w.clientId, w.newTermStart, w.nextPeriodEnd, w.billingCycleId));
  return (result.charges ?? []).filter((charge: any) => charge.client_contract_line_id === w.lineId);
};

describe.runIf(enabled)('billing after an auto-renew extension', () => {
  it('bills the period after the old end date only once the term has been extended', async () => {
    const w = await setup();
    await db.transaction((trx) => syncRecurringServicePeriodsForContract(trx, {
      tenant, contractId: w.contractId, sourceRunPrefix: 'auto-renew-billing-test',
    }));

    // The term still ends 2026-12-31: January 2027 is outside the assignment.
    expect(await chargesForLine(w)).toHaveLength(0);

    // Exactly what the extension pass writes: end_date moved by the shared term rule, then the
    // new term's service periods materialized.
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId })
      .update({ end_date: w.newTermEnd });
    await db.transaction((trx) => syncRecurringServicePeriodsForContract(trx, {
      tenant, contractId: w.contractId, sourceRunPrefix: 'auto_renewal_extension',
    }));

    expect(w.newTermStart).toBe('2027-01-01');
    expect(w.newTermEnd).toBe('2027-12-31');
    const charges = await chargesForLine(w);
    expect(charges.length).toBeGreaterThan(0);
    expect(charges[0]).toMatchObject({
      client_contract_line_id: w.lineId,
      servicePeriodStart: '2027-01-01',
      total: 150000,
    });
  });

  it.each(['client', 'contract'] as const)('bills the newly renewed %s-cadence tail exactly once', async (cadenceOwner) => {
    const w = await setup({ endDate: '2027-01-15' });
    await db('contract_lines').where({ tenant, contract_line_id: w.lineId })
      .update({ cadence_owner: cadenceOwner, enable_proration: true });
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId })
      .update({ renewal_mode: 'auto', use_tenant_renewal_defaults: false, renewal_term_months: 12, notice_period_days: 30 });
    await db.transaction((trx) => syncRecurringServicePeriodsForContract(trx, {
      tenant, contractId: w.contractId, sourceRunPrefix: 'auto-renew-billing-test',
    }));
    const before = await chargesForLine({ ...w, newTermStart: NEXT_PERIOD_START });
    expect(before[0].total).toBe(Math.round(150000 * 15 / 31));
    const invoicedId = uuidv4();
    await db('recurring_service_periods').where({ tenant, obligation_id: w.lineId })
      .andWhere('service_period_start', '=', NEXT_PERIOD_START)
      .update({ lifecycle_state: 'billed', invoice_id: invoicedId, invoice_linked_at: new Date().toISOString() });
    expect((await runAutoRenewalExtensionPass(db, tenant, '2027-01-12'))[0].action).toBe('extended');
    await runAutoRenewalExtensionPass(db, tenant, '2027-01-12');
    // Invoice generation selects persisted due periods by their own execution window.
    // calculateBilling uses the stored client cycle's full-month dates instead, so it
    // cannot select this separate, mid-cycle renewal remainder.
    const billTail = () => db.transaction(async (trx) => {
      const engine = BillingEngine.forTransaction(trx, tenant);
      const recurringTimingSelections = await engine.selectDueRecurringServicePeriodsForBillingWindow(
        w.clientId, w.newTermStart, w.nextPeriodEnd,
      );
      return engine.calculateBillingForExecutionWindow(w.clientId, w.newTermStart, w.nextPeriodEnd, {
        recurringTimingSelections,
        recurringTimingSelectionSource: 'persisted',
      });
    });
    const result = await billTail();
    expect(result.error).toBeUndefined();
    const tail = result.charges.filter((charge: any) => charge.client_contract_line_id === w.lineId);
    expect(tail).toHaveLength(1);
    expect(tail[0].total).toBe(Math.round(150000 * 16 / 31));
    expect(before[0].total + tail[0].total).toBe(150000);
    const periods = await livePeriods(w);
    for (const day of daysBetween(NEXT_PERIOD_START, NEXT_PERIOD_END)) {
      expect(periods.filter(p => p.start <= day && day < p.end), day).toHaveLength(1);
    }
    expect(periods.find(p => p.invoiceId === invoicedId)?.end).toBe('2027-01-16');

    // Once an invoice claims the remainder, another generation must not charge it again.
    const claimedTails = await db('recurring_service_periods')
      .where({ tenant, obligation_id: w.lineId, source_rule_version: 'renewal_unbilled_remainder_v1' })
      .update({ lifecycle_state: 'billed', invoice_id: uuidv4(), invoice_linked_at: new Date().toISOString() });
    expect(claimedTails).toBe(1);
    const repeated = await billTail();
    expect(repeated.error).toBeUndefined();
    expect(repeated.charges.filter((charge: any) => charge.client_contract_line_id === w.lineId)).toHaveLength(0);
  });

  it('creates a draft, extends the real source, and activates the re-dated linked successor without a billing gap', async () => {
    const w = await setup();
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId })
      .update({ renewal_mode: 'auto', use_tenant_renewal_defaults: false, renewal_term_months: 12, notice_period_days: 30 });
    const draft: any = await createRenewalDraftForQueueItem(w.clientContractId);
    expect(draft.created_draft_contract_id).toBeTruthy();
    await db('client_contracts').where({ tenant, client_contract_id: draft.draft_client_contract_id })
      .update({ start_date: '2027-01-10' });
    expect((await runAutoRenewalExtensionPass(db, tenant, '2026-12-29'))[0].action).toBe('extended');
    const returned: any = await createRenewalDraftForQueueItem(w.clientContractId);
    expect(returned.created_draft_contract_id).toBe(draft.created_draft_contract_id);
    const activated: any = await activateClientContractForBilling(draft.draft_client_contract_id);
    expect(activated.is_active).toBe(true);
    const source = await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId }).first();
    expect(source.status).toBe('completed');
    expect(toDateOnly(source.end_date)).toBe('2027-01-09');
    const successorLineId = await db('contract_lines').where({ tenant, contract_id: draft.created_draft_contract_id }).first('contract_line_id');
    const sourceCoverage = await livePeriods(w);
    const successorCoverage = await livePeriods({ ...w, lineId: successorLineId.contract_line_id });
    for (const day of daysBetween('2026-12-30', '2027-02-01')) {
      expect([...sourceCoverage, ...successorCoverage].filter(p => p.start <= day && day < p.end), day).toHaveLength(1);
    }
  });
});

/**
 * A renewal draft has to bill what an in-place extension of the same contract bills. The
 * sharp case is a line the MSP ended on a date inside the NEW term: the extension leaves
 * that line ending there, so the successor's copy of it has to end there too instead of
 * running the whole new term.
 */
describe.runIf(enabled)('a draft renewal bills like the extension it stands in for', () => {
  /** Exclusive: the line covers through 31 Mar 2027, inside the 2027 term. */
  const ENDING_LINE_END = '2027-04-01';

  const chargeShape = (charges: any[], lineIds: string[]) =>
    charges
      .filter((charge: any) => lineIds.includes(charge.client_contract_line_id))
      .map((charge: any) => ({
        serviceId: charge.serviceId ?? charge.service_id ?? null,
        total: charge.total,
        servicePeriodStart: toDateOnly(charge.servicePeriodStart ?? charge.service_period_start),
      }))
      .sort((a: any, b: any) => `${a.servicePeriodStart}:${a.serviceId}`.localeCompare(`${b.servicePeriodStart}:${b.serviceId}`));

  const billWindow = async (w: World, start: string, end: string) => {
    const result: any = await db.transaction((trx) =>
      BillingEngine.forTransaction(trx as any, tenant)
        .calculateBilling(w.clientId, start, end, w.billingCycleId));
    return result.charges ?? [];
  };

  const lineIdsOf = async (contractId: string): Promise<string[]> =>
    db('contract_lines').where({ tenant, contract_id: contractId }).pluck('contract_line_id');

  /** Live service periods of one line, as date-only bounds. */
  const periodBoundsOf = async (lineId: string): Promise<Array<{ start: string; end: string }>> => {
    const rows = await db('recurring_service_periods')
      .where({ tenant, obligation_id: lineId })
      .whereNotIn('lifecycle_state', ['superseded', 'archived'])
      .select('service_period_start', 'service_period_end');
    return rows.map((row: any) => ({
      start: toDateOnly(row.service_period_start)!,
      end: toDateOnly(row.service_period_end)!,
    }));
  };

  it('carries a line that ends inside the new term, so draft and extension bill alike', async () => {
    const w = await setup();
    // A second line, ended by the MSP on 31 Mar 2027 — inside the term the renewal opens.
    const endingServiceId = uuidv4();
    const endingLineId = uuidv4();
    const endingConfigId = uuidv4();
    const typeId = (await db('service_types').where({ tenant }).first('id')).id;
    await db('service_catalog').insert({
      service_id: endingServiceId, tenant, service_name: 'Project Retainer', custom_service_type_id: typeId,
      billing_method: 'fixed', default_rate: 50000, unit_of_measure: 'unit',
      category_id: null, tax_rate_id: null, item_kind: 'service', is_active: true, is_license: false,
    });
    await db('contract_lines').insert({
      tenant, contract_line_id: endingLineId, contract_id: w.contractId, contract_line_name: 'Retainer',
      contract_line_type: 'Fixed', billing_frequency: 'monthly', is_active: true,
      custom_rate: 50000, rate_provenance: 'custom', display_order: 2,
      billing_timing: 'advance', cadence_owner: 'client', billing_cycle_alignment: 'start',
      end_date: ENDING_LINE_END, created_at: '2026-01-01T00:00:00Z',
    });
    await db('contract_line_services').insert({
      tenant, contract_line_id: endingLineId, service_id: endingServiceId, quantity: 1, custom_rate: 50000,
    });
    await db('contract_line_service_configuration').insert({
      tenant, config_id: endingConfigId, contract_line_id: endingLineId, service_id: endingServiceId,
      configuration_type: 'Fixed', custom_rate: null, quantity: 1,
    });
    await db('contract_line_service_fixed_config').insert({
      tenant, config_id: endingConfigId, base_rate: 50000, base_rate_basis: 'share',
      pricing_basis: 'bundle', rate_provenance: 'custom',
    });
    // The successor, built by the product's own action from the live contract.
    const { createRenewalDraftForQueueItem } = await import('@alga-psa/billing/actions/renewalsQueueActions');
    const draft: any = await createRenewalDraftForQueueItem(w.clientContractId);
    expect(draft.start_date).toBe(w.newTermStart);
    expect(draft.end_date).toBe(w.newTermEnd);

    // Path 1: the draft is reviewed and activated (the source is superseded, as completion does).
    await db('contracts').where({ tenant, contract_id: draft.created_draft_contract_id })
      .update({ status: 'active', is_active: true });
    await db('client_contracts').where({ tenant, client_contract_id: draft.draft_client_contract_id })
      .update({ is_active: true });
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId })
      .update({ is_active: false });
    await db.transaction((trx) => syncRecurringServicePeriodsForContract(trx, {
      tenant, contractId: draft.created_draft_contract_id, sourceRunPrefix: 'renewal-draft-billing-test',
    }));
    const draftLineIds = await lineIdsOf(draft.created_draft_contract_id);
    expect(draftLineIds).toHaveLength(2);
    const draftFirstPeriod = chargeShape(await billWindow(w, w.newTermStart, w.nextPeriodEnd), draftLineIds);
    const draftEndingLineId = (await db('contract_lines')
      .where({ tenant, contract_id: draft.created_draft_contract_id, contract_line_name: 'Retainer' })
      .first('contract_line_id', 'end_date'));
    const draftRunningLineId = (await db('contract_lines')
      .where({ tenant, contract_id: draft.created_draft_contract_id, contract_line_name: 'Monthly Fee' })
      .first('contract_line_id')).contract_line_id;
    const draftEndingLinePeriods = await periodBoundsOf(draftEndingLineId.contract_line_id);
    const draftRunningLinePeriods = await periodBoundsOf(draftRunningLineId);

    // Path 2: the same contract, extended in place instead.
    await db('client_contracts').where({ tenant, client_contract_id: draft.draft_client_contract_id })
      .update({ is_active: false });
    await db('contracts').where({ tenant, contract_id: draft.created_draft_contract_id })
      .update({ status: 'draft', is_active: false });
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId })
      .update({ is_active: true, end_date: w.newTermEnd });
    await db.transaction((trx) => syncRecurringServicePeriodsForContract(trx, {
      tenant, contractId: w.contractId, sourceRunPrefix: 'auto_renewal_extension',
    }));
    const sourceLineIds = [w.lineId, endingLineId];
    const extensionFirstPeriod = chargeShape(await billWindow(w, w.newTermStart, w.nextPeriodEnd), sourceLineIds);
    const extensionEndingLinePeriods = await periodBoundsOf(endingLineId);

    // The first period of the new term: both lines, same money, either way.
    expect(draftFirstPeriod).toHaveLength(2);
    expect(draftFirstPeriod).toEqual(extensionFirstPeriod);

    // The line the MSP ended keeps its end date on the successor, so the successor stops
    // billing it exactly where the extended term stops billing it: no service period of
    // either reaches past 31 Mar 2027, while the line that runs on keeps going.
    expect(draftEndingLineId.end_date).not.toBeNull();
    expect(toDateOnly(draftEndingLineId.end_date)).toBe(ENDING_LINE_END);
    const lastEnd = (periods: Array<{ start: string; end: string }>) =>
      periods.map((period) => period.end).sort().at(-1);
    expect(lastEnd(extensionEndingLinePeriods)).toBe(ENDING_LINE_END);
    expect(lastEnd(draftEndingLinePeriods)).toBe(ENDING_LINE_END);
    expect(draftEndingLinePeriods.filter((period) => period.start >= ENDING_LINE_END)).toHaveLength(0);
    expect(draftRunningLinePeriods.filter((period) => period.start >= ENDING_LINE_END).length).toBeGreaterThan(0);
  });
});
