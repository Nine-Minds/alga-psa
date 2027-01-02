import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const qboClientCreateMock = vi.hoisted(() => vi.fn());
const getDefaultQboRealmIdMock = vi.hoisted(() => vi.fn());
const getAccountingSyncSettingsMock = vi.hoisted(() => vi.fn(async () => ({
  autoSyncEnabled: false,
  autoSyncStartDate: null,
  depositAccountRef: null,
  defaultClassRef: null,
  defaultDepartmentRef: null,
  defaultRealm: null
})));

const isQboAutomatedSalesTaxEnabledMock = vi.hoisted(() => vi.fn(async () => false));

vi.mock('@alga-psa/integrations/lib/qbo/qboTaxSettings', () => ({
  isQboAutomatedSalesTaxEnabled: isQboAutomatedSalesTaxEnabledMock
}));

const getQboCompanyCountryMock = vi.hoisted(() => vi.fn(async (): Promise<string | null> => 'US'));

vi.mock('@alga-psa/integrations/lib/qbo/qboCompanyCountry', () => ({
  getQboCompanyCountry: getQboCompanyCountryMock,
  isUnitedStatesQboCountry: (country: string | null | undefined) => country === 'US',
  isQboUnitedStatesCompany: async (tenantId: string, realmId: string | null | undefined) =>
    (await getQboCompanyCountryMock(tenantId, realmId)) === 'US'
}));

vi.mock('@alga-psa/integrations/lib/qbo/qboClientService', () => ({
  QboClientService: { create: qboClientCreateMock },
  getDefaultQboRealmId: getDefaultQboRealmIdMock
}));

vi.mock('../../../../../packages/billing/src/services/accountingSync/accountingSyncSettings', () => ({
  getAccountingSyncSettings: getAccountingSyncSettingsMock
}));

// The adapter now serializes delivery on the shared invoice row lock
// (invoiceExternalSyncLock.ts). This spec exercises the adapter's transform/
// deliver payload logic, not the lock discipline — that is covered by the
// real-concurrency suite — so the lock re-check resolves to a live invoice.
vi.mock('../../../../../packages/billing/src/lib/invoiceExternalSyncLock', () => ({
  lockInvoiceForExternalSync: vi.fn(async () => ({ status: 'sent' })),
  ACCOUNTING_EXPORT_INVOICE_CANCELLED: 'ACCOUNTING_EXPORT_INVOICE_CANCELLED',
  ACCOUNTING_EXPORT_INVOICE_NOT_FOUND: 'ACCOUNTING_EXPORT_INVOICE_NOT_FOUND',
}));

// The adapter obtains its knex handle via createTenantKnex() imported from
// '@alga-psa/db' (not server/src/lib/db, which is a different module), and now
// runs invoice/credit-memo delivery inside withTransaction(knex, ...). Give it
// an inert in-memory knex whose transaction() invokes the callback with itself
// as the trx, so the real withTransaction never opens a Postgres transaction.
// The delivery-path DB access (row lock, mapping repository) is mocked per test.
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => {
      const knex: any = {};
      knex.transaction = async (cb: any) => cb(knex);
      knex.schema = { hasTable: async () => false };
      return { knex, tenant: 'tenant-qbo-spec' };
    }),
  };
});

import { QuickBooksOnlineAdapter } from '../../../../../packages/billing/src/adapters/accounting/quickBooksOnlineAdapter';
import type { AccountingExportAdapterContext } from '@alga-psa/types';
import { AccountingMappingResolver } from '../../../../../packages/billing/src/services/accountingMappingResolver';
import * as dbModule from 'server/src/lib/db';

const TENANT_ID = 'tenant-qbo-spec';
const INVOICE_ID = 'invoice-qbo-spec';
const CLIENT_ID = 'client-qbo-spec';

/**
 * Minimal knex for deliver(): the adapter runs delivery inside
 * withTransaction, so the mock needs a transaction() that hands back the same
 * object as the trx. The lock re-check and the mapping repository methods are
 * mocked/spied, so no real querying happens inside the transaction.
 */
function makeKnexMock(): any {
  const knex: any = {};
  knex.transaction = async (cb: any) => cb(knex);
  // Charge expansion probes for the mid-period adjustments table before it
  // projects contract-change descriptions; these batches carry none.
  knex.schema = { hasTable: async () => false };
  return knex;
}

type MinimalLine = {
  line_id: string;
  batch_id: string;
  document_id: string;
  document_line_id: string;
  client_id: string;
  amount_cents: number;
  currency_code: string;
  status: string;
  payload: Record<string, unknown> | null;
  mapping_resolution: Record<string, unknown> | null;
  service_period_start: string | null;
  service_period_end: string | null;
  created_at: string;
  updated_at: string;
};

function buildContext(lines: MinimalLine[]): AccountingExportAdapterContext {
  const now = new Date().toISOString();
  return {
    batch: {
      batch_id: 'batch-qbo-spec',
      tenant: TENANT_ID,
      adapter_type: 'quickbooks_online',
      export_type: 'invoice',
      target_realm: 'realm-qbo-demo',
      status: 'ready',
      queued_at: now,
      created_at: now,
      updated_at: now,
      notes: null
    } as any,
    lines: lines as any
  };
}

