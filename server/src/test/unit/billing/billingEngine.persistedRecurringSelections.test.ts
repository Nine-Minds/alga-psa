import { describe, expect, it } from 'vitest';

import { BillingEngine } from '@alga-psa/billing/services';
import {
  buildPersistedRecurringObligationRef,
  buildRecurringServicePeriodRecord,
} from '../../test-utils/recurringTimingFixtures';

describe('billing engine persisted recurring selections', () => {
  it('T307: fixed, product, and license runtime timing selections all build from persisted service-period records with the same coverage semantics', () => {
    const engine = new BillingEngine();

    const fixed = buildRecurringServicePeriodRecord({
      sourceObligation: buildPersistedRecurringObligationRef({
        obligationId: 'fixed-line',
        chargeFamily: 'fixed',
      }),
      cadenceOwner: 'client',
      duePosition: 'advance',
      servicePeriod: {
        start: '2025-01-01',
        end: '2025-02-01',
        semantics: 'half_open',
      },
      activityWindow: null,
    });
    const product = buildRecurringServicePeriodRecord({
      sourceObligation: buildPersistedRecurringObligationRef({
        obligationId: 'product-line',
        chargeFamily: 'product',
      }),
      cadenceOwner: 'client',
      duePosition: 'arrears',
      servicePeriod: {
        start: '2025-02-01',
        end: '2025-03-01',
        semantics: 'half_open',
      },
      activityWindow: {
        start: '2025-02-10',
        end: '2025-02-20',
        semantics: 'half_open',
      },
    });
    const license = buildRecurringServicePeriodRecord({
      sourceObligation: buildPersistedRecurringObligationRef({
        obligationId: 'license-line',
        chargeFamily: 'license',
      }),
      cadenceOwner: 'contract',
      duePosition: 'advance',
      servicePeriod: {
        start: '2025-03-08',
        end: '2025-04-08',
        semantics: 'half_open',
      },
      activityWindow: null,
    });

    const selections = (engine as any).buildRecurringTimingSelectionsFromPersistedRecords([
      fixed,
      product,
      license,
    ]);

    expect(selections['fixed-line'].line).toEqual({
      servicePeriodRecordId: fixed.recordId,
      duePosition: 'advance',
      servicePeriodStart: '2025-01-01',
      servicePeriodEnd: '2025-01-31',
      servicePeriodStartExclusive: '2025-01-01',
      servicePeriodEndExclusive: '2025-02-01',
      coverageRatio: 1,
    });

    expect(selections['product-line'].line).toMatchObject({
      servicePeriodRecordId: product.recordId,
      duePosition: 'arrears',
      servicePeriodStart: '2025-02-10',
      servicePeriodEnd: '2025-02-19',
      servicePeriodStartExclusive: '2025-02-10',
      servicePeriodEndExclusive: '2025-02-20',
    });
    expect(selections['product-line'].line.coverageRatio).toBeCloseTo(10 / 28);

    expect(selections['license-line'].line).toEqual({
      servicePeriodRecordId: license.recordId,
      duePosition: 'advance',
      servicePeriodStart: '2025-03-08',
      servicePeriodEnd: '2025-04-07',
      servicePeriodStartExclusive: '2025-03-08',
      servicePeriodEndExclusive: '2025-04-08',
      coverageRatio: 1,
    });
  });
  it.each(['client', 'contract'] as const)('prorates a renewed %s-cadence tail against its original cycle', (cadenceOwner) => {
    const engine = new BillingEngine();
    const base = {
      sourceObligation: buildPersistedRecurringObligationRef({ obligationId: 'line', chargeFamily: 'fixed' }),
      cadenceOwner, duePosition: 'advance' as const,
    };
    const old = buildRecurringServicePeriodRecord({ ...base,
      servicePeriod: { start: '2027-01-01', end: '2027-02-01', semantics: 'half_open' },
      activityWindow: { start: '2027-01-01', end: '2027-01-16', semantics: 'half_open' },
    });
    const tail = buildRecurringServicePeriodRecord({ ...base,
      servicePeriod: { start: '2027-01-16', end: '2027-02-01', semantics: 'half_open' },
      activityWindow: { start: '2027-01-16', end: '2027-02-01', semantics: 'half_open' },
      timingMetadata: { renewal_proration_start: '2027-01-01', renewal_proration_end: '2027-02-01' },
    });
    const prior = (engine as any).buildRecurringTimingSelectionsFromPersistedRecords([old]).line.line;
    const renewed = (engine as any).buildRecurringTimingSelectionsFromPersistedRecords([tail]).line.line;
    expect(renewed.servicePeriodStart).toBe(prior.servicePeriodEndExclusive);
    expect(renewed.coverageRatio).toBeCloseTo(16 / 31);
    expect(prior.coverageRatio + renewed.coverageRatio).toBeCloseTo(1);
  });

  it('guards multiple persisted due periods per stream', () => {
    const engine = new BillingEngine();
    const record = (recordId: string) => ({
      recordId,
      sourceObligation: { tenant: 'tenant-1', obligationId: 'fixed-line', chargeFamily: 'fixed' },
      cadenceOwner: 'client',
      duePosition: 'advance',
      servicePeriod: { start: '2025-01-01', end: '2025-02-01', semantics: 'half_open' },
      activityWindow: null,
    });

    expect(() =>
      (engine as any).buildRecurringTimingSelectionsFromPersistedRecords([record('a'), record('b')]),
    ).toThrow(/fixed-line: multiple persisted due periods matched one runtime obligation/);
  });
});
