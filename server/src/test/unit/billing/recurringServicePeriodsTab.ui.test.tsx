/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { buildRecurringServicePeriodRecord } from '../../test-utils/recurringTimingFixtures';

(globalThis as unknown as { React?: typeof React }).React = React;

const mocks = vi.hoisted(() => ({
  getRecurringServicePeriodManagementView: vi.fn(),
  listRecurringServicePeriodScheduleSummaries: vi.fn(),
  previewRecurringServicePeriodRegeneration: vi.fn(),
  repairMissingRecurringServicePeriods: vi.fn(),
  skipRecurringServicePeriod: vi.fn(),
  restoreRecurringServicePeriod: vi.fn(),
}));

vi.mock('@alga-psa/billing/actions/recurringServicePeriodActions', () => ({
  getRecurringServicePeriodManagementView: mocks.getRecurringServicePeriodManagementView,
  listRecurringServicePeriodScheduleSummaries: mocks.listRecurringServicePeriodScheduleSummaries,
  previewRecurringServicePeriodRegeneration: mocks.previewRecurringServicePeriodRegeneration,
  repairMissingRecurringServicePeriods: mocks.repairMissingRecurringServicePeriods,
  skipRecurringServicePeriod: mocks.skipRecurringServicePeriod,
  restoreRecurringServicePeriod: mocks.restoreRecurringServicePeriod,
}));

// TagContext consumers in the rendered tree fire refetchTags; the real action
// rejects without a DB and the unhandled rejection fails the suite run.
vi.mock('@alga-psa/tags/actions', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAllTags: vi.fn().mockResolvedValue([]),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: string | Record<string, unknown>) => {
      if (typeof options === 'string') {
        return options;
      }
      const template = (options?.defaultValue as string | undefined) ?? key;
      return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
        const value = options?.[name];
        return value === undefined || value === null ? match : String(value);
      });
    },
  }),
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
}));

const { default: RecurringServicePeriodsTab } = await import(
  '../../../../../packages/billing/src/components/billing-dashboard/RecurringServicePeriodsTab'
);