describe('QuickBooksOnlineAdapter service-period export policy', () => {
  const mockResolver = {
    resolveServiceMapping: vi.fn(),
    resolveTaxCodeMapping: vi.fn(),
    resolveDiscountMapping: vi.fn()
  };

  const baseLine: MinimalLine = {
    line_id: 'line-qbo-1',
    batch_id: 'batch-qbo-spec',
    document_id: INVOICE_ID,
    document_line_id: 'charge-qbo-1',
    client_id: CLIENT_ID,
    amount_cents: 12_345,
    currency_code: 'USD',
    status: 'ready',
    payload: null,
    mapping_resolution: null,
    service_period_start: null,
    service_period_end: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };

  beforeEach(() => {
    mockResolver.resolveServiceMapping.mockReset();
    mockResolver.resolveTaxCodeMapping.mockReset();
    mockResolver.resolveDiscountMapping.mockReset();
    mockResolver.resolveDiscountMapping.mockResolvedValue(null);
    vi.spyOn(dbModule, 'createTenantKnex').mockResolvedValue({ knex: makeKnexMock() as any, tenant: TENANT_ID });
    vi.spyOn(AccountingMappingResolver, 'create').mockResolvedValue(
      mockResolver as unknown as AccountingMappingResolver
    );
    mockResolver.resolveServiceMapping.mockResolvedValue({
      external_entity_id: 'ITEM-QBO-1',
      metadata: {}
    });
    mockResolver.resolveTaxCodeMapping.mockResolvedValue(null);
  });

  afterEach(() => {
    // Vitest 4's restoreAllMocks only restores vi.spyOn spies; reset the
    // vi.fn() module mocks too so call history cannot leak between tests.
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it('uses the canonical service-period start as the exported QuickBooks service date for recurring ranges', async () => {
    const adapter = new QuickBooksOnlineAdapter();
    const context = buildContext([
      {
        ...baseLine,
        service_period_start: '2025-01-01T00:00:00.000Z',
        service_period_end: '2025-03-01T00:00:00.000Z',
        payload: {
          service_period_source: 'canonical_detail_periods'
        }
      }
    ]);

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-QBO-1001',
            invoice_date: '2025-02-05',
            due_date: '2025-02-20',
            total_amount: 12_345,
            client_id: CLIENT_ID,
            currency_code: 'USD'
          }
        ]
      ])
    );
    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          'charge-qbo-1',
          {
            item_id: 'charge-qbo-1',
            invoice_id: INVOICE_ID,
            service_id: 'svc-qbo-1',
            description: 'Managed services',
            quantity: 1,
            unit_price: 12_345,
            net_amount: 12_345,
            total_price: 12_345,
            tax_amount: 0,
            tax_region: null
          }
        ]
      ])
    );
    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([
        [
          CLIENT_ID,
          {
            client_id: CLIENT_ID,
            client_name: 'Acme Corp',
            billing_email: 'billing@example.com',
            payment_terms: null
          }
        ]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-qbo-1',
            integration_type: 'quickbooks_online',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'qb-customer-1',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });

    const result = await adapter.transform(context);
    const document = result.documents[0];
    const invoice = (document.payload as any).invoice;
    expect(invoice.Line[0]?.SalesItemLineDetail?.ServiceDate).toBe('2025-01-01');
  });

  it('omits the QuickBooks service date when an export line intentionally falls back to financial-document semantics', async () => {
    const adapter = new QuickBooksOnlineAdapter();
    const context = buildContext([
      {
        ...baseLine,
        payload: {
          service_period_source: 'financial_document_fallback'
        }
      }
    ]);

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-QBO-1002',
            invoice_date: '2025-02-05',
            due_date: '2025-02-20',
            total_amount: 12_345,
            client_id: CLIENT_ID,
            currency_code: 'USD'
          }
        ]
      ])
    );
    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          'charge-qbo-1',
          {
            item_id: 'charge-qbo-1',
            invoice_id: INVOICE_ID,
            service_id: 'svc-qbo-1',
            description: 'Manual adjustment',
            quantity: 1,
            unit_price: 12_345,
            net_amount: 12_345,
            total_price: 12_345,
            tax_amount: 0,
            tax_region: null
          }
        ]
      ])
    );
    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([
        [
          CLIENT_ID,
          {
            client_id: CLIENT_ID,
            client_name: 'Acme Corp',
            billing_email: 'billing@example.com',
            payment_terms: null
          }
        ]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-qbo-1',
            integration_type: 'quickbooks_online',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'qb-customer-1',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });

    const result = await adapter.transform(context);
    const document = result.documents[0];
    const invoice = (document.payload as any).invoice;
    expect(invoice.Line[0]?.SalesItemLineDetail?.ServiceDate).toBeUndefined();
  });

  it('T274: QuickBooks adapter preserves mixed-cadence recurring service dates line-by-line inside one exported invoice', async () => {
    const adapter = new QuickBooksOnlineAdapter();
    const context = buildContext([
      {
        ...baseLine,
        line_id: 'line-qbo-client',
        document_line_id: 'charge-qbo-client',
        service_period_start: '2025-02-01T00:00:00.000Z',
        service_period_end: '2025-03-01T00:00:00.000Z',
        payload: {
          service_period_source: 'canonical_detail_periods',
          cadence_owner: 'client',
        }
      },
      {
        ...baseLine,
        line_id: 'line-qbo-contract',
        document_line_id: 'charge-qbo-contract',
        amount_cents: 8_765,
        service_period_start: '2025-02-08T00:00:00.000Z',
        service_period_end: '2025-03-08T00:00:00.000Z',
        payload: {
          service_period_source: 'canonical_detail_periods',
          cadence_owner: 'contract',
        }
      }
    ]);

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-QBO-274',
            invoice_date: '2025-02-10',
            due_date: '2025-02-25',
            total_amount: 21_110,
            client_id: CLIENT_ID,
            currency_code: 'USD'
          }
        ]
      ])
    );
    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          'charge-qbo-client',
          {
            item_id: 'charge-qbo-client',
            invoice_id: INVOICE_ID,
            service_id: 'svc-qbo-client',
            description: 'Client cadence managed services',
            quantity: 1,
            unit_price: 12_345,
            net_amount: 12_345,
            total_price: 12_345,
            tax_amount: 0,
            tax_region: null
          }
        ],
        [
          'charge-qbo-contract',
          {
            item_id: 'charge-qbo-contract',
            invoice_id: INVOICE_ID,
            service_id: 'svc-qbo-contract',
            description: 'Contract cadence backup',
            quantity: 1,
            unit_price: 8_765,
            net_amount: 8_765,
            total_price: 8_765,
            tax_amount: 0,
            tax_region: null
          }
        ]
      ])
    );
    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([
        [
          CLIENT_ID,
          {
            client_id: CLIENT_ID,
            client_name: 'Acme Corp',
            billing_email: 'billing@example.com',
            payment_terms: null
          }
        ]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-qbo-1',
            integration_type: 'quickbooks_online',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'qb-customer-1',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });

    const result = await adapter.transform(context);
    const invoice = (result.documents[0]?.payload as any).invoice;
    expect(invoice.Line).toHaveLength(2);
    expect(invoice.Line[0]?.SalesItemLineDetail?.ServiceDate).toBe('2025-02-01');
    expect(invoice.Line[1]?.SalesItemLineDetail?.ServiceDate).toBe('2025-02-08');
  });

  // Regression: the adapter used to send tax-inclusive total_price as Amount alongside pre-tax
  // UnitPrice, which produced Qty × UnitPrice ≠ Amount. In internal-tax mode, tax now also
  // flows to QBO via TxnTaxDetail.TotalTax so QBO's books mirror Alga's authoritative totals.
  it('sends pre-tax Amount and authoritative TxnTaxDetail.TotalTax in internal-tax mode', async () => {
    const adapter = new QuickBooksOnlineAdapter();
    const context: AccountingExportAdapterContext = {
      ...buildContext([baseLine]),
      taxDelegationMode: 'none',
      excludeTaxFromExport: false
    } as AccountingExportAdapterContext;

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-QBO-TAX',
            invoice_date: '2026-04-16',
            due_date: '2026-04-30',
            client_id: CLIENT_ID,
            currency_code: 'USD'
          }
        ]
      ])
    );

    mockResolver.resolveTaxCodeMapping.mockResolvedValue({
      external_entity_id: 'TAX-NY',
      metadata: {}
    });

    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          'charge-qbo-1',
          {
            item_id: 'charge-qbo-1',
            invoice_id: INVOICE_ID,
            service_id: 'svc-qbo-1',
            description: 'Remote Support - Hourly',
            quantity: 2,
            unit_price: 10_000,
            net_amount: 20_000,
            total_price: 21_775,
            tax_amount: 1_775,
            tax_region: 'US-NY'
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([
        [
          CLIENT_ID,
          {
            client_id: CLIENT_ID,
            client_name: 'Acme',
            billing_email: 'a@a',
            payment_terms: null
          }
        ]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-qbo-1',
            integration_type: 'quickbooks_online',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'external-customer-acme',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });

    const result = await adapter.transform(context);
    const invoice = (result.documents[0]?.payload as any).invoice;
    const line = invoice.Line[0];

    expect(line.Amount).toBe(200.00); // pre-tax net in dollars (20_000 cents)
    expect(line.SalesItemLineDetail.Qty).toBe(2);
    expect(line.SalesItemLineDetail.UnitPrice).toBe(100.00);
    expect(line.SalesItemLineDetail.Qty * line.SalesItemLineDetail.UnitPrice).toBe(line.Amount);
    expect(invoice.TxnTaxDetail?.TotalTax).toBe(17.75);
  });

  it('exports a service-less automatic discount through the realm discount mapping', async () => {
    const adapter = new QuickBooksOnlineAdapter();
    const context: AccountingExportAdapterContext = {
      ...buildContext([baseLine]),
      taxDelegationMode: 'delegate',
      excludeTaxFromExport: false
    } as AccountingExportAdapterContext;
    mockResolver.resolveDiscountMapping.mockResolvedValue({ external_entity_id: 'ITEM-DISCOUNT', metadata: {} });

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-QBO-DISC',
            invoice_date: '2026-10-05',
            due_date: '2026-10-19',
            client_id: CLIENT_ID,
            currency_code: 'USD'
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          'charge-qbo-1',
          {
            item_id: 'charge-qbo-1',
            invoice_id: INVOICE_ID,
            service_id: null,
            description: 'Loyalty discount 10%',
            quantity: '1.00',
            unit_price: 0,
            net_amount: -2_500,
            total_price: -2_500,
            tax_amount: 0,
            is_taxable: false,
            is_discount: true,
            tax_region: null
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([
        [CLIENT_ID, { client_id: CLIENT_ID, client_name: 'Acme', billing_email: 'a@a', payment_terms: null }]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-qbo-1',
            integration_type: 'quickbooks_online',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'external-customer-acme',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });

    const result = await adapter.transform(context);
    const line = (result.documents[0]?.payload as any).invoice.Line[0];

    expect(mockResolver.resolveServiceMapping).not.toHaveBeenCalled();
    expect(line.SalesItemLineDetail.ItemRef).toEqual({ value: 'ITEM-DISCOUNT' });
    expect(line.Amount).toBe(-25);
    expect(line.SalesItemLineDetail.Qty).toBe(1);
    expect(line.SalesItemLineDetail.UnitPrice).toBe(-25);
  });

  // Regression (alga-2026-0002643): 5 min at $125/h is stored as 0.08 h with a
  // $10.42 amount; QuickBooks multiplies 0.08 × 125 and faults the invoice (6070).
  it('sends a quantity that multiplies back to the amount when stored hours were rounded', async () => {
    const adapter = new QuickBooksOnlineAdapter();
    const context: AccountingExportAdapterContext = {
      ...buildContext([baseLine]),
      taxDelegationMode: 'delegate',
      excludeTaxFromExport: false
    } as AccountingExportAdapterContext;

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-QBO-ROUND',
            invoice_date: '2026-10-05',
            due_date: '2026-10-19',
            client_id: CLIENT_ID,
            currency_code: 'USD'
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          'charge-qbo-1',
          {
            item_id: 'charge-qbo-1',
            invoice_id: INVOICE_ID,
            service_id: 'svc-qbo-1',
            description: 'Break Fix/Labor',
            quantity: '0.08', // numeric columns arrive as strings
            unit_price: 12_500,
            net_amount: 1_042,
            total_price: 1_042,
            tax_amount: 0,
            tax_region: null
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([
        [CLIENT_ID, { client_id: CLIENT_ID, client_name: 'Acme', billing_email: 'a@a', payment_terms: null }]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-qbo-1',
            integration_type: 'quickbooks_online',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'external-customer-acme',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });

    const result = await adapter.transform(context);
    const line = (result.documents[0]?.payload as any).invoice.Line[0];

    expect(line.Amount).toBe(10.42);
    expect(line.SalesItemLineDetail.UnitPrice).toBe(125);
    expect(line.SalesItemLineDetail.Qty).toBe(0.08336);
    expect(line.SalesItemLineDetail.Qty * line.SalesItemLineDetail.UnitPrice).toBeCloseTo(line.Amount, 5);
  });

  it('omits TxnTaxDetail in delegate-tax mode and still sends pre-tax Amount', async () => {
    const adapter = new QuickBooksOnlineAdapter();
    const context: AccountingExportAdapterContext = {
      ...buildContext([baseLine]),
      taxDelegationMode: 'delegate',
      excludeTaxFromExport: true
    } as AccountingExportAdapterContext;

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-QBO-DEL',
            invoice_date: '2026-04-16',
            due_date: '2026-04-30',
            client_id: CLIENT_ID,
            currency_code: 'USD'
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          'charge-qbo-1',
          {
            item_id: 'charge-qbo-1',
            invoice_id: INVOICE_ID,
            service_id: 'svc-qbo-1',
            description: 'Remote Support - Hourly',
            quantity: 2,
            unit_price: 10_000,
            net_amount: 20_000,
            total_price: 21_775,
            tax_amount: 1_775,
            tax_region: 'US-NY'
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([
        [
          CLIENT_ID,
          {
            client_id: CLIENT_ID,
            client_name: 'Acme',
            billing_email: 'a@a',
            payment_terms: null
          }
        ]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-qbo-1',
            integration_type: 'quickbooks_online',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'external-customer-acme',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });

    const result = await adapter.transform(context);
    const invoice = (result.documents[0]?.payload as any).invoice;
    const line = invoice.Line[0];

    expect(line.Amount).toBe(200.00); // still pre-tax
    expect(invoice.TxnTaxDetail).toBeUndefined(); // QBO owns tax in delegate mode
  });

  it('throws QBO_CHARGE_MISSING_NET_AMOUNT when a charge has no net_amount', async () => {
    const adapter = new QuickBooksOnlineAdapter();
    const context = buildContext([baseLine]);

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-QBO-NONET',
            invoice_date: '2026-04-16',
            due_date: '2026-04-30',
            client_id: CLIENT_ID,
            currency_code: 'USD'
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          'charge-qbo-1',
          {
            item_id: 'charge-qbo-1',
            invoice_id: INVOICE_ID,
            service_id: 'svc-qbo-1',
            description: 'Legacy charge',
            quantity: 1,
            unit_price: 10_000,
            // net_amount intentionally absent — simulates a pre-migration row
            total_price: 10_000,
            tax_amount: 0,
            tax_region: null
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([
        [
          CLIENT_ID,
          {
            client_id: CLIENT_ID,
            client_name: 'Acme',
            billing_email: 'a@a',
            payment_terms: null
          }
        ]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-qbo-1',
            integration_type: 'quickbooks_online',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'external-customer-acme',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });

    await expect(adapter.transform(context)).rejects.toMatchObject({
      code: 'QBO_CHARGE_MISSING_NET_AMOUNT'
    });
  });
});

describe('QuickBooksOnlineAdapter credit-note (CreditMemo) transform', () => {
  const mockResolver = {
    resolveServiceMapping: vi.fn(),
    resolveTaxCodeMapping: vi.fn(),
    resolvePaymentTermMapping: vi.fn()
  };

  const creditNoteLine: MinimalLine = {
    line_id: 'line-cn-1',
    batch_id: 'batch-qbo-spec',
    document_id: 'inv-cn-1',
    document_line_id: 'charge-cn-1',
    client_id: CLIENT_ID,
    amount_cents: -5000,
    currency_code: 'USD',
    status: 'ready',
    payload: { service_period_source: 'financial_document_fallback' },
    mapping_resolution: null,
    service_period_start: null,
    service_period_end: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };

  beforeEach(() => {
    mockResolver.resolveServiceMapping.mockReset();
    mockResolver.resolveTaxCodeMapping.mockReset();
    mockResolver.resolvePaymentTermMapping?.mockReset?.();
    vi.spyOn(dbModule, 'createTenantKnex').mockResolvedValue({ knex: makeKnexMock() as any, tenant: TENANT_ID });
    vi.spyOn(AccountingMappingResolver, 'create').mockResolvedValue(
      mockResolver as unknown as AccountingMappingResolver
    );
    mockResolver.resolveServiceMapping.mockResolvedValue({ external_entity_id: 'ITEM-CN-1', metadata: {} });
    mockResolver.resolveTaxCodeMapping.mockResolvedValue(null);
  });

  afterEach(() => {
    // Vitest 4's restoreAllMocks only restores vi.spyOn spies; reset the
    // vi.fn() module mocks too so call history cannot leak between tests.
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it('sign-flips negative net_amount to positive Amount and sets documentType=CreditMemo', async () => {
    const adapter = new QuickBooksOnlineAdapter();
    const context = buildContext([creditNoteLine]);

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          'inv-cn-1',
          {
            invoice_id: 'inv-cn-1',
            invoice_number: 'CM-0001',
            invoice_date: '2026-05-01',
            due_date: '2026-05-15',
            total_amount: -5000,
            client_id: CLIENT_ID,
            currency_code: 'USD',
            invoice_type: 'credit_note'
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          'charge-cn-1',
          {
            item_id: 'charge-cn-1',
            invoice_id: 'inv-cn-1',
            service_id: 'svc-cn-1',
            description: 'SLA credit',
            quantity: 1,
            unit_price: -5000,
            net_amount: -5000,
            total_price: -5000,
            tax_amount: 0,
            tax_region: null
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([[CLIENT_ID, { client_id: CLIENT_ID, client_name: 'Acme Corp', billing_email: 'a@a', payment_terms: null }]]),
      mappings: new Map([[CLIENT_ID, { id: 'm1', integration_type: 'quickbooks_online', alga_entity_type: 'client', alga_entity_id: CLIENT_ID, external_entity_id: 'qb-cust-1', metadata: {} }]])
    });

    const result = await adapter.transform(context);
    const payload = result.documents[0]?.payload as any;

    // Amount must be positive (sign-flipped)
    expect(payload.invoice.Line[0].Amount).toBe(50); // 5000 cents → $50.00
    // UnitPrice must also be positive
    expect(payload.invoice.Line[0].SalesItemLineDetail.UnitPrice).toBe(50);
    // documentType discriminates for deliver()
    expect(payload.documentType).toBe('CreditMemo');
  });

  it('sign-flips with tax: both net_amount and tax_amount become positive', async () => {
    const adapter = new QuickBooksOnlineAdapter();
    const lineWithTax: MinimalLine = { ...creditNoteLine, line_id: 'line-cn-tax' };
    const context: AccountingExportAdapterContext = {
      ...buildContext([lineWithTax]),
      taxDelegationMode: 'none',
      excludeTaxFromExport: false
    } as AccountingExportAdapterContext;

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          'inv-cn-1',
          {
            invoice_id: 'inv-cn-1',
            invoice_number: 'CM-0002',
            invoice_date: '2026-05-01',
            due_date: '2026-05-15',
            total_amount: -5500,
            client_id: CLIENT_ID,
            currency_code: 'USD',
            invoice_type: 'credit_note'
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          'charge-cn-1',
          {
            item_id: 'charge-cn-1',
            invoice_id: 'inv-cn-1',
            service_id: 'svc-cn-1',
            description: 'SLA credit with tax',
            quantity: 1,
            unit_price: -5000,
            net_amount: -5000,
            total_price: -5500,
            tax_amount: -500, // negative in Alga
            tax_region: null
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([[CLIENT_ID, { client_id: CLIENT_ID, client_name: 'Acme', billing_email: 'a@a', payment_terms: null }]]),
      mappings: new Map([[CLIENT_ID, { id: 'm1', integration_type: 'quickbooks_online', alga_entity_type: 'client', alga_entity_id: CLIENT_ID, external_entity_id: 'qb-cust-1', metadata: {} }]])
    });

    const result = await adapter.transform(context);
    const payload = result.documents[0]?.payload as any;

    expect(payload.invoice.Line[0].Amount).toBe(50); // positive
    // Tax total also positive
    expect(payload.invoice.TxnTaxDetail?.TotalTax).toBe(5); // 500 cents → $5
    expect(payload.documentType).toBe('CreditMemo');
  });
});

describe('QuickBooksOnlineAdapter deliver CreditMemo branch', () => {
  beforeEach(() => {
    qboClientCreateMock.mockReset();
    getDefaultQboRealmIdMock.mockReset();
    vi.spyOn(dbModule, 'createTenantKnex').mockResolvedValue({ knex: makeKnexMock() as any, tenant: TENANT_ID });
  });

  afterEach(() => {
    // Vitest 4's restoreAllMocks only restores vi.spyOn spies; reset the
    // vi.fn() module mocks too so call history cannot leak between tests.
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it('calls create("CreditMemo", ...) for a document with documentType=CreditMemo', async () => {
    // qboClientCreateMock IS QboClientService.create (the factory).
    // It must resolve to a mock QBO client instance (with .create/.read/.update methods).
    const qboClientInstanceCreateMock = vi.fn(async () => ({ Id: 'cm-qbo-1', SyncToken: '0', DocNumber: 'CM-0001', Line: [] }));
    const mockQboClient = {
      create: qboClientInstanceCreateMock,
      read: vi.fn(async () => null),
      update: vi.fn(async () => ({}))
    };
    qboClientCreateMock.mockResolvedValue(mockQboClient);

    const { KnexInvoiceMappingRepository } = await import(
      '../../../../../packages/billing/src/repositories/invoiceMappingRepository'
    );
    vi.spyOn(KnexInvoiceMappingRepository.prototype, 'findInvoiceMapping').mockResolvedValue(null);
    vi.spyOn(KnexInvoiceMappingRepository.prototype, 'findUnlinkedInvoiceMapping').mockResolvedValue(null);
    vi.spyOn(KnexInvoiceMappingRepository.prototype, 'upsertInvoiceMapping').mockResolvedValue(undefined);

    const adapter = new QuickBooksOnlineAdapter();
    const context = buildContext([]);

    const creditMemoPayload = {
      invoice: {
        DocNumber: 'CM-0001',
        TxnDate: '2026-05-01',
        CustomerRef: { value: 'qb-cust-1' },
        Line: [{ Amount: 50, DetailType: 'SalesItemLineDetail', SalesItemLineDetail: { ItemRef: { value: 'ITEM-1' }, Qty: 1, UnitPrice: 50 } }]
      },
      clientId: CLIENT_ID,
      chargeIds: ['charge-cn-1'],
      mapping: { customerId: 'qb-cust-1' },
      totals: { amountCents: 5000 },
      documentType: 'CreditMemo'
    };

    await adapter.deliver({
      documents: [{
        documentId: 'inv-cn-1',
        lineIds: ['line-cn-1'],
        payload: creditMemoPayload as any
      }]
    } as any, context);

    // Should have called qboClient.create with 'CreditMemo' not 'Invoice'
    expect(qboClientInstanceCreateMock).toHaveBeenCalledWith('CreditMemo', expect.any(Object));
    expect(qboClientInstanceCreateMock).not.toHaveBeenCalledWith('Invoice', expect.any(Object));
  });
});

describe('QuickBooksOnlineAdapter delivery realm', () => {
  beforeEach(() => {
    qboClientCreateMock.mockReset();
    getDefaultQboRealmIdMock.mockReset();
    vi.spyOn(dbModule, 'createTenantKnex').mockResolvedValue({ knex: makeKnexMock() as any, tenant: TENANT_ID });
  });

  afterEach(() => {
    // Vitest 4's restoreAllMocks only restores vi.spyOn spies; reset the
    // vi.fn() module mocks too so call history cannot leak between tests.
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it('fails closed without a stamped batch realm even when a default realm exists', async () => {
    getDefaultQboRealmIdMock.mockResolvedValue('realm-default-1');
    const adapter = new QuickBooksOnlineAdapter();
    const context = buildContext([]);
    (context.batch as any).target_realm = null;

    await expect(adapter.deliver({ documents: [] } as any, context)).rejects.toThrow(
      /immutable batch target realm/
    );
    expect(getDefaultQboRealmIdMock).not.toHaveBeenCalled();
    expect(qboClientCreateMock).not.toHaveBeenCalled();
  });

  it('keeps using the batch target realm when one is stamped', async () => {
    qboClientCreateMock.mockResolvedValue({} as any);

    const adapter = new QuickBooksOnlineAdapter();
    const context = buildContext([]);

    await adapter.deliver({ documents: [] } as any, context);

    expect(getDefaultQboRealmIdMock).not.toHaveBeenCalled();
    expect(qboClientCreateMock).toHaveBeenCalledWith(TENANT_ID, 'realm-qbo-demo');
  });

});

describe('QuickBooksOnlineAdapter transform realm', () => {
  beforeEach(() => {
    vi.spyOn(dbModule, 'createTenantKnex').mockResolvedValue({ knex: {} as any, tenant: TENANT_ID });
  });

  afterEach(() => {
    // Vitest 4's restoreAllMocks only restores vi.spyOn spies; reset the
    // vi.fn() module mocks too so call history cannot leak between tests.
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it('fails before mapping work when the batch realm is missing', async () => {
    const adapter = new QuickBooksOnlineAdapter();
    const context = buildContext([]);
    (context.batch as any).target_realm = null;

    await expect(adapter.transform(context)).rejects.toThrow(/immutable batch target realm/);
    expect(dbModule.createTenantKnex).not.toHaveBeenCalled();
    expect(qboClientCreateMock).not.toHaveBeenCalled();
  });
});

// ─── Class & Department transform tests ────────────────────────────────────────

describe('QuickBooksOnlineAdapter class/department transform', () => {
  const mockResolver = {
    resolveServiceMapping: vi.fn(),
    resolveTaxCodeMapping: vi.fn()
  };

  const baseLine: MinimalLine = {
    line_id: 'line-cls-1',
    batch_id: 'batch-cls',
    document_id: INVOICE_ID,
    document_line_id: 'charge-cls-1',
    client_id: CLIENT_ID,
    amount_cents: 10_000,
    currency_code: 'USD',
    status: 'ready',
    payload: null,
    mapping_resolution: null,
    service_period_start: null,
    service_period_end: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };

  const baseInvoice = {
    invoice_id: INVOICE_ID,
    invoice_number: 'INV-CLS-001',
    invoice_date: '2026-01-01',
    due_date: '2026-01-30',
    total_amount: 10_000,
    client_id: CLIENT_ID,
    currency_code: 'USD'
  };

  const baseCharge = {
    item_id: 'charge-cls-1',
    invoice_id: INVOICE_ID,
    service_id: 'svc-cls-1',
    description: 'Managed services',
    quantity: 1,
    unit_price: 10_000,
    net_amount: 10_000,
    total_price: 10_000,
    tax_amount: 0,
    tax_region: null
  };

  const baseClientMapping = {
    clients: new Map([[CLIENT_ID, { client_id: CLIENT_ID, client_name: 'Acme', billing_email: null, payment_terms: null }]]),
    mappings: new Map([[CLIENT_ID, { id: 'm-1', integration_type: 'quickbooks_online', alga_entity_type: 'client', alga_entity_id: CLIENT_ID, external_entity_id: 'qb-cust-1', metadata: null }]])
  };

  beforeEach(() => {
    mockResolver.resolveServiceMapping.mockReset();
    mockResolver.resolveTaxCodeMapping.mockReset();
    getAccountingSyncSettingsMock.mockReset();
    vi.spyOn(dbModule, 'createTenantKnex').mockResolvedValue({ knex: makeKnexMock() as any, tenant: TENANT_ID });
    vi.spyOn(AccountingMappingResolver, 'create').mockResolvedValue(mockResolver as unknown as AccountingMappingResolver);
    mockResolver.resolveTaxCodeMapping.mockResolvedValue(null);
  });

  afterEach(() => {
    // Vitest 4's restoreAllMocks only restores vi.spyOn spies; reset the
    // vi.fn() module mocks too so call history cannot leak between tests.
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it('uses item mapping metadata.classId over tenant default class', async () => {
    // item metadata has classId, tenant also has a default — item wins
    getAccountingSyncSettingsMock.mockResolvedValue({
      autoSyncEnabled: false,
      autoSyncStartDate: null,
      depositAccountRef: null,
      defaultClassRef: { value: 'cls-tenant', name: 'Tenant Default' },
      defaultDepartmentRef: null,
      defaultRealm: null
    });
    mockResolver.resolveServiceMapping.mockResolvedValue({
      external_entity_id: 'ITEM-1',
      metadata: { classId: 'cls-item' }
    });

    const adapter = new QuickBooksOnlineAdapter();
    const context = buildContext([{ ...baseLine }]);
    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(new Map([[INVOICE_ID, baseInvoice]]));
    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(new Map([['charge-cls-1', baseCharge]]));
    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue(baseClientMapping);

    const result = await adapter.transform(context);
    const salesDetail = (result.documents[0].payload as any).invoice.Line[0].SalesItemLineDetail;

    expect(salesDetail.ClassRef).toEqual({ value: 'cls-item' });
  });

  it('falls back to tenant default class when item mapping has no classId', async () => {
    getAccountingSyncSettingsMock.mockResolvedValue({
      autoSyncEnabled: false,
      autoSyncStartDate: null,
      depositAccountRef: null,
      defaultClassRef: { value: 'cls-default', name: 'Managed Services' },
      defaultDepartmentRef: null,
      defaultRealm: null
    });
    mockResolver.resolveServiceMapping.mockResolvedValue({
      external_entity_id: 'ITEM-1',
      metadata: {} // no classId
    });

    const adapter = new QuickBooksOnlineAdapter();
    const context = buildContext([{ ...baseLine }]);
    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(new Map([[INVOICE_ID, baseInvoice]]));
    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(new Map([['charge-cls-1', baseCharge]]));
    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue(baseClientMapping);

    const result = await adapter.transform(context);
    const salesDetail = (result.documents[0].payload as any).invoice.Line[0].SalesItemLineDetail;

    expect(salesDetail.ClassRef).toEqual({ value: 'cls-default' });
  });

  it('omits ClassRef/DepartmentRef when no class or department configured', async () => {
    getAccountingSyncSettingsMock.mockResolvedValue({
      autoSyncEnabled: false,
      autoSyncStartDate: null,
      depositAccountRef: null,
      defaultClassRef: null,
      defaultDepartmentRef: null,
      defaultRealm: null
    });
    mockResolver.resolveServiceMapping.mockResolvedValue({
      external_entity_id: 'ITEM-1',
      metadata: {} // no classId
    });

    const adapter = new QuickBooksOnlineAdapter();
    const context = buildContext([{ ...baseLine }]);
    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(new Map([[INVOICE_ID, baseInvoice]]));
    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(new Map([['charge-cls-1', baseCharge]]));
    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue(baseClientMapping);

    const result = await adapter.transform(context);
    const payload = result.documents[0].payload as any;
    const salesDetail = payload.invoice.Line[0].SalesItemLineDetail;
    const invoiceHeader = payload.invoice;

    expect(salesDetail.ClassRef).toBeUndefined();
    expect(invoiceHeader.DepartmentRef).toBeUndefined();
  });

  it('sets DepartmentRef on the invoice header from tenant default department', async () => {
    getAccountingSyncSettingsMock.mockResolvedValue({
      autoSyncEnabled: false,
      autoSyncStartDate: null,
      depositAccountRef: null,
      defaultClassRef: null,
      defaultDepartmentRef: { value: 'dept-east', name: 'East Region' },
      defaultRealm: null
    });
    mockResolver.resolveServiceMapping.mockResolvedValue({
      external_entity_id: 'ITEM-1',
      metadata: {}
    });

    const adapter = new QuickBooksOnlineAdapter();
    const context = buildContext([{ ...baseLine }]);
    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(new Map([[INVOICE_ID, baseInvoice]]));
    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(new Map([['charge-cls-1', baseCharge]]));
    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue(baseClientMapping);

    const result = await adapter.transform(context);
    const invoiceHeader = (result.documents[0].payload as any).invoice;

    expect(invoiceHeader.DepartmentRef).toEqual({ value: 'dept-east' });
  });
});

describe('QuickBooksOnlineAdapter customer auto-provisioning gate', () => {
  const mockResolver = {
    resolveServiceMapping: vi.fn(),
    resolveTaxCodeMapping: vi.fn(),
    ensureCompanyMapping: vi.fn()
  };

  const gateLine: MinimalLine = {
    line_id: 'line-gate-1',
    batch_id: 'batch-qbo-spec',
    document_id: INVOICE_ID,
    document_line_id: 'charge-gate-1',
    client_id: CLIENT_ID,
    amount_cents: 10_000,
    currency_code: 'USD',
    status: 'ready',
    payload: null,
    mapping_resolution: null,
    service_period_start: null,
    service_period_end: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };

  function spyLoadersWithUnmappedClient(adapter: QuickBooksOnlineAdapter) {
    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-GATE-1',
            invoice_date: '2026-06-05',
            due_date: '2026-06-20',
            total_amount: 10_000,
            client_id: CLIENT_ID,
            currency_code: 'USD'
          }
        ]
      ])
    );
    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          'charge-gate-1',
          {
            item_id: 'charge-gate-1',
            invoice_id: INVOICE_ID,
            service_id: 'svc-gate-1',
            description: 'Managed services',
            quantity: 1,
            unit_price: 10_000,
            net_amount: 10_000,
            total_price: 10_000,
            tax_amount: 0,
            tax_region: null
          }
        ]
      ])
    );
    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([
        [
          CLIENT_ID,
          {
            client_id: CLIENT_ID,
            client_name: 'Unmapped Newco LLC',
            billing_email: 'billing@example.com',
            payment_terms: null
          }
        ]
      ]),
      // No mapping: this client has never been through the wizard.
      mappings: new Map()
    });
  }

  beforeEach(() => {
    mockResolver.resolveServiceMapping.mockReset();
    mockResolver.resolveTaxCodeMapping.mockReset();
    mockResolver.ensureCompanyMapping.mockReset();
    getAccountingSyncSettingsMock.mockReset();
    vi.spyOn(dbModule, 'createTenantKnex').mockResolvedValue({ knex: makeKnexMock() as any, tenant: TENANT_ID });
    vi.spyOn(AccountingMappingResolver, 'create').mockResolvedValue(
      mockResolver as unknown as AccountingMappingResolver
    );
    mockResolver.resolveServiceMapping.mockResolvedValue({
      external_entity_id: 'ITEM-QBO-1',
      metadata: {}
    });
    mockResolver.resolveTaxCodeMapping.mockResolvedValue(null);
  });

  afterEach(() => {
    // Vitest 4's restoreAllMocks only restores vi.spyOn spies; reset the
    // vi.fn() module mocks too so call history cannot leak between tests.
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it('unmapped client with auto-provisioning off (default) → transform refuses to touch the QBO customer list', async () => {
    getAccountingSyncSettingsMock.mockResolvedValue({
      autoSyncEnabled: true,
      autoSyncStartDate: null,
      autoProvisionCustomers: false,
      depositAccountRef: null,
      defaultClassRef: null,
      defaultDepartmentRef: null,
      defaultRealm: null
    });

    const adapter = new QuickBooksOnlineAdapter();
    spyLoadersWithUnmappedClient(adapter);

    await expect(adapter.transform(buildContext([gateLine]))).rejects.toThrow(
      /automatic customer creation is disabled/i
    );
    expect(mockResolver.ensureCompanyMapping).not.toHaveBeenCalled();
  });

  it('unmapped client with auto-provisioning explicitly enabled → transform provisions through the resolver', async () => {
    getAccountingSyncSettingsMock.mockResolvedValue({
      autoSyncEnabled: true,
      autoSyncStartDate: null,
      autoProvisionCustomers: true,
      depositAccountRef: null,
      defaultClassRef: null,
      defaultDepartmentRef: null,
      defaultRealm: null
    });
    mockResolver.ensureCompanyMapping.mockResolvedValue({
      external_entity_id: 'qb-customer-new',
      metadata: {}
    });

    const adapter = new QuickBooksOnlineAdapter();
    spyLoadersWithUnmappedClient(adapter);

    const result = await adapter.transform(buildContext([gateLine]));

    expect(mockResolver.ensureCompanyMapping).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: CLIENT_ID })
    );
    expect((result.documents[0].payload as any).invoice.CustomerRef).toEqual({ value: 'qb-customer-new' });
  });
});
/**
 * Automated Sales Tax changes exactly one thing: in delegate mode the adapter
 * must still tell QuickBooks which lines to tax, because it is deliberately not
 * sending a tax total. Everything else — including all behavior with AST off —
 * has to be untouched.
 */
