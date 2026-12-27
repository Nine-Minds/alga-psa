import { beforeEach, describe, expect, it, vi } from 'vitest';
import { materializeRenewalServicePeriodRemainders, truncateRenewalServicePeriodRemainders } from '../src/services/renewalServicePeriodRemainder';

const state = vi.hoisted(() => ({ tables: {} as Record<string, any[]> }));
vi.mock('@alga-psa/shared/billingClients/billingMutationLock', () => ({ lockTenantBilling: vi.fn() }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: (_trx: unknown, tenant: string) => ({ table: (name: string) => new Query(name).where({ tenant }) }),
}));

// Evaluate the writer's predicates, including tenant and any-status idempotency checks.
class Query {
  tests: Array<{ or: boolean; test: (row: any) => boolean }> = [];
  constructor(readonly name: string) {}
  add(or: boolean, test: (row: any) => boolean) { this.tests.push({ or, test }); return this; }
  matches(row: any) {
    return this.tests.reduce((result, clause, index) => index === 0 ? clause.test(row)
      : clause.or ? result || clause.test(row) : result && clause.test(row), true);
  }
  where(a: any, op?: any, value?: any): Query {
    if (typeof a === 'function') { const q = new Query(this.name); a(q); return this.add(false, r => q.matches(r)); }
    if (typeof a === 'object') return this.add(false, r => Object.entries(a).every(([k, v]) => r[k] === v));
    return this.add(false, r => value === undefined ? r[a] === op
      : op === '<' ? r[a] < value : op === '>' ? r[a] > value : r[a] === value);
  }
  andWhere(...args: any[]) { return this.where(args[0], args[1], args[2]); }
  whereIn(k: string, values: any[]) { return this.add(false, r => values.includes(r[k])); }
  whereNotIn(k: string, values: any[]) { return this.add(false, r => !values.includes(r[k])); }
  whereNull(k: string) { return this.add(false, r => r[k] == null); }
  orWhereNotNull(k: string) { return this.add(true, r => r[k] != null); }
  select() { return this; }
  rows() { return (state.tables[this.name] ?? []).filter(r => this.matches(r)); }
  async first() { return this.rows()[0]; }
  async pluck(key: string) { return this.rows().map(r => r[key]); }
  async insert(row: any) { state.tables[this.name].push(row); }
  async update(patch: any) { this.rows().forEach(r => Object.assign(r, patch)); }
  then(resolve: any, reject: any) { return Promise.resolve(this.rows()).then(resolve, reject); }
}
const params = { tenant: 'tenant', contractId: 'contract', termStart: '2027-01-16', newEnd: '2028-01-15' };
const trx = {} as any;
const periods = () => state.tables.recurring_service_periods;
const tails = () => periods().filter(r => r.source_rule_version === 'renewal_unbilled_remainder_v1');

beforeEach(() => {
  state.tables = {
    contract_lines: [{ tenant: 'tenant', contract_id: 'contract', contract_line_id: 'line', end_date: null, enable_proration: true }],
    recurring_service_periods: [{
      tenant: 'tenant', record_id: 'billed', obligation_id: 'line', schedule_key: 'schedule', period_key: 'january',
      cadence_owner: 'client', charge_family: 'fixed', due_position: 'advance', lifecycle_state: 'billed',
      provenance_kind: 'generated', service_period_start: '2027-01-01', service_period_end: '2027-02-01',
      activity_window_start: '2027-01-01', activity_window_end: '2027-01-16', invoice_id: 'invoice',
    }],
  };
});

describe('newly renewed advance-invoice remainder', () => {
  it.each(['client', 'contract'])('preserves the %s-cadence invoice and claims only the uncharged future tail once', async cadence => {
    periods()[0].cadence_owner = cadence;
    const before = structuredClone(periods()[0]);
    await materializeRenewalServicePeriodRemainders(trx, params);
    await materializeRenewalServicePeriodRemainders(trx, params);
    expect(periods()[0]).toEqual(before);
    expect(tails()).toHaveLength(1);
    expect(tails()[0]).toMatchObject({
      cadence_owner: cadence, service_period_start: '2027-01-16', service_period_end: '2027-02-01',
      invoice_window_start: '2027-01-16', invoice_window_end: '2027-02-01',
      timing_metadata: { renewal_proration_start: '2027-01-01', renewal_proration_end: '2027-02-01' },
    });
    for (let day = 1; day <= 31; day++) {
      const date = `2027-01-${String(day).padStart(2, '0')}`;
      expect(periods().filter(p => p.activity_window_start <= date && date < p.activity_window_end)).toHaveLength(1);
    }
  });
  it('does not charge a second full fee when proration is disabled', async () => {
    state.tables.contract_lines[0].enable_proration = false;
    await materializeRenewalServicePeriodRemainders(trx, params);
    expect(tails()).toHaveLength(0);
  });
  it('does not reclaim days already charged or another tenant’s periods', async () => {
    periods()[0].activity_window_end = '2027-02-01';
    periods().push({ ...periods()[0], tenant: 'other', activity_window_end: '2027-01-16' });
    await materializeRenewalServicePeriodRemainders(trx, params);
    expect(tails()).toHaveLength(0);
  });
  it('caps the tail at a short new term or authored line end', async () => {
    await materializeRenewalServicePeriodRemainders(trx, { ...params, newEnd: '2027-01-17' });
    expect(tails()[0].activity_window_end).toBe('2027-01-18');
  });
  it('supersedes an unbilled tail when the successor takes over, preserving billed history', async () => {
    await materializeRenewalServicePeriodRemainders(trx, params);
    await truncateRenewalServicePeriodRemainders(trx, 'tenant', 'contract', '2027-01-16');
    expect(tails()[0].lifecycle_state).toBe('superseded');
    expect(periods()[0].lifecycle_state).toBe('billed');
  });
});
