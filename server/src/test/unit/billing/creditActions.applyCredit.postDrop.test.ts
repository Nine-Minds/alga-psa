import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createTenantKnex: vi.fn(),
  withTransaction: vi.fn(),
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
    scoped: (t: string) => conn(t),
    subquery: (t: string) => conn(t),
    parentScopedTable: (t: string) => conn(t),
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
    tenantJoinSubquery: (q: any, sub: any, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(sub) ?? q) : (q.join?.(sub) ?? q),
    tenantWhereColumn: (q: any) => q,
  }),
  createTenantKnex: mocks.createTenantKnex,
  withTransaction: mocks.withTransaction,
  auditLog: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: unknown) => fn,
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(() => true),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@shared/workflow/streams/domainEventBuilders/creditNoteEventBuilders', () => ({
  buildCreditNoteAppliedPayload: vi.fn(),
  buildCreditNoteCreatedPayload: vi.fn(),
}));

vi.mock('../../../../../packages/billing/src/actions/invoiceGeneration', () => ({
  generateInvoiceNumber: vi.fn(async () => 'INV-001'),
}));

vi.mock('../../../../../packages/billing/src/models/clientContractLine', () => ({
  default: {},
}));

vi.mock('../../../../../packages/billing/src/lib/algapayLinkedRecords', () => ({
  assertNotLinkedRefundNote: vi.fn(async () => undefined),
  LinkedRefundNoteError: class extends Error {},
}));

vi.mock('../../../../../packages/billing/src/lib/authHelpers', () => ({
  getAnalyticsAsync: vi.fn(async () => null),
}));

vi.mock('../../../../../packages/billing/src/models/invoice', () => ({
  default: {
    getById: vi.fn(async () => null),
  },
}));

import { applyCreditToInvoice } from '../../../../../packages/billing/src/actions/creditActions';

type Row = Record<string, any>;

