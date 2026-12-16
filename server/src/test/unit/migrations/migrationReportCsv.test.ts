import { describe, expect, it, vi } from 'vitest';
import { getMigrationReportCsv } from '@/lib/migrations/migrationActions';
import { readFileSync } from 'node:fs';
import { createInstance } from 'i18next';
import { GET } from '@/app/api/migrations/[jobId]/report/route';

const fixture = vi.hoisted(() => ({
  issues: [] as { severity: string; code: string; message: string; recordCount: number }[],
  translate: vi.fn((key: string, options: { defaultValue: string }) => options.defaultValue),
}));

vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: vi.fn() }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({ getJobRunner: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: async () => ({ tenant: 'tenant-1', user_id: 'user-1' }),
}));
vi.mock('@alga-psa/auth', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => ({ t: fixture.translate }),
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
        ? { summary: { issues: fixture.issues, excludedRecordTypes: [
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

  it('renders planner warnings and exclusions in the same operator locale', async () => {
    const settings = JSON.parse(readFileSync(new URL('../../../../public/locales/fr/msp/settings.json', import.meta.url), 'utf8'));
    const i18n = createInstance();
    await i18n.init({ lng: 'fr', resources: { fr: { translation: settings } }, interpolation: { escapeValue: false } });
    const codes = ['CONTRACTS_IMPORTED_AS_DRAFTS', 'ATTACHMENT_FILES_EXCLUDED', 'CATALOG_PRICES_DEFERRED'];
    fixture.issues = codes.map(code => ({ severity: 'warning', code, message: 'English planner fallback', recordCount: 3 }));
    try {
      await fixture.translate.withImplementation((key, options) => i18n.t(key, options), async () => {
        const csv = await getMigrationReportCsv('job', 'preflight');
        for (const code of codes) expect(csv).toContain(settings.importExport.migration.diagnostics[code]);
        expect(csv).toContain(settings.importExport.migration.pull.feedState.excluded);
        expect(csv).not.toContain('English planner fallback');
      });
    } finally {
      fixture.issues = [];
    }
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
