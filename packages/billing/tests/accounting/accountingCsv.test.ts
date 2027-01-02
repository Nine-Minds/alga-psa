import { beforeEach, describe, expect, it, vi } from 'vitest';
import { serializeAccountingCsv } from '../../src/services/accountingCsv';
import { currencyFractionDigits, parseCSV } from '@alga-psa/core';

describe('accounting CSV signed amounts', () => {
  it('preserves negative decimals while escaping formula-like customer text', () => {
    const csv = serializeAccountingCsv([{ name: '=HYPERLINK("bad")', amount: '-405.00', qty: '1' }], ['name', 'amount', 'qty'], ['amount', 'qty']);
    const rows = parseCSV(csv, { header: true }) as Record<string, string>[];
    expect(rows[0].amount).toBe('-405.00');
    expect(Number(rows[0].amount) * Number(rows[0].qty)).toBe(-405);
    expect(rows[0].name).toBe('\'=HYPERLINK("bad")');
  });
  it('rejects formulas and non-finite values even in a declared numeric field', () => {
    for (const value of ['=1+2', 'Infinity', 'NaN', '-1+cmd']) expect(() => serializeAccountingCsv([{ amount: value }], ['amount'], ['amount'])).toThrow('Invalid accounting decimal');
  });
});

const harness = vi.hoisted(() => {
  const rows: Record<string, any[]> = {};
  const tableName = (expr: string) => expr.split(/\s+as\s+/i)[0].trim();
  const builder = (list: any[]) => {
    let selected = list;
    const qb: any = {};
    for (const method of [
      'select', 'whereNull', 'whereNotNull', 'whereRaw',
      'andWhere', 'orderBy', 'orderByRaw', 'limit', 'leftJoin', 'join', 'groupBy'
    ]) {
      qb[method] = () => qb;
    }
    qb.where = (criteria: Record<string, unknown> | string, value?: unknown) => {
      selected = selected.filter((row) => typeof criteria === 'string'
        ? row[criteria.split('.').at(-1)!] === value
        : Object.entries(criteria).every(([key, expected]) => row[key.split('.').at(-1)!] === expected));
      return qb;
    };
    qb.whereIn = (column: string, values: unknown[]) => {
      selected = selected.filter((row) => values.includes(row[column.split('.').at(-1)!]));
      return qb;
    };
    qb.modify = (cb: (q: any) => void) => { cb(qb); return qb; };
    qb.update = async () => 1;
    qb.first = async () => selected[0] ?? null;
    qb.then = (resolve: any, reject?: any) => Promise.resolve(selected).then(resolve, reject);
    return qb;
  };
  const knex: any = (expr: string) => builder(rows[tableName(expr)] ?? []);
  knex.table = knex;
  // Charge expansion probes for the mid-period adjustments table before it
  // projects contract-change descriptions; these fixtures carry none.
  knex.schema = { hasTable: async () => false };
  const tenantDb = () => ({
    table: (expr: string) => builder(rows[tableName(expr)] ?? []),
    // The fake resolves joined tables by name, so a tenant join is a no-op here.
    tenantJoin: () => undefined
  });
  const resolver = {
    resolveServiceMapping: vi.fn(async ({ serviceId }: any) => ({
      external_entity_id: serviceId,
      metadata: { name: serviceId, itemCode: serviceId, accountCode: '200', taxType: 'OUTPUT' }
    })),
    resolveTaxCodeMapping: vi.fn(async () => ({ external_entity_id: 'OUTPUT' })),
    resolveProviderTaxCodeMapping: vi.fn(async () => ({ external_entity_id: 'PROV_TAX' })),
    resolvePaymentTermMapping: vi.fn(async () => null),
    resolveClientMapping: vi.fn(async () => null),
  };
  return { rows, knex, tenantDb, resolver };
});

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createTenantKnex: vi.fn(async () => ({ knex: harness.knex, tenant: 'tenant-x' })),
  tenantDb: vi.fn(() => harness.tenantDb()),
  withTransaction: vi.fn(async (knex: any, cb: (trx: any) => Promise<unknown>) => cb(knex))
}));

vi.mock('../../src/services/accountingMappingResolver', () => ({
  AccountingMappingResolver: {
    create: vi.fn(async () => harness.resolver)
  }
}));

