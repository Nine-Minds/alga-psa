// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  connectStripeAction: vi.fn(), getPaymentConfigAction: vi.fn(), retryStripeWebhookConfigurationAction: vi.fn(),
  testStripeConnectionAction: vi.fn(), updatePaymentSettingsAction: vi.fn(),
}));
const toastMocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('@ee/lib/actions/payment-actions', () => ({
  updatePaymentSettingsAction: actions.updatePaymentSettingsAction,
  getPaymentConfigAction: actions.getPaymentConfigAction,
  connectStripeAction: actions.connectStripeAction, disconnectStripeAction: vi.fn(), testStripeConnectionAction: actions.testStripeConnectionAction,
  retryStripeWebhookConfigurationAction: actions.retryStripeWebhookConfigurationAction,
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('react-hot-toast', () => ({ default: toastMocks }));
vi.mock('../../billing/StripeCustomerImport', () => ({ default: () => null }));

import BillingPayments from '../../billing/PaymentSettingsConfig';
import { StripeConnectionSettings } from '../StripeConnectionSettings';

describe('StripeConnectionSettings restricted-key replacement UI', () => {
  beforeEach(() => {
    actions.retryStripeWebhookConfigurationAction.mockReset();
    actions.testStripeConnectionAction.mockReset();
    toastMocks.error.mockReset();
    toastMocks.success.mockReset();
    actions.getPaymentConfigAction.mockReset().mockResolvedValue({ success: true, data: {
      provider_type: 'stripe', is_enabled: true, is_default: true,
      created_at: '', updated_at: '', publishable_key: 'pk_test_123',
      has_webhook_secret: true, webhook_status: 'enabled', webhook_events: [], webhook_events_out_of_date: false,
    } });
  });

  it('tests standard and restricted connections and reloads saved Billing Payments preferences', async () => {
    let settings = { paymentLinksInEmails: false, autopayEnabled: false };
    actions.getPaymentConfigAction.mockImplementation(async () => ({
      success: true, data: { is_enabled: true, has_webhook_secret: true, webhook_events: [], settings },
    }));
    actions.updatePaymentSettingsAction.mockImplementation(async (updated) => {
      settings = updated;
      return { success: true, data: settings };
    });
    actions.testStripeConnectionAction
      .mockResolvedValueOnce({ success: true, data: { status: 'Connected to Stripe' } })
      .mockResolvedValueOnce({ success: false, code: 'stripe-payment/key-permissions', error: 'checkout_session_write for core-payments checked on first use' });

    const view = render(<BillingPayments />);
    const testButton = await screen.findByRole('button', { name: 'Test connection' });
    fireEvent.click(testButton);
    await waitFor(() => expect(toastMocks.success).toHaveBeenCalledWith(expect.stringContaining('Connected to Stripe')));
    fireEvent.click(testButton);
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining('checked on first use')));
    const switches = await screen.findAllByRole('switch');
    fireEvent.click(switches[0]);
    fireEvent.click(document.getElementById('autopay-enabled')!);
    fireEvent.click(document.getElementById('save-payment-settings')!);
    await waitFor(() => expect(settings).toMatchObject({ paymentLinksInEmails: true, autopayEnabled: true }));
    view.unmount();
    render(<BillingPayments />);
    expect((await screen.findAllByRole('switch'))[0].getAttribute('aria-checked')).toBe('true');
    expect(document.getElementById('autopay-enabled')?.getAttribute('aria-checked')).toBe('true');
  });

  it('shows the translated permission error when webhook retry is denied', async () => {
    actions.getPaymentConfigAction.mockResolvedValue({ success: true, data: {
      provider_type: 'stripe', is_enabled: true, is_default: true,
      created_at: '', updated_at: '', publishable_key: 'pk_test_123',
      has_webhook_secret: false, webhook_status: 'not_configured', webhook_events: [], webhook_events_out_of_date: false,
    } });
    actions.retryStripeWebhookConfigurationAction.mockResolvedValue({
      success: false, code: 'stripe-payment/key-permissions',
      error: 'Stripe capability webhooks is unavailable: missing permission webhook_write.',
    });
    render(<StripeConnectionSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry configuration' }));

    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(
      'Stripe capability webhooks is unavailable: missing permission webhook_write.',
    ));
  });

  it('shows Update API keys for a connection and opens grouped, collapsed permission help', async () => {
    render(<StripeConnectionSettings />);
    const update = await screen.findByRole('button', { name: 'Update API keys' });
    fireEvent.click(update);

    expect(screen.getByLabelText('Secret key')).toBeTruthy();
    const help = screen.getByText('Using a restricted key? Required permissions').closest('details');
    expect(help).toBeTruthy();
    expect(help!.open).toBe(false);
    fireEvent.click(within(help!).getByText('Using a restricted key? Required permissions'));
    await waitFor(() => expect(help!.open).toBe(true));
    expect(within(help!).getByText('webhooks')).toBeTruthy();
    expect(within(help!).getByText('core-payments')).toBeTruthy();
    expect(within(help!).getAllByText(/checked on first use/).length).toBeGreaterThan(0);
  });

  it.each([StripeConnectionSettings, BillingPayments])('shows the core and auto-pay outcome on key replacement', async (Settings) => {
    const error = 'Could not verify customer_write and checkout_session_write. Off-session auto-pay is unverified (payment_intent_write).';
    actions.connectStripeAction.mockResolvedValueOnce({ success: false, code: 'stripe-payment/key-permissions', error });
    const { container } = render(<Settings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update API keys' }));
    fireEvent.change(container.querySelector('#secretKey')!, { target: { value: 'rk_test_example' } });
    fireEvent.change(container.querySelector('#publishableKey')!, { target: { value: 'pk_test_example' } });
    fireEvent.submit(container.querySelector('form')!);
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(error));
  });

  it.each([StripeConnectionSettings, BillingPayments])('shows unchecked auto-pay and webhook access on Test Connection', async (Settings) => {
    actions.testStripeConnectionAction.mockResolvedValue({
      success: false, code: 'stripe-payment/key-permissions',
      error: 'Could not verify webhook write permission (webhook_write) for the webhooks capability. It will be checked on first use.',
      data: {
        permissions: { payment_intent_write: 'unchecked' },
        capabilities: [{ capability: 'webhooks', status: 'unchecked', missingPermissions: [], uncheckedPermissions: ['webhook_write'] }],
      },
    });
    render(<Settings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Test connection' }));
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining('webhook_write')));
    expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining('webhooks'));
    expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining('Off-session auto-pay is unverified (payment_intent_write)'));
  });

  it('shows a healthy standard-key Test Connection success in Integrations → Stripe', async () => {
    actions.testStripeConnectionAction.mockResolvedValue({ success: true, data: {
      status: 'Connected to Stripe (acct_test)',
      capabilities: [{ capability: 'core-payments', status: 'granted', missingPermissions: [], uncheckedPermissions: [] }],
    } });
    render(<StripeConnectionSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Test connection' }));
    await waitFor(() => expect(toastMocks.success).toHaveBeenCalledWith(expect.stringContaining('Connected to Stripe')));
  });

  it('reports deferred Checkout writes as unchecked and checked on first use for a restricted key', async () => {
    actions.testStripeConnectionAction.mockResolvedValue({ success: false, code: 'stripe-payment/key-permissions',
      error: 'Could not verify checkout_session_write for core-payments; checked on first use.',
      data: { permissions: { checkout_session_write: 'unchecked' }, capabilities: [
        { capability: 'core-payments', status: 'unchecked', missingPermissions: [], uncheckedPermissions: ['checkout_session_write'] },
      ] },
    });
    render(<StripeConnectionSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Test connection' }));
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining('checkout_session_write')));
    expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining('core-payments'));
    expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining('checked on first use'));
  });
});
