import { describe, expect, it } from 'vitest';
import { expectTenantDeletion } from '../../test-utils/tenant-deletion-harness';

describe('AlgaPay adjustment tenant deletion', () => {
  it('clears refund provenance before deleting ledger origins and preserves the neighboring tenant', async () => {
    const provenance = { refund_origin_leg_id: 'credit-leg' };
    const { operations } = await expectTenantDeletion([
      ['algapay_refund_credit_origins', 'algapay_adjustment_legs'],
      ['algapay_adjustment_legs', 'algapay_adjustments'],
      ['algapay_adjustments', 'invoices'],
      ['transactions', 'tenants'],
      ['credit_tracking', 'tenants'],
    ], {
      invoices: provenance,
      transactions: provenance,
      credit_tracking: provenance,
    });

    const deleteOrigin = operations.findIndex(({ table, kind }) =>
      table === 'algapay_refund_credit_origins' && kind === 'delete');
    expect(deleteOrigin).toBeGreaterThanOrEqual(3);
    expect(operations.slice(0, deleteOrigin)).toEqual(expect.arrayContaining(
      ['invoices', 'transactions', 'credit_tracking'].map(table => ({
        table, kind: 'update', data: { refund_origin_leg_id: null },
      })),
    ));
  });
});
