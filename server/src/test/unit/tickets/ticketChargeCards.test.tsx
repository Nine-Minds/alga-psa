/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import userEvent from '@testing-library/user-event';
import en from '../../../../public/locales/en/features/tickets.json';
import fr from '../../../../public/locales/fr/features/tickets.json';
import frCommon from '../../../../public/locales/fr/common.json';

const state = vi.hoisted(() => ({
  readOnly: false,
  realSelect: false,
  translate: false,
  mutateAssets: vi.fn(),
  locale: 'en' as 'en' | 'fr',
  invoice: { list: vi.fn(), invoices: vi.fn(), generate: vi.fn() },
  fixedFees: {
    listTicketFixedFeeServices: vi.fn(),
    addTicketFixedFeeService: vi.fn(),
    updateTicketFixedFeeService: vi.fn(),
    deleteTicketFixedFeeService: vi.fn(),
    searchTicketFixedFeeServiceCatalog: vi.fn(),
    getTicketFixedFeeCatalogCategories: vi.fn(),
    getTicketFixedFeeServicePrices: vi.fn(),
  },
  materials: {
    getTicketCatalogCategories: vi.fn(),
    searchServiceCatalogForPicker: vi.fn(), getServicePrices: vi.fn(),
    listTicketMaterials: vi.fn(), addTicketMaterial: vi.fn(), deleteTicketMaterial: vi.fn(),
    updateTicketMaterial: vi.fn(), listAvailableStockUnitsForMaterial: vi.fn(), getProductAvailability: vi.fn(),
    listClientActiveContractsForMaterial: vi.fn(), getClientDefaultCurrencyForMaterial: vi.fn(),
  },
}));
vi.mock('@alga-psa/tickets/components/ticket/TicketDataSourceContext', () => ({
  useTicketDataSource: () => state,
  useTicketScreenReadOnly: () => state.readOnly,
}));
const t = (key: string, _fallback?: unknown, values?: { contract: string }) => {
  if (key === 'materials.selectedContractUnavailable') return { en, fr }[state.locale].materials.selectedContractUnavailable.replace('{{contract}}', values?.contract ?? '');
  if (state.translate) return key.split('.').reduce((value: any, part) => value?.[part], { en, fr }[state.locale]) ?? key;
  return key === 'errors.material.contractUnavailable'
    ? { en, fr }[state.locale].errors.material.contractUnavailable : key;
};
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: (namespace: string) => ({ t: namespace === 'common' && state.translate && state.locale === 'fr'
    ? (key: string) => key.split('.').reduce((value: any, part) => value?.[part], frCommon) ?? key : t }),
  useOptionalI18n: () => ({ locale: state.locale }),
  useFormatters: () => ({ formatCurrency: (value: number, currency: string) => `${currency} ${value}` }),
}));
vi.mock('swr', () => ({ useSWRConfig: () => ({ mutate: state.mutateAssets }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/components/ActionSurface', () => ({
  ActionTrigger: ({ id, onClick, label, disabled }: { id: string; onClick: () => void; label: string; disabled: boolean }) =>
    <button id={id} onClick={onClick} disabled={disabled}>{label}</button>,
}));
vi.mock('@alga-psa/billing/actions/ticketInvoiceActions', () => ({
  getTicketBillableItems: state.invoice.list,
  getTicketInvoices: state.invoice.invoices,
  generateTicketInvoice: state.invoice.generate,
}));
vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({ money: (value: number, currency: string) => `${currency} ${value / 100}`, currencyCode: 'USD' }),
}));
vi.mock('@alga-psa/ui/components', () => ({
  ContentCard: ({ children, title, addButton }: {
    children: React.ReactNode; title: string; addButton?: { id: string; label: string; onClick: () => void };
  }) => <section><h2>{title}</h2>{addButton && <button id={addButton.id} onClick={addButton.onClick}>{addButton.label}</button>}{children}</section>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant: _variant, size: _size, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: string; size?: string;
  }) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', async (importOriginal) => {
  const { default: RealSelect } = await importOriginal<typeof import('@alga-psa/ui/components/CustomSelect')>();
  return { default: (props: React.ComponentProps<typeof RealSelect>) => state.realSelect
    ? <RealSelect {...props} />
    : <><label htmlFor={props.id}>{props.label}</label><select id={props.id} value={props.value ?? ''} disabled={props.disabled}
      onChange={(event) => props.onValueChange(event.target.value)}>
      <option value="" />{props.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select></> };
});
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children, footer, title, isOpen = true }: { children: React.ReactNode; footer: React.ReactNode; title: string; isOpen?: boolean }) =>
    isOpen ? <div role="dialog" aria-label={title}>{children}{footer}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: ({ id }: { id: string }) => ({ automationIdProps: { id } }),
}));
vi.mock('@alga-psa/ui/lib/errorHandling', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/ui/lib/errorHandling')>(),
  handleError: vi.fn(),
}));

import TicketFixedFeeServicesCard from '@alga-psa/tickets/components/ticket/TicketFixedFeeServicesCard';
import TicketChargeEditDialog from '@alga-psa/tickets/components/ticket/TicketChargeEditDialog';
import TicketMaterialsCard from '@alga-psa/tickets/components/ticket/TicketMaterialsCard';
import QuickInvoiceTicketDialog from '@alga-psa/billing/components/ticket/QuickInvoiceTicketDialog';

