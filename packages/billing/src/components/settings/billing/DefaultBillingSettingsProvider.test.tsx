/* @vitest-environment jsdom */

/**
 * Billing → General carries eight cards and every one of them read the same
 * tenant billing settings row for itself. Next runs a page's server actions
 * strictly one at a time, each paying 65–140 ms of auth and tenant context
 * before it reads anything, so opening the tab spent its first couple of
 * seconds fetching one row over and over (fourteen times as measured in
 * production, the repeats coming from loads that listed a per-render `t` as a
 * dependency).
 *
 * The provider reads it once for the tab; the cards keep their own saves, and
 * what one saves is what the next card to read the snapshot sees.
 */

import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const getDefaultBillingSettings = vi.fn();
const updateDefaultBillingSettings = vi.fn();

vi.mock('../../../actions/billingSettingsActions', () => ({
  getDefaultBillingSettings: (...args: unknown[]) => getDefaultBillingSettings(...(args as [])),
  updateDefaultBillingSettings: (...args: unknown[]) => updateDefaultBillingSettings(...(args as [])),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  }),
}));

vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  handleError: vi.fn(),
  getErrorMessage: () => 'error',
  isActionPermissionError: (value: unknown) =>
    typeof value === 'object' && value !== null && 'permissionError' in value,
  isActionMessageError: (value: unknown) =>
    typeof value === 'object' && value !== null && 'actionError' in value,
}));

vi.mock('react-hot-toast', () => ({
  default: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, options, onValueChange, disabled }: any) => (
    <select data-testid={id} value={value} disabled={!!disabled} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: { value: string; label: string }) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({
  default: ({ id, value, onValueChange }: any) => (
    <input data-testid={id} value={value} onChange={(event) => onValueChange(event.target.value)} />
  ),
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ id, value, onChange }: any) => (
    <input data-testid={id} value={value} onChange={onChange} />
  ),
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children }: any) => <label>{children}</label>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ id, children, onClick, disabled }: any) => (
    <button id={id} data-testid={id} onClick={onClick} disabled={!!disabled}>{children}</button>
  ),
}));

const { DefaultBillingSettingsProvider, useDefaultBillingSettings } = await import('./DefaultBillingSettingsProvider');
const { default: DefaultCurrencySettings } = await import('./DefaultCurrencySettings');
const { default: DefaultPaymentTermsSettings } = await import('./DefaultPaymentTermsSettings');
const { default: QuoteSettings } = await import('./QuoteSettings');

/**
 * A ninth reader, consuming the shared settings exactly as every card does, so
 * the test can watch what a sibling card's save leaves behind.
 */
function SiblingProbe() {
  const { load, version } = useDefaultBillingSettings();
  const [terms, setTerms] = React.useState<string>('');
  React.useEffect(() => {
    void load().then((settings: any) => setTerms(settings?.defaultPaymentTerms ?? 'unset'));
  }, [load, version]);
  return <span data-testid="sibling-terms">{terms}</span>;
}

function renderGeneralTab() {
  return render(
    <DefaultBillingSettingsProvider>
      <DefaultCurrencySettings />
      <DefaultPaymentTermsSettings />
      <QuoteSettings />
      <SiblingProbe />
    </DefaultBillingSettingsProvider>,
  );
}

describe('Billing → General shared settings load', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('reads the settings once for the whole tab', async () => {
    getDefaultBillingSettings.mockResolvedValue({
      defaultCurrencyCode: 'AUD',
      defaultPaymentTerms: 'net_7',
      defaultQuoteValidityDays: 15,
    });

    renderGeneralTab();

    await waitFor(() => expect(screen.getByTestId('sibling-terms').textContent).toBe('net_7'));
    // Every card shows its own value from that one read.
    expect((screen.getByTestId('default-currency-code') as HTMLInputElement).value).toBe('AUD');
    expect((screen.getByTestId('default-payment-terms-select') as HTMLSelectElement).value).toBe('net_7');
    expect((screen.getByTestId('default-quote-validity-days') as HTMLInputElement).value).toBe('15');
    expect(getDefaultBillingSettings).toHaveBeenCalledTimes(1);
  });

  it('reflects one card\u2019s save in the others without another read', async () => {
    getDefaultBillingSettings.mockResolvedValue({
      defaultCurrencyCode: 'USD',
      defaultPaymentTerms: 'net_7',
      defaultQuoteValidityDays: 15,
    });
    updateDefaultBillingSettings.mockResolvedValue({ success: true });

    renderGeneralTab();
    await waitFor(() => expect(screen.getByTestId('sibling-terms').textContent).toBe('net_7'));

    await userEvent.selectOptions(screen.getByTestId('default-payment-terms-select'), 'net_14');
    await userEvent.click(screen.getByTestId('save-default-payment-terms'));

    await waitFor(() => expect(screen.getByTestId('sibling-terms').textContent).toBe('net_14'));
    expect(updateDefaultBillingSettings).toHaveBeenCalledWith({ defaultPaymentTerms: 'net_14' });
    expect(getDefaultBillingSettings).toHaveBeenCalledTimes(1);
  });

  it('leaves a card rendered on its own to load for itself', async () => {
    getDefaultBillingSettings.mockResolvedValue({ defaultPaymentTerms: 'net_30' });

    render(<DefaultPaymentTermsSettings />);

    await waitFor(() => expect(getDefaultBillingSettings).toHaveBeenCalledTimes(1));
    expect((screen.getByTestId('default-payment-terms-select') as HTMLSelectElement).value).toBe('net_30');
  });
});
