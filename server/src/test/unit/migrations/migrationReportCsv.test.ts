import { describe, expect, it, vi } from 'vitest';
import { MigrationReportService } from '@/lib/migrations/MigrationReportService';
import { getMigrationJobDetails, getMigrationReportCsv } from '@/lib/migrations/migrationActions';
import { readFileSync } from 'node:fs';
import { createInstance } from 'i18next';
import { GET } from '@/app/api/migrations/[jobId]/report/route';

const fixture = vi.hoisted(() => ({
  hasPermission: vi.fn(async (_user: unknown, _resource: string, _action: string) => true),
  validationErrors: [] as unknown,
  jobFields: {} as Record<string, unknown>,
  sourceFiles: [
    { file_id: 'tickets', original_name: 'service_tickets.csv.part0001', file_size: 300 },
    { file_id: 'rates', original_name: 'products.csv.part0001', file_size: 120 },
  ],
  prices: vi.fn(async () => [{ payload: { item_kind: 'product', sku: 'A1', name: 'Cable', rate_minor: 1250, currency: 'USD' } }]),
  reports: new Map<string, unknown>(),
  issues: [] as { severity: string; code: string; message: string; recordCount: number }[],
  translate: vi.fn((key: string, options: { defaultValue: string }) => options.defaultValue),
}));

vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: vi.fn() }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({ getJobRunner: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: async () => ({ tenant: 'tenant-1', user_id: 'user-1' }),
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
      distinct: async () => fixture.issues.some(issue => issue.code === 'CATALOG_PRICES_DEFERRED')
        ? [{ entity_type: 'catalog_prices' }] : [],
      select: async (column: string) => name === 'external_files' ? fixture.sourceFiles : column === 'payload' ? fixture.prices() : [{ entity_type: 'tickets', package_record_id: 't1', source_record_id: '42',
        validation_state: 'valid', validation_errors: fixture.validationErrors }],
      async first() {
        if (name !== 'migration_reports') return {
          migration_job_id: 'job', price_book_id: null, source_system: 'connectwise-psa',
          created_at: 0, updated_at: 0, source_origin: 'pull', source_type: 'connectwise-psa-csv',
          source_file_ids: fixture.sourceFiles.map(file => file.file_id),
          ...fixture.jobFields,
        };
        return { summary: fixture.reports.get(this.reportType) ?? { issues: fixture.issues, excludedRecordTypes: [
          { type: 'assets', atSource: 12 }, { type: 'contracts', atSource: null }, { type: 'products', atSource: 0 },
        ] } };
      },
    }),
  }),
}));

const jsonReport = async () => (await GET(new Request('https://example.org/report'), {
  params: Promise.resolve({ jobId: 'job' }),
})).json();

it.each(['uploaded', 'rejected'])('protects unclassified AMP file IDs on %s reports', async state => {
  fixture.jobFields = {
    state, source_origin: 'upload', source_type: 'amp', source_system: null,
    source_file_id: 'package-file', source_file_ids: ['package-file'],
  };
  try {
    for (const denied of ['billing:read', 'import_export:manage']) {
      await fixture.hasPermission.withImplementation(async (_, resource, action) => `${resource}:${action}` !== denied, async () => {
        expect(JSON.stringify(await jsonReport())).not.toContain('package-file');
      });
    }
    expect((await jsonReport()).job).toMatchObject(fixture.jobFields);
  } finally {
    fixture.jobFields = {};
  }
});

it('removes legacy parser excerpts from both detail and JSON reports', async () => {
  fixture.jobFields = {
    source_type: 'mspmanager-odata', source_system: null, state: 'failed', failure_code: 'conversion_failed',
    error: 'MSP Manager feed /private/input/ServiceItemRates.json is not valid JSON: Unexpected token $ in "Rate": $142.56',
  };
  try {
    await fixture.hasPermission.withImplementation(async (_, resource) => resource !== 'billing', async () => {
      for (const result of [await getMigrationJobDetails('job'), (await jsonReport()).job]) {
        expect(JSON.stringify(result)).not.toContain('142.56');
        expect(JSON.parse(result.error)).toEqual({
          code: 'MSP_MANAGER_INVALID_JSON', context: { feed: 'ServiceItemRates.json' },
        });
      }
    });
  } finally {
    fixture.jobFields = {};
  }
});

