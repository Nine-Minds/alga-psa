/* eslint-disable custom-rules/no-feature-to-feature-imports -- Test intentionally constructs the canonical PaymentLinkError class checked via instanceof in clientPaymentActions.ts. */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PaymentLinkError } from '@alga-psa/billing/actions/paymentLinkError';

const mocks = vi.hoisted(() => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  getOrCreateInvoicePaymentLinkUrl: vi.fn(),
  getActiveInvoicePaymentLinkUrl: vi.fn(),
  getInvoicePaymentStatus: vi.fn(),
  expireInvoicePaymentLinksForTerminalStatus: vi.fn(),
  invoice: {
    invoice_id: 'invoice-algapay-1',
    client_id: 'client-1',
    billing_profile_id: 'profile-a' as string | null,
    finalized_at: '2026-12-14T00:00:00Z',
    status: 'sent',
    invoice_type: 'standard',
    total_amount: 25_000,
    credit_applied: 0,
    payment_method: 'ach_debit' as string | null,
  },
  permittedProfiles: [] as Array<{ billing_profile_id: string }>,
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: any[]) =>
    action(
      { user_id: 'portal-user', contact_id: 'contact-1' },
      { tenant: 'tenant-1' },
      ...args,
    ),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: mocks.createTenantKnex,
  withTransaction: async (_knex: unknown, callback: (trx: unknown) => unknown) => callback({}),
  tenantDb: () => ({
    tenantJoin: () => undefined,
    table: (tableName: string) => {
      const query: any = {
        where: () => query,
        select: () =>
          tableName.startsWith('client_portal_user_billing_profiles')
            ? Promise.resolve(mocks.permittedProfiles)
            : query,
        sum: () => query,
        first: async () =>
          tableName === 'contacts'
            ? { client_id: 'client-1' }
            : tableName === 'invoice_payments'
              ? { total: '0' }
              : mocks.invoice,
      };
      return query;
    },
  }),
}));

vi.mock('@alga-psa/billing/actions/paymentActions', () => ({
  getActiveInvoicePaymentLinkUrl: mocks.getActiveInvoicePaymentLinkUrl,
  getInvoicePaymentStatus: mocks.getInvoicePaymentStatus,
  getOrCreateInvoicePaymentLinkUrl: mocks.getOrCreateInvoicePaymentLinkUrl,
}));

vi.mock('@alga-psa/billing/lib/payments/paymentServiceInternal', () => ({
  expireInvoicePaymentLinksForTerminalStatus: mocks.expireInvoicePaymentLinksForTerminalStatus,
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import { getClientPortalInvoicePaymentLink } from './clientPaymentActions';

describe('getClientPortalInvoicePaymentLink — AlgaPay hosted link & pending retry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.invoice.payment_method = 'ach_debit';
    mocks.invoice.billing_profile_id = 'profile-a';
    mocks.permittedProfiles = [];
  });

  it('returns the AlgaPay hosted_url for online ach_debit without requiring a public PSA origin', async () => {
    const hostedUrl = 'https://sandbox.pay.algapay.com/r/prtok_portal_1';
    mocks.getOrCreateInvoicePaymentLinkUrl.mockResolvedValue(hostedUrl);

    const result = await getClientPortalInvoicePaymentLink('invoice-algapay-1');
    expect(result).toEqual({
      success: true,
      data: { paymentUrl: hostedUrl },
    });
  });

  it('denies a portal user restricted to Profile A from retrieving the hosted pay link for Profile B', async () => {
    mocks.invoice.billing_profile_id = 'profile-b';
    mocks.permittedProfiles = [{ billing_profile_id: 'profile-a' }];

    const result = await getClientPortalInvoicePaymentLink('invoice-algapay-1');
    expect(result).toEqual({
      success: false,
      error: {
        code: 'access_denied',
        message: 'Access denied',
        retryable: false,
      },
    });
    expect(mocks.getOrCreateInvoicePaymentLinkUrl).not.toHaveBeenCalled();
  });

  it('returns a retryable algapay_provisioning_pending error when provisioning lags', async () => {
    mocks.getOrCreateInvoicePaymentLinkUrl.mockRejectedValue(
      new PaymentLinkError(
        'algapay_provisioning_pending',
        'Your payment link is still being prepared. Please try again in a moment.',
      ),
    );

    const result = await getClientPortalInvoicePaymentLink('invoice-algapay-1');
    expect(result).toEqual({
      success: false,
      error: {
        code: 'algapay_provisioning_pending',
        message: 'Your payment link is still being prepared. Please try again in a moment.',
        retryable: true,
      },
    });
  });

  it('refuses competing checkout with non-retryable algapay_payment_pending while ACH is processing', async () => {
    mocks.getOrCreateInvoicePaymentLinkUrl.mockRejectedValue(
      new PaymentLinkError(
        'algapay_payment_pending',
        'A payment is already processing for this invoice.',
      ),
    );

    const result = await getClientPortalInvoicePaymentLink('invoice-algapay-1');
    expect(result).toEqual({
      success: false,
      error: {
        code: 'algapay_payment_pending',
        message: 'A payment is already processing for this invoice.',
        retryable: false,
      },
    });
  });
});
