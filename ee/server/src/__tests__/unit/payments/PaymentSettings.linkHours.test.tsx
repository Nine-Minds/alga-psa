/* @vitest-environment jsdom */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));
vi.mock('@ee/lib/actions/payment-actions', () => ({
  getPaymentConfigAction: actions.get,
  updatePaymentSettingsAction: actions.update,
  connectStripeAction: vi.fn(),
  disconnectStripeAction: vi.fn(),
  testStripeConnectionAction: vi.fn(),
  retryStripeWebhookConfigurationAction: vi.fn(),
}));
const t = (key: string) => key;
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useTranslation: () => ({ t }),
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));

import { PaymentSettings } from '@ee/components/settings/billing/PaymentSettings';

afterEach(cleanup);

it('emptied payment link hours stay empty while typing and come back as 168', async () => {
  actions.get.mockResolvedValue({
    success: true,
    data: { is_enabled: true, publishable_key: 'pk_test_1', settings: { paymentLinkExpirationHours: 50 } },
  });
  actions.update.mockImplementation(async (settings) => ({ success: true, data: settings }));
  render(<PaymentSettings />);

  const hours = (await screen.findByDisplayValue('50')) as HTMLInputElement;
  fireEvent.change(hours, { target: { value: '' } });
  expect(hours.value).toBe('');
  fireEvent.blur(hours);
  expect(hours.value).toBe('168');
  fireEvent.change(hours, { target: { value: '36' } });
  fireEvent.blur(hours);
  expect(hours.value).toBe('36');
  fireEvent.click(document.getElementById('save-payment-settings')!);
  await waitFor(() => expect(actions.update).toHaveBeenCalledWith(
    expect.objectContaining({ paymentLinkExpirationHours: 36 }),
  ));
});
