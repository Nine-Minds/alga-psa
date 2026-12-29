/**
 * The endpoint that shows the columns of a spreadsheet before its import, driven with real files and the real reader.
 */
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const maxFileSize = 64 * 1024;

const mocks = vi.hoisted(() => ({
  permission: vi.fn(async () => true),
  user: vi.fn(async (): Promise<unknown> => ({ tenant: 'tenant-1', user_id: 'user-1' })),
  database: vi.fn(async () => ({ knex: {} })),
  profiles: vi.fn((): Array<{ mapping: unknown }> => []),
  store: vi.fn(async () => ({ file_id: 'file' })),
  job: vi.fn(),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: mocks.user }));
vi.mock('@alga-psa/auth', () => ({ hasPermission: mocks.permission }));
vi.mock('@alga-psa/db', () => ({
  runWithTenant: async (_tenant: string, fn: () => unknown) => fn(),
  createTenantKnex: mocks.database,
  tenantDb: () => {
    const query = { where: () => query, orderBy: () => query, select: mocks.profiles };
    return { table: () => query };
  },
}));
vi.mock('@alga-psa/inventory/lib/tenantCurrency', () => ({ resolveConfiguredTenantCurrency: async () => 'EUR' }));

vi.mock('@alga-psa/storage/config/storage', () => ({ getUploadPolicy: async () => ({ maxFileSize }) }));
vi.mock('@alga-psa/storage/StorageService', () => ({ StorageService: { uploadStream: mocks.store } }));
vi.mock('@/lib/migrations/migrationJobCreation', () => ({ createSpreadsheetMigrationJob: mocks.job }));

import { POST } from '@/app/api/migrations/spreadsheet/inspect/route';
import { POST as convert } from '@/app/api/migrations/spreadsheet/route';

const request = (body: BodyInit, {
  name = 'kunden.csv', entityType = 'organizations', size, mappingHeader,
}: { name?: string; entityType?: string; size?: number; mappingHeader?: string } = {}) => new Request('http://localhost/api/migrations/spreadsheet', {
  method: 'POST',
  headers: {
    'x-amp-file-name': encodeURIComponent(name),
    'x-amp-entity-type': entityType,
    'x-amp-file-size': String(size ?? (typeof body === 'string' ? Buffer.byteLength(body) : Buffer.isBuffer(body) ? body.length : 1)),
    ...(mappingHeader !== undefined ? { 'x-amp-column-mapping': mappingHeader } : {}),
  },
  body, duplex: 'half',
} as RequestInit);
const inspect = (body: BodyInit, options?: Parameters<typeof request>[1]) => POST(request(body, options));
const leftovers = async () => (await readdir(tmpdir())).filter((name) => name.startsWith('amp-spreadsheet-'));

