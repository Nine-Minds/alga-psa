// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import TicketChargeEditDialog from '@alga-psa/tickets/components/ticket/TicketChargeEditDialog';
import type { Dialog } from '@alga-psa/ui/components/Dialog';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children, footer }: React.ComponentProps<typeof Dialog>) => <div>{children}{footer}</div>,
  DialogContent: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/CurrencyInput', () => ({
  CurrencyInput: ({ id, value, onChange, disabled }: {
    id: string; value?: number; onChange: (value: number | undefined) => void; disabled?: boolean;
  }) => <input id={id} disabled={disabled} value={value ?? ''}
    onChange={(event) => onChange(event.target.value === '' ? undefined : Number(event.target.value))} />,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options }: {
    id: string; value: string; onValueChange: (value: string) => void; options: { value: string; label: string }[];
  }) => <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
    {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select>,
}));
vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: ({ id }: { id: string }) => ({ automationIdProps: { id }, updateMetadata: vi.fn() }),
}));
afterEach(cleanup);

describe('serialized charge editing', () => {
  it('locks all quantity controls but still saves description changes', async () => {
    const onSave = vi.fn(async () => undefined);
    const onClose = vi.fn();
    render(<TicketChargeEditDialog id="edit-material" quantity={1} description="Old" quantityLocked
      onSave={onSave} onClose={onClose} />);
    expect(document.getElementById('edit-material-decrease-button')).toBeDisabled();
    expect(document.getElementById('edit-material-increase-button')).toBeDisabled();
    expect(document.getElementById('edit-material-quantity-input')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('fixedFeeServices.description'), { target: { value: 'New' } });
    fireEvent.click(screen.getByText('chargeEdit.save'));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ quantity: 1, description: 'New' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it('keeps quantity editable for services and nonserialized materials', () => {
    render(<TicketChargeEditDialog id="edit-service" quantity={1} description=""
      onSave={vi.fn()} onClose={vi.fn()} />);
    expect(document.getElementById('edit-service-increase-button')).not.toBeDisabled();
    fireEvent.click(document.getElementById('edit-service-increase-button')!);
    expect(screen.getByLabelText('fixedFeeServices.quantity')).toHaveValue(2);
  });
});

describe('material pricing controls', () => {
  const pricing = { billingMode: 'billable' as const, rate: 2500, currency: 'USD', loadContracts: vi.fn(async () => []) };
  const rateInput = () => document.getElementById('edit-material-rate-input') as HTMLInputElement;

  it('seeds the rate, accepts a zero override and sends billing mode, rate and no contract', async () => {
    const onSave = vi.fn(async () => undefined);
    render(<TicketChargeEditDialog id="edit-material" quantity={1} description="" pricing={pricing}
      onSave={onSave} onClose={vi.fn()} />);
    expect(rateInput()).toHaveValue('25');
    fireEvent.change(rateInput(), { target: { value: '0' } });
    fireEvent.click(screen.getByText('chargeEdit.save'));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({
      quantity: 1, description: '', rate: 0, billing_mode: 'billable', contract_id: null,
    }));
  });

  it('locks the rate for zero-rate modes, restores the billable rate and blocks a cleared rate', () => {
    render(<TicketChargeEditDialog id="edit-material" quantity={1} description="" pricing={pricing}
      onSave={vi.fn()} onClose={vi.fn()} />);
    const mode = document.getElementById('edit-material-billing-mode-select')!;
    fireEvent.change(mode, { target: { value: 'non_billable' } });
    expect(rateInput()).toBeDisabled();
    expect(rateInput()).toHaveValue('0');
    fireEvent.change(mode, { target: { value: 'billable' } });
    expect(rateInput()).not.toBeDisabled();
    expect(rateInput()).toHaveValue('25');
    fireEvent.change(rateInput(), { target: { value: '' } });
    expect(screen.getByText('chargeEdit.save')).toBeDisabled();
  });

  it('shows the empty-contract hint and sends no contract when none is chosen', async () => {
    const onSave = vi.fn(async () => undefined);
    render(<TicketChargeEditDialog id="edit-material" quantity={1} description="" pricing={pricing}
      onSave={onSave} onClose={vi.fn()} />);
    fireEvent.change(document.getElementById('edit-material-billing-mode-select')!, { target: { value: 'contract_covered' } });
    expect(await screen.findByText('materials.noActiveContracts')).toBeInTheDocument();
    fireEvent.click(screen.getByText('chargeEdit.save'));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({
      quantity: 1, description: '', rate: 0, billing_mode: 'contract_covered', contract_id: null,
    }));
  });
});
