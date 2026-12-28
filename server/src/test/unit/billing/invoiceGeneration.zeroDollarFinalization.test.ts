import { beforeEach, describe, expect, it, vi } from 'vitest';
import { commercialTimeEntryRowFilter } from '../../../../test-utils/commercialTimeEntryMock';
import { buildClientCadenceDueSelectionInput } from '@alga-psa/shared/billingClients/recurringRunExecutionIdentity';
import { ManualInvoiceError } from '../../../../../packages/billing/src/errors/manualInvoiceErrors';

// Step 5 of the charge-attribution chain reads the client's default billing
// profile from the database. These suites mock knex, so the read is stubbed —
// attribution is covered by the resolver unit tests and the profile integration
// suites, which run against a real schema.
vi.mock('@alga-psa/shared/billingClients/billingProfiles', async (importOriginal) =>
  (await import('../../../../test-utils/billingProfileUnitStub')).billingProfilesModuleStub(importOriginal as any));
vi.mock('@alga-psa/shared/billingClients/billingProfileSettings', async (importOriginal) =>
  (await import('../../../../test-utils/billingProfileUnitStub')).billingProfileSettingsModuleStub(importOriginal as any));


type Row = Record<string, any>;

function normalizeTableName(tableName: string): string {
  return tableName.split(/\s+as\s+/i)[0].trim();
}

function normalizeColumn(column: string): string {
  return column.replace(/^.*\./, '').replace(/\s+as\s+.*$/i, '').trim();
}

function buildClientCadenceServicePeriodRow(overrides: Row = {}): Row {
  return {
    record_id: 'rsp-client-1',
    tenant: 'tenant-1',
    cadence_owner: 'client',
    obligation_id: 'contract-line-1',
    // This query stub supplies joined rows, including the contract owner.
    owner_client_id: 'client-1',
    client_id: 'client-1',
    schedule_key: 'schedule:tenant-1:contract-line-1:client:advance',
    period_key: 'period:2025-02-01:2025-03-01',
    service_period_start: '2025-02-01',
    service_period_end: '2025-03-01',
    invoice_window_start: '2025-02-01',
    invoice_window_end: '2025-03-01',
    lifecycle_state: 'generated',
    revision: 1,
    invoice_id: null,
    ...overrides,
  };
}

