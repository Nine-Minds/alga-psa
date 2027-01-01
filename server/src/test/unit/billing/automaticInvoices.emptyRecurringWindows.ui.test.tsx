/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { buildClientCadenceDueSelectionInput } from '@alga-psa/shared/billingClients/recurringRunExecutionIdentity';
import type { IRecurringDueWorkInvoiceCandidate } from '@alga-psa/types';

(globalThis as unknown as { React?: typeof React }).React = React;

const mocks = vi.hoisted(() => ({
  getAvailableRecurringDueWork: vi.fn(),
  getLateApprovedHourlyTime: vi.fn(),
  previewGroupedInvoicesForSelectionInputs: vi.fn(),
  getPurchaseOrderOverageForSelectionInput: vi.fn(),
  generateGroupedInvoicesAsRecurringBillingRun: vi.fn(),
  generateInvoicesAsRecurringBillingRun: vi.fn(),
  generateCalendarMonthEndCloseInvoices: vi.fn(),
  skipRecurringServicePeriod: vi.fn(),
  repairAllRecurringServicePeriodsForTenant: vi.fn(),
  getRecurringInvoiceHistoryPaginated: vi.fn(),
  getClientBillingProfilesForBilling: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({
    money: (cents: number) => `$${(cents / 100).toFixed(2)}`,
  }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const invoicingLocale = JSON.parse(
    readFileSync(resolve(__dirname, '../../../../public/locales/en/msp/invoicing.json'), 'utf8'),
  );
  const getNested = (obj: Record<string, unknown>, dotted: string): string | undefined => {
    const val = dotted.split('.').reduce<unknown>((acc, key) => {
      if (acc && typeof acc === 'object' && !Array.isArray(acc)) {
        return (acc as Record<string, unknown>)[key];
      }
      return undefined;
    }, obj);
    return typeof val === 'string' ? val : undefined;
  };
  const interpolate = (template: string, vars: Record<string, unknown> = {}) =>
    template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
      const val = vars[name];
      return val === undefined || val === null ? match : String(val);
    });
  return {
    useOptionalI18n: () => null,
    useTranslation: () => ({
      t: (key: string, opts?: { defaultValue?: string } & Record<string, unknown>) => {
        const fromLocale = getNested(invoicingLocale, key);
        const template = fromLocale ?? (typeof opts?.defaultValue === 'string' ? opts.defaultValue : key);
        return interpolate(template, opts ?? {});
      },
    }),
    useFormatters: () => ({
      formatDate: (value: unknown) => String(value).slice(0, 10),
      formatCurrency: (value: number) => `$${value}`,
    }),
  };
});

vi.mock('@alga-psa/billing/actions/billingAndTax', () => ({
  getAvailableRecurringDueWork: mocks.getAvailableRecurringDueWork,
  getLateApprovedHourlyTime: mocks.getLateApprovedHourlyTime,
}));

vi.mock('@alga-psa/billing/actions/invoiceGeneration', () => ({
  getPurchaseOrderOverageForSelectionInput: mocks.getPurchaseOrderOverageForSelectionInput,
  previewGroupedInvoicesForSelectionInputs: mocks.previewGroupedInvoicesForSelectionInputs,
}));

vi.mock('@alga-psa/billing/actions/recurringBillingRunActions', () => ({
  generateInvoicesAsRecurringBillingRun: mocks.generateInvoicesAsRecurringBillingRun,
  generateGroupedInvoicesAsRecurringBillingRun: mocks.generateGroupedInvoicesAsRecurringBillingRun,
  generateCalendarMonthEndCloseInvoices: mocks.generateCalendarMonthEndCloseInvoices,
}));

vi.mock('@alga-psa/billing/actions/recurringServicePeriodActions', () => ({
  repairAllRecurringServicePeriodsForTenant: mocks.repairAllRecurringServicePeriodsForTenant,
  skipRecurringServicePeriod: mocks.skipRecurringServicePeriod,
}));

vi.mock('@alga-psa/billing/actions/usagePeriodTotalActions', () => ({
  upsertUsagePeriodTotal: vi.fn(),
}));

vi.mock('@alga-psa/billing/actions/billingCycleActions', () => ({
  getRecurringInvoiceHistoryPaginated: mocks.getRecurringInvoiceHistoryPaginated,
  reverseRecurringInvoice: vi.fn(),
  hardDeleteRecurringInvoice: vi.fn(),
}));

