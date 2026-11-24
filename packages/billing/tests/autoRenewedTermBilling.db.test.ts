import { afterEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import knexLib from 'knex';
import type { Knex } from 'knex';
import { computeRenewalTermEndDate } from '@alga-psa/shared/billingClients/clientContracts';
import { BillingEngine } from '../src/lib/billing/billingEngine';
import { syncRecurringServicePeriodsForContract } from '../src/actions/recurringServicePeriodSync';

// Guarded DB test for the money claim behind auto-renew: once the term has been extended by the
// renewal queue job, the billing engine bills the period AFTER the old end date, which it refuses
// to do while the assignment still ends there. The extension itself is covered by
// packages/jobs/tests/autoRenewalExtension.db.test.ts; this suite applies the same shared
// end-date rule (computeRenewalTermEndDate) and asks the engine.
// Run with HOUR_BLOCK_DB_TESTS=1 (see prepaidBlockInvoicing.db.test.ts for the env vars).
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

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<any>('@alga-psa/db');
  return { ...actual, createTenantKnex: vi.fn(async () => ({ knex: db, tenant })) };
});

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

afterEach(async () => {
  if (!db) return;
  for (const table of [
    'recurring_service_periods', 'contract_line_service_fixed_config', 'contract_line_service_configuration',
    'contract_line_services', 'contract_lines', 'client_billing_cycles',
  ]) {
    await db(table).where({ tenant }).delete();
  }
  // The assignment references the billing profile, so profiles only empty after it.
  for (const table of [
    'client_contracts', 'client_billing_profiles', 'contracts', 'service_catalog',
    'service_types', 'clients', 'default_billing_settings', 'tenants',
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
    .select('service_period_start', 'service_period_end', 'invoice_id');
  return rows.map((row: any) => ({
    start: toDateOnly(row.service_period_start)!,
    end: toDateOnly(row.service_period_end)!,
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

  // A term that ends mid-period (15 Jan), billed in advance: the period that straddles the
  // old end is already invoiced when the extension fires, and regeneration starts at that
  // billed boundary. Service periods are whole billing cycles — they are never split at the
  // end date — so the days between the old end and the next cycle boundary sit INSIDE the
  // invoiced period: the extension must neither leave them unclaimed nor let a regenerated
  // period claim them a second time.
  it('bills a mid-period old end exactly once across the extension', async () => {
    const w = await setup({ endDate: '2027-01-15' });
    await db.transaction((trx) => syncRecurringServicePeriodsForContract(trx, {
      tenant, contractId: w.contractId, sourceRunPrefix: 'auto-renew-billing-test',
    }));

    // The straddling period, as the invoice run left it: a whole cycle, billed and linked.
    const invoicedId = uuidv4();
    const straddlingUpdated = await db('recurring_service_periods')
      .where({ tenant, obligation_id: w.lineId })
      .andWhere('service_period_start', '<=', w.oldEndDate)
      .andWhere('service_period_end', '>', w.oldEndDate)
      .update({ lifecycle_state: 'billed', invoice_id: invoicedId, invoice_linked_at: new Date().toISOString() });
    expect(straddlingUpdated).toBe(1);
    const straddling = (await livePeriods(w)).find((p) => p.invoiceId === invoicedId)!;
    expect(straddling).toMatchObject({ start: NEXT_PERIOD_START, end: NEXT_PERIOD_END });
    // The old end really is inside it, which is what makes the tail days interesting.
    expect(straddling.start < w.oldEndDate && w.oldEndDate < straddling.end).toBe(true);

    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId })
      .update({ end_date: w.newTermEnd });
    await db.transaction((trx) => syncRecurringServicePeriodsForContract(trx, {
      tenant, contractId: w.contractId, sourceRunPrefix: 'auto_renewal_extension',
    }));

    expect(w.newTermStart).toBe('2027-01-16');
    expect(w.newTermEnd).toBe('2028-01-15');

    const periods = await livePeriods(w);
    // Every day of the straddling cycle — the tail past the old end included — is claimed by
    // exactly one live period, the invoiced one: billed once, never re-billed.
    for (const day of daysBetween(straddling.start, straddling.end)) {
      const covering = periods.filter((p) => p.start <= day && day < p.end);
      expect(covering, `day ${day} is claimed by exactly one live service period`).toHaveLength(1);
      expect(covering[0].invoiceId).toBe(invoicedId);
    }
    // And the new term continues from the billed boundary with no gap and no overlap.
    const afterBoundary = periods
      .filter((p) => p.start >= straddling.end)
      .sort((a, b) => a.start.localeCompare(b.start));
    expect(afterBoundary[0]?.start).toBe(straddling.end);
    for (let index = 1; index < afterBoundary.length; index += 1) {
      expect(afterBoundary[index].start).toBe(afterBoundary[index - 1].end);
    }
  });
});
