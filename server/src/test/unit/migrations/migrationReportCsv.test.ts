import { readFileSync } from 'node:fs';
import { createInstance } from 'i18next';
import { describe, expect, it, vi } from 'vitest';
import { getMigrationInspectionDiagnostics, getMigrationJobDetails, getMigrationReportCsv } from '@/lib/migrations/migrationActions';
import { WHOLE_TENANT_ENTITY } from '@/lib/migrations/types';
import { GET } from '@/app/api/migrations/[jobId]/report/route';

const fixture = vi.hoisted(() => ({
  hasPermission: vi.fn(async (_user: unknown, _resource: string, _action: string) => true),
  user: { tenant: 'tenant-1', user_id: 'user-1', user_type: 'internal' },
  sourceFiles: [
    { file_id: 'tickets', original_name: 'service_tickets.csv.part0001', file_size: 300 },
    { file_id: 'rates', original_name: 'products.csv.part0001', file_size: 120 },
  ],
  source: { source_system: 'connectwise-psa', source_type: 'connectwise-psa-csv' },
  jobFailure: {} as Record<string, unknown>,
  reports: new Map<string, unknown>(),
  translate: vi.fn((_key: string, options: { defaultValue: string }) => options.defaultValue),
}));

vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: vi.fn() }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({ getJobRunner: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: async () => fixture.user,
}));
vi.mock('@alga-psa/auth', () => ({ hasPermission: fixture.hasPermission }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => ({ t: fixture.translate }),
}));
vi.mock('@alga-psa/db', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: () => ({
    table: (name: string) => ({
      reportType: '',
      where(criteria: { report_type?: string }) {
        if (name === 'migration_job_entities') return [];
        if (criteria.report_type) this.reportType = criteria.report_type;
        return this;
      },
      whereIn() { return this; },
      whereNull() { return this; },
      whereRaw() { return this; },
      orderBy() { return this; },
      distinct: async () => [],
      select: async () => name === 'external_files' ? fixture.sourceFiles : [{ entity_type: 'tickets', package_record_id: 't1', source_record_id: '42',
        validation_state: 'valid', validation_errors: [] }],
      async first() {
        if (name !== 'migration_reports') return {
          migration_job_id: 'job', price_book_id: null, ...fixture.source,
          created_at: 0, updated_at: 0, source_origin: 'pull',
          source_file_ids: fixture.sourceFiles.map(file => file.file_id),
          ...fixture.jobFailure,
        };
        return { summary: fixture.reports.get(this.reportType) ?? { issues: [], excludedRecordTypes: [
          { type: 'assets', atSource: 12 }, { type: 'contracts', atSource: null }, { type: 'products', atSource: 0 },
        ] } };
      },
    }),
  }),
}));

it('filters the pull download links with the same grant as the price CSV', async () => {
  const ids = async () => (await getMigrationJobDetails('job')).sourceFiles.map(file => file.fileId);
  await fixture.hasPermission.withImplementation(async (_, resource) => resource !== 'billing', async () => {
    expect(await ids()).toEqual(['tickets']);
  });
  expect(await ids()).toEqual(['tickets', 'rates']);
});

it('does not list HaloPSA price files without billing:read', async () => {
  const { source, sourceFiles } = fixture;
  // As stored by the pull, before staging names the source system.
  fixture.source = { source_system: null as unknown as string, source_type: 'halopsa-rest' };
  fixture.sourceFiles = ['Tickets', 'Items', 'ItemSuppliers', 'Contracts'].map(name => (
    { file_id: name, original_name: `${name}.csv.part0001`, file_size: 100 }));
  const ids = async () => (await getMigrationJobDetails('job')).sourceFiles.map(file => file.fileId);
  try {
    await fixture.hasPermission.withImplementation(async (_, resource) => resource !== 'billing', async () => {
      expect(await ids()).toEqual(['Tickets']);
    });
    expect(await ids()).toEqual(['Tickets', 'Items', 'ItemSuppliers', 'Contracts']);
  } finally {
    Object.assign(fixture, { source, sourceFiles });
  }
});

it('protects stored monetary values with the download grants while retaining warning locations', async () => {
  const codes = ['CSV_MONEY_DROPPED', 'CSV_MISSING_CURRENCY', 'CSV_INVALID_MONEY'];
  const params = { feed: 'ServiceItemRates', column: 'Rate' };
  const notes = codes.map(code => ({ code, message: 'Rate "521.37" was dropped', sourceRow: 2, params }));
  const ordinary = { code: 'CSV_EMPTY_ROW', message: 'Empty row' };
  fixture.reports.set('conversion', { diagnostics: [...notes, ordinary] });
  try {
    await fixture.hasPermission.withImplementation(async (_, resource) => resource !== 'billing', async () => {
      const details = await getMigrationJobDetails('job');
      expect(JSON.stringify(details)).not.toContain('521.37');
      expect(details.conversionNotes).toMatchObject([...codes.map(code => ({ code, sourceRow: 2, params })), ordinary]);
    });
    expect((await getMigrationJobDetails('job')).conversionNotes).toEqual([...notes, ordinary]);
  } finally {
    fixture.reports.delete('conversion');
  }
});

