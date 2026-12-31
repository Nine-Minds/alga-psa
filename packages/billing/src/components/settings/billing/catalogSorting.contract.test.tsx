/**
 * @vitest-environment jsdom
 *
 * Contract coverage for server-side sorting on both catalog tabs.
 *
 * Both lists are server-paginated, so the ordering has to be the server's: a
 * client-side sort would only reorder the ten rows in hand. What a wiring like
 * this gets wrong is the page — reordering must not move the operator off the
 * page they are reading — and the columns the server cannot order by, which
 * must be declared non-sortable instead of silently no-opping.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const getServicesMock = vi.hoisted(() => vi.fn());

const toastMock = vi.hoisted(() => {
  const fn = vi.fn() as unknown as {
    (...args: unknown[]): void;
    success: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
    loading: ReturnType<typeof vi.fn>;
    dismiss: ReturnType<typeof vi.fn>;
  };
  fn.success = vi.fn();
  fn.error = vi.fn();
  fn.loading = vi.fn();
  fn.dismiss = vi.fn();
  return fn;
});

const tMock = vi.hoisted(() => (
  (key: string, options?: { defaultValue?: string; [token: string]: unknown }) => {
    let value = options?.defaultValue ?? key;
    for (const [token, replacement] of Object.entries(options ?? {})) {
      if (token !== 'defaultValue') {
        value = value.replace(`{{${token}}}`, String(replacement));
      }
    }
    return value;
  }
));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('react-hot-toast', () => ({
  default: toastMock,
  toast: toastMock,
  Toaster: () => null,
}));

vi.mock('../../../actions/serviceActions', () => ({
  getServices: (...args: unknown[]) => getServicesMock(...args),
  updateService: vi.fn(async () => ({ service_id: 'svc-1' })),
  updateServicePricing: vi.fn(async () => ({ prices: [] })),
  deleteService: vi.fn(async () => ({ success: true })),
  checkProductCanBeDeleted: vi.fn(async () => ({ canDelete: true, associations: [] })),
  deleteProductPermanently: vi.fn(async () => undefined),
  getServiceTypesForSelection: vi.fn(async () => [
    { id: 'type-1', name: 'Managed Services', is_standard: false },
  ]),
  createServiceTypeInline: vi.fn(async () => ({ id: 'type-2', name: 'New' })),
  updateServiceTypeInline: vi.fn(async () => ({ id: 'type-1', name: 'Managed' })),
  deleteServiceTypeInline: vi.fn(async () => ({ success: true })),
}));

vi.mock('../../../actions/servicePriceRolloutActions', () => ({
  getServiceContractUsage: vi.fn(async () => ({
    contractCount: 0,
    lineCount: 0,
    byProvenance: { inherited: 0, custom: 0, unreviewed: 0 },
  })),
  getServiceContractUsageBatch: vi.fn(async (ids: string[]) =>
    Object.fromEntries(
      (ids ?? []).map((id) => [
        id,
        {
          contractCount: 0,
          lineCount: 0,
          byProvenance: { inherited: 0, custom: 0, unreviewed: 0 },
        },
      ]),
    ),
  ),
  applyServicePriceChange: vi.fn(async () => ({ success: true })),
  previewServicePriceChange: vi.fn(),
}));

vi.mock('../../../actions/rateReviewActions', () => ({
  previewRateReclassification: vi.fn(),
  applyRateReclassification: vi.fn(),
  previewContractLineRateReset: vi.fn(),
  resetContractLineRateToStandard: vi.fn(),
}));

vi.mock('../../../actions/billingSettingsActions', () => ({
  getDefaultBillingSettings: vi.fn(async () => ({ defaultCurrencyCode: 'USD' })),
}));

vi.mock('../../../actions/categoryActions', () => ({
  getServiceCategories: vi.fn(async () => []),
}));

vi.mock('../../../actions/taxRateActions', () => ({
  getTaxRates: vi.fn(async () => []),
}));

vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({
  preCheckDeletion: vi.fn(async () => ({
    canDelete: true,
    code: 'CAN_DELETE',
    message: '',
    dependencies: [],
    alternatives: [],
  })),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useTranslation: () => ({ t: tMock }),
    useFormatters: () => ({
      formatDate: (value: string | Date) => String(value),
      formatCurrency: (value: number, currency: string = 'USD') => `${currency} ${value.toFixed(2)}`,
    }),
  };
});

vi.mock('@alga-psa/ui/components/SearchInput', () => ({
  SearchInput: ({ id, value, placeholder }: any) => (
    <input id={id} aria-label={placeholder} value={value} readOnly />
  ),
}));

// Stands in for the real header controls: one pair of buttons per column that
// calls onSortChange the way a header click does, plus the sortable flag the
// real table turns into "this header is clickable at all".
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({
    id,
    data,
    columns,
    onPageChange,
    manualSorting,
    sortBy,
    sortDirection,
    onSortChange,
  }: {
    id: string;
    data: Array<Record<string, any>>;
    columns: Array<{
      title?: React.ReactNode;
      dataIndex: string;
      sortable?: boolean;
      render?: (value: unknown, row: any, index: number) => React.ReactNode;
    }>;
    onPageChange?: (page: number) => void;
    manualSorting?: boolean;
    sortBy?: string;
    sortDirection?: 'asc' | 'desc';
    onSortChange?: (field: string, direction: 'asc' | 'desc') => void;
  }) => (
    <div
      data-testid={id}
      data-manual-sorting={String(Boolean(manualSorting))}
      data-sort-by={sortBy ?? ''}
      data-sort-direction={sortDirection ?? ''}
    >
      <button type="button" id="mock-page-three" onClick={() => onPageChange?.(3)}>Page 3</button>
      {columns.map((column) => (
        <React.Fragment key={column.dataIndex}>
          <button
            type="button"
            data-testid={`sort-${column.dataIndex}-asc`}
            data-sortable={String(column.sortable !== false)}
            onClick={() => onSortChange?.(column.dataIndex, 'asc')}
          />
          <button
            type="button"
            data-testid={`sort-${column.dataIndex}-desc`}
            data-sortable={String(column.sortable !== false)}
            onClick={() => onSortChange?.(column.dataIndex, 'desc')}
          />
        </React.Fragment>
      ))}
      {data.map((row, rowIndex) => (
        <div key={rowIndex} role="row" data-testid={`data-row-${row.service_id ?? rowIndex}`}>
          {columns.map((column, columnIndex) => (
            <span key={columnIndex}>
              {column.render
                ? column.render(row[column.dataIndex], row, rowIndex)
                : String(row[column.dataIndex] ?? '')}
            </span>
          ))}
        </div>
      ))}
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({
    id,
    value,
    onValueChange,
    options,
  }: {
    id?: string;
    value?: string;
    onValueChange?: (value: string) => void;
    options?: Array<{ value: string; label: string }>;
  }) => (
    <select id={id} value={value} onChange={(event) => onValueChange?.(event.target.value)}>
      {(options ?? []).map((option) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({
  default: () => <div data-testid="currency-picker" />,
}));

vi.mock('@alga-psa/ui/components/EditableServiceTypeSelect', () => ({
  EditableServiceTypeSelect: () => <div data-testid="editable-service-type" />,
}));

vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('./QuickAddService', () => ({
  QuickAddService: () => <div data-testid="quick-add-service" />,
}));

vi.mock('./QuickAddProduct', () => ({
  QuickAddProduct: () => <div data-testid="quick-add-product" />,
}));

import ProductsManager from './ProductsManager';
import ServiceCatalogManager from './ServiceCatalogManager';

const rows = [
  {
    service_id: 'svc-1',
    service_name: 'Emerald City Security',
    sku: 'EC-0001',
    custom_service_type_id: 'type-1',
    billing_method: 'fixed' as const,
    default_rate: 10000,
    category_id: null,
    unit_of_measure: 'month',
    is_active: true,
    prices: [],
    scheduled_prices: [],
  },
  {
    service_id: 'svc-2',
    service_name: 'Yellow Brick Monitoring',
    sku: 'YB-0002',
    custom_service_type_id: 'type-1',
    billing_method: 'hourly' as const,
    default_rate: 5000,
    category_id: null,
    unit_of_measure: 'month',
    is_active: true,
    prices: [],
    scheduled_prices: [],
  },
];

const lastListCall = () => getServicesMock.mock.calls[getServicesMock.mock.calls.length - 1];
const sortButton = (field: string, direction: 'asc' | 'desc') =>
  screen.getByTestId(`sort-${field}-${direction}`);
const isSortable = (field: string) =>
  sortButton(field, 'asc').getAttribute('data-sortable') === 'true';

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
  // The real action echoes the page it served, which is what keeps a
  // page-preserving refetch from being corrected back to page one.
  getServicesMock.mockImplementation(async (page: number, pageSize: number) => ({
    services: rows,
    totalCount: 25,
    page,
    pageSize,
  }));
});

afterEach(() => {
  cleanup();
});

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('ProductsManager sorting', () => {
  it('sorts on the server and stays on the page the operator is reading', async () => {
    render(<ProductsManager />);
    await screen.findByTestId('data-row-svc-1');

    fireEvent.click(document.getElementById('mock-page-three')!);
    await waitFor(() => expect(lastListCall()[0]).toBe(3));

    fireEvent.click(sortButton('sku', 'desc'));

    await waitFor(() => expect(lastListCall()[2]).toMatchObject({ sort: 'sku', order: 'desc' }));
    expect(lastListCall()[0]).toBe(3);
    expect(screen.getByTestId('products-manager-table')).toHaveAttribute('data-sort-by', 'sku');
    expect(screen.getByTestId('products-manager-table')).toHaveAttribute('data-sort-direction', 'desc');
  });

  it('offers only the columns the server can order by', async () => {
    render(<ProductsManager />);
    await screen.findByTestId('data-row-svc-1');

    expect(screen.getByTestId('products-manager-table')).toHaveAttribute('data-manual-sorting', 'true');
    expect(isSortable('service_name')).toBe(true);
    expect(isSortable('sku')).toBe(true);
    for (const field of ['service_type_name', 'category_id', 'product_category', 'prices', 'tax_rate_id', 'is_active']) {
      expect(isSortable(field)).toBe(false);
    }
  });

  it('ignores a sort on a column the server cannot order by', async () => {
    render(<ProductsManager />);
    await screen.findByTestId('data-row-svc-1');
    const callsBefore = getServicesMock.mock.calls.length;

    fireEvent.click(sortButton('prices', 'desc'));

    await waitFor(() => expect(
      screen.getByTestId('products-manager-table'),
    ).toHaveAttribute('data-sort-by', 'service_name'));
    expect(getServicesMock.mock.calls.length).toBe(callsBefore);
  });
});

describe('ServiceCatalogManager sorting', () => {
  it('sorts on the server and stays on the page the operator is reading', async () => {
    render(<ServiceCatalogManager />);
    await screen.findByTestId('data-row-svc-1');

    fireEvent.click(document.getElementById('mock-page-three')!);
    await waitFor(() => expect(lastListCall()[0]).toBe(3));

    fireEvent.click(sortButton('billing_method', 'desc'));

    await waitFor(() => expect(lastListCall()[2]).toMatchObject({
      sort: 'billing_method',
      order: 'desc',
    }));
    expect(lastListCall()[0]).toBe(3);
    const table = screen.getByTestId('service-catalog-manager-table');
    expect(table).toHaveAttribute('data-sort-by', 'billing_method');
    expect(table).toHaveAttribute('data-sort-direction', 'desc');
  });

  it('offers only the columns the server can order by', async () => {
    render(<ServiceCatalogManager />);
    await screen.findByTestId('data-row-svc-1');

    expect(screen.getByTestId('service-catalog-manager-table')).toHaveAttribute('data-manual-sorting', 'true');
    expect(isSortable('service_name')).toBe(true);
    expect(isSortable('billing_method')).toBe(true);
    for (const field of ['service_type_name', 'prices', 'unit_of_measure', 'tax_rate_id', 'contract_usage']) {
      expect(isSortable(field)).toBe(false);
    }
  });

  it('drops a selection the reordered rows no longer back', async () => {
    render(<ServiceCatalogManager />);
    await screen.findByTestId('data-row-svc-1');
    fireEvent.click(document.getElementById('service-catalog-select-svc-1')!);
    await screen.findByText('1 selected');

    fireEvent.click(sortButton('service_name', 'desc'));

    await waitFor(() => expect(
      document.querySelector('[data-bulk-action-bar="service-catalog-bulk-action-bar"]'),
    ).toBeNull());
    expect(lastListCall()[2]).toMatchObject({ sort: 'service_name', order: 'desc' });
  });
});
