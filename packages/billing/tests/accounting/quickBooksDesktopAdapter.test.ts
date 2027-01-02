import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountingExportAdapterContext, AccountingExportLine } from '@alga-psa/types';

const harness = vi.hoisted(() => {
  const rows: Record<string, any[]> = {};
  const updates: Array<{ table: string; where: any[]; patch: any }> = [];
  const builder = (table: string, list: any[]) => {
    const qb: any = {};
    const where: any[] = [];
    const order: Array<[string, string]> = [];
    for (const method of ['select', 'whereIn']) {
      qb[method] = () => qb;
    }
    qb.orderBy = (column: string, direction: string) => {
      order.push([column, direction]);
      return qb;
    };
    for (const method of ['where', 'whereNull', 'whereRaw']) {
      qb[method] = (...args: any[]) => {
        where.push([method, ...args]);
        return qb;
      };
    }
    qb.modify = (cb: (query: any) => void) => {
      cb(qb);
      return qb;
    };
    qb.update = async (patch: any) => {
      updates.push({ table, where, patch });
      return 1;
    };
    qb.first = async () => {
      if (table !== 'service_prices') return list[0] ?? null;
      const matches = list.filter(row => where.every(([method, column, operator, value]) => {
        if (method !== 'where') throw new Error(`Unsupported price filter: ${method}`);
        if (typeof column === 'object') {
          return Object.entries(column).every(([key, expected]) => row[key] === expected);
        }
        if (operator === '<=') return row[column] <= value;
        throw new Error(`Unsupported price operator: ${operator}`);
      }));
      for (const [column, direction] of order) {
        matches.sort((a, b) => String(a[column]).localeCompare(String(b[column])) * (direction === 'desc' ? -1 : 1));
      }
      return matches[0] ?? null;
    };
    qb.then = (resolve: any, reject?: any) => Promise.resolve(list).then(resolve, reject);
    return qb;
  };
  const knex: any = (table: string) => builder(table, rows[table] ?? []);
  knex.raw = (sql: string, bindings?: unknown[]) => ({ sql, bindings });
  knex.fn = { now: () => 'now()' };
  // expandAccountingExportCharges probes for the contract-change adjustments table.
  knex.schema = { hasTable: async () => false };
  const tenantDb = () => ({
    table: (table: string) => builder(table, rows[table] ?? []),
    tenantJoin: (query: unknown) => query
  });

  const mappings = {
    services: {} as Record<string, any>,
    discount: null as any,
    taxRegions: {} as Record<string, any>,
    providerTax: null as any,
    terms: {} as Record<string, any>,
    clients: {} as Record<string, any>
  };
  // The real resolver tags every resolution with its source; fixtures may override it.
  const withSource = (mapping: any, source: string) => (mapping ? { source, ...mapping } : null);
  const resolverCalls: Array<{ method: string; adapterType: string }> = [];
  const resolver = {
    resolveServiceMapping: async (p: any) => {
      resolverCalls.push({ method: 'service', adapterType: p.adapterType });
      return withSource(mappings.services[p.serviceId], 'service');
    },
    resolveDiscountMapping: async (p: any) => {
      resolverCalls.push({ method: 'discount', adapterType: p.adapterType });
      return withSource(mappings.discount, 'discount');
    },
    resolveTaxCodeMapping: async (p: any) => {
      resolverCalls.push({ method: 'tax_code', adapterType: p.adapterType });
      return withSource(mappings.taxRegions[p.taxRegionId], 'tax_code');
    },
    resolveProviderTaxCodeMapping: async (p: any) => {
      resolverCalls.push({ method: 'provider_tax_code', adapterType: p.adapterType });
      return withSource(mappings.providerTax, 'tax_code');
    },
    resolvePaymentTermMapping: async (p: any) => withSource(mappings.terms[p.paymentTermId], 'payment_term'),
    resolveClientMapping: async (p: any) => withSource(mappings.clients[p.clientId], 'company')
  };

  const upserts: any[] = [];
  const lockFailures = new Set<string>();
  return { rows, updates, knex, tenantDb, mappings, resolver, resolverCalls, upserts, lockFailures };
});

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createTenantKnex: vi.fn(async () => ({ knex: harness.knex, tenant: 'tenant-x' })),
  tenantDb: vi.fn(() => harness.tenantDb()),
  withTransaction: vi.fn(async (knex: any, cb: (trx: any) => Promise<unknown>) => cb(knex))
}));

vi.mock('../../src/services/accountingMappingResolver', () => ({
  AccountingMappingResolver: { create: vi.fn(async () => harness.resolver) }
}));

vi.mock('../../src/lib/invoiceExternalSyncLock', () => ({
  lockInvoiceForExternalSync: vi.fn(async (_trx: unknown, _tenant: string, invoiceId: string) => {
    if (harness.lockFailures.has(invoiceId)) {
      const { AppError } = await import('@alga-psa/core');
      throw new AppError('INVOICE_CANCELLED', `Invoice ${invoiceId} was voided`);
    }
  })
}));

vi.mock('../../src/repositories/invoiceMappingRepository', () => ({
  KnexInvoiceMappingRepository: class {
    async upsertInvoiceMapping(input: unknown) {
      harness.upserts.push(input);
    }
  }
}));

import { QuickBooksDesktopAdapter, formatIifDate, sanitizeIifField } from '../../src/adapters/accounting/quickBooksDesktopAdapter';

const NOW = '2026-01-01T00:00:00.000Z';
const SETTINGS = {
  arAccount: 'Accounts Receivable',
  defaultIncomeAccount: 'Services Income',
  salesTaxPayableAccount: 'Sales Tax Payable',
  defaultSalesTaxItem: 'State Tax'
};

function context(
  lines: Array<Partial<AccountingExportLine>>,
  adapterSettings: Record<string, unknown> = SETTINGS
): AccountingExportAdapterContext {
  return {
    batch: {
      tenant: 'tenant-x',
      batch_id: 'batch-1',
      adapter_type: 'quickbooks_desktop',
      target_realm: null,
      export_type: 'invoice',
      status: 'pending',
      queued_at: NOW,
      created_at: NOW,
      updated_at: NOW
    } as any,
    lines: lines.map((line, index) => ({
      tenant: 'tenant-x',
      line_id: `line-${index + 1}`,
      batch_id: 'batch-1',
      status: 'pending',
      amount_cents: 0,
      created_at: NOW,
      updated_at: NOW,
      ...line
    })) as AccountingExportLine[],
    adapterSettings
  };
}

