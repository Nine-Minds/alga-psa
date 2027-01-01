/* @vitest-environment jsdom */

import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const getDefaultBillingSettings = vi.fn();
const updateDefaultBillingSettings = vi.fn();
const getBillingPaymentTerms = vi.fn();
const saveBillingPaymentTerm = vi.fn();
const reorderBillingPaymentTerms = vi.fn();
const getUnrecognizedPaymentTerms = vi.fn();
const mapUnrecognizedPaymentTerm = vi.fn();
const handleError = vi.fn();
const toastSuccess = vi.fn();

vi.mock('../../../actions/billingSettingsActions', () => ({
  getBillingPaymentTerms: (...args: unknown[]) => getBillingPaymentTerms(...(args as [])),
  saveBillingPaymentTerm: (...args: unknown[]) => saveBillingPaymentTerm(...(args as [])),
  reorderBillingPaymentTerms: (...args: unknown[]) => reorderBillingPaymentTerms(...(args as [])),
  getUnrecognizedPaymentTerms: (...args: unknown[]) => getUnrecognizedPaymentTerms(...(args as [])),
  mapUnrecognizedPaymentTerm: (...args: unknown[]) => mapUnrecognizedPaymentTerm(...(args as [])),
  getDefaultBillingSettings: (...args: unknown[]) => getDefaultBillingSettings(...(args as [])),
  updateDefaultBillingSettings: (...args: unknown[]) => updateDefaultBillingSettings(...(args as [])),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string; clients?: number; profiles?: number }) => {
      let text = opts?.defaultValue ?? key;
      if (opts?.clients !== undefined) text = text.replace('{{clients}}', String(opts.clients));
      if (opts?.profiles !== undefined) text = text.replace('{{profiles}}', String(opts.profiles));
      return text;
    },
  }),
}));

vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  handleError: (...args: unknown[]) => handleError(...args),
  getErrorMessage: () => 'error',
  isActionPermissionError: (value: unknown) =>
    typeof value === 'object' && value !== null && 'permissionError' in value,
  isActionMessageError: (value: unknown) =>
    typeof value === 'object' && value !== null && 'actionError' in value,
}));

