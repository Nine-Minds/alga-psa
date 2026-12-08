import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

const hoisted = vi.hoisted(() => ({
  insert: vi.fn(),
  staged: vi.fn(),
  insertReturning: vi.fn(async () => [{ migration_job_id: 'job-1' }]),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    getAppSecret: vi.fn(async () => null),
  })),
}));

// Wraps the real converter so the route still stages, while recording the
// namespace each conversion was given.
vi.mock('@alga-psa/migration-connectors/csv', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/migration-connectors/csv')>();
  return { ...actual, convertSpreadsheets: vi.fn(actual.convertSpreadsheets) };
});

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => unknown) => fn()),
  tenantDb: vi.fn(() => ({
    table: vi.fn(() => ({ insert: hoisted.insert })),
  })),
}));

// The route resolves the tenant's configured currency (never hardcodes USD);
// the knex mock is `{}`, so supply a configured currency here.
vi.mock('@alga-psa/inventory/lib/tenantCurrency', () => ({
  resolveConfiguredTenantCurrency: vi.fn(async () => 'USD'),
}));

vi.mock('@alga-psa/storage/StorageProviderFactory', () => ({
  StorageProviderFactory: {
    createProvider: vi.fn(async () => ({
      upload: vi.fn(
        async (
          stream: AsyncIterable<Uint8Array>,
          storagePath: string,
          options: { mime_type?: string }
        ) => {
          let size = 0;
          for await (const chunk of stream) {
            size += chunk.length;
          }
          return { path: storagePath, size, mime_type: options?.mime_type };
        }
      ),
    })),
  },
  generateStoragePath: vi.fn(() => 'tenant-1/files/package.amp'),
}));

vi.mock('@alga-psa/storage/models/storage', () => ({
  FileStoreModel: {
    create: vi.fn(async () => ({ file_id: 'file-1' })),
    findById: vi.fn(),
    softDelete: vi.fn(),
    updateMetadata: vi.fn(),
  },
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn(), publishEvent: vi.fn(async () => undefined), publishNonCatalogWorkflowEvent: vi.fn(async () => undefined), publishStoredWorkflowEvent: vi.fn(async () => undefined), publishBuiltWorkflowPayload: vi.fn(async () => undefined), publishNonCatalogEventByName: vi.fn(async () => undefined), publishUnregisteredEventType: vi.fn(async () => undefined) }));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: vi.fn(async () => ({ tenant: 'tenant-1', user_id: 'user-1' })),
}));

vi.mock('@alga-psa/auth', () => ({ hasPermission: vi.fn(async () => true) }));

vi.mock('@/lib/migrations/MigrationStager', () => ({
  MigrationStager: class {
    static hasImportableRecords = vi.fn(() => true);
    async stage(_id: string, path: string) {
      if (hoisted.staged.getMockImplementation()) await hoisted.staged(path);
      return { rejected: false, validation: { diagnostics: [], rowCounts: { contacts: 1 } } };
    }
  },
}));

import { clearCachedStorageConfig } from '@alga-psa/storage/config/storage';
import { FileStoreModel } from '@alga-psa/storage/models/storage';
import { convertSpreadsheets } from '@alga-psa/migration-connectors/csv';
import { MigrationStager } from '@/lib/migrations/MigrationStager';
import { spreadsheetImportNamespace } from '@/lib/migrations/spreadsheetNamespace';

const RESTRICTIVE_ALLOWLIST =
  'image/*,application/pdf,text/plain,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,video/*';

function spreadsheetRequest(csv: string, entityType = 'contacts', fileName = 'contacts.csv'): Request {
  return new Request('http://localhost/api/migrations/spreadsheet', {
    method: 'POST',
    headers: {
      'x-amp-file-name': encodeURIComponent(fileName),
      'x-amp-entity-type': entityType,
      'x-amp-file-size': String(Buffer.byteLength(csv)),
    },
    body: csv,
  });
}

function uploadRequest(body: string, fileName = 'package.amp', contentType = 'text/csv'): Request {
  return new Request('http://localhost/api/migrations/upload', {
    method: 'POST',
    headers: {
      'content-type': contentType,
      'x-amp-file-name': encodeURIComponent(fileName),
      'x-amp-file-size': String(Buffer.byteLength(body)),
    },
    body,
  });
}