beforeEach(() => {
  vi.clearAllMocks();
  harness.resolver.resolveServiceMapping.mockImplementation(async ({ serviceId }: any) => ({
    external_entity_id: serviceId,
    metadata: { name: serviceId, itemCode: serviceId, accountCode: '200', taxType: 'OUTPUT' }
  }));
  harness.resolver.resolveTaxCodeMapping.mockImplementation(async () => ({ external_entity_id: 'OUTPUT' }));
  harness.resolver.resolveProviderTaxCodeMapping.mockImplementation(async () => ({ external_entity_id: 'PROV_TAX' }));
  for (const key of Object.keys(harness.rows)) delete harness.rows[key];
});

describe('fixed-plan CSV seat quantities', () => {
  it.each([
    ['quickbooks_csv', 'USD', 4, '4', '13.9975'],
    ['xero_csv', 'USD', 4, '4', '13.9975'],
    ['quickbooks_csv', 'JPY', 600, '600', '9.3316667'],
    ['xero_csv', 'JPY', 600, '1', '5599'],
    ['quickbooks_csv', 'JPY', 600000, '1', '5599'],
    ['quickbooks_csv', 'BHD', 99000, '1', '5.596'],
    ['xero_csv', 'BHD', 99, '1', '5.596'],
    ['quickbooks_csv', 'BHD', 8, '8', '0.6995'],
    ['xero_csv', 'BHD', 8, '8', '0.6995'],
  ] as const)('%s preserves amounts and tax in %s with %i seats', async (adapterType, currency, seats, exportedSeats, price) => {
    const scale = 10 ** currencyFractionDigits(currency);
    const money = (amount: number) => (amount / scale).toFixed(currencyFractionDigits(currency));
    const allocation = currency === 'BHD' ? 5596 : 5599;
    const net = 23196 + allocation;
    const total = net + 2880;
    harness.rows.invoices = [{ invoice_id: 'inv-1', invoice_number: 'INV-1', invoice_date: '2026-01-05',
      due_date: '2026-02-05', total_amount: total, client_id: 'client-1', currency_code: currency, tax_source: 'internal' }];
    harness.rows.clients = [{ client_id: 'client-1', client_name: 'Managed client', billing_email: null, payment_terms: null }];
    harness.rows.invoice_charges = [{ item_id: 'plan-1', invoice_id: 'inv-1', service_id: null,
      is_manual: false, is_discount: false, quantity: 1, unit_price: net, net_amount: net,
      tax_amount: 2880, total_price: total, tax_region: 'region-1',
      bundle_presentation: { components: [
        { detailItemIds: ['full'], pricingBasis: 'unit' },
        { detailItemIds: ['prorated'], pricingBasis: 'unit' },
        { detailItemIds: ['bundle'], pricingBasis: 'bundle' },
      ] } }];
    harness.rows.invoice_charge_details = [
      { item_detail_id: 'full', quantity: 4, rate: 4799, allocated_amount: 19196, tax_amount: 1920 },
      { item_detail_id: 'prorated', quantity: seats, rate: Math.round(allocation / seats), allocated_amount: allocation, tax_amount: 560 },
      { item_detail_id: 'bundle', quantity: 2, rate: 2000, allocated_amount: 4000, tax_amount: 400 },
    ].map(row => ({ ...row, item_id: 'plan-1', service_id: row.item_detail_id }));
    const context: any = {
      batch: { tenant: 'tenant-x', batch_id: 'batch-1', adapter_type: adapterType, export_type: 'invoice' },
      lines: [{ line_id: 'line-1', document_id: 'inv-1', document_line_id: 'plan-1', client_id: 'client-1',
        amount_cents: total, currency_code: currency }],
    };
    const { QuickBooksCSVAdapter } = await import('../../src/adapters/accounting/quickBooksCSVAdapter');
    const { XeroCsvAdapter } = await import('../../src/adapters/accounting/xeroCsvAdapter');
    const adapter = adapterType === 'quickbooks_csv' ? await QuickBooksCSVAdapter.create() : await XeroCsvAdapter.create();
    const result = await adapter.transform(context);
    // QuickBooks serializes during its file-only delivery step; Xero does so
    // during transform. Both paths stay entirely in memory in this harness.
    const files = adapter instanceof QuickBooksCSVAdapter
      ? (await adapter.deliver(result, context)).metadata!.files as Array<{ content: string }>
      : result.files!;
    const rows = parseCSV(String(files[0].content), { header: true }) as Record<string, string>[];
    if (adapterType === 'quickbooks_csv') {
      expect(rows.map(row => [row['*ItemQuantity'], row['*ItemRate'], row['*ItemAmount'], row.TaxAmount, row.TaxCode]))
        .toEqual([['4', money(4799), money(19196), money(1920), 'OUTPUT'], [exportedSeats, price, money(allocation), money(560), 'OUTPUT'], ['2', money(2000), money(4000), money(400), 'OUTPUT']]);
      expect((result.documents[0].payload as any).totals).toEqual({ amountCents: net, taxCents: 2880 });
      expect(rows.reduce((sum, row) => sum + Math.round(Number(row['*ItemAmount']) * scale) + Math.round(Number(row.TaxAmount) * scale), 0)).toBe(total);
    } else {
      expect(rows.map(row => [row['*Quantity'], row['*UnitAmount'], row['*TaxType']]))
        .toEqual([['4', money(4799), 'OUTPUT'], [exportedSeats, price, 'OUTPUT'], ['2', money(2000), 'OUTPUT']]);
      const amounts = rows.map(row => Math.round(Number(row['*Quantity']) * Number(row['*UnitAmount']) * scale));
      expect(amounts).toEqual([19196, allocation, 4000]);
      // Xero CSV already delegates tax to the mapped tax type; its 10% tax
      // calculation remains identical because the rounded net amounts match.
      expect(amounts.map(amount => Math.round(amount * 0.1))).toEqual([1920, 560, 400]);
      expect(amounts.reduce((sum, amount) => sum + amount + Math.round(amount * 0.1), 0)).toBe(total);
    }
    // Check target rounding independently of the currency's minor units.
    const amounts = rows.map(row => {
      const quantity = Number(row[adapterType === 'quickbooks_csv' ? '*ItemQuantity' : '*Quantity']);
      const rate = Number(row[adapterType === 'quickbooks_csv' ? '*ItemRate' : '*UnitAmount']);
      return Math.round(quantity * rate * 100) / 100;
    });
    expect(amounts).toEqual([19196, allocation, 4000].map(amount => Math.round(amount / scale * 100) / 100));
    expect(harness.rows.invoice_charge_details.map(row => row.tax_amount)).toEqual([1920, 560, 400]);
  });
});