describe('preparation failure details', () => {
  const raw = "EACCES: permission denied, open '/tmp/amp-prepare-a21/source.csv'";

  it.each(['conversion_failed', 'no_importable_records'])('keeps %s exception details out of the spreadsheet response', async failure_code => {
    const diagnostic = { code: 'AMP_NOT_SQLITE', message: raw, file: '/tmp/amp-prepare-a21/source.csv' };
    fixture.jobFailure = {
      source_type: 'generic', state: 'failed', failure_code, error: raw, failure_diagnostics: JSON.stringify([diagnostic]),
    };
    fixture.reports.set('inspection', { diagnostics: [diagnostic] });
    fixture.reports.set('conversion', { diagnostics: [{ code: 'CSV_MISSING_REQUIRED', message: 'Missing email', params: { columns: 'email' } }] });
    try {
      const details = await getMigrationJobDetails('job');
      expect(details).toMatchObject({ failureCode: failure_code, error: null, failureDiagnostics: [] });
      expect(details.conversionNotes).toMatchObject([{ code: 'CSV_MISSING_REQUIRED', params: { columns: 'email' } }]);
      expect(JSON.stringify(details)).not.toContain('/tmp/amp-prepare');
      expect(await getMigrationInspectionDiagnostics('job')).toEqual([]);
    } finally {
      fixture.jobFailure = {};
      fixture.reports.delete('inspection');
      fixture.reports.delete('conversion');
    }
  });

  it('retains the spreadsheet row and widths without returning the parser message', async () => {
    fixture.jobFailure = {
      source_type: 'generic', state: 'failed', failure_code: 'csv_column_count', error: raw,
      failure_diagnostics: [{ code: 'csv_column_count', message: raw, file: '/tmp/amp-prepare-a21/source.csv', row: 7, found: 3, expected: 5 }],
    };
    try {
      const details = await getMigrationJobDetails('job');
      expect(details.failureDiagnostics).toEqual([{ code: 'csv_column_count', message: '', row: 7, found: 3, expected: 5 }]);
      expect(JSON.stringify(details)).not.toContain('/tmp/amp-prepare');
    } finally {
      fixture.jobFailure = {};
    }
  });

  it.each([
    { source_type: 'connectwise-psa-csv', failure_code: 'conversion_failed' },
    { source_type: 'generic', failure_code: null },
  ])('keeps existing detail for failures outside generic spreadsheet preparation', async job => {
    fixture.jobFailure = { ...job, state: 'failed', error: raw };
    try {
      expect((await getMigrationJobDetails('job')).error).toBe(raw);
    } finally {
      fixture.jobFailure = {};
    }
  });
});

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

  it('keeps the package of a whole tenant from a client-portal user', async () => {
    const { source, user } = fixture;
    const status = async () => (await GET(new Request('https://example.org/report?format=csv'), { params: Promise.resolve({ jobId: 'job' }) })).status;
    fixture.source = { source_system: 'alga-psa', source_type: 'amp', entity_type: WHOLE_TENANT_ENTITY } as typeof source;
    try {
      expect(await status()).toBe(200);
      fixture.user = { ...user, user_type: 'client' };
      expect(await status()).toBe(404);
    } finally { Object.assign(fixture, { source, user }); }
  });

  it('writes exclusions in the reader\'s language in both CSVs', async () => {
    const settings = JSON.parse(readFileSync(new URL('../../../../public/locales/fr/msp/settings.json', import.meta.url), 'utf8'));
    const i18n = createInstance();
    await i18n.init({ lng: 'fr', resources: { fr: { translation: settings } }, interpolation: { escapeValue: false } });
    await fixture.translate.withImplementation((key, options) => i18n.t(key, options), async () => {
      const response = await GET(new Request('https://example.org/report?format=csv'), { params: Promise.resolve({ jobId: 'job' }) });
      for (const csv of [await getMigrationReportCsv('job', 'preflight'), await response.text()]) {
        expect(csv).toContain(settings.importExport.migration.pull.feedState.excluded);
        expect(csv).not.toContain('Excluded by operator');
      }
    });
  });
});
