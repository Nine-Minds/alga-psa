/**
 * The endpoint that shows the columns of a spreadsheet before its import, driven with real files and the real reader.
 */
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_SPREADSHEET_INSPECT_BYTES } from '@/lib/migrations/spreadsheetInspection';

const mocks = vi.hoisted(() => ({
  permission: vi.fn(async () => true),
  user: vi.fn(async (): Promise<unknown> => ({ tenant: 'tenant-1', user_id: 'user-1' })),
  database: vi.fn(async () => ({ knex: {} })),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: mocks.user }));
vi.mock('@alga-psa/auth', () => ({ hasPermission: mocks.permission }));
vi.mock('@alga-psa/db', () => ({
  runWithTenant: async (_tenant: string, fn: () => unknown) => fn(),
  createTenantKnex: mocks.database,
}));
vi.mock('@alga-psa/inventory/lib/tenantCurrency', () => ({ resolveConfiguredTenantCurrency: async () => 'EUR' }));

import { POST } from '@/app/api/migrations/jobs/inspect/route';

const inspect = (body: BodyInit, { name = 'kunden.csv', entityType = 'organizations' } = {}) => POST(new Request('http://localhost/api/migrations/jobs/inspect', {
  method: 'POST',
  headers: { 'x-amp-file-name': encodeURIComponent(name), 'x-amp-entity-type': entityType },
  body, duplex: 'half',
} as RequestInit));
const leftovers = async () => (await readdir(tmpdir())).filter((name) => name.startsWith('amp-inspect-'));

describe('spreadsheet inspection endpoint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.permission.mockResolvedValue(true);
  });

  it('returns the columns, samples, format and proposed mapping, and keeps no file', async () => {
    const before = await leftovers();
    const response = await inspect(Buffer.from('Firma;Ort\nMüller GmbH;Köln\n', 'latin1'), { name: 'Kundenliste Köln.CSV' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      headers: ['Firma', 'Ort'],
      sampleRows: [{ Firma: 'Müller GmbH', Ort: 'Köln' }],
      mapping: { Firma: 'name' },
      format: expect.objectContaining({ encoding: 'windows-1252', delimiter: ';' }),
      defaultCurrency: 'EUR',
    });
    expect(mocks.permission).toHaveBeenCalledWith(expect.anything(), 'import_export', 'manage');
    expect(await leftovers()).toEqual(before);
  });

  it('answers with an empty proposal when it knows no column', async () => {
    const response = await inspect('Spalte 1,Spalte 2\na,b\n');
    expect(response.status).toBe(200);
    expect((await response.json()).mapping).toEqual({});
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
      expect(log).toHaveBeenCalledWith(expect.stringContaining('/api/migrations/jobs/inspect failed for tenant tenant-1'), error);
    } finally {
      log.mockRestore();
    }
  });

  it('stops reading a file over the limit', async () => {
    const before = await leftovers();
    const chunk = Buffer.alloc(1024 * 1024, 'a');
    const body = Readable.toWeb(Readable.from((function* () {
      for (let sent = 0; sent <= MAX_SPREADSHEET_INSPECT_BYTES; sent += chunk.length) yield chunk;
    })()));
    const response = await inspect(body as unknown as BodyInit);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'AMP_LIMIT_EXCEEDED' });
    expect(await leftovers()).toEqual(before);
  });
});
