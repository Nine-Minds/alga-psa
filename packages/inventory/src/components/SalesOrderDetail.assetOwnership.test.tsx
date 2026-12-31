// @vitest-environment jsdom

import React from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SalesOrderDetail } from './SalesOrderDetail';

/** Fulfil dialog asset-ownership select (S7 / F015, T007). */

const actions = vi.hoisted(() => ({
  getSalesOrder: vi.fn(),
  listFulfillmentCandidateUnits: vi.fn(),
}));

vi.mock('../actions', () => ({
  getSalesOrder: (...a: unknown[]) => actions.getSalesOrder(...a),
  computeBackorder: vi.fn(async () => []),
  suggestPoFromBackorder: vi.fn(),
  reopenSalesOrder: vi.fn(),
  createDropShipForSoLine: vi.fn(),
  listVendors: vi.fn(async () => []),
  listFulfillmentCandidateUnits: (...a: unknown[]) => actions.listFulfillmentCandidateUnits(...a),
}));
vi.mock('../actions/salesOrderLinkActions', () => ({ listSalesOrderInvoices: vi.fn(async () => []) }));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/lib', () => ({ useCurrencyFormat: () => ({ money: (n: number) => String(n) }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (_key: string, fallback?: string, values?: Record<string, unknown>) =>
    (typeof fallback === 'string' ? fallback : _key).replace(/{{(\w+)}}/g, (_m, n) => String(values?.[n] ?? ''));
  return { useTranslation: () => ({ t }), useOptionalI18n: () => null };
});
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  Dialog: ({ id, isOpen, children, footer }: any) => (isOpen ? <section id={id}>{children}{footer}</section> : null),
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant: _v, size: _s, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ label, ...props }: any) => <label>{label && <span>{label}</span>}<input {...props} /></label>,
}));
vi.mock('@alga-psa/ui/components/SearchInput', () => ({ SearchInput: () => <input /> }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/Checkbox', () => ({
  Checkbox: ({ checked, onChange, id }: any) => <input id={id} type="checkbox" checked={checked} onChange={onChange} />,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, options, onValueChange }: any) => (
    <select id={id} value={value ?? ''} onChange={(e) => onValueChange(e.target.value)}>
      {options.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));

function line(overrides: Record<string, unknown>) {
  return {
    so_line_id: 'line-1', so_id: 'so-1', service_id: 'svc-1', service_name: 'Laptop', sku: 'L1',
    description: 'Laptop', quantity_ordered: 1, quantity_fulfilled: 0, quantity_invoiced: 0,
    unit_price: 100, fulfillment_type: 'from_stock', track_stock: true, is_serialized: true,
    creates_asset_on_delivery: true, default_asset_ownership: null, drop_ship_po_number: null,
    reserved_location_id: null, ...overrides,
  };
}

const OWNERSHIP = 'so-fulfill-asset-ownership';
const select = () => document.getElementById(OWNERSHIP) as HTMLSelectElement | null;
const fulfillAndInvoice = vi.fn();

async function openFulfill(l: any) {
  actions.getSalesOrder.mockResolvedValue({
    so_id: 'so-1', so_number: 'SO-1', status: 'confirmed', currency_code: 'USD', client_name: 'Acme', lines: [l],
  });
  actions.listFulfillmentCandidateUnits.mockResolvedValue(
    l.is_serialized
      ? [{ unit_id: 'u1', serial_number: 'SN1', mac_address: null, location_name: 'Main', allocated_to_this_line: true, foreign_soft_allocated: false, foreign_hard_hold: false }]
      : [],
  );
  render(
    <SalesOrderDetail
      soId="so-1" onClose={vi.fn()} onChanged={vi.fn()} locations={[]}
      fulfillAndInvoice={fulfillAndInvoice} generateInvoice={vi.fn()} confirmDropShip={vi.fn()}
    />,
  );
  const btn = await waitFor(() => {
    const el = document.getElementById('so-line-fulfill-line-1');
    expect(el).toBeTruthy();
    return el!;
  });
  fireEvent.click(btn);
  await waitFor(() => expect(document.getElementById('so-fulfill-dialog')).toBeTruthy());
}

describe('SalesOrderDetail fulfil dialog asset ownership', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fulfillAndInvoice.mockResolvedValue({
      fulfillment: { quantity_fulfilled: 1, line_quantity_fulfilled: 1, so_status: 'fulfilled', warnings: [], asset_ids: [] },
      invoice: null,
    });
  });
  afterEach(cleanup);

  it('is shown for a serialized asset-creating line and prefilled from the product default', async () => {
    await openFulfill(line({ default_asset_ownership: 'msp' }));
    expect(select()).not.toBeNull();
    expect(Array.from(select()!.options).map((o) => o.value)).toEqual(['client', 'msp']);
    expect(select()!.value).toBe('msp');
  });

  it('falls back to client when the product has no default', async () => {
    await openFulfill(line({ default_asset_ownership: null }));
    expect(select()!.value).toBe('client');
  });

  it('sends the chosen asset_ownership with the fulfilment', async () => {
    await openFulfill(line({ default_asset_ownership: null }));
    await waitFor(() => expect((document.getElementById('so-fulfill-unit-u1') as HTMLInputElement)?.checked).toBe(true));
    fireEvent.change(select()!, { target: { value: 'msp' } });
    fireEvent.click(document.getElementById('so-fulfill-submit')!);
    await waitFor(() =>
      expect(fulfillAndInvoice).toHaveBeenCalledWith('line-1', { unit_ids: ['u1'], asset_ownership: 'msp' }),
    );
  });

  it('is hidden and not sent for a serialized line that does not create assets', async () => {
    await openFulfill(line({ creates_asset_on_delivery: false, default_asset_ownership: 'msp' }));
    expect(select()).toBeNull();
    await waitFor(() => expect((document.getElementById('so-fulfill-unit-u1') as HTMLInputElement)?.checked).toBe(true));
    fireEvent.click(document.getElementById('so-fulfill-submit')!);
    await waitFor(() => expect(fulfillAndInvoice).toHaveBeenCalledTimes(1));
    expect(fulfillAndInvoice.mock.calls[0][1]).not.toHaveProperty('asset_ownership');
  });

  it('is hidden and not sent for a non-serialized line', async () => {
    await openFulfill(line({ is_serialized: false, creates_asset_on_delivery: true }));
    expect(select()).toBeNull();
    fireEvent.click(document.getElementById('so-fulfill-submit')!);
    await waitFor(() => expect(fulfillAndInvoice).toHaveBeenCalledTimes(1));
    expect(fulfillAndInvoice.mock.calls[0][1]).not.toHaveProperty('asset_ownership');
  });
});
