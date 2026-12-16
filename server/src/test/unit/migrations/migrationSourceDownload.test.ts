import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/migrations/[jobId]/sources/[fileId]/route';

const fixture = vi.hoisted(() => ({
  job: { source_type: '', source_file_ids: ['file'] },
  metadata: vi.fn(),
  stream: vi.fn(),
  denied: '',
}));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: async () => ({ tenant: 'tenant', user_id: 'user' }),
}));
vi.mock('@alga-psa/auth', () => ({
  hasPermission: async (_user: unknown, resource: string, action: string) => fixture.denied !== `${resource}:${action}`,
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  runWithTenant: (_tenant: string, run: () => unknown) => run(),
  tenantDb: () => ({ table: () => ({ where: () => ({ first: async () => fixture.job }) }) }),
}));
vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: class {
    static getFileMetadata = fixture.metadata;
    getFileReadStream = fixture.stream;
  },
}));

const download = (fileId = 'file') => GET(new Request('https://example.test'), {
  params: Promise.resolve({ jobId: 'job', fileId }),
});

describe('migration source downloads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixture.denied = '';
    fixture.stream.mockImplementation(() => Readable.from([Buffer.from('source')]));
  });

  it.each([
    ['amp', 'export.amp'],
    ['amp', 'export'],
    ['', 'legacy.AMP'],
    ['connectwise-psa-csv', 'products.csv.part0001'],
    ['connectwise-psa-csv', 'Agreements.csv'],
    ['mspmanager-odata', 'ServiceItemRates.json.part0002'],
    ['mspmanager-odata', 'ServiceItems.csv'],
    ['mspmanager-odata', 'Full Export.xlsx'],
  ])('protects %s rates in %s before opening storage', async (source, name) => {
    fixture.job.source_type = source;
    fixture.metadata.mockResolvedValue({ original_name: name });
    for (const denied of ['import_export:read', 'import_export:manage', 'billing:read']) {
      fixture.denied = denied;
      expect((await download()).status).toBe(403);
    }
    expect(fixture.stream).not.toHaveBeenCalled();
    fixture.denied = '';
    expect(await (await download()).text()).toBe('source');
  });

  it('retains job membership checks and ordinary ticket downloads for import readers', async () => {
    fixture.denied = 'billing:read';
    fixture.job.source_type = 'connectwise-psa-csv';
    fixture.metadata.mockResolvedValue({ original_name: 'service_tickets.csv.part0001' });
    expect((await download('other')).status).toBe(404);
    expect(fixture.metadata).not.toHaveBeenCalled();
    expect((await download()).status).toBe(200);
  });
});
