import { describe, expect, it, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type { Knex } from 'knex';
import knexLib from 'knex';

import { applyClientCadenceChange } from '../../../shared/billingClients/applyClientCadenceChange';
import { listClientCadenceFrequencyMismatches } from '../../../shared/billingClients/clientCadenceLineFrequency';
import { getContractMonthlyFixedValuesByContract } from '../../../shared/billingClients/contractMonthlyValue';
import { previewClientCadenceScheduleChange, regenerateClientCadenceServicePeriodsForScheduleChange } from '../../../shared/billingClients/clientCadenceScheduleRegeneration';
import { normalizeAnchorSettingsForCycle } from '../../../shared/billingClients/billingCycleAnchors';
import { BillingEngine } from '../src/lib/billing/billingEngine';

/**
 * Guarded DB test (real schema) for the client-cadence billing-frequency rule
 * (contract billing frequency ignored when invoicing on the client schedule).
 * Enable with BILLING_FREQUENCY_CADENCE_DB_TESTS=1. Connection defaults match
 * the local dev stack; override with BILLING_FREQUENCY_CADENCE_DB_*. CI runs it
 * in the workspace-DB lane, which sets that prefix to the migrated application
 * database (scripts/run-workspace-db-tests.mjs) — the evidence gate there
 * requires every `.db.test.ts` file under packages to collect its tests, so the
 * gate prefix has to be one the runner knows.
 *
 * What it documents, on the reproduction fixture the card asks for (a quarterly
 * and an annual fixed line on a MONTHLY client, cadence_owner='client'):
 *  - what the ENGINE bills those lines per invoice window, across six windows
 *    (BillingEngine.previewFixedChargeAmountsForInvoiceWindow runs the exact
 *    persisted-recurring path generation uses)
 *  - that the monthly valuation now agrees with it (90000 == 90000), including
 *    for a legacy divergent row
 *  - that a client cycle change re-labels only the lines that agreed with the
 *    previous cycle, leaving legacy mismatches on the audit list
 */

const enabled = process.env.BILLING_FREQUENCY_CADENCE_DB_TESTS === '1';

const config = {
  host: process.env.BILLING_FREQUENCY_CADENCE_DB_HOST || '127.0.0.1',
  port: Number(process.env.BILLING_FREQUENCY_CADENCE_DB_PORT || 6472),
  user: process.env.BILLING_FREQUENCY_CADENCE_DB_USER || 'app_user',
  password: process.env.BILLING_FREQUENCY_CADENCE_DB_PASSWORD || '',
  database: process.env.BILLING_FREQUENCY_CADENCE_DB_NAME || 'server',
};

let db: Knex;
let tenant: string;
let runWithTenantCtxBase: <T>(t: string, fn: () => Promise<T>) => Promise<T>;

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<any>('@alga-psa/db');
  return { ...actual, createTenantKnex: vi.fn(async () => ({ knex: db })) };
});

const QUARTERLY_LINE_CENTS = 90000;
const ANNUAL_LINE_CENTS = 1200000;

interface Fixture {
  clientId: string;
  contractId: string;
  clientContractId: string;
  serviceTypeId: string;
  serviceId: string;
  quarterlyLineId: string;
  annualLineId: string;
  monthlyLineId: string;
}

/** The assignment starts well before today so the materializer has a live line. */
const ASSIGNMENT_START = new Date(Date.now() - 400 * 86400000).toISOString().slice(0, 10);

