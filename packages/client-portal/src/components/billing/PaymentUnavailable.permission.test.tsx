// @vitest-environment jsdom
import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (_key: string, options?: { defaultValue?: string; [key: string]: unknown }) => {
    let value = options?.defaultValue ?? _key;
    for (const [key, replacement] of Object.entries(options ?? {})) value = value.replace(`{{${key}}}`, String(replacement));
    return value;
  } }),
}));
vi.mock('@alga-psa/client-portal/actions/clientPaymentActions', () => ({ getClientPortalInvoicePaymentLink: vi.fn() }));

import { PaymentUnavailable } from './PaymentUnavailable';

describe('PaymentUnavailable restricted Stripe permission diagnosis', () => {
  it('shows payer instruction and allowlisted administrator detail without retrying a denied write', () => {
    render(<PaymentUnavailable
      code="stripe_permission_denied"
      invoiceId="invoice-1"
      retryable={false}
      stripePermission={{ permissionId: 'checkout_session_write', capability: 'core-payments' }}
    />);

    expect(screen.getByText('Please contact your tenant administrator to enable online payment.')).toBeTruthy();
    expect(screen.getByText('Administrator detail: grant Stripe permission checkout_session_write for core-payments (invoice Checkout).')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('shows customer_write and administrator guidance without a retry prompt', () => {
    render(<PaymentUnavailable
      code="stripe_permission_denied"
      invoiceId="invoice-1"
      retryable={false}
      stripePermission={{ permissionId: 'customer_write', capability: 'core-payments' }}
    />);

    expect(screen.getByText('Please contact your tenant administrator to enable online payment.')).toBeTruthy();
    expect(screen.getByText('Administrator detail: grant Stripe permission customer_write for core-payments (invoice Checkout).')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});
