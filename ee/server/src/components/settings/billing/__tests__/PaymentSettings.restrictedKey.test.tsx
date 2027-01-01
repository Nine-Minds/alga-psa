// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  getPaymentConfigAction: vi.fn(), connectStripeAction: vi.fn(), testStripeConnectionAction: vi.fn(),
}));
const toastMocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock('@ee/lib/actions/payment-actions', () => ({
  getPaymentConfigAction: actions.getPaymentConfigAction,
  connectStripeAction: actions.connectStripeAction,
  disconnectStripeAction: vi.fn(), updatePaymentSettingsAction: vi.fn(),
  testStripeConnectionAction: actions.testStripeConnectionAction, retryStripeWebhookConfigurationAction: vi.fn(),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
}));
vi.mock('react-hot-toast', () => ({ default: toastMocks }));

import { PaymentSettings } from '../PaymentSettings';

describe('PaymentSettings restricted-key connect outcomes', () => {
  beforeEach(() => {
    actions.getPaymentConfigAction.mockReset().mockResolvedValue({ success: true, data: null });
    actions.connectStripeAction.mockReset();
    actions.testStripeConnectionAction.mockReset();
    toastMocks.success.mockReset();
    toastMocks.error.mockReset();
  });

  it('shows the existing partial-success message when a standard key connects without webhooks', async () => {
    actions.connectStripeAction.mockResolvedValue({
      success: true,
      data: { publishableKey: 'pk_test_example', webhookConfigured: false, unavailableCapabilities: [] },
    });
    const { container } = render(<PaymentSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'payment.stripe.empty.connectButton' }));
    fireEvent.change(container.querySelector('#secretKey')!, { target: { value: 'sk_test_example' } });
    fireEvent.change(container.querySelector('#publishableKey')!, { target: { value: 'pk_test_example' } });
    fireEvent.submit(container.querySelector('form')!);

    await waitFor(() => expect(toastMocks.success).toHaveBeenCalledWith('payment.messages.connectPartialSuccess'));
    expect(actions.connectStripeAction).toHaveBeenCalledWith({ secretKey: 'sk_test_example', publishableKey: 'pk_test_example' });
  });

  it('shows a healthy standard-key Test Connection success in Billing → Payments', async () => {
    actions.getPaymentConfigAction.mockResolvedValue({ success: true, data: {
      provider_type: 'stripe', is_enabled: true, is_default: true, settings: {}, created_at: '', updated_at: '',
      publishable_key: 'pk_test_example', has_webhook_secret: true, webhook_status: 'enabled', webhook_events: [], webhook_events_out_of_date: false,
    } });
    actions.testStripeConnectionAction.mockResolvedValue({ success: true, data: {
      status: 'Connected to Stripe (acct_test)',
      capabilities: [{ capability: 'core-payments', status: 'granted', missingPermissions: [], uncheckedPermissions: [] }],
    } });
    render(<PaymentSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'payment.stripe.testConnection' }));
    await waitFor(() => expect(toastMocks.success).toHaveBeenCalledWith(expect.stringContaining('Connected to Stripe')));
  });

  it('explains that denied payment_intent_write makes off-session auto-pay unavailable after setup', async () => {
    actions.connectStripeAction.mockResolvedValue({ success: true, data: {
      publishableKey: 'pk_test_example', webhookConfigured: true,
      unavailableCapabilities: [{ capability: 'saved-cards-auto-pay', permissionId: 'payment_intent_write', status: 'denied' }],
    } });
    const { container } = render(<PaymentSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'payment.stripe.empty.connectButton' }));
    fireEvent.change(container.querySelector('#secretKey')!, { target: { value: 'sk_test_example' } });
    fireEvent.change(container.querySelector('#publishableKey')!, { target: { value: 'pk_test_example' } });
    fireEvent.submit(container.querySelector('form')!);
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining('Off-session auto-pay is unavailable')));
    expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining('payment_intent_write'));
  });
});