describe.runIf(enabled)('client-cadence lines bill per client billing period', () => {
  let fixture: Fixture;

  beforeAll(async () => {
    ({ runWithTenant: runWithTenantCtxBase } = await import('@alga-psa/db') as any);
    db = knexLib({ client: 'pg', connection: config, pool: { min: 0, max: 3 } });
    tenant = uuidv4();
    await db('tenants').insert({
      tenant,
      client_name: 'Cadence Frequency Tenant',
      email: 'cadencefreq@test.local',
      billing_source: 'test',
    });
  });

  afterAll(async () => {
    await cleanupTenantRows();
    await db('tenants').where({ tenant }).delete();
    await db.destroy();
  });

  async function cleanupTenantRows() {
    for (const table of [
      'recurring_service_periods',
      // The engine resolves (and creates) a default billing profile when it
      // prices a window; it holds clients and contracts down.
      'client_billing_profiles',
      'contract_line_service_fixed_config',
      'contract_line_service_configuration',
      'contract_line_services',
      'contract_lines',
      'client_contracts',
      'contracts',
      'service_catalog',
      'service_types',
      'client_billing_settings',
      'client_billing_cycles',
      'clients',
    ]) {
      await db(table).where({ tenant }).delete().catch(() => undefined);
    }
  }

  beforeEach(async () => {
    await cleanupTenantRows();
    const clientId = uuidv4();
    const contractId = uuidv4();
    fixture = {
      clientId,
      contractId,
      clientContractId: uuidv4(),
      serviceTypeId: uuidv4(),
      serviceId: uuidv4(),
      quarterlyLineId: uuidv4(),
      annualLineId: uuidv4(),
      monthlyLineId: uuidv4(),
    };

    // The reproduction: a MONTHLY client.
    await db('clients').insert({
      tenant,
      client_id: clientId,
      client_name: 'Cadence Frequency Client',
      billing_cycle: 'monthly',
    });
    await db('contracts').insert({
      tenant,
      contract_id: contractId,
      contract_name: 'Cadence Frequency Contract',
      owner_client_id: clientId,
      billing_frequency: 'monthly',
      currency_code: 'USD',
    });
    const line = (id: string, name: string, frequency: string, rate: number) => ({
      tenant,
      contract_line_id: id,
      contract_id: contractId,
      contract_line_name: name,
      contract_line_type: 'Fixed',
      billing_frequency: frequency,
      billing_timing: 'arrears',
      cadence_owner: 'client',
      custom_rate: rate,
      is_active: true,
    });
    await db('contract_lines').insert([
      // Legacy divergent rows: what the audit flags and what the engine bills
      // once per CLIENT (monthly) period at their full rate.
      line(fixture.quarterlyLineId, 'Quarterly line', 'quarterly', QUARTERLY_LINE_CENTS),
      line(fixture.annualLineId, 'Annual line', 'annually', ANNUAL_LINE_CENTS),
      // A line that agrees with the client's cycle.
      line(fixture.monthlyLineId, 'Monthly line', 'monthly', 50000),
    ]);

    // Everything the engine needs to price these lines and see them as live:
    // the assignment, one Fixed bundle member per line and its catalog service.
    await db('client_contracts').insert({
      tenant,
      client_contract_id: fixture.clientContractId,
      client_id: clientId,
      contract_id: contractId,
      start_date: ASSIGNMENT_START,
      is_active: true,
    });
    await db('service_types').insert({
      id: fixture.serviceTypeId, tenant, name: 'Cadence Frequency Type', is_active: true, order_number: 1,
    });
    await db('service_catalog').insert({
      tenant,
      service_id: fixture.serviceId,
      service_name: 'Managed Support',
      custom_service_type_id: fixture.serviceTypeId,
      billing_method: 'fixed',
      default_rate: 0,
      unit_of_measure: 'unit',
      item_kind: 'service',
      is_active: true,
      is_license: false,
    });
    for (const lineId of [fixture.quarterlyLineId, fixture.annualLineId, fixture.monthlyLineId]) {
      const configId = uuidv4();
      await db('contract_line_services').insert({
        tenant, contract_line_id: lineId, service_id: fixture.serviceId, quantity: 1,
      });
      await db('contract_line_service_configuration').insert({
        tenant, config_id: configId, contract_line_id: lineId, service_id: fixture.serviceId,
        configuration_type: 'Fixed', quantity: 1,
      });
      // A bundle member (not `unit`): the line's own rate is the bundle total,
      // which is what the per-client-period charge comes to.
      await db('contract_line_service_fixed_config').insert({
        tenant, config_id: configId, base_rate: null, pricing_basis: 'bundle',
      });
    }
  });

  /** Materializes the client-cadence service periods the engine reads. */
  async function materializeClientCadencePeriods(billingCycle: 'monthly' | 'quarterly' = 'monthly') {
    await runWithTenantCtxBase(tenant, async () => {
      await db.transaction(async (trx) => {
        await regenerateClientCadenceServicePeriodsForScheduleChange(trx as Knex.Transaction, {
          tenant,
          clientId: fixture.clientId,
          billingCycle,
          anchor: { dayOfMonth: 1, monthOfYear: null, dayOfWeek: null, referenceDate: null } as any,
        });
      });
    });
  }

  it('projects mixed cadence fees and rollover through the read-only regeneration preview', async () => {
    const trx = await db.transaction();
    try {
      const { clientId, contractId, quarterlyLineId, annualLineId, monthlyLineId, serviceId } = fixture;
      const blockLineId = uuidv4();
      const hourlyLineId = uuidv4();
      const fixedLine = (id: string) => trx('contract_lines').where({ tenant, contract_line_id: id });
      await trx('contracts').where({ tenant, contract_id: contractId }).update({ currency_code: 'EUR' });
      const now = new Date();
      const lineEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 15)).toISOString().slice(0, 10);
      await fixedLine(quarterlyLineId).update({
        custom_rate: 150000, billing_timing: 'advance', enable_proration: true, end_date: lineEnd,
      });
      await fixedLine(annualLineId).update({ cadence_owner: 'contract' });
      await fixedLine(monthlyLineId).update({ custom_rate: 0 });
      await trx('contract_lines').insert([blockLineId, hourlyLineId].map(id => ({
        tenant, contract_id: contractId, contract_line_id: id,
        contract_line_name: id === blockLineId ? 'Support block' : 'Consumption only',
        contract_line_type: 'Hourly', billing_frequency: 'monthly', billing_timing: 'arrears',
        cadence_owner: 'client', is_active: true,
      })));
      await trx('contract_line_prepaid_blocks').insert({
        tenant, contract_line_id: blockLineId, issue_mode: 'cadence', trigger_on_exhaustion: false,
        sold_as_service_id: serviceId, block_price: 150000, block_minutes: 600, rollover_periods: 2,
      });
      const params = { tenant, clientId, billingCycle: 'quarterly' as const, anchor: normalizeAnchorSettingsForCycle('quarterly', {}) };
      const engine = BillingEngine.forTransaction(trx, tenant);

      const preview = await runWithTenantCtxBase(tenant, () =>
        previewClientCadenceScheduleChange(trx, params, input => engine.projectClientCadenceLineValues(input)),
      );
      const lines = new Map(preview.lineValues.map(line => [line.lineId, line]));
      const quarterlyComparison = {
        current: { frequency: 'monthly', periodCents: 150000, monthlyCents: 150000 },
        proposed: { frequency: 'quarterly', periodCents: 150000, monthlyCents: 50000 },
        affected: true, currencyCode: 'EUR', requiresAcknowledgement: true,
      };
      expect(lines.get(quarterlyLineId)).toMatchObject(quarterlyComparison);
      expect(lines.get(blockLineId)).toMatchObject({
        ...quarterlyComparison, prepaidBlock: { blockMinutes: 600, rolloverPeriods: 2 },
      });
      expect(lines.get(annualLineId)).toMatchObject({
        cadenceOwner: 'contract', affected: false, requiresAcknowledgement: false,
        current: { frequency: 'annually', periodCents: ANNUAL_LINE_CENTS, monthlyCents: 100000 },
        proposed: { frequency: 'annually', periodCents: ANNUAL_LINE_CENTS, monthlyCents: 100000 },
      });
      expect(lines.get(monthlyLineId)).toMatchObject({
        current: { periodCents: 0, monthlyCents: 0 },
        proposed: { periodCents: 0, monthlyCents: 0 },
        requiresAcknowledgement: false,
      });
      expect(preview.requiresAcknowledgement).toBe(true);
      expect(lines.has(hourlyLineId)).toBe(false);
      expect(preview.linesAffected).toBe(4);
      expect(preview.affectedScheduleKeys).toHaveLength(5);
      expect(preview.unbilledPeriodsToRegenerate).toBeGreaterThan(0);
      const partial = lines.get(quarterlyLineId)?.transitions.find(period => period.end.slice(0, 10) === lineEnd);
      expect(partial?.periodCents).toBeGreaterThan(0);
      expect(partial?.periodCents).toBeLessThan(150000);
      expect(await trx('recurring_service_periods').where({ tenant })).toHaveLength(0);
      expect(await trx('client_billing_profiles').where({ tenant })).toHaveLength(0);
      expect(await trx('client_tax_settings').where({ tenant })).toHaveLength(0);

      await runWithTenantCtxBase(tenant, () => regenerateClientCadenceServicePeriodsForScheduleChange(trx, params));
      const persisted = await trx('recurring_service_periods').where({ tenant });
      expect(persisted).toHaveLength(preview.unbilledPeriodsToRegenerate);
      expect(persisted.every(row => row.cadence_owner === 'client')).toBe(true);
    } finally {
      await trx.rollback();
    }
  });

  it.each(['line', 'assignment'])('prices outstanding periods after the %s ends', async (endedBy) => {
    const trx = await db.transaction();
    try {
      const { clientId, clientContractId, contractId, quarterlyLineId, annualLineId, monthlyLineId } = fixture;
      const now = new Date();
      const dateInMonth = (offset: number, day: number) =>
        new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, day)).toISOString().slice(0, 10);
      const coverageStart = dateInMonth(-1, 1);
      const endDate = dateInMonth(-1, 15);
      const coverageEnd = endedBy === 'line' ? endDate : dateInMonth(-1, 16);

      await trx('contract_lines').where({ tenant, contract_line_id: annualLineId }).update({ cadence_owner: 'contract' });
      await trx('contract_lines').where({ tenant, contract_line_id: monthlyLineId }).update({ custom_rate: 0 });
      await trx('contract_lines').where({ tenant, contract_line_id: quarterlyLineId }).update({
        start_date: coverageStart,
        end_date: endedBy === 'line' ? endDate : null,
        custom_rate: 0,
        billing_timing: 'advance',
        enable_proration: true,
      });
      if (endedBy === 'assignment') {
        await trx('client_contracts').where({ tenant, client_contract_id: clientContractId }).update({ end_date: endDate });
      }
      // The historical rate applies only during the affected coverage. A later
      // rate in the same quarter must not leak into its full-period comparison.
      await trx('contract_pricing_schedules').insert([
        { tenant, contract_id: contractId, contract_line_id: quarterlyLineId, effective_date: coverageStart, end_date: coverageEnd, custom_rate: 150000 },
        { tenant, contract_id: contractId, contract_line_id: quarterlyLineId, effective_date: dateInMonth(0, 1), custom_rate: 240000 },
      ]);

      const params = { tenant, clientId, billingCycle: 'quarterly' as const, anchor: normalizeAnchorSettingsForCycle('quarterly', {}) };
      await runWithTenantCtxBase(tenant, () => regenerateClientCadenceServicePeriodsForScheduleChange(trx, {
        ...params,
        billingCycle: 'monthly',
        anchor: normalizeAnchorSettingsForCycle('monthly', {}),
      }));
      const readPeriods = () => trx('recurring_service_periods').where({ tenant }).orderBy('record_id');
      const savedPeriods = await readPeriods();
      expect(savedPeriods.some(period => period.obligation_id === quarterlyLineId && period.invoice_id === null)).toBe(true);

      const engine = BillingEngine.forTransaction(trx, tenant);
      const preview = await runWithTenantCtxBase(tenant, () =>
        previewClientCadenceScheduleChange(trx, params, input => engine.projectClientCadenceLineValues(input)),
      );

      expect(preview.affectedScheduleKeys.some(key => key.includes(quarterlyLineId))).toBe(true);
      expect(preview.unbilledPeriodsToRegenerate).toBeGreaterThan(0);
      expect(preview.requiresAcknowledgement).toBe(true);
      const consequentialLines = preview.lineValues.filter(line => line.requiresAcknowledgement);
      expect(consequentialLines).toHaveLength(1);
      expect(consequentialLines[0]).toMatchObject({
        lineId: quarterlyLineId,
        current: { frequency: 'monthly', periodCents: 150000, monthlyCents: 150000 },
        proposed: { frequency: 'quarterly', periodCents: 150000, monthlyCents: 50000 },
      });
      const partial = consequentialLines[0].transitions.find(period => period.end.slice(0, 10) === coverageEnd);
      expect(partial?.periodCents).toBeGreaterThan(0);
      expect(partial?.periodCents).toBeLessThan(150000);
      if (endedBy === 'assignment') {
        expect(preview.lineValues.some(line => line.lineId === annualLineId)).toBe(false);
      }
      expect(await readPeriods()).toEqual(savedPeriods);
    } finally {
      await trx.rollback();
    }
  });

  it.each([
    { phase: 'future', asOf: '2026-12-28', endOn: 'line', current: 'monthly', proposed: 'quarterly' },
    { phase: 'active', asOf: '2027-01-07', endOn: 'assignment', current: 'quarterly', proposed: 'monthly' },
  ] as const)('bounds the full-period rate by the $phase $endOn coverage', async ({ asOf, endOn, current, proposed }) => {
    const trx = await db.transaction();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${asOf}T12:00:00Z`));
    try {
      const { clientId, clientContractId, contractId, quarterlyLineId, annualLineId, monthlyLineId } = fixture;
      await trx('clients').where({ tenant, client_id: clientId }).update({ billing_cycle: current });
      await trx('client_contracts').where({ tenant, client_contract_id: clientContractId }).update({
        start_date: endOn === 'assignment' ? '2027-01-01' : '2026-12-01',
        end_date: endOn === 'assignment' ? '2027-01-14' : null,
      });
      await trx('contract_lines').where({ tenant, contract_line_id: annualLineId }).update({ cadence_owner: 'contract' });
      await trx('contract_lines').where({ tenant, contract_line_id: monthlyLineId }).update({ custom_rate: 0 });
      await trx('contract_lines').where({ tenant, contract_line_id: quarterlyLineId }).update({
        start_date: endOn === 'line' ? '2027-01-01' : null,
        end_date: endOn === 'line' ? '2027-01-15' : null,
        billing_timing: 'advance',
        enable_proration: true,
      });
      await trx('contract_pricing_schedules').insert([
        { tenant, contract_id: contractId, contract_line_id: quarterlyLineId, effective_date: '2027-01-01', end_date: '2027-01-15', custom_rate: 150000 },
        { tenant, contract_id: contractId, contract_line_id: quarterlyLineId, effective_date: '2027-02-01', custom_rate: 240000 },
      ]);

      const params = { tenant, clientId, billingCycle: proposed, anchor: normalizeAnchorSettingsForCycle(proposed, {}) };
      const engine = BillingEngine.forTransaction(trx, tenant);
      const preview = await runWithTenantCtxBase(tenant, () =>
        previewClientCadenceScheduleChange(trx, params, input => engine.projectClientCadenceLineValues(input)),
      );
      const line = preview.lineValues.find(line => line.lineId === quarterlyLineId);
      const expected = {
        monthly: { frequency: 'monthly', periodCents: 150000, monthlyCents: 150000 },
        quarterly: { frequency: 'quarterly', periodCents: 150000, monthlyCents: 50000 },
      };
      expect(line).toMatchObject({
        current: expected[current],
        proposed: expected[proposed],
        requiresAcknowledgement: true,
      });
      const partial = line?.transitions.find(period => period.end.slice(0, 10) === '2027-01-15');
      expect(partial?.periodCents).toBe(Math.round(150000 * 14 / (proposed === 'quarterly' ? 90 : 31)));
    } finally {
      vi.useRealTimers();
      await trx.rollback();
    }
  });

  async function withDecemberPreview(test: (
    trx: Knex.Transaction,
    previewQuarterly: () => ReturnType<typeof previewClientCadenceScheduleChange>,
  ) => Promise<void>) {
    const trx = await db.transaction();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-28T12:00:00Z'));
    try {
      const { clientId, clientContractId, contractId } = fixture;
      await trx('client_contracts').where({ tenant, client_contract_id: clientContractId })
        .update({ start_date: '2026-12-01' });
      await trx('contracts').where({ tenant, contract_id: contractId }).update({ currency_code: 'EUR' });
      const params = { tenant, clientId, billingCycle: 'quarterly' as const, anchor: normalizeAnchorSettingsForCycle('quarterly', {}) };
      const engine = BillingEngine.forTransaction(trx, tenant);
      await runWithTenantCtxBase(tenant, () => test(trx, () =>
        previewClientCadenceScheduleChange(trx, params, input => engine.projectClientCadenceLineValues(input)),
      ));
    } finally {
      vi.useRealTimers();
      await trx.rollback();
    }
  }

  async function billThrough(trx: Knex.Transaction, lineId: string, end: string) {
    await regenerateClientCadenceServicePeriodsForScheduleChange(trx, {
      tenant,
      clientId: fixture.clientId,
      billingCycle: 'monthly',
      anchor: normalizeAnchorSettingsForCycle('monthly', {}),
    });
    const billed = await trx('recurring_service_periods')
      .where({ tenant, obligation_id: lineId, service_period_end: end })
      .whereNotIn('lifecycle_state', ['archived', 'superseded'])
      .update({ lifecycle_state: 'billed' });
    expect(billed).toBe(1);
  }

  it('prices the first unbilled coverage independently for each contract', () =>
    withDecemberPreview(async (trx, previewQuarterly) => {
      const { clientId, contractId, quarterlyLineId, annualLineId, monthlyLineId } = fixture;
      await trx('contract_lines').where({ tenant, contract_line_id: quarterlyLineId }).update({ custom_rate: 0 });
      await trx('contract_lines').where({ tenant, contract_line_id: annualLineId }).update({ cadence_owner: 'contract' });
      await trx('contract_pricing_schedules').insert({
        tenant, contract_id: contractId, contract_line_id: quarterlyLineId,
        effective_date: '2027-01-01', end_date: '2027-02-01', custom_rate: 150000,
      });
      await billThrough(trx, quarterlyLineId, '2027-01-01');
      const expected = {
        lineId: quarterlyLineId, currencyCode: 'EUR', affected: true, requiresAcknowledgement: true,
        current: { frequency: 'monthly', periodCents: 150000, monthlyCents: 150000 },
        proposed: { frequency: 'quarterly', periodCents: 150000, monthlyCents: 50000 },
      };

      await trx('contract_lines').where({ tenant, contract_line_id: monthlyLineId }).update({ custom_rate: 0 });
      const firstPreview = await previewQuarterly();
      expect(firstPreview.lineValues.find(line => line.lineId === quarterlyLineId)).toMatchObject(expected);
      expect(firstPreview.requiresAcknowledgement).toBe(true);

      const secondContractId = uuidv4();
      await trx('contracts').insert({
        tenant, contract_id: secondContractId, contract_name: 'Second contract',
        owner_client_id: clientId, billing_frequency: 'monthly', currency_code: 'EUR',
      });
      await trx('client_contracts').insert({
        tenant, client_contract_id: uuidv4(), client_id: clientId, contract_id: secondContractId,
        start_date: '2027-01-01', is_active: true,
      });
      await trx('contract_lines').where({ tenant, contract_line_id: monthlyLineId })
        .update({ contract_id: secondContractId, custom_rate: 0 });
      await trx('contract_pricing_schedules').insert({
        tenant, contract_id: secondContractId, contract_line_id: monthlyLineId,
        effective_date: '2027-04-01', custom_rate: 90000,
      });
      await billThrough(trx, monthlyLineId, '2027-04-01');

      const preview = await previewQuarterly();
      expect(preview.lineValues.find(line => line.lineId === quarterlyLineId)).toMatchObject(expected);
      expect(preview.lineValues.find(line => line.lineId === monthlyLineId)).toMatchObject({
        current: { frequency: 'monthly', periodCents: 90000, monthlyCents: 90000 },
        proposed: { frequency: 'quarterly', periodCents: 90000, monthlyCents: 30000 },
      });
      expect(preview.requiresAcknowledgement).toBe(true);
    }));

  it('excludes a line ending at its billed-through boundary and still prices coverage beyond it', () =>
    withDecemberPreview(async (trx, previewQuarterly) => {
      const { quarterlyLineId, annualLineId, monthlyLineId } = fixture;
      const fixedLine = (id: string) => trx('contract_lines').where({ tenant, contract_line_id: id });
      await fixedLine(annualLineId).update({ cadence_owner: 'contract' });
      await fixedLine(quarterlyLineId).update({ end_date: '2027-01-01' });
      await fixedLine(monthlyLineId).update({ is_active: false });
      await billThrough(trx, quarterlyLineId, '2027-01-01');

      const fullyBilled = await previewQuarterly();
      expect(fullyBilled.linesAffected).toBe(0);
      expect(fullyBilled.unbilledPeriodsToRegenerate).toBe(0);
      expect(fullyBilled.lineValues.some(line => line.lineId === quarterlyLineId)).toBe(false);
      expect(fullyBilled.requiresAcknowledgement).toBe(false);

      await fixedLine(monthlyLineId).update({ is_active: true, end_date: '2027-02-01' });
      const withRemainingCoverage = await previewQuarterly();
      expect(withRemainingCoverage.linesAffected).toBe(1);
      expect(withRemainingCoverage.lineValues.filter(line => line.affected)).toMatchObject([{
        lineId: monthlyLineId,
        current: { periodCents: 50000, monthlyCents: 50000 },
        proposed: { periodCents: 50000, monthlyCents: 16667 },
        requiresAcknowledgement: true,
      }]);
      expect(withRemainingCoverage.requiresAcknowledgement).toBe(true);
    }));

  /**
   * The monthly line follows the client; a second $500.00 line sits on a billing
   * profile that invoices separately on its own quarterly cycle.
   */
  async function addQuarterlyProfileLine(trx: Knex.Transaction) {
    const { clientId, quarterlyLineId, annualLineId, monthlyLineId } = fixture;
    const profileId = uuidv4();
    await trx('client_billing_profiles').insert([
      { tenant, billing_profile_id: uuidv4(), client_id: clientId, name: 'Main', is_default: true },
      {
        tenant, billing_profile_id: profileId, client_id: clientId, name: 'North',
        is_default: false, bills_separately: true, billing_cycle: 'quarterly',
      },
    ]);
    await trx('contract_lines').where({ tenant }).whereIn('contract_line_id', [quarterlyLineId, annualLineId])
      .update({ is_active: false });
    // The existing quarterly-named line is reused as the profile's line.
    await trx('contract_lines').where({ tenant, contract_line_id: quarterlyLineId })
      .update({ is_active: true, custom_rate: 50000, billing_profile_id: profileId });
    return { clientLineId: monthlyLineId, profileLineId: quarterlyLineId };
  }

  const QUARTERLY_VALUE = { frequency: 'quarterly', periodCents: 50000, monthlyCents: 16667 };

  it('values a line on its billing profile cycle, not the client cycle, when the client cycle changes', () =>
    withDecemberPreview(async (trx, previewQuarterly) => {
      await trx('client_contracts').where({ tenant, client_contract_id: fixture.clientContractId })
        .update({ start_date: '2027-01-01' });
      const { clientLineId, profileLineId } = await addQuarterlyProfileLine(trx);

      const preview = await previewQuarterly();

      expect(preview.lineValues.find(line => line.lineId === clientLineId)).toMatchObject({
        affected: true, requiresAcknowledgement: true,
        current: { frequency: 'monthly', periodCents: 50000, monthlyCents: 50000 },
        proposed: QUARTERLY_VALUE,
      });
      const profileLine = preview.lineValues.find(line => line.lineId === profileLineId);
      expect(profileLine).toBeDefined();
      expect(profileLine).toMatchObject({
        affected: false, requiresAcknowledgement: false,
        current: QUARTERLY_VALUE, proposed: QUARTERLY_VALUE, transitions: [],
      });
    }));

  it('moves a profile line with the client anchor while keeping its own cycle', () =>
    withDecemberPreview(async (trx) => {
      const { clientId, clientContractId } = fixture;
      await trx('client_contracts').where({ tenant, client_contract_id: clientContractId })
        .update({ start_date: '2027-01-01' });
      const { profileLineId } = await addQuarterlyProfileLine(trx);
      await trx('contract_lines').where({ tenant, contract_line_id: fixture.monthlyLineId })
        .update({ is_active: false });

      const engine = BillingEngine.forTransaction(trx, tenant);
      const preview = await previewClientCadenceScheduleChange(trx, {
        tenant, clientId, billingCycle: 'monthly',
        anchor: normalizeAnchorSettingsForCycle('monthly', { dayOfMonth: 10 }),
      }, input => engine.projectClientCadenceLineValues(input));

      const profileLine = preview.lineValues.find(line => line.lineId === profileLineId);
      expect(profileLine).toBeDefined();
      expect(profileLine).toMatchObject({
        affected: true, requiresAcknowledgement: false,
        current: QUARTERLY_VALUE, proposed: QUARTERLY_VALUE,
      });
      // The quarter now turns on the 10th, which cuts the first period short.
      // The full quarters that follow are not reported as partial.
      expect(profileLine?.transitions.map(({ start, end }) => [start.slice(0, 10), end.slice(0, 10)]))
        .toEqual([['2027-01-01', '2027-01-10']]);
      expect(preview.requiresAcknowledgement).toBe(false);
    }));

  it('values a quarterly line on a monthly client at what it actually bills each month', async () => {
    const values = await getContractMonthlyFixedValuesByContract(db, tenant, [fixture.contractId]);
    const contractValue = values.get(fixture.contractId)!;

    // The rate is per CLIENT billing period: a 900.00 "quarterly" line bills
    // 900.00 every month, and the valuation now says the same (not 300.00).
    expect(contractValue.linePeriodCentsByLine.get(fixture.quarterlyLineId)).toBe(QUARTERLY_LINE_CENTS);
    expect(contractValue.linePeriodCentsByLine.get(fixture.annualLineId)).toBe(ANNUAL_LINE_CENTS);
    expect(contractValue.monthlyValueCents).toBe(QUARTERLY_LINE_CENTS + ANNUAL_LINE_CENTS + 50000);
  });

  /**
   * The reproduction, through the engine: six consecutive invoice windows of a
   * monthly client, with a quarterly and an annual fixed line on the client's
   * schedule. Each window charges the line's FULL rate, because the engine
   * derives the service periods from the client's billing cycle and never reads
   * `contract_lines.billing_frequency`.
   */
  it('bills the quarterly and annual lines in full in every monthly window', async () => {
    await materializeClientCadencePeriods();

    const windows = (await db('recurring_service_periods')
      .where({ tenant, obligation_id: fixture.quarterlyLineId })
      .orderBy('invoice_window_start', 'asc')
      .select('invoice_window_start', 'invoice_window_end')) as Array<{
        invoice_window_start: Date | string;
        invoice_window_end: Date | string;
      }>;
    const iso = (value: Date | string) =>
      (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);
    // A monthly client: one invoice window per month, six of them inside the
    // generation horizon.
    expect(windows.length).toBeGreaterThanOrEqual(6);

    const engine = BillingEngine.forTransaction(db as any, tenant);
    const quarterlyPerWindow: number[] = [];
    const annualPerWindow: number[] = [];
    for (const window of windows.slice(0, 6)) {
      const amounts = await engine.previewFixedChargeAmountsForInvoiceWindow(
        fixture.clientId,
        iso(window.invoice_window_start),
        iso(window.invoice_window_end),
      );
      quarterlyPerWindow.push(amounts.get(fixture.quarterlyLineId)!);
      annualPerWindow.push(amounts.get(fixture.annualLineId)!);
    }

    expect(quarterlyPerWindow).toEqual(Array(6).fill(QUARTERLY_LINE_CENTS));
    expect(annualPerWindow).toEqual(Array(6).fill(ANNUAL_LINE_CENTS));
    // Six months of a "quarterly" 900.00 line comes to 5,400.00, not 1,800.00.
    expect(quarterlyPerWindow.reduce((sum, cents) => sum + cents, 0)).toBe(QUARTERLY_LINE_CENTS * 6);
  });

  it('values the line at exactly what the engine charges in one window', async () => {
    await materializeClientCadencePeriods();

    const windows = (await db('recurring_service_periods')
      .where({ tenant, obligation_id: fixture.quarterlyLineId })
      .orderBy('invoice_window_start', 'asc')
      .select('invoice_window_start', 'invoice_window_end')) as Array<{
        invoice_window_start: Date | string;
        invoice_window_end: Date | string;
      }>;
    const iso = (value: Date | string) =>
      (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);
    const engine = BillingEngine.forTransaction(db as any, tenant);
    const engineAmounts = await engine.previewFixedChargeAmountsForInvoiceWindow(
      fixture.clientId,
      iso(windows[0].invoice_window_start),
      iso(windows[0].invoice_window_end),
    );

    const values = await getContractMonthlyFixedValuesByContract(db, tenant, [fixture.contractId]);
    const contractValue = values.get(fixture.contractId)!;

    // The reports and the engine now say the same number for a legacy divergent
    // row: 90000 == 90000 (it used to be valued at 30000 a month).
    expect(contractValue.linePeriodCentsByLine.get(fixture.quarterlyLineId))
      .toBe(engineAmounts.get(fixture.quarterlyLineId));
    expect(contractValue.linePeriodCentsByLine.get(fixture.annualLineId))
      .toBe(engineAmounts.get(fixture.annualLineId));
    expect(contractValue.monthlyValueCents).toBe(
      engineAmounts.get(fixture.quarterlyLineId)!
      + engineAmounts.get(fixture.annualLineId)!
      + engineAmounts.get(fixture.monthlyLineId)!,
    );
  });

  it('lists the divergent lines and leaves them alone', async () => {
    const before = await db('contract_lines').where({ tenant }).orderBy('contract_line_id').select('*');
    const mismatches = await listClientCadenceFrequencyMismatches(db, { tenant, contractId: fixture.contractId });

    expect(mismatches.map((row) => row.contract_line_id).sort()).toEqual(
      [fixture.quarterlyLineId, fixture.annualLineId].sort(),
    );
    expect(mismatches.every((row) => row.billing_cycle === 'monthly')).toBe(true);
    const after = await db('contract_lines').where({ tenant }).orderBy('contract_line_id').select('*');
    expect(after).toEqual(before);
  });

  it('a cycle change re-labels the agreeing line and never the legacy mismatches', async () => {
    await runWithTenantCtxBase(tenant, async () => {
      await db.transaction(async (trx) => {
        await applyClientCadenceChange(trx as Knex.Transaction, tenant, {
          clientId: fixture.clientId,
          billingCycle: 'quarterly',
          anchor: { dayOfMonth: 1, monthOfYear: null, dayOfWeek: null, referenceDate: null },
        });
      });
    });

    const byId = new Map(
      (await db('contract_lines').where({ tenant }).select('contract_line_id', 'billing_frequency')).map(
        (row: any) => [row.contract_line_id, row.billing_frequency],
      ),
    );
    // The line that stated the OLD cycle follows the client to the new one.
    expect(byId.get(fixture.monthlyLineId)).toBe('quarterly');
    // The legacy mismatches keep their authored frequency: rewriting them would
    // erase the evidence while they keep billing the same amount.
    expect(byId.get(fixture.annualLineId)).toBe('annually');
    // (The quarterly line now happens to agree with the client; that is the
    // client moving, not this line being rewritten.)
    expect(byId.get(fixture.quarterlyLineId)).toBe('quarterly');

    const mismatches = await listClientCadenceFrequencyMismatches(db, { tenant, contractId: fixture.contractId });
    expect(mismatches.map((row) => row.contract_line_id)).toEqual([fixture.annualLineId]);
  });
});