describe('RecurringServicePeriodsTab UI', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    const generatedRecord = buildRecurringServicePeriodRecord({
      recordId: 'rsp-generated',
      scheduleKey: 'schedule:tenant-1:line-1:contract:arrears',
      lifecycleState: 'generated',
      servicePeriod: {
        start: '2026-04-01',
        end: '2026-05-01',
        semantics: 'half_open',
      },
      invoiceWindow: {
        start: '2026-05-01',
        end: '2026-06-01',
        semantics: 'half_open',
      },
    });

    const editedRecord = buildRecurringServicePeriodRecord({
      recordId: 'rsp-edited',
      scheduleKey: generatedRecord.scheduleKey,
      lifecycleState: 'edited',
      provenance: {
        kind: 'user_edited',
        reasonCode: 'boundary_adjustment',
        sourceRuleVersion: 'line-1:v2',
        sourceRunKey: 'edit-1',
        supersedesRecordId: 'rsp-generated',
      },
      servicePeriod: {
        start: '2026-05-01',
        end: '2026-06-03',
        semantics: 'half_open',
      },
      invoiceWindow: {
        start: '2026-06-03',
        end: '2026-07-03',
        semantics: 'half_open',
      },
    });

    const billedRecord = buildRecurringServicePeriodRecord({
      recordId: 'rsp-billed',
      scheduleKey: generatedRecord.scheduleKey,
      lifecycleState: 'billed',
      invoiceLinkage: {
        invoiceId: 'invoice-1',
        invoiceChargeId: 'charge-1',
        invoiceChargeDetailId: 'detail-1',
        linkedAt: '2026-03-18T20:00:00.000Z',
      },
      servicePeriod: {
        start: '2026-03-01',
        end: '2026-04-01',
        semantics: 'half_open',
      },
      invoiceWindow: {
        start: '2026-04-01',
        end: '2026-05-01',
        semantics: 'half_open',
      },
    });

    mocks.getRecurringServicePeriodManagementView.mockResolvedValue({
      scheduleKey: generatedRecord.scheduleKey,
      obligationId: 'line-1',
      cadenceOwner: 'contract',
      duePosition: 'arrears',
      chargeFamily: 'fixed',
      clientId: 'client-1',
      clientName: 'Zenith Health',
      contractId: 'contract-1',
      contractName: 'Zenith Annual Support',
      contractLineId: 'line-1',
      contractLineName: 'Managed Services',
      status: 'ready',
      summary: {
        totalRows: 3,
        exceptionRows: 1,
        generatedRows: 1,
        editedRows: 1,
        skippedRows: 0,
        lockedRows: 0,
        billedRows: 1,
        supersededRows: 0,
        archivedRows: 0,
      },
      rows: [
        {
          record: billedRecord,
          displayState: {
            lifecycleState: 'billed',
            label: 'Billed',
            tone: 'success',
            detail: 'Linked to invoice detail detail-1.',
            reasonLabel: 'Generated from source cadence',
          },
          governance: [],
          clientId: 'client-1',
          clientName: 'Zenith Health',
          contractId: 'contract-1',
          contractName: 'Zenith Annual Support',
          contractLineId: 'line-1',
          contractLineName: 'Managed Services',
        },
        {
          record: generatedRecord,
          displayState: {
            lifecycleState: 'generated',
            label: 'Generated',
            tone: 'neutral',
            detail: 'Matches the current cadence rules and is awaiting billing or review.',
            reasonLabel: 'Generated from source cadence',
          },
          governance: [],
          clientId: 'client-1',
          clientName: 'Zenith Health',
          contractId: 'contract-1',
          contractName: 'Zenith Annual Support',
          contractLineId: 'line-1',
          contractLineName: 'Managed Services',
        },
        {
          record: editedRecord,
          displayState: {
            lifecycleState: 'edited',
            label: 'Edited',
            tone: 'accent',
            detail: 'A later revision changed the generated schedule and remains active.',
            reasonLabel: 'Boundary adjusted',
          },
          governance: [],
          clientId: 'client-1',
          clientName: 'Zenith Health',
          contractId: 'contract-1',
          contractName: 'Zenith Annual Support',
          contractLineId: 'line-1',
          contractLineName: 'Managed Services',
        },
      ],
    });
    mocks.previewRecurringServicePeriodRegeneration.mockResolvedValue({
      activeRecords: [],
      preservedRecords: [],
      regeneratedRecords: [],
      supersededRecords: [],
      newRecords: [],
      conflicts: [],
    });
    mocks.listRecurringServicePeriodScheduleSummaries.mockResolvedValue([]);
    mocks.repairMissingRecurringServicePeriods.mockResolvedValue({
      scheduleKey: generatedRecord.scheduleKey,
      repairedAt: '2026-03-18T20:10:00.000Z',
      historicalBoundaryEnd: null,
      skippedHistoricalCandidates: 0,
      backfilledRows: 2,
      realignedRows: 0,
      supersededRows: 0,
      activeRows: 2,
    });
  });

  // RTL's auto-cleanup registers only in the first test file that imports it
  // per fork (it is externalized, so its module state is process-wide). When
  // another file runs first, renders leak across tests here and getByTestId
  // finds duplicate tables. Clean up explicitly, like the sibling ui tests.
  afterEach(() => {
    cleanup();
  });

  it('T065: billing dashboard keeps the service-period management surface wired for recurring troubleshooting and repair', async () => {
    const { billingTabDefinitions } = await import(
      '../../../../../packages/billing/src/components/billing-dashboard/billingTabsConfig'
    );

    expect(billingTabDefinitions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: 'service-periods',
          href: '/msp/billing?tab=service-periods',
          label: 'Service periods',
        }),
      ]),
    );
  });

  it('T080: service-period management surface can show future generated rows, edited rows, and billed rows for one recurring obligation', async () => {
    render(
      <RecurringServicePeriodsTab
        initialScheduleKey="schedule:tenant-1:line-1:contract:arrears"
      />,
    );

    await waitFor(() => {
      expect(mocks.getRecurringServicePeriodManagementView).toHaveBeenCalledWith(
        'schedule:tenant-1:line-1:contract:arrears',
      );
    });

    const table = screen.getByTestId('recurring-service-periods-table');

    expect(screen.getByText('Zenith Annual Support / Managed Services')).toBeInTheDocument();
    expect(within(table).getByText('Generated')).toBeInTheDocument();
    expect(within(table).getByText('Edited')).toBeInTheDocument();
    expect(within(table).getByText('Billed')).toBeInTheDocument();
    expect(within(table).getAllByText('2026-04-01 to 2026-05-01')).toHaveLength(2);
    expect(within(table).getByText('2026-05-01 to 2026-06-03')).toBeInTheDocument();
    expect(within(table).getByText('2026-03-01 to 2026-04-01')).toBeInTheDocument();
    expect(within(table).getByText('Boundary adjusted')).toBeInTheDocument();
    expect(within(table).getByText('Linked to invoice detail detail-1.')).toBeInTheDocument();
  });

  it('T305: zero-row schedules render a repair flow, re-materialize rows, and then show the schedule table', async () => {
    const repairedRecord = buildRecurringServicePeriodRecord({
      recordId: 'rsp-repaired',
      scheduleKey: 'schedule:tenant-1:line-1:client:advance',
      sourceObligation: {
        tenant: 'tenant-1',
        obligationId: 'line-1',
        chargeFamily: 'fixed',
      },
      cadenceOwner: 'client',
      duePosition: 'advance',
      servicePeriod: {
        start: '2026-04-01',
        end: '2026-05-01',
        semantics: 'half_open',
      },
      invoiceWindow: {
        start: '2026-04-01',
        end: '2026-05-01',
        semantics: 'half_open',
      },
    });

    mocks.getRecurringServicePeriodManagementView
      .mockResolvedValueOnce({
        scheduleKey: repairedRecord.scheduleKey,
        obligationId: 'line-1',
        cadenceOwner: 'client',
        duePosition: 'advance',
        chargeFamily: 'fixed',
        clientId: 'client-1',
        clientName: 'Zenith Health',
        contractId: 'contract-1',
        contractName: 'Zenith Annual Support',
        contractLineId: 'line-1',
        contractLineName: 'Managed Services',
        status: 'repair_required',
        summary: {
          totalRows: 0,
          exceptionRows: 0,
          generatedRows: 0,
          editedRows: 0,
          skippedRows: 0,
          lockedRows: 0,
          billedRows: 0,
          supersededRows: 0,
          archivedRows: 0,
        },
        rows: [],
      })
      .mockResolvedValueOnce({
        scheduleKey: repairedRecord.scheduleKey,
        obligationId: 'line-1',
        cadenceOwner: 'client',
        duePosition: 'advance',
        chargeFamily: 'fixed',
        clientId: 'client-1',
        clientName: 'Zenith Health',
        contractId: 'contract-1',
        contractName: 'Zenith Annual Support',
        contractLineId: 'line-1',
        contractLineName: 'Managed Services',
        status: 'ready',
        summary: {
          totalRows: 1,
          exceptionRows: 0,
          generatedRows: 1,
          editedRows: 0,
          skippedRows: 0,
          lockedRows: 0,
          billedRows: 0,
          supersededRows: 0,
          archivedRows: 0,
        },
        rows: [
          {
            record: repairedRecord,
            displayState: {
              lifecycleState: 'generated',
              label: 'Generated',
              tone: 'neutral',
              detail: 'Matches the current cadence rules and is awaiting billing or review.',
              reasonLabel: 'Generated from source cadence',
            },
            governance: [],
            clientId: 'client-1',
            clientName: 'Zenith Health',
            contractId: 'contract-1',
            contractName: 'Zenith Annual Support',
            contractLineId: 'line-1',
            contractLineName: 'Managed Services',
          },
        ],
      });

    render(
      <RecurringServicePeriodsTab
        initialScheduleKey="schedule:tenant-1:line-1:client:advance"
      />,
    );

    const repairState = await screen.findByTestId('recurring-service-period-repair-state');
    expect(within(repairState).getByText('Missing persisted service periods')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Repair missing service periods' }));

    await waitFor(() => {
      expect(mocks.repairMissingRecurringServicePeriods).toHaveBeenCalledWith(
        'schedule:tenant-1:line-1:client:advance',
      );
    });

    await waitFor(() => {
      expect(mocks.getRecurringServicePeriodManagementView).toHaveBeenCalledTimes(2);
    });

    expect(await screen.findByTestId('repair-result')).toHaveTextContent(
      'Backfilled 2 rows, realigned 0, skipped 0 historical candidates, and left 2 active rows on this schedule.',
    );

    const table = await screen.findByTestId('recurring-service-periods-table');
    expect(within(table).getByText('Generated')).toBeInTheDocument();
    expect(within(table).getAllByText('2026-04-01 to 2026-05-01')).toHaveLength(2);
  });

  it('F015: renders working Skip (via confirmation dialog) and Restore buttons for ended hourly/usage rows, hides Skip for fixed or un-ended rows, surfaces refusal errors, and hides interactive buttons when canManageFuture is false', async () => {
    const endedHourlyRecord = buildRecurringServicePeriodRecord({
      recordId: 'rsp-skip-me',
      scheduleKey: 'schedule:tenant-1:line-1:contract:arrears',
      sourceObligation: {
        tenant: 'tenant-1',
        obligationId: 'line-1',
        chargeFamily: 'hourly',
      },
      lifecycleState: 'generated',
      servicePeriod: {
        start: '2026-03-01',
        end: '2026-04-01',
        semantics: 'half_open',
      },
      activityWindow: {
        start: '2026-03-01',
        end: '2026-04-01',
        semantics: 'half_open',
      },
      invoiceWindow: {
        start: '2026-04-01',
        end: '2026-05-01',
        semantics: 'half_open',
      },
    });
    const unendedHourlyRecord = buildRecurringServicePeriodRecord({
      recordId: 'rsp-not-ended',
      scheduleKey: 'schedule:tenant-1:line-1:contract:arrears',
      sourceObligation: {
        tenant: 'tenant-1',
        obligationId: 'line-1',
        chargeFamily: 'hourly',
      },
      lifecycleState: 'generated',
      servicePeriod: {
        start: '2026-04-01',
        end: '2026-05-01',
        semantics: 'half_open',
      },
      activityWindow: {
        start: '2026-04-01',
        end: '2026-05-01',
        semantics: 'half_open',
      },
      invoiceWindow: {
        start: '2026-05-01',
        end: '2026-06-01',
        semantics: 'half_open',
      },
    });
    const skippedRecord = buildRecurringServicePeriodRecord({
      recordId: 'rsp-restore-me',
      scheduleKey: 'schedule:tenant-1:line-1:contract:arrears',
      sourceObligation: {
        tenant: 'tenant-1',
        obligationId: 'line-1',
        chargeFamily: 'hourly',
      },
      lifecycleState: 'skipped',
      servicePeriod: {
        start: '2026-02-01',
        end: '2026-03-01',
        semantics: 'half_open',
      },
      activityWindow: {
        start: '2026-02-01',
        end: '2026-03-01',
        semantics: 'half_open',
      },
      invoiceWindow: {
        start: '2026-03-01',
        end: '2026-04-01',
        semantics: 'half_open',
      },
      provenance: {
        kind: 'user_edited',
        reasonCode: 'skip',
        sourceRuleVersion: 'line-1:v1',
        sourceRunKey: 'skip-1',
        supersedesRecordId: 'rsp-prev',
      },
    });
    const skipGov = [
      {
        action: 'skip' as const,
        permissionKey: 'billing.recurring_service_periods.manage_future' as const,
        auditEvent: 'recurring_service_period.skipped' as const,
        auditRequired: true,
        allowed: true,
        reason: 'Allowed',
      },
    ];

    mocks.skipRecurringServicePeriod
      .mockResolvedValueOnce({
        actionError: 'This service period has unapproved billable time and cannot be skipped.',
      })
      .mockResolvedValueOnce({
        supersededRecord: { ...endedHourlyRecord, lifecycleState: 'superseded' },
        skippedRecord: { ...endedHourlyRecord, recordId: 'rsp-skip-me-r2', lifecycleState: 'skipped' },
      });
    mocks.restoreRecurringServicePeriod.mockResolvedValue({
      supersededRecord: { ...skippedRecord, lifecycleState: 'superseded' },
      restoredRecord: { ...skippedRecord, recordId: 'rsp-restore-me-r2', lifecycleState: 'edited' },
    });

    mocks.getRecurringServicePeriodManagementView.mockResolvedValue({
      scheduleKey: endedHourlyRecord.scheduleKey,
      obligationId: 'line-1',
      cadenceOwner: 'contract',
      duePosition: 'arrears',
      chargeFamily: 'hourly',
      clientId: 'client-1',
      clientName: 'Zenith Health',
      contractId: 'contract-1',
      contractName: 'Zenith Support',
      contractLineId: 'line-1',
      contractLineName: 'T&M Support',
      status: 'ready',
      canManageFuture: true,
      tenantToday: '2026-04-15',
      summary: {
        totalRows: 3,
        exceptionRows: 1,
        generatedRows: 2,
        editedRows: 0,
        skippedRows: 1,
        lockedRows: 0,
        billedRows: 0,
        supersededRows: 0,
        archivedRows: 0,
      },
      rows: [
        {
          record: endedHourlyRecord,
          displayState: {
            lifecycleState: 'generated',
            label: 'Generated',
            tone: 'neutral',
            detail: 'Awaiting billing.',
            reasonLabel: 'Generated from source cadence',
          },
          governance: skipGov,
          clientId: 'client-1',
          clientName: 'Zenith Health',
          contractId: 'contract-1',
          contractName: 'Zenith Support',
          contractLineId: 'line-1',
          contractLineName: 'T&M Support',
        },
        {
          record: unendedHourlyRecord,
          displayState: {
            lifecycleState: 'generated',
            label: 'Generated',
            tone: 'neutral',
            detail: 'Not ended yet.',
            reasonLabel: 'Generated from source cadence',
          },
          governance: skipGov,
          clientId: 'client-1',
          clientName: 'Zenith Health',
          contractId: 'contract-1',
          contractName: 'Zenith Support',
          contractLineId: 'line-1',
          contractLineName: 'T&M Support',
        },
        {
          record: skippedRecord,
          displayState: {
            lifecycleState: 'skipped',
            label: 'Skipped',
            tone: 'warning',
            detail: 'Skipped.',
            reasonLabel: 'Skipped by billing staff',
          },
          governance: skipGov,
          clientId: 'client-1',
          clientName: 'Zenith Health',
          contractId: 'contract-1',
          contractName: 'Zenith Support',
          contractLineId: 'line-1',
          contractLineName: 'T&M Support',
        },
      ],
    });

    render(<RecurringServicePeriodsTab initialScheduleKey={endedHourlyRecord.scheduleKey} />);
    const table = await screen.findByTestId('recurring-service-periods-table');

    // Only the ended hourly row gets a Skip button (un-ended 2026-04-01..2026-05-01 is hidden for 4b).
    const skipButtons = within(table).getAllByRole('button', { name: 'Skip' });
    expect(skipButtons).toHaveLength(1);
    expect(skipButtons[0]).toHaveAttribute('id', 'skip-service-period-rsp-skip-me');

    // Clicking Skip opens the confirmation dialog and does NOT call skipRecurringServicePeriod yet.
    fireEvent.click(skipButtons[0]);
    expect(mocks.skipRecurringServicePeriod).not.toHaveBeenCalled();

    const dialog = await screen.findByRole('dialog', { name: 'Skip service period' });
    expect(within(dialog).getByText('Zenith Health')).toBeInTheDocument();
    expect(within(dialog).getByText('T&M Support')).toBeInTheDocument();
    expect(within(dialog).getByText('2026-03-01 to 2026-04-01')).toBeInTheDocument();
    expect(
      within(dialog).getByText(/Only approved time assigned to this contract line within the 90-day lookback/i),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(/restore the skipped period/i),
    ).toBeInTheDocument();

    // First confirm triggers a server refusal error surfaced inside the dialog.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip period' }));
    await waitFor(() => {
      expect(mocks.skipRecurringServicePeriod).toHaveBeenCalledWith('rsp-skip-me');
    });
    expect(await within(dialog).findByTestId('skip-period-error')).toHaveTextContent(
      'This service period has unapproved billable time and cannot be skipped.',
    );

    // Second confirm succeeds and closes the dialog.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip period' }));
    await waitFor(() => {
      expect(mocks.skipRecurringServicePeriod).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Skip service period' })).toBeNull();
    });

    // Restore stays available on skipped rows.
    fireEvent.click(within(table).getByRole('button', { name: 'Restore' }));
    await waitFor(() => {
      expect(mocks.restoreRecurringServicePeriod).toHaveBeenCalledWith('rsp-restore-me');
    });

    // 4a: Fixed-fee ended rows must NOT render a Skip button even when canManageFuture is true.
    cleanup();
    const endedFixedRecord = buildRecurringServicePeriodRecord({
      recordId: 'rsp-fixed-ended',
      scheduleKey: 'schedule:tenant-1:line-fixed:contract:arrears',
      sourceObligation: {
        tenant: 'tenant-1',
        obligationId: 'line-fixed',
        chargeFamily: 'fixed',
      },
      lifecycleState: 'generated',
      servicePeriod: {
        start: '2026-03-01',
        end: '2026-04-01',
        semantics: 'half_open',
      },
      activityWindow: {
        start: '2026-03-01',
        end: '2026-04-01',
        semantics: 'half_open',
      },
      invoiceWindow: {
        start: '2026-04-01',
        end: '2026-05-01',
        semantics: 'half_open',
      },
    });
    mocks.getRecurringServicePeriodManagementView.mockResolvedValueOnce({
      scheduleKey: endedFixedRecord.scheduleKey,
      obligationId: 'line-fixed',
      cadenceOwner: 'contract',
      duePosition: 'arrears',
      chargeFamily: 'fixed',
      clientId: 'client-1',
      clientName: 'Zenith Health',
      contractId: 'contract-1',
      contractName: 'Zenith Retainer',
      contractLineId: 'line-fixed',
      contractLineName: 'Monthly Retainer',
      status: 'ready',
      canManageFuture: true,
      tenantToday: '2026-04-15',
      summary: {
        totalRows: 1,
        exceptionRows: 0,
        generatedRows: 1,
        editedRows: 0,
        skippedRows: 0,
        lockedRows: 0,
        billedRows: 0,
        supersededRows: 0,
        archivedRows: 0,
      },
      rows: [
        {
          record: endedFixedRecord,
          displayState: {
            lifecycleState: 'generated',
            label: 'Generated',
            tone: 'neutral',
            detail: 'Awaiting billing.',
            reasonLabel: 'Generated from source cadence',
          },
          governance: skipGov,
          clientId: 'client-1',
          clientName: 'Zenith Health',
          contractId: 'contract-1',
          contractName: 'Zenith Retainer',
          contractLineId: 'line-fixed',
          contractLineName: 'Monthly Retainer',
        },
      ],
    });

    render(<RecurringServicePeriodsTab initialScheduleKey={endedFixedRecord.scheduleKey} />);
    const fixedTable = await screen.findByTestId('recurring-service-periods-table');
    expect(within(fixedTable).queryByRole('button', { name: 'Skip' })).toBeNull();

    // When canManageFuture is false, neither Skip nor Restore buttons render.
    cleanup();
    mocks.getRecurringServicePeriodManagementView.mockResolvedValueOnce({
      scheduleKey: endedHourlyRecord.scheduleKey,
      obligationId: 'line-1',
      cadenceOwner: 'contract',
      duePosition: 'arrears',
      chargeFamily: 'hourly',
      clientId: 'client-1',
      clientName: 'Zenith Health',
      contractId: 'contract-1',
      contractName: 'Zenith Support',
      contractLineId: 'line-1',
      contractLineName: 'T&M Support',
      status: 'ready',
      canManageFuture: false,
      tenantToday: '2026-04-15',
      summary: {
        totalRows: 2,
        exceptionRows: 1,
        generatedRows: 1,
        editedRows: 0,
        skippedRows: 1,
        lockedRows: 0,
        billedRows: 0,
        supersededRows: 0,
        archivedRows: 0,
      },
      rows: [
        {
          record: endedHourlyRecord,
          displayState: {
            lifecycleState: 'generated',
            label: 'Generated',
            tone: 'neutral',
            detail: 'Awaiting billing.',
            reasonLabel: 'Generated from source cadence',
          },
          governance: skipGov,
          clientId: 'client-1',
          clientName: 'Zenith Health',
          contractId: 'contract-1',
          contractName: 'Zenith Support',
          contractLineId: 'line-1',
          contractLineName: 'T&M Support',
        },
      ],
    });

    render(<RecurringServicePeriodsTab initialScheduleKey={endedHourlyRecord.scheduleKey} />);
    const readOnlyTable = await screen.findByTestId('recurring-service-periods-table');
    expect(within(readOnlyTable).queryByRole('button', { name: 'Skip' })).toBeNull();
    expect(within(readOnlyTable).queryByRole('button', { name: 'Restore' })).toBeNull();
  });
});
