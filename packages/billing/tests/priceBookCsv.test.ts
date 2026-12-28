import { parseCSV } from '@alga-psa/core/csvParser';
import { expect, it, vi } from 'vitest';
import { downloadPriceBookCsvAction } from '../src/actions/priceBookActions';

const catalog = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: unknown[]) => unknown) => (id: string) => fn({ user_id: 'operator' }, { tenant: 'tenant' }, id),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: (_knex: unknown, fn: (trx: unknown) => unknown) => fn({ raw: async () => undefined }),
}));
vi.mock('@alga-psa/core/server', () => ({ featureFlags: { isEnabled: async () => true } }));
vi.mock('../src/lib/catalog/priceBooks', () => ({
  getPriceBook: async () => ({ price_book_id: 'book', name: 'Current', effective_date: '2026-12-27' }),
  loadCatalogAsOf: catalog.load,
}));

it('neutralizes exported item names and SKUs while retaining catalog price precision', async () => {
  const labels = ['=', '+', '-', '@', '\t', '\r'].map(prefix => `${prefix}Service, "North"`);
  catalog.load.mockResolvedValue(labels.map((name, index) => ({
    serviceId: String(index), itemKind: 'service', sku: name, name,
    currency: 'USD', rateMinor: 250, provenance: 'override',
  })));
  const result = await downloadPriceBookCsvAction('book');
  if (!('csv' in result)) throw new Error('Price book export failed');
  expect(parseCSV(result.csv, { header: true })).toEqual(labels.map(name =>
    expect.objectContaining({ Name: `'${name}`, SKU: `'${name}`, 'Price USD': '2.50' }),
  ));
});