describe('migration upload routes', () => {
  beforeEach(() => {
    process.env.STORAGE_LOCAL_ALLOWED_MIME_TYPES = RESTRICTIVE_ALLOWLIST;
    process.env.STORAGE_DEFAULT_PROVIDER = 'local';
    delete process.env.STORAGE_LOCAL_MAX_FILE_SIZE;
    clearCachedStorageConfig();
    hoisted.staged.mockReset();
    hoisted.insert.mockReset();
    hoisted.insert.mockReturnValue({ returning: hoisted.insertReturning });
    hoisted.insertReturning.mockReset();
    hoisted.insertReturning.mockResolvedValue([{ migration_job_id: 'job-1' }]);
    vi.mocked(FileStoreModel.create).mockClear();
    vi.mocked(convertSpreadsheets).mockClear();
    const stager = MigrationStager as unknown as { hasImportableRecords: ReturnType<typeof vi.fn> };
    stager.hasImportableRecords.mockReset();
    stager.hasImportableRecords.mockReturnValue(true);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stages a contacts CSV under the restrictive hosted allowlist without a storage rejection', async () => {
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    const response = await POST(
      spreadsheetRequest('Name,Email,Client\nJane Doe,jane@example.com,Acme Managed Networks\n')
    );
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.state).toBe('needs_configuration');
    expect(JSON.stringify(body)).not.toContain('File type not allowed');
    expect(hoisted.insert).toHaveBeenCalledTimes(1);
  });

  it('namespaces a spreadsheet conversion by the uploaded file bytes, not the tenant alone', async () => {
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    const csv = 'Name,Email\nJane Doe,jane@example.com\n';
    const response = await POST(spreadsheetRequest(csv));
    expect(response.status).toBe(201);

    const expected = spreadsheetImportNamespace(
      'tenant-1',
      createHash('sha256').update(csv).digest('hex')
    );
    expect(vi.mocked(convertSpreadsheets)).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: expected }),
      expect.anything()
    );

    const otherCsv = 'Name,Email\nJohn Roe,john@example.com\n';
    await POST(spreadsheetRequest(otherCsv));
    const otherNamespace = spreadsheetImportNamespace(
      'tenant-1',
      createHash('sha256').update(otherCsv).digest('hex')
    );
    expect(otherNamespace).not.toBe(expected);
    const namespaces = vi
      .mocked(convertSpreadsheets)
      .mock.calls.map((call) => (call[0] as { namespace: string }).namespace);
    expect(namespaces).toContain(expected);
    expect(namespaces).toContain(otherNamespace);
  });

  it('keeps a namespace stable for identical source bytes and distinct across tenants', () => {
    const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
    expect(spreadsheetImportNamespace('tenant-1', sha('a'))).toBe(
      spreadsheetImportNamespace('tenant-1', sha('a'))
    );
    expect(spreadsheetImportNamespace('tenant-1', sha('a'))).not.toBe(
      spreadsheetImportNamespace('tenant-1', sha('b'))
    );
    expect(spreadsheetImportNamespace('tenant-2', sha('a'))).not.toBe(
      spreadsheetImportNamespace('tenant-1', sha('a'))
    );
  });

  it('returns conversion diagnostics naming unmapped headers on a successful stage', async () => {
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    const response = await POST(
      spreadsheetRequest('Name,Email,Favorite Color\nJane Doe,jane@example.com,Blue\n')
    );
    const body = await response.json();

    expect(response.status).toBe(201);
    const unmapped = (body.conversionDiagnostics as Array<{ code: string; message: string }>).find(
      (diagnostic) => diagnostic.code === 'CSV_UNMAPPED_COLUMN'
    );
    expect(unmapped?.message).toContain('Favorite Color');
  });

  it('rejects a sheet with no recognized headers and creates no migration job rows', async () => {
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    const response = await POST(spreadsheetRequest('Unrelated,Columns\na,b\n'));
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toBe('AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS');
    expect(hoisted.insert).not.toHaveBeenCalled();
  });

  it('stores the upload package with the fixed AMP MIME type, ignoring the request content-type', async () => {
    const { POST } = await import('@/app/api/migrations/upload/route');
    const response = await POST(uploadRequest('not-a-real-package', 'package.amp', 'text/csv'));
    expect(response.status).toBe(201);

    expect(vi.mocked(FileStoreModel.create)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ mime_type: 'application/vnd.alga.amp+zip' })
    );
  });

  it('maps an unexpected throw to the generic code without leaking the original message and logs it', async () => {
    const stager = MigrationStager as unknown as { hasImportableRecords: ReturnType<typeof vi.fn> };
    stager.hasImportableRecords.mockImplementation(() => {
      throw new Error('storage-exploded-9f3a');
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    const response = await POST(spreadsheetRequest('Name,Email\nJane Doe,jane@example.com\n'));
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toBe('AMP_SPREADSHEET_FAILED');
    expect(JSON.stringify(body)).not.toContain('storage-exploded-9f3a');
    expect(errorSpy).toHaveBeenCalled();
  });

  it('maps a storage-layer rejection to the distinct storage code', async () => {
    process.env.STORAGE_LOCAL_MAX_FILE_SIZE = '10';
    clearCachedStorageConfig();

    const { POST } = await import('@/app/api/migrations/upload/route');
    const response = await POST(uploadRequest('not-a-real-package'));
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toBe('AMP_STORAGE_REJECTED');
    expect(JSON.stringify(body)).not.toContain('File size exceeds limit');
  });
});

