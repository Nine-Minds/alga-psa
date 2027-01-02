import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import axios from 'axios';

import { XeroAdapter } from '../../../../../packages/billing/src/adapters/accounting/xeroAdapter';
import { AccountingExportAdapterContext } from '@alga-psa/types';
import { AccountingMappingResolver } from '../../../../../packages/billing/src/services/accountingMappingResolver';
import {
  XeroClientService,
  XERO_CLIENT_ID_SECRET_NAME,
  XERO_CLIENT_SECRET_SECRET_NAME,
  XERO_CREDENTIALS_SECRET_NAME
} from '@alga-psa/integrations/lib/xero/xeroClientService';
import * as coreSecrets from '@alga-psa/core/secrets';
// The adapter resolves its knex via @alga-psa/db; mock createTenantKnex there so
// the spec never opens a real DB connection (the queries themselves are stubbed).
const createTenantKnexMock = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  createTenantKnex: createTenantKnexMock,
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

/**
 * Specs referenced from:
 * https://developer.xero.com/documentation/accounting/invoices
 */

const TENANT_ID = 'tenant-xero-spec';
const BATCH_ID = 'batch-xero-spec';
const INVOICE_ID = 'inv-xero-spec';
const CHARGE_ID = 'charge-xero-spec';
const CLIENT_ID = 'client-xero-spec';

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
      batch_id: BATCH_ID,
      tenant: TENANT_ID,
      adapter_type: 'xero',
      export_type: 'invoice',
      target_realm: 'realm-demo',
      status: 'ready',
      queued_at: now,
      created_at: now,
      updated_at: now,
      notes: null
    } as any,
    lines: lines as any
  };
}