function invoice(overrides: Record<string, unknown> = {}) {
  return {
    invoice_id: 'inv-1',
    invoice_number: 'INV-1001',
    po_number: 'PO-77',
    invoice_date: '2026-03-15',
    due_date: '2026-04-14',
    payment_term_id: 'net_30', payment_term_name: 'Net 30', payment_term_source: 'profile',
    payment_term_rule: { kind: 'days', days: 30 }, due_date_overridden: false,
    total_amount: 10000,
    client_id: 'client-1',
    currency_code: 'USD',
    tax_source: 'internal',
    ...overrides
  };
}

function charge(overrides: Record<string, unknown> = {}) {
  return {
    item_id: 'charge-1',
    invoice_id: 'inv-1',
    service_id: 'svc-1',
    description: 'Managed services',
    quantity: 2,
    unit_price: 5000,
    total_price: 10000,
    net_amount: 10000,
    tax_amount: 0,
    is_taxable: false,
    is_discount: false,
    tax_region: null,
    ...overrides
  };
}

function parse(content: string) {
  return content
    .split('\r\n')
    .filter((row) => row.length > 0)
    .map((row) => row.split('\t'));
}

function field(rows: string[][], header: string, row: string[], name: string): string {
  const headerRow = rows.find((r) => r[0] === header)!;
  return row[headerRow.indexOf(name)];
}

async function transformContent(ctx: AccountingExportAdapterContext) {
  const adapter = await QuickBooksDesktopAdapter.create();
  const result = await adapter.transform(ctx);
  const content = String(result.files?.[0]?.content ?? '');
  return { result, content, rows: parse(content) };
}

beforeEach(() => {
  for (const key of Object.keys(harness.rows)) delete harness.rows[key];
  harness.mappings.services = { 'svc-1': { external_entity_id: 'Services Income', metadata: { qbdItem: 'Consulting' } } };
  harness.mappings.discount = { external_entity_id: 'Services Income', metadata: { qbdItem: 'Discount' } };
  harness.mappings.taxRegions = {};
  harness.mappings.terms = { net_30: { external_entity_id: 'Net 30' } };
  harness.mappings.clients = {};
  harness.resolverCalls.length = 0;
  harness.upserts.length = 0;
  harness.updates.length = 0;
  harness.lockFailures.clear();
  harness.rows.clients = [{ client_id: 'client-1', client_name: 'Acme Corp', payment_terms: 'net_30' }];
});

