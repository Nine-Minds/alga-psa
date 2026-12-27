import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  permission: vi.fn(async () => true),
  run: vi.fn(),
  hold: vi.fn(async () => false),
  transaction: vi.fn(),
  upload: vi.fn(),
  insert: vi.fn(),
  stage: vi.fn(),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: async () => ({ tenant: 'tenant-1', user_id: 'user-1' }),
}));
vi.mock('@alga-psa/auth', () => ({ hasPermission: mocks.permission }));
vi.mock('@alga-psa/db', () => ({
  runWithTenant: async (_tenant: string, fn: () => unknown) => fn(),
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: () => ({ table: () => ({ insert: mocks.insert }) }),
}));
vi.mock('@alga-psa/inventory/lib/tenantCurrency', () => ({ resolveConfiguredTenantCurrency: async () => 'EUR' }));
vi.mock('@alga-psa/jobs/lib/migrations/tenantHold', () => ({ isHeldForTenantImport: mocks.hold, unlessHeld: mocks.transaction }));
vi.mock('@alga-psa/storage/StorageService', () => ({ StorageService: { uploadStream: mocks.upload } }));
vi.mock('@alga-psa/storage/config/storage', () => ({ validateSystemArtifact: vi.fn() }));
vi.mock('@/lib/migrations/MigrationStager', () => ({ MigrationStager: class { stage = mocks.stage; } }));
vi.mock('@/lib/migrations/migrationJobCreation', () => ({ requireColumnMapping: () => null }));
vi.mock('@alga-psa/jobs/lib/migrations/conversionWorker', async (original) => ({
  ...await original<typeof import('@alga-psa/jobs/lib/migrations/conversionWorker')>(),
  runConversionTask: mocks.run,
}));

import { ConversionWorkerError } from '@alga-psa/jobs/lib/migrations/conversionWorker';
import { POST } from '@/app/api/migrations/spreadsheet/route';

async function convertOnDisk(task: Omit<Parameters<typeof import('@alga-psa/migration-connectors/csv').convertSpreadsheetUpload>[0], 'path'> & { inputPath: string }) {
  const { convertSpreadsheetUpload } = await import('@alga-psa/migration-connectors/csv');
  const result = await convertSpreadsheetUpload({ ...task, path: task.inputPath });
  return { validation: result.validation, conversionDiagnostics: result.diagnostics, conversionDiagnosticCount: result.diagnosticCount };
}

const upload = (bytes = Buffer.from('Name,Email\nTest,t@example.com\n')) => POST(new Request(
  'http://localhost/api/migrations/spreadsheet',
  { method: 'POST', headers: {
    'x-amp-file-name': 'customers.csv', 'x-amp-file-size': String(bytes.length), 'x-amp-entity-type': 'contacts',
  }, body: Uint8Array.from(bytes) },
));
const leftovers = async () => (await readdir(tmpdir())).filter((name) => name.startsWith('amp-spreadsheet-')).sort();