vi.mock('@alga-psa/billing/actions/billingProfileActions', () => ({
  getClientBillingProfilesForBilling: mocks.getClientBillingProfilesForBilling,
}));

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({
    id,
    data,
    columns = [],
  }: {
    id: string;
    data: any[];
    columns?: Array<{
      title?: React.ReactNode;
      dataIndex?: string;
      render?: (value: unknown, row: any, index: number) => React.ReactNode;
    }>;
  }) => (
    <div data-testid={id}>
      <div data-testid={`${id}-header`}>
        {columns.map((column, idx) => (
          <div key={`head-${idx}`}>{column.title}</div>
        ))}
      </div>
      {data.map((row, index) => {
        const rowKey = row.rowId ?? row.parentSummary?.candidateKey ?? row.invoiceId ?? `row-${index}`;
        return (
          <div key={rowKey} data-testid={`${id}-row`}>
            {columns.map((column, colIdx) => {
              const value = column.dataIndex ? row[column.dataIndex] : undefined;
              return (
                <div key={`${rowKey}-${colIdx}`}>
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

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({
    isOpen,
    title,
    footer,
    children,
  }: {
    isOpen: boolean;
    title?: React.ReactNode;
    footer?: React.ReactNode;
    children?: React.ReactNode;
  }) =>
    isOpen ? (
      <div role="dialog" aria-label={typeof title === 'string' ? title : 'Dialog'}>
        {title ? <h2>{title}</h2> : null}
        {children}
        {footer ? <div>{footer}</div> : null}
      </div>
    ) : null,
  DialogContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children?: React.ReactNode }) => <p>{children}</p>,
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({
    id,
    isOpen,
    title,
    message,
    confirmLabel = 'Confirm',
    cancelLabel = 'Cancel',
    onConfirm,
    onClose,
  }: {
    id?: string;
    isOpen: boolean;
    title?: React.ReactNode;
    message?: React.ReactNode;
    confirmLabel?: string;
    cancelLabel?: string;
    onConfirm?: () => void;
    onClose?: () => void;
  }) =>
    isOpen ? (
      <div role="dialog" data-testid={id ?? 'confirmation-dialog'} aria-label={typeof title === 'string' ? title : 'Confirm'}>
        {title ? <h2>{title}</h2> : null}
        <div>{message}</div>
        <button type="button" onClick={onClose}>
          {cancelLabel}
        </button>
        <button type="button" onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    ) : null,
}));

vi.mock('@alga-psa/ui/components/DateRangePicker', () => ({
  DateRangePicker: () => <div data-testid="date-range-picker" />,
}));

vi.mock('@alga-psa/ui/components/BillingProfilePicker', () => ({
  BillingProfilePicker: () => null,
}));

const { default: AutomaticInvoices } = await import(
  '../../../../../packages/billing/src/components/billing-dashboard/AutomaticInvoices'
);

function buildCandidate(overrides: {
  clientId: string;
  clientName: string;
  lineId: string;
  lineName: string;
  recordId: string;
  chargeType: 'Hourly' | 'Fixed' | 'Usage';
  amountCents?: number | null;
  noBillableActivity?: boolean;
}): IRecurringDueWorkInvoiceCandidate {
  const scheduleKey = `schedule:tenant-1:${overrides.lineId}:client:arrears`;
  const periodKey = 'period:2025-01-01:2025-02-01';
  const selectorInput = buildClientCadenceDueSelectionInput({
    clientId: overrides.clientId,
    scheduleKey,
    periodKey,
    windowStart: '2025-02-01',
    windowEnd: '2025-03-01',
  });
  const identityKey = selectorInput.executionWindow.identityKey;
  return {
    candidateKey: `invoice-candidate:${overrides.clientId}:2025-02-01:2025-03-01`,
    clientId: overrides.clientId,
    clientName: overrides.clientName,
    windowStart: '2025-02-01',
    windowEnd: '2025-03-01',
    windowLabel: '2025-02-01 to 2025-03-01',
    servicePeriodStart: '2025-01-01',
    servicePeriodEnd: '2025-02-01',
    servicePeriodLabel: '2025-01-01 to 2025-02-01',
    cadenceOwners: ['client'],
    cadenceSources: ['client_schedule'],
    contractId: `contract-${overrides.clientId}`,
    contractName: `${overrides.clientName} Agreement`,
    currencyCode: 'USD',
    splitReasons: [],
    memberCount: 1,
    canGenerate: true,
    noBillableActivity: overrides.noBillableActivity,
    notYetDue: false,
    members: [
      {
        rowKey: `row:${identityKey}`,
        executionIdentityKey: identityKey,
        selectionKey: `sel:${identityKey}`,
        retryKey: `retry:${identityKey}`,
        selectorInput,
        executionWindow: selectorInput.executionWindow,
        executionWindowKind: 'client_cadence_window',
        cadenceOwner: 'client',
        cadenceSource: 'client_schedule',
        duePosition: 'arrears',
        dueState: 'due',
        isEarly: false,
        canGenerate: true,
        noBillableActivity: overrides.noBillableActivity,
        clientId: overrides.clientId,
        clientName: overrides.clientName,
        billingCycleId: `cycle-${overrides.clientId}`,
        servicePeriodStart: '2025-01-01',
        servicePeriodEnd: '2025-02-01',
        servicePeriodLabel: '2025-01-01 to 2025-02-01',
        invoiceWindowStart: '2025-02-01',
        invoiceWindowEnd: '2025-03-01',
        invoiceWindowLabel: '2025-02-01 to 2025-03-01',
        scheduleKey,
        periodKey,
        recordId: overrides.recordId,
        lifecycleState: 'generated',
        contractId: `contract-${overrides.clientId}`,
        contractLineId: overrides.lineId,
        contractName: `${overrides.clientName} Agreement`,
        contractLineName: overrides.lineName,
        chargeType: overrides.chargeType,
        currencyCode: 'USD',
        attribution: {
          source: 'explicit_contract',
          label: 'Explicit contract',
          isComplete: true,
          missingFields: [],
        },
        ...(overrides.amountCents !== undefined ? { amountCents: overrides.amountCents } : {}),
      } as any,
    ],
  };
}

describe('AutomaticInvoices empty recurring windows UI (T007)', () => {
  const emptyCandidate = buildCandidate({
    clientId: 'client-empty',
    clientName: 'Quiet Systems LLC',
    lineId: 'line-empty',
    lineName: 'T&M Engineering',
    recordId: '11111111-1111-4111-8111-111111111111',
    chargeType: 'Hourly',
    noBillableActivity: true,
  });

  const readyCandidate = buildCandidate({
    clientId: 'client-ready',
    clientName: 'Active Corp',
    lineId: 'line-ready',
    lineName: 'Managed Support',
    recordId: '22222222-2222-4222-8222-222222222222',
    chargeType: 'Fixed',
    amountCents: 150000,
    noBillableActivity: false,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getLateApprovedHourlyTime.mockResolvedValue([]);
    mocks.getRecurringInvoiceHistoryPaginated.mockResolvedValue({
      rows: [],
      total: 0,
      page: 1,
      pageSize: 10,
      totalPages: 0,
    });
    mocks.getClientBillingProfilesForBilling.mockResolvedValue([]);
    mocks.getPurchaseOrderOverageForSelectionInput.mockResolvedValue(null);
    mocks.skipRecurringServicePeriod.mockResolvedValue({
      supersededRecord: { recordId: emptyCandidate.members[0].recordId, lifecycleState: 'superseded' },
      skippedRecord: { recordId: '33333333-3333-4333-8333-333333333333', lifecycleState: 'skipped' },
    });
    mocks.getAvailableRecurringDueWork.mockResolvedValue({
      invoiceCandidates: [emptyCandidate, readyCandidate],
      materializationGaps: [],
      total: 2,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('renders No billable activity chip, detail, Nothing to bill amount, excludes flagged row from Select All & Generate count, and skips on confirmation', async () => {
    const onRefreshNeeded = vi.fn();
    render(
      <AutomaticInvoices
        onGenerateSuccess={vi.fn()}
        onRefreshNeeded={onRefreshNeeded}
      />,
    );

    const table = await screen.findByTestId('automatic-invoices-table');
    const rows = within(table).getAllByTestId('automatic-invoices-table-row');
    expect(rows).toHaveLength(2);

    const emptyRow = rows[0];
    expect(within(emptyRow).getByText('Quiet Systems LLC')).toBeInTheDocument();
    expect(within(emptyRow).getByText('No billable activity')).toBeInTheDocument();
    expect(
      within(emptyRow).getByText('No approved time or usage is dated in this period.'),
    ).toBeInTheDocument();
    expect(within(emptyRow).getByText('Nothing to bill')).toBeInTheDocument();
    expect(within(emptyRow).queryByText('Calculated at generation')).toBeNull();

    // Select All checks only Active Corp (ready), skipping Quiet Systems LLC (no billable activity)
    const selectAll = document.getElementById('select-all') as HTMLInputElement;
    fireEvent.click(selectAll);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Generate invoices \(1\)/i })).toBeInTheDocument();
    });
    const emptyCheckbox = within(emptyRow).getByRole('checkbox') as HTMLInputElement;
    const readyCheckbox = within(rows[1]).getByRole('checkbox') as HTMLInputElement;
    expect(emptyCheckbox.checked).toBe(false);
    expect(readyCheckbox.checked).toBe(true);

    // Click Skip period on the flagged row -> confirmation dialog without raw IDs -> calls skipRecurringServicePeriod
    fireEvent.click(within(emptyRow).getByRole('button', { name: 'Skip period' }));

    const dialog = await screen.findByRole('dialog', { name: 'Skip service period' });
    expect(within(dialog).getByText('Quiet Systems LLC')).toBeInTheDocument();
    expect(within(dialog).getByText('T&M Engineering')).toBeInTheDocument();
    expect(
      within(dialog).getByText(/No invoice will be created for this period/i),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(/Only approved time assigned to this contract line within the 90-day lookback will bill on the next invoice; otherwise, restore the skipped period\./i),
    ).toBeInTheDocument();
    // Never show raw UUIDs in dialog
    expect(dialog.textContent).not.toContain('11111111-1111-4111-8111-111111111111');
    expect(dialog.textContent).not.toContain('line-empty');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip period' }));

    await waitFor(() => {
      expect(mocks.skipRecurringServicePeriod).toHaveBeenCalledWith(
        '11111111-1111-4111-8111-111111111111',
      );
    });
    expect(onRefreshNeeded).toHaveBeenCalled();
  });

  it('offers Skip period inline in the NO_BILLABLE_ACTIVITY preview failure panel and invokes skip on confirmation', async () => {
    mocks.previewGroupedInvoicesForSelectionInputs.mockResolvedValue({
      success: false,
      code: 'NO_BILLABLE_ACTIVITY',
      params: { periodStart: '2025-01-01', periodEnd: '2025-01-31' },
      error: 'Fallback text',
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);
    const table = await screen.findByTestId('automatic-invoices-table');
    const emptyRow = within(table).getAllByTestId('automatic-invoices-table-row')[0];

    // Manually select the empty row and click Preview Selected
    fireEvent.click(within(emptyRow).getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /Preview Selected/i }));

    const previewFailure = await screen.findByTestId('preview-failure-state');
    expect(previewFailure.textContent).toContain('2025-01-01 to 2025-01-31');
    expect(previewFailure.textContent?.toLowerCase()).not.toContain('arrears');

    fireEvent.click(within(previewFailure).getByRole('button', { name: 'Skip period' }));

    const skipDialog = await screen.findByRole('dialog', { name: 'Skip service period' });
    fireEvent.click(within(skipDialog).getByRole('button', { name: 'Skip period' }));

    await waitFor(() => {
      expect(mocks.skipRecurringServicePeriod).toHaveBeenCalledWith(
        '11111111-1111-4111-8111-111111111111',
      );
    });
  });

  it('offers Skip period inline when generation reports a NO_BILLABLE_ACTIVITY failure', async () => {
    const staleReadyRow = buildCandidate({
      clientId: 'client-stale',
      clientName: 'Stale Time Corp',
      lineId: 'line-stale',
      lineName: 'Hourly Consulting',
      recordId: '44444444-4444-4444-8444-444444444444',
      chargeType: 'Hourly',
      noBillableActivity: false,
    });
    mocks.getAvailableRecurringDueWork.mockResolvedValue({
      invoiceCandidates: [staleReadyRow],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });
    mocks.generateGroupedInvoicesAsRecurringBillingRun.mockResolvedValue({
      runId: 'run-1',
      selectionKey: 'sel-1',
      retryKey: 'retry-1',
      invoicesCreated: 0,
      nothingToBillCount: 1,
      failedCount: 1,
      failures: [
        {
          executionIdentityKey: staleReadyRow.members[0].executionIdentityKey,
          executionWindowKind: 'client_cadence_window',
          billingCycleId: staleReadyRow.members[0].billingCycleId,
          code: 'NO_BILLABLE_ACTIVITY',
          params: { periodStart: '2025-01-01', periodEnd: '2025-01-31' },
          errorMessage: 'No billable activity',
        },
      ],
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);
    const table = await screen.findByTestId('automatic-invoices-table');
    const row = within(table).getAllByTestId('automatic-invoices-table-row')[0];

    fireEvent.click(within(row).getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /Generate Invoices \(1\)/i }));

    const inlineSkipButton = await screen.findByRole('button', { name: 'Skip period' });
    fireEvent.click(inlineSkipButton);

    const skipDialog = await screen.findByRole('dialog', { name: 'Skip service period' });
    fireEvent.click(within(skipDialog).getByRole('button', { name: 'Skip period' }));

    await waitFor(() => {
      expect(mocks.skipRecurringServicePeriod).toHaveBeenCalledWith(
        '44444444-4444-4444-8444-444444444444',
      );
    });
  });

  it('submits only the ready row when both a ready row and a noBillableActivity row are manually selected', async () => {
    mocks.generateGroupedInvoicesAsRecurringBillingRun.mockResolvedValue({
      runId: 'run-mixed-1',
      selectionKey: 'sel-mixed-1',
      retryKey: 'retry-mixed-1',
      invoicesCreated: 1,
      nothingToBillCount: 0,
      failedCount: 0,
      failures: [],
    });

    const onGenerateSuccess = vi.fn();
    render(<AutomaticInvoices onGenerateSuccess={onGenerateSuccess} />);

    const table = await screen.findByTestId('automatic-invoices-table');
    const rows = within(table).getAllByTestId('automatic-invoices-table-row');
    expect(rows).toHaveLength(2);

    // Manually check BOTH the empty row and the ready row
    fireEvent.click(within(rows[0]).getByRole('checkbox'));
    fireEvent.click(within(rows[1]).getByRole('checkbox'));

    const generateButton = await screen.findByRole('button', { name: /Generate Invoices \(1\)/i });
    fireEvent.click(generateButton);

    await waitFor(() => {
      expect(mocks.generateGroupedInvoicesAsRecurringBillingRun).toHaveBeenCalledTimes(1);
    });

    // PO overage check ran only for the ready row, not the empty row
    expect(mocks.getPurchaseOrderOverageForSelectionInput).toHaveBeenCalledTimes(1);
    expect(mocks.getPurchaseOrderOverageForSelectionInput).toHaveBeenCalledWith(
      readyCandidate.members[0].selectorInput,
    );

    const submitted = mocks.generateGroupedInvoicesAsRecurringBillingRun.mock.calls[0][0];
    expect(submitted.groupedTargets).toHaveLength(1);
    expect(submitted.groupedTargets[0].selectorInputs).toEqual([
      readyCandidate.members[0].selectorInput,
    ]);
    expect(onGenerateSuccess).toHaveBeenCalledTimes(1);
  });

  it('skips every member in a multi-member grouped target when generation fails with NO_BILLABLE_ACTIVITY', async () => {
    const firstMemberCandidate = buildCandidate({
      clientId: 'client-grouped',
      clientName: 'Grouped Quiet Co',
      lineId: 'line-grouped-a',
      lineName: 'T&M Engineering',
      recordId: '55555555-5555-4555-8555-555555555551',
      chargeType: 'Hourly',
      noBillableActivity: false,
    });
    const secondMemberCandidate = buildCandidate({
      clientId: 'client-grouped',
      clientName: 'Grouped Quiet Co',
      lineId: 'line-grouped-b',
      lineName: 'On-Call Support',
      recordId: '55555555-5555-4555-8555-555555555552',
      chargeType: 'Hourly',
      noBillableActivity: false,
    });
    const multiMemberCandidate: IRecurringDueWorkInvoiceCandidate = {
      ...firstMemberCandidate,
      memberCount: 2,
      members: [
        firstMemberCandidate.members[0],
        secondMemberCandidate.members[0],
      ],
    };

    mocks.getAvailableRecurringDueWork.mockResolvedValue({
      invoiceCandidates: [multiMemberCandidate],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });
    mocks.generateGroupedInvoicesAsRecurringBillingRun.mockResolvedValue({
      runId: 'run-grouped-empty',
      selectionKey: 'sel-grouped-empty',
      retryKey: 'retry-grouped-empty',
      invoicesCreated: 0,
      nothingToBillCount: 1,
      failedCount: 1,
      failures: [
        {
          // Backend reports the grouped target's first selectorInput identityKey
          executionIdentityKey: firstMemberCandidate.members[0].executionIdentityKey,
          executionWindowKind: 'client_cadence_window',
          billingCycleId: firstMemberCandidate.members[0].billingCycleId,
          code: 'NO_BILLABLE_ACTIVITY',
          params: { periodStart: '2025-01-01', periodEnd: '2025-01-31' },
          errorMessage: 'No billable activity',
        },
      ],
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);
    const table = await screen.findByTestId('automatic-invoices-table');
    const row = within(table).getAllByTestId('automatic-invoices-table-row')[0];

    fireEvent.click(within(row).getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /Generate Invoices \(2\)/i }));

    const inlineSkipButton = await screen.findByRole('button', { name: 'Skip period' });
    fireEvent.click(inlineSkipButton);

    const skipDialog = await screen.findByRole('dialog', { name: 'Skip service period' });
    expect(within(skipDialog).getByText('T&M Engineering, On-Call Support')).toBeInTheDocument();
    fireEvent.click(within(skipDialog).getByRole('button', { name: 'Skip period' }));

    await waitFor(() => {
      expect(mocks.skipRecurringServicePeriod).toHaveBeenCalledTimes(2);
    });
    expect(mocks.skipRecurringServicePeriod).toHaveBeenNthCalledWith(
      1,
      '55555555-5555-4555-8555-555555555551',
    );
    expect(mocks.skipRecurringServicePeriod).toHaveBeenNthCalledWith(
      2,
      '55555555-5555-4555-8555-555555555552',
    );
  });

  it('retains both Fixed and unreported Usage members via Select All and Generate so the USAGE_RECORDS_MISSING acknowledgement flow triggers', async () => {
    const fixedMemberCandidate = buildCandidate({
      clientId: 'client-mixed-usage',
      clientName: 'Mixed Usage Co',
      lineId: 'line-mixed-fixed',
      lineName: 'Managed Fixed Plan',
      recordId: '66666666-6666-4666-8666-666666666661',
      chargeType: 'Fixed',
      amountCents: 75000,
      noBillableActivity: false,
    });
    const usageMemberCandidate = buildCandidate({
      clientId: 'client-mixed-usage',
      clientName: 'Mixed Usage Co',
      lineId: 'line-mixed-usage',
      lineName: 'Cloud Backup Usage',
      recordId: '66666666-6666-4666-8666-666666666662',
      chargeType: 'Usage',
      noBillableActivity: false,
    });
    const mixedCandidate: IRecurringDueWorkInvoiceCandidate = {
      ...fixedMemberCandidate,
      memberCount: 2,
      noBillableActivity: false,
      members: [
        fixedMemberCandidate.members[0],
        usageMemberCandidate.members[0],
      ],
    };

    mocks.getAvailableRecurringDueWork.mockResolvedValue({
      invoiceCandidates: [mixedCandidate],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });
    mocks.generateGroupedInvoicesAsRecurringBillingRun
      .mockResolvedValueOnce({
        runId: 'run-mixed-ack-1',
        selectionKey: 'sel-mixed-ack-1',
        retryKey: 'retry-mixed-ack-1',
        invoicesCreated: 0,
        nothingToBillCount: 0,
        failedCount: 1,
        failures: [
          {
            executionIdentityKey: fixedMemberCandidate.members[0].executionIdentityKey,
            executionWindowKind: 'client_cadence_window',
            billingCycleId: fixedMemberCandidate.members[0].billingCycleId,
            code: 'USAGE_RECORDS_MISSING',
            params: {
              services: 'Cloud Backup Usage',
              serviceIds: 'svc-cloud-backup',
              periodStart: '2025-01-01',
              periodEnd: '2025-01-31',
              acknowledgeRequired: 'true',
            },
            errorMessage: 'Unreported usage requires acknowledgement',
          },
        ],
      })
      .mockResolvedValueOnce({
        runId: 'run-mixed-ack-2',
        selectionKey: 'sel-mixed-ack-2',
        retryKey: 'retry-mixed-ack-2',
        invoicesCreated: 1,
        nothingToBillCount: 0,
        failedCount: 0,
        failures: [],
      });

    const onGenerateSuccess = vi.fn();
    render(<AutomaticInvoices onGenerateSuccess={onGenerateSuccess} />);

    const table = await screen.findByTestId('automatic-invoices-table');
    expect(within(table).getAllByTestId('automatic-invoices-table-row')).toHaveLength(1);

    // Select All selects the mixed parent candidate (2 members: Fixed + Usage)
    const selectAll = document.getElementById('select-all') as HTMLInputElement;
    fireEvent.click(selectAll);

    const generateButton = await screen.findByRole('button', { name: /Generate Invoices \(2\)/i });
    fireEvent.click(generateButton);

    // First submission includes BOTH selector inputs (Fixed + unreported Usage)
    await waitFor(() => {
      expect(mocks.generateGroupedInvoicesAsRecurringBillingRun).toHaveBeenCalledTimes(1);
    });
    const firstSubmission = mocks.generateGroupedInvoicesAsRecurringBillingRun.mock.calls[0][0];
    expect(firstSubmission.groupedTargets).toHaveLength(1);
    expect(firstSubmission.groupedTargets[0].selectorInputs).toEqual([
      fixedMemberCandidate.members[0].selectorInput,
      usageMemberCandidate.members[0].selectorInput,
    ]);
    expect(firstSubmission.acknowledgeUnreportedUsage).toBeUndefined();

    // Omission acknowledgement dialog opens showing the unreported usage service
    const ackDialog = await screen.findByTestId('unreported-usage-omission-confirm');
    expect(within(ackDialog).getByTestId('unreported-usage-omission-list').textContent).toContain(
      'Cloud Backup Usage',
    );

    // Confirming retries with both selector inputs AND acknowledgeUnreportedUsage: true
    fireEvent.click(within(ackDialog).getByRole('button', { name: /Generate without unreported usage/i }));

    await waitFor(() => {
      expect(mocks.generateGroupedInvoicesAsRecurringBillingRun).toHaveBeenCalledTimes(2);
    });
    const retrySubmission = mocks.generateGroupedInvoicesAsRecurringBillingRun.mock.calls[1][0];
    expect(retrySubmission.acknowledgeUnreportedUsage).toBe(true);
    expect(retrySubmission.groupedTargets[0].selectorInputs).toEqual([
      fixedMemberCandidate.members[0].selectorInput,
      usageMemberCandidate.members[0].selectorInput,
    ]);
    expect(onGenerateSuccess).toHaveBeenCalledTimes(1);
  });

  it('renders a clear permission refusal inside SkipServicePeriodDialog and keeps the period unskipped when the caller lacks manage_future permission', async () => {
    const onRefreshNeeded = vi.fn();
    mocks.skipRecurringServicePeriod.mockResolvedValueOnce({
      permissionError: 'Permission denied: Cannot manage recurring service periods',
    });

    render(
      <AutomaticInvoices
        onGenerateSuccess={vi.fn()}
        onRefreshNeeded={onRefreshNeeded}
      />,
    );

    const table = await screen.findByTestId('automatic-invoices-table');
    const emptyRow = within(table).getAllByTestId('automatic-invoices-table-row')[0];

    fireEvent.click(within(emptyRow).getByRole('button', { name: 'Skip period' }));

    const dialog = await screen.findByRole('dialog', { name: 'Skip service period' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip period' }));

    await waitFor(() => {
      expect(mocks.skipRecurringServicePeriod).toHaveBeenCalledWith(
        '11111111-1111-4111-8111-111111111111',
      );
    });
    expect(await within(dialog).findByTestId('skip-period-error')).toHaveTextContent(
      'Permission denied: Cannot manage recurring service periods',
    );
    expect(onRefreshNeeded).not.toHaveBeenCalled();
    expect(within(table).getByText('Quiet Systems LLC')).toBeInTheDocument();
  });
});