describe('QuickBooksDesktopAdapter IIF transform', () => {
  it('writes one balanced INVOICE transaction per invoice with header rows, CRLF, and mapped names', async () => {
    harness.rows.invoices = [invoice({ total_amount: 10000 })];
    harness.rows.invoice_charges = [charge()];
    harness.mappings.clients = { 'client-1': { external_entity_id: 'Acme Corporation' } };

    const { content, rows, result } = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', client_id: 'client-1', amount_cents: 10000 }])
    );

    expect(content.endsWith('\r\n')).toBe(true);
    expect(rows.map((r) => r[0])).toEqual(['!TRNS', '!SPL', '!ENDTRNS', 'TRNS', 'SPL', 'ENDTRNS']);

    const trns = rows[3];
    expect(field(rows, '!TRNS', trns, 'TRNSTYPE')).toBe('INVOICE');
    expect(field(rows, '!TRNS', trns, 'DATE')).toBe('03/15/2026');
    expect(field(rows, '!TRNS', trns, 'DUEDATE')).toBe('04/14/2026');
    expect(field(rows, '!TRNS', trns, 'ACCNT')).toBe('Accounts Receivable');
    expect(field(rows, '!TRNS', trns, 'NAME')).toBe('Acme Corporation');
    expect(field(rows, '!TRNS', trns, 'AMOUNT')).toBe('100.00');
    expect(field(rows, '!TRNS', trns, 'DOCNUM')).toBe('INV-1001');
    expect(field(rows, '!TRNS', trns, 'TERMS')).toBe('Net 30');
    expect(field(rows, '!TRNS', trns, 'PONUM')).toBe('PO-77');
    expect(field(rows, '!TRNS', trns, 'MEMO')).toBe('AlgaPSA: inv-1 | PO PO-77');
    expect(field(rows, '!TRNS', trns, 'TRNSID')).toBe('');

    const spl = rows[4];
    expect(field(rows, '!SPL', spl, 'ACCNT')).toBe('Services Income');
    expect(field(rows, '!SPL', spl, 'INVITEM')).toBe('Consulting');
    expect(field(rows, '!SPL', spl, 'AMOUNT')).toBe('-100.00');
    expect(field(rows, '!SPL', spl, 'QNTY')).toBe('-2');
    expect(field(rows, '!SPL', spl, 'PRICE')).toBe('50.00');
    expect(field(rows, '!SPL', spl, 'TAXABLE')).toBe('N');
    expect(field(rows, '!SPL', spl, 'MEMO')).toBe('Managed services');

    expect(harness.resolverCalls.every((call) => call.adapterType === 'quickbooks_desktop')).toBe(true);
    expect(result.documents).toHaveLength(1);
    expect(result.documents[0].lineIds).toEqual(['line-1']);
  });

  it.each([null, 'net_30'])('preserves pre-rule Desktop mappings for payment_term_id %s', async id => {
    harness.rows.invoices = [invoice(id ? {} : { payment_term_id: null, due_date: '2026-03-16' })];
    harness.rows.invoice_charges = [charge()];
    harness.mappings.terms.net_30 = { external_entity_id: '30 Days' };
    const { rows } = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }])
    );
    expect(field(rows, '!TRNS', rows[3], 'TERMS')).toBe('30 Days');
    expect(field(rows, '!TRNS', rows[3], 'DUEDATE')).toBe(id ? '04/14/2026' : '03/16/2026');
  });

  it('uses the client name when unmapped and leaves unmapped payment terms blank', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge()];
    harness.mappings.terms = {};

    const { rows } = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }])
    );
    expect(field(rows, '!TRNS', rows[3], 'NAME')).toBe('Acme Corp');
    expect(field(rows, '!TRNS', rows[3], 'TERMS')).toBe('');
  });

  it('posts each line to its mapping account and falls back to the default income account', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge()];
    harness.mappings.services['svc-1'].external_entity_id = 'Consulting Income';

    const { rows } = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }])
    );
    expect(field(rows, '!SPL', rows[4], 'ACCNT')).toBe('Consulting Income');

    harness.mappings.services['svc-1'].external_entity_id = '';
    const fallback = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }])
    );
    expect(field(fallback.rows, '!SPL', fallback.rows[4], 'ACCNT')).toBe('Services Income');
  });

  it('fails closed when a service or discount mapping names no Desktop item', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge()];
    harness.mappings.services['svc-1'].metadata = { name: 'Consulting' };

    await expect(
      new QuickBooksDesktopAdapter().transform(
        context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }])
      )
    ).rejects.toThrow(/empty item name/);
  });

  it('keeps every invoice in its own TRNS/ENDTRNS block and every transaction balanced', async () => {
    harness.rows.invoices = [
      invoice({ total_amount: 10000 }),
      invoice({ invoice_id: 'inv-2', invoice_number: 'INV-1002', po_number: null, total_amount: 17500 })
    ];
    harness.rows.invoice_charges = [
      charge(),
      charge({ item_id: 'charge-2', invoice_id: 'inv-2', quantity: 1.5, unit_price: 12000, net_amount: 18000, total_price: 18000 }),
      charge({ item_id: 'charge-3', invoice_id: 'inv-2', service_id: null, is_discount: true, quantity: 1, unit_price: null, net_amount: -500, total_price: -500 })
    ];

    const { rows } = await transformContent(
      context([
        { document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 },
        { document_id: 'inv-2', document_line_id: 'charge-2', amount_cents: 18000 },
        { document_id: 'inv-2', document_line_id: 'charge-3', amount_cents: -500 }
      ])
    );

    expect(rows.slice(3).map((r) => r[0])).toEqual(['TRNS', 'SPL', 'ENDTRNS', 'TRNS', 'SPL', 'SPL', 'ENDTRNS']);

    let balance = 0;
    for (const row of rows.slice(3)) {
      if (row[0] === 'TRNS') balance += Math.round(Number(field(rows, '!TRNS', row, 'AMOUNT')) * 100);
      if (row[0] === 'SPL') balance += Math.round(Number(field(rows, '!SPL', row, 'AMOUNT')) * 100);
      if (row[0] === 'ENDTRNS') {
        expect(balance).toBe(0);
        balance = 0;
      }
    }

    const discount = rows[8];
    expect(field(rows, '!SPL', discount, 'INVITEM')).toBe('Discount');
    expect(field(rows, '!SPL', discount, 'AMOUNT')).toBe('5.00');
    expect(field(rows, '!SPL', discount, 'QNTY')).toBe('-1');
    expect(field(rows, '!SPL', discount, 'PRICE')).toBe('-5.00');
    expect(field(rows, '!SPL', rows[7], 'QNTY')).toBe('-1.5');
    expect(field(rows, '!TRNS', rows[6], 'AMOUNT')).toBe('175.00');
    expect(field(rows, '!TRNS', rows[6], 'MEMO')).toBe('AlgaPSA: inv-2');
  });

  it('adds one AUTOSTAX sales tax split from the region mapping and flags taxable lines', async () => {
    harness.rows.invoices = [invoice({ total_amount: 10800 })];
    harness.rows.invoice_charges = [
      charge({ tax_amount: 500, is_taxable: true, tax_region: 'CA' }),
      charge({ item_id: 'charge-2', net_amount: 4000, total_price: 4000, quantity: 1, unit_price: 4000, tax_amount: 300, is_taxable: true, tax_region: 'CA' })
    ];
    harness.mappings.taxRegions = { CA: { external_entity_id: 'Sales Tax Payable', metadata: { qbdSalesTaxItem: 'CA Sales Tax' } } };

    const { rows } = await transformContent(
      context([
        { document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 },
        { document_id: 'inv-1', document_line_id: 'charge-2', amount_cents: 4000 }
      ])
    );

    expect(rows.slice(3).map((r) => r[0])).toEqual(['TRNS', 'SPL', 'SPL', 'SPL', 'ENDTRNS']);
    expect(field(rows, '!TRNS', rows[3], 'AMOUNT')).toBe('148.00');
    const tax = rows[6];
    expect(field(rows, '!SPL', tax, 'ACCNT')).toBe('Sales Tax Payable');
    expect(field(rows, '!SPL', tax, 'INVITEM')).toBe('CA Sales Tax');
    expect(field(rows, '!SPL', tax, 'AMOUNT')).toBe('-8.00');
    expect(field(rows, '!SPL', tax, 'EXTRA')).toBe('AUTOSTAX');
    expect(field(rows, '!SPL', rows[4], 'TAXABLE')).toBe('Y');
  });

  it('falls back to the default sales tax item when the region mapping names none', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge({ tax_amount: 500, tax_region: 'NV' })];
    harness.mappings.taxRegions = { NV: { external_entity_id: 'NV Tax Payable', metadata: null } };

    const { rows } = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }])
    );
    expect(field(rows, '!SPL', rows[5], 'INVITEM')).toBe('State Tax');
  });

  it('posts the tax line to the region mapping account, else the sales tax liability setting', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge({ tax_amount: 500, tax_region: 'PA' })];
    harness.mappings.taxRegions = { PA: { external_entity_id: 'PA Tax Payable', metadata: { qbdSalesTaxItem: 'PA Group' } } };

    const { rows } = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }])
    );
    expect(field(rows, '!SPL', rows[5], 'ACCNT')).toBe('PA Tax Payable');
    expect(field(rows, '!SPL', rows[5], 'INVITEM')).toBe('PA Group');

    harness.mappings.taxRegions = {};
    const unmapped = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }])
    );
    expect(field(unmapped.rows, '!SPL', unmapped.rows[5], 'ACCNT')).toBe('Sales Tax Payable');
    expect(field(unmapped.rows, '!SPL', unmapped.rows[5], 'INVITEM')).toBe('State Tax');
  });

  it('never treats the mapping account as the sales tax item', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge({ tax_amount: 500, tax_region: 'NJ' })];
    harness.mappings.taxRegions = { NJ: { external_entity_id: 'NJ Tax Payable', metadata: null } };

    await expect(
      transformContent(
        context([{ document_id: 'inv-1', document_line_id: 'charge-1' }], { ...SETTINGS, defaultSalesTaxItem: '' })
      )
    ).rejects.toMatchObject({ code: 'QBD_SALES_TAX_ITEM_MISSING' });
  });

  it('fails an invoice whose tax regions resolve to different sales tax items', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [
      charge({ tax_amount: 500, tax_region: 'CA' }),
      charge({ item_id: 'charge-2', tax_amount: 300, tax_region: 'NV' })
    ];
    harness.mappings.taxRegions = {
      CA: { external_entity_id: 'Sales Tax Payable', metadata: { qbdSalesTaxItem: 'CA Sales Tax' } },
      NV: { external_entity_id: 'Sales Tax Payable', metadata: { qbdSalesTaxItem: 'NV Sales Tax' } }
    };

    await expect(
      transformContent(
        context([
          { document_id: 'inv-1', document_line_id: 'charge-1' },
          { document_id: 'inv-1', document_line_id: 'charge-2' }
        ])
      )
    ).rejects.toMatchObject({ code: 'QBD_MIXED_SALES_TAX_ITEMS' });
  });

  it('fails an invoice whose tax regions post to different tax accounts', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [
      charge({ tax_amount: 500, tax_region: 'CA' }),
      charge({ item_id: 'charge-2', tax_amount: 300, tax_region: 'NV' })
    ];
    harness.mappings.taxRegions = {
      CA: { external_entity_id: 'CA Tax Payable', metadata: { qbdSalesTaxItem: 'West Group' } },
      NV: { external_entity_id: 'NV Tax Payable', metadata: { qbdSalesTaxItem: 'West Group' } }
    };

    await expect(
      transformContent(
        context([
          { document_id: 'inv-1', document_line_id: 'charge-1' },
          { document_id: 'inv-1', document_line_id: 'charge-2' }
        ])
      )
    ).rejects.toMatchObject({ code: 'QBD_MIXED_SALES_TAX_ACCOUNTS' });
  });

  it('omits the tax split for externally taxed invoices but still flags taxable lines', async () => {
    harness.rows.invoices = [invoice({ tax_source: 'pending_external' })];
    harness.rows.invoice_charges = [charge({ tax_amount: 500, is_taxable: true, tax_region: 'CA' })];

    const { rows } = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }], {
        ...SETTINGS,
        defaultSalesTaxItem: ''
      })
    );
    expect(rows.slice(3).map((r) => r[0])).toEqual(['TRNS', 'SPL', 'ENDTRNS']);
    expect(field(rows, '!TRNS', rows[3], 'AMOUNT')).toBe('100.00');
    expect(field(rows, '!SPL', rows[4], 'TAXABLE')).toBe('Y');
  });

  it('exports a $0 prepaid block consumption line as its quantity at a zero rate', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge({ quantity: 4, unit_price: 0, net_amount: 0, total_price: 0 })];

    const { rows } = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 0 }])
    );
    const spl = rows[4];
    expect(field(rows, '!SPL', spl, 'QNTY')).toBe('-4');
    expect(field(rows, '!SPL', spl, 'PRICE')).toBe('0.00');
    expect(field(rows, '!SPL', spl, 'AMOUNT')).toBe('0.00');
    expect(field(rows, '!TRNS', rows[3], 'AMOUNT')).toBe('0.00');
  });

  describe('fixed-plan members', () => {
    const detail = (id: string, serviceId: string, quantity: number, rate: number, allocated: number, pricingBasis: string | null = null) => ({
      item_id: 'plan-1', item_detail_id: id, service_id: serviceId, quantity, rate,
      allocated_amount: allocated, tax_amount: 0, pricing_basis: pricingBasis
    });
    const component = (id: string, pricingBasis: string) => ({ detailItemIds: [id], pricingBasis });
    const plan = (net: number, presentation: unknown) =>
      charge({ item_id: 'plan-1', service_id: null, is_manual: false, quantity: 1, unit_price: net, net_amount: net, total_price: net, bundle_presentation: presentation });

    beforeEach(() => {
      harness.rows.invoices = [invoice()];
      for (const id of ['svc-seat', 'svc-bundle', 'svc-prorated']) {
        harness.mappings.services[id] = { external_entity_id: 'Services Income', metadata: { qbdItem: id } };
      }
    });

    const splByItem = (rows: string[][]) => new Map(
      rows.filter((r) => r[0] === 'SPL').map((r) => [field(rows, '!SPL', r, 'INVITEM'), r])
    );

    it('exports stored member pairs and reprices prorated seat members', async () => {
      harness.rows.invoice_charges = [plan(28795, {
        components: [component('d-seat', 'unit'), component('d-bundle', 'bundle'), component('d-prorated', 'unit')]
      })];
      harness.rows['invoice_charge_details as d'] = [
        detail('d-seat', 'svc-seat', 4, 4799, 19196),
        detail('d-bundle', 'svc-bundle', 2, 2000, 4000),
        detail('d-prorated', 'svc-prorated', 4, 1400, 5599)
      ];

      const { rows } = await transformContent(
        context([{ document_id: 'inv-1', document_line_id: 'plan-1', amount_cents: 28795 }])
      );
      const spl = splByItem(rows);
      expect(field(rows, '!SPL', spl.get('svc-seat')!, 'QNTY')).toBe('-4');
      expect(field(rows, '!SPL', spl.get('svc-seat')!, 'PRICE')).toBe('47.99');
      expect(field(rows, '!SPL', spl.get('svc-seat')!, 'AMOUNT')).toBe('-191.96');
      expect(field(rows, '!SPL', spl.get('svc-bundle')!, 'QNTY')).toBe('-2');
      expect(field(rows, '!SPL', spl.get('svc-bundle')!, 'PRICE')).toBe('20.00');
      expect(field(rows, '!SPL', spl.get('svc-prorated')!, 'QNTY')).toBe('-4');
      expect(field(rows, '!SPL', spl.get('svc-prorated')!, 'PRICE')).toBe('13.9975');
      expect(field(rows, '!TRNS', rows.find((r) => r[0] === 'TRNS')!, 'AMOUNT')).toBe('287.95');
    });

    it.each([4799, 0, null])('uses invoice-currency catalog price %s on the item list and preserves tax and totals', async (catalogRate) => {
      harness.rows.invoices = [invoice({ total_amount: 31675 })];
      harness.rows.invoice_charges = [{ ...plan(28795, JSON.stringify({
        components: [component('d-seat', 'unit'), component('d-bundle', 'bundle'), component('d-prorated', 'unit')]
      })), tax_amount: 2880, total_price: 31675, is_taxable: true }];
      harness.rows['invoice_charge_details as d'] = [
        { ...detail('d-seat', 'svc-seat', 4, 4799, 19196), tax_amount: 1920 },
        { ...detail('d-bundle', 'svc-bundle', 2, 2000, 4000), tax_amount: 400 },
        { ...detail('d-prorated', 'svc-prorated', 4, 1400, 5599), tax_amount: 560 }
      ];
      harness.mappings.services['svc-prorated'].metadata.qbdCreateInBatch = 'batch-1';
      harness.rows.service_catalog = [{ service_id: 'svc-prorated', default_rate: 6000, item_kind: 'service' }];
      harness.rows.service_prices = [
        { service_id: 'svc-prorated', currency_code: 'JPY', rate: 6000, effective_date: '1970-01-01' },
        { service_id: 'other-service', currency_code: 'USD', rate: 9900, effective_date: '1970-01-01' },
        { service_id: 'svc-prorated', currency_code: 'USD', rate: 8900, effective_date: '9999-01-01' },
        ...(catalogRate === null ? [] : [
          { service_id: 'svc-prorated', currency_code: 'USD', rate: 4500, effective_date: '1970-01-01' },
          { service_id: 'svc-prorated', currency_code: 'USD', rate: catalogRate, effective_date: '2026-01-01' }
        ])
      ];
      const { rows } = await transformContent(
        context([{ document_id: 'inv-1', document_line_id: 'plan-1', amount_cents: 31675 }])
      );
      const spl = splByItem(rows);
      expect(field(rows, '!INVITEM', rows.find(r => r[0] === 'INVITEM')!, 'PRICE'))
        .toBe(catalogRate === null ? '' : catalogRate === 0 ? '0.00' : '47.99');
      expect(['svc-seat', 'svc-bundle', 'svc-prorated'].map(id => [
        field(rows, '!SPL', spl.get(id)!, 'QNTY'),
        field(rows, '!SPL', spl.get(id)!, 'PRICE'),
        field(rows, '!SPL', spl.get(id)!, 'AMOUNT'),
        field(rows, '!SPL', spl.get(id)!, 'TAXABLE'),
      ])).toEqual([['-4', '47.99', '-191.96', 'Y'], ['-2', '20.00', '-40.00', 'Y'], ['-4', '13.9975', '-55.99', 'Y']]);
      const taxRow = rows.find(r => r[0] === 'SPL' && field(rows, '!SPL', r, 'EXTRA') === 'AUTOSTAX')!;
      expect(field(rows, '!SPL', taxRow, 'AMOUNT')).toBe('-28.80');
      expect(field(rows, '!TRNS', rows.find(r => r[0] === 'TRNS')!, 'AMOUNT')).toBe('316.75');
      expect(rows.filter(r => r[0] === 'SPL').reduce((sum, r) =>
        sum + Math.round(Number(field(rows, '!SPL', r, 'AMOUNT')) * 100), 0)).toBe(-31675);
    });

    it('uses the USD catalog price for a full-period member with a primary JPY price', async () => {
      harness.rows.invoices = [invoice({ total_amount: 19196 })];
      harness.rows.invoice_charges = [plan(19196, { components: [component('d-seat', 'unit')] })];
      harness.rows['invoice_charge_details as d'] = [detail('d-seat', 'svc-seat', 4, 4799, 19196)];
      harness.mappings.services['svc-seat'].metadata.qbdCreateInBatch = 'batch-1';
      harness.rows.service_catalog = [{ service_id: 'svc-seat', default_rate: 6000, item_kind: 'service' }];
      harness.rows.service_prices = [
        { service_id: 'svc-seat', currency_code: 'JPY', rate: 6000, effective_date: '1970-01-01' },
        { service_id: 'svc-seat', currency_code: 'USD', rate: 4799, effective_date: '1970-01-01' }
      ];

      const { rows } = await transformContent(
        context([{ document_id: 'inv-1', document_line_id: 'plan-1', amount_cents: 19196 }])
      );
      expect(field(rows, '!INVITEM', rows.find(r => r[0] === 'INVITEM')!, 'PRICE')).toBe('47.99');
      const spl = splByItem(rows).get('svc-seat')!;
      expect(field(rows, '!SPL', spl, 'QNTY')).toBe('-4');
      expect(field(rows, '!SPL', spl, 'PRICE')).toBe('47.99');
      expect(field(rows, '!SPL', spl, 'AMOUNT')).toBe('-191.96');
      expect(field(rows, '!TRNS', rows.find(r => r[0] === 'TRNS')!, 'AMOUNT')).toBe('191.96');
    });

    it.each([
      [600, '-600', '9.33167'],
      [6000, '-1', '5599'],
    ] as const)('preserves the two-decimal JPY amount with %i seats', async (seats, quantity, price) => {
      harness.rows.invoices = [invoice({ currency_code: 'JPY', total_amount: 6159 })];
      harness.rows.invoice_charges = [{ ...plan(5599, {
        components: [component('d-prorated', 'unit')]
      }), tax_amount: 560, total_price: 6159, is_taxable: true }];
      harness.rows['invoice_charge_details as d'] = [
        { ...detail('d-prorated', 'svc-prorated', seats, Math.round(5599 / seats), 5599), tax_amount: 560 }
      ];
      const { rows } = await transformContent(context([
        { document_id: 'inv-1', document_line_id: 'plan-1', amount_cents: 6159, currency_code: 'JPY' }
      ]));
      const spl = splByItem(rows).get('svc-prorated')!;
      expect(field(rows, '!SPL', spl, 'QNTY')).toBe(quantity);
      expect(field(rows, '!SPL', spl, 'PRICE')).toBe(price);
      expect(field(rows, '!SPL', spl, 'AMOUNT')).toBe('-5599');
      expect(Math.round(Number(quantity) * Number(price) * 100) / 100).toBe(-5599);
      const taxRow = rows.find(r => r[0] === 'SPL' && field(rows, '!SPL', r, 'EXTRA') === 'AUTOSTAX')!;
      expect(field(rows, '!SPL', taxRow, 'AMOUNT')).toBe('-560');
      expect(field(rows, '!TRNS', rows.find(r => r[0] === 'TRNS')!, 'AMOUNT')).toBe('6159');
    });

    it.each([[990, '-1', '5.596'], [8, '-8', '0.6995']] as const)(
      'preserves BHD allocations and target amounts with %i seats', async (seats, quantity, price) => {
        harness.rows.invoices = [invoice({ currency_code: 'BHD', total_amount: 6156 })];
        harness.rows.invoice_charges = [{ ...plan(5596, {
          components: [component('d-prorated', 'unit')]
        }), tax_amount: 560, total_price: 6156, is_taxable: true }];
        harness.rows['invoice_charge_details as d'] = [
          { ...detail('d-prorated', 'svc-prorated', seats, Math.round(5596 / seats), 5596), tax_amount: 560 }
        ];
        const { rows } = await transformContent(context([
          { document_id: 'inv-1', document_line_id: 'plan-1', amount_cents: 6156, currency_code: 'BHD' }
        ]));
        const spl = splByItem(rows).get('svc-prorated')!;
        expect(field(rows, '!SPL', spl, 'QNTY')).toBe(quantity);
        expect(field(rows, '!SPL', spl, 'PRICE')).toBe(price);
        expect(field(rows, '!SPL', spl, 'AMOUNT')).toBe('-5.596');
        expect(Math.round(Number(quantity) * Number(price) * 1000)).toBe(-5596);
        expect(Math.round(Number(quantity) * Number(price) * 100) / 100).toBe(-5.6);
        const taxRow = rows.find(r => r[0] === 'SPL' && field(rows, '!SPL', r, 'EXTRA') === 'AUTOSTAX')!;
        expect(field(rows, '!SPL', taxRow, 'AMOUNT')).toBe('-0.560');
        expect(field(rows, '!TRNS', rows.find(r => r[0] === 'TRNS')!, 'AMOUNT')).toBe('6.156');
      },
    );

    it('passes a bundle-priced service seat quantity through even without a bundle snapshot', async () => {
      harness.rows.invoice_charges = [plan(23196, null)];
      harness.rows['invoice_charge_details as d'] = [
        detail('d-seat', 'svc-seat', 4, 4799, 19196, 'bundle'),
        detail('d-bundle', 'svc-bundle', 1, 4000, 4000, null)
      ];

      const { rows } = await transformContent(
        context([{ document_id: 'inv-1', document_line_id: 'plan-1', amount_cents: 23196 }])
      );
      const spl = splByItem(rows);
      expect(field(rows, '!SPL', spl.get('svc-seat')!, 'QNTY')).toBe('-4');
      expect(field(rows, '!SPL', spl.get('svc-seat')!, 'PRICE')).toBe('47.99');
      expect(field(rows, '!SPL', spl.get('svc-bundle')!, 'QNTY')).toBe('-1');
      expect(field(rows, '!SPL', spl.get('svc-bundle')!, 'PRICE')).toBe('40.00');
    });
  });

  it('scales amounts by the invoice currency', async () => {
    harness.rows.invoices = [invoice({ currency_code: 'JPY' })];
    harness.rows.invoice_charges = [charge({ quantity: 2, unit_price: 5000, net_amount: 10000, total_price: 10000 })];

    const { rows } = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000, currency_code: 'JPY' }])
    );
    expect(field(rows, '!TRNS', rows[3], 'AMOUNT')).toBe('10000');
    expect(field(rows, '!SPL', rows[4], 'PRICE')).toBe('5000');
  });

  it('strips IIF separators from free-text fields', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge({ description: 'Line one\r\nLine\ttwo "quoted"' })];

    const { rows } = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }])
    );
    expect(rows[4]).toHaveLength(rows[1].length);
    expect(field(rows, '!SPL', rows[4], 'MEMO')).toBe("Line one Line two 'quoted'");
  });

  it('fails closed on a missing item mapping', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge({ service_id: 'svc-unmapped' })];

    await expect(
      transformContent(context([{ document_id: 'inv-1', document_line_id: 'charge-1' }]))
    ).rejects.toMatchObject({ code: 'QBD_MAPPING_MISSING' });
  });

  it('fails closed when no income account is configured', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge()];
    harness.mappings.services['svc-1'].external_entity_id = '';

    await expect(
      transformContent(
        context([{ document_id: 'inv-1', document_line_id: 'charge-1' }], { ...SETTINGS, defaultIncomeAccount: '' })
      )
    ).rejects.toMatchObject({ code: 'QBD_INCOME_ACCOUNT_MISSING' });
  });

  it('fails closed when a taxed invoice has no sales tax item', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge({ tax_amount: 500, tax_region: 'CA' })];

    await expect(
      transformContent(
        context([{ document_id: 'inv-1', document_line_id: 'charge-1' }], { ...SETTINGS, defaultSalesTaxItem: '' })
      )
    ).rejects.toMatchObject({ code: 'QBD_SALES_TAX_ITEM_MISSING' });
  });

  it('rejects a customer name over the QuickBooks Desktop 41-character limit', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge()];
    harness.rows.clients = [{ client_id: 'client-1', client_name: 'A'.repeat(42), payment_terms: null }];

    await expect(
      transformContent(context([{ document_id: 'inv-1', document_line_id: 'charge-1' }]))
    ).rejects.toMatchObject({ code: 'QBD_NAME_TOO_LONG' });
  });

  it('applies default account names when settings are absent', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge()];

    const { rows } = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }], {})
    );
    expect(field(rows, '!TRNS', rows[3], 'ACCNT')).toBe('Accounts Receivable');
  });
});

