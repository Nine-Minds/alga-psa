/**
 * @vitest-environment jsdom
 *
 * Regression tests for the PO overage confirmation dialog on the Generate screen:
 * - Defect A: getPurchaseOrderOverageForSelectionInput RETURNS (does not throw) an
 *   InvoiceGenerationActionError for expected failures. The error object is truthy and
 *   `undefined <= 0` is false, so it used to flow into the dialog and render "$NaN".
 * - Defect B: overage_cents is CENTS but was formatted with the major-unit
 *   formatCurrency, overstating the overage 100x ($612.50 rendered as "$61,250.00").
 */
import React from 'react';
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

let mockDueWorkResponse: any;
let mockRecurringInvoiceHistoryResponse: any;
const mockGetAvailableRecurringDueWork = vi.fn();
const mockGetPurchaseOrderOverageForSelectionInput = vi.fn();
const mockPreviewGroupedInvoicesForSelectionInputs = vi.fn();
const mockGenerateGroupedInvoicesAsRecurringBillingRun = vi.fn(async () => ({ failures: [] }));
const mockGenerateInvoicesAsRecurringBillingRun = vi.fn(async () => ({ failures: [] }));

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: true, loading: false, error: null }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
  }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  // The explained preview failures render the real English locale copy, so the
  // test proves each code has a shipped, actionable translation.
  const { readFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const invoicingLocale = JSON.parse(
    readFileSync(resolve(__dirname, '../../../server/public/locales/en/msp/invoicing.json'), 'utf8'),
  );
  const NO_BILLING_EMAIL_COPY =
    '{{clientName}} has no billing email. Set a billing contact, a client billing email, or an email on the billing or default location, then try again.';
  const interpolate = (template: string, vars: Record<string, unknown>) =>
    template.replace(/\{\{(\w+)\}\}/g, (match: string, name: string) => {
      const value = vars?.[name];
      return value === undefined ? match : String(value);
    });
  return {
    useOptionalI18n: () => null,
    useTranslation: () => ({
      t: (key: string, opts?: { defaultValue?: string } & Record<string, unknown>) => {
        if (key === 'manualInvoices.errors.NO_BILLING_EMAIL') {
          return interpolate(NO_BILLING_EMAIL_COPY, opts ?? {});
        }
        const explainedCode = key.match(/^manualInvoices\.errors\.(RECURRING_PERIODS_NOT_MATERIALIZED|NO_ACTIVE_CONTRACT_LINES|NOTHING_TO_BILL)$/)?.[1];
        if (explainedCode) {
          return invoicingLocale.manualInvoices.errors[explainedCode];
        }
        return (opts && typeof opts.defaultValue === 'string' ? opts.defaultValue : key);
      },
    }),
    useFormatters: () => ({
      formatDate: (value: unknown) => String(value),
      formatCurrency: (value: number) => `$${value}`,
    }),
  };
});

vi.mock('@alga-psa/billing/actions/billingAndTax', () => ({
  getAvailableRecurringDueWork: mockGetAvailableRecurringDueWork,
  getLateApprovedHourlyTime: vi.fn(async () => []),
}));

vi.mock('@alga-psa/billing/actions/invoiceGeneration', () => ({
  getPurchaseOrderOverageForSelectionInput: mockGetPurchaseOrderOverageForSelectionInput,
  previewGroupedInvoicesForSelectionInputs: mockPreviewGroupedInvoicesForSelectionInputs,
}));

