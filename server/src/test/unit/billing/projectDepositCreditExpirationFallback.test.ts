import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CREDIT_EXPIRATION_DAYS } from '@alga-psa/shared/billingClients/billingSettingsDefaults';

type Row = Record<string, any>;

function normalizeTable(tableName: string): string {
  return tableName.split(/\s+as\s+/i)[0].trim();
}

function normalizeColumn(column: string): string {
  return column.replace(/^.*\./, '').trim();
}

function createMockDb() {
  const tables: Record<string, Row[]> = {
    invoices: [],
    invoice_charges: [],
    transactions: [],
    credit_tracking: [],
    invoice_payments: [],
    clients: [],
    client_billing_settings: [],
    default_billing_settings: [],
    project_billing_schedule_entries: [],
    project_billing_configs: [],
    hour_blocks: [],
  };

  const tx = ((tableName: string) => {
    const baseTable = normalizeTable(tableName);
    const rows = tables[baseTable] ?? [];
    let filteredRows = [...rows];
    let joinedDeposits = false;

    const builder: any = {
      join(joinedTable: string) {
        if (normalizeTable(joinedTable) === 'project_billing_configs') {
          joinedDeposits = true;
        }
        return builder;
      },
      leftJoin() {
        return builder;
      },
      where(criteria: Record<string, any> | string, value?: any) {
        if (typeof criteria === 'string') {
          filteredRows = filteredRows.filter((row) => row[normalizeColumn(criteria)] === value);
          return builder;
        }
        filteredRows = filteredRows.filter((row) =>
          Object.entries(criteria).every(([key, expected]) => {
            const col = normalizeColumn(key);
            if (joinedDeposits && key === 'config.deposit_treatment') {
              const cfg = tables.project_billing_configs.find((c) => c.config_id === row.config_id);
              return cfg?.deposit_treatment === expected;
            }
            return row[col] === undefined ? true : row[col] === expected;
          }),
        );
        return builder;
      },
      whereNotNull(column: string) {
        filteredRows = filteredRows.filter((row) => row[normalizeColumn(column)] != null);
        return builder;
      },
      whereIn(column: string, subquery: { selectedValues(): unknown[] }) {
        const values = new Set(subquery.selectedValues());
        filteredRows = filteredRows.filter((row) => values.has(row[normalizeColumn(column)]));
        return builder;
      },
      whereRaw() {
        // Used for idempotency check against existing project_deposit credit transactions
        filteredRows = [];
        return builder;
      },
      select(column?: string) {
        if (column) {
          builder.selectedValues = () => filteredRows.map((row) => row[normalizeColumn(column)]);
        }
        return builder;
      },
      sum(expr: string | Record<string, string>) {
        if (typeof expr === 'string') {
          const [column, alias = column] = expr.split(/\s+as\s+/i);
          const total = filteredRows.reduce((acc, row) => acc + Number(row[normalizeColumn(column)] ?? 0), 0);
          filteredRows = [{ [alias]: total }];
        } else if (joinedDeposits) {
          filteredRows = filteredRows.map((entry) => {
            const cfg = tables.project_billing_configs.find((c) => c.config_id === entry.config_id);
            const charge = tables.invoice_charges.find((ch) => ch.item_id === entry.invoice_charge_id);
            return {
              project_id: cfg?.project_id,
              amount: Number(charge?.net_amount ?? 0),
            };
          });
        }
        return builder;
      },
      groupBy() {
        return builder;
      },
      orderBy() {
        return builder;
      },
      forUpdate() {
        return builder;
      },
      async first() {
        return filteredRows[0];
      },
      async update(payload: Row) {
        for (const row of filteredRows) {
          Object.assign(row, payload);
        }
        return filteredRows.length;
      },
      async insert(payload: Row) {
        rows.push(payload);
        return [payload];
      },
      then(onFulfilled: any, onRejected: any) {
        return Promise.resolve(filteredRows).then(onFulfilled, onRejected);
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
    getAvailableCredit: vi.fn(async () => 0),
    applyCreditToInvoice: vi.fn(async () => undefined),
    validateInvoiceFinalization: vi.fn(async () => ({ canFinalize: true })),
    validateInvoiceFinalizationInternal: vi.fn(async () => ({ canFinalize: true })),
    publishWorkflowEvent: vi.fn(async () => undefined),
    getInvoiceById: vi.fn(async () => null),
  };
});

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, tenant: string) => ({
    table: (t: string) => conn(t).where({ tenant }),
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

// Keep the REAL resolveCreditExpirationDate so we test the actual fallback path end-to-end
vi.mock('../../../../../packages/billing/src/actions/creditActions', async () => {
  const { resolveCreditExpirationDate } = await import(
    '../../../../../packages/billing/src/lib/creditExpirationDate'
  );
  return {
    applyCreditToInvoiceInternal: mocks.applyCreditToInvoice,
    resolveCreditExpirationDate,
    resolveCreditDrawdownPolicy: vi.fn(async () => ({
      autoApplyEnabled: false,
      applicationOrder: 'expiration_first',
      eligibleServiceTypeIds: null,
      serviceTypeRestrictionMode: 'all',
    })),
  };
});

vi.mock('../../../../../packages/billing/src/lib/creditBalance', () => ({
  getAvailableCredit: mocks.getAvailableCredit,
}));

vi.mock('../../../../../packages/billing/src/actions/taxSourceActions', () => ({
  validateInvoiceFinalization: mocks.validateInvoiceFinalization,
  validateInvoiceFinalizationInternal: mocks.validateInvoiceFinalizationInternal,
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

vi.mock('../../../../../packages/billing/src/services/accountingSync/syncProducers', () => ({
  enqueueInvoiceAutoExport: vi.fn(async () => undefined),
}));

vi.mock('../../../../../packages/billing/src/services/autopayBridge', () => ({
  startInvoiceAutopay: vi.fn(async () => undefined),
}));

const { finalizeInvoiceWithKnex } = await import(
  '../../../../../packages/billing/src/actions/invoiceModification'
);

function seedProjectDepositInvoice() {
  mocks.db.tables.clients.push({
    tenant: 'tenant-1',
    client_id: 'client-1',
  });
  mocks.db.tables.invoices.push({
    tenant: 'tenant-1',
    invoice_id: 'inv-deposit-1',
    client_id: 'client-1',
    invoice_number: 'INV-DEP-1',
    status: 'draft',
    total_amount: 50000,
    subtotal: 50000,
    tax: 0,
    credit_applied: 0,
    currency_code: 'USD',
    is_prepayment: false,
    billing_profile_id: null,
  });
  mocks.db.tables.invoice_charges.push({
    tenant: 'tenant-1',
    item_id: 'charge-dep-1',
    invoice_id: 'inv-deposit-1',
    net_amount: 50000,
  });
  mocks.db.tables.project_billing_configs.push({
    tenant: 'tenant-1',
    config_id: 'cfg-1',
    project_id: 'project-1',
    deposit_treatment: 'credit',
  });
  mocks.db.tables.project_billing_schedule_entries.push({
    tenant: 'tenant-1',
    schedule_entry_id: 'entry-1',
    config_id: 'cfg-1',
    invoice_id: 'inv-deposit-1',
    invoice_charge_id: 'charge-dep-1',
    entry_type: 'deposit',
    status: 'invoiced',
  });
}

describe('project deposit credit issuance expiration fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));

    for (const rows of Object.values(mocks.db.tables)) {
      rows.length = 0;
    }
    seedProjectDepositInvoice();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('applies the canonical 365-day expiration default when neither client nor tenant settings row exists', async () => {
    await finalizeInvoiceWithKnex('inv-deposit-1', mocks.db.tx, 'tenant-1', 'user-1');

    const expectedExpiration = new Date('2026-06-01T12:00:00.000Z');
    expectedExpiration.setDate(expectedExpiration.getDate() + DEFAULT_CREDIT_EXPIRATION_DAYS);

    const creditTx = mocks.db.tables.transactions.find((t) => t.type === 'credit_issuance');
    expect(creditTx).toBeDefined();
    expect(creditTx?.expiration_date).toBe(expectedExpiration.toISOString());

    const trackingRow = mocks.db.tables.credit_tracking[0];
    expect(trackingRow).toBeDefined();
    expect(trackingRow?.expiration_date).toBe(expectedExpiration.toISOString());
  });

  it('leaves expiration_date null when enable_credit_expiration is explicitly false', async () => {
    mocks.db.tables.default_billing_settings.push({
      tenant: 'tenant-1',
      enable_credit_expiration: false,
      credit_expiration_days: 365,
    });

    await finalizeInvoiceWithKnex('inv-deposit-1', mocks.db.tx, 'tenant-1', 'user-1');

    const creditTx = mocks.db.tables.transactions.find((t) => t.type === 'credit_issuance');
    expect(creditTx).toBeDefined();
    expect(creditTx?.expiration_date).toBeNull();

    const trackingRow = mocks.db.tables.credit_tracking[0];
    expect(trackingRow).toBeDefined();
    expect(trackingRow?.expiration_date).toBeNull();
  });
});
