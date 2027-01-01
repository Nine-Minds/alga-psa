/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { commercialTimeEntryRowFilter } from '../../../../test-utils/commercialTimeEntryMock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  buildServicePeriodRecurringDueWorkRow,
} from '@alga-psa/shared/billingClients/recurringDueWork';
import { buildRecurringServicePeriodRecord } from '../../test-utils/recurringTimingFixtures';
import * as billingAndTaxActions from '@alga-psa/billing/actions/billingAndTax';
import * as billingCycleActions from '@alga-psa/billing/actions/billingCycleActions';
import * as invoiceGenerationActions from '@alga-psa/billing/actions/invoiceGeneration';
import * as recurringBillingRunActions from '@alga-psa/billing/actions/recurringBillingRunActions';
import * as recurringServicePeriodActions from '@alga-psa/billing/actions/recurringServicePeriodActions';
import type { IRecurringDueWorkInvoiceCandidate } from '@alga-psa/types';

const profileMocks = vi.hoisted(() => ({ load: vi.fn(async () => [] as any[]) }));
vi.mock('@alga-psa/billing/actions/billingProfileActions', () => ({
  getClientBillingProfilesForBilling: profileMocks.load,
}));

type Row = Record<string, any>;

function normalizeTableName(tableName: string): string {
  return tableName.split(/\s+as\s+/i)[0].trim();
}

function normalizeColumn(column: unknown): string {
  return String(column)
    .replace(/^LOWER\(/i, '')
    .replace(/^DATE\(/i, '')
    .replace(/\)$/g, '')
    .replace(/^.*\./, '')
    .replace(/\s+as\s+.*$/i, '')
    .trim();
}

function compareValues(left: any, right: any) {
  if (left == null && right == null) {
    return 0;
  }
  if (left == null) {
    return -1;
  }
  if (right == null) {
    return 1;
  }
  return String(left).localeCompare(String(right));
}

function applyOperator(rowValue: any, operator: string, expected: any) {
  switch (operator) {
    case '=':
      return rowValue === expected;
    case '>=':
      return String(rowValue) >= String(expected);
    case '<=':
      return String(rowValue) <= String(expected);
    case '>':
      return String(rowValue) > String(expected);
    case '<':
      return String(rowValue) < String(expected);
    default:
      throw new Error(`Unsupported operator ${operator}`);
  }
}

function createQueryBuilder(rows: Row[]) {
  let resultRows = [...rows];

  const builder: any = {
    join: vi.fn(() => builder),
    leftJoin: vi.fn(() => builder),
    select: vi.fn(() => builder),
    where: vi.fn((columnOrCriteria: string | Record<string, any>, operatorOrValue?: any, maybeValue?: any) => {
      if (typeof columnOrCriteria === 'object') {
        resultRows = resultRows.filter((row) =>
          Object.entries(columnOrCriteria).every(([column, expected]) =>
            row[normalizeColumn(column)] === expected,
          ),
        );
        return builder;
      }

      const column = normalizeColumn(columnOrCriteria);
      const operator = maybeValue === undefined ? '=' : operatorOrValue;
      const expected = maybeValue === undefined ? operatorOrValue : maybeValue;
      resultRows = resultRows.filter((row) => applyOperator(row[column], operator, expected));
      return builder;
    }),
    whereIn: vi.fn((column: string, values: any[]) => {
      const normalized = normalizeColumn(column);
      resultRows = resultRows.filter((row) => values.includes(row[normalized]));
      return builder;
    }),
    whereNotIn: vi.fn((column: string, values: any[]) => {
      const normalized = normalizeColumn(column);
      resultRows = resultRows.filter((row) => !values.includes(row[normalized]));
      return builder;
    }),
    whereNull: vi.fn((column: string) => {
      const normalized = normalizeColumn(column);
      resultRows = resultRows.filter((row) => row[normalized] == null);
      return builder;
    }),
    whereNotNull: vi.fn((column: string) => {
      const normalized = normalizeColumn(column);
      resultRows = resultRows.filter((row) => row[normalized] != null);
      return builder;
    }),
    whereRaw: vi.fn((sql: string, args: any[] = []) => {
      const loweredLikeMatch = sql.match(/LOWER\((.+)\)\s+LIKE\s+\?/i);
      if (loweredLikeMatch) {
        const column = normalizeColumn(loweredLikeMatch[1] ?? '');
        const needle = String(args[0] ?? '').toLowerCase().replaceAll('%', '');
        resultRows = resultRows.filter((row) =>
          String(row[column] ?? '').toLowerCase().includes(needle),
        );
        return builder;
      }

      const dateCompareMatch = sql.match(/DATE\((.+)\)\s*(>=|<=)\s+\?/i);
      if (dateCompareMatch) {
        const column = normalizeColumn(dateCompareMatch[1] ?? '');
        const operator = dateCompareMatch[2] ?? '=';
        const expected = String(args[0] ?? '');
        resultRows = resultRows.filter((row) =>
          applyOperator(String(row[column] ?? '').slice(0, 10), operator, expected),
        );
        return builder;
      }

      const commercialOnly = commercialTimeEntryRowFilter(sql);
      if (commercialOnly) {
        resultRows = resultRows.filter(commercialOnly);
        return builder;
      }

      throw new Error(`Unsupported whereRaw expression: ${sql}`);
    }),
    orderBy: vi.fn((column: string, direction: 'asc' | 'desc' = 'asc') => {
      const normalized = normalizeColumn(column);
      resultRows = [...resultRows].sort((left, right) => {
        const comparison = compareValues(left[normalized], right[normalized]);
        return direction === 'desc' ? -comparison : comparison;
      });
      return builder;
    }),
    limit: vi.fn((count: number) => {
      resultRows = resultRows.slice(0, count);
      return builder;
    }),
    offset: vi.fn((count: number) => {
      resultRows = resultRows.slice(count);
      return builder;
    }),
    count: vi.fn(() => {
      resultRows = [{ count: resultRows.length }];
      return builder;
    }),
    first: vi.fn(async () => resultRows[0]),
    then: (resolve: (value: Row[]) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(resultRows).then(resolve, reject),
  };

  return builder;
}

const dbMocks = vi.hoisted(() => {
  const rowsByTable: Record<string, Row[]> = {};
  const missingTables = new Set<string>();

  const trx = vi.fn((tableName: string) => {
    const normalizedTableName = normalizeTableName(tableName);
    if (missingTables.has(normalizedTableName)) {
      throw new Error(`relation "${normalizedTableName}" does not exist`);
    }

    const rows = rowsByTable[normalizedTableName] ?? [];
    // These rows stand for periods joined to their contract line, which is active unless a test says otherwise.
    return createQueryBuilder(normalizedTableName === 'recurring_service_periods'
      ? rows.map((row) => ({ is_active: true, ...row }))
      : rows);
  }) as any;
  trx.raw = vi.fn((sql: string) => sql);

  return {
    missingTables,
    rowsByTable,
    trx,
    createTenantKnex: vi.fn(async () => ({ knex: trx })),
    resolveEffectiveTimeZone: vi.fn(async () => 'UTC'),
    withTransaction: vi.fn(async (_knex: unknown, callback: (trx: any) => Promise<unknown>) =>
      callback(trx),
    ),
  };
});

(globalThis as unknown as { React?: typeof React }).React = React;

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: true, loading: false, error: null }),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => Promise<unknown>) =>
    (...args: any[]) =>
      action(
        {
          user_id: 'user-1',
          tenant: 'tenant-1',
        },
        { tenant: 'tenant-1' },
        ...args,
      ),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/db', async () => ({
  localDateForInstant: (
    await vi.importActual<typeof import('../../../../../packages/db/src/lib/workDate')>(
      '../../../../../packages/db/src/lib/workDate',
    )
  ).localDateForInstant,
  createTenantKnex: dbMocks.createTenantKnex,
  withTransaction: dbMocks.withTransaction,
  resolveEffectiveTimeZone: dbMocks.resolveEffectiveTimeZone,
  getTenantContext: () => 'tenant-1',
  runWithTenant: async (_tenant: string, callback: () => Promise<unknown> | unknown) => callback(),
  tenantDb: (conn: any, tenant: string) => ({
    table: (t: string) => conn(t).where({ tenant }),
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
  }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
  }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns, id, currentPage, onPageChange }: any) => {
    const getValue = (row: any, dataIndex: any) => {
      if (Array.isArray(dataIndex)) {
        return dataIndex.reduce((acc, key) => acc?.[key], row);
      }
      return row?.[dataIndex];
    };

    return (
      <div>
        <table data-testid={id || 'data-table'} data-current-page={currentPage ?? 1}>
          <tbody>
            {data.map((row: any, rowIndex: number) => (
              <tr key={row.candidateKey ?? row.rowKey ?? row.executionIdentityKey ?? row.invoiceId ?? row.billing_cycle_id ?? rowIndex}>
                {columns.map((col: any, colIndex: number) => (
                  <td key={colIndex}>
                    {col.render
                      ? col.render(getValue(row, col.dataIndex), row, rowIndex)
                      : String(getValue(row, col.dataIndex) ?? '')}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {onPageChange ? (
          <button type="button" onClick={() => onPageChange((currentPage ?? 1) + 1)}>
            Next Page
          </button>
        ) : null}
      </div>
    );
  },
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: any) =>
    isOpen ? (
      <div data-testid="dialog">
        {children}
        {footer}
      </div>
    ) : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  DialogDescription: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ isOpen, title, message, onConfirm, onClose, id, confirmLabel = 'Confirm' }: any) => {
    if (!isOpen) return null;
    return (
      <div>
        <h2>{title}</h2>
        <div>{message}</div>
        <button id={`${id}-close`} onClick={onClose}>
          Close
        </button>
        <button id={`${id}-confirm`} onClick={() => onConfirm(undefined)}>
          {confirmLabel}
        </button>
      </div>
    );
  },
}));

vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: any) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onClick, id }: any) => (
    <button id={id} onClick={onClick} type="button">
      {children}
    </button>
  ),
  DropdownMenuSeparator: () => <div />,
}));

const { default: AutomaticInvoices } = await import(
  '../../../../../packages/billing/src/components/billing-dashboard/AutomaticInvoices'
);

function createClientRow(options: { billingCycleId?: string | null } = {}) {
  return buildServicePeriodRecurringDueWorkRow({
    clientId: 'client-1',
    clientName: 'Acme Co',
    billingCycleId: options.billingCycleId === undefined ? 'cycle-2025-03' : options.billingCycleId,
    record: buildRecurringServicePeriodRecord({
      cadenceOwner: 'client',
      duePosition: 'advance',
      sourceObligation: {
        tenant: 'tenant-1',
        obligationId: 'line-1',
        chargeFamily: 'fixed',
      },
      scheduleKey: 'schedule:tenant-1:line-1:client:advance',
      periodKey: 'period:2025-03-01:2025-04-01',
      invoiceWindow: {
        start: '2025-03-01',
        end: '2025-04-01',
        semantics: 'half_open',
      },
      servicePeriod: {
        start: '2025-03-01',
        end: '2025-04-01',
        semantics: 'half_open',
      },
    }),
  });
}

function createContractRow() {
  return buildServicePeriodRecurringDueWorkRow({
    clientId: 'client-9',
    clientName: 'Zenith Health',
    contractId: 'contract-1',
    contractLineId: 'line-1',
    contractName: 'Zenith Annual Support',
    contractLineName: 'Managed Services',
    record: buildRecurringServicePeriodRecord({
      cadenceOwner: 'contract',
      duePosition: 'arrears',
      sourceObligation: {
        tenant: 'tenant-1',
        obligationId: 'line-1',
        chargeFamily: 'fixed',
      },
      invoiceWindow: {
        start: '2025-04-08',
        end: '2025-05-08',
        semantics: 'half_open',
      },
      servicePeriod: {
        start: '2025-03-08',
        end: '2025-04-08',
        semantics: 'half_open',
      },
    }),
  });
}

function createInvoicedClientRow() {
  return {
    invoiceId: 'invoice-client-1',
    invoiceNumber: 'INV-1001',
    invoiceStatus: 'draft',
    invoiceDate: '2025-04-01',
    clientId: 'client-1',
    clientName: 'Acme Co',
    billingCycleId: 'cycle-2025-03',
    hasBillingCycleBridge: true,
    cadenceSource: 'client_schedule' as const,
    executionWindowKind: 'client_cadence_window' as const,
    servicePeriodStart: '2025-03-01',
    servicePeriodEnd: '2025-04-01',
    servicePeriodLabel: '2025-03-01 to 2025-04-01',
    invoiceWindowStart: '2025-03-01',
    invoiceWindowEnd: '2025-04-01',
    invoiceWindowLabel: '2025-03-01 to 2025-04-01',
  };
}

function createInvoicedContractRow() {
  return {
    invoiceId: 'invoice-contract-1',
    invoiceNumber: 'INV-2001',
    invoiceStatus: 'draft',
    invoiceDate: '2025-05-08',
    clientId: 'client-9',
    clientName: 'Zenith Health',
    billingCycleId: null,
    hasBillingCycleBridge: false,
    cadenceSource: 'contract_anniversary' as const,
    executionWindowKind: 'contract_cadence_window' as const,
    servicePeriodStart: '2025-03-08',
    servicePeriodEnd: '2025-04-08',
    servicePeriodLabel: '2025-03-08 to 2025-04-08',
    invoiceWindowStart: '2025-04-08',
    invoiceWindowEnd: '2025-05-08',
    invoiceWindowLabel: '2025-04-08 to 2025-05-08',
  };
}

