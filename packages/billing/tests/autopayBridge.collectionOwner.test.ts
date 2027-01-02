import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * No double collection: when the collection owner is not `direct`, the CE
 * auto-pay bridge never reaches the EE scheduler. With no delegation row the
 * bridge behaves exactly as before.
 */
const mocks = vi.hoisted(() => ({
  delegation: null as null | Record<string, unknown>,
  startInvoiceAutopay: vi.fn(async () => undefined),
  chargeInvoiceNow: vi.fn(async () => true),
}));

vi.mock('@alga-psa/core/logger', () => ({ default: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@alga-psa/db', () => ({
  getConnection: vi.fn(async () => ({})),
  tenantDb: vi.fn(() => ({
    table: (name: string) => {
      const query = {
        where: () => query,
        whereIn: () => query,
        whereRaw: () => query,
        select: () => query,
        limit: () => query,
        as: () => query,
        first: async () => name === 'algapay_invoice_delegations as d' ? mocks.delegation : undefined,
      };
      return query;
    },
  })),
}));
vi.mock('@enterprise/lib/payments', () => ({
  AutopayService: { startInvoiceAutopay: mocks.startInvoiceAutopay, chargeInvoiceNow: mocks.chargeInvoiceNow },
  SavedPaymentMethodService: undefined,
}));

import { chargeInvoiceWithAutopayNow, startInvoiceAutopay } from '../src/services/autopayBridge';

describe('autopayBridge collection-owner guard', () => {
  beforeEach(() => {
    process.env.EDITION = 'ee';
    mocks.delegation = null;
    mocks.startInvoiceAutopay.mockClear();
    mocks.chargeInvoiceNow.mockClear();
  });

  it('direct (no delegation row): kickoff and charge-now reach the EE service as before', async () => {
    await startInvoiceAutopay({}, 't1', 'inv-1');
    expect(mocks.startInvoiceAutopay).toHaveBeenCalledWith('t1', 'inv-1');
    expect(await chargeInvoiceWithAutopayNow('t1', 'inv-1')).toBe(true);
    expect(mocks.chargeInvoiceNow).toHaveBeenCalledWith('t1', 'inv-1');
  });

  it('algapay owner: no kickoff and no charge-now', async () => {
    mocks.delegation = { delegation_id: 'del-1' };
    await startInvoiceAutopay({}, 't1', 'inv-1');
    expect(await chargeInvoiceWithAutopayNow('t1', 'inv-1')).toBe(false);
    expect(mocks.startInvoiceAutopay).not.toHaveBeenCalled();
    expect(mocks.chargeInvoiceNow).not.toHaveBeenCalled();
  });
});