afterEach(cleanup);
beforeEach(() => {
  vi.resetAllMocks();
  state.readOnly = false;
  state.realSelect = false;
  state.translate = false;
  state.locale = 'en';
  state.mutateAssets.mockResolvedValue(undefined);
  state.fixedFees.listTicketFixedFeeServices.mockResolvedValue([]);
  state.fixedFees.addTicketFixedFeeService.mockResolvedValue({ entry_id: 'fee-1' });
  state.fixedFees.updateTicketFixedFeeService.mockResolvedValue(undefined);
  state.fixedFees.searchTicketFixedFeeServiceCatalog.mockResolvedValue({
    items: [{ service_id: 'service-1', service_name: 'Onsite setup' }],
    totalCount: 1,
  });
  state.fixedFees.getTicketFixedFeeCatalogCategories.mockResolvedValue([
    { category_id: 'category-1', category_name: 'Software' },
  ]);
  state.fixedFees.getTicketFixedFeeServicePrices.mockResolvedValue([{ currency_code: 'USD', rate: 2500 }]);
  state.materials.searchServiceCatalogForPicker.mockResolvedValue({
    items: [{ service_id: 'service-1', service_name: 'Onsite setup', free_total: 99, track_stock: true }],
    totalCount: 1,
  });
  state.materials.getServicePrices.mockResolvedValue([{ currency_code: 'USD', rate: 2500 }]);
  state.materials.listTicketMaterials.mockResolvedValue([]);
  state.materials.getTicketCatalogCategories.mockResolvedValue([
    { category_id: 'category-1', category_name: 'Software' },
    { category_id: 'category-2', category_name: 'Support' },
  ]);
  state.materials.updateTicketMaterial.mockResolvedValue(undefined);
  state.materials.addTicketMaterial.mockResolvedValue({ ticket_material_id: 'material-new' });
  state.materials.listClientActiveContractsForMaterial.mockResolvedValue([
    { contract_id: 'contract-1', contract_name: 'Managed Services 2026' },
  ]);
  state.materials.getClientDefaultCurrencyForMaterial.mockResolvedValue(null);
  state.materials.listAvailableStockUnitsForMaterial.mockResolvedValue([]);
  state.materials.getProductAvailability.mockResolvedValue([]);
  // cmdk scrolls the active option into view; jsdom does not implement it.
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

describe('ticket fixed-fee service card', () => {
  it('filters Services inside the dropdown, combining category and text and clearing to all categories', async () => {
    render(<TicketFixedFeeServicesCard ticketId="ticket-1" />);
    expect(state.fixedFees.getTicketFixedFeeCatalogCategories).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'fixedFeeServices.add' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'fixedFeeServices.service' }));
    const filter = await screen.findByLabelText('catalogFilter.category');
    await waitFor(() => expect(filter).not.toBeDisabled());
    expect(state.fixedFees.getTicketFixedFeeCatalogCategories).toHaveBeenCalledWith();
    fireEvent.change(filter, { target: { value: 'category-1' } });
    fireEvent.change(screen.getByPlaceholderText('form.searchPlaceholder'), { target: { value: 'license' } });
    await waitFor(() => expect(state.fixedFees.searchTicketFixedFeeServiceCatalog).toHaveBeenLastCalledWith({
      search: 'license', page: 1, limit: 10, category_id: 'category-1',
    }));
    fireEvent.change(filter, { target: { value: 'all' } });
    await waitFor(() => expect(state.fixedFees.searchTicketFixedFeeServiceCatalog).toHaveBeenLastCalledWith({
      search: 'license', page: 1, limit: 10,
    }));
  });

  it('surfaces category failures and allows retry', async () => {
    state.fixedFees.getTicketFixedFeeCatalogCategories.mockRejectedValueOnce(new Error('Unavailable'));
    render(<TicketFixedFeeServicesCard ticketId="ticket-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'fixedFeeServices.add' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'fixedFeeServices.service' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('catalogFilter.loadError');
    fireEvent.click(screen.getByRole('button', { name: 'catalogFilter.retry' }));
    await waitFor(() => expect(screen.getByLabelText('catalogFilter.category')).not.toBeDisabled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
  it('uses the same columns, badges, inline actions and per-currency totals as materials', async () => {
    state.fixedFees.listTicketFixedFeeServices.mockResolvedValue([
      { entry_id: 'fee-1', service_name: 'Software', quantity: 2, rate: 2500, currency_code: 'USD', is_billed: false },
      { entry_id: 'fee-2', service_name: 'Setup', quantity: 1, rate: 1000, currency_code: 'EUR', is_billed: false },
      { entry_id: 'fee-3', service_name: 'Billed setup', quantity: 1, rate: 9000, currency_code: 'USD', is_billed: true },
    ]);
    render(<TicketFixedFeeServicesCard ticketId="ticket-1" />);
    const row = await screen.findByRole('row', { name: /Software/ });
    const table = screen.getByRole('table');
    for (const label of ['materials.qty', 'materials.rate', 'materials.total', 'materials.status']) {
      expect(within(table).getByRole('columnheader', { name: label })).toBeInTheDocument();
    }
    expect(within(row).getByText('materials.pending')).toBeInTheDocument();
    const edit = within(row).getByRole('button', { name: 'chargeEdit.edit' });
    const remove = within(row).getByRole('button', { name: 'fixedFeeServices.remove' });
    expect(edit.parentElement).toBe(remove.parentElement);
    expect(edit).toHaveClass('h-8', 'w-8', 'p-0');
    expect(remove).toHaveClass('h-8', 'w-8', 'p-0');
    expect(screen.getAllByText('USD 50')).toHaveLength(2);
    expect(screen.getAllByText('EUR 10')).toHaveLength(3);
    const billedRow = screen.getByRole('row', { name: /Billed setup/ });
    expect(within(billedRow).queryByRole('button')).not.toBeInTheDocument();
  });

  it('searches fixed-fee services through the ticket-scoped picker, never the inventory catalog', async () => {
    render(<TicketFixedFeeServicesCard ticketId="ticket-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'fixedFeeServices.add' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'fixedFeeServices.service' }));
    fireEvent.change(await screen.findByPlaceholderText('form.searchPlaceholder'), { target: { value: 'setup' } });
    expect(await screen.findByText('Onsite setup')).toBeInTheDocument();
    await waitFor(() => expect(state.fixedFees.searchTicketFixedFeeServiceCatalog).toHaveBeenLastCalledWith({
      search: 'setup', page: 1, limit: 10,
    }));
    fireEvent.click(screen.getByText('Onsite setup'));
    await waitFor(() => expect(screen.getByLabelText('fixedFeeServices.currency')).toHaveValue('USD'));
    expect(state.fixedFees.getTicketFixedFeeServicePrices).toHaveBeenCalledWith('service-1');
    expect(state.materials.searchServiceCatalogForPicker).not.toHaveBeenCalled();
    expect(state.materials.getServicePrices).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'fixedFeeServices.increaseQuantity' }));
    fireEvent.change(screen.getByLabelText('fixedFeeServices.description'), { target: { value: 'Custom setup' } });
    const buttons = screen.getAllByRole('button', { name: 'fixedFeeServices.add' });
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(state.fixedFees.addTicketFixedFeeService).toHaveBeenCalledWith({
      ticket_id: 'ticket-1', service_id: 'service-1', quantity: 2, currency_code: 'USD', description: 'Custom setup',
    }));
  });

  it('shows edit only for unbilled entries and saves through the datasource', async () => {
    state.fixedFees.listTicketFixedFeeServices.mockResolvedValue([
      { entry_id: 'fee-1', service_name: 'Setup', quantity: 2, rate: 2500, currency_code: 'USD', description: 'Initial', is_billed: false },
      { entry_id: 'fee-2', service_name: 'Billed setup', quantity: 1, rate: 2500, currency_code: 'USD', is_billed: true },
    ]);
    render(<TicketFixedFeeServicesCard ticketId="ticket-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'chargeEdit.edit' }));
    fireEvent.change(screen.getByLabelText('fixedFeeServices.quantity'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('fixedFeeServices.description'), { target: { value: 'Revised' } });
    fireEvent.click(screen.getByRole('button', { name: 'actions.saveChanges' }));
    await waitFor(() => expect(state.fixedFees.updateTicketFixedFeeService).toHaveBeenCalledWith('fee-1', { quantity: 3, description: 'Revised' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('lists entries but hides all mutation controls on read-only sources', async () => {
    state.readOnly = true;
    state.fixedFees.listTicketFixedFeeServices.mockResolvedValue([
      { entry_id: 'fee-1', service_name: 'Setup', quantity: 2, rate: 2500, currency_code: 'USD', is_billed: false },
    ]);
    render(<TicketFixedFeeServicesCard ticketId="ticket-1" />);
    expect(await screen.findByText('Setup')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('reloads when quick invoice reports this ticket\'s charges changed, ignoring other tickets', async () => {
    state.fixedFees.listTicketFixedFeeServices.mockResolvedValue([
      { entry_id: 'fee-1', service_name: 'Setup', quantity: 2, rate: 2500, currency_code: 'USD', is_billed: false },
    ]);
    render(<TicketFixedFeeServicesCard ticketId="ticket-1" />);
    expect(await screen.findByRole('button', { name: 'chargeEdit.edit' })).toBeInTheDocument();
    expect(state.fixedFees.listTicketFixedFeeServices).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new CustomEvent('alga:ticket-charges-changed', { detail: { ticketId: 'ticket-2' } }));
    expect(state.fixedFees.listTicketFixedFeeServices).toHaveBeenCalledTimes(1);
    state.fixedFees.listTicketFixedFeeServices.mockResolvedValue([
      { entry_id: 'fee-1', service_name: 'Setup', quantity: 2, rate: 2500, currency_code: 'USD', is_billed: true },
    ]);
    window.dispatchEvent(new CustomEvent('alga:ticket-charges-changed', { detail: { ticketId: 'ticket-1' } }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'chargeEdit.edit' })).not.toBeInTheDocument());
    expect(state.fixedFees.listTicketFixedFeeServices).toHaveBeenCalledTimes(2);
  });

  it('clears an open editor when switching tickets', async () => {
    state.fixedFees.listTicketFixedFeeServices.mockResolvedValue([
      { entry_id: 'fee-1', service_name: 'Setup', quantity: 2, rate: 2500, currency_code: 'USD', is_billed: false },
    ]);
    const { rerender } = render(<TicketFixedFeeServicesCard ticketId="ticket-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'chargeEdit.edit' }));
    state.fixedFees.listTicketFixedFeeServices.mockResolvedValue([]);
    rerender(<TicketFixedFeeServicesCard ticketId="ticket-2" />);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(state.fixedFees.updateTicketFixedFeeService).not.toHaveBeenCalled();
  });
});

describe('shared fixed-fee/material edit dialog', () => {
  it('keeps entered values and displays returned errors without closing', async () => {
    const onClose = vi.fn();
    const onSave = vi.fn().mockResolvedValue({ actionError: 'The entry was already billed' });
    render(<TicketChargeEditDialog id="charge-edit" quantity={2} description="Initial" onClose={onClose} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: 'fixedFeeServices.increaseQuantity' }));
    fireEvent.click(screen.getByRole('button', { name: 'actions.saveChanges' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The entry was already billed');
    expect(screen.getByLabelText('fixedFeeServices.quantity')).toHaveValue(3);
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([false, true])('ignores fixed-fee Enter and saves by button (quantityLocked=%s)', async (quantityLocked) => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<TicketChargeEditDialog id="fee-keyboard" quantity={2} quantityLocked={quantityLocked} description="Setup" onClose={vi.fn()} onSave={onSave} />);
    const input = screen.getByLabelText('fixedFeeServices.description');
    await user.clear(input);
    await user.type(input, 'Revised setup{Enter}');
    expect(onSave).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'actions.saveChanges' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledExactlyOnceWith({ quantity: 2, description: 'Revised setup' }));
  });

  it('rejects fractional and zero quantities before submitting', async () => {
    const onSave = vi.fn();
    render(<TicketChargeEditDialog id="charge-edit" quantity={1} description="" onClose={vi.fn()} onSave={onSave} />);
    for (const value of ['0', '1.5', '2147483648']) {
      fireEvent.change(screen.getByLabelText('fixedFeeServices.quantity'), { target: { value } });
      expect(screen.getByRole('button', { name: 'actions.saveChanges' })).toBeDisabled();
    }
    expect(onSave).not.toHaveBeenCalled();
  });
});

describe('ticket material editing controls', () => {
  it('filters Materials by catalog category while preserving the product restriction', async () => {
    render(<TicketMaterialsCard ticketId="ticket-1" clientId="client-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'materials.addMaterial' }));
    fireEvent.click(screen.getByRole('combobox'));
    const filter = await screen.findByLabelText('catalogFilter.category');
    await waitFor(() => expect(filter).not.toBeDisabled());
    expect(state.materials.getTicketCatalogCategories).toHaveBeenCalledWith({ item_kinds: ['product'] });
    fireEvent.change(filter, { target: { value: 'category-2' } });
    await waitFor(() => expect(state.materials.searchServiceCatalogForPicker).toHaveBeenLastCalledWith({
      search: '', page: 1, limit: 10, item_kinds: ['product'], is_active: true, category_id: 'category-2',
    }));
  });
  it('keeps material row actions aligned in one shared action group', async () => {
    state.materials.listTicketMaterials.mockResolvedValue([
      { ticket_material_id: 'material-1', service_name: 'Long product name', sku: 'SKU-1', quantity: 2, rate: 2500, currency_code: 'USD', is_billed: false },
    ]);
    render(<TicketMaterialsCard ticketId="ticket-1" clientId="client-1" />);
    const row = await screen.findByRole('row', { name: /Long product name \(SKU-1\)/ });
    const edit = within(row).getByRole('button', { name: 'chargeEdit.edit' });
    const remove = within(row).getByRole('button', { name: 'common:actions.remove' });
    expect(edit.parentElement).toBe(remove.parentElement);
    expect(edit.parentElement).toHaveClass('flex', 'items-center', 'gap-1');
    expect(edit).toHaveClass('h-8', 'w-8', 'p-0');
    expect(remove).toHaveClass('h-8', 'w-8', 'p-0');
    expect(edit.id).not.toBe(remove.id);
  });

  it('edits unbilled material quantity/description through the shared dialog and datasource', async () => {
    state.materials.listTicketMaterials.mockResolvedValue([
      { ticket_material_id: 'material-1', service_name: 'Widget', quantity: 2, rate: 2500, currency_code: 'USD', description: 'Initial', is_billed: false },
      { ticket_material_id: 'material-2', service_name: 'Billed widget', quantity: 1, rate: 2500, currency_code: 'USD', is_billed: true },
    ]);
    render(<TicketMaterialsCard ticketId="ticket-1" clientId="client-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'chargeEdit.edit' }));
    fireEvent.change(screen.getByLabelText('fixedFeeServices.quantity'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('fixedFeeServices.description'), { target: { value: 'Revised widget' } });
    fireEvent.click(screen.getByRole('button', { name: 'actions.saveChanges' }));
    await waitFor(() => expect(state.materials.updateTicketMaterial).toHaveBeenCalledWith(
      'material-1', {
        quantity: 3, description: 'Revised widget',
      },
    ));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
});

function deferred<T>() {
  let resolve!: (data: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function selectProduct(name: string) {
  const picker = document.getElementById('ticket-materials-card-product-select')!;
  fireEvent.click(within(picker).getByRole('combobox'));
  fireEvent.click(await screen.findByText(name));
}

async function openAddPicker() {
  const view = render(<TicketMaterialsCard ticketId="ticket-1" clientId="client-1" />);
  fireEvent.click(await screen.findByRole('button', { name: 'materials.addMaterial' }));
  return view;
}

async function openAddForm(item: Record<string, unknown> = {}) {
  state.materials.searchServiceCatalogForPicker.mockResolvedValue({
    items: [{ service_id: 'service-1', service_name: 'Onsite setup', ...item }], totalCount: 1,
  });
  const view = await openAddPicker();
  await selectProduct('Onsite setup');
  await waitFor(() => expect(price()).toHaveValue(state.locale === 'fr' ? '25,00' : '25.00'));
  return view;
}
const addButton = () => screen.getByRole('button', { name: 'materials.addMaterial' });
const submitAdd = () => fireEvent.click(addButton());
const attemptAdd = () => fireEvent.submit(document.getElementById('ticket-materials-card-add-form')!);
const price = () => document.getElementById('ticket-materials-card-price-input') as HTMLInputElement;
const priceSymbol = (symbol: string) => within(price().parentElement!).getByText(symbol);
const modeSelect = () => document.getElementById('ticket-materials-card-billing-mode-select') as HTMLSelectElement;
const contractSelect = () => screen.getByLabelText('materials.contract');

describe.each(['Add', 'Edit'])('Billable material %s', (editor) => {
  it.each([
    { currency: 'USD', negative: '-0.001', submission: 'click', correction: '0', rate: 0 },
    { currency: 'USD', negative: '-0.001', submission: 'Enter', correction: '0', rate: 0 },
    { currency: 'USD', negative: '-0.001', submission: 'click', correction: '22.567', rate: 2257 },
    { currency: 'USD', negative: '-0.001', submission: 'Enter', correction: '22.567', rate: 2257 },
    { currency: 'JPY', negative: '-0.1', submission: 'click', correction: '22.567', rate: 23 },
    { currency: 'KWD', negative: '-0.0001', submission: 'Enter', correction: '22.5678', rate: 22568 },
  ])('rejects $negative $currency by $submission and accepts $correction', async ({
    currency, negative, submission, correction, rate,
  }) => {
    const user = userEvent.setup();
    const adding = editor === 'Add';
    if (adding) {
      state.materials.getServicePrices.mockResolvedValue([
        { currency_code: 'USD', rate: 2500 }, { currency_code: 'JPY', rate: 25 }, { currency_code: 'KWD', rate: 25000 },
      ]);
      await openAddForm();
      const select = document.getElementById('ticket-materials-card-currency-select');
      if (!select) throw new Error('Expected a currency selector');
      fireEvent.change(select, { target: { value: currency } });
    } else {
      state.materials.listTicketMaterials.mockResolvedValue([{
        ticket_material_id: 'm1', service_name: 'Widget', quantity: 1, rate: 2500,
        currency_code: currency, billing_mode: 'billable', is_billed: false,
      }]);
      render(<TicketMaterialsCard ticketId="ticket-1" clientId="client-1" />);
      await user.click(await screen.findByRole('button', { name: 'chargeEdit.edit' }));
    }
    const input = adding ? price() : screen.getByLabelText('materials.rate');
    const save = adding ? addButton() : screen.getByRole('button', { name: 'actions.saveChanges' });
    const submit = async () => {
      expect(input).toHaveFocus();
      if (submission === 'Enter') {
        await user.keyboard('{Enter}');
      } else {
        await user.tab();
        expect(input).not.toHaveFocus();
        await user.click(save);
      }
    };

    await user.clear(input);
    await user.type(input, negative);
    await submit();
    expect(state.materials.addTicketMaterial).not.toHaveBeenCalled();
    expect(state.materials.updateTicketMaterial).not.toHaveBeenCalled();
    expect(save).toBeDisabled();
    // Exercise the submit handler even if the browser suppresses implicit submission.
    const form = input.closest('form');
    if (!form) throw new Error('Expected a material form');
    fireEvent.submit(form);
    expect(state.materials.addTicketMaterial).not.toHaveBeenCalled();
    expect(state.materials.updateTicketMaterial).not.toHaveBeenCalled();

    await user.clear(input);
    await user.type(input, correction);
    expect(save).toBeEnabled();
    await submit();
    if (adding) {
      await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ billing_mode: 'billable', currency_code: currency, rate }),
      ));
    } else {
      await waitFor(() => expect(state.materials.updateTicketMaterial).toHaveBeenCalledExactlyOnceWith(
        'm1', { quantity: 1, description: '', rate },
      ));
    }
  });
});

describe('ticket material add form: billing mode, price and ownership', () => {
  it.each([
    { raw: '22,50', submission: 'click' }, { raw: '22.50', submission: 'click' },
    { raw: '22,50', submission: 'keyboard' }, { raw: '22.50', submission: 'keyboard' },
  ])('submits French add $raw safely by $submission', async ({ raw, submission }) => {
    state.locale = 'fr';
    const user = userEvent.setup();
    await openAddForm();
    await user.clear(price());
    await user.type(price(), raw);
    expect(price()).toHaveValue(raw);
    expect(price()).toHaveFocus();
    if (submission === 'keyboard') await user.keyboard('{Enter}');
    else await user.click(addButton());
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      rate: 2250, currency_code: 'USD', billing_mode: 'billable',
    })));
  });

  it.each([
    { mode: 'billable', amount: '25.00', rate: 2500 },
    { mode: 'non_billable', amount: '0.00', rate: 0 },
    { mode: 'contract_covered', amount: '0.00', rate: 0 },
  ])('shows and submits the single CAD price in $mode mode for a USD client', async ({ mode, amount, rate }) => {
    state.materials.getClientDefaultCurrencyForMaterial.mockResolvedValue('USD');
    state.materials.getServicePrices.mockResolvedValue([{ currency_code: 'CAD', rate: 2500 }]);
    await openAddForm();

    if (mode === 'billable') {
      fireEvent.change(modeSelect(), { target: { value: 'non_billable' } });
    }
    fireEvent.change(modeSelect(), { target: { value: mode } });
    expect(screen.getByText('CAD', {
      selector: '#ticket-materials-card-add-form label[for="ticket-materials-card-price-input"] span',
    })).toBeVisible();
    expect(price()).toHaveValue(amount);
    expect(price().disabled).toBe(mode !== 'billable');
    await waitFor(() => expect(addButton()).toBeEnabled());

    submitAdd();
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      currency_code: 'CAD', rate, billing_mode: mode,
    })));
  });

  it('seeds the price from the catalog and sends a typed override for billable materials', async () => {
    await openAddForm();
    expect(modeSelect()).toHaveValue('billable');
    expect(price()).not.toBeDisabled();
    expect(priceSymbol('$')).toBeVisible();
    fireEvent.change(price(), { target: { value: '19.5' } });
    expect(await screen.findByText('materials.listPrice')).toBeInTheDocument();
    submitAdd();
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledWith(expect.objectContaining({
      service_id: 'service-1', rate: 1950, currency_code: 'USD', billing_mode: 'billable',
    })));
    expect(state.materials.addTicketMaterial.mock.calls[0][0]).not.toHaveProperty('contract_id');
    expect(state.materials.addTicketMaterial.mock.calls[0][0]).not.toHaveProperty('asset_ownership');
  });

  it('blocks a blank Billable add-form rate and saves an explicit zero', async () => {
    await openAddForm();
    fireEvent.change(price(), { target: { value: '' } });
    expect(price()).toHaveValue('');
    expect(addButton()).toBeDisabled();
    submitAdd();
    attemptAdd();
    expect(state.materials.addTicketMaterial).not.toHaveBeenCalled();

    fireEvent.change(price(), { target: { value: '0' } });
    expect(addButton()).toBeEnabled();
    submitAdd();
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledWith(expect.objectContaining({
      rate: 0, currency_code: 'USD', billing_mode: 'billable',
    })));
  });

  it('keeps the newer product’s displayed currency and rate when the older prices arrive late', async () => {
    type Prices = { currency_code: string; rate: number }[];
    const first = deferred<Prices>();
    const second = deferred<Prices>();
    state.materials.getServicePrices.mockImplementation((id: string) => id === 'service-1' ? first.promise : second.promise);
    state.materials.searchServiceCatalogForPicker.mockResolvedValue({
      items: [{ service_id: 'service-1', service_name: 'Dock' }, { service_id: 'service-2', service_name: 'Keyboard' }],
      totalCount: 2,
    });
    await openAddPicker();
    await selectProduct('Dock');
    expect(state.materials.getServicePrices).toHaveBeenCalledWith('service-1');
    await selectProduct('Keyboard');
    expect(state.materials.getServicePrices).toHaveBeenCalledWith('service-2');
    expect(screen.getByText('materials.loadingPrices')).toBeVisible();
    expect(price()).toBeNull();
    expect(addButton()).toBeDisabled();
    attemptAdd();
    expect(state.materials.addTicketMaterial).not.toHaveBeenCalled();

    await act(async () => second.resolve([{ currency_code: 'EUR', rate: 3675 }]));
    expect(price()).toHaveValue('36.75');
    expect(priceSymbol('€')).toBeVisible();
    await act(async () => first.resolve([{ currency_code: 'USD', rate: 2500 }]));
    expect(price()).toHaveValue('36.75');
    expect(priceSymbol('€')).toBeVisible();
    expect(screen.getByText('EUR 36.75')).toBeVisible();
    submitAdd();
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledWith(expect.objectContaining({
      service_id: 'service-2', rate: 3675, currency_code: 'EUR',
    })));
  });

  it('reseeds the add-form rate and total when the catalog currency changes', async () => {
    state.materials.getServicePrices.mockResolvedValue([
      { currency_code: 'USD', rate: 2500 },
      { currency_code: 'EUR', rate: 3125 },
    ]);
    await openAddForm();
    fireEvent.change(screen.getByLabelText('materials.quantity'), { target: { value: '3' } });
    fireEvent.change(price(), { target: { value: '40' } });
    expect(screen.getByText('USD 120')).toBeVisible();
    const currency = document.getElementById('ticket-materials-card-currency-select')!;
    fireEvent.change(currency, { target: { value: 'EUR' } });
    expect(currency).toHaveValue('EUR');
    expect(price()).toHaveValue('31.25');
    expect(priceSymbol('€')).toBeVisible();
    expect(screen.getByText('EUR 93.75')).toBeVisible();
    submitAdd();
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledWith(expect.objectContaining({
      quantity: 3, rate: 3125, currency_code: 'EUR', billing_mode: 'billable',
    })));
  });

  it('reseeds from the new product even when its catalog price matches the previous product', async () => {
    const prices = [{ currency_code: 'USD', rate: 2500 }];
    state.materials.getServicePrices.mockResolvedValue(prices);
    state.materials.searchServiceCatalogForPicker.mockResolvedValue({
      items: [{ service_id: 'service-1', service_name: 'Dock' }, { service_id: 'service-2', service_name: 'Keyboard' }],
      totalCount: 2,
    });
    await openAddPicker();
    await selectProduct('Dock');
    await waitFor(() => expect(price()).toHaveValue('25.00'));
    fireEvent.change(price(), { target: { value: '40' } });
    expect(screen.getByText('USD 40')).toBeVisible();
    await selectProduct('Keyboard');
    await waitFor(() => expect(price()).toHaveValue('25.00'));
    expect(screen.getByText('USD 25')).toBeVisible();
    submitAdd();
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      service_id: 'service-2', rate: 2500, currency_code: 'USD',
    })));
  });

  it.each(['billable', 'non_billable', 'contract_covered'].flatMap((mode) => ['rejected', 'message', 'permission'].map((failure) => ({ mode, failure }))))('retries $failure catalog failure in $mode mode', async ({ mode, failure }) => {
    state.materials.getClientDefaultCurrencyForMaterial.mockResolvedValue('USD');
    state.materials.getServicePrices.mockResolvedValue([{ currency_code: 'EUR', rate: 3125 }]);
    if (failure === 'rejected') state.materials.getServicePrices.mockRejectedValueOnce(new Error('Lookup unavailable'));
    else state.materials.getServicePrices.mockResolvedValueOnce(failure === 'message'
      ? { actionError: 'Lookup unavailable' } : { permissionError: 'Lookup denied' });
    await openAddPicker();
    await selectProduct('Onsite setup');
    fireEvent.change(modeSelect(), { target: { value: mode } });
    expect(await screen.findByRole('alert')).toHaveTextContent('materials.pricesLoadError');
    expect(screen.queryByText('materials.noPrices')).toBeNull();
    expect(price()).toBeNull();
    expect(addButton()).toBeDisabled();
    submitAdd();
    attemptAdd();
    expect(state.materials.addTicketMaterial).not.toHaveBeenCalled();
    expect(state.materials.getClientDefaultCurrencyForMaterial).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'actions.retry' }));
    await waitFor(() => expect(price()).toHaveValue(mode === 'billable' ? '31.25' : '0.00'));
    expect(priceSymbol('€')).toBeVisible();
    expect(screen.getByText(mode === 'billable' ? 'EUR 31.25' : 'EUR 0')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    await waitFor(() => expect(addButton()).toBeEnabled());
    submitAdd();
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledWith(expect.objectContaining({
      rate: mode === 'billable' ? 3125 : 0, currency_code: 'EUR', billing_mode: mode,
    })));
  });

  it('shows the contract picker only for Covered by contract, lists names, and sends the chosen contract with a locked zero price', async () => {
    await openAddForm();
    expect(document.getElementById('ticket-materials-card-contract-select')).toBeNull();
    fireEvent.change(modeSelect(), { target: { value: 'contract_covered' } });
    const contract = await screen.findByRole('option', { name: 'Managed Services 2026' });
    expect(contract).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'materials.noSpecificContract' })).toBeInTheDocument();
    expect(state.materials.listClientActiveContractsForMaterial).toHaveBeenCalledWith('client-1');
    expect(price()).toBeDisabled();
    expect(price()).toHaveValue('0.00');
    fireEvent.change(document.getElementById('ticket-materials-card-contract-select')!, { target: { value: 'contract-1' } });
    submitAdd();
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledWith(expect.objectContaining({
      rate: 0, billing_mode: 'contract_covered', contract_id: 'contract-1',
    })));
  });

  it.each(['rejected', 'message', 'permission'])('shows a failed contract lookup for $0 and recovers on reload', async (failure) => {
    if (failure === 'rejected') state.materials.listClientActiveContractsForMaterial.mockRejectedValueOnce(new Error('Unavailable'));
    else state.materials.listClientActiveContractsForMaterial.mockResolvedValueOnce(failure === 'message'
      ? { actionError: 'Unavailable' } : { permissionError: 'Denied' });
    await openAddForm();
    fireEvent.change(modeSelect(), { target: { value: 'contract_covered' } });
    expect(await screen.findByText('materials.contractsLoadError')).toBeVisible();
    expect(screen.queryByText('materials.noActiveContracts')).toBeNull();
    expect(screen.queryByRole('option', { name: 'Managed Services 2026' })).toBeNull();
    fireEvent.change(modeSelect(), { target: { value: 'billable' } });
    fireEvent.change(modeSelect(), { target: { value: 'contract_covered' } });
    await screen.findByRole('option', { name: 'Managed Services 2026' });
    fireEvent.change(contractSelect(), { target: { value: 'contract-1' } });
    submitAdd();
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledWith(expect.objectContaining({
      billing_mode: 'contract_covered', contract_id: 'contract-1', rate: 0,
    })));
  });

  it('hides the contract picker again when switching back to billable', async () => {
    await openAddForm();
    fireEvent.change(modeSelect(), { target: { value: 'contract_covered' } });
    await screen.findByRole('option', { name: 'Managed Services 2026' });
    fireEvent.change(modeSelect(), { target: { value: 'billable' } });
    expect(document.getElementById('ticket-materials-card-contract-select')).toBeNull();
  });

  it('shows the empty hint when the client has no active contracts', async () => {
    state.materials.listClientActiveContractsForMaterial.mockResolvedValue([]);
    await openAddForm();
    fireEvent.change(modeSelect(), { target: { value: 'contract_covered' } });
    expect(await screen.findByText('materials.noActiveContracts')).toBeInTheDocument();
  });

  it('invalidates the selected contract and available options when the client changes', async () => {
    const client2 = deferred<{ contract_id: string; contract_name: string }[]>();
    state.materials.listClientActiveContractsForMaterial.mockImplementation((clientId: string) =>
      clientId === 'client-2' ? client2.promise : Promise.resolve([
        { contract_id: 'contract-1', contract_name: 'Managed Services 2026' },
      ]));
    const { rerender } = await openAddForm();
    fireEvent.change(modeSelect(), { target: { value: 'contract_covered' } });
    await screen.findByRole('option', { name: 'Managed Services 2026' });
    fireEvent.change(contractSelect(), { target: { value: 'contract-1' } });
    expect(contractSelect()).toHaveValue('contract-1');

    rerender(<TicketMaterialsCard ticketId="ticket-1" clientId="client-2" />);
    expect(state.materials.listClientActiveContractsForMaterial).toHaveBeenCalledWith('client-2');
    expect(contractSelect()).toHaveValue('__none__');
    expect(contractSelect()).toBeDisabled();
    expect(screen.queryByRole('option', { name: 'Managed Services 2026' })).toBeNull();
    expect(addButton()).toBeDisabled();
    attemptAdd();
    expect(state.materials.addTicketMaterial).not.toHaveBeenCalled();

    await act(async () => client2.resolve([{ contract_id: 'contract-2', contract_name: 'New client support' }]));
    expect(contractSelect()).toHaveValue('__none__');
    expect(screen.queryByRole('option', { name: 'Managed Services 2026' })).toBeNull();
    fireEvent.change(contractSelect(), { target: { value: 'contract-2' } });
    submitAdd();
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      client_id: 'client-2', contract_id: 'contract-2', rate: 0,
    })));
  });

  it.each([
    { locale: 'en', contractId: 'active', message: 'Choose an active contract or continue without one.' },
    { locale: 'fr', contractId: null, message: 'Choisissez un contrat actif ou continuez sans contrat.' },
  ] as const)('recovers a rejected add-form contract in $locale', async ({ locale, contractId, message }) => {
    state.locale = locale;
    const active = { contract_id: 'active', contract_name: 'Active support' };
    state.materials.listClientActiveContractsForMaterial
      .mockResolvedValueOnce([{ contract_id: 'expired', contract_name: 'Previous support' }, active])
      .mockResolvedValue([active]);
    state.materials.addTicketMaterial.mockResolvedValueOnce({
      actionError: 'contract_id must be an active contract',
      messageKey: 'features/tickets:errors.material.contractUnavailable',
    });
    await openAddForm();
    fireEvent.change(modeSelect(), { target: { value: 'contract_covered' } });
    await screen.findByRole('option', { name: 'Previous support' });
    fireEvent.change(contractSelect(), { target: { value: 'expired' } });
    fireEvent.change(screen.getByLabelText('materials.quantity'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('materials.descriptionOptional'), { target: { value: 'Retain this draft' } });
    submitAdd();
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.getByRole('alert')).not.toHaveTextContent('contract_id');
    expect(state.materials.addTicketMaterial).toHaveBeenNthCalledWith(1, expect.objectContaining({ contract_id: 'expired' }));
    await waitFor(() => expect(contractSelect()).toBeEnabled());
    expect(state.materials.listClientActiveContractsForMaterial).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('option', { name: 'Previous support' })).toBeNull();
    expect(addButton()).toBeDisabled();
    expect(screen.getByText(/Previous support/, { selector: 'p' })).toBeVisible();
    expect(screen.getByLabelText('materials.quantity')).toHaveValue(2);
    expect(screen.getByLabelText('materials.descriptionOptional')).toHaveValue('Retain this draft');
    expect(modeSelect()).toHaveValue('contract_covered');
    expect(price()).toHaveValue(locale === 'fr' ? '0,00' : '0.00');
    fireEvent.change(contractSelect(), { target: { value: contractId ?? '__none__' } });
    submitAdd();
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledTimes(2));
    const saved = state.materials.addTicketMaterial.mock.calls[1][0];
    expect(saved).toMatchObject({
      quantity: 2, description: 'Retain this draft', rate: 0, billing_mode: 'contract_covered', currency_code: 'USD',
    });
    if (contractId) expect(saved.contract_id).toBe(contractId);
    else expect(saved).not.toHaveProperty('contract_id');
  });

  it('locks the price at zero for non-billable materials and sends a zero rate', async () => {
    await openAddForm();
    fireEvent.change(price(), { target: { value: '19' } });
    fireEvent.change(modeSelect(), { target: { value: 'non_billable' } });
    expect(price()).toBeDisabled();
    expect(price()).toHaveValue('0.00');
    submitAdd();
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledWith(expect.objectContaining({
      rate: 0, billing_mode: 'non_billable',
    })));
  });

  it('keeps the typed override after a round trip through a zero-rate mode, and shows and sends the same rate', async () => {
    await openAddForm();
    fireEvent.change(price(), { target: { value: '40' } });
    fireEvent.change(modeSelect(), { target: { value: 'non_billable' } });
    expect(price()).toBeDisabled();
    expect(price()).toHaveValue('0.00');
    fireEvent.change(modeSelect(), { target: { value: 'billable' } });
    expect(price()).not.toBeDisabled();
    expect(price()).toHaveValue('40.00');
    submitAdd();
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledWith(expect.objectContaining({
      rate: 4000, currency_code: 'USD', billing_mode: 'billable',
    })));
  });

  describe.each([['non_billable'], ['contract_covered']])('priceless product in %s mode', (mode) => {
    const openPriceless = async () => {
      state.materials.getServicePrices.mockResolvedValue([]);
      const view = await openAddPicker();
      await selectProduct('Onsite setup');
      await screen.findByText('materials.noPrices');
      fireEvent.change(modeSelect(), { target: { value: mode } });
      return view;
    };

    it('blocks a denied price lookup and allows fallback after a successful empty retry', async () => {
      state.materials.getServicePrices
        .mockResolvedValueOnce({ permissionError: 'Permission denied: service catalog and inventory read required' })
        .mockResolvedValue([]);
      state.materials.getClientDefaultCurrencyForMaterial.mockResolvedValue(null);
      await openAddPicker();
      await selectProduct('Onsite setup');
      fireEvent.change(modeSelect(), { target: { value: mode } });

      expect(await screen.findByRole('alert')).toHaveTextContent('materials.pricesLoadError');
      expect(price()).toBeNull();
      expect(addButton()).toBeDisabled();
      submitAdd();
      attemptAdd();
      expect(state.materials.addTicketMaterial).not.toHaveBeenCalled();
      expect(state.materials.getClientDefaultCurrencyForMaterial).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: 'actions.retry' }));
      await waitFor(() => expect(price()).toHaveValue('0.00'));
      await waitFor(() => expect(addButton()).toBeEnabled());
      expect(priceSymbol('$')).toBeVisible();
      expect(screen.getByText('USD 0')).toBeVisible();
      expect(screen.queryByRole('alert')).toBeNull();
      submitAdd();
      await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        service_id: 'service-1', rate: 0, currency_code: 'USD', billing_mode: mode,
      })));
    });

    it("shows and sends the client's default currency when it differs from the tenant's", async () => {
      state.materials.getClientDefaultCurrencyForMaterial.mockResolvedValue('EUR');
      await openPriceless();
      await waitFor(() => expect(priceSymbol('€')).toBeVisible());
      await waitFor(() => expect(addButton()).toBeEnabled());
      expect(state.materials.getClientDefaultCurrencyForMaterial).toHaveBeenCalledWith('client-1', 'ticket-1');
      expect(screen.getByText('EUR 0')).toBeInTheDocument();
      submitAdd();
      await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledWith(expect.objectContaining({
        rate: 0, currency_code: 'EUR', billing_mode: mode,
      })));
    });

    it('falls back to the tenant currency when the client has none', async () => {
      state.materials.getClientDefaultCurrencyForMaterial.mockResolvedValue(null);
      await openPriceless();
      await waitFor(() => expect(priceSymbol('$')).toBeVisible());
      await waitFor(() => expect(addButton()).toBeEnabled());
      expect(screen.getByText('USD 0')).toBeInTheDocument();
      submitAdd();
      await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledWith(expect.objectContaining({
        rate: 0, currency_code: 'USD', billing_mode: mode,
      })));
    });

    it('blocks rejected, message and permission currency errors until the EUR lookup succeeds', async () => {
      state.materials.getClientDefaultCurrencyForMaterial
        .mockRejectedValueOnce(new Error('Currency unavailable'))
        .mockResolvedValueOnce({ actionError: 'Currency unavailable' })
        .mockResolvedValueOnce({ permissionError: 'Currency denied' })
        .mockResolvedValue('EUR');
      await openPriceless();
      for (const attempts of [1, 2, 3]) {
        expect(await screen.findByRole('alert')).toHaveTextContent('materials.clientCurrencyLoadError');
        expect(price()).toBeNull();
        expect(addButton()).toBeDisabled();
        attemptAdd();
        expect(state.materials.addTicketMaterial).not.toHaveBeenCalled();
        expect(state.materials.getClientDefaultCurrencyForMaterial).toHaveBeenCalledTimes(attempts);
        fireEvent.click(screen.getByRole('button', { name: 'actions.retry' }));
      }
      await waitFor(() => expect(price()).toHaveValue('0.00'));
      expect(priceSymbol('€')).toBeVisible();
      expect(screen.getByText('EUR 0')).toBeVisible();
      expect(state.materials.getClientDefaultCurrencyForMaterial.mock.calls).toEqual(Array(4).fill(['client-1', 'ticket-1']));
      await waitFor(() => expect(addButton()).toBeEnabled());
      submitAdd();
      await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledWith(expect.objectContaining({
        rate: 0, currency_code: 'EUR', billing_mode: mode,
      })));
    });
  });

  it('uses only the current client’s currency after a client change with an outstanding lookup', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    state.materials.getServicePrices.mockResolvedValue([]);
    state.materials.getClientDefaultCurrencyForMaterial.mockImplementation((id: string) =>
      id === 'client-1' ? first.promise : second.promise);
    const { rerender } = await openAddPicker();
    await selectProduct('Onsite setup');
    await screen.findByText('materials.noPrices');
    fireEvent.change(modeSelect(), { target: { value: 'non_billable' } });
    expect(state.materials.getClientDefaultCurrencyForMaterial).toHaveBeenCalledWith('client-1', 'ticket-1');
    rerender(<TicketMaterialsCard ticketId="ticket-1" clientId="client-2" />);
    expect(state.materials.getClientDefaultCurrencyForMaterial).toHaveBeenCalledWith('client-2', 'ticket-1');
    await act(async () => first.resolve('GBP'));
    expect(price()).toBeNull();
    expect(addButton()).toBeDisabled();
    attemptAdd();
    expect(state.materials.addTicketMaterial).not.toHaveBeenCalled();
    await act(async () => second.resolve('EUR'));
    expect(priceSymbol('€')).toBeVisible();
    submitAdd();
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      client_id: 'client-2', rate: 0, currency_code: 'EUR',
    })));
  });

  it('shows the French no-price warning and blocks Billable but allows Non-billable in the default currency', async () => {
    state.locale = 'fr';
    state.translate = true;
    state.materials.getServicePrices.mockResolvedValue([]);
    state.materials.searchServiceCatalogForPicker.mockResolvedValue({
      items: [{ service_id: 'service-1', service_name: 'Onsite setup' }], totalCount: 1,
    });
    render(<TicketMaterialsCard ticketId="ticket-1" clientId="client-1" />);
    fireEvent.click(await screen.findByRole('button', { name: fr.materials.addMaterial }));
    await selectProduct('Onsite setup');
    expect(await screen.findByText(fr.materials.noPrices)).toBeInTheDocument();
    const save = () => screen.getByRole('button', { name: fr.materials.addMaterial });
    expect(save()).toBeDisabled();
    fireEvent.change(modeSelect(), { target: { value: 'non_billable' } });
    expect(screen.queryByText(fr.materials.noPrices)).toBeNull();
    await waitFor(() => expect(save()).not.toBeDisabled());
    fireEvent.click(save());
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledWith(expect.objectContaining({
      rate: 0, currency_code: 'USD', billing_mode: 'non_billable',
    })));
  });

  it('offers asset ownership only for serialized products that create assets, prefilled from the product default', async () => {
    state.materials.getProductAvailability.mockResolvedValue([{ is_serialized: true, track_stock: false, locations: [] }]);
    state.materials.listAvailableStockUnitsForMaterial.mockResolvedValue([{ unit_id: 'unit-1', serial_number: 'SN1' }]);
    await openAddForm({ creates_asset_on_delivery: true, default_asset_ownership: 'msp' });
    const ownership = await waitFor(() => {
      const element = document.getElementById('ticket-materials-card-asset-ownership-select') as HTMLSelectElement | null;
      expect(element).not.toBeNull();
      return element!;
    });
    expect(ownership).toHaveValue('msp');
    expect(screen.getByLabelText('materials.quantity')).toBeDisabled();
    expect(screen.getByLabelText('materials.quantity')).toHaveValue(1);
    fireEvent.change(document.getElementById('ticket-materials-card-unit-select')!, { target: { value: 'unit-1' } });
    fireEvent.change(ownership, { target: { value: 'client' } });
    submitAdd();
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledWith(expect.objectContaining({
      unit_id: 'unit-1', asset_ownership: 'client',
    })));
  });

  it.each(['client', 'msp', null] as const)('submits explicit ownership from product default %s and refreshes Assets', async (ownership) => {
    state.materials.listAvailableStockUnitsForMaterial.mockResolvedValue([{ unit_id: 'unit-1', serial_number: 'SN1' }]);
    await openAddForm({ creates_asset_on_delivery: true, default_asset_ownership: ownership });
    const field = await screen.findByLabelText('materials.assetOwnership');
    expect(field).toHaveValue(ownership ?? 'client');
    fireEvent.change(document.getElementById('ticket-materials-card-unit-select')!, { target: { value: 'unit-1' } });
    submitAdd();
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      unit_id: 'unit-1', quantity: 1, asset_ownership: ownership ?? 'client',
    })));
    await waitFor(() => expect(state.mutateAssets).toHaveBeenCalledOnce());
    const matches = state.mutateAssets.mock.calls[0][0];
    expect(matches(['entity-assets', 'ticket', 'ticket-1'])).toBe(true);
  });

  it('hides ownership for an asset-creating serialized product with zero available units', async () => {
    state.materials.getProductAvailability.mockResolvedValue([{ is_serialized: true, track_stock: false, locations: [] }]);
    await openAddForm({ creates_asset_on_delivery: true, default_asset_ownership: 'msp' });
    expect(document.getElementById('ticket-materials-card-unit-select')).toBeInTheDocument();
    expect(screen.queryByLabelText('materials.assetOwnership')).toBeNull();
    expect(screen.getByLabelText('materials.quantity')).toHaveValue(1);
    submitAdd();
    expect(state.materials.addTicketMaterial).not.toHaveBeenCalled();
  });

  it('resets ownership and unit selection to the new available product defaults', async () => {
    state.materials.searchServiceCatalogForPicker.mockResolvedValue({
      items: [
        { service_id: 'service-1', service_name: 'Laptop', creates_asset_on_delivery: true, default_asset_ownership: 'msp' },
        { service_id: 'service-2', service_name: 'Dock', creates_asset_on_delivery: true },
      ], totalCount: 2,
    });
    state.materials.listAvailableStockUnitsForMaterial.mockImplementation(async (id: string) =>
      [{ unit_id: id === 'service-1' ? 'laptop-unit' : 'dock-unit', serial_number: id }]);
    await openAddPicker();
    await selectProduct('Laptop');
    expect(await screen.findByLabelText('materials.assetOwnership')).toHaveValue('msp');
    fireEvent.change(document.getElementById('ticket-materials-card-unit-select')!, { target: { value: 'laptop-unit' } });
    await selectProduct('Dock');
    expect(await screen.findByLabelText('materials.assetOwnership')).toHaveValue('client');
    expect(document.getElementById('ticket-materials-card-unit-select')).toHaveValue('');
    fireEvent.change(document.getElementById('ticket-materials-card-unit-select')!, { target: { value: 'dock-unit' } });
    await waitFor(() => expect(addButton()).toBeEnabled());
    submitAdd();
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      service_id: 'service-2', unit_id: 'dock-unit', quantity: 1, asset_ownership: 'client',
    })));
  });

  it('hides ownership during product switches and ignores late units from the previous product', async () => {
    const lateUnits = deferred<{ unit_id: string; serial_number: string }[]>();
    state.materials.searchServiceCatalogForPicker.mockResolvedValue({
      items: [
        { service_id: 'service-1', service_name: 'Laptop', creates_asset_on_delivery: true, default_asset_ownership: 'msp' },
        { service_id: 'service-2', service_name: 'Dock', creates_asset_on_delivery: true },
      ], totalCount: 2,
    });
    state.materials.listAvailableStockUnitsForMaterial
      .mockResolvedValueOnce([{ unit_id: 'unit-1', serial_number: 'SN1' }])
      .mockImplementationOnce(() => lateUnits.promise)
      .mockResolvedValueOnce([]);
    await openAddPicker();
    await selectProduct('Laptop');
    expect(await screen.findByLabelText('materials.assetOwnership')).toHaveValue('msp');
    fireEvent.change(document.getElementById('ticket-materials-card-unit-select')!, { target: { value: 'unit-1' } });
    await selectProduct('Dock');
    expect(screen.queryByLabelText('materials.assetOwnership')).toBeNull();
    await selectProduct('Laptop');
    await act(async () => lateUnits.resolve([{ unit_id: 'dock-unit', serial_number: 'Late dock' }]));
    expect(screen.queryByLabelText('materials.assetOwnership')).toBeNull();
    expect(screen.queryByRole('option', { name: 'Late dock' })).toBeNull();
    expect(document.getElementById('ticket-materials-card-unit-select')).toBeNull();
  });

  it('hides asset ownership for serialized products that do not create assets', async () => {
    state.materials.getProductAvailability.mockResolvedValue([{ is_serialized: true, track_stock: false, locations: [] }]);
    state.materials.listAvailableStockUnitsForMaterial.mockResolvedValue([{ unit_id: 'unit-1', serial_number: 'SN1' }]);
    await openAddForm({ creates_asset_on_delivery: false });
    await screen.findByRole('option', { name: 'SN1' });
    expect(document.getElementById('ticket-materials-card-asset-ownership-select')).toBeNull();
  });
});

