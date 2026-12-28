import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { writeInvoiceAudit } from '@alga-psa/db';

type Row = Record<string, any>;

function createMockDb() {
  const tables: Record<string, Row[]> = {
    invoices: [],
    transactions: [],
    credit_tracking: [],
    invoice_payments: [],
  };

  const tx = ((tableName: string) => {
    const rows = tables[tableName] ?? [];
    let filteredRows = rows;

    const builder: any = {
      join() { return builder; },
      where(criteria: Record<string, any>) {
        filteredRows = rows.filter((row) =>
          Object.entries(criteria).every(([key, expected]) => row[key] === expected),
        );
        return builder;
      },
      // Prepaid Block owner lookup (alga-2026-0002695): where(...).whereNotNull(...).select(...)
      whereNotNull(column: string) {
        filteredRows = filteredRows.filter((row) => row[column] != null);
        return builder;
      },
      async first() {
        return filteredRows[0] ?? null;
      },
      async update(payload: Row) {
        for (const row of filteredRows) {
          Object.assign(row, payload);
        }
        return filteredRows.length;
      },
      orderBy() {
        return builder;
      },
      // Finalize derives status from net recorded payments (alga-2026-0003329):
      // where(...).sum('amount as total').first()
      sum(expr: string) {
        const [column, alias = column] = expr.split(/\s+as\s+/i);
        const total = filteredRows.reduce((acc, row) => acc + Number(row[column] ?? 0), 0);
        filteredRows = [{ [alias]: total }];
        return builder;
      },
      // hour-block activation hook chain: where(...).orderBy(...).forUpdate().select(...)
      forUpdate() {
        return builder;
      },
      select() {
        return builder;
      },
      // The activation hook awaits the builder itself for the row list.
      then(onFulfilled: any, onRejected: any) {
        return Promise.resolve(filteredRows).then(onFulfilled, onRejected);
      },
      async insert(payload: Row) {
        rows.push(payload);
        return [payload];
      },
    };

    return builder;
  }) as any;

  return { tables, tx };
}

const mocks = vi.hoisted(() => {
  const db = createMockDb();

  return {
    db,
    withTransaction: vi.fn(async (_knex: unknown, callback: (trx: any) => Promise<unknown>) =>
      callback(db.tx),
    ),
    createTenantKnex: vi.fn(async () => ({ knex: db.tx, tenant: 'tenant-1' })),
    getInvoiceAvailableCredit: vi.fn(async () => 0),
    applyCreditToInvoice: vi.fn(async () => undefined),
    validateInvoiceFinalization: vi.fn(async () => ({ canFinalize: true })),
    publishWorkflowEvent: vi.fn(async () => undefined),
    getInvoiceById: vi.fn(async () => null),
  };
});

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
  withTransaction: mocks.withTransaction,
  createTenantKnex: mocks.createTenantKnex,
  writeInvoiceAudit: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => action,
  getSession: vi.fn(async () => null),
}));

vi.mock('../../../../../packages/billing/src/actions/creditActions', () => ({
  applyCreditToInvoiceInternal: mocks.applyCreditToInvoice,
  resolveCreditExpirationDate: vi.fn(async () => undefined),
  resolveCreditDrawdownPolicy: vi.fn(async () => ({
    autoApplyEnabled: true,
    applicationOrder: 'expiration_first',
    eligibleServiceTypeIds: null,
  })),
}));

vi.mock('../../../../../packages/billing/src/lib/creditBalance', () => ({
  getInvoiceAvailableCredit: mocks.getInvoiceAvailableCredit,
}));

vi.mock('../../../../../packages/billing/src/actions/taxSourceActions', () => ({
  validateInvoiceFinalization: mocks.validateInvoiceFinalization,
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: mocks.publishWorkflowEvent,
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/billing/models/invoice', () => ({
  default: {
    getById: mocks.getInvoiceById,
  },
}));

vi.mock('@shared/workflow/streams/domainEventBuilders/creditNoteEventBuilders', () => ({
  buildCreditNoteCreatedPayload: vi.fn((payload) => payload),
  buildCreditNoteVoidedPayload: vi.fn((payload) => payload),
}));

const { finalizeInvoiceWithKnex } = await import(
  '../../../../../packages/billing/src/actions/invoiceModification'
);

