/**
 * `GET /api/migrations/<jobId>/sources/<fileId>`: a file that can reveal
 * prices or costs needs `billing:read` as well as `import_export:read`.
 */
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HALOPSA_FILES } from '@alga-psa/migration-connectors';
import { sourceFileRevealsPrices } from '@/lib/migrations/sourceFilePriceGuard';

const mocks = vi.hoisted(() => ({
  user: { tenant: 't-1', user_id: 'u-1' } as Record<string, unknown> | null,
  granted: new Set<string>(['import_export:read', 'billing:read']),
  job: null as Record<string, unknown> | null,
  name: 'Items.csv',
  streamed: 0,
}));

vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => mocks.user }));
vi.mock('@alga-psa/auth', () => ({
  hasPermission: async (_user: unknown, resource: string, action: string) => mocks.granted.has(`${resource}:${action}`),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  runWithTenant: async (_tenant: string, fn: () => unknown) => fn(),
  tenantDb: () => ({ table: () => ({ where: () => ({ first: async () => mocks.job }) }) }),
}));
vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: class {
    static async getFileMetadata() {
      return { mime_type: 'text/csv', original_name: mocks.name, file_size: 3 };
    }
    async getFileReadStream() {
      mocks.streamed += 1;
      return Readable.from([Buffer.from('a,b')]);
    }
  },
}));
vi.mock('@alga-psa/jobs/lib/migrations/migrationUploadErrors', () => ({ logMigrationUploadFailure: () => undefined }));

const download = async () => {
  const { GET } = await import('@/app/api/migrations/[jobId]/sources/[fileId]/route');
  return GET(new Request('http://localhost/api/migrations/j-1/sources/f-1'), {
    params: Promise.resolve({ jobId: 'j-1', fileId: 'f-1' }),
  });
};

beforeEach(() => {
  mocks.user = { tenant: 't-1', user_id: 'u-1' };
  mocks.granted = new Set(['import_export:read', 'billing:read']);
  mocks.job = { source_file_ids: ['f-1'], source_file_id: null, source_type: 'halopsa-rest', source_system: null };
  mocks.name = 'Items.csv';
  mocks.streamed = 0;
});

describe('source file download and prices', () => {
  it.each(['Items.csv', 'ItemSuppliers.csv.part0002', 'Contracts.csv', 'Unexpected.csv'])(
    'refuses HaloPSA %s without billing:read, before reading it',
    async (name) => {
      mocks.name = name;
      mocks.granted.delete('billing:read');
      const response = await download();
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' });
      expect(mocks.streamed).toBe(0);
    },
  );

  it('serves HaloPSA price files with billing:read', async () => {
    const response = await download();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('a,b');
  });

  it('serves HaloPSA files without prices on import_export:read alone', async () => {
    mocks.name = 'Tickets.csv.part0001';
    mocks.granted.delete('billing:read');
    expect((await download()).status).toBe(200);
  });

  it('treats a source type this build does not know as containing prices', async () => {
    mocks.job = { ...mocks.job, source_type: 'autotask-rest' };
    mocks.name = 'Companies.csv';
    mocks.granted.delete('billing:read');
    expect((await download()).status).toBe(403);
  });

  it('leaves the sources that predate the rule as they were', () => {
    expect(sourceFileRevealsPrices({ source_type: 'generic' }, 'clients.csv')).toBe(false);
    expect(sourceFileRevealsPrices({ source_type: 'mspmanager-odata' }, 'Products.json')).toBe(false);
    expect(sourceFileRevealsPrices({ source_type: 'connectwise-psa-csv' }, 'Products.csv')).toBe(false);
    expect(sourceFileRevealsPrices({ source_type: 'snipeit' }, 'assets.json')).toBe(false);
    expect(sourceFileRevealsPrices({ source_type: null, source_system: 'halopsa' }, 'Items.csv')).toBe(true);
  });

  it('counts every HaloPSA file with a price or cost column as containing prices', () => {
    const money = /price|cost|charge|amount/;
    for (const file of HALOPSA_FILES) {
      const hasMoney = file.columns.some((column) => money.test(column));
      expect(sourceFileRevealsPrices({ source_type: 'halopsa-rest' }, file.fileName), file.fileName).toBe(hasMoney);
    }
  });
});
