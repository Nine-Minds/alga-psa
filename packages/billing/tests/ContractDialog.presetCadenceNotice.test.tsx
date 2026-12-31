// @vitest-environment jsdom
//
// Quick add describes the schedule its lines will bill on. A quarterly
// client-cadence preset sent to the contract's own schedule is copied as a
// contract-cadence quarterly line (contractLinePresetCopyService), so the notice
// "Lines follow the client's billing schedule (monthly)" would describe the
// opposite of what the operator just asked for. The notice has to follow the
// RESOLVED selection, not the preset's stored cadence owner.

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
  useContractLineTypeOptions: () => [{ value: 'Fixed', label: 'Fixed' }],
  useFormatContractLineType: () => (value?: string | null) => value ?? '',
  useFormatBillingFrequency: () => (value?: string | null) => value ?? '',
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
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
    isOpen ? <div data-testid="contract-dialog">{children}{footer}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ onSelect }: { onSelect: (id: string | null) => void }) => (
    <button type="button" data-testid="client-picker" onClick={() => onSelect('client-1')}>pick client</button>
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

/** Authored "quarterly, 900.00" on the client's schedule — the divergent copy. */
const quarterlyPreset = {
  preset_id: 'preset-quarterly',
  preset_name: 'Quarterly Bundle',
  contract_line_type: 'Fixed',
  billing_frequency: 'quarterly',
  cadence_owner: 'client',
};

/** Already on the contract's own schedule: the notice was never true for it. */
const contractCadencePreset = {
  preset_id: 'preset-contract',
  preset_name: 'Anniversary Bundle',
  contract_line_type: 'Fixed',
  billing_frequency: 'annually',
  cadence_owner: 'contract',
};

const { ContractDialog } = await import('../src/components/billing-dashboard/contracts/ContractDialog');

const notice = () => document.querySelector('[data-automation-id="contract-dialog-client-cadence-frequency"]');

const selectPreset = async (presetId: string) => {
  const loadsBefore = actionMocks.getContractLinePresetFixedConfig.mock.calls.length;
  const checkbox = await waitFor(() => {
    const found = document.getElementById(`preset-${presetId}`) as HTMLInputElement | null;
    if (!found) throw new Error(`preset ${presetId} not rendered`);
    return found;
  });
  fireEvent.click(checkbox);
  // The rate the choice quotes is only ready once the preset's details land.
  await waitFor(() => expect(actionMocks.getContractLinePresetFixedConfig.mock.calls.length)
    .toBe(loadsBefore + 1));
};

const openDialog = async () => {
  render(<ContractDialog onContractSaved={vi.fn()} isOpen onOpenChange={vi.fn()} />);
  await screen.findByTestId('contract-dialog');
  fireEvent.click(screen.getByTestId('client-picker'));
  await waitFor(() => expect(actionMocks.getClientByIdForBilling).toHaveBeenCalled());
};

describe('ContractDialog client-cadence notice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actionMocks.getClientByIdForBilling.mockResolvedValue(
      { client_id: 'client-1', client_name: 'Emerald City', default_currency_code: 'USD', billing_cycle: 'monthly' },
    );
    actionMocks.getContractLinePresets.mockResolvedValue([quarterlyPreset, contractCadencePreset]);
    actionMocks.getContractLinePresetServiceCounts.mockResolvedValue({});
    actionMocks.getContractLinePresetServices.mockResolvedValue([]);
    actionMocks.getContractLinePresetFixedConfig.mockResolvedValue({ base_rate: 90000 });
    actionMocks.getServices.mockResolvedValue({ services: [] });
  });
  afterEach(() => cleanup());

  it('stops claiming the client schedule once a divergent preset is sent to the contract cadence', async () => {
    await openDialog();
    await selectPreset('preset-quarterly');

    // Undecided: the choice below owns the answer, so no schedule is claimed.
    expect(notice()).toBeNull();

    fireEvent.click(screen.getByText("Bill bundle $900.00 quarterly on the contract’s own schedule"));

    // This line will be copied as a quarterly CONTRACT-cadence line, so nothing
    // on this screen may say it follows the client's monthly schedule.
    await waitFor(() => expect(screen.getByText("Bill bundle $900.00 quarterly on the contract’s own schedule")).toBeTruthy());
    expect(notice()).toBeNull();
    expect(document.body.textContent).not.toContain("Lines follow the client's billing schedule");
  });

  it('names the client schedule when the divergent preset is priced per client period', async () => {
    await openDialog();
    await selectPreset('preset-quarterly');
    await selectPreset('preset-contract');

    fireEvent.click(screen.getByText('Bill bundle $900.00 every monthly (client schedule)'));

    await waitFor(() => expect(notice()).not.toBeNull());
    expect(notice()!.textContent).toContain('monthly');
    // The annually-stored contract-cadence preset is counted apart from it.
    expect(screen.getByText("Selected lines on the contract's own schedule (1) keep their own frequency."))
      .toBeTruthy();
  });

  it('never claims the client schedule for a preset stored on the contract cadence', async () => {
    await openDialog();
    await selectPreset('preset-contract');

    expect(notice()).toBeNull();
  });
});