function createQueryBuilder(rows: Row[], tableName: string) {
  let resultRows = [...rows];
  let insertedRow: Row | null = null;

  // Columns sourced from joined tables are not present on the base-table rows;
  // treat filters on missing columns as pass-through.
  const matchesValue = (row: Row, column: string, expected: any) => {
    const value = row[normalizeColumn(column)];
    return value === undefined ? true : value === expected;
  };

  const applyWhere = (...args: any[]) => {
    if (typeof args[0] === 'function') {
      // Grouped where callbacks are treated as pass-through in this stub.
      return builder;
    }
    if (typeof args[0] === 'object' && args[0] !== null) {
      const criteria: Record<string, any> = args[0];
      resultRows = resultRows.filter((row) =>
        Object.entries(criteria).every(([key, expected]) => matchesValue(row, key, expected)),
      );
      return builder;
    }
    if (args.length === 2) {
      resultRows = resultRows.filter((row) => matchesValue(row, args[0], args[1]));
      return builder;
    }
    // (column, operator, value) form — only equality is meaningful for this stub.
    if (args.length === 3 && args[1] === '=') {
      resultRows = resultRows.filter((row) => matchesValue(row, args[0], args[2]));
    }
    return builder;
  };

  const builder: any = {
    where: vi.fn(applyWhere),
    andWhere: vi.fn(applyWhere),
    whereNotNull: vi.fn((column: string) => {
      resultRows = resultRows.filter((row) => row[normalizeColumn(column)] != null);
      return builder;
    }),
    whereNull: vi.fn((column: string) => {
      resultRows = resultRows.filter((row) => row[normalizeColumn(column)] == null);
      return builder;
    }),
    whereIn: vi.fn((column: string, values: any[]) => {
      resultRows = resultRows.filter((row) => {
        const value = row[normalizeColumn(column)];
        return value === undefined ? true : values.includes(value);
      });
      return builder;
    }),
    whereNotIn: vi.fn((column: string, values: any[]) => {
      resultRows = resultRows.filter((row) => {
        const value = row[normalizeColumn(column)];
        return value === undefined ? true : !values.includes(value);
      });
      return builder;
    }),
    whereRaw: vi.fn((sql: string) => {
      const commercialOnly = commercialTimeEntryRowFilter(sql);
      if (!commercialOnly) throw new Error(`Unsupported whereRaw expression: ${sql}`);
      resultRows = resultRows.filter(commercialOnly);
      return builder;
    }),
    modify: vi.fn((callback: (qb: any) => void) => {
      callback(builder);
      return builder;
    }),
    select: vi.fn(() => builder),
    distinct: vi.fn(() => builder),
    first: vi.fn(async () => resultRows[0]),
    join: vi.fn(() => builder),
    leftJoin: vi.fn(() => builder),
    // The ticket→project resolver is joined as raw SQL (alga-2026-0002622).
    joinRaw: vi.fn(() => builder),
    orderBy: vi.fn(() => builder),
    update: vi.fn(async (values: Row) => {
      const error = mocks.updateErrors[tableName];
      if (error) throw error;
      resultRows.forEach((row) => Object.assign(row, values));
      return resultRows.length;
    }),
    delete: vi.fn(async () => {
      const deletedCount = resultRows.length;
      for (const row of resultRows) {
        const index = rows.indexOf(row);
        if (index !== -1) rows.splice(index, 1);
      }
      resultRows = [];
      return deletedCount;
    }),
    insert: vi.fn((payload: Row) => {
      insertedRow = {
        invoice_id: payload.invoice_id ?? 'invoice-created',
        ...payload,
      };
      rows.push(insertedRow);
      resultRows = [insertedRow];
      return builder;
    }),
    returning: vi.fn(async () => {
      const error = mocks.insertErrors[tableName]?.shift();
      if (error) throw error;
      return insertedRow ? [insertedRow] : [];
    }),
    raw: vi.fn((sql: string) => sql),
    then: (resolve: (value: Row[]) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(resultRows).then(resolve, reject),
  };

  return builder;
}

const mocks = vi.hoisted(() => {
  const rowsByTable: Record<string, Row[]> = {
    client_billing_profiles: [{
      billing_profile_id: 'unit-test-default-billing-profile',
      tenant: 'tenant-1',
      client_id: 'client-1',
      is_default: true,
      is_active: true,
    }],
    client_billing_cycles: [
      {
        billing_cycle_id: 'cycle-1',
        tenant: 'tenant-1',
        client_id: 'client-1',
        effective_date: '2025-02-01',
      },
    ],
    clients: [
      {
        client_id: 'client-1',
        tenant: 'tenant-1',
        client_name: 'Acme Corp',
      },
    ],
    invoices: [],
    recurring_service_periods: [buildClientCadenceServicePeriodRow()],
    client_billing_settings: [
      {
        client_id: 'client-1',
        tenant: 'tenant-1',
        zero_dollar_invoice_handling: 'finalized',
      },
    ],
    default_billing_settings: [],
    ticket_materials: [],
    project_materials: [],
  };

  const updateErrors = {} as Record<string, Error>;
  const knex = vi.fn((tableName: string) =>
    createQueryBuilder(rowsByTable[normalizeTableName(tableName)] ?? [], normalizeTableName(tableName)),
  ) as any;
  knex.raw = vi.fn((sql: string, bindings: unknown[] = []) => {
    if (!sql.startsWith('UPDATE ticket_materials AS source')) return sql;
    if (updateErrors.ticket_materials) throw updateErrors.ticket_materials;
    // The tenant filter below only mirrors production if the SQL carries it.
    if (!/WHERE source\.tenant = \?/.test(sql)) throw new Error('Ticket material claim SQL is missing its tenant predicate.');

    const [invoiceId, claimedAt, updatedAt] = bindings;
    const tenant = bindings.at(-1);
    const claimBindings = bindings.slice(3, -1);
    const claimedRows: Array<{ source_id: string }> = [];
    for (let index = 0; index < claimBindings.length; index += 7) {
      const [sourceId, sourceUpdatedAt, clientId, serviceId, quantity, rate, currencyCode] =
        claimBindings.slice(index, index + 7);
      const row = rowsByTable.ticket_materials.find((candidate) =>
        candidate.ticket_material_id === sourceId &&
        candidate.tenant === tenant &&
        candidate.updated_at === sourceUpdatedAt &&
        candidate.is_billed === false &&
        (clientId == null || candidate.client_id === clientId) &&
        (serviceId == null || candidate.service_id === serviceId) &&
        (quantity == null || candidate.quantity === quantity) &&
        (rate == null || candidate.rate === rate) &&
        (currencyCode == null || candidate.currency_code === currencyCode),
      );
      if (!row) continue;

      Object.assign(row, {
        is_billed: true,
        billed_invoice_id: invoiceId,
        billed_at: claimedAt,
        updated_at: updatedAt,
      });
      claimedRows.push({ source_id: String(sourceId) });
    }

    return { rows: claimedRows };
  });
  const calculateBilling = vi.fn(async () => ({
    charges: [
      {
        type: 'fixed',
        serviceName: 'Managed Support',
        rate: 0,
        total: 0,
        quantity: 1,
        client_contract_line_id: 'contract-line-1',
        servicePeriodStart: '2025-02-01',
        servicePeriodEnd: '2025-03-01',
        billingTiming: 'advance',
      },
    ],
    discounts: [],
    adjustments: [],
    totalAmount: 0,
    finalAmount: 0,
    currency_code: 'USD',
  }));

  const committedTransactions: Array<Record<string, Row[]>> = [];
  return {
    committedTransactions,
    insertErrors: {} as Record<string, Error[]>,
    updateErrors,
    rowsByTable,
    knex,
    createTenantKnex: vi.fn(async () => ({ knex })),
    withTransaction: vi.fn(async (_knex: unknown, callback: (trx: any) => Promise<unknown>) => {
      const snapshot = structuredClone(rowsByTable);
      try {
        const result = await callback(knex);
        committedTransactions.push(structuredClone(rowsByTable));
        return result;
      } catch (error) {
        for (const [table, rows] of Object.entries(snapshot)) {
          rowsByTable[table].splice(0, rowsByTable[table].length, ...rows);
        }
        throw error;
      }
    }),
    validateClientBillingEmail: vi.fn(async () => ({ valid: true })),
    getClientDetails: vi.fn(async () => ({
      client_id: 'client-1',
      client_name: 'Acme Corp',
      tax_region: 'US-WA',
    })),
    calculateAndDistributeTax: vi.fn(async () => 0),
    claimRecurringServicePeriodsForSelectionInputs: vi.fn(async () => undefined),
    persistInvoiceCharges: vi.fn(async () => 0),
    reconcileAutomaticInvoiceAdjustments: vi.fn(async () => ({ automaticDiscountAmount: 0 })),
    updateInvoiceTotalsAndRecordTransaction: vi.fn(async () => undefined),
    getNextBillingDate: vi.fn(async () => '2025-03-01T00:00:00.000Z'),
    getDueDate: vi.fn(async () => '2025-03-15'),
    selectDueRecurringServicePeriodsForBillingWindow: vi.fn(async () => ({
      'contract-line-1': {
        duePosition: 'advance',
        servicePeriodStart: '2025-02-01',
        servicePeriodEnd: '2025-03-01',
        servicePeriodStartExclusive: '2025-02-01',
        servicePeriodEndExclusive: '2025-03-01',
        coverageRatio: 1,
      },
    })),
    calculateBilling,
    calculateBillingForExecutionWindow: vi.fn(async (...args: any[]) => calculateBilling(...args)),
    getFullInvoiceById: vi.fn(async (_knex: unknown, _tenant: string, invoiceId: string) => ({
      invoice_id: invoiceId,
      status: 'sent',
      invoice_charges: [
        {
          item_id: 'charge-1',
          service_period_start: '2025-02-01',
          service_period_end: '2025-03-01',
        },
      ],
    })),
    getClientDefaultTaxRegionCode: vi.fn(async () => 'US-WA'),
    getInitialInvoiceTaxSource: vi.fn(async () => 'internal'),
    shouldUseTaxDelegation: vi.fn(async () => false),
    resolveEffectiveTaxSourceForClientInternal: vi.fn(async () => ({ taxSource: 'internal', isOverride: false })),
    getClientContractPurchaseOrderContext: vi.fn(async () => ({ po_number: null })),
    getPurchaseOrderConsumedCents: vi.fn(async () => 0),
    computePurchaseOrderOverage: vi.fn(),
    getClientCredit: vi.fn(async () => 0),
    applyCreditToInvoice: vi.fn(async () => undefined),
    finalizeInvoiceWithKnex: vi.fn(async () => undefined),
    getAnalyticsAsync: vi.fn(async () => ({
      analytics: { capture: vi.fn() },
      AnalyticsEvents: { INVOICE_GENERATED: 'invoice_generated' },
    })),
  };
});

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => Promise<unknown>) =>
    (...args: any[]) =>
      action(
        {
          user_id: 'user-1',
          email: 'billing@example.com',
          first_name: 'Bill',
          last_name: 'Admin',
          username: 'billing-admin',
          image: null,
          tenant: 'tenant-1',
          user_type: 'internal',
          contact_id: 'contact-1',
        },
        { tenant: 'tenant-1' },
        ...args,
      ),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  // Generation can delegate only the newly created zero-dollar invoice.
  hasPermission: vi.fn((_user: unknown, resource: string, action: string) =>
    resource !== 'invoice' || action !== 'finalize'),
}));

