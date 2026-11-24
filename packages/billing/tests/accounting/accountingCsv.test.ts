import { beforeEach, describe, expect, it, vi } from 'vitest';
import { serializeAccountingCsv } from '../../src/services/accountingCsv';
import { parseCSV } from '@alga-psa/core';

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
  return { rows, knex, tenantDb };
});

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createTenantKnex: vi.fn(async () => ({ knex: harness.knex, tenant: 'tenant-x' })),
  tenantDb: vi.fn(() => harness.tenantDb()),
  withTransaction: vi.fn(async (knex: any, cb: (trx: any) => Promise<unknown>) => cb(knex))
}));

vi.mock('../../src/services/accountingMappingResolver', () => ({
  AccountingMappingResolver: {
    create: vi.fn(async () => ({
      resolveServiceMapping: async ({ serviceId }: any) => ({ external_entity_id: serviceId,
        metadata: { name: serviceId, itemCode: serviceId, accountCode: '200', taxType: 'OUTPUT' } }),
      resolveTaxCodeMapping: async () => ({ external_entity_id: 'OUTPUT' }),
      resolvePaymentTermMapping: async () => null,
      resolveClientMapping: async () => null,
    }))
  }
}));

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(harness.rows)) delete harness.rows[key];
});

describe('fixed-plan CSV seat quantities', () => {
  it.each(['quickbooks_csv', 'xero_csv'])('%s preserves seats, allocated amounts and tax', async (adapterType) => {
    harness.rows.invoices = [{ invoice_id: 'inv-1', invoice_number: 'INV-1', invoice_date: '2026-01-05',
      due_date: '2026-02-05', total_amount: 31675, client_id: 'client-1', currency_code: 'USD', tax_source: 'internal' }];
    harness.rows.clients = [{ client_id: 'client-1', client_name: 'Managed client', billing_email: null, payment_terms: null }];
    harness.rows.invoice_charges = [{ item_id: 'plan-1', invoice_id: 'inv-1', service_id: null,
      is_manual: false, is_discount: false, quantity: 1, unit_price: 28795, net_amount: 28795,
      tax_amount: 2880, total_price: 31675, tax_region: 'region-1',
      bundle_presentation: { components: [
        { detailItemIds: ['full'], pricingBasis: 'unit' },
        { detailItemIds: ['prorated'], pricingBasis: 'unit' },
        { detailItemIds: ['bundle'], pricingBasis: 'bundle' },
      ] } }];
    harness.rows.invoice_charge_details = [
      { item_detail_id: 'full', quantity: 4, rate: 4799, allocated_amount: 19196, tax_amount: 1920 },
      { item_detail_id: 'prorated', quantity: 4, rate: 1400, allocated_amount: 5599, tax_amount: 560 },
      { item_detail_id: 'bundle', quantity: 2, rate: 2000, allocated_amount: 4000, tax_amount: 400 },
    ].map(row => ({ ...row, item_id: 'plan-1', service_id: row.item_detail_id }));
    const context: any = {
      batch: { tenant: 'tenant-x', batch_id: 'batch-1', adapter_type: adapterType, export_type: 'invoice' },
      lines: [{ line_id: 'line-1', document_id: 'inv-1', document_line_id: 'plan-1', client_id: 'client-1',
        amount_cents: 31675, currency_code: 'USD' }],
    };
    const { QuickBooksCSVAdapter } = await import('../../src/adapters/accounting/quickBooksCSVAdapter');
    const { XeroCsvAdapter } = await import('../../src/adapters/accounting/xeroCsvAdapter');
    const adapter = adapterType === 'quickbooks_csv' ? await QuickBooksCSVAdapter.create() : await XeroCsvAdapter.create();
    const result = await adapter.transform(context);
    const rows: Record<string, string>[] = adapterType === 'quickbooks_csv'
      ? (result.documents[0].payload as any).csvRows
      : parseCSV(String(result.files![0].content), { header: true }) as Record<string, string>[];
    if (adapterType === 'quickbooks_csv') {
      expect(rows.map(row => [row['*ItemQuantity'], row['*ItemRate'], row['*ItemAmount'], row.TaxAmount, row.TaxCode]))
        .toEqual([['4', '47.99', '191.96', '19.20', 'OUTPUT'], ['4', '13.9975', '55.99', '5.60', 'OUTPUT'], ['2', '20.00', '40.00', '4.00', 'OUTPUT']]);
      expect((result.documents[0].payload as any).totals).toEqual({ amountCents: 28795, taxCents: 2880 });
      expect(rows.reduce((sum, row) => sum + Math.round(Number(row['*ItemAmount']) * 100) + Math.round(Number(row.TaxAmount) * 100), 0)).toBe(31675);
    } else {
      expect(rows.map(row => [row['*Quantity'], row['*UnitAmount'], row['*TaxType']]))
        .toEqual([['4', '47.99', 'OUTPUT'], ['4', '13.9975', 'OUTPUT'], ['2', '20.00', 'OUTPUT']]);
      const amounts = rows.map(row => Math.round(Number(row['*Quantity']) * Number(row['*UnitAmount']) * 100));
      expect(amounts).toEqual([19196, 5599, 4000]);
      // Xero CSV already delegates tax to the mapped tax type; its 10% tax
      // calculation remains identical because the rounded net amounts match.
      expect(amounts.map(amount => Math.round(amount * 0.1))).toEqual([1920, 560, 400]);
      expect(amounts.reduce((sum, amount) => sum + amount + Math.round(amount * 0.1), 0)).toBe(31675);
    }
    expect(harness.rows.invoice_charge_details.map(row => row.tax_amount)).toEqual([1920, 560, 400]);
  });
});
