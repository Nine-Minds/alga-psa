// @vitest-environment jsdom
//
// The contract dialog stays mounted between contracts (Contracts.tsx,
// ClientContractsTab.tsx), so unmounting never clears it: every per-contract
// pricing override has to leave with the form it was typed into. This suite
// edits an hourly preset's service rate and minimum billable time, cancels,
// and reopens — the next contract must start from the preset's own defaults.

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const actionMocks = vi.hoisted(() => ({
  getClientByIdForBilling: vi.fn(),
  getContractLinePresets: vi.fn(),
  getContractLinePresetServiceCounts: vi.fn(),
  getContractLinePresetServices: vi.fn(),
  getContractLinePresetFixedConfig: vi.fn(),
  saveQuickAddContract: vi.fn(),
  getServices: vi.fn(),
}));

vi.mock('@alga-psa/billing/actions/billingClientsActions', () => ({
  getClientByIdForBilling: actionMocks.getClientByIdForBilling,
}));

vi.mock('@alga-psa/billing/actions/contractLinePresetActions', () => ({
  getContractLinePresets: actionMocks.getContractLinePresets,
  getContractLinePresetServiceCounts: actionMocks.getContractLinePresetServiceCounts,
  getContractLinePresetServices: actionMocks.getContractLinePresetServices,
  getContractLinePresetFixedConfig: actionMocks.getContractLinePresetFixedConfig,
}));

vi.mock('@alga-psa/billing/actions/contractWizardActions', () => ({
  saveQuickAddContract: actionMocks.saveQuickAddContract,
}));

vi.mock('@alga-psa/billing/actions/billingProfileActions', () => ({
  getClientBillingProfilesForBilling: vi.fn(async () => []),
}));

vi.mock('@alga-psa/billing/actions/serviceActions', () => ({
  getServices: actionMocks.getServices,
}));

vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({
  useBillingFrequencyOptions: () => [{ value: 'monthly', label: 'Monthly' }],
  useContractLineTypeOptions: () => [{ value: 'Hourly', label: 'Hourly' }],
  useFormatContractLineType: () => (value?: string | null) => value ?? '',
  useFormatBillingFrequency: () => (value?: string | null) => value ?? '',
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      const template = typeof options?.defaultValue === 'string' ? options.defaultValue : key;
      return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        String(options?.[name] ?? `{{${name}}}`));
    },
  }),
}));

vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({
    money: (value: number) => `$${(value / 100).toFixed(2)}`,
    symbol: () => '$',
  }),
}));

vi.mock('@alga-psa/core', () => ({
  CURRENCY_OPTIONS: [{ value: 'USD', label: 'USD' }],
}));

vi.mock('@alga-psa/ui/context', () => ({
  useQuickAddClient: () => ({ renderQuickAddClient: () => null }),
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: { isOpen: boolean; children: React.ReactNode; footer?: React.ReactNode }) =>
    isOpen ? (
      <div data-testid="contract-dialog">
        {children}
        {footer}
      </div>
    ) : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ onSelect }: { onSelect: (id: string | null) => void }) => (
    <>
      <button type="button" data-testid="client-picker" onClick={() => onSelect('client-1')}>pick client</button>
      <button type="button" data-testid="other-client-picker" onClick={() => onSelect('client-2')}>pick another client</button>
    </>
  ),
}));

vi.mock('@alga-psa/ui/components/BillingProfilePicker', () => ({
  BillingProfilePicker: () => <div data-testid="billing-profile-picker" />,
}));

vi.mock('@alga-psa/ui/components/RadioGroup', () => ({
  RadioGroup: ({ options, disabled, onChange }: any) => <div>{options.map((option: any) =>
    <button type="button" key={option.value} disabled={disabled} onClick={() => onChange(option.value)}>{option.label}</button>)}</div>,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: () => <div data-testid="custom-select" />,
}));

vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({ onChange }: { onChange: (date: Date | undefined) => void }) => (
    <button type="button" data-testid="date-picker" onClick={() => onChange(new Date('2026-03-01T00:00:00Z'))}>
      pick date
    </button>
  ),
}));

vi.mock('@alga-psa/ui/components/Tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: () => <div data-testid="switch" />,
}));

