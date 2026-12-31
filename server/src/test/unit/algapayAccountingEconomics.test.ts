import { describe, expect, it } from 'vitest';
import type { AdjustmentAccountingEconomics } from '@alga-psa/types';
import { compareEconomics } from '../../../../ee/server/src/lib/billing/accountingSync/adjustmentEconomics';

const expected: AdjustmentAccountingEconomics = {
  currency: 'USD', sourceInvoiceMinor: 50000, sourcePaymentMinor: 50000, effectMinor: 5000,
  cashMovementMinor: 0, taxReductionMinor: 500, revenueReductionMinor: 4500, remainingCreditMinor: 0,
  openReceivablesMinor: { 'original-invoice': 0, 'next-invoice': 45000 },
};

describe('AlgaPay accounting economics comparison', () => {
  it('requires every expected source amount and receivable, with no extra receivables', () => {
    expect(compareEconomics(expected, expected)).toEqual([]);
    expect(compareEconomics(expected, {
      ...expected, sourceInvoiceMinor: 50001, sourcePaymentMinor: NaN, effectMinor: 5000.1,
      openReceivablesMinor: { 'next-invoice': 45000, 'unrelated-invoice': 42 },
    })).toEqual([
      { field: 'sourceInvoiceMinor', expected: 50000, observed: 50001, deltaMinor: '1' },
      { field: 'sourcePaymentMinor', expected: 50000, observed: null },
      { field: 'effectMinor', expected: 5000, observed: null },
      { field: 'openReceivablesMinor.original-invoice', expected: 0, observed: null },
      { field: 'openReceivablesMinor.unrelated-invoice', expected: null, observed: 42 },
    ]);
  });

  it('requires matching currency and preserves an exact difference beyond the safe-number range', () => {
    expect(compareEconomics(expected, { ...expected, currency: 'EUR', remainingCreditMinor: 1 })).toEqual([
      { field: 'currency', expected: 'USD', observed: 'EUR' },
      { field: 'remainingCreditMinor', expected: 0, observed: 1 },
    ]);
    expect(compareEconomics({ ...expected, cashMovementMinor: -Number.MAX_SAFE_INTEGER },
      { ...expected, cashMovementMinor: Number.MAX_SAFE_INTEGER })).toEqual([{
      field: 'cashMovementMinor', expected: -Number.MAX_SAFE_INTEGER, observed: Number.MAX_SAFE_INTEGER,
      deltaMinor: '18014398509481982',
    }]);
  });
});
