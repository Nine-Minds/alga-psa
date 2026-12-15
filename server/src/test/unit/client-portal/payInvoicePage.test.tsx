import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
  getClientPortalInvoicePaymentLink: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  redirect: mocks.redirect,
}));

vi.mock('@alga-psa/client-portal/actions/clientPaymentActions', () => ({
  getClientPortalInvoicePaymentLink: mocks.getClientPortalInvoicePaymentLink,
}));

vi.mock('@alga-psa/client-portal/components', () => ({
  PaymentRedirect: function PaymentRedirect(props: any) {
    return props;
  },
  PaymentUnavailable: function PaymentUnavailable(props: any) {
    return props;
  },
}));

vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: vi.fn(async () => ({
    t: (_k: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? '',
  })),
}));

import PayInvoicePage from '../../../app/client-portal/billing/invoices/[invoiceId]/pay/page';
import { PaymentUnavailable } from '@alga-psa/client-portal/components';

describe('PayInvoicePage — algapay_provisioning_pending', () => {
  beforeEach(() => {
    mocks.redirect.mockClear();
    mocks.getClientPortalInvoicePaymentLink.mockReset();
  });

  it('renders PaymentUnavailable with retryable=true instead of redirecting when AlgaPay link provisioning is pending', async () => {
    mocks.getClientPortalInvoicePaymentLink.mockResolvedValue({
      success: false,
      error: {
        code: 'algapay_provisioning_pending',
        message: 'Your payment link is still being prepared. Please try again in a moment.',
        retryable: true,
      },
    });

    const element = (await PayInvoicePage({
      params: Promise.resolve({ invoiceId: 'inv-pending-42' }),
    })) as any;

    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(element.type).toBe(PaymentUnavailable);
    expect(element.props).toEqual({
      code: 'algapay_provisioning_pending',
      invoiceId: 'inv-pending-42',
      retryable: true,
    });
  });
});