vi.mock('@alga-psa/db', () => ({
  resolveTenantToday: async () => (await import('@js-temporal/polyfill')).Temporal.Now.plainDateISO('UTC'),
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
  createTenantKnex: mocks.createTenantKnex,
  withTransaction: mocks.withTransaction,
  requireTenantId: vi.fn(),
  auditLog: vi.fn(),
}));

vi.mock('@alga-psa/shared/services/numberingService', () => ({
  SharedNumberingService: {
    getNextNumber: vi.fn(async () => 'INV-1001'),
  },
}));

vi.mock('../../../../../packages/billing/src/services/invoiceService', () => ({
  validateClientBillingEmail: mocks.validateClientBillingEmail,
  getClientDetails: mocks.getClientDetails,
  calculateAndDistributeTax: mocks.calculateAndDistributeTax,
  claimRecurringServicePeriodsForSelectionInputs: mocks.claimRecurringServicePeriodsForSelectionInputs,
  persistInvoiceCharges: mocks.persistInvoiceCharges,
  updateInvoiceTotalsAndRecordTransaction: mocks.updateInvoiceTotalsAndRecordTransaction,
}));

vi.mock('../../../../../packages/billing/src/services/invoiceAutomaticAdjustments', () => ({
  reconcileAutomaticInvoiceAdjustments: mocks.reconcileAutomaticInvoiceAdjustments,
}));

