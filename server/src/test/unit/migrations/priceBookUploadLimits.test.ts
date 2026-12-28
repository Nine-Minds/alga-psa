import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { csvFormatHeader } from '@/lib/migrations/csvFormatHeader';
import { MAX_PRICE_BOOK_UPLOAD_BYTES } from '@/lib/migrations/priceBookUploadLimits';

const mocks = vi.hoisted(() => ({
  inspect: vi.fn(async () => ({ headers: ['name'], rows: [] })),
  infer: vi.fn(async () => ({})),
  database: vi.fn(),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => ({ tenant: 'tenant', user_id: 'user' }) }));
vi.mock('@alga-psa/auth', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/core/server', () => ({ featureFlags: { isEnabled: async () => true } }));
vi.mock('@alga-psa/core/formatters', () => ({ isSupportedCurrency: () => true }));
vi.mock('@alga-psa/db', () => ({
  runWithTenant: async (_tenant: string, fn: () => unknown) => fn(),
  createTenantKnex: mocks.database, tenantDb: mocks.database, withTransaction: mocks.database,
}));
vi.mock('@alga-psa/billing/lib/catalog/priceBookFlag', () => ({ PRICE_BOOK_FEATURE_FLAG: 'price-books' }));
vi.mock('@alga-psa/billing/lib/catalog/priceBooks', () => ({ discardDraftPriceBook: vi.fn(), findOrCreateDraftPriceBook: vi.fn() }));
vi.mock('@alga-psa/billing/lib/billing/billingMutationLock', () => ({ lockTenantBilling: vi.fn() }));
vi.mock('@alga-psa/billing/lib/catalog/serviceCatalogPricing', () => ({
  isServiceCatalogPricingError: () => false, ServiceCatalogPricingError: Error, todayCalendarDate: () => '2026-12-10',
}));
vi.mock('@alga-psa/storage/StorageService', () => ({ StorageService: {} }));
vi.mock('@alga-psa/inventory/lib/tenantCurrency', () => ({ resolveConfiguredTenantCurrency: vi.fn() }));
vi.mock('@/lib/migrations/MigrationStager', () => ({ MigrationStager: {} }));
vi.mock('@alga-psa/migration-connectors/csv', () => ({
  inspectSpreadsheet: mocks.inspect, inferPriceBookMapping: mocks.infer, convertPriceBookSpreadsheet: vi.fn(), streamSpreadsheet: vi.fn(),
  decimalCommaMatters: vi.fn(),
}));

import { POST as inspect } from '@/app/api/migrations/price-books/inspect/route';
import { POST as upload } from '@/app/api/migrations/price-books/route';

// Reuse a small chunk so the test does not itself allocate a whole source file.
function request(size: number, declaredSize: number, extension: string) {
  const chunk = Buffer.alloc(1024 * 1024, 'a');
  const body = Readable.toWeb(Readable.from((async function* () {
    for (let remaining = size; remaining > 0; remaining -= chunk.length) {
      yield chunk.subarray(0, Math.min(remaining, chunk.length));
    }
  })()));
  return new Request('http://localhost:3103/api/migrations/price-books', {
    method: 'POST',
    headers: {
      'x-amp-file-name': `prices.${extension}`,
      'x-amp-file-size': String(declaredSize),
      'x-amp-price-book-name': 'Prices',
      'x-amp-price-book-effective-date': '2027-01-01',
    },
    body, duplex: 'half',
  } as RequestInit);
}

describe('price-book web request upload bounds', () => {
  beforeEach(() => vi.clearAllMocks());

  it('retains a finite 64 MiB source limit independent of background AMP conversion', () => {
    expect(MAX_PRICE_BOOK_UPLOAD_BYTES).toBe(64 * 1024 * 1024);
  });

  it.each(['csv', 'xlsx'])('rejects a declared oversized %s before parsing or database access', async (extension) => {
    const response = await upload(request(1, MAX_PRICE_BOOK_UPLOAD_BYTES + 1, extension));
    expect(await response.json()).toEqual({ error: 'AMP_SPREADSHEET_INVALID' });
    expect(response.status).toBe(400);
    expect(mocks.infer).not.toHaveBeenCalled();
    expect(mocks.database).not.toHaveBeenCalled();
  });

  it.each(['csv', 'xlsx'])('meters actual %s bytes even when the declared size lies', async (extension) => {
    const response = await upload(request(MAX_PRICE_BOOK_UPLOAD_BYTES + 1, 1, extension));
    expect(await response.json()).toEqual({ error: 'AMP_LIMIT_EXCEEDED' });
    expect(response.status).toBe(400);
    expect(mocks.infer).not.toHaveBeenCalled();
    expect(mocks.database).not.toHaveBeenCalled();
  });

  it('allows the exact upload boundary to reach the parser', async () => {
    const response = await upload(request(MAX_PRICE_BOOK_UPLOAD_BYTES, MAX_PRICE_BOOK_UPLOAD_BYTES, 'csv'));
    expect(await response.json()).toEqual({ error: 'AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS' });
    expect(mocks.infer).toHaveBeenCalledOnce();
  });

  it('reads the upload the way the user said in the mapping step', async () => {
    const chosen = { delimiter: '\t', decimalMark: 'comma' } as const;
    const sent = request(4, 4, 'csv');
    for (const [name, value] of Object.entries(csvFormatHeader(chosen))) sent.headers.set(name, value);
    await upload(sent);
    expect(mocks.infer).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ format: chosen }));
  });

  it.each(['csv', 'xlsx'])('bounds inspection of %s by actual bytes before parsing', async (extension) => {
    const response = await inspect(request(MAX_PRICE_BOOK_UPLOAD_BYTES + 1, 1, extension));
    expect(response.status).toBe(400);
    expect(mocks.inspect).not.toHaveBeenCalled();
  });

  it('allows inspection at the exact boundary', async () => {
    const response = await inspect(request(MAX_PRICE_BOOK_UPLOAD_BYTES, MAX_PRICE_BOOK_UPLOAD_BYTES, 'xlsx'));
    expect(response.status).toBe(200);
    expect(mocks.inspect).toHaveBeenCalledOnce();
  });
});
