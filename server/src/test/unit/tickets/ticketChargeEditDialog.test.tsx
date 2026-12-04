// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import TicketChargeEditDialog from '@alga-psa/tickets/components/ticket/TicketChargeEditDialog';
import type { Dialog } from '@alga-psa/ui/components/Dialog';
import en from '../../../../public/locales/en/features/tickets.json';
import fr from '../../../../public/locales/fr/features/tickets.json';

const state = vi.hoisted(() => ({ locale: 'en' as 'en' | 'fr' }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string) => key === 'errors.material.contractUnavailable'
      ? { en, fr }[state.locale].errors.material.contractUnavailable : key,
  }),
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
  default: ({ id, value, onValueChange, options, disabled }: {
    id: string; value: string; onValueChange: (value: string) => void; options: { value: string; label: string }[];
    disabled?: boolean;
  }) => <select id={id} value={value} disabled={disabled} onChange={(event) => onValueChange(event.target.value)}>
    {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select>,
}));
vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: ({ id }: { id: string }) => ({ automationIdProps: { id }, updateMetadata: vi.fn() }),
}));
afterEach(() => {
  cleanup();
  state.locale = 'en';
});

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

  it.each([
    { locale: 'en', contractId: 'active', message: 'Choose an active contract or continue without one.' },
    { locale: 'fr', contractId: null, message: 'Choisissez un contrat actif ou continuez sans contrat.' },
  ] as const)('keeps the edited draft and refreshes rejected contracts in $locale', async ({ locale, contractId, message }) => {
    state.locale = locale;
    const active = { contract_id: 'active', contract_name: 'Active support' };
    const loadContracts = vi.fn()
      .mockResolvedValueOnce([{ contract_id: 'expired', contract_name: 'Previous support' }, active])
      .mockResolvedValue([active]);
    const onSave = vi.fn()
      .mockResolvedValueOnce({
        actionError: 'contract_id must be an active contract',
        messageKey: 'features/tickets:errors.material.contractUnavailable',
      })
      .mockResolvedValue(undefined);
    const onClose = vi.fn();
    render(<TicketChargeEditDialog id="edit-material" quantity={1} description=""
      pricing={{ ...pricing, loadContracts }} onSave={onSave} onClose={onClose} />);
    fireEvent.change(screen.getByLabelText('materials.billingMode'), { target: { value: 'contract_covered' } });
    const contract = screen.getByLabelText('materials.contract');
    await screen.findByRole('option', { name: 'Previous support' });
    fireEvent.change(contract, { target: { value: 'expired' } });
    fireEvent.change(screen.getByLabelText('fixedFeeServices.description'), { target: { value: 'New description' } });
    fireEvent.change(screen.getByLabelText('fixedFeeServices.quantity'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'chargeEdit.save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.getByRole('alert')).not.toHaveTextContent('contract_id');
    expect(onClose).not.toHaveBeenCalled();
    expect(onSave).toHaveBeenNthCalledWith(1, {
      quantity: 2, description: 'New description', rate: 0, billing_mode: 'contract_covered', contract_id: 'expired',
    });
    await waitFor(() => expect(contract).toBeEnabled());
    expect(loadContracts).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('option', { name: 'Previous support' })).toBeNull();
    expect(contract).toHaveValue('__none__');
    expect(screen.getByLabelText('fixedFeeServices.quantity')).toHaveValue(2);
    expect(screen.getByLabelText('fixedFeeServices.description')).toHaveValue('New description');
    expect(rateInput()).toHaveValue('0');
    if (contractId) fireEvent.change(contract, { target: { value: contractId } });
    fireEvent.click(screen.getByRole('button', { name: 'chargeEdit.save' }));
    await waitFor(() => expect(onSave).toHaveBeenNthCalledWith(2, {
      quantity: 2, description: 'New description', rate: 0, billing_mode: 'contract_covered', contract_id: contractId,
    }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps the previously attributed contract by name when saving an unrelated edit after expiry', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<TicketChargeEditDialog id="edit-material" quantity={1} description="Old"
      pricing={{
        ...pricing, rate: 0, billingMode: 'contract_covered',
        contractId: 'stored-expired', contractName: 'Previous support',
      }} onSave={onSave} onClose={vi.fn()} />);
    expect(await screen.findByRole('option', { name: 'Previous support' })).toBeVisible();
    expect(screen.getByLabelText('materials.contract')).toHaveValue('stored-expired');
    fireEvent.change(screen.getByLabelText('fixedFeeServices.description'), { target: { value: 'New' } });
    fireEvent.click(screen.getByRole('button', { name: 'chargeEdit.save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledExactlyOnceWith({
      quantity: 1, description: 'New', rate: 0, billing_mode: 'contract_covered', contract_id: 'stored-expired',
    }));
  });
});
