/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import userEvent from '@testing-library/user-event';

let mockDueWorkResponse: any;
let mockRecurringInvoiceHistoryResponse: any;
const mockGetAvailableRecurringDueWork = vi.fn();
const mockUpsertUsagePeriodTotal = vi.fn();
const defaultGroupedPreview = async (groups: Array<{ previewGroupKey: string; selectorInputs: any[] }>) => ({
  success: true,
  invoiceCount: groups.length,
  previews: groups.map((group) => ({
    previewGroupKey: group.previewGroupKey,
    selectorInputs: group.selectorInputs,
    data: {
      invoiceNumber: 'PREVIEW',
      issueDate: '2026-03-01',
      dueDate: '2026-03-31',
      customer: { name: 'Acme Co', address: '123 Main St' },
      items: [],
      subtotal: 0,
      tax: 0,
      total: 0,
    },
  })),
});
const mockPreviewGroupedInvoicesForSelectionInputs = vi.fn(defaultGroupedPreview);
const mockGenerateGroupedInvoicesAsRecurringBillingRun = vi.fn(async () => ({ failures: [] }));

// Exercise the existing feature behavior with the release flag enabled.
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: true, loading: false, error: null }),
}));

vi.mock('../src/actions/usagePeriodTotalActions', () => ({upsertUsagePeriodTotal: mockUpsertUsagePeriodTotal}));

const mockNavigateToUsage = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockNavigateToUsage,
    replace: vi.fn(),
  }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string } & Record<string, unknown>) =>
      (opts && typeof opts.defaultValue === 'string' ? opts.defaultValue : key),
  }),
  useFormatters: () => ({
    formatDate: (value: unknown) => String(value),
    formatCurrency: (value: number) => `$${value}`,
  }),
}));

// One shared result: the t() mock below is new on every render, so the panel
// reloads after each one, and a fresh rows array would re-render it forever.
const noHeldPeriods = vi.hoisted(() => ({ rows: [], canDecide: false }));
vi.mock('../src/actions/endedContractHoldActions', () => ({
  getHeldEndedContractPeriods: vi.fn(async () => noHeldPeriods),
  releaseHeldEndedContractPeriodAction: vi.fn(),
  leaveHeldEndedContractPeriodUnbilledAction: vi.fn(),
}));

vi.mock('@alga-psa/billing/actions/billingAndTax', () => ({
  getAvailableRecurringDueWork: mockGetAvailableRecurringDueWork,
  getLateApprovedHourlyTime: vi.fn(async () => []),
}));

vi.mock('@alga-psa/billing/actions/invoiceGeneration', () => ({
  getPurchaseOrderOverageForSelectionInput: vi.fn(async () => ({ overage_cents: 0, po_number: null })),
  previewGroupedInvoicesForSelectionInputs: mockPreviewGroupedInvoicesForSelectionInputs,
}));

vi.mock('@alga-psa/billing/actions/recurringBillingRunActions', () => ({
  generateInvoicesAsRecurringBillingRun: vi.fn(async () => ({ failures: [] })),
  generateGroupedInvoicesAsRecurringBillingRun: mockGenerateGroupedInvoicesAsRecurringBillingRun,
}));

vi.mock('@alga-psa/billing/actions/billingCycleActions', () => ({
  getRecurringInvoiceHistoryPaginated: vi.fn(async () => mockRecurringInvoiceHistoryResponse),
  reverseRecurringInvoice: vi.fn(async () => undefined),
  hardDeleteRecurringInvoice: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({
    id,
    data,
    columns = [],
    currentPage,
    onPageChange,
    pageSize,
    onItemsPerPageChange,
  }: {
    id: string;
    data: any[];
    columns?: Array<{ dataIndex?: string; render?: (value: unknown, row: any, index: number) => React.ReactNode }>;
    currentPage?: number;
    onPageChange?: (page: number) => void;
    pageSize?: number;
    onItemsPerPageChange?: (size: number) => void;
  }) => (
    <div data-testid={id}>
      <div data-testid={`${id}-header`}>
        {columns.map((column, columnIndex) => (
          <div key={`header-${columnIndex}`}>{(column as any).title ?? null}</div>
        ))}
      </div>
      <div data-testid={`${id}-row-count`}>{data.length}</div>
      {data.map((row, index) => {
        const rowKey = row.rowId ?? row.parentSummary?.candidateKey ?? row.candidateKey ?? row.invoiceId ?? `row-${index}`;
        return (
          <div
            key={rowKey}
            data-testid={`${id}-row`}
          >
            {columns.map((column, columnIndex) => {
              const value = column.dataIndex ? row[column.dataIndex] : undefined;
              return (
                <div key={`${rowKey}-${columnIndex}`}>
                  {column.render ? column.render(value, row, index) : String(value ?? '')}
                </div>
              );
            })}
          </div>
        );
      })}
      {onPageChange ? (
        <button data-testid={`${id}-next-page`} onClick={() => onPageChange((currentPage ?? 1) + 1)}>
          Next page
        </button>
      ) : null}
      {onItemsPerPageChange ? (
        <select
          data-testid={`${id}-page-size`}
          value={pageSize}
          onChange={(event) => onItemsPerPageChange(Number(event.target.value))}
        >
          <option value={5}>5</option>
          <option value={10}>10</option>
          <option value={25}>25</option>
        </select>
      ) : null}
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children }: any) => <span>{children}</span>,
}));
vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ containerClassName: _containerClassName, ...props }: any) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({ label, onChange }: any) => (
    <button type="button" onClick={() => onChange(new Date(2026, 1, 1))}>{label}</button>
  ),
}));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ variant: _variant, ...props }: any) => <div {...props}>{props.children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
  AlertTitle: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children, footer, isOpen }: any) => isOpen ? <div>{children}{footer}</div> : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  DialogDescription: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  DropdownMenuItem: ({ children, ...props }: any) => <button {...props}>{children}</button>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuTrigger: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: () => null,
}));
vi.mock('@alga-psa/ui/components/Popover', () => ({
  Popover: ({ children }: any) => <div>{children}</div>,
  PopoverContent: ({ children }: any) => <div>{children}</div>,
  PopoverTrigger: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: ({ checked, onCheckedChange, size: _size, ...props }: any) => (
    <input
      type="checkbox"
      role="switch"
      checked={Boolean(checked)}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
      {...props}
    />
  ),
}));
vi.mock('@alga-psa/ui/components/LoadingIndicator', () => ({
  default: ({ text }: { text: string }) => <div>{text}</div>,
}));

