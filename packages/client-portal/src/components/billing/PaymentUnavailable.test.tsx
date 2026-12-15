// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  getClientPortalInvoicePaymentLink: vi.fn(),
}));

vi.mock('@alga-psa/client-portal/actions/clientPaymentActions', () => ({
  getClientPortalInvoicePaymentLink: mocks.getClientPortalInvoicePaymentLink,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  }),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => React.createElement('a', { href, ...rest }, children),
}));

import { PaymentUnavailable } from './PaymentUnavailable';

describe('PaymentUnavailable — AlgaPay provisioning pending', () => {
  beforeEach(() => {
    mocks.getClientPortalInvoicePaymentLink.mockReset();
  });

  it('renders the provisioning-pending message with a working Try again button when retryable is true', async () => {
    mocks.getClientPortalInvoicePaymentLink.mockResolvedValue({
      success: false,
      error: {
        code: 'algapay_provisioning_pending',
        message: 'Your payment link is still being prepared. Please try again in a moment.',
        retryable: true,
      },
    });

    render(
      <PaymentUnavailable
        code="algapay_provisioning_pending"
        invoiceId="inv-pending-1"
        retryable={true}
      />,
    );

    expect(
      screen.getByText('Your payment link is still being prepared. Please try again in a moment.'),
    ).toBeTruthy();

    const retryButton = screen.getByRole('button', { name: /try again/i });
    expect(retryButton).toBeTruthy();

    fireEvent.click(retryButton);
    await waitFor(() => {
      expect(mocks.getClientPortalInvoicePaymentLink).toHaveBeenCalledWith('inv-pending-1');
    });
  });
});