vi.mock('../../../../../packages/billing/src/actions/billingAndTax', () => ({
  getNextBillingDate: mocks.getNextBillingDate,
  getDueDate: mocks.getDueDate,
}));

vi.mock('../../../../../packages/billing/src/lib/billing/billingEngine', () => ({
  // Re-exported from the real module: generation catches this to surface the
  // unresolved-item block (D10), so a mock without it turns a caught,
  // explained refusal into an unrelated crash.
  UnresolvedCatalogPricingError: class UnresolvedCatalogPricingError extends Error {
    items: Array<{ kind: string; id: string; label: string }>;
    constructor(message: string, items: Array<{ kind: string; id: string; label: string }> = []) {
      super(message);
      this.name = 'UnresolvedCatalogPricingError';
      this.items = items;
    }
  },
  BillingEngine: class {
    static forTransaction() {
      return new this();
    }
    selectDueRecurringServicePeriodsForBillingWindow =
      mocks.selectDueRecurringServicePeriodsForBillingWindow;
    calculateBilling = mocks.calculateBilling;
    calculateBillingForExecutionWindow = mocks.calculateBillingForExecutionWindow;
    rolloverUnapprovedTime = vi.fn(async () => undefined);
  },
}));

vi.mock('@alga-psa/billing/models/invoice', () => ({
  default: {
    getFullInvoiceById: mocks.getFullInvoiceById,
  },
}));

