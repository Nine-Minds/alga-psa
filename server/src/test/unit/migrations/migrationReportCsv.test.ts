import { describe, expect, it, vi } from 'vitest';
import { getMigrationReportCsv } from '@/lib/migrations/migrationActions';
import { GET } from '@/app/api/migrations/[jobId]/report/route';

vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: vi.fn() }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({ getJobRunner: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: async () => ({ tenant: 'tenant-1', user_id: 'user-1' }),
}));
vi.mock('@alga-psa/auth', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => ({ t: (_key: string, options: { defaultValue: string }) => options.defaultValue }),
}));
vi.mock('@alga-psa/db', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: () => ({
    table: (name: string) => ({
      where() { return this; },
      whereIn() { return this; },
      distinct: async () => [],
      select: async () => [{ entity_type: 'tickets', package_record_id: 't1', source_record_id: '42',
        validation_state: 'valid', validation_errors: [] }],
      first: async () => name === 'migration_reports'
        ? { summary: { issues: [], excludedRecordTypes: [
          { type: 'assets', atSource: 12 }, { type: 'contracts', atSource: null }, { type: 'products', atSource: 0 },
        ] } }
        : { migration_job_id: 'job', price_book_id: null },
    }),
  }),
}));

describe('preflight CSV', () => {
  it('lists exclusions even with no issues and keeps unknown counts distinct from zero', async () => {
    expect((await getMigrationReportCsv('job', 'preflight')).split('\n')).toEqual([
      'severity,code,entity_type,record_count,message',
      'info,RECORD_TYPE_EXCLUDED,assets,12,Excluded by operator',
      'info,RECORD_TYPE_EXCLUDED,contracts,,Excluded by operator',
      'info,RECORD_TYPE_EXCLUDED,products,0,Excluded by operator',
    ]);
  });

  it('includes the same exclusions alongside staged records in the REST CSV', async () => {
    const response = await GET(new Request('https://example.org/report?format=csv'), { params: Promise.resolve({ jobId: 'job' }) });
    const lines = (await response.text()).split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[1]).toBe('"tickets","t1","42","valid","[]"');
    expect(lines[2]).toContain('"assets","","","excluded"');
    expect(lines[2]).toContain('Excluded by operator');
    expect(lines[2]).toContain('""atSource"":12');
    expect(lines[3]).toContain('""atSource"":null');
    expect(lines[4]).toContain('""atSource"":0');
  });
});