describe('spreadsheet upload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.permission.mockResolvedValue(true);
  });

  it('requires import/export management permission', async () => {
    mocks.permission.mockResolvedValue(false);
    expect((await upload()).status).toBe(403);
    expect(mocks.permission).toHaveBeenCalledWith(expect.anything(), 'import_export', 'manage');
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it.each([
    ['ROW_WIDTH', { row: 14, expected: 5, actual: 6 }, { row: 14, expected: 5, actual: 6 }],
    ['MALFORMED_QUOTES', { row: 2, path: '/tmp/secret', found: 99 }, { row: 2 }],
    ['MALFORMED_QUOTES', { row: '2.5' }, {}],
    ['NO_HEADER', {}, {}],
    ['UNDETECTABLE_DELIMITER', {}, {}],
    ['UNREADABLE_WORKBOOK', {}, {}],
    ['NO_WORKSHEET', {}, {}],
  ])('reports %s without a job or stored file', async (code, params, expectedParams) => {
    const before = await leftovers();
    mocks.run.mockRejectedValueOnce(new ConversionWorkerError('conversion_failed', '/tmp/private engine message', [], 0, { code, params }));
    const response = await upload();
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: `AMP_SPREADSHEET_${code}`, params: expectedParams });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.upload).not.toHaveBeenCalled();
    expect(await leftovers()).toEqual(before);
  });

  it('returns at most five distinct skip reasons', async () => {
    const reasons = ['Email is missing', 'Name is missing', 'Reason 3', 'Reason 4', 'Reason 5', 'Reason 6'];
    mocks.run.mockResolvedValueOnce({
      validation: { valid: true, rowCounts: {}, diagnostics: [] },
      conversionDiagnostics: [
        { severity: 'info', code: 'CSV_ENCODING_ASSUMED', message: 'Encoding was assumed' },
        ...[reasons[0], ...reasons].map((message, index) => ({
          code: 'CSV_MISSING_REQUIRED', severity: 'warning', sourceRow: index + 2,
          message: `Spreadsheet row ${index + 2}: ${message}`,
        })),
      ],
    });
    const response = await upload();
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('AMP_PACKAGE_NO_IMPORTABLE_RECORDS');
    expect(body.diagnostics.map(({ message }: { message: string }) => message)).toEqual(reasons.slice(0, 5));
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it('explains missing fields when the real converter skips all the contacts', async () => {
    mocks.run.mockImplementationOnce(convertOnDisk);
    const response = await upload(Buffer.from('First Name,Last Name,Email\nBär,Böhm,\nMüller,Groß,\n'));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'AMP_PACKAGE_NO_IMPORTABLE_RECORDS',
      diagnostics: [expect.objectContaining({ code: 'CSV_MISSING_REQUIRED', params: expect.objectContaining({ columns: 'email' }) })],
    });
    expect(mocks.upload).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('retains the no-recognized-headers classification', async () => {
    mocks.run.mockRejectedValueOnce(new ConversionWorkerError('spreadsheet_unrecognized', '/tmp/private'));
    expect(await (await upload()).json()).toEqual({ error: 'AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS' });
  });

  it('logs unexpected errors without returning the original message', async () => {
    const error = new Error('engine cannot open /tmp/private/spreadsheet.csv');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.run.mockRejectedValueOnce(error);
    try {
      const response = await upload();
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'AMP_SPREADSHEET_FAILED' });
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/\/api\/migrations\/spreadsheet.*tenant-1/), error);
      expect(mocks.upload).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('keeps low-level validator diagnostics for a broken generated package in the log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const diagnostics = [{ code: 'AMP_NOT_SQLITE', message: 'SQLite could not read /tmp/private/data.sqlite' }];
    mocks.run.mockResolvedValueOnce({ validation: { valid: false, rowCounts: {}, diagnostics } });
    try {
      expect(await (await upload()).json()).toEqual({ error: 'AMP_SPREADSHEET_FAILED' });
      expect(log).toHaveBeenCalledWith(expect.stringContaining('tenant-1'), expect.objectContaining({ cause: diagnostics }));
      expect(mocks.upload).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    [Buffer.from('First Name;Last Name;Email\nBär Böhm;Müller Groß;a@example.com\n', 'latin1'), true],
    [Buffer.from('\uFEFFFirst Name;Last Name;Email\nBär Böhm;Müller Groß;a@example.com\n', 'utf16le'), false],
  ])('passes decoded characters and encoding diagnostics through successful staging', async (bytes, assumed) => {
    const { AmpSqliteReader } = await import('@alga-psa/migration-sdk');
    mocks.run.mockImplementationOnce(convertOnDisk);
    mocks.upload.mockImplementationOnce(async (_tenant, stream) => {
      for await (const _chunk of stream) { /* consume the artifact as storage would */ }
      return { file_id: 'file-1' };
    });
    mocks.transaction.mockImplementationOnce(async (_knex, _tenant, write) => write({}));
    mocks.insert.mockImplementation((row) => row.state === 'inspecting'
      ? { returning: async () => [{ migration_job_id: 'job-1' }] }
      : Promise.resolve());
    mocks.stage.mockImplementationOnce(async (_job, path, validation) => {
      const reader = new AmpSqliteReader(path);
      try {
        expect([...reader.rows('contacts')]).toMatchObject([{ first_name: 'Bär Böhm', last_name: 'Müller Groß' }]);
      } finally {
        reader.close();
      }
      return { rejected: false, validation };
    });
    const response = await upload(bytes);
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body).toMatchObject({ migrationJobId: 'job-1', state: 'needs_configuration' });
    expect(body.conversionDiagnostics.some(({ code }: { code: string }) => code === 'CSV_ENCODING_ASSUMED')).toBe(assumed);
  });
});