vi.mock('@alga-psa/shared/billingClients', () => ({
  getClientDefaultTaxRegionCode: mocks.getClientDefaultTaxRegionCode,
}));

vi.mock('../../../../../packages/billing/src/actions/taxSourceActions', () => ({
  getInitialInvoiceTaxSource: mocks.getInitialInvoiceTaxSource,
  shouldUseTaxDelegation: mocks.shouldUseTaxDelegation,
}));

vi.mock('../../../../../packages/billing/src/lib/billing/resolveEffectiveTaxSource', () => ({
  resolveEffectiveTaxSourceForClientInternal: mocks.resolveEffectiveTaxSourceForClientInternal,
}));

vi.mock('../../../../../packages/billing/src/services/purchaseOrderService', () => ({
  computePurchaseOrderOverage: mocks.computePurchaseOrderOverage,
  getClientContractPurchaseOrderContext: mocks.getClientContractPurchaseOrderContext,
  getPurchaseOrderConsumedCents: mocks.getPurchaseOrderConsumedCents,
}));

vi.mock('../../../../../packages/billing/src/models/clientContractLine', () => ({
  default: {
    getClientCredit: mocks.getClientCredit,
  },
}));

vi.mock('../../../../../packages/billing/src/actions/creditActions', () => ({
  applyCreditToInvoice: mocks.applyCreditToInvoice,
}));

vi.mock('../../../../../packages/billing/src/actions/invoiceModification', () => ({
  finalizeInvoiceWithKnex: mocks.finalizeInvoiceWithKnex,
}));

vi.mock('../../../../../packages/billing/src/services/taxService', () => ({
  TaxService: class TaxService {
    ensureDefaultTaxSettings = vi.fn(async () => undefined);
  },
}));

vi.mock('../../../../../packages/billing/src/lib/authHelpers', () => ({
  getAnalyticsAsync: mocks.getAnalyticsAsync,
}));

vi.mock('../../../../../packages/billing/src/actions/recurringApprovalBlockers', () => ({
  detectRecurringApprovalBlockers: vi.fn(async () => new Map()),
  formatApprovalBlockedReason: vi.fn(
    (count: number) => `Blocked until approval: ${count} unapproved entries.`,
  ),
}));

const { generateInvoiceForSelectionInputs } = await import(
  '../../../../../packages/billing/src/actions/invoiceGeneration'
);