describe('QuickBooksDesktopAdapter list records for items created by the export prompt', () => {
  const created = (extra: Record<string, unknown> = {}) => ({ createdByExport: true, qbdCreateInBatch: 'batch-1', ...extra });

  beforeEach(() => {
    harness.rows.client_locations = [{
      address_line1: '1 Main St', address_line2: 'Suite 2', city: 'Springfield', state_province: 'IL',
      postal_code: '62701', country_name: 'USA', phone: '555-0100', email: 'ap@acme.test', is_billing_address: true
    }];
  });

  it('defines new customers and items before the transactions that use them', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge()];
    harness.rows.service_catalog = [{ service_id: 'svc-1', service_name: 'Consulting', description: 'Hourly consulting', default_rate: 5000, item_kind: 'service' }];
    harness.mappings.clients = { 'client-1': { external_entity_id: 'Acme Corp', metadata: created() } };
    harness.mappings.services = { 'svc-1': { external_entity_id: 'Services Income', metadata: created({ qbdItem: 'Consulting' }) } };

    const { rows } = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }])
    );

    expect(rows.map((r) => r[0])).toEqual(['!CUST', 'CUST', '!INVITEM', 'INVITEM', '!TRNS', '!SPL', '!ENDTRNS', 'TRNS', 'SPL', 'ENDTRNS']);
    const cust = rows[1];
    expect(field(rows, '!CUST', cust, 'NAME')).toBe('Acme Corp');
    expect(field(rows, '!CUST', cust, 'BADDR2')).toBe('1 Main St');
    expect(field(rows, '!CUST', cust, 'BADDR4')).toBe('Springfield IL 62701');
    expect(field(rows, '!CUST', cust, 'EMAIL')).toBe('ap@acme.test');
    expect(field(rows, '!CUST', cust, 'TERMS')).toBe('Net 30');

    const item = rows[3];
    expect(field(rows, '!INVITEM', item, 'NAME')).toBe('Consulting');
    expect(field(rows, '!INVITEM', item, 'INVITEMTYPE')).toBe('SERV');
    expect(field(rows, '!INVITEM', item, 'ACCNT')).toBe('Services Income');
    expect(field(rows, '!INVITEM', item, 'PRICE')).toBe('50.00');
    expect(field(rows, '!INVITEM', item, 'DESC')).toBe('Hourly consulting');
  });

  it('creates products as Non-inventory Parts by default and Inventory Parts when configured', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge()];
    harness.rows.service_catalog = [{ service_id: 'svc-1', service_name: 'Laptop', item_kind: 'product' }];
    harness.rows.product_inventory_settings = [{ service_id: 'svc-1', average_cost: 42000 }];
    harness.mappings.services = { 'svc-1': { external_entity_id: 'Services Income', metadata: created({ qbdItem: 'Laptop' }) } };
    const lines = [{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }];

    const nonInventory = await transformContent(context(lines));
    const partRow = nonInventory.rows.find((r) => r[0] === 'INVITEM')!;
    expect(field(nonInventory.rows, '!INVITEM', partRow, 'INVITEMTYPE')).toBe('PART');
    expect(field(nonInventory.rows, '!INVITEM', partRow, 'ASSETACCNT')).toBe('');

    const inventory = await transformContent(
      context(lines, { ...SETTINGS, newProductItemType: 'INVENTORY', inventoryAssetAccount: 'Inventory Asset', cogsAccount: 'Cost of Goods Sold' })
    );
    const invRow = inventory.rows.find((r) => r[0] === 'INVITEM')!;
    expect(field(inventory.rows, '!INVITEM', invRow, 'INVITEMTYPE')).toBe('INVENTORY');
    expect(field(inventory.rows, '!INVITEM', invRow, 'ASSETACCNT')).toBe('Inventory Asset');
    expect(field(inventory.rows, '!INVITEM', invRow, 'COGSACCNT')).toBe('Cost of Goods Sold');
    expect(field(inventory.rows, '!INVITEM', invRow, 'COST')).toBe('420.00');
  });

  it('creates the automatic discount as a Discount item', async () => {
    harness.rows.invoices = [invoice({ total_amount: 9500 })];
    harness.rows.invoice_charges = [
      charge(),
      charge({ item_id: 'charge-2', service_id: null, is_discount: true, quantity: 1, unit_price: null, net_amount: -500, total_price: -500, description: 'Loyalty discount' })
    ];
    harness.mappings.discount = { external_entity_id: 'Services Income', metadata: created({ qbdItem: 'Loyalty Discount' }) };

    const { rows } = await transformContent(
      context([
        { document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 },
        { document_id: 'inv-1', document_line_id: 'charge-2', amount_cents: -500 }
      ])
    );
    const items = rows.filter((r) => r[0] === 'INVITEM');
    expect(items).toHaveLength(1);
    expect(field(rows, '!INVITEM', items[0], 'NAME')).toBe('Loyalty Discount');
    expect(field(rows, '!INVITEM', items[0], 'INVITEMTYPE')).toBe('DISC');
  });

  it('never writes list records for linked mappings, already-delivered entries, or category-resolved services', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge()];
    harness.mappings.clients = {
      'client-1': { external_entity_id: 'Acme Corp', metadata: created({ qbdCreateInBatch: 'batch-0', qbdListRecordBatch: 'batch-0' }) }
    };
    harness.mappings.services = {
      'svc-1': { external_entity_id: 'Services Income', source: 'service_category', metadata: created({ qbdCreateInBatch: 'batch-0', qbdItem: 'Consulting' }) }
    };

    const { rows } = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }])
    );
    expect(rows.map((r) => r[0])).toEqual(['!TRNS', '!SPL', '!ENDTRNS', 'TRNS', 'SPL', 'ENDTRNS']);

    harness.mappings.clients = { 'client-1': { external_entity_id: 'Acme Corp', metadata: { linked_via: 'accounting_export' } } };
    const linked = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }])
    );
    expect(linked.rows.some((r) => r[0] === 'CUST')).toBe(false);
  });

  it('keeps defining a prompt-created entry in later batches until a batch including it is delivered', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge()];
    harness.mappings.clients = { 'client-1': { external_entity_id: 'Acme Corp', metadata: created({ qbdCreateInBatch: 'batch-0' }) } };

    const later = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }])
    );
    expect(later.rows.some((r) => r[0] === 'CUST')).toBe(true);

    // Regenerating the batch that delivered it (e.g. the v1 download route) still defines it.
    harness.mappings.clients['client-1'].metadata = created({ qbdCreateInBatch: 'batch-0', qbdListRecordBatch: 'batch-1' });
    const regenerated = await transformContent(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }])
    );
    expect(regenerated.rows.some((r) => r[0] === 'CUST')).toBe(true);
  });

  it('marks the list records of delivered invoices as delivered, inside the invoice transaction', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge()];
    harness.mappings.clients = { 'client-1': { external_entity_id: 'Acme Corp', metadata: created() } };
    harness.mappings.services = { 'svc-1': { external_entity_id: 'Services Income', metadata: created({ qbdItem: 'Consulting' }) } };

    const adapter = await QuickBooksDesktopAdapter.create();
    const ctx = context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }]);
    const delivered = await adapter.deliver(await adapter.transform(ctx), ctx);
    expect(harness.upserts).toEqual([]);
    expect(harness.updates.filter((u) => u.table === 'tenant_external_entity_mappings')).toEqual([]);
    const { createTenantKnex, withTransaction } = await import('@alga-psa/db');
    vi.mocked(createTenantKnex).mockClear();
    await adapter.postProcess(delivered, ctx, harness.knex);
    expect(createTenantKnex).not.toHaveBeenCalled();
    expect(withTransaction).toHaveBeenLastCalledWith(harness.knex, expect.any(Function));

    const stamped = harness.updates.filter((u) => u.table === 'tenant_external_entity_mappings');
    expect(stamped.map((u) => u.where.find((w: any[]) => w[0] === 'where' && typeof w[1] === 'object')?.[1])).toEqual([
      { integration_type: 'quickbooks_desktop', alga_entity_type: 'client', alga_entity_id: 'client-1' },
      { integration_type: 'quickbooks_desktop', alga_entity_type: 'service', alga_entity_id: 'svc-1' }
    ]);
    expect(stamped[0].where).toEqual(expect.arrayContaining([['whereRaw', "metadata ->> 'qbdListRecordBatch' IS NULL"]]));
    expect(stamped[0].patch.metadata.bindings).toEqual(['batch-1']);
  });

  it('leaves out the list records of an invoice that failed delivery', async () => {
    harness.rows.invoices = [invoice(), invoice({ invoice_id: 'inv-2', invoice_number: 'INV-1002', client_id: 'client-2' })];
    harness.rows.invoice_charges = [charge(), charge({ item_id: 'charge-2', invoice_id: 'inv-2' })];
    harness.rows.clients = [
      { client_id: 'client-1', client_name: 'Acme Corp', payment_terms: null },
      { client_id: 'client-2', client_name: 'Globex', payment_terms: null }
    ];
    harness.mappings.clients = {
      'client-1': { external_entity_id: 'Acme Corp' },
      'client-2': { external_entity_id: 'Globex', metadata: created() }
    };
    harness.lockFailures.add('inv-2');

    const adapter = await QuickBooksDesktopAdapter.create();
    const ctx = context([
      { document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 },
      { document_id: 'inv-2', document_line_id: 'charge-2', amount_cents: 10000 }
    ]);
    const transformed = await adapter.transform(ctx);
    expect(String(transformed.files?.[0]?.content)).toContain('CUST\tGlobex');

    const delivered = await adapter.deliver(transformed, ctx);
    await adapter.postProcess(delivered, ctx, harness.knex);
    const content = (delivered.metadata as any).files[0].content as string;
    // Not stamped as delivered, so Globex's next batch defines it again.
    expect(harness.updates.filter((u) => u.table === 'tenant_external_entity_mappings')).toEqual([]);
    expect(content).not.toContain('!CUST');
    expect(content).not.toContain('Globex');
  });
});

