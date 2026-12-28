import { parseCSV } from '@alga-psa/core/csvParser';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetCurrentUser = vi.fn();
const mockHasPermission = vi.fn();
const mockFlagIsEnabled = vi.fn();
const mockCreateTenantKnex = vi.fn();
const mockTenantDb = vi.fn();
const mockPreflightMigrationJob = vi.fn();
const mockGetCatalogPricePlan = vi.fn();
const mockGetPriceReport = vi.fn();
const mockGetPriceBook = vi.fn();
const mockPreviewCatalogPriceChanges = vi.fn();
const mockConfigurationForPriceBookJob = vi.fn();
const mockPreviewMarketplaceSpreadsheetImport = vi.fn();

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: (...args: unknown[]) => mockGetCurrentUser(...args),
}));

vi.mock('@alga-psa/auth', () => ({
  hasPermission: (...args: unknown[]) => mockHasPermission(...args),
}));

vi.mock('@alga-psa/core/server', () => ({
  featureFlags: {
    isEnabled: (...args: unknown[]) => mockFlagIsEnabled(...args),
  },
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: (...args: unknown[]) => mockCreateTenantKnex(...args),
    tenantDb: (...args: unknown[]) => mockTenantDb(...args),
  };
});

vi.mock('@alga-psa/billing/lib/catalog/previewCatalogPriceChanges', () => ({
  previewCatalogPriceChanges: (...args: unknown[]) => mockPreviewCatalogPriceChanges(...args),
}));

vi.mock('@alga-psa/billing/lib/catalog/priceBooks', () => ({
  getPriceBook: (...args: unknown[]) => mockGetPriceBook(...args),
}));

vi.mock('@enterprise/lib/integrations/marketplace/spreadsheetImportService', () => ({
  previewMarketplaceSpreadsheetImport: (...args: unknown[]) =>
    mockPreviewMarketplaceSpreadsheetImport(...args),
}));

vi.mock('@/lib/migrations/migrationActions', () => ({
  executeMigrationJob: vi.fn(),
  preflightMigrationJob: (...args: unknown[]) => mockPreflightMigrationJob(...args),
}));

vi.mock('@/lib/migrations/MigrationReportService', () => ({
  MigrationReportService: class {
    getPriceReport() {
      return mockGetPriceReport();
    }
    getCatalogPricePlan(...args: unknown[]) {
      return mockGetCatalogPricePlan(...args);
    }
  },
}));

vi.mock('@/lib/migrations/priceBookJobIdentity', () => ({
  configurationForPriceBookJob: (...args: unknown[]) => mockConfigurationForPriceBookJob(...args),
}));

import { getPriceBookImportReportCsv, previewPriceBookImport } from '@/lib/migrations/priceBookImportActions';

describe('priceBookImportActions marketplace preview fail-closed behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetCurrentUser.mockResolvedValue({ user_id: 'user-1', tenant: 'tenant-1' });
    mockHasPermission.mockResolvedValue(true);
    mockFlagIsEnabled.mockResolvedValue(true);
    mockCreateTenantKnex.mockResolvedValue({ knex: { raw: vi.fn((s: string) => s) } });
    mockTenantDb.mockReturnValue({
      table: () => ({
        where: () => ({
          select: () => ({
            first: vi.fn().mockResolvedValue({
              migration_job_id: 'job-1',
              price_book_id: 'pb-1',
              state: 'ready',
            }),
          }),
        }),
      }),
    });
    mockConfigurationForPriceBookJob.mockResolvedValue({
      priceBook: { priceBookId: 'pb-1', effectiveDate: '2026-08-01' },
      marketplaceSpreadsheet: {
        sourceDigest: 'sha256:abc',
        defaultEffectiveDate: '2026-08-01',
        monetaryDestinations: [],
        rows: [],
      },
    });
    mockPreflightMigrationJob.mockResolvedValue({
      state: 'ready',
      issues: [],
      preflightedAt: '2026-07-15T00:00:00.000Z',
    });
    mockGetCatalogPricePlan.mockResolvedValue({
      effectiveDate: '2026-08-01',
      rows: [],
      counts: { create: 0, update: 0, unchanged: 0, unmatched: 0, ambiguous: 0, conflict: 0, invalid: 0 },
    });
    mockGetPriceBook.mockResolvedValue({
      price_book_id: 'pb-1',
      name: 'August Wholesale',
      effective_date: '2026-08-01',
    });
    mockPreviewCatalogPriceChanges.mockResolvedValue({
      willChange: [],
      custom: [],
      unreviewed: [],
      excluded: [],
      totalMonthlyDeltaByCurrency: {},
    });
  });

  it('guards report names and notes and retains price decimals', async () => {
    const labels = ['=', '+', '-', '@', '\t', '\r'].map(prefix => `${prefix}Item, "North"`);
    mockGetPriceReport.mockResolvedValue(labels.map((itemName, index) => ({
      itemName, message: itemName, sourceRow: index + 2, result: 'updated',
      currency: 'USD', oldRateMinor: 250, newRateMinor: 50,
    })));
    const csv = await getPriceBookImportReportCsv('job-1');
    expect(typeof csv).toBe('string');
    expect(parseCSV(String(csv), { header: true })).toEqual(
      labels.map((label, index) => expect.objectContaining({
        Row: String(index + 2), Item: `'${label}`, Note: `'${label}`, 'Old price': '2.50', 'New price': '0.50',
      })),
    );
  });

  it('fails closed when previewMarketplaceSpreadsheetImport throws a non-edition error', async () => {
    mockPreviewMarketplaceSpreadsheetImport.mockRejectedValue(
      new Error('database connection interrupted during authority conflict check')
    );

    const result = await previewPriceBookImport('job-1');
    expect('error' in result).toBe(true);
    if ('error' in result) {
      expect(result.error).toMatch(/database connection interrupted/i);
    }
  });

  it('remains inert (omits marketplacePreview) when CE stub throws edition_unavailable', async () => {
    const ceError = Object.assign(new Error('Enterprise edition required'), {
      code: 'edition_unavailable',
    });
    mockPreviewMarketplaceSpreadsheetImport.mockRejectedValue(ceError);

    const result = await previewPriceBookImport('job-1');
    expect('error' in result).toBe(false);
    if (!('error' in result)) {
      expect(result.marketplacePreview).toBeUndefined();
      expect(result.state).toBe('ready');
    }
  });
});
