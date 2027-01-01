/**
 * Merging a client can change the cycle its contract lines bill on: a moved
 * profile stops being the default, and what inherited the old client's cycle
 * inherits the new one's. The rate is per period, so the merge has to state it
 * beforehand and leave the lines in the state a cycle change leaves them in.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';

import {
  executeClientMerge,
  previewClientMerge,
  type ClientMergeInput,
} from '@alga-psa/clients/lib/clientMergeEngine';
import {
  countClientCadenceFrequencyMismatches,
  listClientCadenceFrequencyMismatches,
} from '@alga-psa/shared/billingClients/clientCadenceLineFrequency';
import { replenishClientCadenceServicePeriods } from '@alga-psa/shared/billingClients/clientCadenceScheduleRegeneration';
import { getClientBillingCycleAnchor } from '@alga-psa/shared/billingClients/billingSchedule';

import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createContractLineFixture, type ContractLineFixture } from '../../../../test-utils/contractLineFixtures';
import {
  assignContractLineToProfile,
  createBillingProfile,
  ensureDefaultBillingProfile,
  seedBillingCycle,
} from '../../../../test-utils/billingProfileTestHelpers';

const TIMEOUT = 240_000;
let db: Knex;
let fixture: ContractLineFixture;
let sourceClientId: string;
let targetClientId: string;
let contractId: string;
let clientContractId: string;
let sourceDefaultId: string;

const table = (name: string) => fixture.table(name) as Knex.QueryBuilder<any, any>;
const day = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);

const setClient = (clientId: string, billing_cycle: string) =>
  table('clients').where({ client_id: clientId }).update({ billing_cycle });
const setProfile = (billingProfileId: string, settings: Record<string, unknown>) =>
  table('client_billing_profiles').where({ billing_profile_id: billingProfileId }).update(settings);
const fixedLine = (overrides: Record<string, unknown> = {}) =>
  fixture.line(contractId, { billing_timing: 'advance', custom_rate: 90_000, billing_frequency: 'quarterly', ...overrides });
const lineRow = (lineId: string) =>
  table('contract_lines').where({ contract_line_id: lineId }).first('billing_frequency', 'custom_rate');

async function replenish(clientId: string) {
  await db.transaction(async (trx) => {
    const { billingCycle, anchor } = await getClientBillingCycleAnchor(trx, fixture.tenant, clientId);
    await replenishClientCadenceServicePeriods(trx, { tenant: fixture.tenant, clientId, billingCycle, anchor });
  });
}

async function periods(lineId: string, count = 3): Promise<string[]> {
  const rows = await table('recurring_service_periods')
    .where({ obligation_id: lineId })
    .whereNotIn('lifecycle_state', ['archived', 'superseded'])
    .orderBy('service_period_start')
    .limit(count)
    .select(db.raw('service_period_start::text as start'), db.raw('service_period_end::text as "end"'));
  return rows.map((row: any) => `${day(row.start)}/${day(row.end)}`);
}

const preview = () => db.transaction((trx) =>
  previewClientMerge(trx, fixture.tenant, { sourceClientId, targetClientId }));
const merge = (input: Partial<ClientMergeInput> = {}) => db.transaction((trx) =>
  executeClientMerge(trx, fixture.tenant, null, { sourceClientId, targetClientId, ...input }));

beforeAll(async () => {
  db = await createTestDbConnection();
}, TIMEOUT);

afterAll(async () => {
  await db?.destroy();
});

beforeEach(async () => {
  fixture = await createContractLineFixture(db);
  const context = { db, tenantId: fixture.tenant };
  sourceClientId = await fixture.client();
  targetClientId = await fixture.client();
  ({ contractId, clientContractId } = await fixture.contract(sourceClientId));
  sourceDefaultId = await ensureDefaultBillingProfile(context, sourceClientId);
  await ensureDefaultBillingProfile(context, targetClientId);
}, TIMEOUT);

describe('the billing cycle of contract lines across a client merge', () => {
  it('rebuilds and relabels the lines of a default profile whose cycle stops applying', async () => {
    await setProfile(sourceDefaultId, { billing_cycle: 'quarterly' });
    const lineId = await fixedLine();
    const mismatchId = await fixedLine({ billing_frequency: 'annually' });
    await replenish(sourceClientId);
    expect(await periods(lineId, 2)).toEqual(['2026-01-01/2026-04-01', '2026-04-01/2026-07-01']);

    expect((await preview()).billingCycleChanges).toEqual([{
      linesAffected: 2, clientCadenceLineCount: 2, shortFirstPeriod: null,
      previousBillingCycle: 'quarterly', billingCycle: 'monthly',
    }]);
    // The dry run wrote nothing.
    expect(await periods(lineId, 1)).toEqual(['2026-01-01/2026-04-01']);

    await merge();
    const merged = ['2026-01-01/2026-02-01', '2026-02-01/2026-03-01', '2026-03-01/2026-04-01'];
    expect(await periods(lineId)).toEqual(merged);
    expect(await lineRow(lineId)).toMatchObject({ billing_frequency: 'monthly', custom_rate: '90000.00' });
    // A frequency that disagreed before is evidence, so it stays and stays listed.
    expect(await lineRow(mismatchId)).toMatchObject({ billing_frequency: 'annually' });
    expect((await listClientCadenceFrequencyMismatches(db, { tenant: fixture.tenant }))
      .map((row) => [row.contract_line_id, row.billing_cycle])).toEqual([[mismatchId, 'monthly']]);

    await replenish(targetClientId);
    expect(await periods(lineId)).toEqual(merged);
  }, TIMEOUT);

  it('keeps the cycle of a separately billing profile, and its billing windows', async () => {
    await setProfile(sourceDefaultId, { billing_cycle: 'quarterly', bills_separately: true });
    const lineId = await fixedLine();
    await replenish(sourceClientId);
    await seedBillingCycle(db, fixture.tenant, {
      client_id: sourceClientId, billing_profile_id: sourceDefaultId, billing_cycle: 'quarterly',
      effective_date: '2026-01-01T00:00:00Z', period_start_date: '2026-01-01T00:00:00Z', period_end_date: '2026-04-01T00:00:00Z',
    } as any);

    expect((await preview()).billingCycleChanges).toEqual([]);
    await merge();
    await replenish(targetClientId);
    expect(await periods(lineId, 2)).toEqual(['2026-01-01/2026-04-01', '2026-04-01/2026-07-01']);
    expect(await lineRow(lineId)).toMatchObject({ billing_frequency: 'quarterly' });
    expect(await table('client_billing_cycles').where({ billing_profile_id: sourceDefaultId }).pluck('is_active')).toEqual([true]);
  }, TIMEOUT);

  it('retires the uninvoiced windows of a profile whose cycle stops applying', async () => {
    await setProfile(sourceDefaultId, { billing_cycle: 'quarterly' });
    await seedBillingCycle(db, fixture.tenant, {
      client_id: sourceClientId, billing_profile_id: sourceDefaultId, billing_cycle: 'quarterly',
      effective_date: '2026-01-01T00:00:00Z', period_start_date: '2026-01-01T00:00:00Z', period_end_date: '2026-04-01T00:00:00Z',
    } as any);
    await merge();
    expect(await table('client_billing_cycles').where({ billing_profile_id: sourceDefaultId })
      .select('client_id', 'is_active')).toEqual([{ client_id: targetClientId, is_active: false }]);
  }, TIMEOUT);

  it('follows the target when only the clients differ, keeps billed service and reports a short first period', async () => {
    await setClient(targetClientId, 'quarterly');
    const lineId = await fixedLine({ billing_frequency: 'monthly' });
    await replenish(sourceClientId);
    await table('recurring_service_periods').where({ obligation_id: lineId, service_period_start: '2026-01-01' })
      .update({ lifecycle_state: 'billed' });

    expect((await preview()).billingCycleChanges).toMatchObject([{
      linesAffected: 1, previousBillingCycle: 'monthly', billingCycle: 'quarterly',
      shortFirstPeriod: { lineCount: 1, start: '2026-02-01', end: '2026-04-01' },
    }]);
    await merge();
    expect(await periods(lineId)).toEqual(['2026-01-01/2026-02-01', '2026-02-01/2026-04-01', '2026-04-01/2026-07-01']);
    expect(await lineRow(lineId)).toMatchObject({ billing_frequency: 'quarterly' });
  }, TIMEOUT);

  it('rebuilds a contract that is cut over from the cutover date', async () => {
    await setProfile(sourceDefaultId, { billing_cycle: 'quarterly' });
    const lineId = await fixedLine();
    await replenish(sourceClientId);
    await merge({ contractDecisions: [{ clientContractId, choice: 'cutover', cutoverDate: '2026-05-01' }] });
    expect(await periods(lineId, 2)).toEqual(['2026-05-01/2026-06-01', '2026-06-01/2026-07-01']);
    expect(await lineRow(lineId)).toMatchObject({ billing_frequency: 'monthly' });
  }, TIMEOUT);
});

describe('the list of wrongly labelled lines', () => {
  it('compares a line with its billing profile cycle, in the rows and in the count', async () => {
    await setProfile(sourceDefaultId, { billing_cycle: 'quarterly' });
    const site = await createBillingProfile({ db, tenantId: fixture.tenant }, sourceClientId, 'Monthly site');
    await setProfile(site, { bills_separately: true });
    const [monthly, annual, siteQuarterly] = [
      await fixedLine({ billing_frequency: 'monthly' }), await fixedLine({ billing_frequency: 'annually' }), await fixedLine(),
    ];
    await fixedLine();
    await assignContractLineToProfile({ db, tenantId: fixture.tenant }, siteQuarterly, site);

    const scope = { tenant: fixture.tenant };
    const rows = await listClientCadenceFrequencyMismatches(db, scope);
    expect(Object.fromEntries(rows.map((row) => [row.contract_line_id, row.billing_cycle])))
      .toEqual({ [monthly]: 'quarterly', [annual]: 'quarterly', [siteQuarterly]: 'monthly' });
    expect(await countClientCadenceFrequencyMismatches(db, scope)).toBe(3);
    expect(await listClientCadenceFrequencyMismatches(db, { ...scope, limit: 2, offset: 2 })).toHaveLength(1);
  }, TIMEOUT);
});
