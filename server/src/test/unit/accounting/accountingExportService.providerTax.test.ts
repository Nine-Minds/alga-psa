/**
 * End-to-end service-layer tests for PRD §6 acceptance test 11 & test 1:
 *  - Test 11: Xero and QuickBooks Online exports carry the tax provider's stored
 *    tax through AccountingExportService (real AccountingExportValidation +
 *    real XeroAdapter / QuickBooksOnlineAdapter + determineTaxDelegationMode),
 *    using the single provider tax mapping without per-region mappings, and
 *    never entering the accounting tax hand-off (taxImporter never called).
 *  - Test 1: With no tax provider set, exports validate per-region mappings and
 *    deliver unchanged payloads without calling resolveProviderTaxCodeMapping.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';

const harness = vi.hoisted(() => ({
  repo: undefined as any,
  resolver: undefined as any,
  knex: undefined as any,
  qboCreateMock: vi.fn(),
  isAstEnabledMock: vi.fn(async () => false),
  companyCountryMock: vi.fn(async () => 'US'),
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: harness.knex, tenant: 'tenant-s13' })),
  tenantDb: vi.fn((knex: any) => ({
    table: (table: string) => knex(table),
    tenantJoin: () => undefined,
  })),
}));

vi.mock('../../../../../packages/billing/src/repositories/accountingExportRepository', () => ({
  AccountingExportRepository: { create: vi.fn(async () => harness.repo) },
}));

vi.mock('../../../../../packages/billing/src/services/accountingMappingResolver', () => ({
  AccountingMappingResolver: { create: vi.fn(async () => harness.resolver) },
}));

vi.mock('../../../../../packages/billing/src/lib/invoiceExternalSyncLock', () => ({
  lockInvoiceForExternalSync: vi.fn(async () => ({ status: 'sent' })),
  ACCOUNTING_EXPORT_INVOICE_CANCELLED: 'ACCOUNTING_EXPORT_INVOICE_CANCELLED',
  ACCOUNTING_EXPORT_INVOICE_NOT_FOUND: 'ACCOUNTING_EXPORT_INVOICE_NOT_FOUND',
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/integrations/lib/qbo/qboTaxSettings', () => ({
  isQboAutomatedSalesTaxEnabled: harness.isAstEnabledMock,
}));

vi.mock('@alga-psa/integrations/lib/qbo/qboCompanyCountry', () => ({
  getQboCompanyCountry: harness.companyCountryMock,
  isUnitedStatesQboCountry: (country: string | null | undefined) => country === 'US',
  isQboUnitedStatesCompany: async (tenantId: string, realmId: string | null | undefined) =>
    (await harness.companyCountryMock(tenantId, realmId)) === 'US',
}));

vi.mock('@alga-psa/integrations/lib/qbo/qboClientService', () => ({
  QboClientService: {
    create: vi.fn(async () => ({
      create: harness.qboCreateMock,
      read: vi.fn(async () => ({ SyncToken: '0' })),
      update: vi.fn(),
    })),
  },
  getDefaultQboRealmId: vi.fn(async () => 'realm-qbo'),
}));

vi.mock('../../../../../packages/billing/src/services/accountingSync/accountingSyncSettings', () => ({
  getAccountingSyncSettings: vi.fn(async () => ({
    autoSyncEnabled: false,
    autoSyncStartDate: null,
    autoProvisionCustomers: true,
    depositAccountRef: null,
    defaultClassRef: null,
    defaultDepartmentRef: null,
    defaultRealm: null,
  })),
}));

import { AccountingExportService } from '../../../../../packages/billing/src/services/accountingExportService';
import { XeroAdapter } from '../../../../../packages/billing/src/adapters/accounting/xeroAdapter';
import { QuickBooksOnlineAdapter } from '../../../../../packages/billing/src/adapters/accounting/quickBooksOnlineAdapter';
import {
  XERO_CLIENT_ID_SECRET_NAME,
  XERO_CLIENT_SECRET_SECRET_NAME,
  XERO_CREDENTIALS_SECRET_NAME,
} from '@alga-psa/integrations/lib/xero/xeroClientService';
import * as coreSecrets from '@alga-psa/core/secrets';

const TENANT = 'tenant-s13';
const BATCH_ID = 'batch-s13';
const INVOICE_ID = 'inv-s13';
const CLIENT_ID = 'client-s13';
const SERVICE_ID = 'svc-s13';

function createFakeKnex(state: {
  invoices: any[];
  charges: any[];
  clients: any[];
  services: any[];
  mappings: any[];
}) {
  const tableData: Record<string, () => any[]> = {
    invoices: () => state.invoices,
    invoice_charges: () => state.charges,
    invoice_charge_details: () => [],
    'invoice_charge_details as d': () => [],
    clients: () => state.clients,
    service_catalog: () => state.services,
    tenant_external_entity_mappings: () => state.mappings,
    accounting_export_errors: () => [],
    accounting_export_lines: () => [],
    tenant_settings: () => [{ settings: { accountingSync: { autoProvisionCustomers: true } } }],
  };

  const knex: any = (table: string) => {
    let rows = [...(tableData[table]?.() ?? [])];
    const qb: any = {};
    for (const method of ['select', 'orderBy', 'orderByRaw', 'limit', 'leftJoin', 'join', 'forUpdate', 'onConflict']) {
      qb[method] = () => qb;
    }
    qb.where = (arg: any, val?: any) => {
      if (typeof arg === 'function') {
        arg(qb);
      } else if (typeof arg === 'string' && val !== undefined) {
        rows = rows.filter((r) => r[arg] === val);
      } else if (arg && typeof arg === 'object') {
        rows = rows.filter((r) => Object.entries(arg).every(([k, v]) => r[k] === v));
      }
      return qb;
    };
    qb.andWhere = qb.where;
    qb.orWhere = () => qb;
    qb.whereNull = () => qb;
    qb.orWhereNull = () => qb;
    qb.whereNotNull = () => qb;
    qb.orWhereNotNull = () => qb;
    qb.whereIn = (col: string, vals: unknown[]) => {
      rows = rows.filter((r) => vals.includes(r[col]));
      return qb;
    };
    qb.modify = (cb: (b: any) => void) => {
      cb(qb);
      return qb;
    };
    qb.insert = () => qb;
    qb.merge = async () => 1;
    qb.update = async () => 1;
    qb.pluck = (col: string) => Promise.resolve(rows.filter((r) => r.refund_origin_leg_id).map((r) => r[col]));
    qb.first = async () => rows[0];
    qb.then = (resolve: any, reject?: any) => Promise.resolve(rows).then(resolve, reject);
    return qb;
  };
  knex.raw = (sql: string) => ({ __raw: sql });
  knex.schema = { hasTable: async () => false };
  knex.transaction = async (cb: any) => cb(knex);
  return knex;
}

function createFakeRepo(batch: any, lines: any[], invoices: any[]) {
  const errors: any[] = [];
  const lineMap = new Map(lines.map((l) => [l.line_id, { ...l }]));
  return {
    errors,
    getBatch: vi.fn(async () => ({ ...batch })),
    listLines: vi.fn(async () => Array.from(lineMap.values()).map((l) => ({ ...l }))),
    listErrors: vi.fn(async () => errors),
    addError: vi.fn(async (err: any) => {
      errors.push({ ...err, resolution_state: 'open' });
      return err;
    }),
    updateBatchStatus: vi.fn(async (_id: string, updates: any) => {
      Object.assign(batch, updates);
      return { ...batch };
    }),
    updateLine: vi.fn(async (lineId: string, updates: any) => {
      Object.assign(lineMap.get(lineId)!, updates);
      return { ...lineMap.get(lineId)! };
    }),
    getInvoicesTaxSource: vi.fn(async (ids: string[]) =>
      invoices
        .filter((inv) => ids.includes(inv.invoice_id))
        .map((inv) => ({ invoice_id: inv.invoice_id, tax_source: inv.tax_source }))
    ),
    attachTransactionsToBatch: vi.fn(async () => 0),
    getConnection: () => harness.knex,
  };
}

describe('AccountingExportService end-to-end provider tax export (PRD §6 test 11 & test 1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    harness.isAstEnabledMock.mockResolvedValue(false);
    harness.companyCountryMock.mockResolvedValue('US');
    harness.qboCreateMock.mockImplementation(async (_entity: string, payload: any) => ({
      Id: 'qbo-inv-1',
      DocNumber: payload.DocNumber,
      SyncToken: '0',
      Line: payload.Line.map((line: any, i: number) => ({ ...line, Id: String(i + 1) })),
    }));
    vi.spyOn(coreSecrets, 'getSecretProviderInstance').mockResolvedValue({
      getTenantSecret: vi.fn(async (_t: string, name: string) =>
        name === XERO_CREDENTIALS_SECRET_NAME
          ? JSON.stringify({
              'realm-xero': {
                connectionId: 'realm-xero',
                xeroTenantId: 'xero-org-1',
                accessToken: 'tok',
                refreshToken: 'ref',
                accessTokenExpiresAt: '2999-01-01T00:00:00.000Z',
                scope: 'offline_access accounting.invoices accounting.contacts accounting.settings',
              },
            })
          : undefined
      ),
      getAppSecret: vi.fn(async (name: string) => {
        if (name === XERO_CLIENT_ID_SECRET_NAME) return 'cid';
        if (name === XERO_CLIENT_SECRET_SECRET_NAME) return 'csec';
        return undefined;
      }),
      setTenantSecret: vi.fn(async () => undefined),
    } as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('delivers provider invoice stored tax to Xero and QBO with a single provider tax mapping and never invokes taxImporter', async () => {
    const invoice = {
      invoice_id: INVOICE_ID,
      invoice_number: 'INV-PROV-11',
      invoice_date: '2026-03-01',
      due_date: '2026-03-31',
      client_id: CLIENT_ID,
      currency_code: 'USD',
      tax_source: 'internal',
      tax_provider: 'fake',
      invoice_type: 'standard',
      total_amount: 10_873,
    };
    const charge = {
      item_id: 'charge-1',
      invoice_id: INVOICE_ID,
      service_id: SERVICE_ID,
      description: 'Managed Services',
      quantity: 1,
      unit_price: 10_000,
      net_amount: 10_000,
      tax_amount: 873, // provider-computed tax differing from 8% nominal rate
      total_price: 10_873,
      tax_region: null,
      is_taxable: true,
      tax_treatment: 'taxable',
      is_discount: false,
      is_manual: true,
    };
    const line = {
      line_id: 'line-1',
      batch_id: BATCH_ID,
      tenant: TENANT,
      document_id: INVOICE_ID,
      document_line_id: 'charge-1',
      client_id: CLIENT_ID,
      amount_cents: 10_873,
      currency_code: 'USD',
      status: 'pending',
      payload: { service_period_source: 'financial_document_fallback' },
      mapping_resolution: null,
      service_period_start: null,
      service_period_end: null,
      created_at: '2026-03-01T00:00:00.000Z',
      updated_at: '2026-03-01T00:00:00.000Z',
    };

    const taxImporter = { importTaxForInvoice: vi.fn(async () => ({ success: true })) };

    // 1) QuickBooks Online export
    {
      const qboBatch = {
        batch_id: BATCH_ID,
        tenant: TENANT,
        adapter_type: 'quickbooks_online',
        export_type: 'invoice',
        target_realm: 'realm-qbo',
        status: 'pending',
        queued_at: '2026-03-01T00:00:00.000Z',
        created_at: '2026-03-01T00:00:00.000Z',
        updated_at: '2026-03-01T00:00:00.000Z',
      };
      harness.resolver = {
        resolveServiceMapping: vi.fn(async () => ({ external_entity_id: 'QBO-ITEM-1', metadata: null, source: 'service' })),
        resolveTaxCodeMapping: vi.fn(async () => null),
        resolveProviderTaxCodeMapping: vi.fn(async () => ({ external_entity_id: 'TAX', metadata: null, source: 'tax_code' })),
        resolveDiscountMapping: vi.fn(async () => null),
        resolvePaymentTermMapping: vi.fn(async () => null),
      };
      harness.knex = createFakeKnex({
        invoices: [invoice],
        charges: [charge],
        clients: [{ client_id: CLIENT_ID, client_name: 'Acme', billing_email: 'ap@acme.test', payment_terms: null }],
        services: [{ service_id: SERVICE_ID, service_name: 'Managed Services' }],
        mappings: [{
          id: 'm-client-qbo',
          integration_type: 'quickbooks_online',
          alga_entity_type: 'client',
          alga_entity_id: CLIENT_ID,
          external_entity_id: 'qbo-cust-1',
          external_realm_id: 'realm-qbo',
          metadata: null,
        }],
      });
      harness.repo = createFakeRepo(qboBatch, [line], [invoice]);

      const qboAdapter = new QuickBooksOnlineAdapter();
      const transformSpy = vi.spyOn(qboAdapter, 'transform');
      const service = new AccountingExportService(harness.repo, { get: () => qboAdapter } as any, taxImporter);

      const res = await service.executeBatch(BATCH_ID);
      expect(res.deliveredLines).toHaveLength(1);
      expect(harness.repo.errors).toEqual([]);
      expect(transformSpy).toHaveBeenCalledWith(expect.objectContaining({
        taxDelegationMode: 'none',
        excludeTaxFromExport: false,
      }));
      expect(harness.qboCreateMock).toHaveBeenCalledWith(
        'Invoice',
        expect.objectContaining({
          TxnTaxDetail: { TotalTax: 8.73 },
          Line: [
            expect.objectContaining({
              Amount: 100,
              SalesItemLineDetail: expect.objectContaining({
                TaxCodeRef: { value: 'TAX' },
              }),
            }),
          ],
        })
      );
      expect(harness.resolver.resolveTaxCodeMapping).not.toHaveBeenCalled();
      expect(harness.resolver.resolveProviderTaxCodeMapping).toHaveBeenCalled();
      expect(taxImporter.importTaxForInvoice).not.toHaveBeenCalled();
    }

    // 2) Xero export (with wire-level POST /Invoices verification)
    {
      const xeroBatch = {
        batch_id: BATCH_ID,
        tenant: TENANT,
        adapter_type: 'xero',
        export_type: 'invoice',
        target_realm: 'realm-xero',
        status: 'pending',
        queued_at: '2026-03-01T00:00:00.000Z',
        created_at: '2026-03-01T00:00:00.000Z',
        updated_at: '2026-03-01T00:00:00.000Z',
      };
      harness.resolver = {
        resolveServiceMapping: vi.fn(async () => ({ external_entity_id: 'XERO-ITEM-1', metadata: { accountCode: '200' }, source: 'service' })),
        resolveTaxCodeMapping: vi.fn(async () => null),
        resolveProviderTaxCodeMapping: vi.fn(async () => ({ external_entity_id: 'OUTPUT', metadata: null, source: 'tax_code' })),
        resolveDiscountMapping: vi.fn(async () => null),
        resolvePaymentTermMapping: vi.fn(async () => null),
      };
      harness.knex = createFakeKnex({
        invoices: [invoice],
        charges: [charge],
        clients: [{ client_id: CLIENT_ID, client_name: 'Acme', billing_email: 'ap@acme.test' }],
        services: [{ service_id: SERVICE_ID, service_name: 'Managed Services' }],
        mappings: [{
          id: 'm-client-xero',
          integration_type: 'xero',
          alga_entity_type: 'client',
          alga_entity_id: CLIENT_ID,
          external_entity_id: 'xero-contact-1',
          external_realm_id: 'realm-xero',
          metadata: { source: 'mapping_table' },
        }],
      });
      harness.repo = createFakeRepo(xeroBatch, [line], [invoice]);

      const axiosSpy = vi.spyOn(axios, 'request').mockImplementation(async (config: any) => ({
        data: {
          Invoices: (config.data.Invoices as any[]).map((inv, idx) => ({
            ...inv,
            InvoiceID: `xero-inv-${idx}`,
            LineItems: inv.LineItems.map((li: any, i: number) => ({ ...li, LineItemID: `xli-${i}` })),
          })),
        },
      }) as any);

      const xeroAdapter = new XeroAdapter();
      const transformSpy = vi.spyOn(xeroAdapter, 'transform');
      const service = new AccountingExportService(harness.repo, { get: () => xeroAdapter } as any, taxImporter);

      const res = await service.executeBatch(BATCH_ID);
      expect(res.deliveredLines).toHaveLength(1);
      expect(harness.repo.errors).toEqual([]);
      expect(transformSpy).toHaveBeenCalledWith(expect.objectContaining({
        taxDelegationMode: 'none',
        excludeTaxFromExport: false,
      }));
      expect(axiosSpy).toHaveBeenCalledTimes(1);
      const sentBody = (axiosSpy.mock.calls[0][0] as any).data;
      expect(sentBody.Invoices[0]).toMatchObject({
        LineAmountTypes: 'Exclusive',
        LineItems: [
          expect.objectContaining({
            LineAmount: 100,
            TaxType: 'OUTPUT',
            TaxAmount: 8.73,
          }),
        ],
      });
      expect(harness.resolver.resolveTaxCodeMapping).not.toHaveBeenCalled();
      expect(harness.resolver.resolveProviderTaxCodeMapping).toHaveBeenCalledTimes(1);
      expect(taxImporter.importTaxForInvoice).not.toHaveBeenCalled();
    }
  });

  it('keeps non-provider exports identical to main on both QuickBooks Online and Xero (PRD §6 test 1)', async () => {
    const invoice = {
      invoice_id: INVOICE_ID,
      invoice_number: 'INV-INT-1',
      invoice_date: '2026-03-01',
      due_date: '2026-03-31',
      client_id: CLIENT_ID,
      currency_code: 'USD',
      tax_source: 'internal',
      tax_provider: null,
      invoice_type: 'standard',
      total_amount: 10_800,
    };
    const charge = {
      item_id: 'charge-1',
      invoice_id: INVOICE_ID,
      service_id: SERVICE_ID,
      description: 'Managed Services',
      quantity: 1,
      unit_price: 10_000,
      net_amount: 10_000,
      tax_amount: 800,
      total_price: 10_800,
      tax_region: 'US-NY',
      is_taxable: true,
      tax_treatment: 'taxable',
      is_discount: false,
      is_manual: true,
    };
    const line = {
      line_id: 'line-1',
      batch_id: BATCH_ID,
      tenant: TENANT,
      document_id: INVOICE_ID,
      document_line_id: 'charge-1',
      client_id: CLIENT_ID,
      amount_cents: 10_800,
      currency_code: 'USD',
      status: 'pending',
      payload: { service_period_source: 'financial_document_fallback' },
      mapping_resolution: null,
      service_period_start: null,
      service_period_end: null,
      created_at: '2026-03-01T00:00:00.000Z',
      updated_at: '2026-03-01T00:00:00.000Z',
    };

    const taxImporter = { importTaxForInvoice: vi.fn(async () => ({ success: true })) };

    // QuickBooks Online non-provider
    const qboBatch = {
      batch_id: BATCH_ID,
      tenant: TENANT,
      adapter_type: 'quickbooks_online',
      export_type: 'invoice',
      target_realm: 'realm-qbo',
      status: 'pending',
      queued_at: '2026-03-01T00:00:00.000Z',
      created_at: '2026-03-01T00:00:00.000Z',
      updated_at: '2026-03-01T00:00:00.000Z',
    };
    harness.resolver = {
      resolveServiceMapping: vi.fn(async () => ({ external_entity_id: 'QBO-ITEM-1', metadata: null, source: 'service' })),
      resolveTaxCodeMapping: vi.fn(async () => ({ external_entity_id: 'NY-TAX', metadata: null, source: 'tax_code' })),
      resolveProviderTaxCodeMapping: vi.fn(async () => null),
      resolveDiscountMapping: vi.fn(async () => null),
      resolvePaymentTermMapping: vi.fn(async () => null),
    };
    harness.knex = createFakeKnex({
      invoices: [invoice],
      charges: [charge],
      clients: [{ client_id: CLIENT_ID, client_name: 'Acme', billing_email: 'ap@acme.test', payment_terms: null }],
      services: [{ service_id: SERVICE_ID, service_name: 'Managed Services' }],
      mappings: [{
        id: 'm-client-qbo',
        integration_type: 'quickbooks_online',
        alga_entity_type: 'client',
        alga_entity_id: CLIENT_ID,
        external_entity_id: 'qbo-cust-1',
        external_realm_id: 'realm-qbo',
        metadata: null,
      }],
    });
    harness.repo = createFakeRepo(qboBatch, [line], [invoice]);

    const qboService = new AccountingExportService(harness.repo, { get: () => new QuickBooksOnlineAdapter() } as any, taxImporter);
    const qboRes = await qboService.executeBatch(BATCH_ID);
    expect(qboRes.deliveredLines).toHaveLength(1);
    expect(harness.qboCreateMock).toHaveBeenCalledWith(
      'Invoice',
      expect.objectContaining({
        TxnTaxDetail: { TotalTax: 8 },
        Line: [expect.objectContaining({ SalesItemLineDetail: expect.objectContaining({ TaxCodeRef: { value: 'NY-TAX' } }) })],
      })
    );
    expect(harness.resolver.resolveTaxCodeMapping).toHaveBeenCalledWith(expect.objectContaining({ taxRegionId: 'US-NY' }));
    expect(harness.resolver.resolveProviderTaxCodeMapping).not.toHaveBeenCalled();

    // Xero non-provider
    const xeroBatch = {
      batch_id: BATCH_ID,
      tenant: TENANT,
      adapter_type: 'xero',
      export_type: 'invoice',
      target_realm: 'realm-xero',
      status: 'pending',
      queued_at: '2026-03-01T00:00:00.000Z',
      created_at: '2026-03-01T00:00:00.000Z',
      updated_at: '2026-03-01T00:00:00.000Z',
    };
    harness.resolver = {
      resolveServiceMapping: vi.fn(async () => ({ external_entity_id: 'XERO-ITEM-1', metadata: { accountCode: '200' }, source: 'service' })),
      resolveTaxCodeMapping: vi.fn(async () => ({ external_entity_id: 'XERO-NY', metadata: null, source: 'tax_code' })),
      resolveProviderTaxCodeMapping: vi.fn(async () => null),
      resolveDiscountMapping: vi.fn(async () => null),
      resolvePaymentTermMapping: vi.fn(async () => null),
    };
    harness.knex = createFakeKnex({
      invoices: [invoice],
      charges: [charge],
      clients: [{ client_id: CLIENT_ID, client_name: 'Acme', billing_email: 'ap@acme.test' }],
      services: [{ service_id: SERVICE_ID, service_name: 'Managed Services' }],
      mappings: [{
        id: 'm-client-xero',
        integration_type: 'xero',
        alga_entity_type: 'client',
        alga_entity_id: CLIENT_ID,
        external_entity_id: 'xero-contact-1',
        external_realm_id: 'realm-xero',
        metadata: { source: 'mapping_table' },
      }],
    });
    harness.repo = createFakeRepo(xeroBatch, [line], [invoice]);
    const axiosSpy = vi.spyOn(axios, 'request').mockImplementation(async (config: any) => ({
      data: {
        Invoices: (config.data.Invoices as any[]).map((inv, idx) => ({
          ...inv,
          InvoiceID: `xero-inv-${idx}`,
          LineItems: inv.LineItems.map((li: any, i: number) => ({ ...li, LineItemID: `xli-${i}` })),
        })),
      },
    }) as any);

    const xeroService = new AccountingExportService(harness.repo, { get: () => new XeroAdapter() } as any, taxImporter);
    const xeroRes = await xeroService.executeBatch(BATCH_ID);
    expect(xeroRes.deliveredLines).toHaveLength(1);
    const sentBody = (axiosSpy.mock.calls[0][0] as any).data;
    expect(sentBody.Invoices[0]).toMatchObject({
      LineAmountTypes: 'Exclusive',
      LineItems: [expect.objectContaining({ LineAmount: 100, TaxType: 'XERO-NY', TaxAmount: 8 })],
    });
    expect(harness.resolver.resolveTaxCodeMapping).toHaveBeenCalledWith(expect.objectContaining({ taxRegionId: 'US-NY' }));
    expect(harness.resolver.resolveProviderTaxCodeMapping).not.toHaveBeenCalled();
    expect(taxImporter.importTaxForInvoice).not.toHaveBeenCalled();
  });
});