/** Synthetic public fixtures only; exercise the browser's multi-file wire format
 * through the real connector and inspect the package handed to staging. */
async function nativeFeedRequest(options: { omit?: string; duplicate?: boolean; unknown?: boolean; reverse?: boolean; crlf?: boolean; corrected?: boolean; account?: string } = {}) {
  const { readFile } = await import('node:fs/promises');
  const { resolve } = await import('node:path');
  const { MSP_MANAGER_FEEDS } = await import('@/lib/migrations/mspManagerUpload');
  const files: Array<{ name: string; data: string }> = [];
  for (const feed of MSP_MANAGER_FEEDS) {
    if (options.omit === feed) continue;
    const json = JSON.parse(await readFile(resolve('../packages/migration-connectors/fixtures/mspmanager', `${feed}.json`), 'utf8'));
    const rows = Array.isArray(json) ? json : json.value;
    const headers = [...new Set<string>(rows.flatMap((row: Record<string, unknown>) => Object.keys(row)))];
    const cell = (value: unknown) => `"${String(value ?? '').replaceAll('"', '""')}"`;
    files.push({ name: `${feed}.csv`, data: [headers.map(cell).join(','), ...rows.map((row: Record<string, unknown>) => headers.map((header) => cell(row[header])).join(','))].join('\n') });
  }
  if (options.duplicate) files.push({ ...files[0], name: 'customers.JSON' });
  if (options.unknown) files.push({ name: 'Tickets.csv', data: 'wrong' });
  if (options.reverse) files.reverse();
  for (const file of files) {
    if (options.crlf) file.data = file.data.replaceAll('\n', '\r\n');
    if (options.corrected && file.name === 'Users.csv') file.data = file.data.replaceAll('Alex', 'Avery');
  }
  const body = files.map((file) => file.data).join('');
  return new Request('http://localhost:3105/api/migrations/spreadsheet', { method: 'POST', headers: {
    ...(options.account === undefined ? {} : { 'x-amp-source-account': options.account }),
    'x-amp-source': 'mspmanager-odata', 'x-amp-file-size': String(Buffer.byteLength(body)),
    'x-amp-feed-files': JSON.stringify(files.map((file) => ({ name: file.name, size: Buffer.byteLength(file.data) }))),
  }, body });
}