function createCreditApplicationTrx(options: {
  invoice?: Partial<Row>;
  creditEntries?: Row[];
  transactions?: Row[];
} = {}) {
  const state = {
    invoice: {
      invoice_id: 'invoice-1',
      tenant: 'tenant-1',
      client_id: 'client-1',
      credit_applied: 0,
      currency_code: 'USD',
      total_amount: 10000,
      subtotal: 10000,
      tax: 0,
      ...options.invoice,
    },
    client: {
      client_id: 'client-1',
      tenant: 'tenant-1',
      credit_balance: 5000,
      updated_at: null as string | null,
    },
    creditEntries: options.creditEntries ?? [
      {
        credit_id: 'credit-1',
        tenant: 'tenant-1',
        client_id: 'client-1',
        remaining_amount: 5000,
        transaction_id: 'tx-credit-1',
        is_expired: false,
        currency_code: 'USD',
        expiration_date: null,
        created_at: '2025-01-01T00:00:00.000Z',
      },
    ],
    transactions: [...(options.transactions ?? [])] as Row[],
    allocations: [] as Row[],
  };

  const RAW = Symbol('knex.raw');

  const trx: any = (tableName: string) => {
    if (tableName === 'client_contract_lines') {
      throw new Error('relation "client_contract_lines" does not exist');
    }

    if (tableName === 'invoices') {
      const builder: any = {
        where: vi.fn((_criteria: any) => builder),
        select: vi.fn((_columns: any) => builder),
        forUpdate: vi.fn(() => builder),
        first: vi.fn(async () => state.invoice),
        update: vi.fn(async (payload: Row) => {
          // Source updates only credit_applied via trx.raw('COALESCE(credit_applied, 0) + ?')
          // Invoice totals are intentionally immutable after finalization.
          const next = { ...state.invoice };
          for (const [column, value] of Object.entries(payload)) {
            if (value && typeof value === 'object' && (value as any)[RAW]) {
              next[column] = Number(next[column] ?? 0) + Number((value as any).amount);
            } else {
              next[column] = value;
            }
          }
          state.invoice = next;
          return 1;
        }),
      };
      return builder;
    }

    if (tableName === 'credit_allocations') {
      const builder: any = {
        where: vi.fn((_criteria: any) => builder),
        sum: vi.fn(() => builder),
        first: vi.fn(async () => ({ total_applied: 0 })),
        insert: vi.fn(async (payload: Row) => {
          state.allocations.push(payload);
          return [payload];
        }),
      };
      return builder;
    }

    if (tableName === 'invoice_payments') {
      const builder: any = {
        where: vi.fn(() => builder),
        sum: vi.fn(() => builder),
        first: vi.fn(async () => ({ total: 0 })),
      };
      return builder;
    }

    if (tableName === 'clients') {
      const builder: any = {
        where: vi.fn((_criteria: any) => builder),
        select: vi.fn(async () => [state.client]),
        update: vi.fn(async (payload: Row) => {
          state.client = {
            ...state.client,
            ...payload,
          };
          return 1;
        }),
      };
      return builder;
    }

    if (tableName === 'credit_tracking') {
      let summing = false;
      let targetCreditId: string | undefined;
      const builder: any = {
        where: vi.fn((criteriaOrColumn: any, _value?: any, _extra?: any) => {
          if (criteriaOrColumn && typeof criteriaOrColumn === 'object' && typeof criteriaOrColumn.credit_id === 'string') {
            targetCreditId = criteriaOrColumn.credit_id;
          }
          return builder;
        }),
        andWhere: vi.fn((_criteriaOrColumn: any, _value?: any, _extra?: any) => builder),
        whereNot: vi.fn(() => builder),
        whereNull: vi.fn(() => builder),
        clone: vi.fn(() => trx(tableName)),
        whereIn: vi.fn(() => builder),
        orderBy: vi.fn(() => builder),
        forUpdate: vi.fn(() => builder),
        // The stable-order lock read (whereIn → orderBy → forUpdate → select)
        // resolves through the thenable below to the same credit entries.
        select: vi.fn(() => builder),
        sum: vi.fn(() => { summing = true; return builder; }),
        first: vi.fn(async () =>
          summing
            ? { total: state.creditEntries.reduce((acc, row) => acc + Number(row.remaining_amount), 0) }
            : undefined,
        ),
        then: (resolve: (value: Row[]) => unknown, reject?: (reason: unknown) => unknown) =>
          Promise.resolve(state.creditEntries).then(resolve, reject),
        [Symbol.asyncIterator]: undefined,
        update: vi.fn(async (payload: Row) => {
          const index = targetCreditId
            ? state.creditEntries.findIndex((row) => row.credit_id === targetCreditId)
            : 0;
          if (index >= 0) {
            state.creditEntries[index] = {
              ...state.creditEntries[index],
              ...payload,
            };
          }
          return 1;
        }),
      };
      return builder;
    }

    if (tableName === 'transactions') {
      let whereCriteria: Row | null = null;
      let whereInFilter: { column: string; values: unknown[] } | null = null;
      const matchingTransactions = () => {
        if (whereInFilter) {
          const allowed = new Set(whereInFilter.values);
          return state.transactions.filter((row) => allowed.has(row[whereInFilter!.column]));
        }
        if (whereCriteria) {
          return state.transactions.filter((row) =>
            Object.entries(whereCriteria ?? {}).every(([key, value]) => row[key] === value),
          );
        }
        return state.transactions;
      };
      const builder: any = {
        insert: vi.fn((payload: Row) => {
          const inserted = {
            ...payload,
            transaction_id: payload.transaction_id ?? 'tx-apply-1',
          };
          state.transactions.push(inserted);
          return {
            returning: vi.fn(async () => [inserted]),
          };
        }),
        where: vi.fn((criteria: Row) => {
          whereCriteria = criteria;
          return builder;
        }),
        whereIn: vi.fn((column: string, values: unknown[]) => {
          whereInFilter = { column, values };
          return builder;
        }),
        select: vi.fn((_columns: any) => builder),
        first: vi.fn(async () => matchingTransactions()[0] ?? null),
        then: (resolve: (value: Row[]) => unknown, reject?: (reason: unknown) => unknown) =>
          Promise.resolve(matchingTransactions()).then(resolve, reject),
        update: vi.fn(async (payload: Row) => {
          const index = state.transactions.findIndex((row) =>
            Object.entries(whereCriteria ?? {}).every(([key, value]) => row[key] === value),
          );
          if (index >= 0) {
            state.transactions[index] = {
              ...state.transactions[index],
              ...payload,
            };
          }
          return 1;
        }),
      };
      return builder;
    }

    if (tableName === 'client_billing_settings') {
      // No client-specific draw-down override: policy falls back to defaults.
      const builder: any = {
        where: vi.fn(() => builder),
        first: vi.fn(async () => undefined),
      };
      return builder;
    }

    if (tableName === 'default_billing_settings') {
      // No tenant default row: resolver keeps its behavior-preserving defaults.
      const builder: any = {
        where: vi.fn(() => builder),
        first: vi.fn(async () => undefined),
      };
      return builder;
    }

    if (tableName === 'invoice_charges') {
      // A single unrestricted charge covering the invoice total, so the eligible
      // amount does not clamp the requested credit in this scenario.
      const builder: any = {
        where: vi.fn(() => builder),
        whereIn: vi.fn(() => builder),
        select: vi.fn(async () => [
          {
            total_price: 10000,
            net_amount: 10000,
            service_id: null,
            client_contract_id: null,
          },
        ]),
      };
      return builder;
    }

    if (tableName === 'algapay_invoice_delegations') {
      // Non-delegated invoice: canonical delegation mutation guard is a no-op.
      const builder: any = {
        where: vi.fn(() => builder),
        forUpdate: vi.fn(() => builder),
        first: vi.fn(async () => undefined),
      };
      return builder;
    }

    throw new Error(`Unexpected table ${tableName}`);
  };

  trx.raw = vi.fn((_sql: string, bindings?: any[]) => ({
    [RAW]: true,
    amount: Array.isArray(bindings) ? bindings[0] : bindings,
  }));

  return { trx, state };
}