describe('spreadsheet inspection endpoint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.permission.mockResolvedValue(true);
  });

  it('returns the columns, samples, format and proposed mapping, and keeps no file', async () => {
    const before = await leftovers();
    const response = await inspect(Buffer.from('Firma;Ort\nMüller GmbH;Köln\n', 'latin1'), { name: 'Kundenliste Köln.CSV' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      headers: ['Firma', 'Ort'],
      sampleRows: [{ Firma: 'Müller GmbH', Ort: 'Köln' }],
      proposedMapping: { Firma: 'name' },
      proposalSource: 'inferred',
      rowCount: 1,
      encoding: 'windows-1252',
      encodingAssumed: true,
      targets: expect.arrayContaining([expect.objectContaining({ value: 'name', required: true })]),
      sourceSignature: expect.stringMatching(/^[a-f0-9]{64}$/),
      format: expect.objectContaining({ encoding: 'windows-1252', delimiter: ';' }),
      defaultCurrency: 'EUR',
    });
    expect(mocks.permission).toHaveBeenCalledWith(expect.anything(), 'import_export', 'manage');
    expect(await leftovers()).toEqual(before);
    expect(mocks.store).not.toHaveBeenCalled();
    expect(mocks.job).not.toHaveBeenCalled();
  });

  it('uses the newest surviving profile and falls back to inference when none survive', async () => {
    const body = 'Name,Website\nAcme,example.invalid\n';
    const unusable = [{ mapping: 'not JSON' }, { mapping: { Removed: 'name', Website: 'obsolete' } }];
    mocks.profiles.mockReturnValueOnce([
      ...unusable,
      { mapping: { name: 'name', Removed: 'phone' } },
      { mapping: { Name: 'name', Website: 'website' } },
    ]);
    expect(await (await inspect(body)).json()).toMatchObject({
      proposalSource: 'saved',
      proposedMapping: { Name: 'name' },
    });
    mocks.profiles.mockReturnValueOnce(unusable);
    expect(await (await inspect(body)).json()).toMatchObject({
      proposalSource: 'inferred',
      proposedMapping: { Name: 'name', Website: 'website' },
    });
  });

  it('answers with an empty proposal when it knows no column', async () => {
    const response = await inspect('Spalte 1,Spalte 2\n' + 'a,b\n'.repeat(7), { entityType: 'contacts' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ sampleRows: Array(5).fill({ 'Spalte 1': 'a', 'Spalte 2': 'b' }), rowCount: 7, proposedMapping: {}, proposalSource: 'inferred' });
  });

  it.each([
    ['nobody', () => mocks.user.mockResolvedValueOnce(null)],
    ['a user who may not import', () => mocks.permission.mockResolvedValue(false)],
  ])('refuses %s', async (_who, arrange) => {
    arrange();
    const response = await inspect('Firma\nA\n');
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' });
    expect(mocks.database).not.toHaveBeenCalled();
  });

  it.each([
    ['another kind of file', { name: 'kunden.amp' }],
    ['a record type that is no single spreadsheet', { entityType: 'contracts' }],
  ])('refuses %s', async (_case, options) => {
    const response = await inspect('Firma\nA\n', options);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'AMP_SPREADSHEET_INVALID' });
  });

  it('names what is wrong with a file it cannot read', async () => {
    expect(await (await inspect('Firma;Ort\n')).json()).toMatchObject({ error: 'AMP_CSV_EMPTY' });
    const damaged = await inspect('this is no workbook', { name: 'kunden.xlsx' });
    expect(damaged.status).toBe(400);
    expect(await damaged.json()).toEqual({ error: 'AMP_SPREADSHEET_UNREADABLE_WORKBOOK', params: {} });
  });

  it.each([
    ['Name,Email\n' + 'Ada,ada@example.com\n'.repeat(12) + 'Missing email\n', 'ROW_WIDTH', { row: 14, expected: 2, actual: 1 }],
    ['Name,Email\n"Open,ada@example.com', 'MALFORMED_QUOTES', { row: 2 }],
    ['\uFEFF \n', 'NO_HEADER', {}],
    [';;\n;;\n', 'NO_HEADER', {}],
    ['Name\x1fEmail\nAda\x1fada@example.com\n', 'UNDETECTABLE_DELIMITER', {}],
  ])('refuses malformed input at inspection and cleans its temporary file', async (body, code, params) => {
    const before = await leftovers();
    const response = await inspect(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: `AMP_SPREADSHEET_${code}`, params });
    expect(mocks.database).not.toHaveBeenCalled();
    expect(await leftovers()).toEqual(before);
  });

  it.each([
    Buffer.concat([Buffer.from('\uFEFFName;Email\nAda;ada@example.com\n'), Buffer.from([0xc3])]),
    Buffer.from('\uFEFFName;Email\nAda;ada@example.com', 'utf16le').subarray(0, -1),
  ])('returns the existing encoding error for malformed Unicode', async (bytes) => {
    const before = await leftovers();
    const response = await inspect(bytes);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'AMP_CSV_ENCODING' });
    expect(mocks.database).not.toHaveBeenCalled();
    expect(await leftovers()).toEqual(before);
  });

  it('logs unexpected errors without returning the original message', async () => {
    const error = new Error('engine cannot open /tmp/private/spreadsheet.csv');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.database.mockRejectedValueOnce(error);
    try {
      const response = await inspect('Name,Email\nAda,ada@example.com\n');
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'AMP_SPREADSHEET_FAILED' });
      expect(log).toHaveBeenCalledWith(expect.stringContaining('/api/migrations/spreadsheet failed for tenant tenant-1'), error);
    } finally {
      log.mockRestore();
    }
  });

  it('stops reading a file over the limit', async () => {
    const before = await leftovers();
    const chunk = Buffer.alloc(maxFileSize, 'a');
    const body = Readable.toWeb(Readable.from((function* () {
      for (let sent = 0; sent <= maxFileSize; sent += chunk.length) yield chunk;
    })()));
    const response = await inspect(body as unknown as BodyInit, { size: maxFileSize });
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: 'AMP_LIMIT_EXCEEDED' });
    expect(await leftovers()).toEqual(before);
  });
});