describe('MSP Manager browser conversion', () => {
  beforeEach(() => {
    hoisted.insert.mockReturnValue({ returning: hoisted.insertReturning });
    hoisted.insertReturning.mockResolvedValue([{ migration_job_id: 'job-1' }]);
    hoisted.insert.mockClear();
    hoisted.staged.mockReset();
    process.env.STORAGE_DEFAULT_PROVIDER = 'local';
    delete process.env.STORAGE_LOCAL_MAX_FILE_SIZE;
    clearCachedStorageConfig();
    (MigrationStager as unknown as { hasImportableRecords: ReturnType<typeof vi.fn> }).hasImportableRecords.mockReturnValue(true);
  });
  it('converts native CSV feeds together, preserving references, history, numbers and visibility; reordering is idempotent', async () => {
    const { AmpSqliteReader } = await import('@alga-psa/migration-sdk');
    const packages: Record<string, any[]>[] = [];
    hoisted.staged.mockImplementation(async (path: string) => {
      const reader = new AmpSqliteReader(path);
      try { packages.push(Object.fromEntries(['organizations', 'locations', 'contacts', 'assets', 'tickets', 'ticket_comments', 'people'].map((table) => [table, reader.allRows(table as never)]))); }
      finally { reader.close(); }
    });
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    const result = await POST(await nativeFeedRequest());
    expect(result.status).toBe(201);
    expect((await result.json()).conversionDiagnostics.some((item: { code: string }) => item.code === 'CSV_MISSING_REQUIRED')).toBe(true);
    const data = packages[0];
    expect(Object.fromEntries(Object.entries(data).map(([key, rows]) => [key, rows.length]))).toEqual({ organizations: 2, locations: 2, contacts: 2, assets: 2, tickets: 2, ticket_comments: 5, people: 0 });
    expect(data.tickets.every((row) => data.organizations.some((org) => org.package_record_id === row.organization_package_record_id))).toBe(true);
    expect(data.ticket_comments.every((row) => data.tickets.some((ticket) => ticket.package_record_id === row.ticket_package_record_id))).toBe(true);
    expect(data.tickets.every((row) => row.created_at && row.source_ticket_number)).toBe(true);
    expect(data.tickets.find((row) => row.source_ticket_number === '10421')).toMatchObject({ created_at: '2026-03-02T15:14:00Z', closed_at: '2026-03-05T22:40:00Z' });
    expect(data.ticket_comments.find((row) => row.body.startsWith('Replaced the PSU'))).toMatchObject({ created_at: '2026-03-04T16:05:00Z', author_name: 'Alex Burke', author_package_record_id: null, is_internal: 1 });
    expect(data.ticket_comments.every((row) => row.created_at && (row.author_name || row.author_package_record_id))).toBe(true);
    expect(new Set(data.ticket_comments.map((row) => row.is_internal))).toEqual(new Set([0, 1]));
    expect((await POST(await nativeFeedRequest({ reverse: true }))).status).toBe(201);
    expect(packages[1]).toEqual(data);
  });
  it('keeps ledger identities across changed line endings and corrected users, but isolates source accounts', async () => {
    const { AmpSqliteReader } = await import('@alga-psa/migration-sdk');
    const packages: Record<string, any[]>[] = [];
    hoisted.staged.mockImplementation(async (path: string) => {
      const reader = new AmpSqliteReader(path);
      try { packages.push(Object.fromEntries(['organizations', 'locations', 'contacts', 'assets', 'tickets', 'ticket_comments'].map(table => [table, reader.allRows(table as never)]))); }
      finally { reader.close(); }
    });
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    for (const options of [{}, { crlf: true }, { corrected: true }, { account: 'second-account' }]) {
      expect((await POST(await nativeFeedRequest(options))).status).toBe(201);
    }
    const identities = (data: Record<string, any[]>) => Object.fromEntries(Object.entries(data).map(([table, rows]) => [table, rows.map(row => [row.external_identifier_namespace, row.source_record_id])]));
    expect(identities(packages[1])).toEqual(identities(packages[0]));
    expect(identities(packages[2])).toEqual(identities(packages[0]));
    expect(packages[2].ticket_comments.some(row => row.author_name === 'Avery Burke')).toBe(true);
    expect(identities(packages[3])).not.toEqual(identities(packages[0]));
    expect(hoisted.insert.mock.calls[2][0].package_sha256).not.toBe(hoisted.insert.mock.calls[0][0].package_sha256);
  });
  it('validates and canonicalizes source-account identity independently of content', async () => {
    const { mspManagerImportNamespace } = await import('@/lib/migrations/mspManagerUpload');
    expect(mspManagerImportNamespace('tenant-1', ' Primary ')).toBe(mspManagerImportNamespace('tenant-1', 'primary'));
    expect(mspManagerImportNamespace('tenant-2')).not.toBe(mspManagerImportNamespace('tenant-1'));
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    expect((await POST(await nativeFeedRequest({ account: '../bad' }))).status).toBe(400);
    expect(hoisted.insert).not.toHaveBeenCalled();
  });
  it.each([
    [{ omit: 'Users' }, 'AMP_MSP_FEED_MISSING', 'Users'],
    [{ duplicate: true }, 'AMP_MSP_FEED_DUPLICATE', 'Customers'],
    [{ unknown: true }, 'AMP_MSP_FEED_UNKNOWN', 'Tickets.csv'],
  ])('rejects invalid feed sets before creating a job: %j', async (options, code, file) => {
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    const response = await POST(await nativeFeedRequest(options as never));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: code, files: [file] });
    expect(hoisted.insert).not.toHaveBeenCalled();
  });
});