describe('invoice generation zero-dollar recurring handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rowsByTable.invoices.length = 0;
    mocks.rowsByTable.ticket_materials.length = 0;
    mocks.rowsByTable.project_materials.length = 0;
    mocks.committedTransactions.length = 0;
    mocks.insertErrors = {};
    for (const key of Object.keys(mocks.updateErrors)) delete mocks.updateErrors[key];
    Object.assign(mocks.rowsByTable.client_billing_profiles[0], {
      tenant: 'tenant-1', client_id: 'client-1',
    });
    mocks.rowsByTable.recurring_service_periods.splice(
      0,
      mocks.rowsByTable.recurring_service_periods.length,
      buildClientCadenceServicePeriodRow(),
    );
  });

  it.each(['client_id', 'tenant'])(
    'rejects a zero-dollar invoice when its billing profile has a foreign %s',
    async (column) => {
      const profile = mocks.rowsByTable.client_billing_profiles[0];
      const original = profile[column];
      profile[column] = 'foreign-owner';

      try {
        await expect(generateInvoiceForSelectionInputs([
          buildClientCadenceDueSelectionInput({
            clientId: 'client-1',
            scheduleKey: 'schedule:tenant-1:contract-line-1:client:advance',
            periodKey: 'period:2025-02-01:2025-03-01',
            windowStart: '2025-02-01',
            windowEnd: '2025-03-01',
          }),
        ], {}, { billingCycleId: 'cycle-1' })).rejects.toThrow(
          'does not belong to client client-1 in this tenant',
        );
        expect(mocks.rowsByTable.invoices).toEqual([]);
        expect(mocks.persistInvoiceCharges).not.toHaveBeenCalled();
        expect(mocks.claimRecurringServicePeriodsForSelectionInputs).not.toHaveBeenCalled();
        expect(mocks.finalizeInvoiceWithKnex).not.toHaveBeenCalled();
      } finally {
        profile[column] = original;
      }
    },
  );

  it('T210/T273: zero-dollar recurring invoices with canonical billing content are persisted and finalized according to zero-dollar settings', async () => {
    const existingDraft = {
      invoice_id: 'existing-draft', tenant: 'tenant-1', client_id: 'client-1',
      billing_cycle_id: 'another-cycle', billing_period_start: '2025-01-01', billing_period_end: '2025-02-01',
      total_amount: 0, status: 'draft', finalized_at: null,
    };
    mocks.rowsByTable.invoices.push(existingDraft);

    const result = await generateInvoiceForSelectionInputs([
      buildClientCadenceDueSelectionInput({
        clientId: 'client-1',
        scheduleKey: 'schedule:tenant-1:contract-line-1:client:advance',
        periodKey: 'period:2025-02-01:2025-03-01',
        windowStart: '2025-02-01',
        windowEnd: '2025-03-01',
      }),
    ], {}, { billingCycleId: 'cycle-1' });

    expect(mocks.persistInvoiceCharges).toHaveBeenCalledTimes(1);
    expect(mocks.claimRecurringServicePeriodsForSelectionInputs).toHaveBeenCalledWith({
      tx: mocks.knex,
      tenant: 'tenant-1',
      invoiceId: 'invoice-created',
      selectorInputs: [expect.objectContaining({
        clientId: 'client-1',
        windowStart: '2025-02-01',
        windowEnd: '2025-03-01',
      })],
      linkedAt: expect.any(String),
      omittedUsagePeriods: [],
      excludedServicePeriodRecordIds: [],
    });
    expect(mocks.finalizeInvoiceWithKnex).toHaveBeenCalledExactlyOnceWith(
      'invoice-created',
      mocks.knex,
      'tenant-1',
      'user-1',
      { requireZeroTotal: true },
    );
    expect(mocks.getFullInvoiceById).toHaveBeenCalledWith(
      mocks.knex,
      'tenant-1',
      'invoice-created',
    );
    expect(result).toMatchObject({
      invoice_id: 'invoice-created',
      status: 'sent',
    });
  });

  it('leaves the invoice in draft when persistence changes the calculated zero total', async () => {
    mocks.updateInvoiceTotalsAndRecordTransaction.mockImplementationOnce(async () => {
      mocks.rowsByTable.invoices[0].total_amount = 125;
    });

    await generateInvoice('cycle-1');

    expect(mocks.rowsByTable.invoices).toEqual([
      expect.objectContaining({ invoice_id: 'invoice-created', total_amount: 125, status: 'draft' }),
    ]);
    expect(mocks.finalizeInvoiceWithKnex).not.toHaveBeenCalled();
  });

  it('removes the draft and does not finalize when recurring service-period claiming fails', async () => {
    const claimError = new Error('Recurring service period was claimed by another invoice');
    mocks.claimRecurringServicePeriodsForSelectionInputs.mockRejectedValueOnce(claimError);

    await expect(generateInvoiceForSelectionInputs([
      buildClientCadenceDueSelectionInput({
        clientId: 'client-1',
        scheduleKey: 'schedule:tenant-1:contract-line-1:client:advance',
        periodKey: 'period:2025-02-01:2025-03-01',
        windowStart: '2025-02-01',
        windowEnd: '2025-03-01',
      }),
    ], {}, { billingCycleId: 'cycle-1' })).rejects.toThrow(claimError);

    expect(mocks.persistInvoiceCharges).toHaveBeenCalledTimes(1);
    expect(mocks.rowsByTable.invoices).toEqual([]);
    expect(mocks.updateInvoiceTotalsAndRecordTransaction).not.toHaveBeenCalled();
    expect(mocks.finalizeInvoiceWithKnex).not.toHaveBeenCalled();
  });

  // generateInvoice was renamed to generateInvoiceForSelectionInputs upstream;
  // this wrapper keeps the material-claim suites on the current entry point.
  async function generateInvoice(billingCycleId: string) {
    return generateInvoiceForSelectionInputs([
      buildClientCadenceDueSelectionInput({
        clientId: 'client-1',
        scheduleKey: 'schedule:tenant-1:contract-line-1:client:advance',
        periodKey: 'period:2025-02-01:2025-03-01',
        windowStart: '2025-02-01',
        windowEnd: '2025-03-01',
      }),
    ], {}, { billingCycleId });
  }

  async function seedMaterialClaims(includeSourceVersion = true) {
    const result = await mocks.calculateBilling();
    const sourceVersion = '2026-10-30T12:00:00.123456Z';
    const row = {
      tenant: 'tenant-1', is_billed: false, updated_at: sourceVersion,
      ticket_material_id: 'ticket-material-a', quantity: 1, rate: 0,
    };
    mocks.rowsByTable.ticket_materials.push(
      { ...row },
      { ...row, ticket_material_id: 'ticket-material-b' },
      { ...row, tenant: 'tenant-foreign' },
    );
    mocks.calculateBilling.mockResolvedValueOnce({
      ...result,
      charges: ['ticket-material-a', 'ticket-material-b'].map((id) => ({
        ...result.charges[0], type: 'product',
        material_source_type: 'ticket', material_source_id: id,
        material_source_updated_at: includeSourceVersion ? sourceVersion : undefined,
      })),
    });
    return sourceVersion;
  }

  it('claims exact source versions without updating another tenant with the same material ID', async () => {
    await seedMaterialClaims();
    await generateInvoice('cycle-1');
    expect(mocks.rowsByTable.ticket_materials.filter((row) => row.tenant === 'tenant-1'))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ ticket_material_id: 'ticket-material-a', is_billed: true, billed_invoice_id: 'invoice-created' }),
        expect.objectContaining({ ticket_material_id: 'ticket-material-b', is_billed: true, billed_invoice_id: 'invoice-created' }),
      ]));
    expect(mocks.rowsByTable.ticket_materials.find((row) => row.tenant === 'tenant-foreign')?.is_billed).toBe(false);
    const invoiceCommits = mocks.committedTransactions.filter((snapshot) =>
      snapshot.invoices.some((invoice) => invoice.invoice_id === 'invoice-created'));
    expect(invoiceCommits.length).toBeGreaterThan(0);
    for (const snapshot of invoiceCommits) {
      expect(snapshot.ticket_materials.filter((row) => row.tenant === 'tenant-1'))
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ ticket_material_id: 'ticket-material-a', is_billed: true }),
          expect.objectContaining({ ticket_material_id: 'ticket-material-b', is_billed: true }),
        ]));
    }
  });

  it.each(['edited', 'already billed'])('never commits the invoice or earlier claims if a later source was %s', async (conflict) => {
    await seedMaterialClaims();
    const row = mocks.rowsByTable.ticket_materials[1];
    if (conflict === 'edited') row.updated_at = '2026-10-30T12:01:00Z';
    else row.is_billed = true;
    const before = structuredClone(mocks.rowsByTable.ticket_materials);
    await expect(generateInvoice('cycle-1')).resolves.toMatchObject({
      actionError: expect.stringContaining('A ticket product changed'),
      messageKey: 'msp/invoicing:manualInvoices.errors.SOURCE_CHANGED',
    });
    expect(mocks.rowsByTable.ticket_materials).toEqual(before);
    expect(mocks.rowsByTable.invoices).toEqual([]);
    expect(mocks.committedTransactions.every((snapshot) => snapshot.invoices.length === 0)).toBe(true);
    expect(mocks.finalizeInvoiceWithKnex).not.toHaveBeenCalled();
  });

  // The real fixed-fee claim mismatch is covered in ticketFixedFeeInvoice.test.ts; this checks the orchestration only.
  it('maps a fixed-fee SOURCE_CHANGED from persistence to localized guidance and rolls back the invoice', async () => {
    mocks.persistInvoiceCharges.mockRejectedValueOnce(new ManualInvoiceError(
      'SOURCE_CHANGED',
      'A ticket fixed-fee service changed or was already billed. Refresh and try again.',
    ));

    await expect(generateInvoice('cycle-1')).resolves.toMatchObject({
      messageKey: 'msp/invoicing:manualInvoices.errors.SOURCE_CHANGED',
    });
    expect(mocks.rowsByTable.invoices).toEqual([]);
    expect(mocks.committedTransactions.every((snapshot) => snapshot.invoices.length === 0)).toBe(true);
    expect(mocks.finalizeInvoiceWithKnex).not.toHaveBeenCalled();
  });

  it('retries an invoice-number conflict without committing a partial invoice', async () => {
    await seedMaterialClaims();
    mocks.insertErrors.invoices = [
      Object.assign(new Error('Invoice number already exists'), {
        code: '23505',
        constraint: 'unique_invoice_number_per_tenant',
      }),
    ];

    await generateInvoice('cycle-1');

    expect(mocks.rowsByTable.invoices).toHaveLength(1);
    const invoiceCommits = mocks.committedTransactions.filter((snapshot) => snapshot.invoices.length > 0);
    expect(invoiceCommits.length).toBeGreaterThan(0);
    expect(invoiceCommits.every((snapshot) =>
      snapshot.ticket_materials.filter((row) => row.tenant === 'tenant-1').every((row) => row.is_billed))).toBe(true);
  });

  it.each(['42P01', 'XX000'])('propagates material database error %s instead of completing an invoice', async (code) => {
    await seedMaterialClaims();
    const error = Object.assign(new Error('Material claim failed'), { code });
    mocks.updateErrors.ticket_materials = error;
    await expect(generateInvoice('cycle-1')).rejects.toThrow(error);
    expect(mocks.rowsByTable.invoices).toEqual([]);
    expect(mocks.rowsByTable.ticket_materials.some((row) => row.is_billed)).toBe(false);
    expect(mocks.finalizeInvoiceWithKnex).not.toHaveBeenCalled();
  });

  it('rejects a material charge without a priced source version and removes the draft', async () => {
    await seedMaterialClaims(false);
    await expect(generateInvoice('cycle-1')).rejects.toThrow('Ticket material source version is required');
    expect(mocks.rowsByTable.invoices).toEqual([]);
    expect(mocks.rowsByTable.ticket_materials.some((row) => row.is_billed)).toBe(false);
    expect(mocks.finalizeInvoiceWithKnex).not.toHaveBeenCalled();
  });
});

// These fixtures characterize orchestration with no pending contract events.
// Database settlement and discount lifecycle are covered by the invoice integration suite.
vi.mock('@alga-psa/billing/lib/billing/reconcileContractChangeAdjustments', async importOriginal => ({
  ...(await importOriginal<typeof import('@alga-psa/billing/lib/billing/reconcileContractChangeAdjustments')>()),
  resolveContractChangeChargesForWindow: vi.fn(async () => []),
  releaseOrphanedContractAdjustments: vi.fn(async () => undefined),
  reconcileContractChangeAdjustmentsForInvoice: vi.fn(async () => ({ changed: false, settledInvoiceId: null, amountCents: 0 })),
}));
vi.mock('@alga-psa/billing/lib/billing/reconcileAutomaticInvoiceDiscounts', () => ({
  reconcileAutomaticInvoiceAdjustments: vi.fn(async () => 0),
}));