it('filters the pull download links with the same grants as the CSV', async () => {
  const ids = async () => (await getMigrationJobDetails('job')).sourceFiles.map(file => file.fileId);
  for (const denied of ['billing:read', 'import_export:manage']) {
    await fixture.hasPermission.withImplementation(async (_, resource, action) => `${resource}:${action}` !== denied, async () => {
      expect(await ids()).toEqual(['tickets']);
    });
  }
  expect(await ids()).toEqual(['tickets', 'rates']);
});

it('protects stored monetary values with the download grants while retaining warning locations', async () => {
  const codes = ['CSV_MONEY_DROPPED', 'CSV_MISSING_CURRENCY', 'CSV_INVALID_MONEY'];
  const params = { feed: 'ServiceItemRates', column: 'Rate' };
  const notes = codes.map(code => ({ code, message: 'Rate "521.37" was dropped', sourceRow: 2, params }));
  const ordinary = { code: 'CSV_EMPTY_ROW', message: 'Empty row' };
  fixture.reports.set('conversion', { diagnostics: [...notes, ordinary] });
  try {
    for (const denied of ['billing:read', 'import_export:manage']) {
      await fixture.hasPermission.withImplementation(async (_, resource, action) => `${resource}:${action}` !== denied, async () => {
        const details = await getMigrationJobDetails('job');
        expect(JSON.stringify(details)).not.toContain('521.37');
        expect(details.conversionNotes).toMatchObject([...codes.map(code => ({ code, sourceRow: 2, params })), ordinary]);
      });
    }
    expect((await getMigrationJobDetails('job')).conversionNotes).toEqual([...notes, ordinary]);
  } finally {
    fixture.reports.delete('conversion');
  }
});

it('translates outcome warnings and legacy errors in the download while preserving unknown prose', async () => {
  const settings = JSON.parse(readFileSync(new URL('../../../../public/locales/fr/msp/settings.json', import.meta.url), 'utf8'));
  const i18n = createInstance();
  await i18n.init({ lng: 'fr', resources: { fr: { translation: settings } }, interpolation: { escapeValue: false } });
  const records = vi.spyOn(MigrationReportService.prototype, 'getOutcomeRecords').mockResolvedValue([{
    stagedRecordId: 'row', entityType: 'time_entries', packageRecordId: 'work', sourceRecordId: '42',
    attempt: 1, action: 'failed', targetEntityType: null, targetEntityId: null, claimedBy: null,
    errors: ['Time entry ticket has not been applied.', 'AMP_PERMISSION_DENIED:billing:create', 'Custom error'],
    warnings: ['TIME_ENTRY_TECHNICIAN_UNMAPPED', 'CATALOG_PRICES_DEFERRED'], createdAt: '2026-12-01T00:00:00Z',
  }]);
  try {
    await fixture.translate.withImplementation((key, options) => i18n.t(key, options), async () => {
      const csv = await getMigrationReportCsv('job', 'outcome');
      const messages = settings.importExport.migration.messages;
      expect(csv).toContain(messages.TIME_ENTRY_TICKET_NOT_APPLIED);
      expect(csv).toContain(messages.AMP_PERMISSION_DENIED.replace('{{permission}}', 'billing:create'));
      expect(csv).toContain('Custom error');
      expect(csv).toContain(`${messages.TIME_ENTRY_TECHNICIAN_UNMAPPED}; ${messages.CATALOG_PRICES_DEFERRED}`);
    });
  } finally {
    records.mockRestore();
  }
});