describe('MSP Manager upload boundaries', () => {
  afterEach(() => vi.restoreAllMocks());
  it('checks permission before reading or converting the feed set', async () => {
    const { hasPermission } = await import('@alga-psa/auth');
    vi.mocked(hasPermission).mockResolvedValueOnce(false);
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    const response = await POST(await nativeFeedRequest());
    expect(response.status).toBe(403);
  });
  it('rejects a truncated body', async () => {
    const { receiveMspManagerFiles } = await import('@/lib/migrations/mspManagerUpload');
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const directory = await mkdtemp(join(tmpdir(), 'msp-upload-mc5-'));
    try {
      const body = new Blob(['small']).stream();
      await expect(receiveMspManagerFiles(body, [{ name: 'Customers.csv', size: 6 }], directory)).rejects.toMatchObject({ code: 'AMP_UPLOAD_SIZE_MISMATCH' });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it('streams arbitrary chunk boundaries and refuses surplus bytes', async () => {
    const { receiveMspManagerFiles } = await import('@/lib/migrations/mspManagerUpload');
    const { mkdtemp, rm, readFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const directory = await mkdtemp(join(tmpdir(), 'msp-upload-mc5-'));
    try {
      const bytes = ['ab', 'cde', 'f'];
      const body = new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of bytes) controller.enqueue(Buffer.from(chunk)); controller.close(); } });
      await receiveMspManagerFiles(body, [{ name: 'Customers.csv', size: 3 }, { name: 'Contacts.csv', size: 3 }], directory);
      expect(await readFile(join(directory, 'Customers.csv'), 'utf8')).toBe('abc');
      expect(await readFile(join(directory, 'Contacts.csv'), 'utf8')).toBe('def');
      await expect(receiveMspManagerFiles(new Blob(['extra']).stream(), [{ name: 'TicketsView.csv', size: 1 }], directory)).rejects.toMatchObject({ code: 'AMP_UPLOAD_SIZE_MISMATCH' });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it('rejects traversal, empty files, and oversized totals before reading the body', async () => {
    const { validateMspManagerFiles, MSP_MANAGER_FEEDS } = await import('@/lib/migrations/mspManagerUpload');
    const { MAX_MIGRATION_PACKAGE_BYTES } = await import('@/lib/migrations/types');
    const files = MSP_MANAGER_FEEDS.map((name) => ({ name: `${name}.csv`, size: 1 }));
    expect(() => validateMspManagerFiles([{ name: '../Customers.csv', size: 1 }])).toThrow('AMP_MSP_FEED_UNKNOWN');
    expect(() => validateMspManagerFiles(files.map((file) => ({ ...file, size: 0 })))).toThrow('AMP_MSP_FILES_INVALID');
    expect(() => validateMspManagerFiles(files.map((file) => ({ ...file, size: MAX_MIGRATION_PACKAGE_BYTES })))).toThrow('AMP_LIMIT_EXCEEDED');
  });
});


async function connectWiseRequest(options: { omit?: string; duplicate?: boolean; unknown?: string; reverse?: boolean; account?: string; truncated?: boolean; source?: string } = {}) {
  const { readFile } = await import('node:fs/promises');
  const { resolve } = await import('node:path');
  const { CONNECTWISE_EXPORT_FILES } = await import('@/lib/migrations/connectWiseUpload');
  const files = await Promise.all(CONNECTWISE_EXPORT_FILES.filter(name => name !== options.omit).map(async name => ({
    name, data: await readFile(resolve('../packages/migration-connectors/fixtures/connectwise', name), 'utf8'),
  })));
  if (options.duplicate) files.push({ ...files[0], name: files[0].name.toUpperCase() });
  if (options.unknown) files.push({ name: options.unknown, data: 'extra' });
  if (options.reverse) files.reverse();
  const body = files.map(file => file.data).join('');
  return new Request('http://localhost/api/migrations/spreadsheet', { method: 'POST', headers: {
    'x-amp-source': options.source ?? 'connectwise-psa-csv',
    'x-amp-source-account': options.account ?? 'primary',
    'x-amp-file-size': String(Buffer.byteLength(body)),
    'x-amp-feed-files': JSON.stringify(files.map(file => ({ name: file.name, size: Buffer.byteLength(file.data) }))),
  }, body: options.truncated ? body.slice(0, -5) : body });
}

describe('in-request conversion stopgap', () => {
  beforeEach(() => {
    hoisted.insert.mockReturnValue({ returning: hoisted.insertReturning });
    hoisted.insert.mockClear();
    vi.mocked(convertSpreadsheets).mockClear();
  });

  it('refuses a spreadsheet above the measured threshold before parsing anything', async () => {
    const { MAX_IN_REQUEST_CONVERSION_BYTES } = await import('@/lib/migrations/conversionThresholds');
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    const request = new Request('http://localhost/api/migrations/spreadsheet', {
      method: 'POST',
      body: 'Name,Email\nJane Doe,jane@example.com\n',
      headers: {
        'x-amp-file-name': 'contacts.csv',
        'x-amp-entity-type': 'contacts',
        'x-amp-file-size': String(MAX_IN_REQUEST_CONVERSION_BYTES + 1),
      },
    });
    const response = await POST(request);

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'AMP_CONVERSION_TOO_LARGE' });
    // Nothing was parsed, converted or recorded: the refusal is the first thing
    // the route does with a size it cannot afford.
    expect(vi.mocked(convertSpreadsheets)).not.toHaveBeenCalled();
    expect(hoisted.insert).not.toHaveBeenCalled();
  });

  it('refuses a source export above the threshold with the same size code', async () => {
    const { MAX_IN_REQUEST_CONVERSION_BYTES } = await import('@/lib/migrations/conversionThresholds');
    const { CONNECTWISE_EXPORT_FILES } = await import('@/lib/migrations/connectWiseUpload');
    const perFile = Math.ceil((MAX_IN_REQUEST_CONVERSION_BYTES + 6) / CONNECTWISE_EXPORT_FILES.length);
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    const response = await POST(new Request('http://localhost/api/migrations/spreadsheet', {
      method: 'POST',
      body: 'Company_RecID\n1\n',
      headers: {
        'x-amp-source': 'connectwise-psa-csv',
        'x-amp-source-account': 'primary',
        'x-amp-file-size': String(perFile * CONNECTWISE_EXPORT_FILES.length),
        'x-amp-feed-files': JSON.stringify(CONNECTWISE_EXPORT_FILES.map((name) => ({ name, size: perFile }))),
      },
    }));

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'AMP_CONVERSION_TOO_LARGE' });
    expect(hoisted.insert).not.toHaveBeenCalled();
  });

  it('leaves a size under the threshold alone', async () => {
    const { MAX_IN_REQUEST_CONVERSION_BYTES } = await import('@/lib/migrations/conversionThresholds');
    const csv = 'Name,Email\nJane Doe,jane@example.com\n';
    expect(Buffer.byteLength(csv)).toBeLessThan(MAX_IN_REQUEST_CONVERSION_BYTES);
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    expect((await POST(spreadsheetRequest(csv))).status).toBe(201);
  });

  it('does not apply the conversion threshold to a prebuilt .amp upload', async () => {
    const { MAX_IN_REQUEST_CONVERSION_BYTES } = await import('@/lib/migrations/conversionThresholds');
    const body = 'PK not really a package';
    const { POST } = await import('@/app/api/migrations/upload/route');
    const response = await POST(new Request('http://localhost/api/migrations/upload', {
      method: 'POST',
      headers: {
        'content-type': 'application/vnd.alga.amp+zip',
        'x-amp-file-name': 'package.amp',
        'x-amp-file-size': String(MAX_IN_REQUEST_CONVERSION_BYTES + 1),
      },
      body,
    }));

    // It fails on the body it was actually given, not on a conversion budget it
    // never spends: an .amp package is staged, never converted.
    expect(await response.json()).not.toEqual({ error: 'AMP_CONVERSION_TOO_LARGE' });
  });
});

