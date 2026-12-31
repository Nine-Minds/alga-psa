// @vitest-environment jsdom

/**
 * Product label entry points in the inventory package: Stock Overview (row, bulk and the drill-in),
 * PO receiving (offered after a receipt, quantity and location prefilled, serialized lines also offering
 * the existing per-unit labels), the sales order detail and the transfers list (both passing the origin
 * the optional "For" line names).
 *
 * The dialog itself is tested in packages/ui; here only the hand-off matters: which class, which ids,
 * which quantities, which location and which origin.
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const PRODUCT_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const PRODUCT_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const PRODUCT_C = 'bbbbbbbb-0000-4000-8000-000000000009';
const LOCATION = 'cccccccc-0000-4000-8000-000000000003';
const PO_ID = 'dddddddd-0000-4000-8000-000000000004';
const PO_LINE = 'eeeeeeee-0000-4000-8000-000000000005';
const SO_ID = 'ffffffff-0000-4000-8000-000000000006';
const TRANSFER = '99999999-0000-4000-8000-000000000007';
const UNIT = '88888888-0000-4000-8000-000000000008';

const nav = vi.hoisted(() => ({ params: new URLSearchParams(), push: vi.fn(), replace: vi.fn() }));
const actions = vi.hoisted(() => ({
  listInventoryProducts: vi.fn(),
  receiveStockManual: vi.fn(),
  submitShortcut: vi.fn(),
  listStockLocations: vi.fn(),
  getStockLevelsForProduct: vi.fn(),
  getPurchaseOrder: vi.fn(),
  receivePoLine: vi.fn(),
  getTransfer: vi.fn(),
  dispatchTransfer: vi.fn(),
  getSalesOrder: vi.fn(),
  listSalesOrderInvoices: vi.fn(),
  previewBackorder: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, replace: nav.replace, refresh: vi.fn() }),
  usePathname: () => '/msp/inventory/stock',
  useSearchParams: () => nav.params,
}));

vi.mock('../actions', () => ({
  listInventoryProducts: (...a: unknown[]) => actions.listInventoryProducts(...a),
  listStockLocations: (...a: unknown[]) => actions.listStockLocations(...a),
  getStockLevelsForProduct: (...a: unknown[]) => actions.getStockLevelsForProduct(...a),
  getPurchaseOrder: (...a: unknown[]) => actions.getPurchaseOrder(...a),
  receivePoLine: (...a: unknown[]) => actions.receivePoLine(...a),
  getTransfer: (...a: unknown[]) => actions.getTransfer(...a),
  getSalesOrder: (...a: unknown[]) => actions.getSalesOrder(...a),
  listSalesOrderInvoices: (...a: unknown[]) => actions.listSalesOrderInvoices(...a),
  previewBackorder: (...a: unknown[]) => actions.previewBackorder(...a),
  receiveStockManual: actions.receiveStockManual,
  rebuildStockCaches: vi.fn(),
  listPurchaseOrders: vi.fn(async () => []),
  createPurchaseOrder: vi.fn(),
  submitPurchaseOrder: vi.fn(),
  cancelPurchaseOrder: vi.fn(),
  listVendors: vi.fn(async () => []),
  listTransfers: vi.fn(async () => []),
  dispatchTransfer: actions.dispatchTransfer,
  computeLoadList: vi.fn(),
  receiveTransfer: vi.fn(),
  cancelTransfer: vi.fn(),
  listFulfillmentCandidates: vi.fn(async () => []),
  fulfillSalesOrderLine: vi.fn(),
  confirmDropShipShipment: vi.fn(),
  createDropShipPo: vi.fn(),
  generateSalesOrderInvoice: vi.fn(),
  reopenSalesOrder: vi.fn(),
  createBackorderPo: vi.fn(),
}));

vi.mock('../actions/salesOrderLinkActions', () => ({
  listSalesOrderInvoices: (...a: unknown[]) => actions.listSalesOrderInvoices(...a),
}));

vi.mock('react-hot-toast', () => {
  const toast = Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() });
  return { toast, default: toast };
});
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, fallback?: string, values?: Record<string, unknown>) =>
    (typeof fallback === 'string' ? fallback : key).replace(/\{\{(\w+)\}\}/g, (_m, n) => String(values?.[n] ?? ''));
  return {
  useFormatters: () => ({ formatDate: (date: Date) => date.toISOString().slice(0, 10), formatNumber: String, formatCurrency: String }),
  useTranslation: () => ({ t }), useOptionalI18n: () => null };
});
vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({ money: (n: number) => `$${n}` }),
  useFormatters: () => ({ formatDate: (v: unknown) => String(v ?? '') }),
}));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  usePageCreateShortcut: () => undefined,
  useDialogSubmitShortcut: (submit: () => void, options: { enabled: boolean }) => {
    if (options.enabled) actions.submitShortcut.mockImplementation(submit);
  },
}));
vi.mock('@alga-psa/ui/hooks', async () => {
  const actual = await vi.importActual<any>('@alga-psa/ui/hooks/useRangeSelection');
  return { useRangeSelection: actual.useRangeSelection };
});

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data = [], columns = [], onRowClick }: any) => (
    <table id={id}>
      <tbody>
        {data.map((rec: any, i: number) => (
          <tr key={i} onClick={() => onRowClick?.(rec)}>
            {columns.map((c: any, j: number) => (
              <td key={j}>{c.render ? c.render(rec[c.dataIndex], rec, i) : String(rec[c.dataIndex] ?? '')}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: React.forwardRef<HTMLButtonElement, any>(({ children, variant: _v, size: _s, ...props }, ref) => (
    <button ref={ref} {...props}>{children}</button>
  )),
}));
vi.mock('@alga-psa/ui/components/Checkbox', () => ({
  Checkbox: ({ id, checked, onChange, onClick, indeterminate: _i, skipRegistration: _s, ...rest }: any) => (
    <input type="checkbox" id={id} aria-label={id} checked={Boolean(checked)} onChange={onChange ?? (() => undefined)} onClick={onClick} {...rest} />
  ),
}));
vi.mock('@alga-psa/ui/components/BulkActionBar', () => ({
  BulkActionBar: ({ idPrefix, count, actions: list = [] }: any) =>
    count > 0 ? (
      <div id={idPrefix}>
        {list.map((a: any) => (
          <button key={a.id} id={`${idPrefix}-${a.id}`} onClick={a.onClick}>{a.label}</button>
        ))}
      </div>
    ) : null,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  Dialog: ({ id, isOpen, title, children, footer }: any) =>
    isOpen ? <section id={id}><h2>{title}</h2>{children}{footer}</section> : null,
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/SearchInput', () => ({ SearchInput: () => null }));
vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ id, value, onChange, label }: any) => (
    <label>{label}<input id={id} aria-label={id} value={value ?? ''} onChange={onChange ?? (() => undefined)} /></label>
  ),
}));
vi.mock('@alga-psa/ui/components/TextArea', () => ({
  TextArea: ({ id, value, onChange }: any) => <textarea id={id} value={value ?? ''} onChange={onChange ?? (() => undefined)} />,
}));
vi.mock('@alga-psa/ui/components/CurrencyInput', () => ({
  CurrencyInput: ({ id, onChange }: { id: string; onChange: (value: number) => void }) => (
    <input id={id} aria-label={id} onChange={event => onChange(Number(event.target.value))} />
  ),
}));
vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));
vi.mock('@alga-psa/ui/components/Label', () => ({ Label: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/SearchableSelect', () => ({ SearchableSelect: () => null }));
vi.mock('@alga-psa/ui/components/EmptyState', () => ({ EmptyState: ({ title }: any) => <p>{title}</p> }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options = [] }: any) => (
    <select id={id} aria-label={id} value={value ?? ''} onChange={(e) => onValueChange?.(e.target.value)}>
      {options.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));
vi.mock('./ImportOpeningBalances', () => ({ ImportOpeningBalances: () => null }));
vi.mock('./PoLandedCostDialog', () => ({ PoLandedCostDialog: () => null }));

// Counts renders of the dialog itself, not of its markup: a screen guards it on its trigger state, so
// until a print is asked for the component is never called at all.
const printDialog = vi.hoisted(() => ({ renders: 0 }));

// The hand-off under test: everything the dialog was handed is reflected onto one element.
vi.mock('@alga-psa/ui/components/labels/LabelPrintDialog', () => ({
  LabelPrintDialog: (props: any) => {
    printDialog.renders += 1;
    return props.isOpen ? (
      <div
        data-testid={`label-dialog-${props.idPrefix}`}
        data-label-class={props.labelClass}
        data-ids={JSON.stringify(props.ids)}
        data-quantities={JSON.stringify(props.defaultQuantities ?? null)}
        data-record-labels={JSON.stringify(props.recordLabels ?? null)}
        data-location={props.locationId ?? ''}
        data-context={JSON.stringify(props.productContext ?? null)}
      />
    ) : null;
  },
}));

import { StockOverview } from './StockOverview';
import { PurchaseOrdersManager } from './PurchaseOrdersManager';
import { SalesOrderDetail } from './SalesOrderDetail';
import { TransfersManager } from './TransfersManager';

const product = (serviceId: string, name: string, sku: string, onHand: number) => ({
  service_id: serviceId,
  service_name: name,
  sku,
  on_hand: onHand,
  available: onHand,
  needs_reorder: false,
  any_out: false,
  out_locations: 0,
  low_locations: 0,
  track_stock: true,
  is_serialized: false,
  is_kit: false,
  creates_asset_on_delivery: false,
  cost_currency: 'USD',
  kit_pricing_mode: 'sum',
  tenant: 't',
});

const dialog = (prefix: string) => screen.getByTestId(`label-dialog-${prefix}`);

beforeEach(() => {
  nav.params = new URLSearchParams();
  printDialog.renders = 0;
  for (const fn of Object.values(actions)) fn.mockReset();
  actions.listInventoryProducts.mockResolvedValue([
    product(PRODUCT_A, 'UniFi 6 Pro', 'FTS-00064', 7),
    product(PRODUCT_B, 'PoE injector', 'FTS-00065', 3),
  ]);
  actions.listStockLocations.mockResolvedValue([{ location_id: LOCATION, name: 'Main Warehouse', is_default: true, is_active: true }]);
  actions.getStockLevelsForProduct.mockResolvedValue([]);
});
afterEach(cleanup);

describe('StockOverview product labels', () => {
  const renderStock = () =>
    render(<StockOverview initialProducts={[product(PRODUCT_A, 'UniFi 6 Pro', 'FTS-00064', 7), product(PRODUCT_B, 'PoE injector', 'FTS-00065', 3)] as never} />);

  it('validates receipt quantities and costs through the registered save shortcut', () => {
    renderStock();
    fireEvent.click(document.getElementById(`receive-stock-${PRODUCT_A}`)!);
    fireEvent.change(screen.getByLabelText('receive-stock-unit-cost'), { target: { value: '-1' } });
    act(() => { actions.submitShortcut(); });
    expect(screen.getByRole('button', { name: 'Quantity' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Unit cost' })).toBeTruthy();
    expect(actions.receiveStockManual).not.toHaveBeenCalled();
  });

  it('prints one product from its row, with the on-hand quantity prefilled', async () => {
    renderStock();
    expect(screen.queryByTestId('label-dialog-stock-label-print')).toBeNull();
    // Not merely closed: a screen nobody prints from never mounts the dialog at all.
    expect(printDialog.renders).toBe(0);
    fireEvent.click(document.getElementById(`print-product-label-${PRODUCT_A}`)!);
    const el = dialog('stock-label-print');
    expect(el.getAttribute('data-label-class')).toBe('product-identity');
    expect(JSON.parse(el.getAttribute('data-ids')!)).toEqual([PRODUCT_A]);
    expect(JSON.parse(el.getAttribute('data-quantities')!)).toEqual({ [PRODUCT_A]: 7, [PRODUCT_B]: 3 });
  });

  it('prints the selection in bulk', async () => {
    renderStock();
    fireEvent.click(document.getElementById(`stock-select-${PRODUCT_A}`)!);
    fireEvent.click(document.getElementById(`stock-select-${PRODUCT_B}`)!);
    fireEvent.click(document.getElementById('stock-bulk-action-bar-print-labels')!);
    expect(JSON.parse(dialog('stock-label-print').getAttribute('data-ids')!).sort()).toEqual(
      [PRODUCT_A, PRODUCT_B].sort(),
    );
  });

  it('drops the selection when the filter behind it changes, so no hidden product is printed', async () => {
    renderStock();
    fireEvent.click(document.getElementById(`stock-select-${PRODUCT_A}`)!);
    fireEvent.click(document.getElementById(`stock-select-${PRODUCT_B}`)!);
    expect(document.getElementById('stock-bulk-action-bar')).toBeTruthy();
    // Both products are in stock, so the needs-attention filter hides every selected row.
    fireEvent.click(document.getElementById('stock-overview-filter-attention')!);
    expect(document.getElementById('stock-bulk-action-bar')).toBeNull();
    fireEvent.click(document.getElementById('stock-overview-filter-attention')!);
    expect(document.getElementById('stock-bulk-action-bar')).toBeNull();
  });

  it('a shift-range stops at the rows the filter shows', async () => {
    const out = { ...product(PRODUCT_A, 'UniFi 6 Pro', 'FTS-00064', 0), any_out: true };
    const hidden = product(PRODUCT_B, 'PoE injector', 'FTS-00065', 3);
    const alsoOut = { ...product(PRODUCT_C, 'Patch panel', 'FTS-00066', 0), any_out: true };
    render(<StockOverview initialProducts={[out, hidden, alsoOut] as never} />);
    fireEvent.click(document.getElementById('stock-overview-filter-attention')!);
    fireEvent.click(document.getElementById(`stock-select-${PRODUCT_A}`)!);
    fireEvent.click(document.getElementById(`stock-select-${PRODUCT_C}`)!, { shiftKey: true });
    fireEvent.click(document.getElementById('stock-bulk-action-bar-print-labels')!);
    // The in-stock product sits between them in the unfiltered list; a range must not reach it.
    expect(JSON.parse(dialog('stock-label-print').getAttribute('data-ids')!)).toEqual([PRODUCT_A, PRODUCT_C]);
  });

  it('opens the stock-levels drill-in for ?productId= (the canonical product link and scan landing)', async () => {
    nav.params = new URLSearchParams(`productId=${PRODUCT_B}`);
    renderStock();
    await waitFor(() => expect(actions.getStockLevelsForProduct).toHaveBeenCalledWith(PRODUCT_B));
    expect(document.getElementById('stock-levels-dialog')).toBeTruthy();
    // And the drill-in can print that product's label.
    fireEvent.click(document.getElementById('stock-levels-print-label')!);
    expect(JSON.parse(dialog('stock-label-print').getAttribute('data-ids')!)).toEqual([PRODUCT_B]);
  });

  it('says so for a ?productId= that does not track stock instead of landing on nothing', async () => {
    // A product printed from the catalog has a label and a canonical link even with no stock settings.
    const { toast } = await import('react-hot-toast');
    nav.params = new URLSearchParams('productId=00000000-0000-4000-8000-00000000dead');
    renderStock();
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(String((toast as any).mock.calls[0][0])).toMatch(/does not track stock/);
    expect(actions.getStockLevelsForProduct).not.toHaveBeenCalled();
    expect(document.getElementById('stock-levels-dialog')).toBeNull();
  });
});

describe('PO receiving product labels', () => {
  const po = (serialized: boolean) => ({
    po_id: PO_ID,
    po_number: 'PO-00017',
    vendor_id: 'v1',
    status: 'open',
    currency_code: 'USD',
    lines: [
      {
        po_line_id: PO_LINE,
        po_id: PO_ID,
        service_id: PRODUCT_A,
        quantity_ordered: 5,
        quantity_received: 0,
        unit_cost: 1000,
        cost_currency: 'USD',
        vendor_sku: null,
        is_serialized: serialized,
      },
    ],
  });

  const openReceive = async (serialized = false) => {
    actions.getPurchaseOrder.mockResolvedValue(po(serialized));
    actions.listInventoryProducts.mockResolvedValue([
      { ...product(PRODUCT_A, 'UniFi 6 Pro', 'FTS-00064', 0), is_serialized: serialized },
    ]);
    render(
      <PurchaseOrdersManager
        initialPos={[{ po_id: PO_ID, po_number: 'PO-00017', vendor_id: 'v1', status: 'open', currency_code: 'USD', qty_received: 0, qty_ordered: 5, line_count: 1 } as never]}
        defaultCurrencyCode="USD"
      />,
    );
    fireEvent.click(document.getElementById(`receive-po-${PO_ID}`)!);
    await waitFor(() => expect(document.getElementById(`receive-line-${PO_LINE}`)).toBeTruthy());
  };

  it('offers labels after a receipt, with the received quantity and the receiving location', async () => {
    await openReceive();
    actions.receivePoLine.mockResolvedValue({ po_line: {}, po_status: 'partially_received', units: [], over_receipt: false });
    expect(document.getElementById('receive-print-labels-offer')).toBeNull();
    expect(printDialog.renders).toBe(0);
    fireEvent.click(document.getElementById(`receive-line-submit-${PO_LINE}`)!);
    await waitFor(() => expect(document.getElementById('receive-print-labels-offer')).toBeTruthy());
    // Nothing is offered for the units of a non-serialized receipt.
    expect(document.getElementById('receive-print-unit-labels')).toBeNull();

    fireEvent.click(document.getElementById('receive-print-product-labels')!);
    const el = dialog('receive-label-print');
    expect(el.getAttribute('data-label-class')).toBe('product-identity');
    expect(JSON.parse(el.getAttribute('data-ids')!)).toEqual([PRODUCT_A]);
    expect(JSON.parse(el.getAttribute('data-quantities')!)).toEqual({ [PRODUCT_A]: 5 });
    expect(el.getAttribute('data-location')).toBe(LOCATION);
  });

  it('a serialized receipt also offers the existing per-unit stock-unit labels', async () => {
    await openReceive(true);
    actions.receivePoLine.mockResolvedValue({
      po_line: {}, po_status: 'received', over_receipt: false,
      units: [{ unit_id: UNIT }],
    });
    fireEvent.click(document.getElementById(`receive-line-submit-${PO_LINE}`)!);
    await waitFor(() => expect(document.getElementById('receive-print-unit-labels')).toBeTruthy());
    fireEvent.click(document.getElementById('receive-print-unit-labels')!);
    const el = dialog('receive-label-print');
    expect(el.getAttribute('data-label-class')).toBe('stock-unit-identity');
    expect(JSON.parse(el.getAttribute('data-ids')!)).toEqual([UNIT]);
    // Per-unit labels carry no product quantity or location: one label per serial is the whole point.
    expect(JSON.parse(el.getAttribute('data-quantities')!)).toBeNull();
  });
});

describe('Sales order product labels', () => {
  it('passes the sales order so the optional For line can name the client and order', async () => {
    actions.getSalesOrder.mockResolvedValue({
      so_id: SO_ID, so_number: 'SO-00042', client_id: 'c1', client_name: 'Emerald City Dental',
      status: 'confirmed', currency_code: 'USD', invoice_mode: 'manual', allocation_mode: 'soft',
      lines: [
        {
          so_line_id: 'l1', so_id: SO_ID, service_id: PRODUCT_A, service_name: 'UniFi 6 Pro', sku: 'FTS-00064',
          quantity_ordered: 4, quantity_fulfilled: 0, quantity_invoiced: 0, unit_price: 18900,
          fulfillment_type: 'from_stock', track_stock: true,
        },
      ],
    });
    actions.listSalesOrderInvoices.mockResolvedValue([]);
    actions.previewBackorder.mockResolvedValue({ lines: [] });
    render(
      <SalesOrderDetail
        soId={SO_ID}
        onClose={vi.fn()}
        onChanged={vi.fn()}
        locations={[{ location_id: LOCATION, name: 'Main Warehouse' } as never]}
        fulfillAndInvoice={vi.fn()}
        generateInvoice={vi.fn()}
        confirmDropShip={vi.fn()}
      />,
    );
    await waitFor(() => expect(document.getElementById('so-line-print-label-l1')).toBeTruthy());
    expect(printDialog.renders).toBe(0);
    fireEvent.click(document.getElementById('so-line-print-label-l1')!);
    const el = dialog('so-label-print');
    expect(JSON.parse(el.getAttribute('data-ids')!)).toEqual([PRODUCT_A]);
    expect(JSON.parse(el.getAttribute('data-quantities')!)).toEqual({ [PRODUCT_A]: 4 });
    expect(JSON.parse(el.getAttribute('data-context')!)).toEqual({ salesOrderId: SO_ID });
  });
});

it('links the matching destination and empty transfer lines on dispatch', async () => {
  actions.listStockLocations.mockResolvedValue([{ location_id: LOCATION, name: 'Warehouse' }]);
  const { container } = render(<TransfersManager initialTransfers={[]} initialLocations={[]} />);
  await act(async () => { fireEvent.click(document.getElementById('transfers-add-button')!); });
  for (const id of ['transfer-from-location', 'transfer-to-location']) {
    fireEvent.change(document.getElementById(id)!, { target: { value: LOCATION } });
  }
  fireEvent.submit(document.getElementById('transfers-manager-form')!);
  expect(actions.dispatchTransfer).not.toHaveBeenCalled();
  expect(Array.from(container.querySelectorAll('[data-field-link]'), link => link.textContent))
    .toEqual(['To location', 'Lines']);
  expect(screen.getByText('Source and destination must differ')).toBeTruthy();
  expect(screen.getByText('At least one line with a service is required')).toBeTruthy();
});

describe('Transfer product labels', () => {
  it('loads the transfer lines, sums duplicates, and passes the transfer for the For line', async () => {
    actions.getTransfer.mockResolvedValue({
      transfer_id: TRANSFER, from_location_id: LOCATION, to_location_id: LOCATION, status: 'dispatched',
      lines: [
        { transfer_line_id: 't1', transfer_id: TRANSFER, service_id: PRODUCT_A, quantity: 2, service_name: 'UniFi 6 Pro' },
        { transfer_line_id: 't2', transfer_id: TRANSFER, service_id: PRODUCT_A, quantity: 3, service_name: 'UniFi 6 Pro' },
        { transfer_line_id: 't3', transfer_id: TRANSFER, service_id: PRODUCT_B, quantity: 1, service_name: null },
      ],
    });
    render(
      <TransfersManager
        initialTransfers={[{ transfer_id: TRANSFER, from_location_id: LOCATION, to_location_id: LOCATION, status: 'dispatched' } as never]}
        initialLocations={[{ location_id: LOCATION, name: 'Main Warehouse' } as never]}
      />,
    );
    expect(printDialog.renders).toBe(0);
    fireEvent.click(document.getElementById(`print-transfer-labels-${TRANSFER}`)!);
    await waitFor(() => expect(screen.queryByTestId('label-dialog-transfer-label-print')).toBeTruthy());
    const el = dialog('transfer-label-print');
    expect(JSON.parse(el.getAttribute('data-ids')!)).toEqual([PRODUCT_A, PRODUCT_B]);
    expect(JSON.parse(el.getAttribute('data-quantities')!)).toEqual({ [PRODUCT_A]: 5, [PRODUCT_B]: 1 });
    expect(JSON.parse(el.getAttribute('data-context')!)).toEqual({ transferId: TRANSFER });
    // The quantity list names the products; a line with no product name says so rather than showing a UUID.
    expect(JSON.parse(el.getAttribute('data-record-labels')!)).toEqual({
      [PRODUCT_A]: 'UniFi 6 Pro',
      [PRODUCT_B]: 'Unnamed product',
    });
  });

  it('says so instead of opening an empty dialog when a transfer has no lines', async () => {
    actions.getTransfer.mockResolvedValue({ transfer_id: TRANSFER, from_location_id: LOCATION, to_location_id: LOCATION, status: 'dispatched', lines: [] });
    render(
      <TransfersManager
        initialTransfers={[{ transfer_id: TRANSFER, from_location_id: LOCATION, to_location_id: LOCATION, status: 'dispatched' } as never]}
        initialLocations={[{ location_id: LOCATION, name: 'Main Warehouse' } as never]}
      />,
    );
    fireEvent.click(document.getElementById(`print-transfer-labels-${TRANSFER}`)!);
    await waitFor(() => expect(actions.getTransfer).toHaveBeenCalledWith(TRANSFER));
    expect(screen.queryByTestId('label-dialog-transfer-label-print')).toBeNull();
  });
});
