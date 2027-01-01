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
  useOptionalI18n: () => null,
  useTranslation: () => ({
    t: (key: string, _fallback?: unknown, values?: { contract: string }) => key === 'materials.selectedContractUnavailable'
      ? { en, fr }[state.locale].materials.selectedContractUnavailable.replace('{{contract}}', values?.contract ?? '')
      : key === 'errors.material.contractUnavailable'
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
  default: ({ id, value, onValueChange, options, disabled, label }: {
    id: string; label?: string; value: string; onValueChange: (value: string) => void; options: { value: string; label: string }[];
    disabled?: boolean;
  }) => <><label htmlFor={id}>{label}</label><select id={id} value={value} disabled={disabled} onChange={(event) => onValueChange(event.target.value)}>
    {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select></>,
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
    fireEvent.click(screen.getByText('actions.saveChanges'));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ quantity: 1, description: 'New' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it('keeps quantity editable for services and nonserialized materials', () => {
    render(<TicketChargeEditDialog id="edit-service" quantity={1} description=""
      onSave={vi.fn()} onClose={vi.fn()} />);
    expect(document.getElementById('edit-service-increase-button')).not.toBeDisabled();
    fireEvent.click(document.getElementById('edit-service-increase-button')!);
    expect(screen.getByLabelText('fixedFeeServices.quantity')).toHaveValue('2');
  });
});

describe('material pricing controls', () => {
  const pricing = { billingMode: 'billable' as const, rate: 2500, currency: 'USD', loadContracts: vi.fn(async () => []) };
  const rateInput = () => document.getElementById('edit-material-rate-input') as HTMLInputElement;

  it('preserves persisted empty intent across loader replacement but blocks a new attachment until verified again', async () => {
    const active = { contract_id: 'active', contract_name: 'Active agreement' };
    const initial = async () => [active];
    const failed = vi.fn().mockRejectedValue(new Error('Offline'));
    const onSave = vi.fn(async () => undefined);
    const edit = (loadContracts: typeof initial) => <TicketChargeEditDialog id="edit-material" quantity={1} description=""
      pricing={{ ...pricing, billingMode: 'contract_covered', rate: '0', clientId: 'material-client', contractId: null, loadContracts }}
      onSave={onSave} onClose={vi.fn()} />;
    const view = render(edit(initial));
    await screen.findByRole('option', { name: active.contract_name });
    view.rerender(edit(failed));
    await screen.findByText('materials.contractsLoadError');
    expect(screen.getByText('actions.saveChanges')).toBeEnabled();
    failed.mockResolvedValue([active]);
    fireEvent.click(screen.getByText('catalogFilter.retry'));
    await screen.findByRole('option', { name: active.contract_name });
    fireEvent.change(screen.getByLabelText('materials.contract'), { target: { value: active.contract_id } });
    view.rerender(edit(async () => { throw new Error('Offline again'); }));
    await screen.findByText('materials.contractsLoadError');
    expect(screen.getByText('Active agreement', { selector: 'p' })).toBeVisible();
    expect(screen.getByText('actions.saveChanges')).toBeDisabled();
    fireEvent.submit(document.getElementById('edit-material-form')!);
    expect(onSave).not.toHaveBeenCalled();
    view.rerender(edit(initial));
    await screen.findByRole('option', { name: active.contract_name });
    fireEvent.change(screen.getByLabelText('materials.contract'), { target: { value: '__none__' } });
    fireEvent.click(screen.getByText('actions.saveChanges'));
    await waitFor(() => expect(onSave).toHaveBeenCalledExactlyOnceWith({ quantity: 1, description: '' }));
  });

  it('seeds the rate, accepts a zero override and sends only the changed rate', async () => {
    const onSave = vi.fn(async () => undefined);
    render(<TicketChargeEditDialog id="edit-material" quantity={1} description="" pricing={pricing}
      onSave={onSave} onClose={vi.fn()} />);
    expect(rateInput()).toHaveValue('25');
    fireEvent.change(rateInput(), { target: { value: '0' } });
    fireEvent.click(screen.getByText('actions.saveChanges'));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({
      quantity: 1, description: '', rate: 0,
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
    expect(screen.getByText('actions.saveChanges')).toBeDisabled();
  });

  it('shows the empty-contract hint and sends no contract when none is chosen', async () => {
    const onSave = vi.fn(async () => undefined);
    render(<TicketChargeEditDialog id="edit-material" quantity={1} description="" pricing={pricing}
      onSave={onSave} onClose={vi.fn()} />);
    fireEvent.change(document.getElementById('edit-material-billing-mode-select')!, { target: { value: 'contract_covered' } });
    expect(await screen.findByText('materials.noActiveContracts')).toBeInTheDocument();
    fireEvent.click(screen.getByText('actions.saveChanges'));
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
    fireEvent.click(screen.getByRole('button', { name: 'actions.saveChanges' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.getByRole('alert')).not.toHaveTextContent('contract_id');
    expect(onClose).not.toHaveBeenCalled();
    expect(onSave).toHaveBeenNthCalledWith(1, {
      quantity: 2, description: 'New description', rate: 0, billing_mode: 'contract_covered', contract_id: 'expired',
    });
    await waitFor(() => expect(contract).toBeEnabled());
    expect(loadContracts).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('option', { name: 'Previous support' })).toBeNull();
    expect(screen.getByText('actions.saveChanges')).toBeDisabled();
    expect(screen.getByText(/Previous support/, { selector: 'p' })).toBeVisible();
    expect(screen.getByLabelText('fixedFeeServices.quantity')).toHaveValue('2');
    expect(screen.getByLabelText('fixedFeeServices.description')).toHaveValue('New description');
    expect(rateInput()).toHaveValue('0');
    fireEvent.change(contract, { target: { value: contractId ?? '__none__' } });
    fireEvent.click(screen.getByRole('button', { name: 'actions.saveChanges' }));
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
    expect(await screen.findByText('Previous support', { selector: 'p' })).toBeVisible();
    expect(screen.queryByRole('option', { name: 'Previous support' })).toBeNull();
    fireEvent.change(screen.getByLabelText('fixedFeeServices.description'), { target: { value: 'New' } });
    fireEvent.click(screen.getByRole('button', { name: 'actions.saveChanges' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledExactlyOnceWith({
      quantity: 1, description: 'New',
    }));
  });
});
