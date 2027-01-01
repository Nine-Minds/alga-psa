// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import StripeConnectionSettings from '@ee/components/settings/integrations/StripeConnectionSettings';

const mocks = vi.hoisted(() => ({
  connectStripeAction: vi.fn(),
  testStripeConnectionAction: vi.fn(),
  getPaymentConfigAction: vi.fn(),
  toastError: vi.fn(),
  disconnectStripeAction: vi.fn(),
  retryStripeWebhookConfigurationAction: vi.fn(),
}));

vi.mock('react-hot-toast', () => ({ default: { error: mocks.toastError, success: vi.fn() } }));
vi.mock('@ee/lib/actions/payment-actions', () => ({
  getPaymentConfigAction: mocks.getPaymentConfigAction,
  connectStripeAction: mocks.connectStripeAction,
  disconnectStripeAction: mocks.disconnectStripeAction,
  testStripeConnectionAction: mocks.testStripeConnectionAction,
  retryStripeWebhookConfigurationAction: mocks.retryStripeWebhookConfigurationAction,
}));
vi.mock('@ee/lib/actions/stripe-import-actions', () => ({
  previewStripeImportAction: vi.fn(),
  proposeStripeImportMatchesAction: vi.fn(),
  executeStripeImportAction: vi.fn(),
}));

function loadedConfig(data: { is_enabled: boolean } | null) {
  mocks.getPaymentConfigAction.mockResolvedValue({ success: true, data });
}

async function clickTestConnection() {
  const { container } = render(<StripeConnectionSettings />);
  await waitFor(() => expect(container.querySelector('#test-stripe-connection')).not.toBeNull());
  fireEvent.click(container.querySelector('#test-stripe-connection')!);
  await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
}

async function submitConnectForm() {
  const { container } = render(<StripeConnectionSettings />);
  await waitFor(() => expect(container.querySelector('#connect-stripe-button')).not.toBeNull());
  fireEvent.click(container.querySelector('#connect-stripe-button')!);
  fireEvent.change(container.querySelector('#secretKey')!, { target: { value: 'sk_test_123' } });
  fireEvent.change(container.querySelector('#publishableKey')!, { target: { value: 'pk_test_123' } });
  fireEvent.submit(container.querySelector('#secretKey')!.closest('form')!);
  await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
}

describe('StripeConnectionSettings connection refusals', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loadedConfig(null);
  });

  it.each([
    ['stripe-payment/account-binding-mismatch', 'Stripe credentials belong to a different account than the tenant’s existing binding'],
    ['stripe-payment/credential-verification-failed', 'Unable to verify a non-platform Stripe account. Check the API key and contact your operator if the problem persists.'],
  ])('shows the reason for %s', async (code, error) => {
    mocks.connectStripeAction.mockResolvedValue({ success: false, code, error });
    await submitConnectForm();
    expect(mocks.toastError).toHaveBeenCalledWith(error);
  });

  it('keeps the generic message for a failure without a code', async () => {
    mocks.connectStripeAction.mockResolvedValue({ success: false, error: 'internal detail' });
    await submitConnectForm();
    expect(mocks.toastError).toHaveBeenCalledWith('Failed to connect Stripe');
  });
});

describe('StripeConnectionSettings test connection refusals', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loadedConfig({ is_enabled: true });
  });

  it.each([
    ['stripe-payment/permission-denied', 'Permission denied: Cannot test the Stripe connection'],
    ['stripe-payment/platform-identity-unavailable', 'Stripe platform account identity is unavailable. Contact your operator.'],
    ['stripe-payment/platform-account-refused', 'The platform Stripe account cannot be used for tenant payments'],
    ['stripe-import/account-mismatch', 'The saved Stripe credentials now point to a different account than the tenant’s verified binding. Restore the bound account credentials or contact support.'],
    ['stripe-payment/invalid-api-key', 'Invalid API key - please reconnect'],
  ])('shows the reason for %s', async (code, error) => {
    mocks.testStripeConnectionAction.mockResolvedValue({ success: false, code, error });
    await clickTestConnection();
    expect(mocks.toastError).toHaveBeenCalledWith(error);
  });

  it('keeps the generic message for a failure without a code', async () => {
    mocks.testStripeConnectionAction.mockResolvedValue({ success: false, error: 'internal detail' });
    await clickTestConnection();
    expect(mocks.toastError).toHaveBeenCalledWith('Connection test failed');
  });

  it('keeps the generic message when the action throws', async () => {
    mocks.testStripeConnectionAction.mockRejectedValue(new Error('internal detail'));
    await clickTestConnection();
    expect(mocks.toastError).toHaveBeenCalledWith('Connection test failed');
  });
});

describe('StripeConnectionSettings permission refusals', () => {
  const refusal = (error: string) => ({ success: false, code: 'stripe-payment/permission-denied', error });

  beforeEach(() => {
    vi.clearAllMocks();
    loadedConfig({ is_enabled: true });
  });

  it('shows why disconnect was refused', async () => {
    mocks.disconnectStripeAction.mockResolvedValue(refusal('Permission denied: Cannot disconnect Stripe'));
    const { container } = render(<StripeConnectionSettings />);
    await waitFor(() => expect(container.querySelector('#disconnect-stripe')).not.toBeNull());
    fireEvent.click(container.querySelector('#disconnect-stripe')!);
    await waitFor(() => expect(document.querySelector('#disconnect-stripe-dialog-confirm')).not.toBeNull());
    fireEvent.click(document.querySelector('#disconnect-stripe-dialog-confirm')!);
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Permission denied: Cannot disconnect Stripe'));
  });

  it('shows why a webhook retry was refused', async () => {
    mocks.retryStripeWebhookConfigurationAction.mockResolvedValue(refusal('Permission denied: Cannot configure the Stripe webhook'));
    const { container } = render(<StripeConnectionSettings />);
    await waitFor(() => expect(container.querySelector('#retry-webhook-config')).not.toBeNull());
    fireEvent.click(container.querySelector('#retry-webhook-config')!);
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Permission denied: Cannot configure the Stripe webhook'));
  });
});