vi.mock('@alga-psa/billing/actions/recurringBillingRunActions', () => ({
  generateInvoicesAsRecurringBillingRun: mockGenerateInvoicesAsRecurringBillingRun,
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
  }: {
    id: string;
    data: any[];
    columns?: Array<{ dataIndex?: string; render?: (value: unknown, row: any, index: number) => React.ReactNode }>;
  }) => (
    <div data-testid={id}>
      <div data-testid={`${id}-row-count`}>{data.length}</div>
      {data.map((row, index) => {
        const rowKey = row.rowId ?? row.parentSummary?.candidateKey ?? row.candidateKey ?? row.invoiceId ?? `row-${index}`;
        return (
          <div key={rowKey} data-testid={`${id}-row`}>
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

vi.mock('@alga-psa/ui/components/DateRangePicker', () => ({
  DateRangePicker: () => <div data-testid="date-range-picker" />,
}));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ variant: _variant, ...props }: any) => <div {...props}>{props.children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children, footer }: any) => <div>{children}{footer}</div>,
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
// Render dialog content so the overage message copy is assertable, and expose the
// decision options as buttons so the PO-overage batch decision flow is drivable.
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ id, isOpen, title, message, options, onConfirm, confirmLabel = 'Confirm' }: any) =>
    isOpen
      ? (
        <div data-testid={id}>
          <div>{title}</div>
          <div>{message}</div>
          {options?.map((option: { value: string; label: string }) => (
            <button
              key={option.value}
              type="button"
              data-testid={`${id}-${option.value}`}
              onClick={() => onConfirm?.(option.value)}
            >
              {option.label}
            </button>
          ))}
          {onConfirm ? (
            <button type="button" onClick={() => onConfirm(undefined)}>{confirmLabel}</button>
          ) : null}
        </div>
      )
      : null,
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

function buildMember(index: number) {
  const line = `line-${index}`;
  return {
    executionIdentityKey: `exec-${index}`,
    canGenerate: true,
    billingCycleId: `bc-${index}`,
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
        identityKey: `contract-window:${line}:2026-03-01:2026-04-01`,
        cadenceOwner: 'contract',
        contractId: 'contract-1',
        contractLineId: line,
      },
    },
  };
}

let AutomaticInvoices: typeof import('../src/components/billing-dashboard/AutomaticInvoices').default;

// Compile the component graph once in explicit setup. On cold parallel CI this
// consumed the first regression's entire 20s budget; the UI assertions below
// still retain their original test and polling limits.
beforeAll(async () => {
  AutomaticInvoices = (await import('../src/components/billing-dashboard/AutomaticInvoices')).default;
}, 60_000);

async function selectParentAndClickGenerate() {
  render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

  const parentCheckbox = await waitFor(() => {
    const checkbox = document.getElementById(
      'select-parent-group:client-1:2026-03-01:2026-04-01',
    ) as HTMLInputElement | null;
    expect(checkbox).not.toBeNull();
    return checkbox as HTMLInputElement;
  }, { timeout: 5000 });
  fireEvent.click(parentCheckbox);

  const generateButton = await screen.findByText('Generate invoices (2)');
  fireEvent.click(generateButton);
}

async function selectParentAndClickPreview() {
  render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

  const parentCheckbox = await waitFor(() => {
    const checkbox = document.getElementById(
      'select-parent-group:client-1:2026-03-01:2026-04-01',
    ) as HTMLInputElement | null;
    expect(checkbox).not.toBeNull();
    return checkbox as HTMLInputElement;
  }, { timeout: 5000 });
  fireEvent.click(parentCheckbox);

  const previewButton = await screen.findByText('Preview selected');
  fireEvent.click(previewButton);
}

// Builds a successful grouped preview response carrying one selector input, so the
// preview dialog's single-target "Generate Invoice" flow is drivable.
function buildSinglePreviewSuccess() {
  return {
    success: true,
    invoiceCount: 1,
    previews: [
      {
        previewGroupKey: 'child-selection:client-1:2026-03-01:2026-04-01',
        selectorInputs: [buildMember(1).selectorInput],
        data: {
          customer: { name: 'Acme Co', address: '1 Main St' },
          invoiceNumber: 'INV-1001',
          issueDate: '2026-03-01',
          dueDate: '2026-04-01',
          items: [{ id: 'item-1', description: 'Managed services', quantity: 1, unitPrice: 12500, total: 12500 }],
          subtotal: 12500,
          tax: 0,
          total: 12500,
        },
      },
    ],
  };
}