describe('credit application post-drop behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('applies client credit without querying client_contract_lines in a migrated schema', async () => {
    const { trx, state } = createCreditApplicationTrx();
    // The public action verifies invoice ownership before opening the
    // transaction, so expose the same callable query double as the Knex pool.
    mocks.createTenantKnex.mockResolvedValue({ knex: trx });
    mocks.withTransaction.mockImplementation(async (_knex: unknown, callback: (trx: unknown) => unknown) =>
      callback(trx),
    );

    await expect(
      applyCreditToInvoice(
        { user_id: 'user-1' } as any,
        { tenant: 'tenant-1' } as any,
        'client-1',
        'invoice-1',
        3000,
      ),
    ).resolves.toBeUndefined();

    // The client cache column no longer exists; the balance is derived from
    // credit_tracking, so the mock client row must be untouched.
    expect(state.client.credit_balance).toBe(5000);
    expect(state.client.updated_at).toBeNull();
    expect(state.invoice.credit_applied).toBe(3000);
    // Invoice totals are immutable after finalization; only credit_applied moves
    // (balance due is derived as total − credit − payments).
    expect(state.invoice.total_amount).toBe(10000);
    expect(state.allocations).toHaveLength(1);
    expect(state.transactions).toHaveLength(1);
    expect(state.transactions[0].related_transaction_id).toBe('tx-credit-1');
  });

  it('rejects a client that does not own the invoice without applying credit', async () => {
    const { trx, state } = createCreditApplicationTrx();
    mocks.createTenantKnex.mockResolvedValue({ knex: trx });

    await expect(
      applyCreditToInvoice(
        { user_id: 'user-1' } as any,
        { tenant: 'tenant-1' } as any,
        'another-client',
        'invoice-1',
        3000,
      ),
    ).rejects.toThrow('Credit client does not own the invoice');

    expect(state.invoice.credit_applied).toBe(0);
    expect(state.creditEntries[0].remaining_amount).toBe(5000);
    expect(state.allocations).toHaveLength(0);
    expect(state.transactions).toHaveLength(0);
  });

  it('prefers matching project_deposit credit over unrestricted credit and excludes other-project deposits', async () => {
    const { trx, state } = createCreditApplicationTrx({
      invoice: { project_id: 'project-a' },
      creditEntries: [
        {
          credit_id: 'credit-unrestricted',
          tenant: 'tenant-1',
          client_id: 'client-1',
          remaining_amount: 4000,
          transaction_id: 'tx-unrestricted',
          is_expired: false,
          currency_code: 'USD',
          expiration_date: null,
          created_at: '2025-01-01T00:00:00.000Z',
        },
        {
          credit_id: 'credit-other-project',
          tenant: 'tenant-1',
          client_id: 'client-1',
          remaining_amount: 5000,
          transaction_id: 'tx-other-project',
          is_expired: false,
          currency_code: 'USD',
          expiration_date: null,
          created_at: '2025-01-02T00:00:00.000Z',
        },
        {
          credit_id: 'credit-project-a',
          tenant: 'tenant-1',
          client_id: 'client-1',
          remaining_amount: 2500,
          transaction_id: 'tx-project-a',
          is_expired: false,
          currency_code: 'USD',
          expiration_date: null,
          created_at: '2025-01-03T00:00:00.000Z',
        },
      ],
      transactions: [
        {
          transaction_id: 'tx-unrestricted',
          invoice_id: null,
          metadata: null,
        },
        {
          transaction_id: 'tx-other-project',
          invoice_id: null,
          metadata: JSON.stringify({
            project_billing_credit_kind: 'project_deposit',
            project_id: 'project-b',
          }),
        },
        {
          transaction_id: 'tx-project-a',
          invoice_id: null,
          metadata: {
            project_billing_credit_kind: 'project_deposit',
            project_id: 'project-a',
          },
        },
      ],
    });
    mocks.createTenantKnex.mockResolvedValue({ knex: trx });
    mocks.withTransaction.mockImplementation(async (_knex: unknown, callback: (trx: unknown) => unknown) =>
      callback(trx),
    );

    await expect(
      applyCreditToInvoice(
        { user_id: 'user-1' } as any,
        { tenant: 'tenant-1' } as any,
        'client-1',
        'invoice-1',
        3000,
      ),
    ).resolves.toBeUndefined();

    expect(state.invoice.credit_applied).toBe(3000);
    // Matching project-a deposit ($25.00) is drawn first, then $5.00 from unrestricted credit;
    // project-b deposit ($50.00) stays untouched.
    expect(state.creditEntries.find((c) => c.credit_id === 'credit-project-a')?.remaining_amount).toBe(0);
    expect(state.creditEntries.find((c) => c.credit_id === 'credit-unrestricted')?.remaining_amount).toBe(3500);
    expect(state.creditEntries.find((c) => c.credit_id === 'credit-other-project')?.remaining_amount).toBe(5000);
    const appTx = state.transactions.find((t) => t.type === 'credit_application');
    expect(appTx?.metadata?.applied_credits).toEqual([
      { creditId: 'credit-project-a', amount: 2500, transactionId: 'tx-project-a' },
      { creditId: 'credit-unrestricted', amount: 500, transactionId: 'tx-unrestricted' },
    ]);
  });
});
