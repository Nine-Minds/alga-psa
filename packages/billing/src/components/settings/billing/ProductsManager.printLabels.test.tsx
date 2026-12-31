/**
 * @vitest-environment jsdom
 *
 * "Print label" on the product catalog: the row menu for one product, the bulk action bar for the
 * selection. Only the hand-off matters here — which label class, which ids and what each row is called;
 * the dialog itself is tested in packages/ui.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const getServicesMock = vi.hoisted(() => vi.fn());

const toastMock = vi.hoisted(() => {
  const fn = vi.fn() as unknown as { (...args: unknown[]): void; success: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn>; loading: ReturnType<typeof vi.fn>; dismiss: ReturnType<typeof vi.fn> };
  fn.success = vi.fn();
  fn.error = vi.fn();
  fn.loading = vi.fn();
  fn.dismiss = vi.fn();
  return fn;
});

const tMock = vi.hoisted(() => ((key: string, options?: { defaultValue?: string; [token: string]: unknown }) => {
  let value = options?.defaultValue ?? key;
  for (const [token, replacement] of Object.entries(options ?? {})) {
    if (token !== 'defaultValue') value = value.replace(`{{${token}}}`, String(replacement));
  }
  return value;
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('react-hot-toast', () => ({ default: toastMock, toast: toastMock, Toaster: () => null }));

vi.mock('../../../actions/serviceActions', () => ({
  getServices: (...args: unknown[]) => getServicesMock(...args),
  updateService: vi.fn(),
  checkProductCanBeDeleted: vi.fn(async () => ({ canDelete: true, associations: [] })),
  deleteProductPermanently: vi.fn(),
  getServiceTypesForSelection: vi.fn(async () => [{ id: 'type-1', name: 'Hardware', is_standard: false }]),
}));
vi.mock('../../../actions/categoryActions', () => ({ getServiceCategories: vi.fn(async () => []) }));
vi.mock('../../../actions/taxRateActions', () => ({ getTaxRates: vi.fn(async () => []) }));

vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t: tMock }),
}));

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data = [], columns = [] }: any) => (
    <div data-testid={id}>
      {data.map((row: any, rowIndex: number) => (
        <div key={rowIndex} data-testid={`data-row-${row.service_id}`}>
          {columns.map((column: any, columnIndex: number) => (
            <span key={columnIndex}>
              {column.render ? column.render(row[column.dataIndex], row, rowIndex) : String(row[column.dataIndex] ?? '')}
            </span>
          ))}
        </div>
      ))}
    </div>
  ),
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/SearchInput', () => ({ SearchInput: () => null }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/LoadingIndicator', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Checkbox', () => ({
  Checkbox: ({ id, checked, onClick, onChange, indeterminate: _i, skipRegistration: _s }: any) => (
    <input type="checkbox" id={id} checked={Boolean(checked)} onClick={onClick} onChange={onChange ?? (() => undefined)} />
  ),
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant: _v, size: _s, className: _c, ...props }: any) => <button {...props}>{children}</button>,
}));
// DropdownMenuItem must keep its id: the row action is found by it.
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: any) => <>{children}</>,
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  DropdownMenuItem: ({ children, id, onClick }: any) => <div id={id} onClick={onClick}>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/BulkActionBar', () => ({
  BulkActionBar: ({ idPrefix, count, actions = [] }: any) =>
    count > 0 ? (
      <div id={idPrefix}>
        {actions.map((a: any) => (
          <button key={a.id} id={`${idPrefix}-${a.id}`} onClick={a.onClick}>{a.label}</button>
        ))}
      </div>
    ) : null,
}));
vi.mock('./QuickAddProduct', () => ({ QuickAddProduct: () => null }));

// Counts renders of the dialog itself: the screen guards it on its trigger state, so a product catalog
// nobody prints from never mounts the print path.
const printDialog = vi.hoisted(() => ({ renders: 0 }));

vi.mock('@alga-psa/ui/components/labels/LabelPrintDialog', () => ({
  LabelPrintDialog: (props: any) => {
    printDialog.renders += 1;
    return props.isOpen ? (
      <div
        data-testid="label-dialog"
        data-label-class={props.labelClass}
        data-ids={JSON.stringify(props.ids)}
        data-record-labels={JSON.stringify(props.recordLabels ?? null)}
      />
    ) : null;
  },
}));

import ProductsManager from './ProductsManager';

const products = [
  { service_id: 'prod-1', service_name: 'Ruby Slippers', sku: 'FTS-00064', custom_service_type_id: 'type-1', billing_method: 'fixed' as const, default_rate: 12000, category_id: null, unit_of_measure: 'each', is_active: true, prices: [] },
  { service_id: 'prod-2', service_name: 'Emerald Spectacles', sku: null, custom_service_type_id: 'type-1', billing_method: 'fixed' as const, default_rate: 4500, category_id: null, unit_of_measure: 'each', is_active: true, prices: [] },
];

beforeEach(() => {
  vi.clearAllMocks();
  printDialog.renders = 0;
  getServicesMock.mockResolvedValue({ services: products, totalCount: products.length, page: 1, pageSize: 10 });
});
afterEach(cleanup);

const renderProducts = async () => {
  render(<ProductsManager />);
  await screen.findByTestId('data-row-prod-1');
};

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('ProductsManager print label', () => {
  it('prints one product from the row menu, named with its SKU', async () => {
    await renderProducts();
    expect(screen.queryByTestId('label-dialog')).toBeNull();
    // Not merely closed: until a print is asked for the dialog is not mounted at all.
    expect(printDialog.renders).toBe(0);
    fireEvent.click(document.getElementById('products-print-label-prod-1')!);
    const dialog = screen.getByTestId('label-dialog');
    expect(dialog.getAttribute('data-label-class')).toBe('product-identity');
    expect(JSON.parse(dialog.getAttribute('data-ids')!)).toEqual(['prod-1']);
    // A product with no SKU is still named, by its name alone.
    expect(JSON.parse(dialog.getAttribute('data-record-labels')!)).toEqual({
      'prod-1': 'Ruby Slippers — FTS-00064',
      'prod-2': 'Emerald Spectacles',
    });
  });

  it('prints the selected products in bulk, in the order the rows are read', async () => {
    await renderProducts();
    // Ticked bottom-up: the labels still come out in list order.
    fireEvent.click(document.getElementById('products-select-prod-2')!);
    fireEvent.click(document.getElementById('products-select-prod-1')!);
    await waitFor(() => expect(document.getElementById('products-bulk-action-bar-print-labels')).toBeTruthy());
    fireEvent.click(document.getElementById('products-bulk-action-bar-print-labels')!);
    expect(JSON.parse(screen.getByTestId('label-dialog').getAttribute('data-ids')!)).toEqual(['prod-1', 'prod-2']);
  });
});
