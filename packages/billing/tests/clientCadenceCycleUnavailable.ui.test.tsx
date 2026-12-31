// @vitest-environment jsdom
//
// A line that invoices on the client's schedule bills one client period at a
// time, so the divergent-frequency choice has to be settled before the first
// write — which means both preset dialogs keep Save disabled until the client's
// billing cycle is known. The cycle can stay unknown for a reason the reader can
// act on: a subject with `billing:create` but no `billing:read` gets the client
// row with its billing columns stripped (clientBillingProjection), so the lookup
// succeeds and the cycle is still null. A greyed-out button with no sentence is a
// worse outcome than the behaviour it replaced, so the reason is on the screen.

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const actionMocks = vi.hoisted(() => ({
  getClientByIdForBilling: vi.fn(),
  getContractLinePresets: vi.fn(),
  getContractLinePresetServiceCounts: vi.fn(),
  getContractLinePresetServices: vi.fn(),
  getContractLinePresetFixedConfig: vi.fn(),
  copyPresetToContractLine: vi.fn(),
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
  copyPresetToContractLine: actionMocks.copyPresetToContractLine,
}));

vi.mock('@alga-psa/billing/actions/contractWizardActions', () => ({
  saveQuickAddContract: actionMocks.saveQuickAddContract,
}));

vi.mock('@alga-psa/billing/actions/serviceActions', () => ({
  getServices: actionMocks.getServices,
}));

vi.mock('@alga-psa/billing/actions/billingProfileActions', () => ({
  getClientBillingProfilesForBilling: vi.fn(async () => []),
}));

vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({
  useBillingFrequencyOptions: () => [{ value: 'monthly', label: 'Monthly' }],
  useContractLineTypeOptions: () => [{ value: 'Fixed', label: 'Fixed' }],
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
    isOpen ? <div data-testid="dialog">{children}{footer}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ onSelect }: { onSelect: (id: string | null) => void }) => (
    <button type="button" data-testid="client-picker" onClick={() => onSelect('client-1')}>
      pick client
    </button>
  ),
}));

vi.mock('@alga-psa/ui/components/BillingProfilePicker', () => ({
  BillingProfilePicker: () => <div data-testid="billing-profile-picker" />,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: () => <div data-testid="custom-select" />,
}));

vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({ onChange }: { onChange: (date: Date | undefined) => void }) => (
    <button type="button" data-testid="date-picker" onClick={() => onChange(new Date(2026, 3, 1))}>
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

const { ContractDialog } = await import('../src/components/billing-dashboard/contracts/ContractDialog');
const { AddContractLinesDialog } = await import('../src/components/billing-dashboard/contracts/AddContractLinesDialog');

const REASON = /billing schedule could not be read/i;
const unavailableNotice = () =>
  document.querySelector('[data-automation-id$="client-cycle-unavailable"]');

describe('a blocked save says why the client billing cycle is missing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actionMocks.getContractLinePresets.mockResolvedValue([]);
    actionMocks.getContractLinePresetServiceCounts.mockResolvedValue({});
    actionMocks.getContractLinePresetServices.mockResolvedValue([]);
    actionMocks.getContractLinePresetFixedConfig.mockResolvedValue(null);
    actionMocks.getServices.mockResolvedValue({ services: [] });
  });
  afterEach(() => cleanup());

  it('quick add: explains the blocked Save when the client row has no readable cycle', async () => {
    // What `projectClientForSubject` returns to a subject without billing:read:
    // the row, minus its billing columns.
    actionMocks.getClientByIdForBilling.mockResolvedValue({
      client_id: 'client-1',
      client_name: 'Emerald City',
      default_currency_code: 'USD',
    });
    render(<ContractDialog onContractSaved={vi.fn()} isOpen onOpenChange={vi.fn()} />);

    await screen.findByTestId('dialog');
    fireEvent.change(document.getElementById('contract-name')!, { target: { value: 'Yellow Brick Retainer' } });
    fireEvent.click(screen.getByTestId('client-picker'));
    fireEvent.click(screen.getAllByTestId('date-picker')[0]);

    // Neither button saves, and the screen says what to do about it.
    await screen.findByText(REASON);
    fireEvent.submit(document.getElementById('contract-dialog-form')!);
    fireEvent.click(document.getElementById('save-draft-btn')!);
    expect(screen.getByText(REASON)).toBeTruthy();
    expect(actionMocks.saveQuickAddContract).not.toHaveBeenCalled();
  });

  it('quick add: says nothing once the cycle is readable', async () => {
    actionMocks.getClientByIdForBilling.mockResolvedValue({
      client_id: 'client-1',
      client_name: 'Emerald City',
      default_currency_code: 'USD',
      billing_cycle: 'monthly',
    });
    render(<ContractDialog onContractSaved={vi.fn()} isOpen onOpenChange={vi.fn()} />);

    await screen.findByTestId('dialog');
    fireEvent.change(document.getElementById('contract-name')!, { target: { value: 'Yellow Brick Retainer' } });
    fireEvent.click(screen.getByTestId('client-picker'));
    fireEvent.click(screen.getAllByTestId('date-picker')[0]);

    await waitFor(() => expect(actionMocks.getClientByIdForBilling).toHaveBeenCalled());
    fireEvent.submit(document.getElementById('contract-dialog-form')!);
    await waitFor(() => expect(actionMocks.saveQuickAddContract).toHaveBeenCalled());
    expect(screen.queryByText(REASON)).toBeNull();
  });

  it('add lines: explains the blocked Add, and stays quiet while the cycle is loading', async () => {
    const { rerender } = render(
      <AddContractLinesDialog
        isOpen
        onClose={vi.fn()}
        contractId="contract-1"
        currencyCode="USD"
        clientId="client-1"
        clientBillingCycle={null}
        isClientBillingCycleLoading
        onAdd={vi.fn(async () => {})}
      />,
    );

    await screen.findByTestId('dialog');
    // An outstanding fetch is not a dead end; no reason is claimed yet.
    expect(unavailableNotice()).toBeNull();

    rerender(
      <AddContractLinesDialog
        isOpen
        onClose={vi.fn()}
        contractId="contract-1"
        currencyCode="USD"
        clientId="client-1"
        clientBillingCycle={null}
        isClientBillingCycleLoading={false}
        onAdd={vi.fn(async () => {})}
      />,
    );

    await screen.findByText(REASON);
    expect((document.getElementById('confirm-add-contract-lines') as HTMLButtonElement).disabled).toBe(true);
  });

  // A contract with no owner and no assignment makes `ContractLines` pass
  // `clientId: null`, so the cycle can never arrive. Gating Add on the cycle
  // there disabled it for good behind the billing-read-access sentence, which
  // names a fix no administrator can perform: there is no client to permit. The
  // copy itself never needed the cycle — with none to compare against, the
  // preset's own frequency is stored, exactly as before this card.
  it('add lines: no client assigned is not a dead end, and claims no permission', async () => {
    actionMocks.getContractLinePresets.mockResolvedValue([{
      preset_id: 'preset-quarterly',
      preset_name: 'Quarterly Care',
      contract_line_type: 'Fixed',
      billing_frequency: 'quarterly',
    }]);
    actionMocks.getContractLinePresetServiceCounts.mockResolvedValue({ 'preset-quarterly': 0 });
    actionMocks.copyPresetToContractLine.mockResolvedValue('line-1');

    render(
      <AddContractLinesDialog
        isOpen
        onClose={vi.fn()}
        contractId="contract-1"
        currencyCode="USD"
        clientId={null}
        clientBillingCycle={null}
        isClientBillingCycleLoading={false}
        onAdd={vi.fn(async () => {})}
      />,
    );

    fireEvent.click(await screen.findByText('Quarterly Care'));
    fireEvent.click(document.getElementById('preset-preset-quarterly')!);

    expect(unavailableNotice()).toBeNull();
    expect(document.body.textContent).not.toMatch(/ask an administrator/i);

    const addButton = document.getElementById('confirm-add-contract-lines') as HTMLButtonElement;
    expect(addButton.disabled).toBe(false);

    fireEvent.click(addButton);
    await waitFor(() => expect(actionMocks.copyPresetToContractLine).toHaveBeenCalledTimes(1));
  });

  it('add lines: says nothing once the cycle is readable', async () => {
    render(
      <AddContractLinesDialog
        isOpen
        onClose={vi.fn()}
        contractId="contract-1"
        currencyCode="USD"
        clientBillingCycle="monthly"
        onAdd={vi.fn(async () => {})}
      />,
    );

    await screen.findByTestId('dialog');
    expect(unavailableNotice()).toBeNull();
  });
});
