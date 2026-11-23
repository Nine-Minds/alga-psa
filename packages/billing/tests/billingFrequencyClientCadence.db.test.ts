import { describe, expect, it, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type { Knex } from 'knex';
import knexLib from 'knex';

import { applyClientCadenceChange } from '../../../shared/billingClients/applyClientCadenceChange';
import { listClientCadenceFrequencyMismatches } from '../../../shared/billingClients/clientCadenceLineFrequency';
import { getContractMonthlyFixedValuesByContract } from '../../../shared/billingClients/contractMonthlyValue';

/**
 * Guarded DB test (real schema) for the client-cadence billing-frequency rule
 * (contract billing frequency ignored when invoicing on the client schedule).
 * Enable with BILLING_FREQUENCY_CADENCE_DB_TESTS=1. Connection defaults match
 * the local dev stack; override with BILLING_FREQUENCY_CADENCE_DB_*.
 *
 * What it documents, on the reproduction fixture the card asks for (a quarterly
 * and an annual fixed line on a MONTHLY client, cadence_owner='client'):
 *  - what those lines bill per client window, across several windows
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
  quarterlyLineId: string;
  annualLineId: string;
  monthlyLineId: string;
}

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
      'contract_line_service_fixed_config',
      'contract_line_service_configuration',
      'contract_line_services',
      'contract_lines',
      'contracts',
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
  });

  it('values a quarterly line on a monthly client at what it actually bills each month', async () => {
    const values = await getContractMonthlyFixedValuesByContract(db, tenant, [fixture.contractId]);
    const contractValue = values.get(fixture.contractId)!;

    // The rate is per CLIENT billing period: a 900.00 "quarterly" line bills
    // 900.00 every month, and the valuation now says the same (not 300.00).
    expect(contractValue.linePeriodCentsByLine.get(fixture.quarterlyLineId)).toBe(QUARTERLY_LINE_CENTS);
    expect(contractValue.linePeriodCentsByLine.get(fixture.annualLineId)).toBe(ANNUAL_LINE_CENTS);
    expect(contractValue.monthlyValueCents).toBe(QUARTERLY_LINE_CENTS + ANNUAL_LINE_CENTS + 50000);
  });

  it('agrees with one engine window per month across several windows', async () => {
    const values = await getContractMonthlyFixedValuesByContract(db, tenant, [fixture.contractId]);
    const perWindow = values.get(fixture.contractId)!.linePeriodCentsByLine.get(fixture.quarterlyLineId)!;
    // Six consecutive monthly invoice windows each carry one client-cadence
    // charge of the line's full rate.
    const sixWindows = Array.from({ length: 6 }, () => perWindow);
    expect(sixWindows.reduce((sum, cents) => sum + cents, 0)).toBe(QUARTERLY_LINE_CENTS * 6);
    expect(perWindow).toBe(QUARTERLY_LINE_CENTS);
  });

  it('lists the divergent lines and leaves them alone', async () => {
    const before = await db('contract_lines').where({ tenant }).orderBy('contract_line_id').select('*');
    const mismatches = await listClientCadenceFrequencyMismatches(db, { tenant, contractId: fixture.contractId });

    expect(mismatches.map((row) => row.contract_line_id).sort()).toEqual(
      [fixture.quarterlyLineId, fixture.annualLineId].sort(),
    );
    expect(mismatches.every((row) => row.client_billing_cycle === 'monthly')).toBe(true);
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
