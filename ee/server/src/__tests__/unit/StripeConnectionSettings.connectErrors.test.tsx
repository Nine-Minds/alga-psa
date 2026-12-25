// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import StripeConnectionSettings from '@ee/components/settings/integrations/StripeConnectionSettings';

const mocks = vi.hoisted(() => ({
  connectStripeAction: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('react-hot-toast', () => ({ default: { error: mocks.toastError, success: vi.fn() } }));
vi.mock('@ee/lib/actions/payment-actions', () => ({
  getPaymentConfigAction: vi.fn(async () => ({ success: true, data: null })),
  connectStripeAction: mocks.connectStripeAction,
  disconnectStripeAction: vi.fn(),
  testStripeConnectionAction: vi.fn(),
  retryStripeWebhookConfigurationAction: vi.fn(),
}));
vi.mock('@ee/lib/actions/stripe-import-actions', () => ({
  previewStripeImportAction: vi.fn(),
  proposeStripeImportMatchesAction: vi.fn(),
  executeStripeImportAction: vi.fn(),
}));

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
  beforeEach(() => vi.clearAllMocks());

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
