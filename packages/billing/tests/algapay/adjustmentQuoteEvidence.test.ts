import { describe, expect, it } from 'vitest';
import { HOLD_POLICIES, holdPolicy, identityFields, metadataReferences } from '../../src/services/algapay/adjustmentQuoteEvidence';

// Independent inventory from moneyPostingHandlers and recordExternalPayment.
// Aliases accepted for historical rows are listed at their own destinations.
const billing = {
  algapay_payment_id: 'paymentIds', algapay_original_payment_id: 'localPaymentIds',
  algapay_transaction_id: 'transactionIds', algapay_original_transaction_id: 'transactionIds',
  algapay_allocation_id: 'allocationIds', algapay_refund_id: 'refundIds', algapay_dispute_id: 'disputeIds',
};
const inventory = {
  payment: { ...billing, refund_id: 'refundIds' },
  billing: { ...billing, original_alga_payment_id: 'localPaymentIds' },
  posting: {
    payment_id: 'paymentIds', alga_payment_id: 'localPaymentIds', original_alga_payment_id: 'localPaymentIds',
    dispute_id: 'disputeIds', algapay_dispute_id: 'disputeIds', algapay_refund_id: 'refundIds', refund_id: 'refundIds',
  },
  failure: { refund_id: 'refundIds', algapay_refund_id: 'refundIds' },
  history: {
    payment_id: 'paymentIds', alga_payment_id: 'localPaymentIds', alga_reversal_payment_id: 'localPaymentIds',
    refund_id: 'refundIds', dispute_id: 'disputeIds',
  },
};

describe('AlgaPay writer contracts', () => {
  it.each(Object.keys(inventory) as (keyof typeof inventory)[])('limits %s ownership to its writer identities', store => {
    const fields = identityFields(store);
    expect(Object.fromEntries(fields)).toEqual(inventory[store]);
    for (const [key, namespace] of Object.entries(inventory[store])) {
      expect(metadataReferences({ [key]: 'Id' }, fields)).toEqual([{ namespace, id: namespace === 'localPaymentIds' ? 'id' : 'Id' }]);
      for (const invalid of [false, 10, null, ['Id'], '  ']) expect(metadataReferences({ [key]: invalid }, fields)).toEqual([]);
    }
  });

  it('keeps provider and local payment namespaces separate and trims only refund aliases', () => {
    const id = 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA';
    expect(metadataReferences({
      payment_id: id, alga_reversal_payment_id: id, refund_id: ' \tRef ', dispute_id: ' Dispute ',
    }, identityFields('history'))).toEqual(expect.arrayContaining([
      { namespace: 'paymentIds', id }, { namespace: 'localPaymentIds', id: id.toLowerCase() },
      { namespace: 'refundIds', id: 'Ref' }, { namespace: 'disputeIds', id: ' Dispute ' },
    ]));
  });

  it('lists every named money and snapshot hold, including those that review cannot release', () => {
    expect(HOLD_POLICIES).toEqual({
      currency_mismatch: 'currency', non_payable_invoice: 'non_payable_invoice', balance: 'balance',
      overpayment: 'overpayment', reversal_mismatch: 'blocked', remote_already_settled: 'blocked',
    });
  });

  it.each([
    [null, 'unnamed'], [undefined, 'unnamed'], ['currency_mismatch', 'currency'], ['balance', 'balance'],
    ['overpayment', 'overpayment'], ['non_payable_invoice', 'non_payable_invoice'],
  ] as const)('selects the required evidence for %s', (reason, policy) => {
    expect(holdPolicy(reason)).toBe(policy);
  });

  it.each([
    'reversal_mismatch', 'remote_already_settled', 'remote_already_withdrawn', 'active_collection_attempt',
    'outside_payment_active_reservation', 'outside_payment_overpayment', 'outside_payment_collection_pending',
    'outside_payment_authority_expired', 'outside_payment_connection_unavailable', 'unfinalize_revocation_pending',
    'collection_pending', 'authority_expired', 'connection_unavailable', 'amend_below_paid',
    'active_attempt_reservation', 'renewal_remote_balance_changed', 'amend_conflict', 'withdraw_conflict', 'renew_conflict', '', 'unknown', 'constructor',
  ])('cannot release %s through payment review', reason => {
    expect(holdPolicy(reason)).toBe('blocked');
  });
});