vi.mock('@alga-psa/ui/components/Checkbox', () => ({
  Checkbox: ({ id, checked, onChange }: { id?: string; checked?: boolean; onChange?: () => void }) => (
    <input type="checkbox" id={id} checked={!!checked} onChange={onChange} />
  ),
}));

vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));

const hourlyPreset = {
  preset_id: 'preset-hourly',
  preset_name: 'Hourly Support',
  contract_line_type: 'Hourly',
  billing_frequency: 'monthly',
  minimum_billable_time: 15,
  round_up_to_nearest: 15,
};

const hourlyPresetServices = [
  { preset_id: 'preset-hourly', service_id: 'svc-eng', custom_rate: 8500 },
];

const { ContractDialog } = await import('../src/components/billing-dashboard/contracts/ContractDialog');

const openDialog = async () => {
  fireEvent.click(screen.getByText('Quick Add Contract'));
  await screen.findByText('Hourly Support');
};

const expandPreset = async (expectedFetches: number) => {
  fireEvent.click(screen.getByText('Hourly Support'));
  await waitFor(() => {
    expect(actionMocks.getContractLinePresetServices).toHaveBeenCalledTimes(expectedFetches);
  });
  await screen.findByText('Senior Engineer');
};

const rateInput = () => document.getElementById('hourly-rate-preset-hourly-svc-eng') as HTMLInputElement;
const minimumInput = () => document.getElementById('min-billable-preset-hourly') as HTMLInputElement;

