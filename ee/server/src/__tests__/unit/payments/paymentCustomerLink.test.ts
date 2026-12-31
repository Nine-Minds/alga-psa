import { describe, expect, it } from 'vitest';
import { isPaymentCustomerLinkViolation, PAYMENT_CUSTOMER_LINK_INDEX as INDEX } from '../../../lib/payments/paymentCustomerLink';

describe('isPaymentCustomerLinkViolation', () => {
  it('accepts the index name, bare or with a Citus shard suffix', () => {
    expect(isPaymentCustomerLinkViolation({ code: '23505', constraint: INDEX })).toBe(true);
    expect(isPaymentCustomerLinkViolation({ code: '23505', constraint: `${INDEX}_102345` })).toBe(true);
  });

  it('rejects other indexes and other errors', () => {
    for (const error of [
      { code: '23505', constraint: 'client_payment_customers_profile_unique' },
      { code: '23505', constraint: `${INDEX}_old` },
      { code: '23505' },
      { code: '23503', constraint: INDEX },
      new Error(INDEX),
      null,
    ]) expect(isPaymentCustomerLinkViolation(error)).toBe(false);
  });
});