describe('QuickBooksDesktopAdapter delivery', () => {
  it('records an iif invoice mapping and returns a file containing only delivered invoices', async () => {
    harness.rows.invoices = [invoice(), invoice({ invoice_id: 'inv-2', invoice_number: 'INV-1002' })];
    harness.rows.invoice_charges = [charge(), charge({ item_id: 'charge-2', invoice_id: 'inv-2' })];
    harness.lockFailures.add('inv-2');

    const adapter = await QuickBooksDesktopAdapter.create();
    const ctx = context([
      { document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 },
      { document_id: 'inv-2', document_line_id: 'charge-2', amount_cents: 10000 }
    ]);
    const transformed = await adapter.transform(ctx);
    const delivered = await adapter.deliver(transformed, ctx);
    expect(harness.upserts).toEqual([]);
    await adapter.postProcess(delivered, ctx, harness.knex);

    expect(delivered.deliveredLines).toEqual([{ lineId: 'line-1', externalDocumentRef: 'iif:INV-1001' }]);
    expect(delivered.failedDocuments).toEqual([
      expect.objectContaining({ documentId: 'inv-2', lineIds: ['line-2'], code: 'INVOICE_CANCELLED' })
    ]);
    expect(harness.upserts).toEqual([
      expect.objectContaining({
        adapterType: 'quickbooks_desktop',
        invoiceId: 'inv-1',
        externalInvoiceId: 'iif:INV-1001'
      })
    ]);

    const files = (delivered.metadata as any).files;
    expect(files).toHaveLength(1);
    expect(files[0].filename).toBe('quickbooks-desktop-invoices-batch-1.iif');
    expect(files[0].content).toContain('INV-1001');
    expect(files[0].content).not.toContain('INV-1002');
  });

  it('rejects finalization if an invoice is voided after file preparation', async () => {
    harness.rows.invoices = [invoice()];
    harness.rows.invoice_charges = [charge()];
    const adapter = await QuickBooksDesktopAdapter.create();
    const ctx = context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10000 }]);
    const delivered = await adapter.deliver(await adapter.transform(ctx), ctx);
    harness.lockFailures.add('inv-1');

    await expect(adapter.postProcess(delivered, ctx, harness.knex)).rejects.toThrow(/voided/);
    expect(harness.upserts).toEqual([]);
    expect(harness.updates.filter((u) => u.table === 'tenant_external_entity_mappings')).toEqual([]);
  });

  it('declares a file-mode invoice adapter without tax delegation', async () => {
    const adapter = await QuickBooksDesktopAdapter.create();
    expect(adapter.capabilities()).toMatchObject({
      deliveryMode: 'file',
      supportedExportTypes: ['invoice'],
      supportsTaxDelegation: false
    });
  });
});

