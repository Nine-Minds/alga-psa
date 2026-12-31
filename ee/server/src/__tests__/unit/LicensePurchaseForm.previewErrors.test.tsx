// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Only a preview that found no subscription goes on to checkout. A refused Stripe customer
 * says that retrying will not help and links to support; any other failure stops with its error.
 */
const mocks = vi.hoisted(() => ({
  preview: vi.fn(),
  addLicenses: vi.fn(),
}));

vi.mock('@ee/lib/actions/license-actions', () => ({
  addLicensesAction: mocks.addLicenses,
  getLicensePricingAction: vi.fn(async () => ({ success: true, data: { unitAmount: 1000, currency: 'usd', interval: 'month' } })),
  getLicenseUsageAction: vi.fn(async () => ({ success: true, data: { used: 3, limit: 3, remaining: 0 } })),
  getAddLicensesPreviewAction: mocks.preview,
  getPaymentMethodInfoAction: vi.fn(async () => ({ success: false })),
  createCustomerPortalSessionAction: vi.fn(),
}));
vi.mock('@stripe/stripe-js/pure', () => ({ loadStripe: vi.fn() }));
vi.mock('@stripe/react-stripe-js', () => ({ EmbeddedCheckoutProvider: () => null, EmbeddedCheckout: () => null }));
vi.mock('server/src/context/TierContext', () => ({ useTier: () => ({ isSolo: false, isLoading: false }) }));
vi.mock('server/src/components/layout/VendorSupportDialog', () => ({
  VENDOR_SUPPORT_FALLBACK_URL: 'https://www.nineminds.com/support',
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useTranslation: () => ({ t: (key: string, options?: any) => options?.defaultValue ?? key }),
  useFormatters: () => ({ formatCurrency: (value: number) => `$${value}`, formatDate: () => '' }),
}));

import LicensePurchaseForm from '../../components/licensing/LicensePurchaseForm';

const purchaseButton = () => document.getElementById('purchase-licenses-button') as HTMLButtonElement;

async function clickPurchase() {
  render(<LicensePurchaseForm />);
  await waitFor(() => expect(purchaseButton().disabled).toBe(false));
  fireEvent.click(purchaseButton());
}

beforeEach(() => {
  mocks.preview.mockReset();
  mocks.addLicenses.mockReset().mockResolvedValue({ success: false, error: 'checkout failed' });
});
afterEach(cleanup);

describe('LicensePurchaseForm preview failures', () => {
  it('cannot submit the same license increment twice while confirmation is pending', async () => {
    mocks.preview.mockResolvedValue({ success: true, data: {
      currentQuantity: 3, newQuantity: 4, currency: 'usd', amountDue: 500, prorationAmount: 500,
    } });
    mocks.addLicenses.mockReturnValueOnce(new Promise(() => {}));
    await clickPurchase();
    const confirm = await screen.findByRole<HTMLButtonElement>('button', { name: 'Confirm & pay now' });
    fireEvent.click(confirm);
    expect(confirm.disabled).toBe(true);
    fireEvent.submit(confirm.form!);
    expect(mocks.addLicenses).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('names a refused Stripe customer, links to support, and stops', async () => {
    mocks.preview.mockResolvedValue({
      success: false,
      error: 'billing_customer_unverified',
      errorCode: 'billing_customer_unverified',
      errorKey: 'billingErrors.customerUnverified',
    });
    await clickPurchase();

    await waitFor(() => expect(document.getElementById('billing-customer-unverified-notice')).not.toBeNull());
    expect(screen.getByText(/Trying again will not help/)).toBeInTheDocument();
    expect(document.getElementById('billing-customer-unverified-support-link')!.getAttribute('href'))
      .toBe('https://www.nineminds.com/support');
    expect(mocks.addLicenses).not.toHaveBeenCalled();
    expect(purchaseButton().disabled).toBe(true);
  });

  it('goes to checkout only when there is no subscription yet', async () => {
    mocks.preview.mockResolvedValue({ success: false, error: 'No existing subscription found', errorCode: 'no_existing_subscription' });
    await clickPurchase();
    await waitFor(() => expect(mocks.addLicenses).toHaveBeenCalledWith(1));
  });

  it('shows any other preview failure translated instead of falling through to checkout', async () => {
    mocks.preview.mockResolvedValue({ success: false, error: 'Failed to get invoice preview' });
    await clickPurchase();
    await waitFor(() => expect(screen.getByText('Failed to prepare license update')).toBeInTheDocument());
    expect(screen.queryByText('Failed to get invoice preview')).toBeNull();
    expect(mocks.addLicenses).not.toHaveBeenCalled();
  });
});