describe('preflight CSV', () => {
  it('checks both permissions before reading deferred PSA rates without a price book', async () => {
    fixture.issues = [{ severity: 'warning', code: 'CATALOG_PRICES_DEFERRED', message: '', recordCount: 1 }];
    try {
      for (const denied of ['billing:read', 'import_export:manage']) {
        fixture.hasPermission.mockImplementation(async (_, resource, action) => `${resource}:${action}` !== denied);
        await expect(getMigrationReportCsv('job', 'prices')).rejects.toThrow(denied);
        expect(fixture.prices).not.toHaveBeenCalled();
        await expect(getMigrationReportCsv('job', 'preflight')).resolves.toContain('CATALOG_PRICES_DEFERRED');
      }
      fixture.hasPermission.mockResolvedValue(true);
      await expect(getMigrationReportCsv('job', 'prices')).resolves.toContain('product,A1,Cable,12.50,USD');
    } finally {
      fixture.hasPermission.mockReset();
      fixture.issues = [];
    }
  });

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
    fixture.issues.push({ severity: 'blocking', code: 'CONFIG_PRODUCT_SERVICE_TYPE_REQUIRED', message: 'English planner fallback', recordCount: 2 });
    try {
      await fixture.translate.withImplementation((key, options) => i18n.t(key, options), async () => {
        const csv = await getMigrationReportCsv('job', 'preflight');
        for (const code of codes) expect(csv).toContain(settings.importExport.migration.diagnostics[code]);
        expect(csv).toContain(settings.importExport.migration.diagnostics.CONFIG_PRODUCT_SERVICE_TYPE_REQUIRED.replace('{{count}}', '2'));
        expect(csv).toContain(settings.importExport.migration.pull.feedState.excluded);
        expect(csv).not.toContain('English planner fallback');
      });
    } finally {
      fixture.issues = [];
    }
  });

  it.each([false, true])('localizes attachment metadata and preserves unrelated details (paged=%s)', async paged => {
    const settings = JSON.parse(readFileSync(new URL('../../../../public/locales/fr/msp/settings.json', import.meta.url), 'utf8'));
    const i18n = createInstance();
    await i18n.init({ lng: 'fr', resources: { fr: { translation: settings } }, interpolation: { escapeValue: false } });
    const params = { ticket: '42', name: 'A, B & C.txt', size: '0' };
    const exclusions = [
      JSON.stringify({ code: 'ATTACHMENT_UNREADABLE', params }),
      'Ticket 43 — report.txt (128 bytes). File contents unavailable.',
      'Custom export description',
    ].map((detail, id) => ({ package_record_id: id, reason: 'attachment_unreadable', detail }));
    fixture.issues = [{ severity: 'warning', code: 'ATTACHMENT_FILES_EXCLUDED', message: '', recordCount: 3 }];
    fixture.reports.set('inspection', paged ? { exclusionPages: 2 } : { exclusions });
    fixture.reports.set('inspection:exclusions:0', JSON.stringify({ exclusions: exclusions.slice(0, 1) }));
    fixture.reports.set('inspection:exclusions:1', { exclusions: exclusions.slice(1) });
    try {
      await fixture.translate.withImplementation((key, options) => i18n.t(key, options), async () => {
        expect((await getMigrationReportCsv('job', 'exclusions')).split('\n')).toEqual([
          'package_record_id,entity_package_record_id,reason,detail',
          '0,,attachment_unreadable,"Ticket 42 — A, B & C.txt (0 octets). Contenu du fichier indisponible."',
          '1,,attachment_unreadable,Ticket 43 — report.txt (128 octets). Contenu du fichier indisponible.',
          '2,,attachment_unreadable,Custom export description',
        ]);
      });
    } finally {
      fixture.issues = [];
      fixture.reports.clear();
    }
  });

  it.each([false, true])('translates structured record errors alongside exclusions (serialized=%s)', async serialized => {
    const settings = JSON.parse(readFileSync(new URL('../../../../public/locales/fr/msp/settings.json', import.meta.url), 'utf8'));
    const i18n = createInstance();
    await i18n.init({ lng: 'fr', resources: { fr: { translation: settings } }, interpolation: { escapeValue: false } });
    const codes = ['CONTRACT_OWNER_UNAVAILABLE', 'TIME_ENTRY_TICKET_UNAVAILABLE'];
    const errors = [...codes.map(code => ({ code, message: 'English planner fallback' })),
      { code: 'CUSTOM', message: 'Custom message', field: 'custom_field' }];
    fixture.validationErrors = serialized ? JSON.stringify(errors) : errors;
    try {
      await fixture.translate.withImplementation((key, options) => i18n.t(key, options), async () => {
        const response = await GET(new Request('https://example.org/report?format=csv'), { params: Promise.resolve({ jobId: 'job' }) });
        const csv = await response.text();
        for (const code of codes) expect(csv).toContain(settings.importExport.migration.diagnostics[code]);
        expect(csv).toContain(settings.importExport.migration.pull.feedState.excluded);
        expect(csv).toContain('Custom message');
        expect(csv).toContain('custom_field');
        expect(csv).not.toContain('English planner fallback');
      });
    } finally {
      fixture.validationErrors = [];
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