describe('XeroAdapter – spec validation scaffolding', () => {
  const mockResolver = {
    resolveServiceMapping: vi.fn(),
    resolveTaxCodeMapping: vi.fn(),
    resolveProviderTaxCodeMapping: vi.fn(),
    resolveDiscountMapping: vi.fn()
  };
  // Captures the transform-time evidence writes to accounting_export_lines
  // (mapping_resolution.serviceTarget snapshots).
  const lineUpdateSpy = vi.fn(async () => 1);

  const baseLine: MinimalLine = {
    line_id: 'line-1',
    batch_id: BATCH_ID,
    document_id: INVOICE_ID,
    document_line_id: CHARGE_ID,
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
    mockResolver.resolveProviderTaxCodeMapping.mockReset();
    mockResolver.resolveProviderTaxCodeMapping.mockResolvedValue(null);
    mockResolver.resolveDiscountMapping.mockReset();
    mockResolver.resolveDiscountMapping.mockResolvedValue(null);
    lineUpdateSpy.mockClear();
    // Callable, chainable knex so the invoice-mapping lookup in transform() finds no
    // existing mapping (first() -> undefined) and proceeds to build a fresh payload.
    const knexSub: any = {
      where: () => knexSub,
      orWhere: () => knexSub,
      whereNull: () => knexSub,
      orWhereNull: () => knexSub,
      whereNotNull: () => knexSub,
      orWhereNotNull: () => knexSub,
    };
    const knexQb: any = {
      select: () => knexQb,
      where: (arg: any) => { if (typeof arg === 'function') arg(knexSub); return knexQb; },
      andWhere: (arg: any) => { if (typeof arg === 'function') arg(knexSub); return knexQb; },
      orderByRaw: () => knexQb,
      first: async () => undefined,
      insert: () => knexQb,
      onConflict: () => knexQb,
      merge: async () => 1,
      update: lineUpdateSpy,
    };
    const knexMock: any = () => knexQb;
    knexMock.raw = (sql: string) => ({ __raw: sql });
    // Charge expansion probes for the mid-period adjustments table before it
    // projects contract-change descriptions; this batch carries none.
    knexMock.schema = { hasTable: async () => false };
    // deliver() runs inside withTransaction; hand the same mock back as the trx.
    knexMock.transaction = async (cb: any) => cb(knexMock);
    createTenantKnexMock.mockResolvedValue({ knex: knexMock, tenant: TENANT_ID });
    vi.spyOn(AccountingMappingResolver, 'create').mockResolvedValue(mockResolver as unknown as AccountingMappingResolver);
    mockResolver.resolveServiceMapping.mockResolvedValue({
      external_entity_id: 'ITEM-001',
      metadata: {
        accountCode: '200',
        taxType: 'OUTPUT',
        lineAmountType: 'Exclusive',
        tracking: [{ name: 'Region', option: 'North' }]
      }
    });
    mockResolver.resolveTaxCodeMapping.mockResolvedValue({
      external_entity_id: 'OUTPUT',
      metadata: {
        components: [
          { name: 'GST', rate: 15 }
        ]
      }
    });
  });

  afterEach(() => {
    // Vitest 4's restoreAllMocks only restores vi.spyOn spies; reset the
    // vi.fn() module mocks too so call history cannot leak between tests.
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it('builds invoice payloads that satisfy POST Invoices required fields', async () => {
    const adapter = new XeroAdapter();
    const context = buildContext([baseLine]);
    const invoiceDate = '2025-02-10';

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-1001',
            invoice_date: invoiceDate,
            due_date: '2025-02-20',
            client_id: CLIENT_ID,
            currency_code: 'USD'
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          CHARGE_ID,
          {
            item_id: CHARGE_ID,
            invoice_id: INVOICE_ID,
            service_id: 'svc-123',
            description: 'Consulting services',
            quantity: 1,
            unit_price: 11_110,
            net_amount: 11_110,
            total_price: 12_345,
            tax_amount: 1_235,
            tax_region: 'tax-region'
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
            billing_email: 'billing@example.com'
          }
        ]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-1',
            integration_type: 'xero',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'external-contact-1',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });

    const result = await adapter.transform(context);
    expect(result.documents).toHaveLength(1);

    const document = result.documents[0];
    const payload = document.payload as Record<string, any>;
    const invoice = payload.invoice;
    expect(invoice).toBeTruthy();
    expect(invoice.contactId).toBe('external-contact-1');
    expect(invoice.lines).toHaveLength(1);
    expect(invoice.amountCents).toBeGreaterThan(0);
    expect(invoice.invoiceDate).toBe('2025-02-10');
    expect(invoice.dueDate).toBe('2025-02-20');
    expect(['Exclusive', 'Inclusive', 'NoTax']).toContain(invoice.lineAmountType);
    const line = invoice.lines[0];
    expect(line.description).toMatch(/Consulting services/);
    expect(line.itemCode).toBe('ITEM-001');
    expect(line.accountCode).toBe('200');
    expect(line.taxType).toBe('OUTPUT');
    expect(line.tracking?.[0]).toMatchObject({ name: 'Region', option: 'North' });
    expect(Array.isArray(line.taxComponents ?? [])).toBe(true);
    // Regression: LineAmount is the pre-tax net; qty × unitAmount reconciles against it.
    expect(line.amountCents).toBe(11_110);
    expect(line.quantity! * line.unitAmountCents!).toBe(line.amountCents);
    expect(line.taxAmountCents).toBe(1_235);
  });

  it('merges mapping and resolver tax metadata to include multiple tax components', async () => {
    const adapter = new XeroAdapter();
    const context = buildContext([baseLine]);

    mockResolver.resolveServiceMapping.mockResolvedValue({
      external_entity_id: 'ITEM-002',
      metadata: {
        accountCode: '400',
        taxType: 'TAX001',
        tracking: [{ name: 'Region', option: 'West' }],
        taxComponents: [
          { name: 'GST', rate: 5, amountCents: 500 },
          { name: 'PST', rate: 7, amountCents: 700 }
        ]
      }
    });

    mockResolver.resolveTaxCodeMapping.mockResolvedValue({
      external_entity_id: 'TAX001',
      metadata: {
        components: [
          { name: 'GST', rate: 5, amountCents: 500 },
          { name: 'PST', rate: 7, amountCents: 700 }
        ]
      }
    });

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-2001',
            invoice_date: '2025-03-01',
            due_date: '2025-03-15',
            client_id: CLIENT_ID,
            currency_code: 'CAD'
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          CHARGE_ID,
          {
            item_id: CHARGE_ID,
            invoice_id: INVOICE_ID,
            service_id: 'svc-456',
            description: 'Managed backup',
            quantity: 1,
            unit_price: 17_600,
            net_amount: 17_600,
            total_price: 20_000,
            tax_amount: 2_400,
            tax_region: 'tax-region'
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
            client_name: 'Northwind',
            billing_email: 'finance@northwind.test'
          }
        ]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-1',
            integration_type: 'xero',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'external-contact-20',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });

    const result = await adapter.transform(context);
    const document = result.documents[0];
    const invoice = (document.payload as Record<string, any>).invoice;
    const line = invoice.lines[0];
    expect(line.taxComponents).toEqual([
      { name: 'GST', rate: 5, amountCents: 500 },
      { name: 'PST', rate: 7, amountCents: 700 }
    ]);
    expect(invoice.lineAmountType).toBe('Exclusive');
  });

  it('carries canonical service-period ranges through Xero line payloads and keeps null fallbacks periodless', async () => {
    const adapter = new XeroAdapter();
    const context = buildContext([
      {
        ...baseLine,
        line_id: 'line-range',
        document_line_id: 'charge-range',
        service_period_start: '2025-01-01T00:00:00.000Z',
        service_period_end: '2025-03-01T00:00:00.000Z',
        payload: {
          service_period_source: 'canonical_detail_periods'
        }
      },
      {
        ...baseLine,
        line_id: 'line-financial',
        document_line_id: 'charge-financial',
        amount_cents: 4_000,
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
            invoice_number: 'INV-3001',
            invoice_date: '2025-03-01',
            due_date: '2025-03-15',
            client_id: CLIENT_ID,
            currency_code: 'USD'
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          'charge-range',
          {
            item_id: 'charge-range',
            invoice_id: INVOICE_ID,
            service_id: 'svc-range',
            description: 'Managed services',
            quantity: 1,
            unit_price: 11_110,
            net_amount: 11_110,
            total_price: 12_345,
            tax_amount: 1_235,
            tax_region: 'tax-region'
          }
        ],
        [
          'charge-financial',
          {
            item_id: 'charge-financial',
            invoice_id: INVOICE_ID,
            service_id: 'svc-financial',
            description: 'Credit adjustment',
            quantity: 1,
            unit_price: 4_000,
            net_amount: 4_000,
            total_price: 4_000,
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
            billing_email: 'billing@example.com'
          }
        ]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-1',
            integration_type: 'xero',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'external-contact-1',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });

    const result = await adapter.transform(context);
    const invoice = (result.documents[0]?.payload as Record<string, any>).invoice;
    expect(invoice.lines).toHaveLength(2);
    expect(invoice.lines[0]).toMatchObject({
      servicePeriodStart: '2025-01-01T00:00:00.000Z',
      servicePeriodEnd: '2025-03-01T00:00:00.000Z'
    });
    expect(invoice.lines[1]).toMatchObject({
      servicePeriodStart: null,
      servicePeriodEnd: null
    });
  });

  it('T274: Xero adapter preserves mixed-cadence recurring service periods line-by-line inside one exported invoice', async () => {
    const adapter = new XeroAdapter();
    const context = buildContext([
      {
        ...baseLine,
        line_id: 'line-client-cadence',
        document_line_id: 'charge-client-cadence',
        service_period_start: '2025-02-01T00:00:00.000Z',
        service_period_end: '2025-03-01T00:00:00.000Z',
        payload: {
          service_period_source: 'canonical_detail_periods',
          cadence_owner: 'client'
        }
      },
      {
        ...baseLine,
        line_id: 'line-contract-cadence',
        document_line_id: 'charge-contract-cadence',
        amount_cents: 9_500,
        service_period_start: '2025-02-08T00:00:00.000Z',
        service_period_end: '2025-03-08T00:00:00.000Z',
        payload: {
          service_period_source: 'canonical_detail_periods',
          cadence_owner: 'contract'
        }
      }
    ]);

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-274',
            invoice_date: '2025-02-10',
            due_date: '2025-02-25',
            client_id: CLIENT_ID,
            currency_code: 'USD'
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          'charge-client-cadence',
          {
            item_id: 'charge-client-cadence',
            invoice_id: INVOICE_ID,
            service_id: 'svc-client-cadence',
            description: 'Client cadence managed services',
            quantity: 1,
            unit_price: 11_110,
            net_amount: 11_110,
            total_price: 12_345,
            tax_amount: 1_235,
            tax_region: 'tax-region'
          }
        ],
        [
          'charge-contract-cadence',
          {
            item_id: 'charge-contract-cadence',
            invoice_id: INVOICE_ID,
            service_id: 'svc-contract-cadence',
            description: 'Contract cadence backup',
            quantity: 1,
            unit_price: 8_550,
            net_amount: 8_550,
            total_price: 9_500,
            tax_amount: 950,
            tax_region: 'tax-region'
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
            billing_email: 'billing@example.com'
          }
        ]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-1',
            integration_type: 'xero',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'external-contact-1',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });

    const result = await adapter.transform(context);
    const invoice = (result.documents[0]?.payload as Record<string, any>).invoice;
    expect(invoice.lines).toHaveLength(2);
    expect(invoice.lines[0]).toMatchObject({
      servicePeriodStart: '2025-02-01T00:00:00.000Z',
      servicePeriodEnd: '2025-03-01T00:00:00.000Z'
    });
    expect(invoice.lines[1]).toMatchObject({
      servicePeriodStart: '2025-02-08T00:00:00.000Z',
      servicePeriodEnd: '2025-03-08T00:00:00.000Z'
    });
  });

  it('delivers payloads conforming to Xero POST expectations', async () => {
    const adapter = new XeroAdapter();
    const context = buildContext([baseLine]);

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: null,
            invoice_date: '2025-02-05',
            due_date: '2025-02-28',
            client_id: CLIENT_ID,
            currency_code: 'USD'
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          CHARGE_ID,
          {
            item_id: CHARGE_ID,
            invoice_id: INVOICE_ID,
            service_id: 'svc-123',
            description: 'Monthly subscription',
            quantity: 2,
            unit_price: 6_000,
            net_amount: 12_000,
            total_price: 12_000,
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
            client_name: 'Example Ltd',
            billing_email: 'accounts@example.com'
          }
        ]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-1',
            integration_type: 'xero',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'external-contact-123',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });

    const transformResult = await adapter.transform(context);

    const createSpy = vi.spyOn(XeroClientService, 'create').mockResolvedValue({
      createInvoices: async (payloads: any[]) => {
        expect(payloads).toHaveLength(1);
        const invoice = payloads[0];
        expect(invoice.contactId).toBe('external-contact-123');
        expect(invoice.lines.length).toBeGreaterThan(0);
        expect(invoice.lineAmountType === 'Exclusive' || invoice.lineAmountType === 'Inclusive' || invoice.lineAmountType === 'NoTax').toBe(true);
        invoice.lines.forEach((line: any) => {
          expect(typeof line.description).toBe('string');
          expect(line.description.length).toBeGreaterThan(0);
          expect(line.accountCode || line.itemCode).toBeTruthy();
        });
        expect(invoice.invoiceDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(invoice.dueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        return payloads.map((payload) => ({
          status: 'success',
          invoiceId: `XERO-${payload.invoiceId}`,
          documentId: payload.invoiceId
        }));
      }
    } as unknown as XeroClientService);

    const delivery = await adapter.deliver(transformResult, context);
    expect(delivery.deliveredLines).toHaveLength(1);
    expect(createSpy).toHaveBeenCalledWith(TENANT_ID, 'realm-demo');
  });

  // Regression: historically the adapter sent tax-inclusive total_price as LineAmount while
  // UnitAmount was pre-tax. Xero silently normalized (qty → 1, tax → 0), which dropped sales
  // tax liability out of Xero's books. The adapter now sources LineAmount from net_amount.
  it('sends LineAmount = net_amount (pre-tax) so Qty × UnitAmount reconciles', async () => {
    const adapter = new XeroAdapter();
    const context = buildContext([baseLine]);

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-TAX',
            invoice_date: '2026-04-16',
            due_date: '2026-04-30',
            client_id: CLIENT_ID,
            currency_code: 'USD'
          }
        ]
      ])
    );

    // Mirrors the real Acme smoke-test case: qty 2 @ $100, 8.875% NY tax → net 20000, tax 1775, total 21775.
    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          CHARGE_ID,
          {
            item_id: CHARGE_ID,
            invoice_id: INVOICE_ID,
            service_id: 'svc-123',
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
        [CLIENT_ID, { client_id: CLIENT_ID, client_name: 'Acme', billing_email: 'a@a' }]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-1',
            integration_type: 'xero',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'external-contact-acme',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });

    const result = await adapter.transform(context);
    const invoice = (result.documents[0].payload as Record<string, any>).invoice;
    const line = invoice.lines[0];

    expect(line.amountCents).toBe(20_000); // pre-tax net, not 21_775
    expect(line.quantity).toBe(2);
    expect(line.unitAmountCents).toBe(10_000);
    expect(line.quantity * line.unitAmountCents).toBe(line.amountCents); // reconciles
    expect(line.taxAmountCents).toBe(1_775);
    expect(invoice.lineAmountType).toBe('Exclusive');
    // Invoice-level amountCents mirrors the sum of pre-tax line amounts.
    expect(invoice.amountCents).toBe(20_000);
  });

  it('exports a service-less automatic discount through the realm discount mapping (account mode)', async () => {
    const adapter = new XeroAdapter();
    const context = buildContext([baseLine]);
    mockResolver.resolveDiscountMapping.mockResolvedValue({
      external_entity_id: '260',
      metadata: { xeroTargetKind: 'account' }
    });

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-DISC',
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
          CHARGE_ID,
          {
            item_id: CHARGE_ID,
            invoice_id: INVOICE_ID,
            service_id: null,
            description: 'Loyalty discount 10%',
            quantity: '1.00',
            unit_price: 0,
            net_amount: -2_500,
            total_price: -2_500,
            tax_amount: 0,
            is_discount: true,
            tax_region: null
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([
        [CLIENT_ID, { client_id: CLIENT_ID, client_name: 'Acme', billing_email: 'a@a' }]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-1',
            integration_type: 'xero',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'external-contact-acme',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });

    const result = await adapter.transform(context);
    const line = (result.documents[0].payload as Record<string, any>).invoice.lines[0];

    expect(mockResolver.resolveServiceMapping).not.toHaveBeenCalled();
    expect(line.accountCode).toBe('260');
    expect(line.itemCode).toBeUndefined();
    expect(line.amountCents).toBe(-2_500);
    expect(line.quantity * line.unitAmountCents).toBe(line.amountCents);
  });

  // Regression (alga-2026-0002643): 5 min at $125/h is stored as 0.08 h with a
  // $10.42 amount. Xero keeps too few quantity decimals to express the hours,
  // so the line goes out as a single unit at the line amount.
  it('sends a pair that multiplies back to the amount when stored hours were rounded', async () => {
    const adapter = new XeroAdapter();
    const context = buildContext([baseLine]);

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-ROUND',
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
          CHARGE_ID,
          {
            item_id: CHARGE_ID,
            invoice_id: INVOICE_ID,
            service_id: 'svc-123',
            description: 'Break Fix/Labor',
            quantity: '0.08', // numeric columns arrive as strings
            unit_price: 12_500,
            net_amount: 1_042,
            total_price: 1_042,
            tax_amount: 0,
            tax_region: 'US-NY'
          }
        ]
      ])
    );

    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([
        [CLIENT_ID, { client_id: CLIENT_ID, client_name: 'Acme', billing_email: 'a@a' }]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-1',
            integration_type: 'xero',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'external-contact-acme',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });

    const result = await adapter.transform(context);
    const line = (result.documents[0].payload as Record<string, any>).invoice.lines[0];

    expect(line.amountCents).toBe(1_042);
    expect(line.quantity * line.unitAmountCents).toBe(line.amountCents);
    expect(line.quantity).toBe(1);
  });

  it('throws XERO_CHARGE_MISSING_NET_AMOUNT when a charge has no net_amount', async () => {
    const adapter = new XeroAdapter();
    const context = buildContext([baseLine]);

    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-NONET',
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
          CHARGE_ID,
          {
            item_id: CHARGE_ID,
            invoice_id: INVOICE_ID,
            service_id: 'svc-123',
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
        [CLIENT_ID, { client_id: CLIENT_ID, client_name: 'Acme', billing_email: 'a@a' }]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-1',
            integration_type: 'xero',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'external-contact-acme',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });

    await expect(adapter.transform(context)).rejects.toMatchObject({
      code: 'XERO_CHARGE_MISSING_NET_AMOUNT'
    });
  });

  function mockStandardLoads(adapter: XeroAdapter) {
    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(
      new Map([
        [
          INVOICE_ID,
          {
            invoice_id: INVOICE_ID,
            invoice_number: 'INV-ACCT',
            invoice_date: '2026-08-30',
            due_date: '2026-09-13',
            client_id: CLIENT_ID,
            currency_code: 'AUD'
          }
        ]
      ])
    );
    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map([
        [
          CHARGE_ID,
          {
            item_id: CHARGE_ID,
            invoice_id: INVOICE_ID,
            service_id: 'svc-it-pro',
            description: 'IT Professional Services',
            quantity: 2,
            unit_price: 10_000,
            net_amount: 20_000,
            total_price: 22_000,
            tax_amount: 2_000,
            tax_region: 'AU'
          }
        ]
      ])
    );
    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([
        [CLIENT_ID, { client_id: CLIENT_ID, client_name: 'EQUIT-like', billing_email: 'b@b' }]
      ]),
      mappings: new Map([
        [
          CLIENT_ID,
          {
            id: 'mapping-1',
            integration_type: 'xero',
            alga_entity_type: 'client',
            alga_entity_id: CLIENT_ID,
            external_entity_id: 'external-contact-equit',
            metadata: { source: 'mapping_table' }
          }
        ]
      ])
    });
  }

  it('account-mode mapping sends AccountCode and no itemCode at all (alga0002321)', async () => {
    const adapter = new XeroAdapter();
    const context = buildContext([baseLine]);

    // Org with zero Items: the service maps explicitly to revenue account 200.
    mockResolver.resolveServiceMapping.mockResolvedValue({
      external_entity_id: '200',
      metadata: { xeroTargetKind: 'account' },
      source: 'service'
    });
    mockResolver.resolveTaxCodeMapping.mockResolvedValue({
      external_entity_id: 'OUTPUT',
      metadata: null
    });

    mockStandardLoads(adapter);

    const result = await adapter.transform(context);
    const invoice = (result.documents[0].payload as Record<string, any>).invoice;
    const line = invoice.lines[0];

    expect(line.accountCode).toBe('200');
    // Not '', not the account display name, not present at all.
    expect(line.itemCode).toBeUndefined();
    // Tax, quantity, and amount behavior are unchanged by account mode.
    expect(line.taxType).toBe('OUTPUT');
    expect(line.quantity).toBe(2);
    expect(line.amountCents).toBe(20_000);
    expect(invoice.lineAmountType).toBe('Exclusive');
  });

  it('snapshots the resolved target kind/code/realm into mapping_resolution evidence', async () => {
    const adapter = new XeroAdapter();
    const context = buildContext([baseLine]);

    mockResolver.resolveServiceMapping.mockResolvedValue({
      external_entity_id: '200',
      metadata: { xeroTargetKind: 'account' },
      source: 'service'
    });
    mockResolver.resolveTaxCodeMapping.mockResolvedValue({
      external_entity_id: 'OUTPUT',
      metadata: null
    });

    mockStandardLoads(adapter);
    await adapter.transform(context);

    expect(lineUpdateSpy).toHaveBeenCalledTimes(1);
    const written = lineUpdateSpy.mock.calls[0][0] as Record<string, any>;
    expect(JSON.parse(written.mapping_resolution)).toMatchObject({
      serviceTarget: {
        kind: 'account',
        code: '200',
        realm: 'realm-demo',
        source: 'service'
      }
    });
  });

  it('legacy mapping without a target kind stays item mode — no silent account conversion', async () => {
    const adapter = new XeroAdapter();
    const context = buildContext([baseLine]);

    // Legacy row: code 200 stored pre-account-mode, no xeroTargetKind. Even
    // though a same-code account exists remotely, the exporter must keep item
    // semantics (ItemCode=200) rather than guess.
    mockResolver.resolveServiceMapping.mockResolvedValue({
      external_entity_id: '200',
      metadata: {},
      source: 'service'
    });
    mockResolver.resolveTaxCodeMapping.mockResolvedValue({
      external_entity_id: 'OUTPUT',
      metadata: null
    });

    mockStandardLoads(adapter);
    const result = await adapter.transform(context);
    const line = (result.documents[0].payload as Record<string, any>).invoice.lines[0];

    expect(line.itemCode).toBe('200');
    expect(line.accountCode).toBeUndefined();

    const written = lineUpdateSpy.mock.calls[0][0] as Record<string, any>;
    expect(JSON.parse(written.mapping_resolution).serviceTarget.kind).toBe('item');
  });

  it('rejects an unrecognised stored target kind fail-closed', async () => {
    const adapter = new XeroAdapter();
    const context = buildContext([baseLine]);

    mockResolver.resolveServiceMapping.mockResolvedValue({
      external_entity_id: '200',
      metadata: { xeroTargetKind: 'ledger' },
      source: 'service'
    });
    mockResolver.resolveTaxCodeMapping.mockResolvedValue(null);

    mockStandardLoads(adapter);
    await expect(adapter.transform(context)).rejects.toMatchObject({
      code: 'XERO_SERVICE_MAPPING_KIND_INVALID'
    });
  });
});