describe('material edit with the actual currency input', () => {
  it.each([
    { raw: '22,50', submission: 'click' }, { raw: '22.50', submission: 'click' },
    { raw: '22,50', submission: 'keyboard' }, { raw: '22.50', submission: 'keyboard' },
  ])('submits French edit $raw safely by $submission', async ({ raw, submission }) => {
    state.locale = 'fr';
    const user = userEvent.setup();
    render(<TicketChargeEditDialog id="french-edit" quantity={1} description="Keep this"
      pricing={{ billingMode: 'billable', rate: 2500, currency: 'EUR' }}
      onSave={state.materials.updateTicketMaterial} onClose={vi.fn()} />);
    const input = screen.getByLabelText('materials.rate');
    await user.clear(input);
    await user.type(input, raw);
    expect(input).toHaveValue(raw);
    expect(input).toHaveFocus();
    if (submission === 'keyboard') await user.keyboard('{Enter}');
    else await user.click(screen.getByRole('button', { name: 'actions.saveChanges' }));
    await waitFor(() => expect(state.materials.updateTicketMaterial).toHaveBeenCalledExactlyOnceWith({
      quantity: 1, description: 'Keep this', rate: 2250,
    }));
  });

  it.each(['en', 'fr'] as const)('recovers a newly rejected edit contract in %s preserving the draft and override', async (locale) => {
    state.locale = locale;
    const active = { contract_id: 'active', contract_name: 'Active support' };
    state.materials.listClientActiveContractsForMaterial
      .mockResolvedValueOnce([{ contract_id: 'expired', contract_name: 'Previous support' }, active])
      .mockResolvedValue([active]);
    state.materials.updateTicketMaterial.mockResolvedValueOnce({
      actionError: 'Unavailable contract', messageKey: 'features/tickets:errors.material.contractUnavailable',
    });
    const close = vi.fn();
    render(<TicketChargeEditDialog id="retry-edit" quantity={2} description="Keep this"
      pricing={{ billingMode: 'billable', rate: 2500, currency: 'EUR', loadContracts: state.materials.listClientActiveContractsForMaterial }}
      onSave={state.materials.updateTicketMaterial} onClose={close} />);
    fireEvent.change(screen.getByLabelText('materials.rate'), { target: { value: locale === 'fr' ? '22,50' : '22.50' } });
    fireEvent.change(screen.getByLabelText('materials.billingMode'), { target: { value: 'contract_covered' } });
    await screen.findByRole('option', { name: 'Previous support' });
    fireEvent.change(contractSelect(), { target: { value: 'expired' } });
    fireEvent.click(screen.getByRole('button', { name: 'actions.saveChanges' }));
    expect(await screen.findByRole('alert')).toHaveTextContent({ en, fr }[locale].errors.material.contractUnavailable);
    await waitFor(() => expect(contractSelect()).toBeEnabled());
    expect(screen.getByRole('button', { name: 'actions.saveChanges' })).toBeDisabled();
    expect(screen.getByText(/Previous support/, { selector: 'p' })).toBeVisible();
    expect(screen.queryByRole('option', { name: 'Previous support' })).toBeNull();
    expect(screen.getByLabelText('fixedFeeServices.quantity')).toHaveValue(2);
    expect(screen.getByLabelText('fixedFeeServices.description')).toHaveValue('Keep this');
    fireEvent.change(screen.getByLabelText('materials.billingMode'), { target: { value: 'billable' } });
    expect(screen.getByLabelText('materials.rate')).toHaveValue(locale === 'fr' ? '22,50' : '22.50');
    fireEvent.change(screen.getByLabelText('materials.billingMode'), { target: { value: 'contract_covered' } });
    await screen.findByRole('option', { name: 'Active support' });
    fireEvent.change(contractSelect(), { target: { value: 'active' } });
    fireEvent.click(screen.getByRole('button', { name: 'actions.saveChanges' }));
    await waitFor(() => expect(state.materials.updateTicketMaterial).toHaveBeenLastCalledWith({
      quantity: 2, description: 'Keep this', billing_mode: 'contract_covered', contract_id: 'active', rate: 0,
    }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
  });
});

describe('ticket material rows: status badges and unbilled total', () => {
  const base = { service_name: 'Widget', quantity: 2, currency_code: 'USD' };
  it('maps billing state to badge and contract-name subtitle and totals only billable unbilled rows', async () => {
    state.materials.listTicketMaterials.mockResolvedValue([
      { ...base, ticket_material_id: 'm1', service_name: 'Pending item', rate: 1000, billing_mode: 'billable', is_billed: false },
      { ...base, ticket_material_id: 'm2', service_name: 'Billed item', rate: 5000, billing_mode: 'billable', is_billed: true },
      { ...base, ticket_material_id: 'm3', service_name: 'Free item', rate: 0, billing_mode: 'non_billable', is_billed: false },
      { ...base, ticket_material_id: 'm4', service_name: 'Covered item', rate: 0, billing_mode: 'contract_covered', contract_name: 'Managed Services 2026', contract_id: 'contract-1', is_billed: false },
      { ...base, ticket_material_id: 'm5', service_name: 'Covered no contract', rate: 0, billing_mode: 'contract_covered', is_billed: false },
    ]);
    render(<TicketMaterialsCard ticketId="ticket-1" clientId="client-1" />);
    const row = (name: RegExp) => screen.findByRole('row', { name });
    expect(within(await row(/Pending item/)).getByText('materials.pending')).toBeInTheDocument();
    expect(within(await row(/Billed item/)).getByText('materials.billed')).toBeInTheDocument();
    expect(within(await row(/Free item/)).getByText('materials.nonBillable')).toBeInTheDocument();
    const covered = await row(/Covered item/);
    expect(within(covered).getByText('materials.contractCovered')).toBeInTheDocument();
    expect(within(covered).getByText('Managed Services 2026')).toBeInTheDocument();
    expect(within(await row(/Covered no contract/)).getByText('materials.contractCovered')).toBeInTheDocument();
    // Only the pending billable row (2 x 10.00) counts toward the unbilled total.
    expect(screen.getByText('USD 20', { selector: 'span.font-semibold' })).toBeInTheDocument();
  });

  it('shows no unbilled total when only non-billable and covered rows are pending', async () => {
    state.materials.listTicketMaterials.mockResolvedValue([
      { ...base, ticket_material_id: 'm3', rate: 0, billing_mode: 'non_billable', is_billed: false },
    ]);
    render(<TicketMaterialsCard ticketId="ticket-1" clientId="client-1" />);
    await screen.findByRole('row', { name: /Widget/ });
    expect(screen.queryByText('materials.unbilled')).toBeNull();
  });

  it('opens the edit dialog with the stored contract shown by name and saves a mode change', async () => {
    state.materials.listTicketMaterials.mockResolvedValue([
      { ...base, client_id: 'client-1', ticket_material_id: 'm1', rate: 2500, billing_mode: 'billable', is_billed: false },
    ]);
    render(<TicketMaterialsCard ticketId="ticket-1" clientId="client-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'chargeEdit.edit' }));
    const rate = document.getElementById('ticket-materials-card-edit-dialog-rate-input') as HTMLInputElement;
    expect(rate).toHaveValue('25.00');
    fireEvent.change(document.getElementById('ticket-materials-card-edit-dialog-billing-mode-select')!, { target: { value: 'contract_covered' } });
    expect(rate).toBeDisabled();
    expect(rate).toHaveValue('0.00');
    fireEvent.change(await screen.findByRole('combobox', { name: 'materials.contract' }), { target: { value: 'contract-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'actions.saveChanges' }));
    await waitFor(() => expect(state.materials.updateTicketMaterial).toHaveBeenCalledWith('m1', {
      quantity: 2, description: '', rate: 0, billing_mode: 'contract_covered', contract_id: 'contract-1',
    }));
  });
});

describe('fixed-fee services card is unchanged by the charge table extensions', () => {
  it('keeps the Billed/Pending badges and totals only unbilled entries', async () => {
    state.fixedFees.listTicketFixedFeeServices.mockResolvedValue([
      { entry_id: 'fee-1', service_name: 'Software', quantity: 2, rate: 2500, currency_code: 'USD', is_billed: false },
      { entry_id: 'fee-3', service_name: 'Billed setup', quantity: 1, rate: 9000, currency_code: 'USD', is_billed: true },
    ]);
    render(<TicketFixedFeeServicesCard ticketId="ticket-1" />);
    const pending = await screen.findByRole('row', { name: /Software/ });
    expect(within(pending).getByText('materials.pending')).toBeInTheDocument();
    expect(within(screen.getByRole('row', { name: /Billed setup/ })).getByText('materials.billed')).toBeInTheDocument();
    expect(screen.getByText('USD 50', { selector: 'span.font-semibold' })).toBeInTheDocument();
    expect(screen.queryByText('materials.nonBillable')).toBeNull();
  });
});

describe('quick invoice fixed-fee selection', () => {
  it('includes fixed fees in selection totals and submits selected fee ids with other charge kinds', async () => {
    state.invoice.list.mockResolvedValue({
      ticketId: 'ticket-1', clientId: 'client-1', currencyCode: 'USD',
      timeItems: [],
      materialItems: [{ id: 'material-1', description: 'Widget', quantity: 1, rate: 1000, amount: 1000, version: 'material-v1' }],
      fixedFeeItems: [{ id: 'fee-1', serviceName: 'Setup', quantity: 2, rate: 2500, amount: 5000, version: 'fee-v1' }],
      excludedFixedFeeCount: 1, excludedMaterialCount: 0,
    });
    state.invoice.invoices.mockResolvedValue([]);
    state.invoice.generate.mockResolvedValue({
      success: true, invoice: { invoice_id: 'invoice-1', invoice_number: 'INV-1', total_amount: 6000, currencyCode: 'USD', status: 'draft' },
    });
    const chargesChanged = vi.fn();
    window.addEventListener('alga:ticket-charges-changed', chargesChanged);
    render(<QuickInvoiceTicketDialog ticket={{ ticket_id: 'ticket-1' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'quickInvoice.action' }));
    expect(await screen.findByText('quickInvoice.fixedFeeServices')).toBeInTheDocument();
    expect(screen.getByText('quickInvoice.excludedFixedFees')).toBeInTheDocument();
    expect(screen.getByText('USD 60')).toBeInTheDocument();
    const feeCheckbox = document.getElementById('quick-invoice-fixed-fee-fee-1');
    expect(feeCheckbox).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'quickInvoice.create' }));
    await waitFor(() => expect(state.invoice.generate).toHaveBeenCalledWith({
      ticketId: 'ticket-1', timeEntryIds: [], materialIds: ['material-1'], fixedFeeIds: ['fee-1'],
      sourceVersions: { 'material-1': 'material-v1', 'fee-1': 'fee-v1' },
    }));
    expect(await screen.findByRole('button', { name: /quickInvoice.viewInvoice/ })).toBeInTheDocument();
    expect(chargesChanged).toHaveBeenCalledTimes(1);
    expect((chargesChanged.mock.calls[0][0] as CustomEvent).detail).toEqual({ ticketId: 'ticket-1' });
    window.removeEventListener('alga:ticket-charges-changed', chargesChanged);
  });
});

describe('contract drafts across failed mode round-trip reloads', () => {
  it.each(['add', 'edit'].flatMap((surface) => ['rejected', 'message', 'permission'].flatMap((failure) =>
    [false, true].map((clear) => ({ surface, failure, clear })))))
  ('$surface preserves its draft after $failure and retries (clear=$clear)', async ({ surface, failure, clear }) => {
    const reload = deferred<unknown>();
    state.materials.listClientActiveContractsForMaterial
      .mockResolvedValueOnce([{ contract_id: 'contract-1', contract_name: 'Managed Services 2026' }])
      .mockImplementationOnce(() => reload.promise)
      .mockResolvedValue([{ contract_id: 'contract-1', contract_name: 'Managed Services 2026' }]);
    if (surface === 'add') await openAddForm();
    else render(<TicketChargeEditDialog id="reload-edit" quantity={1} description="Keep draft"
      pricing={{ billingMode: 'billable', rate: 2500, currency: 'USD',
        loadContracts: state.materials.listClientActiveContractsForMaterial }}
      onSave={state.materials.updateTicketMaterial} onClose={vi.fn()} />);
    const mode = () => screen.getByLabelText('materials.billingMode');
    const submit = () => surface === 'add' ? addButton() : screen.getByRole('button', { name: 'actions.saveChanges' });
    const action = surface === 'add' ? state.materials.addTicketMaterial : state.materials.updateTicketMaterial;
    const forceSubmit = () => fireEvent.submit(document.getElementById(surface === 'add'
      ? 'ticket-materials-card-add-form' : 'reload-edit-form')!);
    fireEvent.change(mode(), { target: { value: 'contract_covered' } });
    await screen.findByRole('option', { name: 'Managed Services 2026' });
    fireEvent.change(contractSelect(), { target: { value: 'contract-1' } });
    fireEvent.change(mode(), { target: { value: 'billable' } });
    fireEvent.change(mode(), { target: { value: 'contract_covered' } });
    expect(screen.getByText(/Managed Services 2026/, { selector: 'p' })).toBeVisible();
    expect(screen.queryByRole('option', { name: 'Managed Services 2026' })).toBeNull();
    expect(contractSelect()).toBeDisabled();
    expect(submit()).toBeDisabled();
    forceSubmit();
    expect(action).not.toHaveBeenCalled();
    await act(async () => {
      if (failure === 'rejected') reload.reject(new Error('Offline'));
      else reload.resolve(failure === 'message' ? { actionError: 'Offline' } : { permissionError: 'Denied' });
    });
    expect(await screen.findByText('materials.contractsLoadError')).toBeVisible();
    expect(screen.getByText(/Managed Services 2026/, { selector: 'p' })).toBeVisible();
    expect(screen.queryByRole('option', { name: 'Managed Services 2026' })).toBeNull();
    expect(submit()).toBeDisabled();
    forceSubmit();
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'catalogFilter.retry' }));
    await waitFor(() => expect(submit()).toBeEnabled());
    expect(contractSelect()).toHaveValue('contract-1');
    if (clear) fireEvent.change(contractSelect(), { target: { value: '__none__' } });
    fireEvent.click(submit());
    await waitFor(() => expect(action).toHaveBeenCalledOnce());
    const payload = action.mock.calls[0][0];
    expect(payload).toMatchObject({ billing_mode: 'contract_covered', rate: 0 });
    if (!clear) expect(payload.contract_id).toBe('contract-1');
    else if (surface === 'edit') expect(payload.contract_id).toBeNull();
    else expect(payload).not.toHaveProperty('contract_id');
  });
});

