import { describe, expect, it, vi } from 'vitest';
import { billingValuesSuppliedOnCreate, gateClientBillingOnCreate } from './clientBillingProjection';

describe('billingValuesSuppliedOnCreate', () => {
  it('ignores absent, empty and default values', () => {
    expect(billingValuesSuppliedOnCreate({
      client_name: 'A', billing_cycle: 'monthly', auto_invoice: false, payment_terms: null,
      billing_email: '', credit_limit: undefined, billing_contact_id: null,
    })).toEqual([]);
    expect(billingValuesSuppliedOnCreate({ auto_invoice: null, billing_cycle: null })).toEqual([]);
  });

  it.each(['billing_cycle', 'auto_invoice'])('ignores an own %s key set to undefined', (key) => {
    expect(billingValuesSuppliedOnCreate({ [key]: undefined })).toEqual([]);
  });

  it('ignores undefined defaulted values given together', () => {
    expect(billingValuesSuppliedOnCreate({ billing_cycle: undefined, auto_invoice: undefined })).toEqual([]);
  });

  it('reports values other than the defaults, including a zero credit limit', () => {
    expect(billingValuesSuppliedOnCreate({ billing_cycle: 'weekly', auto_invoice: true, credit_limit: 0 }))
      .toEqual(['billing_cycle', 'auto_invoice', 'credit_limit']);
  });

  it('never reports the derived credit_balance', () => {
    expect(billingValuesSuppliedOnCreate({ credit_balance: 100 })).toEqual([]);
  });
});

describe('gateClientBillingOnCreate', () => {
  it('does not ask for permission when nothing was supplied', async () => {
    const canWrite = vi.fn(async () => false);
    const data = { client_name: 'A', billing_cycle: 'monthly' };
    expect(await gateClientBillingOnCreate(data, canWrite)).toEqual({ data, refused: [] });
    expect(canWrite).not.toHaveBeenCalled();
  });

  it('does not ask for permission when the defaulted keys are undefined', async () => {
    const canWrite = vi.fn(async () => false);
    const data = { billing_cycle: undefined, auto_invoice: undefined };
    expect(await gateClientBillingOnCreate(data, canWrite)).toEqual({ data, refused: [] });
    expect(canWrite).not.toHaveBeenCalled();
  });

  it('keeps the payload for a permitted caller', async () => {
    const data = { client_name: 'A', payment_terms: 'net_15' };
    expect(await gateClientBillingOnCreate(data, async () => true)).toEqual({ data, refused: [] });
  });

  it('removes every billing column when refused', async () => {
    const result = await gateClientBillingOnCreate(
      { client_name: 'A', billing_cycle: 'monthly', payment_terms: 'net_15', credit_balance: 5 },
      async () => false,
    );
    expect(result).toEqual({ data: { client_name: 'A' }, refused: ['payment_terms'] });
  });
});