describe('XeroAdapter realm requirements', () => {
  beforeEach(() => {
    createTenantKnexMock.mockResolvedValue({ knex: {} as any, tenant: TENANT_ID });
  });

  afterEach(() => {
    // Vitest 4's restoreAllMocks only restores vi.spyOn spies; reset the
    // vi.fn() module mocks too so call history cannot leak between tests.
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it('fails transform before any mapping or provider work when the batch realm is missing', async () => {
    const adapter = new XeroAdapter();
    const context = buildContext([]);
    (context.batch as any).target_realm = null;
    const clientCreate = vi.spyOn(XeroClientService, 'create');

    await expect(adapter.transform(context)).rejects.toThrow(/immutable batch target realm/);
    expect(createTenantKnexMock).not.toHaveBeenCalled();
    expect(clientCreate).not.toHaveBeenCalled();
  });

  it('fails delivery before any provider call when the batch realm is missing', async () => {
    const adapter = new XeroAdapter();
    const context = buildContext([]);
    (context.batch as any).target_realm = null;
    const clientCreate = vi.spyOn(XeroClientService, 'create');

    await expect(adapter.deliver({ documents: [] } as any, context)).rejects.toThrow(
      /immutable batch target realm/
    );
    expect(createTenantKnexMock).not.toHaveBeenCalled();
    expect(clientCreate).not.toHaveBeenCalled();
  });

  it('uses the supplied invoice mapping without a second database lookup', async () => {
    vi.spyOn(XeroClientService, 'create').mockResolvedValue({
      getInvoice: vi.fn(async () => ({
        invoiceId: 'remote', currencyCode: 'USD', total: 10500, totalTax: 500,
        lineItems: [{ lineItemId: 'remote-line', lineAmount: 10000, taxAmount: 500 }],
      })),
    } as any);
    await expect(new XeroAdapter().fetchExternalInvoice('remote', 'realm', {
      invoiceId: 'local-invoice',
      metadata: { chargeLineMappings: [{ chargeId: 'local-charge', xeroLineItemId: 'remote-line' }] },
    })).resolves.toMatchObject({
      success: true,
      invoice: { charges: [{ lineId: 'local-charge', taxAmount: 500 }] },
    });
  });

  it('rejects an unstamped invoice fetch without calling Xero', async () => {
    const adapter = new XeroAdapter();
    const clientCreate = vi.spyOn(XeroClientService, 'create');

    await expect(adapter.fetchExternalInvoice('colliding-id')).resolves.toEqual({
      success: false,
      error: 'Xero adapter requires targetRealm to fetch invoices'
    });
    expect(clientCreate).not.toHaveBeenCalled();
  });
});

describe('XeroAdapter tax provider invoices', () => {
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
      batch_id: BATCH_ID,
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
    mockResolver.resolveDiscountMapping.mockResolvedValue(null);
    mockResolver.resolveServiceMapping.mockResolvedValue({
      external_entity_id: 'ITEM-001',
      metadata: { accountCode: '200' },
      source: 'service'
    });
    mockResolver.resolveTaxCodeMapping.mockResolvedValue({
      external_entity_id: 'REGION_TAX',
      metadata: null,
      source: 'tax_code'
    });
    mockResolver.resolveProviderTaxCodeMapping.mockResolvedValue({
      external_entity_id: 'OUTPUT_8PCT',
      metadata: null,
      source: 'tax_code'
    });

    const knexSub: any = {
      where: () => knexSub,
      orWhere: () => knexSub,
      whereNull: () => knexSub,
      orWhereNull: () => knexSub,
      whereNotNull: () => knexSub,
      orWhereNotNull: () => knexSub,
    };
    const knexQb: any = {
      select: () => knexQb,
      where: (arg: any) => { if (typeof arg === 'function') arg(knexSub); return knexQb; },
      andWhere: (arg: any) => { if (typeof arg === 'function') arg(knexSub); return knexQb; },
      orderByRaw: () => knexQb,
      first: async () => undefined,
      insert: () => knexQb,
      onConflict: () => knexQb,
      merge: async () => 1,
      update: async () => 1,
    };
    const knexMock: any = () => knexQb;
    knexMock.raw = (sql: string) => ({ __raw: sql });
    knexMock.schema = { hasTable: async () => false };
    knexMock.transaction = async (cb: any) => cb(knexMock);
    createTenantKnexMock.mockResolvedValue({ knex: knexMock, tenant: TENANT_ID });
    vi.spyOn(AccountingMappingResolver, 'create').mockResolvedValue(mockResolver as unknown as AccountingMappingResolver);
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  function stubLoads(adapter: XeroAdapter, invoice: Record<string, any>, charges: Array<Record<string, any>>) {
    vi.spyOn(adapter as any, 'loadInvoices').mockResolvedValue(new Map([[INVOICE_ID, invoice]]));
    vi.spyOn(adapter as any, 'loadCharges').mockResolvedValue(
      new Map(charges.map((c) => [c.item_id, c]))
    );
    vi.spyOn(adapter as any, 'loadClients').mockResolvedValue({
      clients: new Map([[CLIENT_ID, { client_id: CLIENT_ID, client_name: 'Acme Corp', billing_email: 'ap@acme.test' }]]),
      mappings: new Map([[CLIENT_ID, {
        id: 'm-1',
        integration_type: 'xero',
        alga_entity_type: 'client',
        alga_entity_id: CLIENT_ID,
        external_entity_id: 'xero-contact-1',
        metadata: { source: 'mapping_table' }
      }]])
    });
  }

  it('sends stored provider tax verbatim in Xero POST /Invoices even when it differs from rate x amount', async () => {
    const adapter = new XeroAdapter();
    stubLoads(
      adapter,
      {
        invoice_id: INVOICE_ID,
        invoice_number: 'INV-PROV-1',
        invoice_date: '2026-03-01',
        due_date: '2026-03-31',
        client_id: CLIENT_ID,
        currency_code: 'USD',
        tax_source: 'internal',
        tax_provider: 'fake'
      },
      [
        {
          item_id: 'charge-taxable',
          invoice_id: INVOICE_ID,
          service_id: 'svc-1',
          description: 'Managed Services',
          quantity: 1,
          unit_price: 10_000,
          net_amount: 10_000,
          tax_amount: 873, // 8.73% provider tax vs nominal 8% Xero tax type
          total_price: 10_873,
          tax_region: 'US-NY',
          is_taxable: true,
          tax_treatment: 'taxable'
        },
        {
          item_id: 'charge-exempt',
          invoice_id: INVOICE_ID,
          service_id: 'svc-1',
          description: 'Exempt Hardware',
          quantity: 1,
          unit_price: 5_000,
          net_amount: 5_000,
          tax_amount: 0,
          total_price: 5_000,
          tax_region: 'US-CA',
          is_taxable: false,
          tax_treatment: 'non_taxable'
        }
      ]
    );

    const context = buildContext([
      makeLine('line-1', 'charge-taxable', 10_873),
      makeLine('line-2', 'charge-exempt', 5_000)
    ]);
    context.taxDelegationMode = 'none';
    context.excludeTaxFromExport = false;

    const transformed = await adapter.transform(context);
    expect(transformed.metadata).toMatchObject({
      taxDelegationMode: 'none',
      taxExcluded: false
    });

    const xeroInvoice = (transformed.documents[0].payload as any).invoice;
    expect(xeroInvoice.lineAmountType).toBe('Exclusive');
    expect(xeroInvoice.lines).toEqual([
      expect.objectContaining({
        amountCents: 10_000,
        taxAmountCents: 873,
        taxType: 'OUTPUT_8PCT'
      }),
      expect.objectContaining({
        amountCents: 5_000,
        taxAmountCents: 0,
        taxType: undefined
      })
    ]);
    expect(mockResolver.resolveProviderTaxCodeMapping).toHaveBeenCalledTimes(1);
    expect(mockResolver.resolveTaxCodeMapping).not.toHaveBeenCalled();

    // Wire-level check through real XeroClientService.createInvoices: confirms
    // POST /Invoices serializes LineAmountTypes: 'Exclusive', LineAmount: 100,
    // and TaxAmount: 8.73 verbatim (never recomputed to 8.00).
    vi.spyOn(coreSecrets, 'getSecretProviderInstance').mockResolvedValue({
      getTenantSecret: vi.fn(async (_t: string, name: string) =>
        name === XERO_CREDENTIALS_SECRET_NAME
          ? JSON.stringify({
              'realm-demo': {
                connectionId: 'realm-demo',
                xeroTenantId: 'xero-org-1',
                accessToken: 'tok',
                refreshToken: 'ref',
                accessTokenExpiresAt: '2999-01-01T00:00:00.000Z',
                scope: 'offline_access accounting.invoices accounting.contacts accounting.settings'
              }
            })
          : undefined
      ),
      getAppSecret: vi.fn(async (name: string) => {
        if (name === XERO_CLIENT_ID_SECRET_NAME) return 'cid';
        if (name === XERO_CLIENT_SECRET_SECRET_NAME) return 'csec';
        return undefined;
      }),
      setTenantSecret: vi.fn(async () => undefined)
    } as any);

    const requestSpy = vi.spyOn(axios, 'request').mockImplementation(async (config: any) => ({
      data: {
        Invoices: (config.data.Invoices as any[]).map((inv, idx) => ({
          ...inv,
          InvoiceID: `xero-inv-${idx}`,
          LineItems: inv.LineItems.map((li: any, i: number) => ({ ...li, LineItemID: `xli-${i}` }))
        }))
      }
    }) as any);

    const client = await XeroClientService.create(TENANT_ID, 'realm-demo');
    await client.createInvoices([xeroInvoice]);

    expect(requestSpy).toHaveBeenCalledTimes(1);
    const sentBody = (requestSpy.mock.calls[0][0] as any).data;
    expect(sentBody.Invoices[0]).toMatchObject({
      LineAmountTypes: 'Exclusive',
      LineItems: [
        expect.objectContaining({
          LineAmount: 100,
          TaxType: 'OUTPUT_8PCT',
          TaxAmount: 8.73
        }),
        expect.objectContaining({
          LineAmount: 50,
          TaxAmount: 0
        })
      ]
    });
    expect(sentBody.Invoices[0].LineItems[1].TaxType).toBeUndefined();
  });

  it('keeps non-provider invoices on per-region tax mapping without calling resolveProviderTaxCodeMapping', async () => {
    const adapter = new XeroAdapter();
    stubLoads(
      adapter,
      {
        invoice_id: INVOICE_ID,
        invoice_number: 'INV-INT-1',
        invoice_date: '2026-03-01',
        due_date: '2026-03-31',
        client_id: CLIENT_ID,
        currency_code: 'USD',
        tax_source: 'internal',
        tax_provider: null
      },
      [
        {
          item_id: 'charge-1',
          invoice_id: INVOICE_ID,
          service_id: 'svc-1',
          description: 'Consulting',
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

    const transformed = await adapter.transform(buildContext([makeLine('line-1', 'charge-1', 10_800)]));
    const line = (transformed.documents[0].payload as any).invoice.lines[0];
    expect(line).toMatchObject({ amountCents: 10_000, taxAmountCents: 800, taxType: 'REGION_TAX' });
    expect(mockResolver.resolveTaxCodeMapping).toHaveBeenCalledWith(
      expect.objectContaining({ taxRegionId: 'US-NY' })
    );
    expect(mockResolver.resolveProviderTaxCodeMapping).not.toHaveBeenCalled();
  });
});