describe('invoice finalization kind classification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.db.tables.invoices.length = 0;
    mocks.db.tables.transactions.length = 0;
    mocks.db.tables.credit_tracking.length = 0;
    mocks.validateInvoiceFinalization.mockResolvedValue({ canFinalize: true });
    mocks.getInvoiceAvailableCredit.mockResolvedValue(0);
  });

  it('skips delegated finalization when the locked invoice has a nonzero total', async () => {
    const draft = {
      invoice_id: 'invoice-edited', tenant: 'tenant-1', client_id: 'client-1',
      subtotal: 5000, total_amount: 5000, is_prepayment: true, finalized_at: null,
      status: 'draft', invoice_number: 'INV-1000',
    };
    mocks.db.tables.invoices.push({ ...draft });

    await finalizeInvoiceWithKnex(draft.invoice_id, mocks.db.tx, draft.tenant, 'user-1', {
      requireZeroTotal: true,
    });

    expect(mocks.db.tables.invoices).toEqual([draft]);
    expect(mocks.db.tables.transactions).toEqual([]);
    expect(mocks.db.tables.credit_tracking).toEqual([]);
    expect(writeInvoiceAudit).not.toHaveBeenCalled();
    expect(mocks.applyCreditToInvoice).not.toHaveBeenCalled();
    expect(mocks.publishWorkflowEvent).not.toHaveBeenCalled();
  });

  it('T047: true prepayment invoice behavior still works after explicit invoice-kind classification is introduced', async () => {
    mocks.db.tables.invoices.push({
      invoice_id: 'invoice-prepayment',
      tenant: 'tenant-1',
      client_id: 'client-1',
      subtotal: 5000,
      total_amount: 5000,
      billing_cycle_id: null,
      is_prepayment: true,
      finalized_at: null,
      status: 'draft',
      invoice_number: 'INV-1001',
    });

    await finalizeInvoiceWithKnex('invoice-prepayment', mocks.db.tx, 'tenant-1', 'user-1');

    // Prepayment credit is issued at finalization: ledger + tracking rows
    expect(mocks.db.tables.transactions).toHaveLength(1);
    expect(mocks.db.tables.transactions[0]).toMatchObject({
      type: 'credit_issuance',
      amount: 5000,
      client_id: 'client-1',
      invoice_id: 'invoice-prepayment',
      description: 'Credit issued from prepayment',
    });
    expect(mocks.db.tables.credit_tracking).toHaveLength(1);
    expect(mocks.db.tables.credit_tracking[0]).toMatchObject({
      amount: 5000,
      remaining_amount: 5000,
      client_id: 'client-1',
    });
    expect(mocks.getInvoiceAvailableCredit).not.toHaveBeenCalled();
    expect(mocks.db.tables.invoices[0]).toMatchObject({
      status: 'sent',
      finalized_at: expect.any(String),
    });
  });

  it('uses a prepayment description for the issued credit transaction', async () => {
    mocks.db.tables.invoices.push({
      invoice_id: 'invoice-described-prepayment', tenant: 'tenant-1', client_id: 'client-1',
      subtotal: 5000, total_amount: 5000, is_prepayment: true, finalized_at: null,
      status: 'draft', invoice_number: 'INV-1002', prepayment_description: 'Annual services credit',
    });

    await finalizeInvoiceWithKnex('invoice-described-prepayment', mocks.db.tx, 'tenant-1', 'user-1');

    expect(mocks.db.tables.transactions[0]).toMatchObject({ description: 'Annual services credit' });
  });

  it('T046: invoice modification/finalization does not classify a bridge-less recurring invoice as a prepayment', async () => {
    mocks.db.tables.invoices.push({
      invoice_id: 'invoice-recurring',
      tenant: 'tenant-1',
      client_id: 'client-1',
      subtotal: 9000,
      total_amount: 9000,
      billing_cycle_id: null,
      is_prepayment: false,
      finalized_at: null,
      status: 'draft',
      invoice_number: 'INV-2001',
      billing_profile_id: 'profile-1',
      currency_code: 'CAD',
    });

    await finalizeInvoiceWithKnex('invoice-recurring', mocks.db.tx, 'tenant-1', 'user-1');

    expect(mocks.db.tables.credit_tracking).toHaveLength(0);
    expect(mocks.getInvoiceAvailableCredit).toHaveBeenCalledExactlyOnceWith(
      mocks.db.tx,
      'tenant-1',
      'client-1',
      expect.objectContaining({
        invoice_id: 'invoice-recurring',
        billing_profile_id: 'profile-1',
        currency_code: 'CAD',
        status: 'sent',
      }),
    );
    expect(mocks.applyCreditToInvoice).not.toHaveBeenCalled();
  });

  it('T048: invoice finalization no longer uses billing_cycle_id nullability as a proxy for prepayment classification', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), '../packages/billing/src/actions/invoiceModification.ts'),
      'utf8',
    );

    const classifierSource = fs.readFileSync(
      path.join(process.cwd(), '../packages/billing/src/services/prepaidReplenishmentSettlement.ts'),
      'utf8',
    );

    expect(source).toContain('classifyInvoiceCreditHandling(invoice)');
    expect(classifierSource).toContain('function classifyInvoiceCreditHandling(');
    expect(classifierSource).toContain('invoice?.is_prepayment');
    expect(source).not.toContain('if (invoice && !invoice.billing_cycle_id)');
    expect(classifierSource).not.toContain('if (invoice && !invoice.billing_cycle_id)');
  });
});
