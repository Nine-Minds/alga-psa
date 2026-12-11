import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveNextUnbilledSeatBoundary, validateProspectivePricingBoundary } from '../src/lib/billing/seatRevisions';
import { dormantLineBoundaryFixture } from './helpers/dormantLineBoundaryFixture';

vi.mock('@alga-psa/db', () => ({ tenantDb: (trx: unknown) => trx }));

describe('next editable boundary without materialized line periods', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-06T12:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  const resolve = (fixture: ReturnType<typeof dormantLineBoundaryFixture>) =>
    resolveNextUnbilledSeatBoundary({ trx: fixture.trx, tenant: 'tenant-1', contractLineId: 'line-1' });
  const validate = (fixture: ReturnType<typeof dormantLineBoundaryFixture>, boundary: string) =>
    validateProspectivePricingBoundary(fixture.trx, 'tenant-1', 'line-1', boundary);
  const expectEditable = async (fixture: ReturnType<typeof dormantLineBoundaryFixture>, expected: string) => {
    expect(await resolve(fixture)).toBe(expected);
    expect(await validate(fixture, expected)).toBeNull();
  };

  it.each([
    ['weekly', '2026-10-08'], ['bi-weekly', '2026-10-08'],
    ['monthly', '2026-11-01'], ['quarterly', '2027-01-01'],
    ['semi-annually', '2027-01-01'], ['annually', '2027-01-01'],
  ])('allows a dormant line refreshed to %s to be edited', async (cycle, expected) => {
    await expectEditable(dormantLineBoundaryFixture(cycle), expected);
  });

  it.each(['client', null])('uses the client cycle for a legacy mismatch with cadence owner %s', async (cadenceOwner) => {
    const fixture = dormantLineBoundaryFixture('monthly', { storedFrequency: 'quarterly', cadenceOwner });
    await expectEditable(fixture, '2026-11-01');
    expect(fixture.line.billing_frequency).toBe('quarterly');
  });

  it.each([
    ['weekly', { billing_cycle_anchor_day_of_week: 5 }, '2026-10-09'],
    ['bi-weekly', { billing_cycle_anchor_reference_date: '2026-10-05T00:00:00Z' }, '2026-10-19'],
    ['semi-annually', { billing_cycle_anchor_day_of_month: 15, billing_cycle_anchor_month_of_year: 4 }, '2026-10-15'],
  ])('respects the configured %s client anchor', async (cycle, settings, expected) => {
    await expectEditable(dormantLineBoundaryFixture(cycle, { settings }), expected);
  });

  it('uses the active client window for rolling bi-weekly parity', async () => {
    const fixture = dormantLineBoundaryFixture('bi-weekly', { cycleStart: '2026-10-02' });
    await expectEditable(fixture, '2026-10-16');
    const cycleQuery = fixture.table.mock.results[fixture.table.mock.calls.findIndex(([name]) => name === 'client_billing_cycles')].value;
    expect(cycleQuery.where).toHaveBeenCalledWith('period_start_date', '<=', '2026-10-06T00:00:00Z');
  });

  it.each([
    { lineProfileId: null, contractProfileId: null, expected: '2026-10-16' },
    { lineProfileId: null, contractProfileId: 'separate', expected: '2026-10-16' },
    { lineProfileId: 'separate', contractProfileId: null, expected: '2026-10-16' },
    { lineProfileId: 'segment', contractProfileId: 'separate', expected: '2026-10-16' },
    { lineProfileId: 'inactive', contractProfileId: 'separate', expected: '2026-10-16' },
  ])('keeps canonical client boundaries for line $lineProfileId / assignment $contractProfileId', async (assignment) => {
    const fixture = dormantLineBoundaryFixture('bi-weekly', {
      ...assignment,
      profiles: [
        { billing_profile_id: 'default-profile', is_default: true, is_active: true },
        { billing_profile_id: 'separate', is_active: true, bills_separately: true, billing_cycle: 'weekly' },
        { billing_profile_id: 'segment', is_active: true, bills_separately: false },
        { billing_profile_id: 'inactive', is_active: false, bills_separately: true },
      ],
      cycleWindows: [
        { billing_profile_id: 'default-profile', period_start_date: '2026-10-02', period_end_date: '2026-10-16' },
        { billing_profile_id: 'separate', period_start_date: '2026-10-05', period_end_date: '2026-10-12' },
        // Future windows must not become the rolling anchor either.
        { billing_profile_id: 'default-profile', period_start_date: '2026-10-16', period_end_date: '2026-10-30' },
      ].map((window) => ({ ...window, client_id: 'client-1', is_active: true })),
    });
    await expectEditable(fixture, assignment.expected);
    expect(await validate(fixture, '2026-10-19')).toContain('canonical');
  });

  it.each([null, 'separate'])('uses the legacy client calendar regardless of invoice profile (%s)', async (lineProfileId) => {
    const fixture = dormantLineBoundaryFixture('bi-weekly', {
      lineProfileId,
      profiles: [
        { billing_profile_id: 'default-profile', is_default: true, is_active: true },
        { billing_profile_id: 'separate', is_active: true, bills_separately: true, billing_cycle: 'weekly' },
      ],
      cycleWindows: [{ billing_profile_id: null, period_start_date: '2026-10-02', client_id: 'client-1', is_active: true }],
    });
    await expectEditable(fixture, '2026-10-16');
  });

  it('reads the pre-profile calendar without provisioning a profile', async () => {
    const fixture = dormantLineBoundaryFixture('bi-weekly', {
      profiles: [],
      cycleWindows: [{ billing_profile_id: null, period_start_date: '2026-10-02', client_id: 'client-1', is_active: true }],
    });
    await expectEditable(fixture, '2026-10-16');
  });

  it('keeps an exact boundary and respects future assignment starts', async () => {
    vi.setSystemTime(new Date('2026-10-01T12:00:00Z'));
    expect(await resolve(dormantLineBoundaryFixture('monthly'))).toBe('2026-10-01');
    expect(await resolve(dormantLineBoundaryFixture('monthly', { assignmentStart: '2027-02-12' }))).toBe('2027-03-01');
  });

  it.each([
    ['weekly', '2026-12-01', '2026-12-01'],
    ['weekly', '2026-12-04', '2026-12-06'],
    ['weekly', '2026-12-06', '2026-12-06'],
    ['weekly', '2026-12-10', '2026-12-13'],
    ['weekly', '2026-12-13', '2026-12-13'],
    ['bi-weekly', '2026-12-04', '2026-12-06'],
    ['bi-weekly', '2026-12-10', '2026-12-20'],
  ])('continues a partial %s window from its exclusive end on %s', async (cycle, today, expected) => {
    vi.setSystemTime(new Date(`${today}T12:00:00Z`));
    const fixture = dormantLineBoundaryFixture(cycle, {
      cycleWindows: [{
        client_id: 'client-1', billing_profile_id: 'default-profile', is_active: true,
        period_start_date: '2026-12-01', period_end_date: '2026-12-06',
      }],
    });
    await expectEditable(fixture, expected);
    expect(await validate(fixture, '2026-12-15')).toContain('canonical');
  });

  it.each([
    ['monthly', '2026-11-02'], ['weekly', '2026-10-09'],
    ['bi-weekly', '2026-10-09'], ['semi-annually', '2027-02-01'],
  ])('rejects a noncanonical %s boundary without materialized periods', async (cycle, boundary) => {
    expect(await validate(dormantLineBoundaryFixture(cycle), boundary)).toContain('canonical');
  });

  it('uses the client calendar beyond materialized periods and retains billing guards', async () => {
    const periods = [{ service_period_start: '2026-10-01', service_period_end: '2026-11-01', lifecycle_state: 'billed' }];
    const fixture = dormantLineBoundaryFixture('monthly', { storedFrequency: 'quarterly', periods });
    expect(await validate(fixture, '2026-12-01')).toBeNull();
    expect(await validate(fixture, '2026-10-01')).toContain('already-billed');
    expect(await validate(fixture, '2026-10-15')).toContain('mid-period');
    expect(await validate(dormantLineBoundaryFixture('monthly', {
      billedDetail: { item_detail_id: 'detail-1' },
    }), '2026-11-01')).toContain('already-billed');
  });

  it('retains assignment bounds and allows unassigned authoring', async () => {
    expect(await validate(dormantLineBoundaryFixture('monthly', {
      assignmentStart: '2027-01-01',
    }), '2026-11-01')).toContain('assignment');
    expect(await validate(dormantLineBoundaryFixture('monthly', {
      assignmentEnd: '2026-10-31',
    }), '2026-11-01')).toContain('assignment');
    expect(await validate(dormantLineBoundaryFixture('monthly', { assigned: false }), '2026-11-01')).toBeNull();
  });

  it.each(['quarterly', 'semi-annually', 'semi_annually', 'semiannually', 'annually', 'yearly'])('preserves contract-owned %s cadence', async (storedFrequency) => {
    const fixture = dormantLineBoundaryFixture('weekly', { storedFrequency, cadenceOwner: 'contract' });
    await expectEditable(fixture, '2027-01-01');
    expect(fixture.table.mock.calls.map(([name]) => name)).not.toContain('clients');
  });

  it.each([
    ['quarterly', '2026-10-15'], ['annually', '2027-01-15'],
  ])('keeps contract-owned %s validation on its assignment anniversary', async (storedFrequency, expected) => {
    const fixture = dormantLineBoundaryFixture('weekly', {
      storedFrequency, cadenceOwner: 'contract', assignmentStart: '2026-01-15',
    });
    await expectEditable(fixture, expected);
    expect(await validate(fixture, '2027-01-01')).toContain('canonical');
    expect(fixture.table.mock.calls.map(([name]) => name)).not.toContain('clients');
  });

  it('returns null for an unassigned line', async () => {
    expect(await resolve(dormantLineBoundaryFixture('weekly', { assigned: false }))).toBeNull();
  });

  it.each([
    { unbilledPeriod: { service_period_start: '2026-09-01' } },
    { latestPeriod: { service_period_end: '2026-09-01' } },
  ])('retains stored-period precedence', async (options) => {
    const fixture = dormantLineBoundaryFixture('weekly', options);
    expect(await resolve(fixture)).toBe('2026-09-01');
    expect(fixture.table.mock.calls.map(([name]) => name)).not.toContain('clients');
  });
});