vi.mock('react-hot-toast', () => ({
  default: { success: (...args: unknown[]) => toastSuccess(...args), error: vi.fn() },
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

import { builtInTerms } from '@alga-psa/shared/billingClients/paymentTermRules';
import DefaultPaymentTermsSettings from './DefaultPaymentTermsSettings';

describe('DefaultPaymentTermsSettings', () => {
  const defaultCatalog = () => [...builtInTerms];

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  const setupDefaults = (overrides?: {
    settings?: unknown;
    catalog?: unknown;
    unrecognized?: unknown;
  }) => {
    getDefaultBillingSettings.mockResolvedValue(overrides?.settings ?? { defaultPaymentTerms: null });
    getBillingPaymentTerms.mockResolvedValue(overrides?.catalog ?? defaultCatalog());
    getUnrecognizedPaymentTerms.mockResolvedValue(overrides?.unrecognized ?? []);
  };

  it('shows Net 30 when the tenant has no default and hides legacy mapper when clean', async () => {
    setupDefaults();
    render(<DefaultPaymentTermsSettings />);
    await waitFor(() => expect(getDefaultBillingSettings).toHaveBeenCalled());
    expect((screen.getByTestId('default-payment-terms-select') as HTMLSelectElement).value).toBe('net_30');
    expect(screen.queryByText('Unrecognized legacy payment terms')).toBeNull();
  });

  it('previews calendar rules before saving', async () => {
    setupDefaults();
    render(<DefaultPaymentTermsSettings />);
    await waitFor(() => expect(getBillingPaymentTerms).toHaveBeenCalled());
    await userEvent.click(screen.getByText('namedTerms.add'));
    await userEvent.selectOptions(screen.getByTestId('payment-term-kind'), 'next_month_day');
    const date = screen.getByRole('combobox', { name: 'namedTerms.issue' });
    fireEvent.change(date, { target: { value: '02/15/2027' } });
    fireEvent.blur(date);
    expect(screen.getByText('namedTerms.calculated 2027-03-20')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.queryByText(/namedTerms.calculated/)).toBeNull();
  });

  it('ignores a load that resolves after unmount', async () => {
    let resolveLoad!: (value: unknown) => void;
    getDefaultBillingSettings.mockReturnValue(new Promise((resolve) => { resolveLoad = resolve; }));
    getBillingPaymentTerms.mockResolvedValue(defaultCatalog());
    getUnrecognizedPaymentTerms.mockResolvedValue([]);
    const { unmount } = render(<DefaultPaymentTermsSettings />);
    await waitFor(() => expect(getDefaultBillingSettings).toHaveBeenCalled());
    unmount();

    resolveLoad({ permissionError: 'denied' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(handleError).not.toHaveBeenCalled();
  });

  it('ignores a load that rejects after unmount', async () => {
    let rejectLoad!: (reason: unknown) => void;
    getDefaultBillingSettings.mockReturnValue(new Promise((_, reject) => { rejectLoad = reject; }));
    getBillingPaymentTerms.mockResolvedValue(defaultCatalog());
    getUnrecognizedPaymentTerms.mockResolvedValue([]);
    const { unmount } = render(<DefaultPaymentTermsSettings />);
    await waitFor(() => expect(getDefaultBillingSettings).toHaveBeenCalled());
    unmount();

    rejectLoad(new Error('late failure'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(handleError).not.toHaveBeenCalled();
  });

  it('saves only defaultPaymentTerms', async () => {
    setupDefaults({ settings: { defaultPaymentTerms: 'net_7', defaultCurrencyCode: 'USD' } });
    updateDefaultBillingSettings.mockResolvedValue({ success: true });
    render(<DefaultPaymentTermsSettings />);
    await waitFor(() =>
      expect((screen.getByTestId('default-payment-terms-select') as HTMLSelectElement).value).toBe('net_7'),
    );

    await userEvent.selectOptions(screen.getByTestId('default-payment-terms-select'), 'net_14');
    await userEvent.click(document.querySelector('[data-automation-id="save-default-payment-terms"]') as HTMLElement);

    await waitFor(() => expect(updateDefaultBillingSettings).toHaveBeenCalledTimes(1));
    expect(updateDefaultBillingSettings).toHaveBeenCalledWith({ defaultPaymentTerms: 'net_14' });
    expect(toastSuccess).toHaveBeenCalled();
  });

  it('reports an action error without a success toast', async () => {
    setupDefaults();
    updateDefaultBillingSettings.mockResolvedValue({ actionError: 'invalid' });
    render(<DefaultPaymentTermsSettings />);
    await waitFor(() => expect(getDefaultBillingSettings).toHaveBeenCalled());
    await userEvent.click(document.querySelector('[data-automation-id="save-default-payment-terms"]') as HTMLElement);
    await waitFor(() => expect(handleError).toHaveBeenCalled());
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('reorders active custom terms via move-up/move-down buttons and respects boundaries', async () => {
    const termA = { id: '11111111-1111-4111-8111-111111111111', name: 'Alpha 20', active: true, sortOrder: 1, rule: { kind: 'days' as const, days: 20 } };
    const termB = { id: '22222222-2222-4222-8222-222222222222', name: 'Beta 45', active: true, sortOrder: 2, rule: { kind: 'days' as const, days: 45 } };
    setupDefaults({ catalog: [...builtInTerms, termA, termB] });
    reorderBillingPaymentTerms.mockResolvedValue([...builtInTerms, { ...termB, sortOrder: 1 }, { ...termA, sortOrder: 2 }]);

    render(<DefaultPaymentTermsSettings />);
    await waitFor(() => expect(document.getElementById(`move-down-term-${termA.id}`)).toBeTruthy());

    const moveUpA = document.getElementById(`move-up-term-${termA.id}`) as HTMLButtonElement;
    const moveDownA = document.getElementById(`move-down-term-${termA.id}`) as HTMLButtonElement;
    const moveDownB = document.getElementById(`move-down-term-${termB.id}`) as HTMLButtonElement;
    expect(moveUpA.disabled).toBe(true);
    expect(moveDownA.disabled).toBe(false);
    expect(moveDownB.disabled).toBe(true);

    await userEvent.click(moveDownA);
    await waitFor(() => expect(reorderBillingPaymentTerms).toHaveBeenCalledWith([termB.id, termA.id]));

    // After swap, Beta 45 is first (move-up disabled) and Alpha 20 is last (move-down disabled).
    await waitFor(() => {
      expect((document.getElementById(`move-up-term-${termB.id}`) as HTMLButtonElement).disabled).toBe(true);
      expect((document.getElementById(`move-down-term-${termA.id}`) as HTMLButtonElement).disabled).toBe(true);
    });
  });

  it('shows an error alert when reordering fails', async () => {
    const termA = { id: '11111111-1111-4111-8111-111111111111', name: 'Alpha 20', active: true, sortOrder: 1, rule: { kind: 'days' as const, days: 20 } };
    const termB = { id: '22222222-2222-4222-8222-222222222222', name: 'Beta 45', active: true, sortOrder: 2, rule: { kind: 'days' as const, days: 45 } };
    setupDefaults({ catalog: [...builtInTerms, termA, termB] });
    reorderBillingPaymentTerms.mockResolvedValue({ permissionError: 'denied' });

    render(<DefaultPaymentTermsSettings />);
    await waitFor(() => expect(document.getElementById(`move-down-term-${termA.id}`)).toBeTruthy());
    await userEvent.click(document.getElementById(`move-down-term-${termA.id}`) as HTMLButtonElement);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('error'));
  });

  it('keeps an archived active tenant default visibly marked (Archived) in the picker', async () => {
    const custom = { id: '33333333-3333-4333-8333-333333333333', name: 'Custom 25', active: true, sortOrder: 1, rule: { kind: 'days' as const, days: 25 } };
    setupDefaults({
      settings: { defaultPaymentTerms: custom.id },
      catalog: [...builtInTerms, custom],
    });
    saveBillingPaymentTerm.mockResolvedValue([...builtInTerms, { ...custom, active: false }]);

    render(<DefaultPaymentTermsSettings />);
    await waitFor(() =>
      expect((screen.getByTestId('default-payment-terms-select') as HTMLSelectElement).value).toBe(custom.id),
    );

    await userEvent.click(document.getElementById(`archive-term-${custom.id}`) as HTMLButtonElement);
    await waitFor(() => expect(saveBillingPaymentTerm).toHaveBeenCalledWith({ id: custom.id, archive: true }));

    const select = screen.getByTestId('default-payment-terms-select') as HTMLSelectElement;
    expect(select.value).toBe(custom.id);
    const selectedOption = Array.from(select.options).find(opt => opt.value === custom.id);
    expect(selectedOption?.textContent).toBe('Custom 25 (Archived)');
  });

  it('renders and maps unrecognized legacy terms to active terms or clears to inherit default', async () => {
    const customActive = { id: '44444444-4444-4444-8444-444444444444', name: 'Net 45', active: true, sortOrder: 1, rule: { kind: 'days' as const, days: 45 } };
    const customArchived = { id: '55555555-5555-4555-8555-555555555555', name: 'Old Term', active: false, sortOrder: 2, rule: { kind: 'days' as const, days: 60 } };
    setupDefaults({
      catalog: [...builtInTerms, customActive, customArchived],
      unrecognized: [
        { value: 'Net 45 days', clientCount: 3, billingProfileCount: 1 },
        { value: 'COD', clientCount: 1, billingProfileCount: 0 },
      ],
    });
    mapUnrecognizedPaymentTerm
      .mockResolvedValueOnce({
        updatedClients: 3,
        updatedBillingProfiles: 1,
        unrecognized: [{ value: 'COD', clientCount: 1, billingProfileCount: 0 }],
      })
      .mockResolvedValueOnce({
        updatedClients: 1,
        updatedBillingProfiles: 0,
        unrecognized: [],
      });

    render(<DefaultPaymentTermsSettings />);
    await waitFor(() => expect(screen.getByText('Net 45 days')).toBeTruthy());
    expect(screen.getByText('3 clients, 1 billing profiles')).toBeTruthy();

    // Archived custom terms must not appear as map targets.
    const firstTarget = screen.getByTestId('legacy-term-target-0') as HTMLSelectElement;
    expect(Array.from(firstTarget.options).some(opt => opt.value === customArchived.id)).toBe(false);
    expect(Array.from(firstTarget.options).some(opt => opt.value === customActive.id)).toBe(true);

    // Map "Net 45 days" -> customActive
    await userEvent.selectOptions(firstTarget, customActive.id);
    await userEvent.click(document.getElementById('legacy-term-map-0') as HTMLButtonElement);
    await waitFor(() =>
      expect(mapUnrecognizedPaymentTerm).toHaveBeenCalledWith({
        legacyValue: 'Net 45 days',
        targetTermId: customActive.id,
      }),
    );
    await waitFor(() => expect(screen.queryByText('Net 45 days')).toBeNull());
    expect(toastSuccess).toHaveBeenCalled();

    // Clear "COD" -> null (inherit default)
    const remainingTarget = screen.getByTestId('legacy-term-target-0') as HTMLSelectElement;
    await userEvent.selectOptions(remainingTarget, '__clear__');
    await userEvent.click(document.getElementById('legacy-term-map-0') as HTMLButtonElement);
    await waitFor(() =>
      expect(mapUnrecognizedPaymentTerm).toHaveBeenCalledWith({
        legacyValue: 'COD',
        targetTermId: null,
      }),
    );
    await waitFor(() => expect(screen.queryByText('Unrecognized legacy payment terms')).toBeNull());
  });
});