describe('QuickBooksOnlineAdapter Automated Sales Tax mode', () => {
  const mockResolver = {
    resolveServiceMapping: vi.fn(),
    resolveTaxCodeMapping: vi.fn()
  };

  const baseLine: MinimalLine = {
    line_id: 'line-qbo-ast',
    batch_id: 'batch-qbo-spec',
    document_id: INVOICE_ID,
    document_line_id: 'charge-qbo-1',
    client_id: CLIENT_ID,
    amount_cents: 21_775,
    currency_code: 'USD',
    status: 'ready',
    payload: null,
    mapping_resolution: null,
    service_period_start: null,
    service_period_end: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };

  function stubLoaders(adapter: QuickBooksOnlineAdapter, charge: Record<string, unknown>) {
    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-QBO-AST',
            invoice_date: '2026-04-16',
            due_date: '2026-04-30',
            client_id: CLIENT_ID,
            currency_code: 'USD'
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          'charge-qbo-1',
          {
            item_id: 'charge-qbo-1',
            invoice_id: INVOICE_ID,
            service_id: 'svc-qbo-1',
            description: 'Remote Support - Hourly',
            quantity: 2,
            unit_price: 10_000,
            net_amount: 20_000,
            total_price: 21_775,
            tax_amount: 1_775,
            ...charge
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([
        [CLIENT_ID, { client_id: CLIENT_ID, client_name: 'Acme', billing_email: 'a@a', payment_terms: null }]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-qbo-ast',
            integration_type: 'quickbooks_online',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'external-customer-acme',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });
  }

  async function transformWith(options: {
    astEnabled: boolean;
    taxDelegationMode: 'none' | 'delegate';
    excludeTaxFromExport: boolean;
    charge?: Record<string, unknown>;
    taxCodeMapping?: { external_entity_id: string; metadata: Record<string, unknown> } | null;
  }) {
    isQboAutomatedSalesTaxEnabledMock.mockResolvedValue(options.astEnabled);
    mockResolver.resolveTaxCodeMapping.mockResolvedValue(options.taxCodeMapping ?? null);

    const adapter = new QuickBooksOnlineAdapter();
    stubLoaders(adapter, { tax_region: 'US-NY', ...options.charge });

    const context: AccountingExportAdapterContext = {
      ...buildContext([baseLine]),
      taxDelegationMode: options.taxDelegationMode,
      excludeTaxFromExport: options.excludeTaxFromExport
    } as AccountingExportAdapterContext;

    const result = await adapter.transform(context);
    return (result.documents[0]?.payload as any).invoice;
  }

  beforeEach(() => {
    mockResolver.resolveServiceMapping.mockReset();
    mockResolver.resolveTaxCodeMapping.mockReset();
    isQboAutomatedSalesTaxEnabledMock.mockReset();
    isQboAutomatedSalesTaxEnabledMock.mockResolvedValue(false);
    getQboCompanyCountryMock.mockReset();
    getQboCompanyCountryMock.mockResolvedValue('US');
    vi.spyOn(dbModule, 'createTenantKnex').mockResolvedValue({ knex: makeKnexMock() as any, tenant: TENANT_ID });
    vi.spyOn(AccountingMappingResolver, 'create').mockResolvedValue(
      mockResolver as unknown as AccountingMappingResolver
    );
    mockResolver.resolveServiceMapping.mockResolvedValue({ external_entity_id: 'ITEM-QBO-1', metadata: {} });
    mockResolver.resolveTaxCodeMapping.mockResolvedValue(null);
  });

  afterEach(() => {
    // Vitest 4's restoreAllMocks only restores vi.spyOn spies; reset the
    // vi.fn() module mocks too so call history cannot leak between tests.
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it('AST off, delegate mode: payload is unchanged from the pre-AST behavior', async () => {
    const invoice = await transformWith({
      astEnabled: false,
      taxDelegationMode: 'delegate',
      excludeTaxFromExport: true,
      taxCodeMapping: { external_entity_id: 'TAX-NY', metadata: {} }
    });

    // The whole point of the flag: with it off, no tax signal reaches QuickBooks.
    expect(invoice.TxnTaxDetail).toBeUndefined();
    expect(invoice.Line[0].SalesItemLineDetail.TaxCodeRef).toBeUndefined();
    expect(invoice.Line[0].Amount).toBe(200.0);
    expect(invoice.GlobalTaxCalculation).toBeUndefined();
  });

  it('AST off, internal-tax mode: the mapped tax code and authoritative total are unchanged', async () => {
    const invoice = await transformWith({
      astEnabled: false,
      taxDelegationMode: 'none',
      excludeTaxFromExport: false,
      taxCodeMapping: { external_entity_id: 'TAX-NY', metadata: {} }
    });

    expect(invoice.Line[0].SalesItemLineDetail.TaxCodeRef).toEqual({ value: 'TAX-NY' });
    expect(invoice.TxnTaxDetail).toEqual({ TotalTax: 17.75 });
  });

  it('AST on, delegate mode: sends the mapped tax code per line and no TotalTax', async () => {
    const invoice = await transformWith({
      astEnabled: true,
      taxDelegationMode: 'delegate',
      excludeTaxFromExport: true,
      taxCodeMapping: { external_entity_id: 'TAX-NY', metadata: {} }
    });

    expect(invoice.Line[0].SalesItemLineDetail.TaxCodeRef).toEqual({ value: 'TAX-NY' });
    expect(invoice.TxnTaxDetail).toBeUndefined();
    expect(invoice.Line[0].Amount).toBe(200.0);
  });

  it('AST on, delegate mode: falls back to the TAX pseudo code when no mapping resolves', async () => {
    const invoice = await transformWith({
      astEnabled: true,
      taxDelegationMode: 'delegate',
      excludeTaxFromExport: true,
      taxCodeMapping: null
    });

    expect(invoice.Line[0].SalesItemLineDetail.TaxCodeRef).toEqual({ value: 'TAX' });
    expect(invoice.TxnTaxDetail).toBeUndefined();
  });

  it('AST on, delegate mode: a charge with no tax region still gets the TAX pseudo code', async () => {
    const invoice = await transformWith({
      astEnabled: true,
      taxDelegationMode: 'delegate',
      excludeTaxFromExport: true,
      charge: { tax_region: null }
    });

    expect(invoice.Line[0].SalesItemLineDetail.TaxCodeRef).toEqual({ value: 'TAX' });
  });

  it('AST on, delegate mode: a non-taxable charge says NON out loud', async () => {
    // Since Intuit's 2018 AST change an omitted TaxCodeRef means taxable, so
    // silence is not a way to exempt a line.
    const invoice = await transformWith({
      astEnabled: true,
      taxDelegationMode: 'delegate',
      excludeTaxFromExport: true,
      charge: { is_taxable: false },
      taxCodeMapping: { external_entity_id: 'TAX-NY', metadata: {} }
    });

    expect(invoice.Line[0].SalesItemLineDetail.TaxCodeRef).toEqual({ value: 'NON' });
  });

  // Internal-tax mode on an AST realm still puts a tax code on the line, and
  // Intuit accepts only TAX/NON there — a mapped catalog code faults the whole
  // invoice with "Invalid Line TaxCode" (6100). This is the shape of invoice
  // I001287: one non-taxable line, tax_source switched to internal.
  it('AST on, internal-tax mode: a non-taxable charge carries NON, not the mapped code', async () => {
    const invoice = await transformWith({
      astEnabled: true,
      taxDelegationMode: 'none',
      excludeTaxFromExport: false,
      charge: { is_taxable: false, tax_amount: 0 },
      taxCodeMapping: { external_entity_id: '2', metadata: { externalDisplayName: 'Out of scope (0%)' } }
    });

    expect(invoice.Line[0].SalesItemLineDetail.TaxCodeRef).toEqual({ value: 'NON' });
  });

  it('AST on, internal-tax mode, non-US company: a non-taxable charge keeps the mapped code', async () => {
    getQboCompanyCountryMock.mockResolvedValue('CA');
    const invoice = await transformWith({
      astEnabled: true,
      taxDelegationMode: 'none',
      excludeTaxFromExport: false,
      charge: { is_taxable: false, tax_amount: 0 },
      taxCodeMapping: { external_entity_id: '7', metadata: { externalDisplayName: 'Exempt' } }
    });

    expect(invoice.Line[0].SalesItemLineDetail.TaxCodeRef).toEqual({ value: '7' });
  });

  it('AST on, internal-tax mode, unreadable country: a non-taxable charge still carries NON', async () => {
    getQboCompanyCountryMock.mockResolvedValue(null);
    const invoice = await transformWith({
      astEnabled: true,
      taxDelegationMode: 'none',
      excludeTaxFromExport: false,
      charge: { is_taxable: false, tax_amount: 0 },
      taxCodeMapping: { external_entity_id: '2', metadata: {} }
    });

    expect(invoice.Line[0].SalesItemLineDetail.TaxCodeRef).toEqual({ value: 'NON' });
  });

  it('AST on, delegate mode, non-US company: lines keep their mapped codes, no pseudo codes', async () => {
    getQboCompanyCountryMock.mockResolvedValue('AU');
    const exempt = await transformWith({
      astEnabled: true,
      taxDelegationMode: 'delegate',
      excludeTaxFromExport: true,
      charge: { is_taxable: false, tax_amount: 0 },
      taxCodeMapping: { external_entity_id: '5', metadata: {} }
    });
    expect(exempt.Line[0].SalesItemLineDetail.TaxCodeRef).toEqual({ value: '5' });

    const unmapped = await transformWith({
      astEnabled: true,
      taxDelegationMode: 'delegate',
      excludeTaxFromExport: true,
      charge: { is_taxable: true },
      taxCodeMapping: null
    });
    expect(unmapped.Line[0].SalesItemLineDetail.TaxCodeRef).toBeUndefined();
  });

  describe('allowedLineTaxCodes', () => {
    it('restricts a US AST company to TAX/NON', async () => {
      isQboAutomatedSalesTaxEnabledMock.mockResolvedValue(true);
      const allowed = await new QuickBooksOnlineAdapter().allowedLineTaxCodes('tenant-1', 'realm-9');
      expect(allowed && [...allowed].sort()).toEqual(['NON', 'TAX']);
    });

    it.each(['CA', null])('restricts nothing when the country reads as %s', async (country) => {
      isQboAutomatedSalesTaxEnabledMock.mockResolvedValue(true);
      getQboCompanyCountryMock.mockResolvedValue(country);
      expect(await new QuickBooksOnlineAdapter().allowedLineTaxCodes('tenant-1', 'realm-9')).toBeNull();
    });

    it('restricts nothing off AST or without a realm, and never reads the country', async () => {
      const adapter = new QuickBooksOnlineAdapter();
      expect(await adapter.allowedLineTaxCodes('tenant-1', 'realm-9')).toBeNull();
      isQboAutomatedSalesTaxEnabledMock.mockResolvedValue(true);
      expect(await adapter.allowedLineTaxCodes('tenant-1', null)).toBeNull();
      expect(getQboCompanyCountryMock).not.toHaveBeenCalled();
    });
  });

  it('AST on, internal-tax mode: a taxable charge keeps the mapped tax code', async () => {
    const invoice = await transformWith({
      astEnabled: true,
      taxDelegationMode: 'none',
      excludeTaxFromExport: false,
      charge: { is_taxable: true },
      taxCodeMapping: { external_entity_id: 'TAX-NY', metadata: {} }
    });

    expect(invoice.Line[0].SalesItemLineDetail.TaxCodeRef).toEqual({ value: 'TAX-NY' });
    expect(invoice.TxnTaxDetail).toEqual({ TotalTax: 17.75 });
  });

  it('AST off, internal-tax mode: a non-taxable charge still carries the mapped code', async () => {
    // Off the AST path nothing changes: a non-AST company accepts its own
    // zero-rate codes, and silently rewriting them to NON would be a new bug.
    const invoice = await transformWith({
      astEnabled: false,
      taxDelegationMode: 'none',
      excludeTaxFromExport: false,
      charge: { is_taxable: false, tax_amount: 0 },
      taxCodeMapping: { external_entity_id: '2', metadata: {} }
    });

    expect(invoice.Line[0].SalesItemLineDetail.TaxCodeRef).toEqual({ value: '2' });
  });

  it('never emits GlobalTaxCalculation, which faults on US companies', async () => {
    for (const astEnabled of [false, true]) {
      const invoice = await transformWith({
        astEnabled,
        taxDelegationMode: 'delegate',
        excludeTaxFromExport: true
      });
      expect(invoice.GlobalTaxCalculation).toBeUndefined();
      expect(JSON.stringify(invoice)).not.toContain('GlobalTaxCalculation');
    }
  });

  it('resolves the AST flag once per batch, not once per line', async () => {
    isQboAutomatedSalesTaxEnabledMock.mockResolvedValue(true);
    mockResolver.resolveTaxCodeMapping.mockResolvedValue(null);

    const adapter = new QuickBooksOnlineAdapter();
    stubLoaders(adapter, { tax_region: 'US-NY' });
    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        ['charge-qbo-1', { item_id: 'charge-qbo-1', invoice_id: INVOICE_ID, service_id: 'svc-qbo-1', net_amount: 10_000, total_price: 10_000, tax_amount: 0, tax_region: 'US-NY' }],
        ['charge-qbo-2', { item_id: 'charge-qbo-2', invoice_id: INVOICE_ID, service_id: 'svc-qbo-1', net_amount: 10_000, total_price: 10_000, tax_amount: 0, tax_region: 'US-CA' }]
      ])
    );

    const context: AccountingExportAdapterContext = {
      ...buildContext([baseLine, { ...baseLine, line_id: 'line-qbo-ast-2', document_line_id: 'charge-qbo-2' }]),
      taxDelegationMode: 'delegate',
      excludeTaxFromExport: true
    } as AccountingExportAdapterContext;

    await adapter.transform(context);

    expect(isQboAutomatedSalesTaxEnabledMock).toHaveBeenCalledTimes(1);
    expect(isQboAutomatedSalesTaxEnabledMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_ID,
      'realm-qbo-demo'
    );
  });
});