describe('spreadsheet conversion intake', () => {
  const contents = 'Name,Email,Other\nAlex Sample,alex@example.invalid,sample\n';
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.permission.mockResolvedValue(true);
  });

  it('hands the confirmed mapping to Jobs instead of inference, and leaves inference to Jobs if absent', async () => {
    mocks.job.mockImplementation(async (_knex, _tenant, _user, source) => {
      await source.store();
      return { migrationJobId: 'job', state: 'uploaded' };
    });
    const mapping = { Name: 'first_name', Email: 'email' };
    expect((await convert(request(contents, { entityType: 'contacts', mappingHeader: encodeURIComponent(JSON.stringify(mapping)) }))).status).toBe(201);
    expect(mocks.job).toHaveBeenCalledWith({}, 'tenant-1', 'user-1', expect.objectContaining({ mapping }));
    expect((await convert(request(contents, { entityType: 'contacts' }))).status).toBe(201);
    expect(mocks.job.mock.calls[1][3].mapping).toBeUndefined();
    expect(mocks.store).toHaveBeenCalledTimes(2);
    expect(await (await convert(request('A,B\na,b\n', { entityType: 'contacts' }))).json())
      .toEqual({ error: 'AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS' });
  });

  it.each([
    ['broken JSON', '%7B', 'malformed_mapping'],
    ['bad URI', '%ZZ', 'malformed_mapping'],
    ['array', '%5B%5D', 'malformed_mapping'],
    ['oversized', 'a'.repeat(8193), 'mapping_too_large'],
    ['unknown target', JSON.stringify({ Name: 'derived', Email: 'email' }), 'unknown_target'],
    ['duplicate target', JSON.stringify({ Name: 'full_name', Email: 'email', Other: 'email' }), 'duplicate_target'],
    ['unknown source', JSON.stringify({ Name: 'full_name', Missing: 'email' }), 'unknown_header'],
    ['missing required', JSON.stringify({ Name: 'full_name' }), 'missing_required'],
  ])('rejects %s before storage and Jobs', async (_label, mappingHeader, code) => {
    const before = await leftovers();
    const response = await convert(request(contents, { entityType: 'contacts', mappingHeader }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: 'AMP_SPREADSHEET_MAPPING_INVALID', problems: expect.arrayContaining([expect.objectContaining({ code })]),
    });
    expect(mocks.store).not.toHaveBeenCalled();
    expect(mocks.job).not.toHaveBeenCalled();
    expect(await leftovers()).toEqual(before);
  });

  it.each([POST, convert])('shares declared size and upload limit guards', async (route) => {
    expect(await (await route(request(contents, { size: contents.length + 1 }))).json())
      .toEqual({ error: 'AMP_UPLOAD_SIZE_MISMATCH' });
    expect((await route(request(contents, { size: maxFileSize + 1 }))).status).toBe(413);
    expect(mocks.job).not.toHaveBeenCalled();
  });
});