describe('ContractDialog preset override reset', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actionMocks.getClientByIdForBilling.mockResolvedValue(
      { client_id: 'client-1', client_name: 'Emerald City', default_currency_code: 'USD', billing_cycle: 'monthly' },
    );
    actionMocks.getContractLinePresets.mockResolvedValue([hourlyPreset]);
    actionMocks.getContractLinePresetServiceCounts.mockResolvedValue({ 'preset-hourly': 1 });
    actionMocks.getContractLinePresetServices.mockResolvedValue(hourlyPresetServices);
    actionMocks.getContractLinePresetFixedConfig.mockResolvedValue(null);
    actionMocks.getServices.mockResolvedValue({
      services: [{ service_id: 'svc-eng', service_name: 'Senior Engineer', default_rate: 8500 }],
    });
    actionMocks.saveQuickAddContract.mockResolvedValue({ contract_id: 'contract-1', contract_line_ids: ['line-1'] });
  });

  const renderDialog = () =>
    render(
      <ContractDialog
        onContractSaved={vi.fn()}
        triggerButton={<button type="button">Quick Add Contract</button>}
      />,
    );

  const editOverridesThenCancel = async () => {
    await openDialog();
    await expandPreset(1);

    const rate = rateInput();
    fireEvent.change(rate, { target: { value: '250.00' } });
    fireEvent.blur(rate);

    const minimum = minimumInput();
    fireEvent.change(minimum, { target: { value: '60' } });
    fireEvent.blur(minimum);

    // The edits landed on this contract's form...
    expect(rateInput().value).toBe('250.00');
    expect(minimumInput().value).toBe('60');

    // ...and are abandoned with it.
    fireEvent.click(document.getElementById('cancel-contract-btn')!);
  };

  it('requires a new frequency choice after changing the selected client', async () => {
    actionMocks.getContractLinePresets.mockResolvedValue([{ ...hourlyPreset, billing_frequency: 'quarterly', cadence_owner: 'client' }]);
    actionMocks.getClientByIdForBilling.mockImplementation(async (id) => ({
      client_id: id, client_name: id, default_currency_code: 'USD',
      billing_cycle: id === 'client-1' ? 'monthly' : 'annually',
    }));
    renderDialog();
    await openDialog();
    fireEvent.change(document.getElementById('contract-name')!, { target: { value: 'Changed client' } });
    fireEvent.click(screen.getByTestId('client-picker'));
    fireEvent.click(screen.getAllByTestId('date-picker')[0]);
    fireEvent.click(document.getElementById('preset-preset-hourly')!);
    const firstChoice = await screen.findByText('Bill every monthly (client schedule)');
    await waitFor(() => expect((firstChoice as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(firstChoice);
    fireEvent.click(screen.getByTestId('other-client-picker'));
    const newChoice = await screen.findByText('Bill every annually (client schedule)');
    fireEvent.submit(document.getElementById('contract-dialog-form')!);
    expect(actionMocks.saveQuickAddContract).not.toHaveBeenCalled();
    fireEvent.click(newChoice);
    fireEvent.submit(document.getElementById('contract-dialog-form')!);
    await waitFor(() => expect(actionMocks.saveQuickAddContract).toHaveBeenCalledTimes(1));
    expect(actionMocks.saveQuickAddContract.mock.calls[0][0]).toMatchObject({
      client_id: 'client-2', preset_lines: [{ preset_id: 'preset-hourly', overrides: { divergent_frequency_resolution: 'client-period' } }],
    });
  });

  it('cannot write a header when the client lookup fails', async () => {
    actionMocks.getClientByIdForBilling.mockRejectedValue(new Error('Lookup failed'));
    renderDialog();
    await openDialog();
    fireEvent.change(document.getElementById('contract-name')!, { target: { value: 'Cannot save' } });
    fireEvent.click(screen.getByTestId('client-picker'));
    fireEvent.click(screen.getAllByTestId('date-picker')[0]);
    await waitFor(() => expect(actionMocks.getClientByIdForBilling).toHaveBeenCalled());
    expect((document.getElementById('save-contract-btn') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(document.getElementById('contract-dialog-form')!);
    expect(actionMocks.saveQuickAddContract).not.toHaveBeenCalled();
  });

  it('applies no overrides from an earlier contract when the preset is reselected', async () => {
    renderDialog();
    await editOverridesThenCancel();

    await openDialog();

    fireEvent.click(document.getElementById('preset-preset-hourly')!);
    fireEvent.change(document.getElementById('contract-name')!, { target: { value: 'Second Contract' } });
    fireEvent.click(screen.getByTestId('client-picker'));
    fireEvent.click(screen.getAllByTestId('date-picker')[0]);

    await waitFor(() => expect((document.getElementById('save-contract-btn') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.submit(document.getElementById('contract-dialog-form')!);

    await waitFor(() => {
      expect(actionMocks.saveQuickAddContract).toHaveBeenCalledTimes(1);
    });

    const [submission] = actionMocks.saveQuickAddContract.mock.calls[0];
    expect(submission.preset_lines).toEqual([{ preset_id: 'preset-hourly', overrides: undefined }]);
  });

  it('re-initializes the preset inputs from preset defaults on the next expand', async () => {
    renderDialog();
    await editOverridesThenCancel();

    await openDialog();
    await expandPreset(2);

    expect(rateInput().value).toBe('85.00');
    expect(minimumInput().value).toBe('15');
  });

  it.each([
    { field: 'minimum_billable_time', inputId: 'min-billable-preset-hourly', value: 0 },
    { field: 'minimum_billable_time', inputId: 'min-billable-preset-hourly', value: 60 },
    { field: 'round_up_to_nearest', inputId: 'round-up-preset-hourly', value: 0 },
    { field: 'round_up_to_nearest', inputId: 'round-up-preset-hourly', value: 30 },
  ])('copies only the edited hourly field $field=$value', async ({ field, inputId, value }) => {
    renderDialog();
    await openDialog();
    await expandPreset(1);

    const input = document.getElementById(inputId)!;
    fireEvent.change(input, { target: { value: String(value) } });
    fireEvent.blur(input);
    fireEvent.click(document.getElementById('preset-preset-hourly')!);
    fireEvent.change(document.getElementById('contract-name')!, { target: { value: 'Edited Contract' } });
    fireEvent.click(screen.getByTestId('client-picker'));
    fireEvent.click(screen.getAllByTestId('date-picker')[0]);

    await waitFor(() => expect((document.getElementById('save-contract-btn') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.submit(document.getElementById('contract-dialog-form')!);

    await waitFor(() => expect(actionMocks.saveQuickAddContract).toHaveBeenCalledTimes(1));
    expect(actionMocks.saveQuickAddContract.mock.calls[0][0].preset_lines).toEqual([
      { preset_id: 'preset-hourly', overrides: { [field]: value } },
    ]);
  });
});