// Load the component once during module setup so a cold Vite transform is not
// charged against the first test's behavioral timeout on busy CI runners.
const { default: AutomaticInvoices } = await import(
  '../src/components/billing-dashboard/AutomaticInvoices'
);

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('AutomaticInvoices grouped parent rows', () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    cleanup();
    mockGetAvailableRecurringDueWork.mockReset();
    mockUpsertUsagePeriodTotal.mockReset();
    mockPreviewGroupedInvoicesForSelectionInputs.mockReset().mockImplementation(defaultGroupedPreview);
    mockGenerateGroupedInvoicesAsRecurringBillingRun.mockReset().mockResolvedValue({ failures: [] });
    mockNavigateToUsage.mockReset();
    sessionStorage.removeItem('billing-usage-return-selection');
    mockDueWorkResponse = {
      invoiceCandidates: [
        {
          candidateKey: 'invoice-candidate:client-1:2026-03-01:2026-04-01',
          clientId: 'client-1',
          clientName: 'Acme Co',
          windowStart: '2026-03-01',
          windowEnd: '2026-04-01',
          windowLabel: '2026-03-01 to 2026-04-01',
          servicePeriodStart: '2026-03-01',
          servicePeriodEnd: '2026-04-01',
          servicePeriodLabel: '2026-03-01 to 2026-04-01',
          cadenceOwners: ['contract'],
          cadenceSources: ['contract_anniversary'],
          contractId: 'contract-1',
          contractName: 'Main Contract',
          splitReasons: [],
          memberCount: 2,
          canGenerate: true,
          blockedReason: null,
          members: [
            {
              executionIdentityKey: 'exec-1',
              canGenerate: true,
              billingCycleId: 'bc-1',
              clientId: 'client-1',
              purchaseOrderScopeKey: 'po-1',
              currencyCode: 'USD',
              taxSource: 'exclusive',
              exportShapeKey: 'shape-a',
              cadenceSource: 'contract_anniversary',
              duePosition: 'advance',
              servicePeriodLabel: '2026-03-01 to 2026-04-01',
              amountCents: 12500,
              selectorInput: {
                clientId: 'client-1',
                windowStart: '2026-03-01',
                windowEnd: '2026-04-01',
                executionWindow: {
                  kind: 'contract_cadence_window',
                  identityKey: 'contract-window:line-1:2026-03-01:2026-04-01',
                  cadenceOwner: 'contract',
                  contractId: 'contract-1',
                  contractLineId: 'line-1',
                },
              },
            },
            {
              executionIdentityKey: 'exec-2',
              canGenerate: true,
              billingCycleId: 'bc-2',
              clientId: 'client-1',
              purchaseOrderScopeKey: 'po-1',
              currencyCode: 'USD',
              taxSource: 'exclusive',
              exportShapeKey: 'shape-a',
              cadenceSource: 'contract_anniversary',
              duePosition: 'advance',
              servicePeriodLabel: '2026-03-01 to 2026-04-01',
              amountCents: 17500,
              selectorInput: {
                clientId: 'client-1',
                windowStart: '2026-03-01',
                windowEnd: '2026-04-01',
                executionWindow: {
                  kind: 'contract_cadence_window',
                  identityKey: 'contract-window:line-2:2026-03-01:2026-04-01',
                  cadenceOwner: 'contract',
                  contractId: 'contract-1',
                  contractLineId: 'line-2',
                },
              },
            },
          ],
        },
      ],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    };
    mockRecurringInvoiceHistoryResponse = { rows: [], total: 0, page: 1, pageSize: 10 };
    mockGetAvailableRecurringDueWork.mockResolvedValue(mockDueWorkResponse);
  });

  it('renders one parent group row for a shared client + invoice window instead of one top-level row per child (T001)', async () => {
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await waitFor(() => {
      expect(screen.getByTestId('automatic-invoices-table-row-count')).toHaveTextContent('1');
    }, { timeout: 5000 });

    expect(screen.getByTestId('automatic-invoices-table')).toBeInTheDocument();
    expect(screen.getAllByTestId('automatic-invoices-table-row')).toHaveLength(1);
    // One parent row collapses the two child obligations into a single grouped row.
    expect(screen.getByText('2 line items')).toBeInTheDocument();
  });

  it('renders parent summary child count, aggregate amount, and invoice window (T002)', async () => {
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await waitFor(() => {
      expect(screen.getByText('2 line items')).toBeInTheDocument();
    });

    // The grouped Service Period column renders the candidate's compact window.
    expect(screen.getAllByText('2026-03-01').length).toBeGreaterThan(0);
    expect(screen.getByText('$300.00')).toBeInTheDocument();
  });

  it('expands a parent row to reveal child candidate details (T003)', async () => {
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    const expandButton = await screen.findByRole('button', { name: 'Expand' });
    fireEvent.click(expandButton);

    // Expanding surfaces each child execution row (identified by its child checkbox).
    await waitFor(() => {
      expect(
        document.getElementById('select-child-parent-group:client-1:2026-03-01:2026-04-01-exec-1'),
      ).not.toBeNull();
    });
    expect((await screen.findAllByText('Assigned work item')).length).toBeGreaterThan(0);
    // Cadence and billing timing share one compact line in the grouped grid.
    expect((await screen.findAllByText('Contract anniversary · Advance')).length).toBeGreaterThan(0);
    expect(await screen.findByText('$125.00')).toBeInTheDocument();
  });

  it('is combinable only when all ready children share client/currency/PO/tax/export scope (T004)', async () => {
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await waitFor(() => {
      const checkbox = document.getElementById(
        'select-parent-group:client-1:2026-03-01:2026-04-01',
      ) as HTMLInputElement | null;
      expect(checkbox).not.toBeNull();
      expect(checkbox?.disabled).toBe(false);
    });

    expect(
      screen.queryByTestId('combinability-reasons-parent-group:client-1:2026-03-01:2026-04-01'),
    ).not.toBeInTheDocument();
  });

  it('shows PO incompatibility reason when child PO scope differs (T005)', async () => {
    mockDueWorkResponse.invoiceCandidates[0].members[1].purchaseOrderScopeKey = 'po-2';
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await waitFor(() => {
      const checkbox = document.getElementById(
        'select-parent-group:client-1:2026-03-01:2026-04-01',
      ) as HTMLInputElement | null;
      expect(checkbox).not.toBeNull();
      expect(checkbox?.disabled).toBe(true);
    });

    expect(
      screen.getByTestId('combinability-reasons-parent-group:client-1:2026-03-01:2026-04-01'),
    ).toHaveTextContent('PO scope differs');
  });

  it('flags a group whose lines land on different invoice profiles as not combinable', async () => {
    mockDueWorkResponse.invoiceCandidates[0].members[0].invoiceBillingProfileId = 'profile-default';
    mockDueWorkResponse.invoiceCandidates[0].members[1].invoiceBillingProfileId = 'profile-separate';
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await waitFor(() => {
      const checkbox = document.getElementById(
        'select-parent-group:client-1:2026-03-01:2026-04-01',
      ) as HTMLInputElement | null;
      expect(checkbox).not.toBeNull();
      expect(checkbox?.disabled).toBe(true);
    });

    expect(
      screen.getByTestId('combinability-reasons-parent-group:client-1:2026-03-01:2026-04-01'),
    ).toHaveTextContent('Invoice profile differs');
  });

  it('keeps a group combinable when all lines land on the same invoice profile', async () => {
    mockDueWorkResponse.invoiceCandidates[0].members[0].invoiceBillingProfileId = 'profile-default';
    mockDueWorkResponse.invoiceCandidates[0].members[1].invoiceBillingProfileId = 'profile-default';
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await waitFor(() => {
      const checkbox = document.getElementById(
        'select-parent-group:client-1:2026-03-01:2026-04-01',
      ) as HTMLInputElement | null;
      expect(checkbox).not.toBeNull();
      expect(checkbox?.disabled).toBe(false);
    });

    expect(
      screen.queryByTestId('combinability-reasons-parent-group:client-1:2026-03-01:2026-04-01'),
    ).not.toBeInTheDocument();
  });

  it('shows currency incompatibility reason when child currency differs (T006)', async () => {
    mockDueWorkResponse.invoiceCandidates[0].members[1].currencyCode = 'EUR';
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await waitFor(() => {
      const checkbox = document.getElementById(
        'select-parent-group:client-1:2026-03-01:2026-04-01',
      ) as HTMLInputElement | null;
      expect(checkbox).not.toBeNull();
      expect(checkbox?.disabled).toBe(true);
    });

    expect(
      screen.getByTestId('combinability-reasons-parent-group:client-1:2026-03-01:2026-04-01'),
    ).toHaveTextContent('Currency differs');
  });

  it('shows tax incompatibility reason when child tax source differs (T007)', async () => {
    mockDueWorkResponse.invoiceCandidates[0].members[1].taxSource = 'inclusive';
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await waitFor(() => {
      const checkbox = document.getElementById(
        'select-parent-group:client-1:2026-03-01:2026-04-01',
      ) as HTMLInputElement | null;
      expect(checkbox).not.toBeNull();
      expect(checkbox?.disabled).toBe(true);
    });

    expect(
      screen.getByTestId('combinability-reasons-parent-group:client-1:2026-03-01:2026-04-01'),
    ).toHaveTextContent('Tax treatment differs');
  });

  it('shows export-shape incompatibility reason when child export shape differs (T008)', async () => {
    mockDueWorkResponse.invoiceCandidates[0].members[1].exportShapeKey = 'shape-b';
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await waitFor(() => {
      const checkbox = document.getElementById(
        'select-parent-group:client-1:2026-03-01:2026-04-01',
      ) as HTMLInputElement | null;
      expect(checkbox).not.toBeNull();
      expect(checkbox?.disabled).toBe(true);
    });

    expect(
      screen.getByTestId('combinability-reasons-parent-group:client-1:2026-03-01:2026-04-01'),
    ).toHaveTextContent('Export shape differs');
  });

  it('selecting a combinable parent selects the full group target (T009)', async () => {
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    const parentCheckbox = await waitFor(() => {
      const checkbox = document.getElementById(
        'select-parent-group:client-1:2026-03-01:2026-04-01',
      ) as HTMLInputElement | null;
      expect(checkbox).not.toBeNull();
      return checkbox as HTMLInputElement;
    }, { timeout: 5000 });
    fireEvent.click(parentCheckbox);

    await waitFor(() => {
      expect(parentCheckbox.checked).toBe(true);
    });
    expect(screen.getByText('Generate invoices (2)')).toBeInTheDocument();
  });

  it('keeps native checkbox state aligned when selecting and deselecting a parent range', async () => {
    const template = JSON.stringify(mockDueWorkResponse.invoiceCandidates[0]);
    for (const index of [2, 3]) {
      mockDueWorkResponse.invoiceCandidates.push(JSON.parse(template
        .replaceAll('client-1', `client-${index}`)
        .replaceAll('exec-', `exec-client-${index}-`)
        .replaceAll('contract-1', `contract-${index}`)));
    }
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);
    const parents = await waitFor(() => {
      const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[id^="select-parent-group:"]'));
      expect(inputs).toHaveLength(3);
      return inputs;
    });
    fireEvent.click(parents[0]);
    fireEvent.click(parents[2], { shiftKey: true });
    expect(parents.every(input => input.checked)).toBe(true);
    expect(screen.getByText('Generate invoices (6)')).toBeInTheDocument();
    fireEvent.click(parents[0], { shiftKey: true });
    expect(parents.every(input => !input.checked)).toBe(true);
    expect(screen.queryByText('Generate invoices (6)')).not.toBeInTheDocument();
  });

  it('non-combinable parent stays disabled while child rows remain selectable (T010)', async () => {
    mockDueWorkResponse.invoiceCandidates[0].members[1].currencyCode = 'EUR';
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    const expandButton = await screen.findByRole('button', { name: 'Expand' });
    fireEvent.click(expandButton);

    const parentCheckbox = document.getElementById(
      'select-parent-group:client-1:2026-03-01:2026-04-01',
    ) as HTMLInputElement;
    const childCheckbox = document.getElementById(
      'select-child-parent-group:client-1:2026-03-01:2026-04-01-exec-1',
    ) as HTMLInputElement;

    expect(parentCheckbox.disabled).toBe(true);
    expect(childCheckbox.disabled).toBe(false);
  });

  it('partial child selection drives parent indeterminate state (T011)', async () => {
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    const expandButton = await screen.findByRole('button', { name: 'Expand' });
    fireEvent.click(expandButton);

    const childCheckbox = document.getElementById(
      'select-child-parent-group:client-1:2026-03-01:2026-04-01-exec-1',
    ) as HTMLInputElement;
    fireEvent.click(childCheckbox);

    const parentCheckbox = document.getElementById(
      'select-parent-group:client-1:2026-03-01:2026-04-01',
    ) as HTMLInputElement;
    expect(parentCheckbox.checked).toBe(false);
    expect(parentCheckbox.indeterminate).toBe(true);
  });

  it('select all selects combinable groups by parent row (T012)', async () => {
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    const [selectAll] = await screen.findAllByRole('checkbox');
    fireEvent.click(selectAll);

    const parentCheckbox = document.getElementById(
      'select-parent-group:client-1:2026-03-01:2026-04-01',
    ) as HTMLInputElement;
    expect(parentCheckbox.checked).toBe(true);
  });

  it('select all selects child rows for non-combinable groups (T013)', async () => {
    mockDueWorkResponse.invoiceCandidates[0].members[1].taxSource = 'inclusive';
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    const [selectAll] = await screen.findAllByRole('checkbox');
    fireEvent.click(selectAll);

    const expandButton = await screen.findByRole('button', { name: 'Expand' });
    fireEvent.click(expandButton);

    const parentCheckbox = document.getElementById(
      'select-parent-group:client-1:2026-03-01:2026-04-01',
    ) as HTMLInputElement;
    const childOne = document.getElementById(
      'select-child-parent-group:client-1:2026-03-01:2026-04-01-exec-1',
    ) as HTMLInputElement;
    const childTwo = document.getElementById(
      'select-child-parent-group:client-1:2026-03-01:2026-04-01-exec-2',
    ) as HTMLInputElement;

    expect(parentCheckbox.checked).toBe(false);
    expect(childOne.checked).toBe(true);
    expect(childTwo.checked).toBe(true);
  });

  it('keeps blocked children visible but unselectable via child selection and select all (T014)', async () => {
    mockDueWorkResponse.invoiceCandidates[0].canGenerate = false;
    mockDueWorkResponse.invoiceCandidates[0].members[1].canGenerate = false;
    mockDueWorkResponse.invoiceCandidates[0].members[1].currencyCode = 'EUR';
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    const selectAll = await waitFor(() => {
      const checkbox = document.getElementById('select-all') as HTMLInputElement | null;
      expect(checkbox).not.toBeNull();
      expect(checkbox?.disabled).toBe(false);
      return checkbox as HTMLInputElement;
    }, { timeout: 5000 });
    fireEvent.click(selectAll);

    const expandButton = await screen.findByRole('button', { name: 'Expand' });
    fireEvent.click(expandButton);

    const blockedChild = await waitFor(() => {
      const checkbox = document.getElementById(
        'select-child-parent-group:client-1:2026-03-01:2026-04-01-exec-2',
      ) as HTMLInputElement | null;
      expect(checkbox).not.toBeNull();
      return checkbox as HTMLInputElement;
    }, { timeout: 5000 });
    const readyChild = document.getElementById(
      'select-child-parent-group:client-1:2026-03-01:2026-04-01-exec-1',
    ) as HTMLInputElement;

    // The blocked child row stays visible (its child checkbox is present) while the
    // group reports a Blocked status rather than a Separate one.
    await waitFor(() => {
      expect(screen.getByText('Blocked')).toBeInTheDocument();
      expect(screen.queryByText('Separate')).not.toBeInTheDocument();
      expect(blockedChild.disabled).toBe(true);
      expect(blockedChild.checked).toBe(false);
      expect(readyChild.checked).toBe(true);
    }, { timeout: 5000 });
  });

  it('clears prior bulk selections immediately when the client filter changes', async () => {
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);
    const checkbox = await waitFor(() => {
      const element = document.getElementById('select-parent-group:client-1:2026-03-01:2026-04-01');
      expect(element).not.toBeNull();
      return element as HTMLInputElement;
    });
    vi.useFakeTimers();
    try {
      fireEvent.click(checkbox);
      expect(checkbox).toBeChecked();
      fireEvent.change(screen.getByPlaceholderText('Filter by client'), { target: { value: 'Acme' } });
      expect(checkbox).not.toBeChecked();
      expect(screen.queryByRole('button', { name: 'Preview selected' })).not.toBeInTheDocument();
      fireEvent.change(screen.getByPlaceholderText('Filter by client'), { target: { value: 'Other client' } });
      // The filter is applied by the server, so the debounced value is sent as clientName.
      mockGetAvailableRecurringDueWork.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(mockGetAvailableRecurringDueWork).toHaveBeenCalledWith(
        expect.objectContaining({ page: 1, clientName: 'Other client' }),
      );
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('keeps a new filtered selection through URL persistence and previews its exact obligations', async () => {
    const originalUrl = window.location.href;
    window.history.replaceState({}, '', '/msp/billing?tab=invoicing&automaticClientFilter=Acme#ready');
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);
    const checkbox = await waitFor(() => {
      const element = document.getElementById('select-parent-group:client-1:2026-03-01:2026-04-01');
      expect(element).not.toBeNull();
      return element as HTMLInputElement;
    });
    expect(screen.getByPlaceholderText('Filter by client')).toHaveValue('Acme');
    vi.useFakeTimers();
    try {
      fireEvent.change(screen.getByPlaceholderText('Filter by client'), { target: { value: 'Acme Co' } });
      // The debounce commits the new filter (and clears stale selection) before
      // the filtered rows reload, so select again once the reload has settled.
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      const filteredCheckbox = document.getElementById('select-parent-group:client-1:2026-03-01:2026-04-01') as HTMLInputElement;
      expect(filteredCheckbox).not.toBeNull();
      fireEvent.click(filteredCheckbox);
      expect(filteredCheckbox).toBeChecked();
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(filteredCheckbox).toBeChecked();
      expect(new URL(window.location.href).searchParams.get('automaticClientFilter')).toBe('Acme Co');
      expect(new URL(window.location.href).searchParams.get('tab')).toBe('invoicing');
      expect(window.location.hash).toBe('#ready');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preview selected' })); });
      expect(mockPreviewGroupedInvoicesForSelectionInputs).toHaveBeenCalledTimes(1);
      const groups = mockPreviewGroupedInvoicesForSelectionInputs.mock.calls[0][0];
      expect(groups).toHaveLength(1);
      expect(groups[0].selectorInputs).toEqual(mockDueWorkResponse.invoiceCandidates[0].members.map((member: any) => member.selectorInput));
    } finally {
      cleanup();
      vi.useRealTimers();
      window.history.replaceState({}, '', originalUrl);
    }
  });

  it('keeps a selection checked while the client-filter debounce is still pending across the debounced reload', async () => {
    const originalUrl = window.location.href;
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);
    const initialCheckbox = await waitFor(() => {
      const element = document.getElementById('select-parent-group:client-1:2026-03-01:2026-04-01');
      expect(element).not.toBeNull();
      return element as HTMLInputElement;
    });
    vi.useFakeTimers();
    try {
      fireEvent.change(screen.getByPlaceholderText('Filter by client'), { target: { value: 'Acme' } });
      fireEvent.click(initialCheckbox);
      expect(initialCheckbox).toBeChecked();
      expect(screen.getByRole('button', { name: 'Preview selected' })).toBeEnabled();

      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      const reloadedCheckbox = document.getElementById('select-parent-group:client-1:2026-03-01:2026-04-01') as HTMLInputElement;
      expect(reloadedCheckbox).not.toBeNull();
      expect(reloadedCheckbox).toBeChecked();
      expect(screen.getByRole('button', { name: 'Preview selected' })).toBeEnabled();
    } finally {
      cleanup();
      vi.useRealTimers();
      window.history.replaceState({}, '', originalUrl);
    }
  });

  it('previewing a selected combinable parent renders one combined invoice preview count (T015)', async () => {
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    const parentCheckbox = await waitFor(() => {
      const checkbox = document.getElementById(
        'select-parent-group:client-1:2026-03-01:2026-04-01',
      ) as HTMLInputElement | null;
      expect(checkbox).not.toBeNull();
      return checkbox as HTMLInputElement;
    }, { timeout: 5000 });
    fireEvent.click(parentCheckbox);
    await waitFor(() => {
      expect(parentCheckbox.checked).toBe(true);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Preview selected' }));

    await waitFor(() => {
      expect(screen.getByTestId('preview-invoice-count-summary')).toHaveTextContent(
        'This selection will generate one combined invoice.',
      );
    }, { timeout: 5000 });
    expect(mockPreviewGroupedInvoicesForSelectionInputs).toHaveBeenCalledTimes(1);
    const previewPayload = mockPreviewGroupedInvoicesForSelectionInputs.mock.calls[0][0];
    expect(previewPayload).toHaveLength(1);
    expect(previewPayload[0].selectorInputs).toHaveLength(2);
  });

  it('previewing mixed child selection renders multi-invoice preview count (T016)', async () => {
    mockDueWorkResponse.invoiceCandidates[0].members[1].currencyCode = 'EUR';
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    const expandButton = await screen.findByRole('button', { name: 'Expand' });
    fireEvent.click(expandButton);

    const childOne = document.getElementById(
      'select-child-parent-group:client-1:2026-03-01:2026-04-01-exec-1',
    ) as HTMLInputElement;
    const childTwo = document.getElementById(
      'select-child-parent-group:client-1:2026-03-01:2026-04-01-exec-2',
    ) as HTMLInputElement;
    fireEvent.click(childOne);
    fireEvent.click(childTwo);
    fireEvent.click(screen.getByRole('button', { name: 'Preview selected' }));

    await waitFor(() => {
      expect(screen.getByTestId('preview-invoice-count-summary')).toHaveTextContent(
        'This selection will generate 2 separate invoices.',
      );
    });
  });

  it('preview request uses exact selected child scope without unselected siblings (T017)', async () => {
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    const expandButton = await screen.findByRole('button', { name: 'Expand' });
    fireEvent.click(expandButton);

    const childOne = document.getElementById(
      'select-child-parent-group:client-1:2026-03-01:2026-04-01-exec-1',
    ) as HTMLInputElement;
    fireEvent.click(childOne);
    fireEvent.click(screen.getByRole('button', { name: 'Preview selected' }));

    await waitFor(() => {
      expect(mockPreviewGroupedInvoicesForSelectionInputs).toHaveBeenCalledTimes(1);
    });
    const previewPayload = mockPreviewGroupedInvoicesForSelectionInputs.mock.calls[0][0];
    expect(previewPayload).toHaveLength(1);
    expect(previewPayload[0].selectorInputs).toHaveLength(1);
    expect(previewPayload[0].selectorInputs[0].executionWindow.contractLineId).toBe('line-1');
  });

  it('generation payload does not re-expand into unselected siblings from the same group (T020)', async () => {
    mockDueWorkResponse.invoiceCandidates[0].members.push({
      executionIdentityKey: 'exec-3',
      canGenerate: true,
      billingCycleId: 'bc-3',
      clientId: 'client-1',
      purchaseOrderScopeKey: 'po-1',
      currencyCode: 'USD',
      taxSource: 'exclusive',
      exportShapeKey: 'shape-a',
      cadenceSource: 'contract_anniversary',
      duePosition: 'advance',
      servicePeriodLabel: '2026-03-01 to 2026-04-01',
      amountCents: 5000,
      selectorInput: {
        clientId: 'client-1',
        windowStart: '2026-03-01',
        windowEnd: '2026-04-01',
        executionWindow: {
          kind: 'contract_cadence_window',
          identityKey: 'contract-window:line-3:2026-03-01:2026-04-01',
          cadenceOwner: 'contract',
          contractId: 'contract-1',
          contractLineId: 'line-3',
        },
      },
    });
    mockDueWorkResponse.invoiceCandidates[0].memberCount = 3;

    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    const expandButton = await screen.findByRole('button', { name: 'Expand' });
    fireEvent.click(expandButton);

    const childOne = document.getElementById(
      'select-child-parent-group:client-1:2026-03-01:2026-04-01-exec-1',
    ) as HTMLInputElement;
    fireEvent.click(childOne);
    fireEvent.click(screen.getByRole('button', { name: 'Generate invoices (1)' }));

    await waitFor(() => {
      expect(mockGenerateGroupedInvoicesAsRecurringBillingRun).toHaveBeenCalledTimes(1);
    });
    const generationPayload = mockGenerateGroupedInvoicesAsRecurringBillingRun.mock.calls[0][0];
    expect(generationPayload.groupedTargets).toHaveLength(1);
    expect(generationPayload.groupedTargets[0].selectorInputs).toHaveLength(1);
    expect(generationPayload.groupedTargets[0].selectorInputs[0].executionWindow.contractLineId).toBe('line-1');
  });

  it('keeps parent non-combinable when PO scope differs across child candidates (T026)', async () => {
    mockDueWorkResponse.invoiceCandidates[0].members[1].purchaseOrderScopeKey = 'po-2';
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await waitFor(() => {
      const parentCheckbox = document.getElementById(
        'select-parent-group:client-1:2026-03-01:2026-04-01',
      ) as HTMLInputElement | null;
      expect(parentCheckbox).not.toBeNull();
      expect(parentCheckbox?.disabled).toBe(true);
    });
    expect(
      screen.getByTestId('combinability-reasons-parent-group:client-1:2026-03-01:2026-04-01'),
    ).toHaveTextContent('PO scope differs');
  });

  it('legacy single-assignment/single-child groups still generate through the existing flow (T028/T029)', async () => {
    mockDueWorkResponse.invoiceCandidates[0].members = [mockDueWorkResponse.invoiceCandidates[0].members[0]];
    mockDueWorkResponse.invoiceCandidates[0].memberCount = 1;
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    const parentCheckbox = await waitFor(() => {
      const checkbox = document.getElementById(
        'select-parent-group:client-1:2026-03-01:2026-04-01',
      ) as HTMLInputElement | null;
      expect(checkbox).not.toBeNull();
      expect(checkbox).toBeEnabled();
      return checkbox as HTMLInputElement;
    });
    fireEvent.click(parentCheckbox);
    await waitFor(() => {
      expect(parentCheckbox.checked).toBe(true);
    }, { timeout: 5000 });

    await waitFor(() => {
      expect(parentCheckbox).toBeChecked();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(parentCheckbox).toBeChecked();
    const previewButton = await screen.findByRole('button', { name: 'Preview selected' });
    const generateButton = await screen.findByRole('button', { name: 'Generate invoices (1)' });
    await waitFor(() => {
      expect(previewButton).toBeEnabled();
      expect(generateButton).toBeEnabled();
    });
    fireEvent.click(previewButton);
    await waitFor(() => {
      expect(screen.getByTestId('preview-invoice-count-summary')).toHaveTextContent(
        'This selection will generate one combined invoice.',
      );
    }, { timeout: 5000 });
    expect(screen.queryByTestId('grouped-preview-unavailable-copy')).not.toBeInTheDocument();

    const liveGenerateButton = await screen.findByRole('button', { name: 'Generate invoices (1)' });
    await waitFor(() => {
      expect(liveGenerateButton).toBeEnabled();
    });
    fireEvent.click(liveGenerateButton);
    await waitFor(() => {
      expect(mockGenerateGroupedInvoicesAsRecurringBillingRun).toHaveBeenCalledTimes(1);
    }, { timeout: 5000 });
    const payload = mockGenerateGroupedInvoicesAsRecurringBillingRun.mock.calls[0][0];
    expect(payload.groupedTargets).toHaveLength(1);
    expect(payload.groupedTargets[0].selectorInputs).toHaveLength(1);
  });

  it('renders recurring history assignment scope summary and multi-contract badge for combined invoices (T024/T025)', async () => {
    mockRecurringInvoiceHistoryResponse = {
      rows: [
        {
          invoiceId: 'invoice-1',
          invoiceNumber: 'INV-1001',
          invoiceStatus: 'draft',
          invoiceDate: '2026-03-08',
          billingCycleId: null,
          hasBillingCycleBridge: false,
          clientId: 'client-1',
          clientName: 'Acme Co',
          cadenceSource: 'contract_anniversary',
          servicePeriodStart: '2026-03-01',
          servicePeriodEnd: '2026-04-01',
          servicePeriodLabel: '2026-03-01 to 2026-04-01',
          invoiceWindowStart: '2026-03-01',
          invoiceWindowEnd: '2026-04-01',
          invoiceWindowLabel: '2026-03-01 to 2026-04-01',
          assignmentContractIds: ['assignment-1', 'assignment-2'],
          isMultiAssignment: true,
          assignmentSummary: 'Multi-assignment invoice (2)',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 10,
    };
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await waitFor(() => {
      expect(screen.getByTestId('already-invoiced-table-row-count')).toHaveTextContent('1');
    });
    expect(screen.getByText('Multi-assignment invoice (2)')).toBeInTheDocument();
    expect(screen.getByText('Multi-contract invoice')).toBeInTheDocument();
  });

  // --- Deferred reload loading-skeleton coverage ---------------------------------
  // The due-work mock is driven by promises we resolve/reject by hand so the
  // in-flight state can be asserted. Assertions stay behavioral (DOM + a11y),
  // never source-string based.

  const deferred = () => {
    let resolve!: (value: unknown) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const buildDueWorkResponse = ({ clientName = 'Acme Co', clientId = 'client-1', gapClientName = null, total = 1 }: {
    clientName?: string;
    clientId?: string;
    gapClientName?: string | null;
    total?: number;
  } = {}) => ({
    invoiceCandidates: [
      {
        candidateKey: `invoice-candidate:${clientId}:2026-03-01:2026-04-01`,
        clientId,
        clientName,
        windowStart: '2026-03-01',
        windowEnd: '2026-04-01',
        windowLabel: '2026-03-01 to 2026-04-01',
        servicePeriodStart: '2026-03-01',
        servicePeriodEnd: '2026-04-01',
        servicePeriodLabel: '2026-03-01 to 2026-04-01',
        cadenceOwners: ['contract'],
        cadenceSources: ['contract_anniversary'],
        contractId: 'contract-1',
        contractName: 'Main Contract',
        splitReasons: [],
        memberCount: 1,
        canGenerate: true,
        blockedReason: null,
        members: [
          {
            executionIdentityKey: 'exec-1',
            canGenerate: true,
            billingCycleId: 'bc-1',
            clientId,
            purchaseOrderScopeKey: 'po-1',
            currencyCode: 'USD',
            taxSource: 'exclusive',
            exportShapeKey: 'shape-a',
            cadenceSource: 'contract_anniversary',
            duePosition: 'advance',
            servicePeriodLabel: '2026-03-01 to 2026-04-01',
            amountCents: 12500,
            selectorInput: {
              clientId,
              windowStart: '2026-03-01',
              windowEnd: '2026-04-01',
              executionWindow: {
                kind: 'contract_cadence_window',
                identityKey: `contract-window:line-1:2026-03-01:2026-04-01`,
                cadenceOwner: 'contract',
                contractId: 'contract-1',
                contractLineId: 'line-1',
              },
            },
          },
        ],
      },
    ],
    materializationGaps: gapClientName
      ? [
          {
            executionIdentityKey: 'gap-exec-1',
            selectionKey: 'gap-1',
            clientId: 'gap-client',
            clientName: gapClientName,
            scheduleKey: 'client_schedule:gap-client:2026-03-01:2026-04-01',
            periodKey: 'period-gap-1',
            reason: 'missing_service_period_materialization',
            invoiceWindowStart: '2026-03-01',
            invoiceWindowEnd: '2026-04-01',
            servicePeriodStart: '2026-03-01',
            servicePeriodEnd: '2026-04-01',
            detail: 'Billing schedule drifted',
          },
        ]
      : [],
    total,
    page: 1,
    pageSize: 10,
    totalPages: Math.max(1, Math.ceil(total / 10)),
  });

  it('a new date shows the loading skeleton immediately (R001)', async () => {
    const initial = deferred();
    const reload = deferred();
    mockGetAvailableRecurringDueWork
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(reload.promise);

    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await act(async () => {
      initial.resolve(buildDueWorkResponse({ clientName: 'Acme Co' }));
    });
    await waitFor(() => {
      expect(screen.getByText('Acme Co')).toBeInTheDocument();
    });
    expect(screen.getByTestId('automatic-invoices-due-work-region')).toHaveAttribute('aria-busy', 'false');

    fireEvent.click(screen.getByRole('button', { name: 'From date' }));

    expect(screen.getByTestId('billing-table-skeleton')).toBeInTheDocument();
    expect(screen.getByTestId('automatic-invoices-due-work-region')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('Loading invoice candidates.');
  });

  it('ready-page change shows the loading skeleton immediately (R002)', async () => {
    const initial = deferred();
    const reload = deferred();
    mockGetAvailableRecurringDueWork
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(reload.promise);

    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await act(async () => {
      initial.resolve(buildDueWorkResponse({ clientName: 'Acme Co' }));
    });
    await waitFor(() => {
      expect(screen.getByText('Acme Co')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('automatic-invoices-table-next-page'));

    expect(screen.getByTestId('billing-table-skeleton')).toBeInTheDocument();
    expect(screen.getByTestId('automatic-invoices-due-work-region')).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      reload.resolve(buildDueWorkResponse({ clientName: 'Page Two Co', total: 20 }));
    });
    await waitFor(() => {
      expect(screen.getByText('Page Two Co')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('billing-table-skeleton')).not.toBeInTheDocument();
    expect(screen.getByTestId('automatic-invoices-due-work-region')).toHaveAttribute('aria-busy', 'false');
  });

  it('page-size change shows the loading skeleton immediately (R003)', async () => {
    const initial = deferred();
    const reload = deferred();
    mockGetAvailableRecurringDueWork
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(reload.promise);

    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await act(async () => {
      initial.resolve(buildDueWorkResponse({ clientName: 'Acme Co' }));
    });
    await waitFor(() => {
      expect(screen.getByText('Acme Co')).toBeInTheDocument();
    });

    fireEvent.change(screen.getByTestId('automatic-invoices-table-page-size'), { target: { value: '5' } });

    expect(screen.getByTestId('billing-table-skeleton')).toBeInTheDocument();
    expect(screen.getByTestId('automatic-invoices-due-work-region')).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      reload.resolve(buildDueWorkResponse({ clientName: 'Size Five Co' }));
    });
    await waitFor(() => {
      expect(screen.getByText('Size Five Co')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('billing-table-skeleton')).not.toBeInTheDocument();
    expect(screen.getByTestId('automatic-invoices-due-work-region')).toHaveAttribute('aria-busy', 'false');
  });

  it('parent refreshTrigger rerender shows the loading skeleton immediately (R004)', async () => {
    const initial = deferred();
    const reload = deferred();
    mockGetAvailableRecurringDueWork
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(reload.promise);

    const { rerender } = render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await act(async () => {
      initial.resolve(buildDueWorkResponse({ clientName: 'Acme Co' }));
    });
    await waitFor(() => {
      expect(screen.getByText('Acme Co')).toBeInTheDocument();
    });

    rerender(<AutomaticInvoices onGenerateSuccess={() => undefined} refreshTrigger={1} />);

    expect(screen.getByTestId('billing-table-skeleton')).toBeInTheDocument();
    expect(screen.getByTestId('automatic-invoices-due-work-region')).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      reload.resolve(buildDueWorkResponse({ clientName: 'Refreshed Co' }));
    });
    await waitFor(() => {
      expect(screen.getByText('Refreshed Co')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('billing-table-skeleton')).not.toBeInTheDocument();
    expect(screen.getByTestId('automatic-invoices-due-work-region')).toHaveAttribute('aria-busy', 'false');
  });

  it('stale candidate rows and the stale materialization-gap panel are suppressed while loading (R005)', async () => {
    const initial = deferred();
    const reload = deferred();
    mockGetAvailableRecurringDueWork
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(reload.promise);

    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await act(async () => {
      initial.resolve(buildDueWorkResponse({ clientName: 'Acme Co', gapClientName: 'Gap Client' }));
    });
    await waitFor(() => {
      expect(screen.getByText('Acme Co')).toBeInTheDocument();
    });
    expect(screen.getByTestId('recurring-materialization-gap-panel')).toBeInTheDocument();
    expect(screen.getByText('Gap Client')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'From date' }));

    expect(screen.getByTestId('billing-table-skeleton')).toBeInTheDocument();
    expect(screen.queryByText('Acme Co')).not.toBeInTheDocument();
    expect(screen.queryByTestId('recurring-materialization-gap-panel')).not.toBeInTheDocument();
    expect(screen.queryByText('Gap Client')).not.toBeInTheDocument();
  });

  it('resolving the reload replaces the skeleton with the new rows and repair panel (R006)', async () => {
    const initial = deferred();
    const reload = deferred();
    mockGetAvailableRecurringDueWork
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(reload.promise);

    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await act(async () => {
      initial.resolve(buildDueWorkResponse({ clientName: 'Acme Co', gapClientName: 'Old Gap' }));
    });
    await waitFor(() => {
      expect(screen.getByText('Acme Co')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'From date' }));
    expect(screen.getByTestId('billing-table-skeleton')).toBeInTheDocument();

    await act(async () => {
      reload.resolve(buildDueWorkResponse({ clientName: 'Replacement Co', gapClientName: 'New Gap' }));
    });
    await waitFor(() => {
      expect(screen.queryByTestId('billing-table-skeleton')).not.toBeInTheDocument();
    });
    expect(screen.getByText('Replacement Co')).toBeInTheDocument();
    expect(screen.queryByText('Acme Co')).not.toBeInTheDocument();
    expect(screen.getByTestId('recurring-materialization-gap-panel')).toBeInTheDocument();
    expect(screen.getByText('New Gap')).toBeInTheDocument();
    expect(screen.queryByText('Old Gap')).not.toBeInTheDocument();
    expect(screen.getByTestId('automatic-invoices-due-work-region')).toHaveAttribute('aria-busy', 'false');
  });

  it('rejecting the reload removes the skeleton and shows the existing load-error alert (R007)', async () => {
    const initial = deferred();
    const failing = deferred();
    mockGetAvailableRecurringDueWork
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(failing.promise);

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

      await act(async () => {
        initial.resolve(buildDueWorkResponse({ clientName: 'Acme Co' }));
      });
      await waitFor(() => {
        expect(screen.getByText('Acme Co')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: 'From date' }));
      expect(screen.getByTestId('billing-table-skeleton')).toBeInTheDocument();

      await act(async () => {
        failing.reject(new Error('boom'));
      });
      await waitFor(() => {
        expect(screen.queryByTestId('billing-table-skeleton')).not.toBeInTheDocument();
      });
      expect(screen.getByText('Failed to load billing periods. Please try again.')).toBeInTheDocument();
      expect(screen.getByTestId('automatic-invoices-due-work-region')).toHaveAttribute('aria-busy', 'false');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('a returned action/permission error removes the skeleton and shows the existing load-error alert (R008)', async () => {
    const initial = deferred();
    const denied = deferred();
    mockGetAvailableRecurringDueWork
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(denied.promise);

    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

    await act(async () => {
      initial.resolve(buildDueWorkResponse({ clientName: 'Acme Co' }));
    });
    await waitFor(() => {
      expect(screen.getByText('Acme Co')).toBeInTheDocument();
    });
    expect(screen.getByTestId('automatic-invoices-due-work-region')).toHaveAttribute('aria-busy', 'false');

    fireEvent.click(screen.getByRole('button', { name: 'From date' }));
    expect(screen.getByTestId('billing-table-skeleton')).toBeInTheDocument();
    expect(screen.getByTestId('automatic-invoices-due-work-region')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('Loading invoice candidates.');
    expect(screen.queryByText('Acme Co')).not.toBeInTheDocument();

    // The action settles by returning a permission-error payload (resolved, not rejected).
    await act(async () => {
      denied.resolve({ permissionError: 'Permission denied: billing read required' });
    });
    await waitFor(() => {
      expect(screen.queryByTestId('billing-table-skeleton')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('automatic-invoices-due-work-region')).toHaveAttribute('aria-busy', 'false');
    expect(screen.getByRole('status')).not.toHaveTextContent('Loading invoice candidates.');
    expect(screen.getByText('Permission denied: billing read required')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
  async function openSelectedPreview() {
    render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);
    const checkbox = await waitFor(() => {
      const el = document.getElementById('select-parent-group:client-1:2026-03-01:2026-04-01') as HTMLInputElement;
      expect(el).not.toBeNull(); return el;
    });
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', {name: 'Preview selected'}));
  }
  const usageStatus = {client_contract_line_id: 'line-1', service_id: 'service-1', service_name: 'Reported seats', config_id: 'config-1',
    service_period_start: '2026-02-01', service_period_end: '2026-02-28', status: 'unreported', measurement_mode: 'period_total', minimum_usage: 0};
  it('pure-unreported preview accepts inline entry and previews exactly the same selected obligations', async () => {
    const user = userEvent.setup();
    mockPreviewGroupedInvoicesForSelectionInputs.mockResolvedValueOnce({success: false, code: 'USAGE_RECORDS_MISSING', error: 'Usage is unreported',
      params: {periodStart: '2026-02-01', periodEnd: '2026-02-28'}, usageServicePeriodStatuses: [usageStatus]} as any);
    mockUpsertUsagePeriodTotal.mockResolvedValueOnce({total: {quantity: 12, revision: 1}});
    await openSelectedPreview();
    const quantity = await screen.findByRole('textbox', {name: 'Period count for Reported seats'});
    await user.clear(quantity);
    await user.type(quantity, '12');
    expect(quantity).toHaveValue('12');
    await user.click(screen.getByRole('button', {name: 'common:actions.save'}));
    await waitFor(() => expect(mockUpsertUsagePeriodTotal).toHaveBeenCalledWith(expect.objectContaining({
      client_id: 'client-1', client_contract_line_id: 'line-1', config_id: 'config-1', quantity: 12, request_id: expect.any(String),
      period_start: '2026-02-01', period_end: '2026-02-28',
    })));
    await waitFor(() => expect(mockPreviewGroupedInvoicesForSelectionInputs).toHaveBeenCalledTimes(2));
    expect(mockPreviewGroupedInvoicesForSelectionInputs.mock.calls[1][0]).toEqual(mockPreviewGroupedInvoicesForSelectionInputs.mock.calls[0][0]);
  });
  it('all-error preview renders actionable calculation context without a usage-entry prompt', async () => {
    mockPreviewGroupedInvoicesForSelectionInputs.mockResolvedValueOnce({success: false, code: 'USAGE_CALCULATION_ERROR', error: 'Usage could not be priced',
      usageServicePeriodStatuses: [{...usageStatus, status: 'calculation_error', quantity: 4}]} as any);
    await openSelectedPreview();
    expect(await screen.findByTestId('preview-calculation-diagnostics')).toHaveTextContent('Reported seats: 2026-02-01 to 2026-02-28');
    expect(screen.queryByRole('textbox', {name: /Period count/})).not.toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Generate invoice'})).toBeDisabled();
  });
  it.each(['billable', 'explicit_zero', 'minimum_raised_zero'])('corrects a reported %s total with the displayed revision and re-previews', async status => {
    const user = userEvent.setup();
    const original = mockPreviewGroupedInvoicesForSelectionInputs.getMockImplementation()!;
    mockPreviewGroupedInvoicesForSelectionInputs.mockImplementationOnce(async groups => {
      const response = await original(groups);
      return {...response, previews: response.previews.map(preview => ({...preview, usageServicePeriodStatuses: [{...usageStatus, status, revision: 3, quantity: 0}]}))};
    });
    mockUpsertUsagePeriodTotal.mockResolvedValueOnce({total: {quantity: 7, revision: 4}});
    await openSelectedPreview();
    const quantity = await screen.findByRole('textbox', {name: 'Period count for Reported seats'});
    await user.clear(quantity);
    await user.type(quantity, '7');
    expect(quantity).toHaveValue('7');
    await user.click(screen.getByRole('button', {name: 'Save correction'}));
    await waitFor(() => expect(mockUpsertUsagePeriodTotal).toHaveBeenCalledWith(expect.objectContaining({quantity: 7, expected_revision: 3, request_id: expect.any(String)})));
    expect(mockUpsertUsagePeriodTotal).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mockPreviewGroupedInvoicesForSelectionInputs).toHaveBeenCalledTimes(2));
  });
  it('navigates with the selected service, line, configuration and full half-open service period', async () => {
    const original = mockPreviewGroupedInvoicesForSelectionInputs.getMockImplementation()!;
    mockPreviewGroupedInvoicesForSelectionInputs.mockImplementationOnce(async groups => {
      const response = await original(groups);
      return {...response, previews: response.previews.map(preview => ({...preview, usageServicePeriodStatuses: [{...usageStatus, measurement_mode: 'additive'}]}))};
    });
    await openSelectedPreview();
    fireEvent.click(await screen.findByRole('button', {name: /Record usage: Reported seats/}));
    const url = new URL(mockNavigateToUsage.mock.calls.at(-1)![0], 'http://localhost');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({clientId: 'client-1', serviceId: 'service-1', contractLineId: 'line-1', configId: 'config-1', periodStart: '2026-02-01', periodEnd: '2026-03-01', returnToPreview: '1'});
    expect(JSON.parse(sessionStorage.getItem('billing-usage-return-selection')!)[0].selectorInputs).toHaveLength(2);
  });
  it('grouped preview submission preserves all selected obligations and their expected report identities', async () => {
    const expected = [{clientContractLineId: 'line-1', serviceId: 'service-1', periodStart: '2026-02-01', periodEnd: '2026-02-28', revision: 2,
      periodTotalId: 'report-1', billingInputsHash: 'persisted-inputs', quantity: 12, totalCents: 12000}];
    const original = mockPreviewGroupedInvoicesForSelectionInputs.getMockImplementation()!;
    mockPreviewGroupedInvoicesForSelectionInputs.mockImplementationOnce(async groups => {
      const response = await original(groups);
      return {...response, previews: response.previews.map(preview => ({...preview, expectedUsagePeriodTotals: expected}))};
    });
    await openSelectedPreview();
    const generate = await screen.findByRole('button', {name: 'Generate invoice'});
    await waitFor(() => expect(generate).toBeEnabled());
    fireEvent.click(generate);
    await waitFor(() => expect(mockGenerateGroupedInvoicesAsRecurringBillingRun).toHaveBeenCalled());
    const targets = (mockGenerateGroupedInvoicesAsRecurringBillingRun.mock.calls.at(-1) as any)[0].groupedTargets;
    expect(targets[0].selectorInputs).toHaveLength(2);
    expect(targets[0].expectedUsagePeriodTotals).toEqual(expected);
  });

});