async function selectSingleChildAndOpenPreview(previewResponse: unknown = buildSinglePreviewSuccess()) {
  render(<AutomaticInvoices onGenerateSuccess={() => undefined} />);

  const toggle = await waitFor(() => {
    const button = document.getElementById(
      'toggle-group-parent-group:client-1:2026-03-01:2026-04-01',
    ) as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    return button as HTMLButtonElement;
  }, { timeout: 5000 });
  fireEvent.click(toggle);

  const childCheckbox = await waitFor(() => {
    const checkbox = document.getElementById(
      'select-child-parent-group:client-1:2026-03-01:2026-04-01-exec-1',
    ) as HTMLInputElement | null;
    expect(checkbox).not.toBeNull();
    return checkbox as HTMLInputElement;
  }, { timeout: 5000 });
  fireEvent.click(childCheckbox);

  mockPreviewGroupedInvoicesForSelectionInputs.mockResolvedValueOnce(previewResponse);
  const previewButton = await screen.findByText('Preview selected');
  fireEvent.click(previewButton);

  await waitFor(() => {
    expect(mockPreviewGroupedInvoicesForSelectionInputs).toHaveBeenCalled();
  });
}

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('AutomaticInvoices PO overage dialog', () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    cleanup();
    mockGetAvailableRecurringDueWork.mockReset();
    mockGetPurchaseOrderOverageForSelectionInput.mockReset();
    mockGenerateGroupedInvoicesAsRecurringBillingRun.mockClear();
    mockGenerateInvoicesAsRecurringBillingRun.mockReset();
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
          members: [buildMember(1), buildMember(2)],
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

  it('previews an invoice for a client without a billing email and warns instead of failing', async () => {
    const previewSuccess = buildSinglePreviewSuccess();
    await selectSingleChildAndOpenPreview({
      ...previewSuccess,
      previews: previewSuccess.previews.map((preview) => ({
        ...preview,
        billingEmailWarning: { code: 'NO_BILLING_EMAIL', params: { clientName: 'Acme Co' } },
      })),
    });

    await waitFor(() => {
      expect(
        screen.getByText(/Acme Co has no billing email\. The invoice can be generated, but it cannot be emailed or paid online/),
      ).toBeInTheDocument();
    });
    // The preview still rendered and the invoice can be generated.
    expect(screen.getByText('Managed services')).toBeInTheDocument();
    const generateButton = screen.getByRole('button', { name: 'Generate invoice' });
    expect(generateButton).not.toBeDisabled();
  });

  it('does not regenerate from a pending or failed preview submission', async () => {
    await selectSingleChildAndOpenPreview();
    mockGetPurchaseOrderOverageForSelectionInput.mockResolvedValueOnce({ actionError: 'Preview refused' });
    const form = (await screen.findByRole<HTMLButtonElement>('button', { name: 'Generate invoice' })).form!;
    const calls = mockGetPurchaseOrderOverageForSelectionInput.mock.calls.length;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await screen.findByTestId('preview-failure-state');
    fireEvent.submit(form);
    expect(mockGetPurchaseOrderOverageForSelectionInput).toHaveBeenCalledTimes(calls + 1);
    expect(mockGenerateInvoicesAsRecurringBillingRun).not.toHaveBeenCalled();
  });

  it('formats overage_cents as minor units — a 61250-cent overage renders as $612.50, not $61,250.00 (Defect B)', async () => {
    mockGetPurchaseOrderOverageForSelectionInput.mockResolvedValue({
      overage_cents: 61250,
      po_number: 'PO-123',
    });

    await selectParentAndClickGenerate();

    const dialog = await screen.findByTestId('po-overage-batch-decision');
    expect(dialog.textContent).toContain('$612.50');
    expect(dialog.textContent).not.toContain('$61,250.00');
    expect(dialog.textContent).not.toContain('NaN');
    expect(mockGenerateGroupedInvoicesAsRecurringBillingRun).not.toHaveBeenCalled();
  });

  it('surfaces a returned action error instead of rendering the overage dialog with $NaN (Defect A)', async () => {
    mockGetPurchaseOrderOverageForSelectionInput.mockResolvedValue({
      actionError: 'Billing cycle not found. It may have been updated or deleted. Please refresh and try again.',
    });

    await selectParentAndClickGenerate();

    await waitFor(() => {
      expect(
        screen.getAllByText('Billing cycle not found. It may have been updated or deleted. Please refresh and try again.').length,
      ).toBeGreaterThan(0);
    });
    expect(screen.queryByTestId('po-overage-batch-decision')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('$NaN');
    expect(mockGenerateGroupedInvoicesAsRecurringBillingRun).not.toHaveBeenCalled();
  });

  it('treats a malformed overage payload (non-finite overage_cents) as no overage rather than rendering $NaN', async () => {
    mockGetPurchaseOrderOverageForSelectionInput.mockResolvedValue({
      overage_cents: undefined,
      po_number: null,
    });

    await selectParentAndClickGenerate();

    await waitFor(() => {
      expect(mockGenerateGroupedInvoicesAsRecurringBillingRun).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId('po-overage-batch-decision')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('$NaN');
  });

  describe('actionable generation failure reasons', () => {
    function noBillingEmailFailure() {
      return {
        billingCycleId: null,
        executionIdentityKey: 'exec-1',
        executionWindowKind: 'contract_cadence_window' as const,
        errorMessage:
          'Cannot generate invoice: No billing email address for "Acme Co". Please set a billing contact, billing email, or a billing/default location email before generating invoices.',
        code: 'NO_BILLING_EMAIL',
        params: { clientName: 'Acme Co' },
      };
    }

    it('renders the localized no-billing-email remediation for a coded grouped-run failure, attributed to the client', async () => {
      mockGenerateGroupedInvoicesAsRecurringBillingRun.mockResolvedValue({
        runId: 'run-no-email',
        selectionKey: 'selection-no-email',
        retryKey: 'retry-no-email',
        invoicesCreated: 0,
        failedCount: 1,
        failures: [noBillingEmailFailure()],
      });

      await selectParentAndClickGenerate();

      await waitFor(() => {
        expect(
          screen.getByText(
            /Acme Co has no billing email\. Set a billing contact, a client billing email, or an email on the billing or default location, then try again\./,
          ),
        ).toBeInTheDocument();
      });
      // The raw flat validation sentence must not leak into the UI.
      expect(screen.queryByText(/Cannot generate invoice/i)).toBeNull();
    });

    it('renders the generic fallback for an uncoded run failure', async () => {
      mockGenerateGroupedInvoicesAsRecurringBillingRun.mockResolvedValue({
        runId: 'run-unknown',
        selectionKey: 'selection-unknown',
        retryKey: 'retry-unknown',
        invoicesCreated: 0,
        failedCount: 1,
        failures: [
          {
            billingCycleId: null,
            executionIdentityKey: 'exec-1',
            executionWindowKind: 'contract_cadence_window' as const,
            errorMessage: 'Invoice generation did not complete.',
          },
        ],
      });

      await selectParentAndClickGenerate();

      await waitFor(() => {
        expect(
          screen.getByText(/Invoice generation did not complete\./),
        ).toBeInTheDocument();
      });
      expect(screen.queryByText(/has no billing email/i)).toBeNull();
    });

    it('renders the localized no-billing-email remediation for a coded preview failure', async () => {
      mockPreviewGroupedInvoicesForSelectionInputs.mockResolvedValue({
        success: false,
        error:
          'Cannot generate invoice: No billing email address for "Acme Co". Please set a billing contact, billing email, or a billing/default location email before generating invoices.',
        code: 'NO_BILLING_EMAIL',
        params: { clientName: 'Acme Co' },
      });

      await selectParentAndClickPreview();

      await waitFor(() => {
        // The coded failure renders in both the main alert and the preview dialog,
        // so assert presence rather than a single match.
        expect(
          screen.getAllByText(
            /Acme Co has no billing email\. Set a billing contact, a client billing email, or an email on the billing or default location, then try again\./,
          ).length,
        ).toBeGreaterThan(0);
      });
    });

    it.each([
      [
        'RECURRING_PERIODS_NOT_MATERIALIZED',
        'Recurring service periods were not materialized for this recurring execution window.',
        /Service periods haven't been generated for this billing window yet\. Use Fix all/,
      ],
      [
        'NO_ACTIVE_CONTRACT_LINES',
        'No active contract lines found for this client in the selected billing period.',
        /No contract line is active for this billing period\. Check the contract's start and end dates/,
      ],
      [
        'NOTHING_TO_BILL',
        'Nothing to bill',
        /Nothing is ready to invoice for this window\. Arrears lines can only be invoiced after their service period ends/,
      ],
    ])('renders the localized, actionable message for the coded %s preview failure', async (code, rawMessage, expected) => {
      mockPreviewGroupedInvoicesForSelectionInputs.mockResolvedValue({
        success: false,
        error: 'Server fallback wording that the locale copy must override',
        code,
      });

      await selectParentAndClickPreview();

      await waitFor(() => {
        expect(screen.getAllByText(expected).length).toBeGreaterThan(0);
      });
      expect(screen.queryByText(/Server fallback wording/)).toBeNull();
      expect(screen.queryByText(rawMessage)).toBeNull();
    });

    it('falls back to the server message when a preview failure code has no shipped translation', async () => {
      mockPreviewGroupedInvoicesForSelectionInputs.mockResolvedValue({
        success: false,
        error: 'Billing cycle not found',
      });

      await selectParentAndClickPreview();

      await waitFor(() => {
        expect(screen.getAllByText(/Billing cycle not found/).length).toBeGreaterThan(0);
      });
    });

    it('renders the generic preview fallback instead of any raw internal detail', async () => {
      // Post-fix server behavior: unknown preview failures are already reduced to
      // the fixed generic message before they reach the UI.
      mockPreviewGroupedInvoicesForSelectionInputs.mockResolvedValue({
        success: false,
        error: 'An error occurred while previewing the invoice',
      });

      await selectParentAndClickPreview();

      await waitFor(() => {
        expect(
          screen.getAllByText(/An error occurred while previewing the invoice/).length,
        ).toBeGreaterThan(0);
      });
      expect(screen.queryByText(/TypeError|client_contract_id|internal/i)).toBeNull();
    });

    it('renders the localized no-billing-email remediation for a coded failure on the PO-overage allow decision', async () => {
      mockGetPurchaseOrderOverageForSelectionInput.mockResolvedValue({
        overage_cents: 61250,
        po_number: 'PO-123',
      });
      mockGenerateGroupedInvoicesAsRecurringBillingRun.mockResolvedValue({
        runId: 'run-po-allow',
        selectionKey: 'selection-po-allow',
        retryKey: 'retry-po-allow',
        invoicesCreated: 0,
        failedCount: 1,
        failures: [noBillingEmailFailure()],
      });

      await selectParentAndClickGenerate();

      const allowButton = await screen.findByTestId('po-overage-batch-decision-allow');
      fireEvent.click(allowButton);

      await waitFor(() => {
        expect(mockGenerateGroupedInvoicesAsRecurringBillingRun).toHaveBeenCalledWith(
          expect.objectContaining({ allowPoOverage: true }),
        );
        expect(
          screen.getByText(
            /Acme Co has no billing email\. Set a billing contact, a client billing email, or an email on the billing or default location, then try again\./,
          ),
        ).toBeInTheDocument();
      });
    });

    it('renders the localized no-billing-email remediation for a coded single-target failure from the preview dialog', async () => {
      mockGenerateInvoicesAsRecurringBillingRun.mockResolvedValueOnce({
        runId: 'run-single-no-email',
        selectionKey: 'selection-single-no-email',
        retryKey: 'retry-single-no-email',
        invoicesCreated: 0,
        failedCount: 1,
        failures: [noBillingEmailFailure()],
      });

      await selectSingleChildAndOpenPreview();

      const generateButton = await screen.findByText('Generate invoice');
      fireEvent.click(generateButton);

      await waitFor(() => {
        expect(mockGenerateInvoicesAsRecurringBillingRun).toHaveBeenCalledTimes(1);
        expect(
          screen.getAllByText(
            /Acme Co has no billing email\. Set a billing contact, a client billing email, or an email on the billing or default location, then try again\./,
          ).length,
        ).toBeGreaterThan(0);
      });
      // The raw flat validation sentence must not leak into the UI.
      expect(screen.queryByText(/Cannot generate invoice/i)).toBeNull();
    });

    it('renders the localized no-billing-email remediation after the PO-overage single-confirm allow decision', async () => {
      mockGetPurchaseOrderOverageForSelectionInput.mockResolvedValue({
        overage_cents: 61250,
        po_number: 'PO-123',
      });
      mockGenerateInvoicesAsRecurringBillingRun.mockResolvedValueOnce({
        runId: 'run-po-single-allow',
        selectionKey: 'selection-po-single-allow',
        retryKey: 'retry-po-single-allow',
        invoicesCreated: 0,
        failedCount: 1,
        failures: [noBillingEmailFailure()],
      });

      await selectSingleChildAndOpenPreview();

      const generateButton = await screen.findByText('Generate invoice');
      fireEvent.click(generateButton);

      const proceedButton = await screen.findByText('Proceed anyway');
      fireEvent.click(proceedButton);

      await waitFor(() => {
        expect(mockGenerateInvoicesAsRecurringBillingRun).toHaveBeenCalledWith(
          expect.objectContaining({ allowPoOverage: true }),
        );
        expect(
          screen.getAllByText(
            /Acme Co has no billing email\. Set a billing contact, a client billing email, or an email on the billing or default location, then try again\./,
          ).length,
        ).toBeGreaterThan(0);
      });
      expect(screen.queryByText(/Cannot generate invoice/i)).toBeNull();
    });
  });
});