describe('tax provider invoices on CSV adapters', () => {
  it('QuickBooks CSV resolves single provider tax mapping and writes stored provider TaxAmount', async () => {
    harness.rows.invoices = [{
      invoice_id: 'inv-1', invoice_number: 'INV-P1', invoice_date: '2026-03-01', due_date: '2026-03-31',
      total_amount: 15_873, client_id: 'client-1', currency_code: 'USD', tax_source: 'internal', tax_provider: 'fake'
    }];
    harness.rows.clients = [{ client_id: 'client-1', client_name: 'Managed client', billing_email: null, payment_terms: null }];
    harness.rows.invoice_charges = [
      {
        item_id: 'c-1', invoice_id: 'inv-1', service_id: 'svc-1', is_manual: true, is_discount: false,
        quantity: 1, unit_price: 10_000, net_amount: 10_000, tax_amount: 873, total_price: 10_873,
        tax_region: 'US-NY', is_taxable: true
      },
      {
        item_id: 'c-2', invoice_id: 'inv-1', service_id: 'svc-1', is_manual: true, is_discount: false,
        quantity: 1, unit_price: 5_000, net_amount: 5_000, tax_amount: 0, total_price: 5_000,
        tax_region: 'US-CA', is_taxable: false
      }
    ];
    const context: any = {
      batch: { tenant: 'tenant-x', batch_id: 'batch-1', adapter_type: 'quickbooks_csv', export_type: 'invoice' },
      lines: [
        { line_id: 'l-1', document_id: 'inv-1', document_line_id: 'c-1', client_id: 'client-1', amount_cents: 10_873, currency_code: 'USD' },
        { line_id: 'l-2', document_id: 'inv-1', document_line_id: 'c-2', client_id: 'client-1', amount_cents: 5_000, currency_code: 'USD' },
      ],
    };

    const { QuickBooksCSVAdapter } = await import('../../src/adapters/accounting/quickBooksCSVAdapter');
    const adapter = await QuickBooksCSVAdapter.create();
    const transformed = await adapter.transform(context);
    const files = (await adapter.deliver(transformed, context)).metadata!.files as Array<{ content: string }>;
    const rows = parseCSV(String(files[0].content), { header: true }) as Record<string, string>[];

    expect(rows.map((r) => [r['*ItemAmount'], r.TaxCode, r.TaxAmount])).toEqual([
      ['100.00', 'PROV_TAX', '8.73'],
      ['50.00', '', '0.00'],
    ]);
    expect(harness.resolver.resolveProviderTaxCodeMapping).toHaveBeenCalledTimes(1);
    expect(harness.resolver.resolveTaxCodeMapping).not.toHaveBeenCalled();
  });

  it('Xero CSV resolves single provider tax mapping when service metadata omits taxType', async () => {
    harness.resolver.resolveServiceMapping.mockImplementation(async ({ serviceId }: any) => ({
      external_entity_id: serviceId,
      metadata: { name: serviceId, itemCode: serviceId, accountCode: '200' }
    }));
    harness.rows.invoices = [{
      invoice_id: 'inv-1', invoice_number: 'INV-XP1', invoice_date: '2026-03-01', due_date: '2026-03-31',
      total_amount: 15_873, client_id: 'client-1', currency_code: 'USD', tax_source: 'internal', tax_provider: 'fake'
    }];
    harness.rows.clients = [{ client_id: 'client-1', client_name: 'Managed client', billing_email: null, payment_terms: null }];
    harness.rows.invoice_charges = [
      {
        item_id: 'c-1', invoice_id: 'inv-1', service_id: 'svc-1', is_manual: true, is_discount: false,
        quantity: 1, unit_price: 10_000, net_amount: 10_000, tax_amount: 873, total_price: 10_873,
        tax_region: 'US-NY', is_taxable: true
      },
      {
        item_id: 'c-2', invoice_id: 'inv-1', service_id: 'svc-1', is_manual: true, is_discount: false,
        quantity: 1, unit_price: 5_000, net_amount: 5_000, tax_amount: 0, total_price: 5_000,
        tax_region: 'US-CA', is_taxable: false
      }
    ];
    const context: any = {
      batch: { tenant: 'tenant-x', batch_id: 'batch-1', adapter_type: 'xero_csv', export_type: 'invoice' },
      lines: [
        { line_id: 'l-1', document_id: 'inv-1', document_line_id: 'c-1', client_id: 'client-1', amount_cents: 10_873, currency_code: 'USD' },
        { line_id: 'l-2', document_id: 'inv-1', document_line_id: 'c-2', client_id: 'client-1', amount_cents: 5_000, currency_code: 'USD' },
      ],
    };

    const { XeroCsvAdapter } = await import('../../src/adapters/accounting/xeroCsvAdapter');
    const adapter = await XeroCsvAdapter.create();
    const transformed = await adapter.transform(context);
    const rows = parseCSV(String(transformed.files![0].content), { header: true }) as Record<string, string>[];

    expect(rows.map((r) => [r['*UnitAmount'], r['*TaxType']])).toEqual([
      ['100.00', 'PROV_TAX'],
      ['50.00', ''],
    ]);
    expect(harness.resolver.resolveProviderTaxCodeMapping).toHaveBeenCalledTimes(1);
    expect(harness.resolver.resolveTaxCodeMapping).not.toHaveBeenCalled();
  });

  it('non-provider CSV invoices keep per-region tax mapping and never call resolveProviderTaxCodeMapping', async () => {
    harness.rows.invoices = [{
      invoice_id: 'inv-1', invoice_number: 'INV-NP1', invoice_date: '2026-03-01', due_date: '2026-03-31',
      total_amount: 10_800, client_id: 'client-1', currency_code: 'USD', tax_source: 'internal', tax_provider: null
    }];
    harness.rows.clients = [{ client_id: 'client-1', client_name: 'Managed client', billing_email: null, payment_terms: null }];
    harness.rows.invoice_charges = [{
      item_id: 'c-1', invoice_id: 'inv-1', service_id: 'svc-1', is_manual: true, is_discount: false,
      quantity: 1, unit_price: 10_000, net_amount: 10_000, tax_amount: 800, total_price: 10_800,
      tax_region: 'US-NY', is_taxable: true
    }];
    const context: any = {
      batch: { tenant: 'tenant-x', batch_id: 'batch-1', adapter_type: 'quickbooks_csv', export_type: 'invoice' },
      lines: [{ line_id: 'l-1', document_id: 'inv-1', document_line_id: 'c-1', client_id: 'client-1', amount_cents: 10_800, currency_code: 'USD' }],
    };

    const { QuickBooksCSVAdapter } = await import('../../src/adapters/accounting/quickBooksCSVAdapter');
    const adapter = await QuickBooksCSVAdapter.create();
    const transformed = await adapter.transform(context);
    const files = (await adapter.deliver(transformed, context)).metadata!.files as Array<{ content: string }>;
    const rows = parseCSV(String(files[0].content), { header: true }) as Record<string, string>[];

    expect(rows[0].TaxCode).toBe('OUTPUT');
    expect(rows[0].TaxAmount).toBe('8.00');
    expect(harness.resolver.resolveTaxCodeMapping).toHaveBeenCalledTimes(1);
    expect(harness.resolver.resolveProviderTaxCodeMapping).not.toHaveBeenCalled();
  });
});