describe('QuickBooksOnlineAdapter invoice copy recipients', () => {
  const now = new Date().toISOString();
  const line = {
    line_id: 'line-cc-1', batch_id: 'batch-cc', document_id: INVOICE_ID, document_line_id: 'charge-cc-1',
    client_id: CLIENT_ID, amount_cents: 10_000, currency_code: 'USD', status: 'ready', payload: null,
    mapping_resolution: null, service_period_start: null, service_period_end: null, created_at: now, updated_at: now
  };
  const invoice = {
    invoice_id: INVOICE_ID, invoice_number: 'INV-CC-001', invoice_date: '2026-01-01', due_date: '2026-01-30',
    total_amount: 10_000, client_id: CLIENT_ID, currency_code: 'USD'
  };
  const charge = {
    item_id: 'charge-cc-1', invoice_id: INVOICE_ID, service_id: 'svc-cc-1', description: 'Managed services',
    quantity: 1, unit_price: 10_000, net_amount: 10_000, total_price: 10_000, tax_amount: 0, tax_region: null
  };

  beforeEach(() => {
    getAccountingSyncSettingsMock.mockResolvedValue({
      autoSyncEnabled: false, autoSyncStartDate: null, depositAccountRef: null,
      defaultClassRef: null, defaultDepartmentRef: null, defaultRealm: null
    });
    vi.spyOn(dbModule, 'createTenantKnex').mockResolvedValue({ knex: makeKnexMock() as any, tenant: TENANT_ID });
    vi.spyOn(AccountingMappingResolver, 'create').mockResolvedValue({
      resolveServiceMapping: vi.fn(async () => ({ external_entity_id: 'ITEM-1', metadata: null })),
      resolveTaxCodeMapping: vi.fn(async () => null)
    } as unknown as AccountingMappingResolver);
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  const transform = (copies?: string[], billEmail = 'ap@client.test', invoiceType?: string) => {
    const adapter = new QuickBooksOnlineAdapter();
    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(new Map([[INVOICE_ID, invoiceType ? { ...invoice, invoice_type: invoiceType } : invoice]]));
    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(new Map([['charge-cc-1', charge]]));
    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([[CLIENT_ID, { client_id: CLIENT_ID, client_name: 'Acme', billing_email: billEmail, payment_terms: null }]]),
      mappings: new Map([[CLIENT_ID, {
        id: 'm-1', integration_type: 'quickbooks_online', alga_entity_type: 'client',
        alga_entity_id: CLIENT_ID, external_entity_id: 'qb-cust-1', metadata: null
      }]]),
      recipientEmails: new Map([[INVOICE_ID, billEmail]]),
      ...(copies ? { copyEmails: new Map([[INVOICE_ID, copies]]) } : {})
    });
    return adapter.transform(buildContext([line]));
  };

  const deliver = async (transformed: any, exportedCc?: string | null) => {
    const update = vi.fn(async (_type: string, _payload: any) => ({ Id: 'qbo-1', SyncToken: '6', Line: [] }));
    qboClientCreateMock.mockResolvedValue({ create: vi.fn(), read: vi.fn(async () => ({ SyncToken: '5' })), update });
    const { KnexInvoiceMappingRepository } = await import(
      '../../../../../packages/billing/src/repositories/invoiceMappingRepository'
    );
    vi.spyOn(KnexInvoiceMappingRepository.prototype, 'findInvoiceMapping').mockResolvedValue({
      externalInvoiceId: 'qbo-1',
      metadata: exportedCc === undefined ? {} : { exported_bill_email_cc: exportedCc }
    } as any);
    const upsert = vi.spyOn(KnexInvoiceMappingRepository.prototype, 'upsertInvoiceMapping').mockResolvedValue(undefined);
    const result = await new QuickBooksOnlineAdapter().deliver(transformed, buildContext([]));
    return { result, payload: update.mock.calls[0][1], metadata: upsert.mock.calls[0][0].metadata as Record<string, unknown> };
  };

  it('puts copies in BillEmailCc and keeps BillEmail one address', async () => {
    const result = await transform(['ana@client.test', 'books@firm.test']);
    const exported = (result.documents[0].payload as any).invoice;
    expect(exported.BillEmail).toEqual({ Address: 'ap@client.test' });
    expect(exported.BillEmailCc).toEqual({ Address: 'ana@client.test, books@firm.test' });
    expect(result.metadata).not.toHaveProperty('billEmailCcOmitted');
  });

  it('puts no copies on a credit memo, which keeps its one address', async () => {
    const result = await transform(['ana@client.test'], undefined, 'credit_note');
    const payload = result.documents[0].payload as any;
    expect(payload.documentType).toBe('CreditMemo');
    expect(payload.invoice.BillEmail).toEqual({ Address: 'ap@client.test' });
    expect(payload.invoice).not.toHaveProperty('BillEmailCc');
    expect(result.metadata).not.toHaveProperty('billEmailCcOmitted');
  });

  it('leaves the payload as it was when there is nobody to copy', async () => {
    const before = await transform();
    expect(await transform([])).toEqual(before);
    expect((before.documents[0].payload as any).invoice).not.toHaveProperty('BillEmailCc');

    const { payload, metadata, result } = await deliver(before);
    expect(payload).not.toHaveProperty('BillEmailCc');
    expect(metadata).not.toHaveProperty('exported_bill_email_cc');
    expect(result.deliveredLines).toEqual([{ lineId: 'line-cc-1', externalDocumentRef: 'qbo-1' }]);
  });

  it('never sends two addresses as BillEmail', async () => {
    const result = await transform(['ana@client.test'], 'ap@client.test,other@client.test');
    const exported = (result.documents[0].payload as any).invoice;
    expect(exported).not.toHaveProperty('BillEmail');
    expect(exported).not.toHaveProperty('BillEmailCc');
  });

  it('cuts a long list between addresses and reports who was left out at every level', async () => {
    const copies = Array.from({ length: 10 }, (_, index) => `accounts.payable.${index}@client.test`);
    const transformed = await transform(copies);
    const address: string = (transformed.documents[0].payload as any).invoice.BillEmailCc.Address;
    const sent = address.split(', ');
    const omitted = copies.slice(sent.length);

    expect(address.length).toBeLessThanOrEqual(200);
    expect(sent).toEqual(copies.slice(0, sent.length));
    expect(omitted.length).toBeGreaterThan(0);
    expect(transformed.metadata?.billEmailCcOmitted).toEqual([{ invoiceId: INVOICE_ID, emails: omitted }]);

    const { result, metadata } = await deliver(transformed);
    expect(result.deliveredLines[0].metadata).toEqual({ billEmailCcOmitted: omitted });
    expect(result.metadata?.billEmailCcOmitted).toEqual([{ invoiceId: INVOICE_ID, emails: omitted }]);
    expect(metadata.exported_bill_email_cc).toBe(address);
  });

  it('clears the copies in QuickBooks only when an earlier export had set them', async () => {
    const cleared = await deliver(await transform([]), 'ana@client.test');
    expect(cleared.payload.BillEmailCc).toEqual({ Address: '' });
    expect(cleared.metadata.exported_bill_email_cc).toBeNull();

    const again = await deliver(await transform([]), null);
    expect(again.payload).not.toHaveProperty('BillEmailCc');
  });
});

