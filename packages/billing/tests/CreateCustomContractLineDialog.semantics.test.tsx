// @vitest-environment jsdom
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const actionMocks = vi.hoisted(() => ({ createCustomContractLine: vi.fn(), getSchedule: vi.fn() }));

const translate = (key: string, options?: Record<string, unknown>) => {
  let value = String(options?.defaultValue ?? key);
  for (const [name, replacement] of Object.entries(options ?? {})) {
    if (name === 'defaultValue') continue;
    value = value.replace(`{{${name}}}`, String(replacement));
  }
  return value;
};

vi.mock('@alga-psa/billing/actions/billingCycleAnchorActions', () => ({ getClientBillingCycleAnchor: actionMocks.getSchedule }));

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: true, loading: false, error: null }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useTranslation: () => ({ t: translate }),
}));

vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({
    money: (cents: number) => `$${(cents / 100).toFixed(2)}`,
    symbol: () => '$',
  }),
}));

vi.mock('@alga-psa/ui/components/providers/TenantProvider', () => ({
  useTenant: () => 'tenant-1',
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, title, children, footer }: any) =>
    isOpen ? (
      <div role="dialog">
        <h1>{title}</h1>
        {children}
        {footer}
      </div>
    ) : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options = [] }: any) => (
    <div data-testid={`custom-select-${id ?? 'anonymous'}`}>
      <span>{String(value ?? '')}</span>
      {options.map((option: any) => (
        <button
          key={option.value}
          type="button"
          onClick={() => onValueChange?.(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: ({ id, checked, onCheckedChange }: any) => (
    <input
      type="checkbox"
      id={id}
      checked={Boolean(checked)}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
    />
  ),
}));

vi.mock('@alga-psa/ui/components/SwitchWithLabel', () => ({
  SwitchWithLabel: ({ label, checked, onCheckedChange }: any) => (
    <label>
      <input
        type="checkbox"
        checked={Boolean(checked)}
        onChange={(event) => onCheckedChange?.(event.target.checked)}
      />
      {label}
    </label>
  ),
}));


vi.mock('@alga-psa/billing/actions/contractLinePresetActions', () => ({ createCustomContractLine: actionMocks.createCustomContractLine }));
vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({ useBillingFrequencyOptions: () => [{value: 'monthly', label: 'Monthly'}] }));
vi.mock('../src/components/billing-dashboard/contracts/ServiceCatalogPicker', () => ({
  ServiceCatalogPicker: ({ onSelect }: any) => <button type="button" onClick={() => onSelect({service_id: 'svc-1', service_name: 'Seats', default_rate: 10000, unit_of_measure: 'seat'})}>Select Seats</button>,
}));
vi.mock('../src/components/billing-dashboard/contracts/BucketOverlayFields', () => ({BucketOverlayFields: () => null}));
const { CreateCustomContractLineDialog } = await import('../src/components/billing-dashboard/contracts/CreateCustomContractLineDialog');

const change = (id: string, value: string) => fireEvent.change(document.getElementById(id)!, {target: {value}});
const choose = (name: string, value: string) => fireEvent.click(document.querySelector(`input[name="${name}"][value="${value}"]`)!);
const open = (model: 'Fixed' | 'Usage') => {
  render(<CreateCustomContractLineDialog isOpen clientId="client-1" contractId="contract-1" onClose={vi.fn()} onCreated={vi.fn().mockResolvedValue(undefined)} />);
  change('name', 'Seats agreement');
  fireEvent.click(screen.getByText(model === 'Fixed' ? 'Fixed fee' : 'Usage-based'));
  fireEvent.click(document.getElementById(model === 'Fixed' ? 'add-fixed-service-button' : 'add-usage-service-button')!);
  fireEvent.click(screen.getByText('Select Seats'));
};
const save = async () => {
  await waitFor(() => expect((document.getElementById('custom-contract-line-submit') as HTMLButtonElement).disabled).toBe(false));
  fireEvent.submit(document.getElementById('custom-contract-line-form')!);
};

describe('custom contract line semantic authoring in the active dialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actionMocks.getSchedule.mockResolvedValue({ billingCycle: 'monthly', anchor: {} });
    actionMocks.createCustomContractLine.mockResolvedValue('line-new'); });

  it('blocks a pending cycle and submits the resolved quarterly cycle', async () => {
    let resolveSchedule!: (schedule: unknown) => void;
    actionMocks.getSchedule.mockReturnValue(new Promise(resolve => { resolveSchedule = resolve; }));
    open('Fixed');
    expect((document.getElementById('custom-contract-line-submit') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(document.getElementById('custom-contract-line-form')!);
    expect(actionMocks.createCustomContractLine).not.toHaveBeenCalled();
    await act(async () => resolveSchedule({ billingCycle: 'quarterly', anchor: {} }));
    expect(screen.getByText("Lines follow the client's billing schedule (quarterly).")).toBeTruthy();
    await save();
    await waitFor(() => expect(actionMocks.createCustomContractLine).toHaveBeenCalledWith('contract-1', expect.objectContaining({ billing_frequency: 'quarterly', cadence_owner: 'client' })));
  });

  it('does not reuse the previous client cycle while a new client loads', async () => {
    const props = { contractId: 'contract-1', onClose: vi.fn(), onCreated: vi.fn() };
    const { rerender } = render(<CreateCustomContractLineDialog isOpen clientId="client-1" {...props} />);
    expect(await screen.findByText("Lines follow the client's billing schedule (monthly).")).toBeTruthy();
    let resolveSchedule!: (schedule: unknown) => void;
    actionMocks.getSchedule.mockReturnValue(new Promise(resolve => { resolveSchedule = resolve; }));
    rerender(<CreateCustomContractLineDialog isOpen clientId="client-2" {...props} />);
    expect(screen.queryByText("Lines follow the client's billing schedule (monthly).")).toBeNull();
    expect((document.getElementById('custom-contract-line-submit') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(document.getElementById('custom-contract-line-form')!);
    expect(actionMocks.createCustomContractLine).not.toHaveBeenCalled();
    await act(async () => resolveSchedule({ billingCycle: 'quarterly', anchor: {} }));
    expect(screen.getByText("Lines follow the client's billing schedule (quarterly).")).toBeTruthy();
  });

  it.each(['failed', 'forbidden'])('blocks client cadence when the schedule lookup is %s', async (outcome) => {
    if (outcome === 'failed') actionMocks.getSchedule.mockRejectedValue(new Error('Lookup failed'));
    else actionMocks.getSchedule.mockResolvedValue({ permissionError: 'Permission denied' });
    open('Fixed');
    expect(await screen.findByText(/billing schedule could not be read/)).toBeTruthy();
    expect((document.getElementById('custom-contract-line-submit') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(document.getElementById('custom-contract-line-form')!);
    expect(actionMocks.createCustomContractLine).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Contract anniversary'));
    fireEvent.click(screen.getByRole('button', { name: 'Quarterly' }));
    await save();
    await waitFor(() => expect(actionMocks.createCustomContractLine).toHaveBeenCalledWith('contract-1', expect.objectContaining({ billing_frequency: 'quarterly', cadence_owner: 'contract' })));
  });

  it.each(['weekly', 'bi-weekly'])('resets %s when moving to contract cadence', async (cycle) => {
    actionMocks.getSchedule.mockResolvedValue({ billingCycle: cycle, anchor: {} });
    open('Fixed');
    await screen.findByText(`Lines follow the client's billing schedule (${cycle}).`);
    fireEvent.click(screen.getByText('Contract anniversary'));
    expect(screen.getByTestId('custom-select-frequency').querySelector('span')!.textContent).toBe('monthly');
    await save();
    await waitFor(() => expect(actionMocks.createCustomContractLine).toHaveBeenCalledWith('contract-1',
      expect.objectContaining({ cadence_owner: 'contract', billing_frequency: 'monthly' })));
  });

  it('offers only the supported frequencies on the contract schedule', () => {
    open('Fixed');
    expect(document.getElementById('billing-frequency')).toBeNull();
    fireEvent.click(screen.getByText('Contract anniversary'));
    expect(screen.queryByRole('button', { name: 'Weekly' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Bi-weekly' })).toBeNull();
    for (const label of ['Monthly', 'Quarterly', 'Semi-annually', 'Annually']) {
      expect(screen.getByRole('button', { name: label })).toBeTruthy();
    }
  });

  it('comes back on the client schedule after the dialog is closed and reopened', async () => {
    // The dialog stays mounted between openings (ContractLines keeps it in the
    // tree), so a cadence chosen for one line must not be inherited by the next.
    const props = { clientId: 'client-1', contractId: 'contract-1', onClose: vi.fn(), onCreated: vi.fn().mockResolvedValue(undefined) };
    const { rerender } = render(<CreateCustomContractLineDialog isOpen {...props} />);
    change('name', 'Seats agreement');
    fireEvent.click(screen.getByText('Fixed fee'));
    fireEvent.click(document.getElementById('add-fixed-service-button')!);
    fireEvent.click(screen.getByText('Select Seats'));
    fireEvent.click(screen.getByText('Contract anniversary'));
    fireEvent.click(screen.getByRole('button', { name: 'Quarterly' }));

    rerender(<CreateCustomContractLineDialog isOpen={false} {...props} />);
    rerender(<CreateCustomContractLineDialog isOpen {...props} />);

    expect(screen.getByTestId('custom-select-custom-line-cadence-owner').querySelector('span')!.textContent).toBe('client');
    expect(screen.queryByRole('button', { name: 'Quarterly' })).toBeNull();
    change('name', 'Second agreement');
    fireEvent.click(screen.getByText('Fixed fee'));
    fireEvent.click(document.getElementById('add-fixed-service-button')!);
    fireEvent.click(screen.getByText('Select Seats'));
    await save();
    await waitFor(() => expect(actionMocks.createCustomContractLine).toHaveBeenCalledTimes(1));
    expect(actionMocks.createCustomContractLine.mock.calls[0][1]).toMatchObject({
      contract_line_name: 'Second agreement',
      cadence_owner: 'client',
      billing_frequency: 'monthly',
    });
  });

  it('saves period-total measurement, minimum and tier prices from the visible controls', async () => {
    open('Usage');
    expect(screen.getByText('Minimum per entry')).toBeTruthy();
    choose('custom-usage-0-usage-measurement-mode', 'period_total');
    expect(screen.getByText('Minimum per period report')).toBeTruthy();
    change('custom-usage-0-minimum-usage', '5');
    fireEvent.click(document.getElementById('custom-usage-0-enable-tiered-pricing')!);
    fireEvent.click(document.getElementById('custom-usage-0-add-tier-button')!);
    const rate = document.querySelector('input[id^="custom-usage-0-tier-"][id$="-rate"]')!;
    fireEvent.change(rate, {target: {value: '85.25'}});
    await save();
    await waitFor(() => expect(actionMocks.createCustomContractLine).toHaveBeenCalledTimes(1));
    expect(actionMocks.createCustomContractLine).toHaveBeenCalledWith('contract-1', expect.objectContaining({
      contract_line_type: 'Usage', services: [expect.objectContaining({
        measurement_mode: 'period_total', minimum_usage: 5, enable_tiered_pricing: true,
        custom_rate: 10000, unit_of_measure: 'seat', rate_tiers: [{min_quantity: 0, max_quantity: 100, rate: 8525}],
      })],
    }));
    expect(actionMocks.createCustomContractLine.mock.calls[0][1].services[0]).not.toHaveProperty('quantity');
  });

  it('saves explicit additive semantics and keeps service radio groups independent', async () => {
    open('Usage');
    fireEvent.click(document.getElementById('add-usage-service-button')!);
    choose('custom-usage-0-usage-measurement-mode', 'period_total');
    expect((document.querySelector('input[name="custom-usage-1-usage-measurement-mode"][value="additive"]') as HTMLInputElement).checked).toBe(true);
    choose('custom-usage-0-usage-measurement-mode', 'additive');
    fireEvent.click(document.getElementById('remove-usage-service-1')!);
    await save();
    await waitFor(() => expect(actionMocks.createCustomContractLine).toHaveBeenCalledTimes(1));
    expect(actionMocks.createCustomContractLine.mock.calls[0][1].services[0].measurement_mode).toBe('additive');
  });

  it.each([10, 0])('persists recurring quantity %s and a minor-unit rate without a bundle override', async quantity => {
    open('Fixed');
    choose('custom-fixed-0-fixed-pricing-basis', 'unit');
    change('quantity-0', String(quantity));
    change('custom-fixed-0-fixed-service-unit-rate', '1');
    expect((document.getElementById('custom-fixed-0-fixed-service-unit-rate') as HTMLInputElement).value).toBe('1');
    change('custom-fixed-0-fixed-service-unit-rate', '100.25');
    expect(screen.getByTestId('fixed-unit-pricing-summary').textContent).toContain(`${quantity} × $100.25`);
    await save();
    await waitFor(() => expect(actionMocks.createCustomContractLine).toHaveBeenCalledTimes(1));
    expect(actionMocks.createCustomContractLine).toHaveBeenCalledWith('contract-1', expect.objectContaining({
      contract_line_type: 'Fixed', base_rate: null,
      services: [{service_id: 'svc-1', quantity, pricing_basis: 'unit', custom_rate: 10025}],
    }));
  });

  it('keeps bundle allocations explicit and requires a recurring unit rate before saving', async () => {
    open('Fixed');
    expect(screen.getByTestId('fixed-bundle-allocation-note').textContent).toContain('not billed as seats');
    choose('custom-fixed-0-fixed-pricing-basis', 'unit');
    await save();
    expect(await screen.findByText('Enter a unit rate for each recurring service.')).toBeTruthy();
    expect(actionMocks.createCustomContractLine).not.toHaveBeenCalled();
    choose('custom-fixed-0-fixed-pricing-basis', 'bundle');
    await save();
    await waitFor(() => expect(actionMocks.createCustomContractLine).toHaveBeenCalledTimes(1));
    expect(actionMocks.createCustomContractLine.mock.calls[0][1].services[0].pricing_basis).toBe('bundle');
  });
});