// These exercise the production Radix trigger, accessible-name computation,
// option registration and keyboard selection rather than the native test double.
describe('material selectors with real CustomSelect', () => {
  async function choose(user: ReturnType<typeof userEvent.setup>, name: string, option: string) {
    const trigger = screen.getByRole('combobox', { name, exact: true });
    expect(trigger).toHaveAccessibleName(name);
    trigger.focus();
    await user.keyboard('{Enter}');
    const item = await screen.findByRole('option', { name: option, exact: true });
    const options = screen.getAllByRole('option').filter((option) => option.getAttribute('aria-disabled') !== 'true');
    const index = options.indexOf(item);
    await user.keyboard('{Home}');
    await waitFor(() => expect(options[0]).toHaveFocus());
    for (let step = 1; step <= index; step++) {
      await user.keyboard('{ArrowDown}');
      await waitFor(() => expect(options[step]).toHaveFocus());
    }
    await user.keyboard('{Enter}');
    await waitFor(() => expect(trigger).toHaveTextContent(option));
  }

  it.each(['add', 'edit'])('%s removes an unavailable draft from actual options and recovers by keyboard without submission', async (surface) => {
    state.realSelect = true;
    const user = userEvent.setup();
    const active = { contract_id: 'active', contract_name: 'Active agreement' };
    state.materials.listClientActiveContractsForMaterial
      .mockResolvedValueOnce([{ contract_id: 'expired', contract_name: 'Previous agreement' }, active])
      .mockResolvedValue([active]);
    if (surface === 'add') await openAddForm();
    else render(<TicketChargeEditDialog id="refresh-edit" quantity={1} description="Keep draft"
      pricing={{ billingMode: 'billable', rate: 2500, currency: 'EUR', loadContracts: state.materials.listClientActiveContractsForMaterial }}
      onSave={state.materials.updateTicketMaterial} onClose={vi.fn()} />);
    await choose(user, 'materials.billingMode', 'materials.billingModeContractCovered');
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'materials.contract', exact: true })).toBeEnabled());
    await choose(user, 'materials.contract', 'Previous agreement');
    await choose(user, 'materials.billingMode', 'materials.billingModeBillable');
    await choose(user, 'materials.billingMode', 'materials.billingModeContractCovered');
    const contract = screen.getByRole('combobox', { name: 'materials.contract', exact: true });
    await waitFor(() => expect(contract).toBeEnabled());
    expect(contract).toHaveTextContent('Previous agreement');
    const submit = surface === 'add' ? addButton() : screen.getByRole('button', { name: 'actions.saveChanges' });
    expect(submit).toBeDisabled();
    contract.focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('option', { name: 'Active agreement' })).toBeInTheDocument();
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['materials.noSpecificContract', 'Active agreement']);
    expect(screen.queryByRole('option', { name: 'Previous agreement' })).toBeNull();
    await user.keyboard('{Escape}');
    await choose(user, 'materials.contract', 'Active agreement');
    expect(submit).toBeEnabled();
    await choose(user, 'materials.contract', 'materials.noSpecificContract');
    expect(submit).toBeEnabled();
    expect(state.materials.addTicketMaterial).not.toHaveBeenCalled();
    expect(state.materials.updateTicketMaterial).not.toHaveBeenCalled();
  });

  it('names and operates French Add billing mode, contract and ownership triggers by keyboard', async () => {
    state.realSelect = true;
    state.translate = true;
    state.locale = 'fr';
    state.materials.listAvailableStockUnitsForMaterial.mockResolvedValue([{ unit_id: 'unit-1', serial_number: 'SN1' }]);
    state.materials.searchServiceCatalogForPicker.mockResolvedValue({ items: [{
      service_id: 'service-1', service_name: 'Laptop', creates_asset_on_delivery: true, default_asset_ownership: 'msp',
    }], totalCount: 1 });
    const user = userEvent.setup();
    render(<TicketMaterialsCard ticketId="ticket-1" clientId="client-1" />);
    fireEvent.click(await screen.findByRole('button', { name: fr.materials.addMaterial }));
    await selectProduct('Laptop');
    await screen.findByRole('combobox', { name: fr.materials.assetOwnership, exact: true });
    await choose(user, fr.materials.billingMode, fr.materials.billingModeContractCovered);
    await waitFor(() => expect(screen.getByRole('combobox', { name: fr.materials.contract, exact: true })).toBeEnabled());
    await choose(user, fr.materials.contract, 'Managed Services 2026');
    await choose(user, fr.materials.assetOwnership, fr.materials.assetOwnershipClient);
    const unit = document.getElementById('ticket-materials-card-unit-select')!;
    unit.focus();
    await user.keyboard('{Enter}');
    const serial = await screen.findByRole('option', { name: 'SN1' });
    await user.keyboard('{End}');
    await waitFor(() => expect(serial).toHaveFocus());
    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('button', { name: fr.materials.addMaterial }));
    await waitFor(() => expect(state.materials.addTicketMaterial).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      contract_id: 'contract-1', billing_mode: 'contract_covered', asset_ownership: 'client', rate: 0,
    })));
  });

  it('names and operates French Edit mode and contract triggers by keyboard and submits', async () => {
    state.realSelect = true;
    state.translate = true;
    state.locale = 'fr';
    const user = userEvent.setup();
    render(<TicketChargeEditDialog id="accessible-edit" quantity={1} description=""
      pricing={{ billingMode: 'billable', rate: 2500, currency: 'EUR',
        loadContracts: state.materials.listClientActiveContractsForMaterial }}
      onSave={state.materials.updateTicketMaterial} onClose={vi.fn()} />);
    await choose(user, fr.materials.billingMode, fr.materials.billingModeContractCovered);
    await waitFor(() => expect(screen.getByRole('combobox', { name: fr.materials.contract, exact: true })).toBeEnabled());
    await choose(user, fr.materials.contract, 'Managed Services 2026');
    await user.click(screen.getByRole('button', { name: frCommon.actions.saveChanges }));
    await waitFor(() => expect(state.materials.updateTicketMaterial).toHaveBeenCalledExactlyOnceWith({
      quantity: 1, description: '', rate: 0, billing_mode: 'contract_covered', contract_id: 'contract-1',
    }));
  });
});