describe('IIF helpers', () => {
  it('formats date-only strings and pg DATE values without a timezone shift', () => {
    expect(formatIifDate('2026-12-31')).toBe('12/31/2026');
    expect(formatIifDate(new Date(2026, 0, 2))).toBe('01/02/2026');
    expect(formatIifDate(null)).toBe('');
  });

  it('sanitizes separators', () => {
    expect(sanitizeIifField(' a\tb\nc ')).toBe('a b c');
    expect(sanitizeIifField(undefined)).toBe('');
  });
});

describe('QuickBooksDesktopAdapter tax provider invoices', () => {
  it('resolves provider sales tax via resolveProviderTaxCodeMapping and emits stored provider tax', async () => {
    harness.rows.invoices = [invoice({ tax_source: 'internal', tax_provider: 'fake', total_amount: 10873 })];
    harness.rows.invoice_charges = [
      charge({ item_id: 'charge-1', net_amount: 10000, tax_amount: 873, total_price: 10873, tax_region: 'US-NY', is_taxable: true })
    ];
    harness.mappings.providerTax = {
      external_entity_id: 'Provider Sales Tax Payable',
      metadata: { qbdSalesTaxItem: 'Provider Sales Tax' }
    };
    harness.mappings.taxRegions = {
      'US-NY': { external_entity_id: 'NY Tax Payable', metadata: { qbdSalesTaxItem: 'NY Tax' } }
    };

    const adapter = await QuickBooksDesktopAdapter.create();
    const transformed = await adapter.transform(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10873 }])
    );

    const content = String(transformed.files?.[0]?.content);
    expect(content).toContain('Provider Sales Tax Payable');
    expect(content).toContain('Provider Sales Tax');
    expect(content).toContain('-8.73');
    expect(content).not.toContain('NY Tax Payable');
    expect(harness.resolverCalls.filter((c) => c.method === 'provider_tax_code')).toHaveLength(1);
    expect(harness.resolverCalls.filter((c) => c.method === 'tax_code')).toHaveLength(0);
  });

  it('keeps non-provider invoices on per-region tax code mapping', async () => {
    harness.rows.invoices = [invoice({ tax_source: 'internal', tax_provider: null, total_amount: 10800 })];
    harness.rows.invoice_charges = [
      charge({ item_id: 'charge-1', net_amount: 10000, tax_amount: 800, total_price: 10800, tax_region: 'US-NY', is_taxable: true })
    ];
    harness.mappings.providerTax = {
      external_entity_id: 'Provider Sales Tax Payable',
      metadata: { qbdSalesTaxItem: 'Provider Sales Tax' }
    };
    harness.mappings.taxRegions = {
      'US-NY': { external_entity_id: 'NY Tax Payable', metadata: { qbdSalesTaxItem: 'NY Tax' } }
    };

    const adapter = await QuickBooksDesktopAdapter.create();
    const transformed = await adapter.transform(
      context([{ document_id: 'inv-1', document_line_id: 'charge-1', amount_cents: 10800 }])
    );

    const content = String(transformed.files?.[0]?.content);
    expect(content).toContain('NY Tax Payable');
    expect(content).toContain('-8.00');
    expect(harness.resolverCalls.filter((c) => c.method === 'tax_code')).toHaveLength(1);
    expect(harness.resolverCalls.filter((c) => c.method === 'provider_tax_code')).toHaveLength(0);
  });
});
