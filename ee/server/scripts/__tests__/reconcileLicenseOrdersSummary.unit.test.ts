import { describe, expect, it } from 'vitest';
import {
  formatReconciliationSummary,
  summarizeReconciliationFindings,
  type LicenseOrderFinding,
} from '../reconcileLicenseOrdersLogic';

function finding(overrides: Partial<LicenseOrderFinding> = {}): LicenseOrderFinding {
  return {
    tenant: 'tenant-1',
    submissionId: 'sub-1',
    createdAt: '2027-01-01T00:00:00.000Z',
    currentStatus: 'succeeded',
    stripeState: 'expired',
    correctTo: 'unpaid',
    applied: false,
    ...overrides,
  };
}

describe('reconcile-license-orders summary helpers', () => {
  it('separates confirmed wrong-state rows from unreadable rows in mixed findings', () => {
    const findings: LicenseOrderFinding[] = [
      finding({ submissionId: 's1', stripeState: 'expired', correctTo: 'unpaid', applied: true }),
      finding({ submissionId: 's2', stripeState: 'open', correctTo: 'awaiting_payment', applied: true }),
      finding({ submissionId: 's3', stripeState: 'paid', correctTo: 'failed', applied: true }),
      finding({ submissionId: 's4', stripeState: 'processing', correctTo: 'awaiting_payment', applied: true }),
      finding({ submissionId: 's5', stripeState: 'payment_failed', correctTo: 'unpaid', applied: true }),
      finding({ submissionId: 's6', stripeState: 'payment_failed', correctTo: 'unpaid', applied: true }),
      finding({ submissionId: 's7', currentStatus: 'failed', stripeState: 'issued', correctTo: 'succeeded', applied: true }),
      finding({ submissionId: 's8', stripeState: 'unreadable', correctTo: null, applied: false }),
    ];

    expect(summarizeReconciliationFindings(findings)).toEqual({
      wrongState: 7,
      unreadable: 1,
      corrected: 7,
    });

    expect(formatReconciliationSummary(findings, false)).toEqual([
      'REPORT ONLY: 7 license order(s) in the wrong state; 1 unreadable (could not read checkout from Stripe, skipped)',
    ]);
    expect(formatReconciliationSummary(findings, true)).toEqual([
      'APPLY: 7 license order(s) in the wrong state; 1 unreadable (could not read checkout from Stripe, skipped)',
      'Corrected: 7',
    ]);
  });

  it('reports 0 in the wrong state when only unreadable rows remain', () => {
    const findings: LicenseOrderFinding[] = [
      finding({ submissionId: 's1', stripeState: 'unreadable', correctTo: null, applied: false }),
    ];

    expect(summarizeReconciliationFindings(findings)).toEqual({
      wrongState: 0,
      unreadable: 1,
      corrected: 0,
    });

    expect(formatReconciliationSummary(findings, false)).toEqual([
      'REPORT ONLY: 0 license order(s) in the wrong state; 1 unreadable (could not read checkout from Stripe, skipped)',
    ]);
    expect(formatReconciliationSummary(findings, true)).toEqual([
      'APPLY: 0 license order(s) in the wrong state; 1 unreadable (could not read checkout from Stripe, skipped)',
      'Corrected: 0',
    ]);
  });

  it('omits the unreadable suffix when there are zero unreadable rows', () => {
    expect(summarizeReconciliationFindings([])).toEqual({
      wrongState: 0,
      unreadable: 0,
      corrected: 0,
    });
    expect(formatReconciliationSummary([], false)).toEqual([
      'REPORT ONLY: 0 license order(s) in the wrong state',
    ]);

    const actionable = [
      finding({ submissionId: 's1', stripeState: 'expired', correctTo: 'unpaid', applied: true }),
      finding({ submissionId: 's2', stripeState: 'paid', correctTo: 'failed', applied: false }),
    ];
    expect(formatReconciliationSummary(actionable, true)).toEqual([
      'APPLY: 2 license order(s) in the wrong state',
      'Corrected: 1',
    ]);
  });
});