describe('contract lookup validity and client scope', () => {
  it.each(['add', 'edit'].flatMap((surface) => ['rejected', 'message', 'permission'].map((failure) => ({ surface, failure }))))
  ('$surface retains a server-rejected choice through $failure refresh and Retry', async ({ surface, failure }) => {
    const active = { contract_id: 'active', contract_name: 'Active agreement' };
    const rejected = { contract_id: 'expired', contract_name: 'Expired agreement' };
    state.materials.listClientActiveContractsForMaterial.mockResolvedValueOnce([rejected, active]);
    if (failure === 'rejected') state.materials.listClientActiveContractsForMaterial.mockRejectedValueOnce(new Error('Offline'));
    else state.materials.listClientActiveContractsForMaterial.mockResolvedValueOnce(failure === 'message'
      ? { actionError: 'Offline' } : { permissionError: 'Denied' });
    state.materials.listClientActiveContractsForMaterial.mockResolvedValue([active]);
    const action = surface === 'add' ? state.materials.addTicketMaterial : state.materials.updateTicketMaterial;
    action.mockResolvedValueOnce({ actionError: 'Unavailable', messageKey: 'features/tickets:errors.material.contractUnavailable' });
    if (surface === 'add') await openAddForm();
    else render(<TicketChargeEditDialog id="rejection-refresh" quantity={1} description="Keep this"
      pricing={{ billingMode: 'billable', rate: 2500, currency: 'EUR', loadContracts: state.materials.listClientActiveContractsForMaterial }}
      onSave={action} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('materials.billingMode'), { target: { value: 'contract_covered' } });
    await screen.findByRole('option', { name: rejected.contract_name });
    fireEvent.change(contractSelect(), { target: { value: rejected.contract_id } });
    const submit = surface === 'add' ? addButton() : screen.getByRole('button', { name: 'actions.saveChanges' });
    fireEvent.click(submit);
    await screen.findByText('materials.contractsLoadError');
    expect(screen.getByText('Expired agreement', { selector: 'p' })).toBeVisible();
    expect(submit).toBeDisabled();
    expect(action).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'catalogFilter.retry' }));
    await screen.findByText(en.materials.selectedContractUnavailable.replace('{{contract}}', rejected.contract_name));
    expect(screen.queryByRole('option', { name: rejected.contract_name })).toBeNull();
    expect(submit).toBeDisabled();
    fireEvent.change(contractSelect(), { target: { value: active.contract_id } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    expect(action.mock.calls[1][0]).toMatchObject({ billing_mode: 'contract_covered', rate: 0, contract_id: active.contract_id });
  });

  it('keeps Edit in the material client context while the ticket client changes and on reopen', async () => {
    const pending = deferred<{ contract_id: string; contract_name: string }[]>();
    const saved = { contract_id: 'contract-1', contract_name: 'Material client agreement' };
    state.materials.listTicketMaterials.mockResolvedValue([{
      ticket_material_id: 'm1', client_id: 'client-1', service_name: 'Covered hardware', quantity: 1,
      rate: '0', currency_code: 'EUR', billing_mode: 'contract_covered', is_billed: false,
      ...saved,
    }]);
    state.materials.listClientActiveContractsForMaterial.mockImplementation((client: string) =>
      client === 'client-1' ? pending.promise : Promise.resolve([{ contract_id: 'contract-2', contract_name: 'Ticket client agreement' }]));
    const view = render(<TicketMaterialsCard ticketId="ticket-1" clientId="client-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'chargeEdit.edit' }));
    view.rerender(<TicketMaterialsCard ticketId="ticket-1" clientId="client-2" />);
    fireEvent.change(screen.getByLabelText('fixedFeeServices.description'), { target: { value: 'Description only' } });
    expect(screen.getByRole('button', { name: 'actions.saveChanges' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'actions.saveChanges' }));
    await waitFor(() => expect(state.materials.updateTicketMaterial).toHaveBeenCalledExactlyOnceWith('m1', {
      quantity: 1, description: 'Description only',
    }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await act(async () => pending.resolve([saved]));
    fireEvent.click(screen.getByRole('button', { name: 'chargeEdit.edit' }));
    expect(await screen.findByRole('option', { name: saved.contract_name })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Ticket client agreement' })).toBeNull();
    expect(state.materials.listClientActiveContractsForMaterial.mock.calls).toEqual([['client-1'], ['client-1']]);
  });

  it.each(['pending', 'rejected', 'message', 'permission'])('saves unrelated edits to persisted empty coverage during %s lookup', async (failure) => {
    const pending = deferred<never>();
    if (failure === 'pending') state.materials.listClientActiveContractsForMaterial.mockReturnValue(pending.promise);
    else if (failure === 'rejected') state.materials.listClientActiveContractsForMaterial.mockRejectedValue(new Error('Offline'));
    else state.materials.listClientActiveContractsForMaterial.mockResolvedValue(failure === 'message'
      ? { actionError: 'Offline' } : { permissionError: 'Denied' });
    render(<TicketChargeEditDialog id="empty-edit" quantity={1} description="Old"
      pricing={{ billingMode: 'contract_covered', rate: '0', currency: 'EUR', contractId: null,
        loadContracts: state.materials.listClientActiveContractsForMaterial }}
      onSave={state.materials.updateTicketMaterial} onClose={vi.fn()} />);
    if (failure !== 'pending') await screen.findByText('materials.contractsLoadError');
    fireEvent.change(screen.getByLabelText('fixedFeeServices.description'), { target: { value: 'Revised' } });
    fireEvent.change(screen.getByLabelText('fixedFeeServices.quantity'), { target: { value: '2' } });
    expect(screen.getByLabelText('materials.rate')).toBeDisabled();
    expect(screen.getByLabelText('materials.rate')).toHaveValue('0.00');
    expect(screen.getByRole('button', { name: 'actions.saveChanges' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'actions.saveChanges' }));
    await waitFor(() => expect(state.materials.updateTicketMaterial).toHaveBeenCalledExactlyOnceWith({ quantity: 2, description: 'Revised' }));
  });

  it.each(['add', 'edit'])('%s requires an explicit clear when the retry no longer lists the draft contract', async (surface) => {
    state.materials.listClientActiveContractsForMaterial
      .mockResolvedValueOnce([{ contract_id: 'contract-1', contract_name: 'Managed Services 2026' }])
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValue([]);
    if (surface === 'add') await openAddForm();
    else render(<TicketChargeEditDialog id="missing-edit" quantity={1} description=""
      pricing={{ billingMode: 'billable', rate: 2500, currency: 'USD', loadContracts: state.materials.listClientActiveContractsForMaterial }}
      onSave={state.materials.updateTicketMaterial} onClose={vi.fn()} />);
    const submit = () => surface === 'add' ? addButton() : screen.getByRole('button', { name: 'actions.saveChanges' });
    const mode = screen.getByLabelText('materials.billingMode');
    fireEvent.change(mode, { target: { value: 'contract_covered' } });
    await screen.findByRole('option', { name: 'Managed Services 2026' });
    fireEvent.change(contractSelect(), { target: { value: 'contract-1' } });
    fireEvent.change(mode, { target: { value: 'billable' } });
    fireEvent.change(mode, { target: { value: 'contract_covered' } });
    await screen.findByText('materials.contractsLoadError');
    fireEvent.click(screen.getByRole('button', { name: 'catalogFilter.retry' }));
    await screen.findByText(en.materials.selectedContractUnavailable.replace('{{contract}}', 'Managed Services 2026'));
    expect(screen.getByText(/Managed Services 2026/, { selector: 'p' })).toBeVisible();
    expect(screen.queryByRole('option', { name: 'Managed Services 2026' })).toBeNull();
    expect(submit()).toBeDisabled();
    fireEvent.change(contractSelect(), { target: { value: '__none__' } });
    expect(submit()).toBeEnabled();
    fireEvent.click(submit());
    const action = surface === 'add' ? state.materials.addTicketMaterial : state.materials.updateTicketMaterial;
    await waitFor(() => expect(action).toHaveBeenCalledOnce());
    if (surface === 'add') expect(action.mock.calls[0][0]).not.toHaveProperty('contract_id');
    else expect(action.mock.calls[0][0].contract_id).toBeNull();
  });

  it.each(['rejected', 'message', 'permission'])('allows unrelated edits retaining a saved contract when lookup is %s', async (failure) => {
    if (failure === 'rejected') state.materials.listClientActiveContractsForMaterial.mockRejectedValue(new Error('Offline'));
    else state.materials.listClientActiveContractsForMaterial.mockResolvedValue(failure === 'message'
      ? { actionError: 'Offline' } : { permissionError: 'Denied' });
    render(<TicketChargeEditDialog id="stored-edit" quantity={1} description="Old"
      pricing={{ billingMode: 'contract_covered', rate: 0, currency: 'EUR', contractId: 'saved', contractName: 'Previous agreement',
        loadContracts: state.materials.listClientActiveContractsForMaterial }}
      onSave={state.materials.updateTicketMaterial} onClose={vi.fn()} />);
    await screen.findByText('materials.contractsLoadError');
    expect(screen.getByText('Previous agreement', { selector: 'p' })).toBeVisible();
    expect(screen.queryByRole('option', { name: 'Previous agreement' })).toBeNull();
    fireEvent.change(screen.getByLabelText('fixedFeeServices.description'), { target: { value: 'Revised' } });
    fireEvent.click(screen.getByRole('button', { name: 'actions.saveChanges' }));
    await waitFor(() => expect(state.materials.updateTicketMaterial).toHaveBeenCalledExactlyOnceWith({ quantity: 1, description: 'Revised' }));
  });

  it.each(['add', 'edit'])('%s ignores a late reload from the previous client', async (surface) => {
    const late = deferred<{ contract_id: string; contract_name: string }[]>();
    const current = deferred<{ contract_id: string; contract_name: string }[]>();
    state.materials.listClientActiveContractsForMaterial
      .mockResolvedValueOnce([{ contract_id: 'contract-1', contract_name: 'Managed Services 2026' }])
      .mockImplementationOnce(() => late.promise)
      .mockImplementationOnce(() => current.promise);
    const firstLoader = () => state.materials.listClientActiveContractsForMaterial('client-1');
    const secondLoader = () => state.materials.listClientActiveContractsForMaterial('client-2');
    const edit = (loadContracts: typeof firstLoader) => <TicketChargeEditDialog id="scope-edit" quantity={1} description=""
      pricing={{ billingMode: 'billable', rate: 2500, currency: 'USD', clientId: loadContracts === firstLoader ? 'client-1' : 'client-2', loadContracts }}
      onSave={state.materials.updateTicketMaterial} onClose={vi.fn()} />;
    const view = surface === 'add' ? await openAddForm() : render(edit(firstLoader));
    const mode = screen.getByLabelText('materials.billingMode');
    fireEvent.change(mode, { target: { value: 'contract_covered' } });
    await screen.findByRole('option', { name: 'Managed Services 2026' });
    fireEvent.change(contractSelect(), { target: { value: 'contract-1' } });
    fireEvent.change(mode, { target: { value: 'billable' } });
    fireEvent.change(mode, { target: { value: 'contract_covered' } });
    view.rerender(surface === 'add' ? <TicketMaterialsCard ticketId="ticket-1" clientId="client-2" /> : edit(secondLoader));
    expect(contractSelect()).toHaveValue('__none__');
    await act(async () => late.resolve([{ contract_id: 'contract-1', contract_name: 'Managed Services 2026' }]));
    expect(screen.queryByRole('option', { name: 'Managed Services 2026' })).toBeNull();
    expect(contractSelect()).toBeDisabled();
    await act(async () => current.resolve([{ contract_id: 'contract-2', contract_name: 'New client agreement' }]));
    expect(contractSelect()).toHaveValue('__none__');
    expect(screen.queryByRole('option', { name: 'Managed Services 2026' })).toBeNull();
    expect(screen.getByRole('option', { name: 'New client agreement' })).toBeInTheDocument();
  });
});
