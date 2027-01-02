import { afterEach, describe, expect, it } from 'vitest';
import { ensureUtcMidnightIsoDate, normalizeAnchorSettingsForCycle } from '@alga-psa/shared/billingClients/billingCycleAnchors';
import { projectLinePeriodValues } from '../chargeResolution/projectRecurringPeriodValue';

const schedule = (billingCycle: 'monthly' | 'quarterly') =>
  ({ billingCycle, anchor: normalizeAnchorSettingsForCycle(billingCycle, {}) });

describe('billing-cycle preview projection on a host west of UTC', () => {
  const hostTimeZone = process.env.TZ;

  afterEach(() => {
    if (hostTimeZone === undefined) delete process.env.TZ;
    else process.env.TZ = hostTimeZone;
  });

  // The contract path hands the date to a generator that, like the shared one,
  // accepts only UTC midnight.
  it.each(['client', 'contract'] as const)('samples a %s-cadence line from a bare coverage start', async (cadenceOwner) => {
    process.env.TZ = 'America/New_York';
    const periods: Array<{ start: string; end: string }> = [];

    const value = await projectLinePeriodValues({
      line: {
        contract_id: 'contract', contract_line_id: 'line', contract_line_type: 'Fixed',
        billing_timing: 'arrears', billing_frequency: 'monthly', cadence_owner: cadenceOwner,
        currency_code: 'USD', start_date: '2027-01-01', coverage_start_date: '2027-01-01',
      } as any,
      asOf: '2026-12-28T00:00:00Z',
      current: schedule('monthly'),
      proposed: schedule('quarterly'),
      cadenceBlock: null,
      contractPeriod: (_frequency, sampleDate) => ({
        start: ensureUtcMidnightIsoDate(sampleDate),
        end: '2027-02-01T00:00:00Z',
      }),
      transitionRecords: [],
      transitionTiming: () => { throw new Error('No transition records were supplied'); },
      resolveCharges: async (period) => {
        periods.push(period);
        return [];
      },
    });

    expect(value?.cadenceOwner).toBe(cadenceOwner);
    expect(periods[0]?.start.slice(0, 10)).toBe('2027-01-01');
  });
});