describe('QuickBooksOnlineAdapter tax provider invoices', () => {
  const mockResolver = {
    resolveServiceMapping: vi.fn(),
    resolveTaxCodeMapping: vi.fn(),
    resolveProviderTaxCodeMapping: vi.fn(),
    resolveDiscountMapping: vi.fn()
  };

  function makeLine(lineId: string, chargeId: string, amountCents: number): MinimalLine {
    const now = new Date().toISOString();
    return {
      line_id: lineId,
      batch_id: 'batch-qbo-spec',
      document_id: INVOICE_ID,
      document_line_id: chargeId,
      client_id: CLIENT_ID,
      amount_cents: amountCents,
      currency_code: 'USD',
      status: 'ready',
      payload: null,
      mapping_resolution: null,
      service_period_start: null,
      service_period_end: null,
      created_at: now,
      updated_at: now
    };
  }

  beforeEach(() => {
    mockResolver.resolveServiceMapping.mockReset();
    mockResolver.resolveTaxCodeMapping.mockReset();
    mockResolver.resolveProviderTaxCodeMapping.mockReset();
    mockResolver.resolveDiscountMapping.mockReset();
    isQboAutomatedSalesTaxEnabledMock.mockResolvedValue(false);
    getQboCompanyCountryMock.mockResolvedValue('US');
    getAccountingSyncSettingsMock.mockResolvedValue({
      autoSyncEnabled: false,
      autoSyncStartDate: null,
      depositAccountRef: null,
      defaultClassRef: null,
      defaultDepartmentRef: null,
      defaultRealm: null
    });
    vi.spyOn(dbModule, 'createTenantKnex').mockResolvedValue({ knex: makeKnexMock() as any, tenant: TENANT_ID });
    vi.spyOn(AccountingMappingResolver, 'create').mockResolvedValue(
      mockResolver as unknown as AccountingMappingResolver
    );
    mockResolver.resolveServiceMapping.mockResolvedValue({ external_entity_id: 'ITEM-1', metadata: null });
    mockResolver.resolveDiscountMapping.mockResolvedValue({ external_entity_id: 'DISC-1', metadata: null });
    mockResolver.resolveTaxCodeMapping.mockResolvedValue({ external_entity_id: 'REGION-TAX', metadata: null });
    mockResolver.resolveProviderTaxCodeMapping.mockResolvedValue({ external_entity_id: 'TAX', metadata: null });
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  function setupAdapter(invoice: Record<string, any>, charges: Array<Record<string, any>>) {
    const adapter = new QuickBooksOnlineAdapter();
    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(new Map([[INVOICE_ID, invoice]]));
    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(new Map(charges.map((c) => [c.item_id, c])));
    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([[CLIENT_ID, { client_id: CLIENT_ID, client_name: 'Acme', billing_email: 'ap@acme.test', payment_terms: null }]]),
      mappings: new Map([[CLIENT_ID, {
        id: 'm-1',
        integration_type: 'quickbooks_online',
        alga_entity_type: 'client',
        alga_entity_id: CLIENT_ID,
        external_entity_id: 'qb-cust-1',
        metadata: null
      }]])
    });
    return adapter;
  }

  it('uses the single provider tax mapping, applies NON to exempt lines on US AST, and sends stored provider TotalTax', async () => {
    isQboAutomatedSalesTaxEnabledMock.mockResolvedValue(true);
    getQboCompanyCountryMock.mockResolvedValue('US');

    const adapter = setupAdapter(
      {
        invoice_id: INVOICE_ID,
        invoice_number: 'INV-QBO-PROV-1',
        invoice_date: '2026-03-01',
        due_date: '2026-03-31',
        total_amount: 14_873,
        client_id: CLIENT_ID,
        currency_code: 'USD',
        tax_source: 'internal',
        tax_provider: 'fake'
      },
      [
        {
          item_id: 'c-taxable',
          invoice_id: INVOICE_ID,
          service_id: 'svc-1',
          description: 'Managed Services',
          quantity: 1,
          unit_price: 10_000,
          net_amount: 10_000,
          tax_amount: 873, // provider tax differing from nominal rate
          total_price: 10_873,
          tax_region: 'US-NY',
          is_taxable: true
        },
        {
          item_id: 'c-discount',
          invoice_id: INVOICE_ID,
          service_id: null,
          description: 'Partner Discount',
          quantity: 1,
          unit_price: -1_000,
          net_amount: -1_000,
          tax_amount: 0,
          total_price: -1_000,
          tax_region: null,
          is_taxable: false,
          is_discount: true,
          applies_to_item_id: 'c-taxable'
        },
        {
          item_id: 'c-exempt',
          invoice_id: INVOICE_ID,
          service_id: 'svc-1',
          description: 'Exempt Equipment',
          quantity: 1,
          unit_price: 5_000,
          net_amount: 5_000,
          tax_amount: 0,
          total_price: 5_000,
          tax_region: 'US-CA',
          is_taxable: false
        }
      ]
    );

    const context = buildContext([
      makeLine('l-1', 'c-taxable', 10_873),
      makeLine('l-2', 'c-discount', -1_000),
      makeLine('l-3', 'c-exempt', 5_000)
    ]);
    context.taxDelegationMode = 'none';
    context.excludeTaxFromExport = false;

    const result = await adapter.transform(context);
    expect(result.metadata).toMatchObject({
      taxDelegationMode: 'none',
      taxExcluded: false
    });

    const qboInvoice = (result.documents[0].payload as any).invoice;
    expect(qboInvoice.TxnTaxDetail).toEqual({ TotalTax: 8.73 });
    expect(qboInvoice.Line[0].SalesItemLineDetail.TaxCodeRef).toEqual({ value: 'TAX' });
    expect(qboInvoice.Line[1].SalesItemLineDetail.TaxCodeRef).toEqual({ value: 'TAX' });
    expect(qboInvoice.Line[2].SalesItemLineDetail.TaxCodeRef).toEqual({ value: 'NON' });
    expect(mockResolver.resolveProviderTaxCodeMapping).toHaveBeenCalledTimes(1);
    expect(mockResolver.resolveTaxCodeMapping).not.toHaveBeenCalled();
  });

  it('keeps non-provider invoices on per-region tax mapping without calling resolveProviderTaxCodeMapping', async () => {
    const adapter = setupAdapter(
      {
        invoice_id: INVOICE_ID,
        invoice_number: 'INV-QBO-INT-1',
        invoice_date: '2026-03-01',
        due_date: '2026-03-31',
        total_amount: 10_800,
        client_id: CLIENT_ID,
        currency_code: 'USD',
        tax_source: 'internal',
        tax_provider: null
      },
      [
        {
          item_id: 'c-1',
          invoice_id: INVOICE_ID,
          service_id: 'svc-1',
          description: 'Managed Services',
          quantity: 1,
          unit_price: 10_000,
          net_amount: 10_000,
          tax_amount: 800,
          total_price: 10_800,
          tax_region: 'US-NY',
          is_taxable: true
        }
      ]
    );

    const result = await adapter.transform(buildContext([makeLine('l-1', 'c-1', 10_800)]));
    const qboInvoice = (result.documents[0].payload as any).invoice;
    expect(qboInvoice.Line[0].SalesItemLineDetail.TaxCodeRef).toEqual({ value: 'REGION-TAX' });
    expect(qboInvoice.TxnTaxDetail).toEqual({ TotalTax: 8 });
    expect(mockResolver.resolveTaxCodeMapping).toHaveBeenCalledWith(
      expect.objectContaining({ taxRegionId: 'US-NY' })
    );
    expect(mockResolver.resolveProviderTaxCodeMapping).not.toHaveBeenCalled();
  });
});
