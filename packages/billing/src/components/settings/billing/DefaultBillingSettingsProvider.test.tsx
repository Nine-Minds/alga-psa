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
 * what one saves is what the next card to read the snapshot sees. What a save
 * must *not* do is make the cards already on screen re-read: each of them used
 * to load once, on mount, and re-loading would wipe a neighbour's half-typed
 * edit.
 */

import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { builtInTerms } from '@alga-psa/shared/billingClients/paymentTermRules';

const getDefaultBillingSettings = vi.fn();
const updateDefaultBillingSettings = vi.fn();

vi.mock('../../../actions/billingSettingsActions', () => ({
  getBillingPaymentTerms: async () => builtInTerms,
  getUnrecognizedPaymentTerms: async () => [],
  getDefaultBillingSettings: (...args: unknown[]) => getDefaultBillingSettings(...(args as [])),
  updateDefaultBillingSettings: (...args: unknown[]) => updateDefaultBillingSettings(...(args as [])),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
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
 * the test can watch what the shared snapshot holds — including when it is
 * mounted after a sibling card has saved.
 */
function SiblingProbe() {
  const { load } = useDefaultBillingSettings();
  const [terms, setTerms] = React.useState<string>('');
  React.useEffect(() => {
    void load().then((settings: any) => setTerms(settings?.defaultPaymentTerms ?? 'unset'));
  }, [load]);
  return <span data-testid="sibling-terms">{terms}</span>;
}

function generalTab({ withProbe = true }: { withProbe?: boolean } = {}) {
  return (
    <DefaultBillingSettingsProvider>
      <DefaultCurrencySettings />
      <DefaultPaymentTermsSettings />
      <QuoteSettings />
      {withProbe ? <SiblingProbe /> : null}
    </DefaultBillingSettingsProvider>
  );
}

function renderGeneralTab(options?: { withProbe?: boolean }) {
  return render(generalTab(options));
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
    await waitFor(() => expect((screen.getByTestId('default-quote-validity-days') as HTMLInputElement).value).toBe('15'));
    expect(getDefaultBillingSettings).toHaveBeenCalledTimes(1);
  });

  it('hands the saved value to the next card to read the snapshot', async () => {
    getDefaultBillingSettings.mockResolvedValue({
      defaultCurrencyCode: 'USD',
      defaultPaymentTerms: 'net_7',
      defaultQuoteValidityDays: 15,
    });
    updateDefaultBillingSettings.mockResolvedValue({ success: true });

    // The late reader stands in for any card that reads the snapshot after the
    // save \u2014 it must never be handed the value the save replaced.
    const { rerender } = renderGeneralTab({ withProbe: false });
    await waitFor(() =>
      expect((screen.getByTestId('default-payment-terms-select') as HTMLSelectElement).value).toBe('net_7'));

    await userEvent.selectOptions(screen.getByTestId('default-payment-terms-select'), 'net_14');
    await userEvent.click(screen.getByTestId('save-default-payment-terms'));
    await waitFor(() => expect(updateDefaultBillingSettings).toHaveBeenCalledWith({ defaultPaymentTerms: 'net_14' }));

    rerender(generalTab());

    await waitFor(() => expect(screen.getByTestId('sibling-terms').textContent).toBe('net_14'));
    expect(getDefaultBillingSettings).toHaveBeenCalledTimes(1);
  });

  it('leaves a sibling\u2019s unsaved edit alone when one card saves', async () => {
    getDefaultBillingSettings.mockResolvedValue({
      defaultCurrencyCode: 'USD',
      defaultPaymentTerms: 'net_7',
      defaultQuoteValidityDays: 15,
    });
    updateDefaultBillingSettings.mockResolvedValue({ success: true });

    renderGeneralTab();
    await waitFor(() => expect(screen.getByTestId('sibling-terms').textContent).toBe('net_7'));

    // Half-finished work in one card\u2026
    const validityDays = screen.getByTestId('default-quote-validity-days') as HTMLInputElement;
    await userEvent.clear(validityDays);
    await userEvent.type(validityDays, '45');

    // \u2026while another card saves.
    await userEvent.selectOptions(screen.getByTestId('default-payment-terms-select'), 'net_14');
    await userEvent.click(screen.getByTestId('save-default-payment-terms'));
    await waitFor(() => expect(updateDefaultBillingSettings).toHaveBeenCalledWith({ defaultPaymentTerms: 'net_14' }));

    expect((screen.getByTestId('default-quote-validity-days') as HTMLInputElement).value).toBe('45');
    expect(getDefaultBillingSettings).toHaveBeenCalledTimes(1);
  });

  it('lets the next card retry a read that failed', async () => {
    getDefaultBillingSettings.mockRejectedValueOnce(new Error('connection lost'));
    getDefaultBillingSettings.mockResolvedValue({ defaultPaymentTerms: 'net_30' });

    const { rerender } = renderGeneralTab({ withProbe: false });
    await waitFor(() => expect(getDefaultBillingSettings).toHaveBeenCalledTimes(1));

    // A read that failed once must not become the answer the whole tab lives
    // with: the next card to ask goes to the server again.
    rerender(generalTab());
    await waitFor(() => expect(screen.getByTestId('sibling-terms').textContent).toBe('net_30'));
  });

  it('leaves a card rendered on its own to load for itself', async () => {
    getDefaultBillingSettings.mockResolvedValue({ defaultPaymentTerms: 'net_30' });

    render(<DefaultPaymentTermsSettings />);

    await waitFor(() => expect(getDefaultBillingSettings).toHaveBeenCalledTimes(1));
    expect((screen.getByTestId('default-payment-terms-select') as HTMLSelectElement).value).toBe('net_30');
  });
});
