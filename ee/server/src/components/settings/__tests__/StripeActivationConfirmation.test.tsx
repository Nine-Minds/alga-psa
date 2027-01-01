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
// `t` must keep one identity: the settings screens reload their config when it changes.
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  const translation = { t };
  return { useTranslation: () => translation };
});
vi.mock('react-hot-toast', () => ({ default: toastMocks }));
vi.mock('../billing/StripeCustomerImport', () => ({ default: () => null }));

import { PaymentSettings } from '../billing/PaymentSettings';
import { PaymentSettingsConfig } from '../billing/PaymentSettingsConfig';
import { StripeConnectionSettings } from '../integrations/StripeConnectionSettings';

const connected = { success: true, data: {
  provider_type: 'stripe', is_enabled: true, is_default: true, settings: {}, created_at: '', updated_at: '',
  publishable_key: 'pk_test_example', has_webhook_secret: true, webhook_status: 'enabled', webhook_events: [], webhook_events_out_of_date: false,
} };
const finding = (permissionId: string) => ({ permissionId, access: 'write', capabilities: ['core-payments'], outcome: 'not_verified' });
const confirmRequired = (replacing: boolean) => ({
  success: false,
  code: 'stripe-payment/key-permissions',
  error: 'These write permissions could not be verified (core-payments: checkout_session_write; core-payments: customer_write).',
  data: { activation: { status: 'confirm', replacing, blocking: [], advisory: [], requiresConfirmation: [finding('checkout_session_write'), finding('customer_write')] } },
});
const activated = { success: true, data: { publishableKey: 'pk_test_example', webhookConfigured: true, unavailableCapabilities: [] } };

const screens = [
  { name: 'Integrations → Stripe', Screen: StripeConnectionSettings, firstSetup: 'Connect Stripe', update: 'Update API keys' },
  { name: 'Billing → Payments', Screen: PaymentSettingsConfig, firstSetup: 'Connect Stripe', update: 'Update API keys' },
  { name: 'PaymentSettings', Screen: PaymentSettings, firstSetup: 'payment.stripe.empty.connectButton', update: 'Update API keys' },
];
const modes = [{ mode: 'first setup', replacing: false }, { mode: 'replacement', replacing: true }];

async function openForm(Screen: React.ComponentType, replacing: boolean, firstSetup: string, update: string) {
  actions.getPaymentConfigAction.mockResolvedValue(replacing ? connected : { success: true, data: null });
  const view = render(<Screen />);
  fireEvent.click(await screen.findByRole('button', { name: replacing ? update : firstSetup }));
  fireEvent.change(view.container.querySelector('#secretKey')!, { target: { value: 'rk_test_example' } });
  fireEvent.change(view.container.querySelector('#publishableKey')!, { target: { value: 'pk_test_example' } });
  return view;
}

describe.each(screens)('$name confirm-to-activate', ({ Screen, firstSetup, update }) => {
  beforeEach(() => {
    actions.getPaymentConfigAction.mockReset();
    actions.connectStripeAction.mockReset();
    actions.testStripeConnectionAction.mockReset();
    toastMocks.success.mockReset();
    toastMocks.error.mockReset();
  });

  it.each(modes)('(a) sends no confirmation when the server activates a verified key on $mode', async ({ replacing }) => {
    actions.connectStripeAction.mockResolvedValue(activated);
    const view = await openForm(Screen, replacing, firstSetup, update);
    fireEvent.submit(view.container.querySelector('form')!);
    await waitFor(() => expect(toastMocks.success).toHaveBeenCalled());
    expect(actions.connectStripeAction).toHaveBeenCalledTimes(1);
    expect(actions.connectStripeAction).toHaveBeenCalledWith({ secretKey: 'rk_test_example', publishableKey: 'pk_test_example' });
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it.each(modes)('(b)(c) shows the server requirement, keeps submit disabled, then activates once ticked on $mode', async ({ replacing }) => {
    actions.connectStripeAction.mockResolvedValueOnce(confirmRequired(replacing)).mockResolvedValueOnce(activated);
    const view = await openForm(Screen, replacing, firstSetup, update);
    fireEvent.submit(view.container.querySelector('form')!);

    const checkbox = await screen.findByRole('checkbox');
    expect(toastMocks.error).not.toHaveBeenCalled();
    const listed = view.container.querySelector('#stripe-activation-confirmation')!;
    expect(listed.textContent).toContain('checkout_session_write');
    expect(listed.textContent).toContain('customer_write');
    const submit = view.container.querySelector('#connect-stripe-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    // Submitting while blocked must not reach the server again.
    fireEvent.submit(view.container.querySelector('form')!);
    expect(actions.connectStripeAction).toHaveBeenCalledTimes(1);

    const recovery = screen.queryByText(/does not keep the previous key/);
    if (replacing) {
      expect(recovery?.textContent).toMatch(/online payments may fail/);
      expect(recovery?.textContent).toMatch(/Update API keys/);
    } else {
      expect(recovery).toBeNull();
    }

    fireEvent.click(checkbox);
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.submit(view.container.querySelector('form')!);
    await waitFor(() => expect(toastMocks.success).toHaveBeenCalled());
    expect(actions.connectStripeAction).toHaveBeenLastCalledWith({ secretKey: 'rk_test_example', publishableKey: 'pk_test_example', confirmUnverifiedWrites: true });
  });

  it('withdraws the confirmation when the key is edited', async () => {
    actions.connectStripeAction.mockResolvedValueOnce(confirmRequired(false));
    const view = await openForm(Screen, false, firstSetup, update);
    fireEvent.submit(view.container.querySelector('form')!);
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.change(view.container.querySelector('#secretKey')!, { target: { value: 'rk_test_other' } });
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it.each(modes)('(d) shows a refused permission by name without a confirmation option on $mode', async ({ replacing }) => {
    const error = 'Stripe capability core-payments is unavailable: missing permission customer_read.';
    actions.connectStripeAction.mockResolvedValue({ success: false, code: 'stripe-payment/key-permissions', error, data: { activation: { status: 'blocked', replacing, requiresConfirmation: [finding('customer_write')], advisory: [], blocking: [{ permissionId: 'customer_read', access: 'read', capabilities: ['core-payments'], outcome: 'refused' }] } } });
    const view = await openForm(Screen, replacing, firstSetup, update);
    fireEvent.submit(view.container.querySelector('form')!);
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(error));
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect((view.container.querySelector('#connect-stripe-submit') as HTMLButtonElement).disabled).toBe(false);
  });
});