function buildInvoiceCandidate(
  members: any[],
  options: { candidateKey?: string; approvalBlockedEntryCount?: number } = {},
): IRecurringDueWorkInvoiceCandidate {
  const first = members[0];
  const servicePeriodStart = members
    .map((member) => member.servicePeriodStart)
    .sort()[0];
  const servicePeriodEnd = members
    .map((member) => member.servicePeriodEnd)
    .sort()
    .slice(-1)[0];
  const windowStart = first.invoiceWindowStart;
  const windowEnd = first.invoiceWindowEnd;
  const canGenerate = members.every((member) => Boolean(member.canGenerate));

  return {
    candidateKey: options.candidateKey ?? `candidate:${first.executionIdentityKey}`,
    clientId: first.clientId,
    clientName: first.clientName ?? null,
    windowStart,
    windowEnd,
    windowLabel: `${windowStart} to ${windowEnd}`,
    servicePeriodStart,
    servicePeriodEnd,
    servicePeriodLabel: `${servicePeriodStart} to ${servicePeriodEnd}`,
    cadenceOwners: Array.from(new Set(members.map((member) => member.cadenceOwner))),
    cadenceSources: Array.from(new Set(members.map((member) => member.cadenceSource))),
    contractId: first.contractId ?? null,
    contractName: first.contractName ?? null,
    splitReasons: [],
    memberCount: members.length,
    canGenerate,
    blockedReason: options.approvalBlockedEntryCount && options.approvalBlockedEntryCount > 0
      ? `Blocked until approval: ${options.approvalBlockedEntryCount} unapproved ${options.approvalBlockedEntryCount === 1 ? 'entry' : 'entries'}.`
      : canGenerate
        ? null
        : 'Blocked',
    approvalBlockedEntryCount: options.approvalBlockedEntryCount ?? 0,
    hasApprovalBlockers: Boolean(options.approvalBlockedEntryCount && options.approvalBlockedEntryCount > 0),
    members,
  };
}

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('AutomaticInvoices recurring due-work UI', () => {
  const originalGetAvailableRecurringDueWork = billingAndTaxActions.getAvailableRecurringDueWork;
  const getAvailableRecurringDueWorkMock = vi.spyOn(billingAndTaxActions, 'getAvailableRecurringDueWork');
  const getAvailableBillingPeriodsMock = vi.spyOn(billingAndTaxActions, 'getAvailableBillingPeriods');
  const getRecurringInvoiceHistoryPaginatedMock = vi.spyOn(billingCycleActions, 'getRecurringInvoiceHistoryPaginated');
  const previewInvoiceForSelectionInputMock = vi.spyOn(
    invoiceGenerationActions,
    'previewGroupedInvoicesForSelectionInputs',
  );
  const getPurchaseOrderOverageForSelectionInputMock = vi.spyOn(
    invoiceGenerationActions,
    'getPurchaseOrderOverageForSelectionInput',
  );
  const generateInvoicesAsRecurringBillingRunMock = vi.spyOn(
    recurringBillingRunActions,
    'generateGroupedInvoicesAsRecurringBillingRun',
  );
  const generateLegacyInvoicesAsRecurringBillingRunMock = vi.spyOn(
    recurringBillingRunActions,
    'generateInvoicesAsRecurringBillingRun',
  );
  const generateCalendarMonthEndCloseInvoicesMock = vi.spyOn(
    recurringBillingRunActions,
    'generateCalendarMonthEndCloseInvoices',
  );
  const reverseRecurringInvoiceMock = vi.spyOn(
    billingCycleActions,
    'reverseRecurringInvoice',
  );
  const hardDeleteRecurringInvoiceMock = vi.spyOn(
    billingCycleActions,
    'hardDeleteRecurringInvoice',
  );
  const repairAllRecurringServicePeriodsForTenantMock = vi.spyOn(
    recurringServicePeriodActions,
    'repairAllRecurringServicePeriodsForTenant',
  );

  // Unmount after every test (not just before the next): the jsdom document can
  // be reused across test files, and a tree left mounted by this file's last
  // test leaks stale interactive buttons into later files' queries. Same for the
  // URL: the client-filter test writes automaticClientFilter into it, and a
  // leftover filter makes AutomaticInvoices render zero rows in later files.
  afterEach(() => {
    cleanup();
    window.history.replaceState({}, '', '/msp/billing?tab=invoicing&subtab=generate');
  });

  beforeEach(() => {
    profileMocks.load.mockResolvedValue([]);
    cleanup();
    vi.clearAllMocks();
    dbMocks.missingTables.clear();
    window.history.replaceState({}, '', '/msp/billing?tab=invoicing&subtab=generate');

    dbMocks.rowsByTable.client_billing_cycles = [
      {
        tenant: 'tenant-1',
        client_id: 'client-2',
        client_name: 'Bravo Co',
        billing_cycle_id: 'cycle-2025-02',
        billing_cycle: 'monthly',
        period_start_date: '2025-02-01',
        period_end_date: '2025-03-01',
        effective_date: '2025-02-01',
        invoice_id: null,
      },
    ];

    dbMocks.rowsByTable.client_contracts = [
      {
        tenant: 'tenant-1',
        client_id: 'client-2',
        client_contract_line_id: 'line-2',
        cadence_owner: 'client',
        billing_frequency: 'monthly',
        billing_timing: 'advance',
        start_date: '2025-01-01',
        end_date: null,
        is_active: true,
      },
    ];

    dbMocks.rowsByTable.recurring_service_periods = [
      {
        tenant: 'tenant-1',
        record_id: 'rsp-contract-1',
        schedule_key: 'schedule:tenant-1:line-1:contract:arrears',
        period_key: 'period:2025-03-08:2025-04-08',
        lifecycle_state: 'generated',
        cadence_owner: 'contract',
        service_period_start: '2025-03-08',
        service_period_end: '2025-04-08',
        invoice_window_start: '2025-04-08',
        invoice_window_end: '2025-05-08',
        invoice_charge_detail_id: null,
        client_id: 'client-9',
        client_name: 'Zenith Health',
        billing_cycle_id: null,
        contract_id: 'contract-1',
        contract_name: 'Zenith Annual Support',
        contract_line_id: 'line-1',
        contract_line_name: 'Managed Services',
      },
      {
        tenant: 'tenant-1',
        record_id: 'rsp-client-1',
        schedule_key: 'schedule:tenant-1:line-2:client:advance',
        period_key: 'period:2025-03-01:2025-04-01',
        lifecycle_state: 'generated',
        cadence_owner: 'client',
        service_period_start: '2025-03-01',
        service_period_end: '2025-04-01',
        invoice_window_start: '2025-03-01',
        invoice_window_end: '2025-04-01',
        invoice_charge_detail_id: null,
        client_id: 'client-2',
        client_name: 'Bravo Co',
        billing_cycle_id: null,
        contract_id: 'contract-2',
        contract_name: 'Bravo Monthly Support',
        contract_line_id: 'line-2',
        contract_line_name: 'Bravo Retainer',
      },
    ];

    getAvailableBillingPeriodsMock.mockResolvedValue({
      periods: [],
      total: 0,
      page: 1,
      pageSize: 10,
      totalPages: 0,
    });
    previewInvoiceForSelectionInputMock.mockResolvedValue({
      success: true,
      invoiceCount: 1,
      previews: [{
        previewGroupKey: 'default-preview-group',
        selectorInputs: [createClientRow().selectorInput],
        data: {
          invoiceNumber: 'PREVIEW',
          issueDate: '2025-04-08',
          dueDate: '2025-04-15',
          currencyCode: 'USD',
          customer: { name: 'Acme Co', address: '100 Main St' },
          tenantClient: { name: 'Tenant', address: '500 Billing Ave', logoUrl: null },
          items: [],
          subtotal: 0,
          tax: 0,
          total: 0,
        },
      }],
    } as any);
    getPurchaseOrderOverageForSelectionInputMock.mockResolvedValue(null);
    const contractRow = createContractRow();
    const clientRow = createClientRow();
    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [
        buildInvoiceCandidate([contractRow], { candidateKey: 'candidate-contract-default' }),
        buildInvoiceCandidate([clientRow], { candidateKey: 'candidate-client-default' }),
      ],
      materializationGaps: [],
      total: 2,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });
    getRecurringInvoiceHistoryPaginatedMock.mockResolvedValue({
      rows: [],
      total: 0,
      page: 1,
      pageSize: 10,
      totalPages: 0,
    });
    reverseRecurringInvoiceMock.mockResolvedValue();
    hardDeleteRecurringInvoiceMock.mockResolvedValue();
    generateInvoicesAsRecurringBillingRunMock.mockResolvedValue({
      runId: 'run-1',
      selectionKey: 'selection-1',
      retryKey: 'retry-1',
      invoicesCreated: 1,
      failedCount: 0,
      failures: [],
    });
    generateLegacyInvoicesAsRecurringBillingRunMock.mockResolvedValue({
      runId: 'legacy-run-1',
      selectionKey: 'legacy-selection-1',
      retryKey: 'legacy-retry-1',
      invoicesCreated: 1,
      failedCount: 0,
      failures: [],
    });
    generateCalendarMonthEndCloseInvoicesMock.mockResolvedValue({
      runId: 'month-end-run-1',
      selectionKey: 'month-end-selection-1',
      retryKey: 'month-end-retry-1',
      invoicesCreated: 1,
      failedCount: 0,
      failures: [],
    });
    repairAllRecurringServicePeriodsForTenantMock.mockResolvedValue({
      clientsScanned: 0,
      clientsRepaired: 0,
      schedulesRepaired: 0,
      rowsBackfilled: 0,
      rowsRealigned: 0,
      rowsSuperseded: 0,
    });
  });

  it('T025: AutomaticInvoices loads ready rows from the due-work reader instead of getAvailableBillingPeriods', async () => {
    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(getAvailableRecurringDueWorkMock).toHaveBeenCalledWith({
        page: 1,
        pageSize: 10,
        dateRange: {
          from: undefined,
          to: expect.any(String),
        },
      });
    });

    expect(await screen.findByText('Zenith Health')).toBeInTheDocument();
    expect(getAvailableBillingPeriodsMock).not.toHaveBeenCalled();
  });

  it('T-EC1: a month-end-eligible not-yet-due group offers the early-close action with an omission warning and confirms through the dedicated action', async () => {
    const clientRow = {
      ...createClientRow(),
      duePosition: 'arrears' as const,
      servicePeriodStart: '2025-03-01',
      servicePeriodEnd: '2025-04-01',
      invoiceWindowStart: '2025-04-01',
      invoiceWindowEnd: '2025-05-01',
      canGenerate: false,
      isEarly: true,
    };
    const candidate = {
      ...buildInvoiceCandidate([clientRow], { candidateKey: 'candidate-month-end' }),
      canGenerate: false,
      notYetDue: true,
      availableOnDate: '2025-04-01',
      monthEndCloseEligible: true,
    };
    getAvailableRecurringDueWorkMock.mockResolvedValueOnce({
      invoiceCandidates: [candidate],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    const onGenerateSuccess = vi.fn();
    render(<AutomaticInvoices onGenerateSuccess={onGenerateSuccess} />);

    const action = await screen.findByRole('button', { name: 'Generate month-end invoice' });
    expect(action).toBeInTheDocument();

    fireEvent.click(action);

    // The omission warning must be explicit before anything generates.
    expect(await screen.findByTestId('calendar-month-end-close-warning')).toBeInTheDocument();
    expect(screen.getByText(/will NOT be included on the invoice/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Generate at month end' }));

    await waitFor(() => {
      expect(generateCalendarMonthEndCloseInvoicesMock).toHaveBeenCalledWith({
        groupedTargets: [
          {
            groupKey: 'candidate-month-end',
            selectorInputs: [clientRow.selectorInput],
          },
        ],
      });
    });
    expect(onGenerateSuccess).toHaveBeenCalled();
  });

  it('T-EC2: a not-yet-due group the server did not flag month-end-eligible offers no early-close action', async () => {
    const clientRow = {
      ...createClientRow(),
      duePosition: 'arrears' as const,
      servicePeriodStart: '2025-03-01',
      servicePeriodEnd: '2025-04-01',
      invoiceWindowStart: '2025-04-01',
      invoiceWindowEnd: '2025-05-01',
      canGenerate: false,
      isEarly: true,
    };
    const candidate = {
      ...buildInvoiceCandidate([clientRow], { candidateKey: 'candidate-month-end-ineligible' }),
      canGenerate: false,
      notYetDue: true,
      availableOnDate: '2025-04-01',
      monthEndCloseEligible: false,
    };
    getAvailableRecurringDueWorkMock.mockResolvedValueOnce({
      invoiceCandidates: [candidate],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    // Let the not-yet-due group render, then assert the month-end action is
    // absent: the button must never appear for a group the server policy did
    // not flag, even though the group is otherwise not-yet-due.
    await waitFor(() => {
      expect(generateCalendarMonthEndCloseInvoicesMock).not.toHaveBeenCalled();
    });
    expect(screen.queryByRole('button', { name: 'Generate month-end invoice' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('calendar-month-end-close-warning')).not.toBeInTheDocument();
  });

  it('handles an empty recurring due-work and history page', async () => {
    getAvailableRecurringDueWorkMock.mockResolvedValueOnce({
      invoiceCandidates: [],
      materializationGaps: [],
      total: 0,
      page: 1,
      pageSize: 10,
      totalPages: 0,
    });
    getRecurringInvoiceHistoryPaginatedMock.mockResolvedValueOnce({
      rows: [],
      total: 0,
      page: 1,
      pageSize: 10,
      totalPages: 0,
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(getAvailableRecurringDueWorkMock).toHaveBeenCalled();
      expect(getRecurringInvoiceHistoryPaginatedMock).toHaveBeenCalled();
    });

    // The data-first redesign replaced the "Ready to Invoice" heading with the
    // saved-view toolbar; its tabs still render (with zero counts) when empty.
    expect(screen.getByRole('button', { name: 'All 0' })).toBeInTheDocument();
    expect(screen.getByText('Recurring invoice history')).toBeInTheDocument();
  });

  it('T005/T006/T010/T011/T012: AutomaticInvoices renders Needs Approval above Ready to Invoice and moves approval-blocked windows out of ready selection', async () => {
    const blockedRow = {
      ...createContractRow(),
      clientId: 'client-blocked',
      clientName: 'Blocked Co',
      contractLineId: 'blocked-line-1',
      contractName: 'Blocked Contract',
      contractLineName: 'Blocked Hourly',
      canGenerate: false,
      blockedReason: 'Blocked until approval: 2 unapproved entries.',
      approvalBlockedEntryCount: 2,
    };
    const readyRow = {
      ...createClientRow(),
      clientId: 'client-ready',
      clientName: 'Ready Co',
      canGenerate: true,
      approvalBlockedEntryCount: 0,
    };

    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [
        buildInvoiceCandidate([blockedRow], {
          candidateKey: 'candidate-blocked-t005',
          approvalBlockedEntryCount: 2,
        }),
        buildInvoiceCandidate([readyRow], {
          candidateKey: 'candidate-ready-t005',
          approvalBlockedEntryCount: 0,
        }),
      ],
      materializationGaps: [],
      total: 2,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    const needsApprovalSection = await screen.findByTestId('needs-approval-section');
    expect(within(needsApprovalSection).getByText('Blocked Co')).toBeInTheDocument();
    expect(within(needsApprovalSection).getByText('2 unapproved entries')).toBeInTheDocument();
    expect(
      within(needsApprovalSection).getByRole('link', { name: 'Review approvals' }),
    ).toHaveAttribute(
      'href',
      '/msp/time-sheet-approvals?clientId=client-blocked&windowStart=2025-04-08&windowEnd=2025-05-08',
    );

    const readyTable = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
    // The ready grid lost its "Ready to Invoice" heading in the data-first
    // redesign; assert Needs Approval renders above the grid via DOM position.
    expect(
      needsApprovalSection.compareDocumentPosition(readyTable) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(within(readyTable).queryByText('Blocked Co')).toBeNull();
    expect(within(readyTable).getByText('Ready Co')).toBeInTheDocument();
  });

  it('T006/T012: Needs Approval rows are informational only and do not become selectable/generatable targets', async () => {
    const blockedRow = {
      ...createContractRow(),
      clientId: 'client-blocked-only',
      clientName: 'Blocked Only Co',
      canGenerate: false,
      blockedReason: 'Blocked until approval: 1 unapproved entry.',
      approvalBlockedEntryCount: 1,
    };
    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [
        buildInvoiceCandidate([blockedRow], {
          candidateKey: 'candidate-blocked-only',
          approvalBlockedEntryCount: 1,
        }),
      ],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    const needsApprovalSection = await screen.findByTestId('needs-approval-section');
    expect(within(needsApprovalSection).getByText('Blocked Only Co')).toBeInTheDocument();
    // With nothing selectable the redesigned summary bar rests on a hint and
    // renders no Preview/Generate actions at all.
    expect(screen.queryByRole('button', { name: /Preview selected/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Generate invoices/i })).toBeNull();
    expect(
      screen.getByText('Select groups or line items to preview or generate invoices.'),
    ).toBeInTheDocument();
  });

  it('persists the automatic client filter in the URL and scopes it to needs/ready rows only', async () => {
    window.history.replaceState(
      {},
      '',
      '/msp/billing?tab=invoicing&subtab=generate&automaticClientFilter=Blocked',
    );

    const blockedRow = {
      ...createContractRow(),
      clientId: 'client-blocked-filtered',
      clientName: 'Blocked Co',
      canGenerate: false,
      blockedReason: 'Blocked until approval: 1 unapproved entry.',
      approvalBlockedEntryCount: 1,
    };
    const readyRow = {
      ...createClientRow(),
      clientId: 'client-ready-filtered',
      clientName: 'Ready Co',
      canGenerate: true,
      approvalBlockedEntryCount: 0,
    };

    // The client filter runs on the server: emulate it in the mocked action.
    const allCandidates = [
      buildInvoiceCandidate([blockedRow], {
        candidateKey: 'candidate-blocked-filtered',
        approvalBlockedEntryCount: 1,
      }),
      buildInvoiceCandidate([readyRow], {
        candidateKey: 'candidate-ready-filtered',
        approvalBlockedEntryCount: 0,
      }),
    ];
    getAvailableRecurringDueWorkMock.mockImplementation(async (options: any) => {
      const needle = (options?.clientName ?? '').toLowerCase();
      const matching = needle
        ? allCandidates.filter((candidate) => (candidate.clientName ?? '').toLowerCase().includes(needle))
        : allCandidates;
      return {
      invoiceCandidates: matching,
      materializationGaps: [
        {
          executionIdentityKey: 'gap-blocked-filtered',
          selectionKey: 'gap-selection-blocked-filtered',
          clientId: 'client-gap-filtered',
          clientName: 'Repair Co',
          scheduleKey: 'schedule:tenant-1:line-gap:client:advance',
          periodKey: 'period:2025-03-01:2025-04-01',
          billingCycleId: 'cycle-gap',
          invoiceWindowStart: '2025-03-01',
          invoiceWindowEnd: '2025-04-01',
          servicePeriodStart: '2025-03-01',
          servicePeriodEnd: '2025-04-01',
          reason: 'missing_service_period_materialization',
          detail: 'Recurring service periods were not materialized for this canonical client-cadence execution window.',
        },
      ],
      total: matching.length,
      page: 1,
      pageSize: 10,
      totalPages: 1,
      };
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    // Deep link: the very first fetch already carries the filter.
    await waitFor(() => {
      expect(getAvailableRecurringDueWorkMock).toHaveBeenCalled();
    });
    expect(getAvailableRecurringDueWorkMock.mock.calls[0]![0]).toMatchObject({
      page: 1,
      clientName: 'Blocked',
    });

    const filterInput = await screen.findByDisplayValue('Blocked');
    expect(filterInput).toBeInTheDocument();

    const needsApprovalSection = await screen.findByTestId('needs-approval-section');
    expect(within(needsApprovalSection).getByText('Blocked Co')).toBeInTheDocument();
    expect(within(needsApprovalSection).queryByText('Ready Co')).toBeNull();

    const readyTable = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
    expect(within(readyTable).queryByText('Ready Co')).toBeNull();

    const gapPanel = await screen.findByTestId('recurring-materialization-gap-panel');
    expect(within(gapPanel).getByText('Repair Co')).toBeInTheDocument();

    fireEvent.change(filterInput, { target: { value: 'Ready' } });

    // Re-query live nodes inside waitFor: the debounced filter re-renders the
    // tree and the previously captured needs-approval/ready table references go
    // stale (the needs-approval section unmounts once no blocked rows remain).
    await waitFor(() => {
      expect(window.location.search).toContain('automaticClientFilter=Ready');
      expect(screen.queryByText('Blocked Co')).toBeNull();
      const liveReadyTable = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
      expect(within(liveReadyTable).getByText('Ready Co')).toBeInTheDocument();
    });

    const liveGapPanel = screen.getByTestId('recurring-materialization-gap-panel');
    expect(within(liveGapPanel).getByText('Repair Co')).toBeInTheDocument();
  });

  it('typing in Filter by client after paging refetches page 1 with clientName and never pairs the new page with the old filter', async () => {
    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [buildInvoiceCandidate([createClientRow()])],
      materializationGaps: [],
      total: 25,
      page: 1,
      pageSize: 10,
      totalPages: 3,
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);
    await screen.findByText('Acme Co');

    fireEvent.click(screen.getAllByRole('button', { name: /Next Page/i })[0]!);
    await waitFor(() => {
      expect(getAvailableRecurringDueWorkMock).toHaveBeenCalledWith(expect.objectContaining({ page: 2 }));
    });
    await screen.findByText('Acme Co');

    getAvailableRecurringDueWorkMock.mockClear();
    const filterInput = document.getElementById('automatic-invoices-search') as HTMLInputElement;
    expect(filterInput).not.toBeNull();
    fireEvent.change(filterInput, { target: { value: ' Wonder ' } });

    await waitFor(() => {
      expect(getAvailableRecurringDueWorkMock).toHaveBeenCalledWith({
        page: 1,
        pageSize: 10,
        dateRange: { from: undefined, to: expect.any(String) },
        clientName: 'Wonder',
      });
    });
    // No fetch for (old filter, page 1) or (new filter, page 2) while debouncing.
    expect(getAvailableRecurringDueWorkMock).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(
        screen.getAllByTestId('automatic-invoices-table').at(-1)!.getAttribute('data-current-page'),
      ).toBe('1');
    });
  });

  it('a filter typed and cleared within the debounce window triggers no fetch and keeps page 2 consistent', async () => {
    getAvailableRecurringDueWorkMock.mockImplementation(async (options: any) => ({
      invoiceCandidates: [
        buildInvoiceCandidate(
          [options?.page === 2 ? createContractRow() : createClientRow()],
        ),
      ],
      materializationGaps: [],
      total: 25,
      page: options?.page ?? 1,
      pageSize: 10,
      totalPages: 3,
    }));

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);
    await screen.findByText('Acme Co');
    fireEvent.click(screen.getAllByRole('button', { name: /Next Page/i })[0]!);
    await waitFor(() => {
      expect(getAvailableRecurringDueWorkMock).toHaveBeenCalledWith(expect.objectContaining({ page: 2 }));
    });
    await screen.findByText('Zenith Health');
    const readyGridPage = () =>
      screen.getAllByTestId('automatic-invoices-table').at(-1)!.getAttribute('data-current-page');
    expect(readyGridPage()).toBe('2');

    getAvailableRecurringDueWorkMock.mockClear();
    const filterInput = document.getElementById('automatic-invoices-search') as HTMLInputElement;
    fireEvent.change(filterInput, { target: { value: 'W' } });
    fireEvent.change(filterInput, { target: { value: '' } });
    await new Promise((resolve) => setTimeout(resolve, 650));

    expect(getAvailableRecurringDueWorkMock).not.toHaveBeenCalled();
    expect(readyGridPage()).toBe('2');
    // Page 2 is still the current page and still shows page 2's rows.
    expect(screen.getByText('Zenith Health')).toBeInTheDocument();
    expect(screen.queryByText('Acme Co')).toBeNull();
    expect(getAvailableRecurringDueWorkMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ clientName: expect.anything() }),
    );
  });

  it('T004: AutomaticInvoices loads through the real due-work action in a migrated schema with no `client_contract_lines` table', async () => {
    dbMocks.missingTables.add('client_contract_lines');
    getAvailableRecurringDueWorkMock.mockImplementation(originalGetAvailableRecurringDueWork);

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(getAvailableRecurringDueWorkMock).toHaveBeenCalledWith({
        page: 1,
        pageSize: 10,
        dateRange: {
          from: undefined,
          to: expect.any(String),
        },
      });
      expect(screen.getByText('Zenith Health')).toBeInTheDocument();
      expect(screen.getAllByText('Bravo Co').length).toBeGreaterThan(0);
    });

    expect(screen.queryByText('Failed to load billing periods. Please try again.')).toBeNull();
    expect(getAvailableBillingPeriodsMock).not.toHaveBeenCalled();
  });

  it('T011/T026/T029/T030/T039: AutomaticInvoices renders contract-cadence rows with cadence, service-period, invoice-window, contract context, and a service-period-backed badge', async () => {
    const contractRow = createContractRow();
    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Zenith Health')).toBeInTheDocument();
    });

    // Contract context: a single-member group surfaces its contract line name
    // directly on the collapsed row in the pro-grid redesign.
    expect(screen.getByText('Managed Services')).toBeInTheDocument();
    // Service periods render as compact formatted labels now.
    expect(screen.getAllByText('Mar 8 – Apr 8, 2025').length).toBeGreaterThan(0);

    // Cadence source moved onto the expandable member rows.
    const zenithRow = screen.getByText('Zenith Health').closest('tr')!;
    fireEvent.click(within(zenithRow).getByLabelText('Expand'));
    expect(screen.getByText(/Contract anniversary/)).toBeInTheDocument();
    expect(screen.getByText('Zenith Annual Support')).toBeInTheDocument();

    const readyTable = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
    fireEvent.click(within(readyTable).getAllByRole('checkbox')[0]!);

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /Preview selected/i }),
      ).not.toBeDisabled();
      expect(
        screen.getByRole('button', { name: /Generate invoices \(1\)/i }),
      ).not.toBeDisabled();
    });
  });

  it('T040: AutomaticInvoices still renders compatibility client-cadence rows during the cutover', async () => {
    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Acme Co')).toBeInTheDocument();
    });

    // Cadence source now lives on the expanded member row.
    const acmeRow = screen.getByText('Acme Co').closest('tr')!;
    fireEvent.click(within(acmeRow).getByLabelText('Expand'));
    expect(screen.getByText(/Client schedule/)).toBeInTheDocument();
    // Whole-month service periods collapse to a "Mar 2025"-style label.
    expect(screen.getAllByText('Mar 2025').length).toBeGreaterThan(0);
  });

  it('removes bridge-only row menus from ready service-period work', async () => {
    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Acme Co')).toBeInTheDocument();
      expect(screen.getByText('Zenith Health')).toBeInTheDocument();
    });

    expect(screen.queryAllByRole('button', { name: /open menu/i })).toHaveLength(0);
    expect(screen.queryByText('Delete Cycle')).toBeNull();
  });

  it.each(['fixed', 'usage'] as const)('keeps September absent while an eligible October %s obligation is repaired and refreshed', async chargeFamily => {
    const row = buildServicePeriodRecurringDueWorkRow({
      clientId: 'synthetic-client', clientName: `Synthetic ${chargeFamily}`, billingCycleId: 'november-cycle',
      record: buildRecurringServicePeriodRecord({
        cadenceOwner: 'client', duePosition: 'arrears',
        sourceObligation: {tenant: 'tenant-1', obligationId: `new-${chargeFamily}`, chargeFamily},
        scheduleKey: `schedule:tenant-1:new-${chargeFamily}:client:arrears`,
        periodKey: 'period:2026-10-01:2026-11-01',
        servicePeriod: {start: '2026-10-01', end: '2026-11-01', semantics: 'half_open'},
        invoiceWindow: {start: '2026-11-01', end: '2026-12-01', semantics: 'half_open'},
      }),
    });
    const ready = {invoiceCandidates: [buildInvoiceCandidate([row])], materializationGaps: [], total: 1, page: 1, pageSize: 10, totalPages: 1};
    getAvailableRecurringDueWorkMock.mockResolvedValue({
      ...ready, invoiceCandidates: [], total: 0,
      materializationGaps: [{
        executionIdentityKey: row.executionIdentityKey, selectionKey: row.selectionKey,
        clientId: row.clientId, clientName: row.clientName, scheduleKey: row.scheduleKey!, periodKey: row.periodKey!,
        billingCycleId: row.billingCycleId, invoiceWindowStart: row.invoiceWindowStart, invoiceWindowEnd: row.invoiceWindowEnd,
        servicePeriodStart: row.servicePeriodStart, servicePeriodEnd: row.servicePeriodEnd,
        reason: 'missing_service_period_materialization', detail: 'Eligible October obligation is missing.',
      }],
    });
    repairAllRecurringServicePeriodsForTenantMock.mockImplementationOnce(async () => {
      getAvailableRecurringDueWorkMock.mockResolvedValue(ready);
      return {clientsScanned: 1, clientsRepaired: 1, schedulesRepaired: 1, rowsBackfilled: 1, rowsRealigned: 0, rowsSuperseded: 0};
    });
    const refreshed = vi.fn();
    const { rerender } = render(<AutomaticInvoices onGenerateSuccess={vi.fn()} onRefreshNeeded={refreshed} />);
    const panel = await screen.findByTestId('recurring-materialization-gap-panel');
    expect(within(panel).getAllByRole('link', {name: 'Review service periods'})).toHaveLength(1);
    expect(panel.textContent).not.toMatch(/Sep|2026-09/);
    fireEvent.click(within(panel).getByRole('button', {name: 'Fix all'}));
    await waitFor(() => expect(refreshed).toHaveBeenCalledOnce());
    rerender(<AutomaticInvoices onGenerateSuccess={vi.fn()} refreshTrigger={1} />);
    await waitFor(() => expect(screen.queryByTestId('recurring-materialization-gap-panel')).not.toBeInTheDocument());
    expect(within(screen.getByTestId('automatic-invoices-table')).getAllByText(`Synthetic ${chargeFamily}`)).toHaveLength(1);
    rerender(<AutomaticInvoices onGenerateSuccess={vi.fn()} refreshTrigger={2} />);
    await waitFor(() => expect(getAvailableRecurringDueWorkMock).toHaveBeenCalledTimes(3));
    expect(screen.queryByTestId('recurring-materialization-gap-panel')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('automatic-invoices-table')).getAllByText(`Synthetic ${chargeFamily}`)).toHaveLength(1);
    expect(repairAllRecurringServicePeriodsForTenantMock).toHaveBeenCalledTimes(1);
  });

  it('T066: missing recurring materialization is presented as an explicit repair action instead of a fallback-ready invoice row', async () => {
    getAvailableRecurringDueWorkMock.mockResolvedValueOnce({
      invoiceCandidates: [],
      materializationGaps: [
        {
          executionIdentityKey: 'client_schedule:client-1:schedule:tenant-1:line-1:client:advance:period:2025-03-01:2025-04-01:2025-03-01:2025-04-01',
          selectionKey: 'client_schedule:client-1:schedule:tenant-1:line-1:client:advance:period:2025-03-01:2025-04-01',
          clientId: 'client-1',
          clientName: 'Acme Co',
          scheduleKey: 'schedule:tenant-1:line-1:client:advance',
          periodKey: 'period:2025-03-01:2025-04-01',
          billingCycleId: 'cycle-2025-03',
          invoiceWindowStart: '2025-03-01',
          invoiceWindowEnd: '2025-04-01',
          servicePeriodStart: '2025-03-01',
          servicePeriodEnd: '2025-04-01',
          reason: 'missing_service_period_materialization' as const,
          detail: 'Recurring service periods were not materialized for this canonical client-cadence execution window.',
        },
      ],
      total: 0,
      page: 1,
      pageSize: 10,
      totalPages: 0,
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    const gapPanel = await screen.findByTestId('recurring-materialization-gap-panel');
    const gapEntry = within(gapPanel).getByTestId(
      'recurring-materialization-gap-client_schedule:client-1:schedule:tenant-1:line-1:client:advance:period:2025-03-01:2025-04-01',
    );
    const readyTable = screen.getByTestId('automatic-invoices-table');

    expect(within(gapPanel).getByText('These billing schedules need to be rebuilt')).toBeInTheDocument();
    expect(within(gapEntry).getByText('Acme Co')).toBeInTheDocument();
    expect(
      within(gapEntry).getByText(
        'Repair the canonical service-period records instead of generating a compatibility invoice row.',
      ),
    ).toBeInTheDocument();
    expect(within(readyTable).queryByText('Acme Co')).not.toBeInTheDocument();

    const repairLink = within(gapEntry).getByRole('link', { name: 'Review service periods' });
    expect(repairLink).toHaveAttribute(
      'href',
      '/msp/billing?tab=service-periods&scheduleKey=schedule%3Atenant-1%3Aline-1%3Aclient%3Aadvance',
    );
  });

  it('uses a refresh-only callback for Fix all repairs', async () => {
    getAvailableRecurringDueWorkMock.mockResolvedValueOnce({
      invoiceCandidates: [],
      materializationGaps: [
        {
          executionIdentityKey: 'client_schedule:client-1:schedule:tenant-1:line-1:client:advance:period:2025-03-01:2025-04-01:2025-03-01:2025-04-01',
          selectionKey: 'client_schedule:client-1:schedule:tenant-1:line-1:client:advance:period:2025-03-01:2025-04-01',
          clientId: 'client-1',
          clientName: 'Acme Co',
          scheduleKey: 'schedule:tenant-1:line-1:client:advance',
          periodKey: 'period:2025-03-01:2025-04-01',
          billingCycleId: 'cycle-2025-03',
          invoiceWindowStart: '2025-03-01',
          invoiceWindowEnd: '2025-04-01',
          servicePeriodStart: '2025-03-01',
          servicePeriodEnd: '2025-04-01',
          reason: 'missing_service_period_materialization' as const,
          detail: 'Recurring service periods were not materialized for this canonical client-cadence execution window.',
        },
      ],
      total: 0,
      page: 1,
      pageSize: 10,
      totalPages: 0,
    });
    repairAllRecurringServicePeriodsForTenantMock.mockResolvedValueOnce({
      clientsScanned: 1,
      clientsRepaired: 0,
      schedulesRepaired: 0,
      rowsBackfilled: 0,
      rowsRealigned: 0,
      rowsSuperseded: 0,
    });
    const onGenerateSuccess = vi.fn();
    const onRefreshNeeded = vi.fn();

    render(
      <AutomaticInvoices
        onGenerateSuccess={onGenerateSuccess}
        onRefreshNeeded={onRefreshNeeded}
      />,
    );

    const gapPanel = await screen.findByTestId('recurring-materialization-gap-panel');
    fireEvent.click(within(gapPanel).getByRole('button', { name: 'Fix all' }));

    await waitFor(() => {
      expect(repairAllRecurringServicePeriodsForTenantMock).toHaveBeenCalledTimes(1);
      expect(onRefreshNeeded).toHaveBeenCalledTimes(1);
    });

    expect(onGenerateSuccess).not.toHaveBeenCalled();
    expect(
      within(gapPanel).getByText(
        'All billing schedules are already up to date. Anything still listed below needs individual review.',
      ),
    ).toBeInTheDocument();
  });

  it('T010: AutomaticInvoices can render and act on a client-cadence recurring row whose bridge metadata is null', async () => {
    const clientRow = createClientRow({ billingCycleId: null });
    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [buildInvoiceCandidate([clientRow])],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Acme Co')).toBeInTheDocument();
    });

    // Cadence source now lives on the expanded member row; the ready grid no
    // longer carries the Service-period-backed badge (history still does).
    const clientRowElement = screen.getByText('Acme Co').closest('tr');
    expect(clientRowElement).toBeTruthy();
    fireEvent.click(within(clientRowElement!).getByLabelText('Expand'));
    expect(screen.getByText(/Client schedule/)).toBeInTheDocument();
    expect(clientRow.billingCycleId).toBeNull();
    expect(clientRow.selectorInput.billingCycleId).toBeUndefined();

    fireEvent.click(within(clientRowElement!).getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /Preview selected/i }));

    await waitFor(() => {
      expect(previewInvoiceForSelectionInputMock).toHaveBeenCalledWith([
        expect.objectContaining({
          selectorInputs: [clientRow.selectorInput],
        }),
      ], { consolidateFixedBundles: false });
      expect(screen.getByText('Client details')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Close preview/i }));
    fireEvent.click(
      screen.getByRole('button', { name: /Generate invoices \(1\)/i }),
    );

    await waitFor(() => {
      expect(generateInvoicesAsRecurringBillingRunMock).toHaveBeenCalledWith({
        groupedTargets: [
          expect.objectContaining({
            selectorInputs: [clientRow.selectorInput],
          }),
        ],
      });
    });

    const [generateCall] = generateInvoicesAsRecurringBillingRunMock.mock.calls;
    expect(generateCall?.[0]?.groupedTargets?.[0]).not.toHaveProperty('billingCycleId');
    expect(generateCall?.[0]?.groupedTargets?.[0]?.selectorInputs?.[0]?.billingCycleId).toBeUndefined();
  });

  it('T007/T012/T013/T091: client-cadence ready rows use canonical selector input while still preserving passive billing-cycle metadata for the table', async () => {
    const clientRow = createClientRow();
    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [buildInvoiceCandidate([clientRow])],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Acme Co')).toBeInTheDocument();
    });

    expect(screen.queryByText('Service-period-backed')).toBeNull();
    expect(clientRow.selectorInput.billingCycleId).toBeUndefined();
    expect(clientRow.selectorInput.executionWindow.kind).toBe('client_cadence_window');

    const readyTable = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
    fireEvent.click(within(readyTable).getAllByRole('checkbox')[0]!);
    fireEvent.click(screen.getByRole('button', { name: /Preview selected/i }));

    await waitFor(() => {
      expect(previewInvoiceForSelectionInputMock).toHaveBeenCalledWith([
        expect.objectContaining({
          selectorInputs: [clientRow.selectorInput],
        }),
      ], { consolidateFixedBundles: false });
      expect(screen.getByText('Client details')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Close preview/i }));
    fireEvent.click(
      screen.getByRole('button', { name: /Generate invoices \(1\)/i }),
    );

    await waitFor(() => {
      expect(generateInvoicesAsRecurringBillingRunMock).toHaveBeenCalledWith({
        groupedTargets: [
          expect.objectContaining({
            selectorInputs: [clientRow.selectorInput],
          }),
        ],
      });
    });

    const [generateCall] = generateInvoicesAsRecurringBillingRunMock.mock.calls;
    // The server derives the cycle link; the screen never asserts one.
    expect(generateCall?.[0]?.groupedTargets?.[0]).not.toHaveProperty('billingCycleId');
    expect(generateCall?.[0]?.groupedTargets?.[0]?.selectorInputs?.[0]?.billingCycleId).toBeUndefined();
    expect(generateCall?.[0]?.groupedTargets?.[0]?.selectorInputs?.[0]?.executionWindow?.kind).toBe(
      'client_cadence_window',
    );
  });

  it('T097: AutomaticInvoices previews grouped candidates with every member selector', async () => {
    const contractRow = createContractRow();
    const groupedMember = {
      ...createContractRow(),
      executionIdentityKey: `${contractRow.executionIdentityKey}:grouped-member-2`,
      selectorInput: {
        ...contractRow.selectorInput,
        executionWindow: {
          ...contractRow.selectorInput.executionWindow,
          periodKey: 'period:2025-04-08:2025-05-08',
          invoiceWindow: {
            ...contractRow.selectorInput.executionWindow.invoiceWindow,
            start: '2025-05-08',
            end: '2025-06-08',
          },
          servicePeriod: {
            ...contractRow.selectorInput.executionWindow.servicePeriod,
            start: '2025-04-08',
            end: '2025-05-08',
          },
        },
      },
    };

    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [
        buildInvoiceCandidate([contractRow, groupedMember], { candidateKey: 'candidate-grouped-t097' }),
      ],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Zenith Health')).toBeInTheDocument();
    });

    const readyTable = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
    fireEvent.click(within(readyTable).getAllByRole('checkbox')[0]!);

    const previewButton = screen.getByRole('button', { name: /Preview selected/i });
    expect(previewButton).not.toBeDisabled();

    fireEvent.click(previewButton);
    await waitFor(() => {
      expect(previewInvoiceForSelectionInputMock).toHaveBeenCalledWith([
        expect.objectContaining({
          selectorInputs: [contractRow.selectorInput, groupedMember.selectorInput],
        }),
      ], { consolidateFixedBundles: false });
    });
  });

  it('T098: AutomaticInvoices preview for a single-member candidate remains enabled and uses that candidate selector input', async () => {
    const contractRow = createContractRow();
    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [
        buildInvoiceCandidate([contractRow], { candidateKey: 'candidate-single-t098' }),
      ],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Zenith Health')).toBeInTheDocument();
    });

    const readyTable = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
    fireEvent.click(within(readyTable).getAllByRole('checkbox')[0]!);

    const previewButton = screen.getByRole('button', { name: /Preview selected/i });
    expect(previewButton).not.toBeDisabled();
    expect(screen.queryByTestId('grouped-preview-unavailable-copy')).toBeNull();

    fireEvent.click(previewButton);

    await waitFor(() => {
      expect(previewInvoiceForSelectionInputMock).toHaveBeenCalledWith([
        expect.objectContaining({
          selectorInputs: [contractRow.selectorInput],
        }),
      ], { consolidateFixedBundles: false });
      expect(screen.getByText('Client details')).toBeInTheDocument();
    });
  });

  it('T099: AutomaticInvoices contract column derives names from candidate members and does not collapse partial metadata to no-context copy', async () => {
    const fullMember = createContractRow();
    const partialMember = {
      ...createContractRow(),
      contractName: null,
      contractLineName: null,
      executionIdentityKey: `${fullMember.executionIdentityKey}:partial-contract-metadata`,
      selectorInput: {
        ...fullMember.selectorInput,
        executionWindow: {
          ...fullMember.selectorInput.executionWindow,
          periodKey: 'period:2025-05-08:2025-06-08',
          invoiceWindow: {
            ...fullMember.selectorInput.executionWindow.invoiceWindow,
            start: '2025-06-08',
            end: '2025-07-08',
          },
          servicePeriod: {
            ...fullMember.selectorInput.executionWindow.servicePeriod,
            start: '2025-05-08',
            end: '2025-06-08',
          },
        },
      },
    };

    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [
        buildInvoiceCandidate([fullMember, partialMember], { candidateKey: 'candidate-contract-metadata-t099' }),
      ],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Zenith Health')).toBeInTheDocument();
    });

    // The pro-grid summarizes members as line items on the collapsed row and
    // derives per-member contract context when expanded, instead of the old
    // "N contract / N line" copy.
    expect(screen.getByText('2 line items')).toBeInTheDocument();
    const zenithRow = screen.getByText('Zenith Health').closest('tr')!;
    fireEvent.click(within(zenithRow).getByLabelText('Expand'));
    expect(screen.getByText('Zenith Annual Support')).toBeInTheDocument();
    expect(screen.getByText('Assigned contract line')).toBeInTheDocument();
    expect(screen.queryByText('No contract context')).toBeNull();
  });

  it('T100: AutomaticInvoices surfaces contract metadata missing warning copy for partially identified member metadata', async () => {
    const fullMember = createContractRow();
    const partialMember = {
      ...createContractRow(),
      contractName: null,
      contractLineName: null,
      attribution: { isComplete: false },
      executionIdentityKey: `${fullMember.executionIdentityKey}:partial-contract-metadata-warning`,
      selectorInput: {
        ...fullMember.selectorInput,
        executionWindow: {
          ...fullMember.selectorInput.executionWindow,
          periodKey: 'period:2025-06-08:2025-07-08',
          invoiceWindow: {
            ...fullMember.selectorInput.executionWindow.invoiceWindow,
            start: '2025-07-08',
            end: '2025-08-08',
          },
          servicePeriod: {
            ...fullMember.selectorInput.executionWindow.servicePeriod,
            start: '2025-06-08',
            end: '2025-07-08',
          },
        },
      },
    };

    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [
        buildInvoiceCandidate([fullMember, partialMember], { candidateKey: 'candidate-contract-metadata-t100' }),
      ],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Zenith Health')).toBeInTheDocument();
    });

    expect(
      screen.getByTestId('contract-metadata-warning-candidate-contract-metadata-t100'),
    ).toHaveTextContent('Assignment attribution metadata missing (1 line item)');
  });

  it('T101: cadence-source rendering is exhaustive and unknown values render explicit unknown-state copy', async () => {
    const unknownCadenceRow = {
      ...createContractRow(),
      cadenceSource: 'legacy_contract_window' as any,
    };

    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [
        buildInvoiceCandidate([unknownCadenceRow], { candidateKey: 'candidate-cadence-unknown-t101' }),
      ],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Zenith Health')).toBeInTheDocument();
    });

    const readyTable = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
    const row = within(readyTable).getByText('Zenith Health').closest('tr');
    expect(row).toBeTruthy();
    // Cadence source renders on the expanded member row in the pro-grid.
    fireEvent.click(within(row!).getByLabelText('Expand'));
    expect(
      within(readyTable).getByText(/Unknown cadence source \(legacy_contract_window\)/),
    ).toBeInTheDocument();
    expect(within(readyTable).queryByText(/Client schedule/)).toBeNull();
  });

  it('T032: AutomaticInvoices preview opens for a client-cadence row through the selector-input preview path', async () => {
    const clientRow = createClientRow();
    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [buildInvoiceCandidate([clientRow], { candidateKey: 'candidate-client-t032' })],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Acme Co')).toBeInTheDocument();
    });

    const readyTable = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
    fireEvent.click(within(readyTable).getAllByRole('checkbox')[0]!);
    fireEvent.click(screen.getByRole('button', { name: /Preview selected/i }));

    await waitFor(() => {
      expect(previewInvoiceForSelectionInputMock).toHaveBeenCalledWith([
        expect.objectContaining({
          selectorInputs: [clientRow.selectorInput],
        }),
      ], { consolidateFixedBundles: false });
      expect(screen.getByText('Client details')).toBeInTheDocument();
    });
  });

  it('T033: AutomaticInvoices preview opens for a contract-cadence row through the selector-input preview path', async () => {
    const contractRow = createContractRow();
    previewInvoiceForSelectionInputMock.mockResolvedValueOnce({
      success: true,
      invoiceCount: 1,
      previews: [{
        previewGroupKey: 'candidate-contract-t033',
        selectorInputs: [contractRow.selectorInput],
        data: {
          invoiceNumber: 'PREVIEW',
          issueDate: '2025-05-08',
          dueDate: '2025-05-15',
          currencyCode: 'USD',
          customer: { name: 'Zenith Health', address: '200 Support Way' },
          tenantClient: { name: 'Tenant', address: '500 Billing Ave', logoUrl: null },
          items: [],
          subtotal: 0,
          tax: 0,
          total: 0,
        },
      }],
    } as any);

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Zenith Health')).toBeInTheDocument();
    });

    const readyTable = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
    fireEvent.click(within(readyTable).getAllByRole('checkbox')[0]!);
    fireEvent.click(screen.getByRole('button', { name: /Preview selected/i }));

    await waitFor(() => {
      expect(previewInvoiceForSelectionInputMock).toHaveBeenCalledWith([
        expect.objectContaining({
          selectorInputs: [contractRow.selectorInput],
        }),
      ], { consolidateFixedBundles: false });
      expect(screen.getByText('Client details')).toBeInTheDocument();
    });
  });

  it('T034: AutomaticInvoices batch generate submits selector-input execution windows for unbridged contract-cadence rows', async () => {
    const contractRow = createContractRow();

    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [buildInvoiceCandidate([contractRow])],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Zenith Health')).toBeInTheDocument();
    });

    const readyTable = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
    fireEvent.click(within(readyTable).getAllByRole('checkbox')[0]!);
    fireEvent.click(
      screen.getByRole('button', { name: /Generate invoices \(1\)/i }),
    );

    await waitFor(() => {
      expect(generateInvoicesAsRecurringBillingRunMock).toHaveBeenCalledWith({
        groupedTargets: [
          expect.objectContaining({
            selectorInputs: [contractRow.selectorInput],
          }),
        ],
      });
    });

    const [generateCall] = generateInvoicesAsRecurringBillingRunMock.mock.calls;
    expect(generateCall?.[0]?.groupedTargets?.[0]).not.toHaveProperty('billingCycleId');
  });

  it.each(['selection', 'preview'])('does not announce success when %s generation creates zero invoices', async (flow) => {
    const onSuccess = vi.fn();
    const onRefresh = vi.fn();
    generateInvoicesAsRecurringBillingRunMock.mockResolvedValue({
      runId: 'empty', selectionKey: 'empty', retryKey: 'empty', invoicesCreated: 0, failedCount: 0, failures: [],
    });
    generateLegacyInvoicesAsRecurringBillingRunMock.mockResolvedValue({
      runId: 'empty', selectionKey: 'empty', retryKey: 'empty', invoicesCreated: 0, failedCount: 0, failures: [],
    });
    render(<AutomaticInvoices onGenerateSuccess={onSuccess} onRefreshNeeded={onRefresh} />);
    await screen.findByText('Zenith Health');
    const table = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
    fireEvent.click(within(table).getAllByRole('checkbox')[0]!);
    if (flow === 'preview') {
      fireEvent.click(screen.getByRole('button', { name: /Preview selected/i }));
      fireEvent.click(await screen.findByRole('button', { name: /^Generate invoice$/i }));
    } else {
      fireEvent.click(screen.getByRole('button', { name: /Generate invoices \(1\)/i }));
    }
    expect((await screen.findAllByText(/No invoice was created/)).length).toBeGreaterThan(0);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it('passes the selected profile to preview and the resolved preview profile to generation', async () => {
    const row = createClientRow();
    profileMocks.load.mockResolvedValue([
      { billing_profile_id: 'profile-default', client_id: row.clientId, name: 'Default billing', is_default: true, is_active: true },
      { billing_profile_id: 'profile-site', client_id: row.clientId, name: 'Site billing', is_default: false, is_active: true },
    ]);
    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [buildInvoiceCandidate([row])], materializationGaps: [], total: 1, page: 1, pageSize: 10, totalPages: 1,
    });
    const preview = await previewInvoiceForSelectionInputMock.getMockImplementation()!([]);
    previewInvoiceForSelectionInputMock.mockResolvedValue({
      ...preview as any,
      previews: [{ ...(preview as any).previews[0], billingProfileId: 'profile-site', selectorInputs: [row.selectorInput] }],
    });
    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);
    await screen.findByText('Acme Co');
    const table = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
    fireEvent.click(within(table).getAllByRole('checkbox')[0]!);
    const picker = await screen.findByRole('combobox', { name: /Billing profile/ });
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole('option', { name: 'Site billing' }));
    fireEvent.click(screen.getByRole('button', { name: /Preview selected/i }));
    await waitFor(() => expect(previewInvoiceForSelectionInputMock).toHaveBeenCalledWith([
      expect.objectContaining({ billingProfileId: 'profile-site' }),
    ], expect.anything()));
    fireEvent.click(await screen.findByRole('button', { name: /^Generate invoice$/i }));
    await waitFor(() => expect(generateLegacyInvoicesAsRecurringBillingRunMock).toHaveBeenCalledWith({
      targets: [expect.objectContaining({ billingProfileId: 'profile-site' })],
    }));
  });

  it('T027/T031/T035: mixed selection generates with execution-window targets and maps failures back to unbridged contract rows', async () => {
    const contractRow = createContractRow();
    const clientRow = createClientRow();

    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [
        buildInvoiceCandidate([contractRow]),
        buildInvoiceCandidate([clientRow]),
      ],
      materializationGaps: [],
      total: 2,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });
    generateInvoicesAsRecurringBillingRunMock.mockResolvedValue({
      runId: 'run-2',
      selectionKey: 'selection-2',
      retryKey: 'retry-2',
      invoicesCreated: 1,
      failedCount: 1,
      failures: [
        {
          billingCycleId: null,
          executionIdentityKey: contractRow.executionIdentityKey,
          executionWindowKind: 'contract_cadence_window',
          errorMessage: 'Contract cadence failure',
        },
      ],
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Zenith Health')).toBeInTheDocument();
    });

    const readyTable = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
    const checkboxes = within(readyTable).getAllByRole('checkbox');
    fireEvent.click(checkboxes[0]!);
    fireEvent.click(checkboxes[1]!);

    fireEvent.click(
      screen.getByRole('button', { name: /Generate invoices \(2\)/i }),
    );

    await waitFor(() => {
      expect(generateInvoicesAsRecurringBillingRunMock).toHaveBeenCalledWith({
        groupedTargets: [
          expect.objectContaining({
            selectorInputs: [contractRow.selectorInput],
          }),
          expect.objectContaining({
            selectorInputs: [clientRow.selectorInput],
          }),
        ],
      });
    });

    await waitFor(() => {
      expect(screen.getByText(/Zenith Health:/i)).toBeInTheDocument();
      expect(screen.getByText(/Contract cadence failure/i)).toBeInTheDocument();
    });
  });

  it('renders translated Fix all guidance for a RECURRING_PERIODS_NOT_MATERIALIZED run failure', async () => {
    const contractRow = createContractRow();

    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [buildInvoiceCandidate([contractRow])],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });
    generateInvoicesAsRecurringBillingRunMock.mockResolvedValue({
      runId: 'run-not-materialized',
      selectionKey: 'run-not-materialized-selection',
      retryKey: 'run-not-materialized-retry',
      invoicesCreated: 0,
      failedCount: 1,
      failures: [
        {
          billingCycleId: null,
          executionIdentityKey: contractRow.executionIdentityKey,
          executionWindowKind: 'contract_cadence_window',
          code: 'RECURRING_PERIODS_NOT_MATERIALIZED',
          params: { periodStart: '2025-02-08', periodEnd: '2025-03-08' },
          errorMessage:
            "Service periods haven't been generated for this billing window yet. Use Fix all on the Automatic invoices page, or regenerate them under Billing > Service periods, then preview again.",
        },
      ],
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Zenith Health')).toBeInTheDocument();
    });

    const readyTable = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
    fireEvent.click(within(readyTable).getAllByRole('checkbox')[0]!);
    fireEvent.click(screen.getByRole('button', { name: /Generate invoices \(1\)/i }));

    await waitFor(() => {
      expect(screen.getByText(/Fix all/i)).toBeInTheDocument();
    });
  });

  it('renders the quote-reference sentence for an UNEXPECTED run failure', async () => {
    const contractRow = createContractRow();

    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [buildInvoiceCandidate([contractRow])],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });
    generateInvoicesAsRecurringBillingRunMock.mockResolvedValue({
      runId: 'run-unexpected',
      selectionKey: 'run-unexpected-selection',
      retryKey: 'run-unexpected-retry',
      invoicesCreated: 0,
      failedCount: 1,
      failures: [
        {
          billingCycleId: null,
          executionIdentityKey: contractRow.executionIdentityKey,
          executionWindowKind: 'contract_cadence_window',
          code: 'UNEXPECTED',
          params: { ref: 'ab12cd34' },
          errorMessage: 'insert into "invoices" failed: raw driver text',
        },
      ],
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Zenith Health')).toBeInTheDocument();
    });

    const readyTable = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
    fireEvent.click(within(readyTable).getAllByRole('checkbox')[0]!);
    fireEvent.click(screen.getByRole('button', { name: /Generate invoices \(1\)/i }));

    await waitFor(() => {
      expect(screen.getByText(/Quote reference ab12cd34/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(/raw driver text/i)).not.toBeInTheDocument();
  });

  it('T083: recurring generation errors for unbridged rows display execution identity when client-name keys are unavailable', async () => {
    const contractRow = {
      ...createContractRow(),
      clientName: '',
    };

    getAvailableRecurringDueWorkMock.mockResolvedValue({
      invoiceCandidates: [buildInvoiceCandidate([contractRow])],
      materializationGaps: [],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });
    generateInvoicesAsRecurringBillingRunMock.mockResolvedValue({
      runId: 'run-identity-fallback',
      selectionKey: 'selection-identity-fallback',
      retryKey: 'retry-identity-fallback',
      invoicesCreated: 0,
      failedCount: 1,
      failures: [
        {
          billingCycleId: null,
          executionIdentityKey: contractRow.executionIdentityKey,
          executionWindowKind: 'contract_cadence_window',
          errorMessage: 'Execution-window keyed failure',
        },
      ],
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    // The collapsed group row surfaces the contract line name (client name is
    // empty here; cadence copy only renders on expanded member rows now).
    await waitFor(() => {
      expect(screen.getByText('Managed Services')).toBeInTheDocument();
    });

    const readyTable = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
    fireEvent.click(within(readyTable).getAllByRole('checkbox')[0]!);
    fireEvent.click(
      screen.getByRole('button', { name: /Generate invoices \(1\)/i }),
    );

    await waitFor(() => {
      expect(screen.getAllByText(new RegExp(contractRow.executionIdentityKey, 'i')).length).toBeGreaterThan(0);
      expect(screen.getByText(/Execution-window keyed failure/i)).toBeInTheDocument();
    });
  });

  it('T028: pagination changes clear execution-window-based selection state before the next page loads', async () => {
    getAvailableRecurringDueWorkMock
      .mockResolvedValueOnce({
        invoiceCandidates: [buildInvoiceCandidate([createClientRow()])],
        materializationGaps: [],
        total: 2,
        page: 1,
        pageSize: 10,
        totalPages: 2,
      })
      .mockResolvedValueOnce({
        invoiceCandidates: [buildInvoiceCandidate([createContractRow()])],
        materializationGaps: [],
        total: 2,
        page: 2,
        pageSize: 10,
        totalPages: 2,
      });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Acme Co')).toBeInTheDocument();
    });

    const readyTable = screen.getAllByTestId('automatic-invoices-table').at(-1)!;
    const checkboxes = within(readyTable).getAllByRole('checkbox');
    fireEvent.click(checkboxes[0]!);

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /Generate invoices \(1\)/i }),
      ).not.toBeDisabled();
    });

    fireEvent.click(screen.getAllByRole('button', { name: /Next Page/i })[0]!);

    await waitFor(() => {
      expect(getAvailableRecurringDueWorkMock).toHaveBeenCalledWith({
        page: 2,
        pageSize: 10,
        dateRange: {
          from: undefined,
          to: expect.any(String),
        },
      });
    });

    // Selection cleared: the redesigned summary bar returns to its resting
    // hint and the Generate action disappears entirely.
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /Generate invoices/i })).toBeNull();
    });
  });

  it('T035/T036/T053/T058: recurring invoice history renders a contract-cadence row without a billing_cycle_id and shows service-period-backed reverse copy', async () => {
    getRecurringInvoiceHistoryPaginatedMock.mockResolvedValue({
      rows: [createInvoicedContractRow()],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('INV-2001')).toBeInTheDocument();
    });

    expect(screen.getByText('Recurring invoice history')).toBeInTheDocument();
    expect(screen.queryByText('Already Invoiced')).toBeNull();
    expect(screen.getAllByText('Contract anniversary').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Service-period-backed').length).toBeGreaterThan(0);
    expect(screen.getAllByText('2025-03-08 to 2025-04-08').length).toBeGreaterThan(0);
    expect(screen.getAllByText('2025-04-08 to 2025-05-08').length).toBeGreaterThan(0);

    fireEvent.click(screen.getAllByRole('button', { name: /open menu/i }).at(-1)!);
    fireEvent.click(screen.getByText('Reverse invoice'));

    await waitFor(() => {
      expect(screen.queryByText('Reverse Billing Cycle')).toBeNull();
      expect(screen.getByText(/without requiring client-cycle bridge metadata/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Yes, reverse invoice/i }));

    await waitFor(() => {
      expect(reverseRecurringInvoiceMock).toHaveBeenCalledWith({
        invoiceId: 'invoice-contract-1',
        billingCycleId: null,
      });
    });
  });

  it('renders a bridged client-cadence history row and deletes it through the billing-cycle-compatible wrapper', async () => {
    getRecurringInvoiceHistoryPaginatedMock.mockResolvedValue({
      rows: [createInvoicedClientRow()],
      total: 1,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    });

    render(<AutomaticInvoices onGenerateSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('INV-1001')).toBeInTheDocument();
    });

    fireEvent.click(screen.getAllByRole('button', { name: /open menu/i }).at(-1)!);
    fireEvent.click(screen.getByText('Delete invoice'));

    await waitFor(() => {
      expect(screen.getByText(/linked client cadence bridge record will also be deleted/i)).toBeInTheDocument();
    });

    fireEvent.click(document.getElementById('delete-recurring-invoice-confirmation-confirm')!);

    await waitFor(() => {
      expect(hardDeleteRecurringInvoiceMock).toHaveBeenCalledWith({
        invoiceId: 'invoice-client-1',
        billingCycleId: 'cycle-2025-03',
      });
    });
  });
});