describe('ConnectWise browser conversion', () => {
  beforeEach(() => {
    hoisted.insert.mockReturnValue({ returning: hoisted.insertReturning });
    hoisted.insertReturning.mockResolvedValue([{ migration_job_id: 'job-cw' }]);
    hoisted.insert.mockClear();
    hoisted.staged.mockReset();
    process.env.STORAGE_DEFAULT_PROVIDER = 'local';
    delete process.env.STORAGE_LOCAL_MAX_FILE_SIZE;
    clearCachedStorageConfig();
    (MigrationStager as unknown as { hasImportableRecords: ReturnType<typeof vi.fn> }).hasImportableRecords.mockReturnValue(true);
  });
  it('converts all six exports with history, relationships and stable account identities', async () => {
    const { AmpSqliteReader } = await import('@alga-psa/migration-sdk');
    const packages: Record<string, any[]>[] = [];
    const paths: string[] = [];
    hoisted.staged.mockImplementation(async (path: string) => {
      paths.push(path);
      const reader = new AmpSqliteReader(path);
      try { packages.push(Object.fromEntries(['organizations', 'locations', 'contacts', 'assets', 'tickets', 'ticket_comments'].map(table => [table, reader.allRows(table as never)]))); }
      finally { reader.close(); }
    });
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    const first = await POST(await connectWiseRequest());
    expect(first.status).toBe(201);
    expect((await first.json()).conversionDiagnostics).toEqual(expect.any(Array));
    const data = packages[0];
    expect(data.organizations).toHaveLength(3);
    expect(data.tickets).toHaveLength(6);
    expect(data.ticket_comments).toHaveLength(8);
    expect(data.tickets.find(row => row.source_ticket_number === '401')).toMatchObject({ created_at: '2026-01-05T09:30:00Z' });
    expect(data.tickets.find(row => row.source_ticket_number === '404')).toMatchObject({ closed_at: '2026-01-14T16:30:00Z' });
    expect(data.tickets.every(row => data.organizations.some(org => org.package_record_id === row.organization_package_record_id))).toBe(true);
    expect(data.ticket_comments.every(row => row.created_at && data.tickets.some(ticket => ticket.package_record_id === row.ticket_package_record_id))).toBe(true);
    expect(new Set(data.ticket_comments.map(row => row.is_internal))).toEqual(new Set([0, 1]));
    const contactComment = data.ticket_comments.find(row => row.source_record_id === '501');
    expect(data.contacts.some(row => row.package_record_id === contactComment.author_package_record_id)).toBe(true);
    expect((await POST(await connectWiseRequest({reverse: true}))).status).toBe(201);
    expect(packages[1]).toEqual(data);
    expect((await POST(await connectWiseRequest({account: 'secondary'}))).status).toBe(201);
    expect(packages[2].tickets[0].external_identifier_namespace).not.toEqual(data.tickets[0].external_identifier_namespace);
    const { existsSync } = await import('node:fs');
    expect(paths.every(path => !existsSync(path))).toBe(true);
  });
  it.each([
    [{omit: 'ticket_notes.csv'}, 'AMP_CW_FEED_MISSING', ['ticket_notes.csv']],
    [{duplicate: true}, 'AMP_CW_FEED_DUPLICATE', ['companies.csv']],
    [{unknown: '../companies.csv'}, 'AMP_CW_FEED_UNKNOWN', ['../companies.csv']],
    [{unknown: 'companies.xlsx'}, 'AMP_CW_FEED_UNKNOWN', ['companies.xlsx']],
  ])('rejects invalid export sets before staging: %j', async (options, error, files) => {
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    const response = await POST(await connectWiseRequest(options as never));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({error, files});
    expect(hoisted.insert).not.toHaveBeenCalled();
  });
  it('rejects truncated bodies, invalid accounts and unknown connectors without creating jobs', async () => {
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    for (const options of [{truncated: true}, {account: '../invalid'}, {source: 'unknown-source'}]) {
      expect((await POST(await connectWiseRequest(options))).status).toBe(400);
    }
    expect(hoisted.insert).not.toHaveBeenCalled();
  });
  it('checks permission before conversion', async () => {
    const { hasPermission } = await import('@alga-psa/auth');
    vi.mocked(hasPermission).mockResolvedValueOnce(false);
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    expect((await POST(await connectWiseRequest())).status).toBe(403);
    expect(hoisted.insert).not.toHaveBeenCalled();
  });
  it('bounds file sizes and canonicalizes filenames', async () => {
    const { validateConnectWiseFiles, CONNECTWISE_EXPORT_FILES } = await import('@/lib/migrations/connectWiseUpload');
    const files = CONNECTWISE_EXPORT_FILES.map(name => ({name, size: 1}));
    expect(validateConnectWiseFiles(files.map(file => ({...file, name: file.name.toUpperCase()})))).toEqual(files);
    expect(() => validateConnectWiseFiles(files.map(file => ({...file, size: 0})))).toThrow('AMP_CW_FILES_INVALID');
    expect(() => validateConnectWiseFiles(files.map(file => ({...file, size: Number.MAX_SAFE_INTEGER})))).toThrow('AMP_LIMIT_EXCEEDED');
  });
  it('answers an oversized upload with the size code, not the invalid-spreadsheet code', async () => {
    const { validateConnectWiseFiles, CONNECTWISE_EXPORT_FILES } = await import('@/lib/migrations/connectWiseUpload');
    const { MAX_MIGRATION_UPLOAD_BYTES } = await import('@/lib/migrations/types');
    const files = CONNECTWISE_EXPORT_FILES.map((name, index) => ({ name, size: index === 0 ? MAX_MIGRATION_UPLOAD_BYTES : 1 }));
    expect(() => validateConnectWiseFiles(files)).toThrow('AMP_LIMIT_EXCEEDED');
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    const response = await POST(new Request('http://localhost/api/migrations/spreadsheet', {
      method: 'POST', body: 'a,b\n', headers: { 'x-amp-file-name': 'contacts.csv', 'x-amp-entity-type': 'contacts', 'x-amp-file-size': String(MAX_MIGRATION_UPLOAD_BYTES + 1) },
    }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'AMP_LIMIT_EXCEEDED' });
    expect(hoisted.insert).not.toHaveBeenCalled();
  });
  it('returns the validator findings when the converted package fails AMP validation', async () => {
    const connectors = await import('@alga-psa/migration-connectors');
    const diagnostics = [{ code: 'AMP_LIMIT_EXCEEDED', severity: 'error', message: 'Table "ticket_comments" has 541697 rows; the per-entity limit is 500000.', table: 'ticket_comments' }];
    vi.spyOn(connectors.connectwisePsaCsvConnector, 'produce').mockRejectedValueOnce(new connectors.AmpConnectorValidationError('fails AMP validation', diagnostics as never));
    const { POST } = await import('@/app/api/migrations/spreadsheet/route');
    const response = await POST(await connectWiseRequest());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'AMP_PACKAGE_REJECTED', diagnostics });
    expect(hoisted.insert).not.toHaveBeenCalled();
  });
});
