// @vitest-environment jsdom
import React from 'react';
import toast from 'react-hot-toast';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import StripeConnectionSettings from '@ee/components/settings/integrations/StripeConnectionSettings';

const mocks = vi.hoisted(() => ({
  getPaymentConfigAction: vi.fn(),
  getStripeImportReviewAction: vi.fn(),
}));

vi.mock('@ee/lib/actions/payment-actions', () => ({
  getPaymentConfigAction: mocks.getPaymentConfigAction,
  connectStripeAction: vi.fn(),
  disconnectStripeAction: vi.fn(),
  testStripeConnectionAction: vi.fn(),
  retryStripeWebhookConfigurationAction: vi.fn(),
}));

vi.mock('@ee/lib/actions/stripe-import-actions', () => ({
  getStripeImportReviewAction: mocks.getStripeImportReviewAction,
  readStripeImportCustomersAction: vi.fn(),
  executeStripeImportAction: vi.fn(),
}));

const config = (is_enabled: boolean) => ({
  success: true,
  data: {
    provider_type: 'stripe', is_enabled, is_default: true, created_at: '', updated_at: '',
    publishable_key: 'pk_test_123456789', has_webhook_secret: true, webhook_status: 'enabled', webhook_events: [],
  },
});

describe('StripeConnectionSettings import mount', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows the connection controls quietly when the payment configuration is unavailable', async () => {
    const errorToast = vi.spyOn(toast, 'error');
    mocks.getPaymentConfigAction.mockResolvedValue({ success: true, data: null });
    try {
      const { container } = render(<StripeConnectionSettings />);
      await waitFor(() => expect(container.querySelector('#connect-stripe-button')).not.toBeNull());
      expect(errorToast).not.toHaveBeenCalled();
    } finally {
      errorToast.mockRestore();
    }
  });

  it('renders the customer import card when Stripe is enabled', async () => {
    mocks.getPaymentConfigAction.mockResolvedValue(config(true));
    const { container } = render(<StripeConnectionSettings />);
    await waitFor(() => expect(container.querySelector('#stripe-customer-import-card')).not.toBeNull());
    expect(screen.getByText('Import existing Stripe customers')).toBeTruthy();
  });

  it('omits the customer import card when Stripe is not enabled', async () => {
    mocks.getPaymentConfigAction.mockResolvedValue(config(false));
    const { container } = render(<StripeConnectionSettings />);
    await waitFor(() => expect(container.querySelector('#connect-stripe-button')).not.toBeNull());
    expect(container.querySelector('#stripe-customer-import-card')).toBeNull();
  });
});
