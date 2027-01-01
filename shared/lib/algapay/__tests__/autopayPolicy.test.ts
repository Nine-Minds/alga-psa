import { describe, expect, it } from 'vitest';
import {
  ALGAPAY_V1_FIXTURES,
  CreatePayerSessionRequestSchema,
  PayerSessionResponseSchema,
  RevokeAuthorizationRequestSchema,
  RevokeAuthorizationResponseSchema,
  computeAlgaPayScheduledAttemptAt,
  evaluateAlgaPayApprovalCap,
} from '../v1';

describe('AlgaPay v1 autopay policy & S13 payer-session schemas', () => {
  it('validates additive S13 payer-session and authorization-revocation fixtures', () => {
    expect(
      CreatePayerSessionRequestSchema.parse(
        ALGAPAY_V1_FIXTURES.authorizations.createPayerSessionRequest,
      ).purpose,
    ).toBe('autopay_authorization');
    expect(
      PayerSessionResponseSchema.parse(
        ALGAPAY_V1_FIXTURES.authorizations.createPayerSessionResponse,
      ).hosted_url,
    ).toMatch(/^https:\/\/sandbox\.pay\.algapay\.com\/p\//);
    expect(
      RevokeAuthorizationRequestSchema.parse(
        ALGAPAY_V1_FIXTURES.authorizations.revokeAuthorizationRequest,
      ).reason,
    ).toContain('revoked');
    expect(
      RevokeAuthorizationResponseSchema.parse(
        ALGAPAY_V1_FIXTURES.authorizations.revokeAuthorizationResponse,
      ).authorization.status,
    ).toBe('revoked');
  });

  it('rejects credentials or PII in hosted payer session URLs', () => {
    const parsed = PayerSessionResponseSchema.safeParse({
      ...ALGAPAY_V1_FIXTURES.authorizations.createPayerSessionResponse,
      hosted_url: 'https://sandbox.pay.algapay.com/p/tok?email=payer@example.com',
    });
    expect(parsed.success).toBe(false);
  });

  it('computes scheduled attempt timing for due_date and finalization with advance notice', () => {
    const finalizedAt = '2027-01-01T12:00:00.000Z';

    // due_date far enough in the future -> fires on due_date
    const onDue = computeAlgaPayScheduledAttemptAt({
      scheduleTiming: 'due_date',
      advanceNoticeDays: 3,
      finalizedAt,
      dueDate: '2027-01-15',
    });
    expect(onDue.toISOString()).toBe('2027-01-15T00:00:00.000Z');

    // due_date closer than advanceNoticeDays -> waits for advanceNoticeDays after finalization
    const dueTooSoon = computeAlgaPayScheduledAttemptAt({
      scheduleTiming: 'due_date',
      advanceNoticeDays: 5,
      finalizedAt,
      dueDate: '2027-01-02',
    });
    expect(dueTooSoon.toISOString()).toBe('2027-01-06T12:00:00.000Z');

    // finalization timing -> fires finalizedAt + advanceNoticeDays
    const onFinalization = computeAlgaPayScheduledAttemptAt({
      scheduleTiming: 'finalization',
      advanceNoticeDays: 2,
      finalizedAt,
      dueDate: '2027-01-15',
    });
    expect(onFinalization.toISOString()).toBe('2027-01-03T12:00:00.000Z');
  });

  it('enforces approval cap and exact revision/amount/currency matching', () => {
    // Under cap
    expect(
      evaluateAlgaPayApprovalCap({
        amountMinor: 25_000,
        currency: 'USD',
        revision: 1,
        maxAmountMinor: 50_000,
        authorizationCurrency: 'USD',
      }),
    ).toEqual({ exceedsCap: false, approved: true, reason: null });

    // Above cap without approval
    expect(
      evaluateAlgaPayApprovalCap({
        amountMinor: 75_000,
        currency: 'USD',
        revision: 1,
        maxAmountMinor: 50_000,
        authorizationCurrency: 'USD',
      }),
    ).toEqual({ exceedsCap: true, approved: false, reason: 'approval_cap_exceeded' });

    // Above cap with matching exact revision/amount/currency approval
    expect(
      evaluateAlgaPayApprovalCap({
        amountMinor: 75_000,
        currency: 'USD',
        revision: 2,
        maxAmountMinor: 50_000,
        authorizationCurrency: 'USD',
        activeApproval: {
          approved_revision: 2,
          approved_amount_minor: 75_000,
          currency_code: 'USD',
          status: 'active',
        },
      }),
    ).toEqual({ exceedsCap: true, approved: true, reason: null });

    // Above cap with stale revision approval -> rejected
    expect(
      evaluateAlgaPayApprovalCap({
        amountMinor: 75_000,
        currency: 'USD',
        revision: 3,
        maxAmountMinor: 50_000,
        authorizationCurrency: 'USD',
        activeApproval: {
          approved_revision: 2,
          approved_amount_minor: 75_000,
          currency_code: 'USD',
          status: 'active',
        },
      }),
    ).toEqual({ exceedsCap: true, approved: false, reason: 'approval_cap_exceeded' });

    // Above cap with amount increase on same revision -> rejected
    expect(
      evaluateAlgaPayApprovalCap({
        amountMinor: 80_000,
        currency: 'USD',
        revision: 2,
        maxAmountMinor: 50_000,
        authorizationCurrency: 'USD',
        activeApproval: {
          approved_revision: 2,
          approved_amount_minor: 75_000,
          currency_code: 'USD',
          status: 'active',
        },
      }),
    ).toEqual({ exceedsCap: true, approved: false, reason: 'approval_cap_exceeded' });

    // Currency mismatch -> rejected
    expect(
      evaluateAlgaPayApprovalCap({
        amountMinor: 10_000,
        currency: 'EUR',
        revision: 1,
        maxAmountMinor: 50_000,
        authorizationCurrency: 'USD',
      }),
    ).toEqual({ exceedsCap: true, approved: false, reason: 'authorization_currency_mismatch' });
  });
});
