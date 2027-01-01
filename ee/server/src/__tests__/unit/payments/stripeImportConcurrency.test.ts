import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/db', () => ({ getConnection: vi.fn(), tenantDb: vi.fn() }));
vi.mock('@alga-psa/billing/services/invoiceBillingRecipientService', () => ({ resolveInvoiceBillingRecipient: vi.fn() }));
vi.mock('../../../lib/payments/StripePaymentProvider', () => ({ createStripePaymentProvider: vi.fn() }));

import { mapWithConcurrency, SNAPSHOT_CONCURRENCY, StripeCustomerImportService, type StripeImportGateway } from '../../../lib/payments/StripeCustomerImportService';

describe('Stripe import fan-out limit', () => {
  it('mapWithConcurrency never exceeds the limit, preserves order, and runs everything', async () => {
    let inFlight = 0; let peak = 0;
    const out = await mapWithConcurrency(Array.from({ length: 40 }, (_, i) => i), 5, async (i) => {
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return i * 2;
    });
    expect(peak).toBeLessThanOrEqual(5);
    expect(peak).toBeGreaterThan(1);
    expect(out).toEqual(Array.from({ length: 40 }, (_, i) => i * 2));
  });

  it('readCustomers() uses the pool and reports a failed read on its own customer only', async () => {
    let inFlight = 0; let peak = 0; let calls = 0;
    const gateway = {
      getCustomerImportSnapshot: async (id: string) => {
        calls++; inFlight++; peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 2));
        inFlight--;
        if (id === 'cus_7') throw new Error('Stripe is down');
        return null;
      },
    } as unknown as StripeImportGateway;
    const service = new StripeCustomerImportService('t', {} as any, gateway, 'acct_test');

    const reads = await service.readCustomers(Array.from({ length: 60 }, (_, i) => `cus_${i}`));

    expect(calls).toBe(60);
    expect(peak).toBeLessThanOrEqual(SNAPSHOT_CONCURRENCY);
    expect(peak).toBeGreaterThan(1);
    expect(reads.filter((read) => read.error)).toEqual([{ customerId: 'cus_7', snapshot: null, error: 'Stripe is down' }]);
    expect(reads).toHaveLength(60);
  });
});
