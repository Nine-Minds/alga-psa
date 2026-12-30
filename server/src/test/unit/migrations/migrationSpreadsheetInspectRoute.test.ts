/**
 * The endpoint that shows the columns of a spreadsheet before its import, driven with real files and the real reader.
 */
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import ExcelJS from 'exceljs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { spreadsheetHeaderSignature, AUTOMATIC_SPREADSHEET_PROFILE_NAME, mappingForSpreadsheetProfile } from '@/lib/migrations/spreadsheetMappingProfiles';
import { MAX_SPREADSHEET_INSPECT_BYTES } from '@/lib/migrations/spreadsheetInspection';

const mocks = vi.hoisted(() => ({
  permission: vi.fn(async () => true),
  user: vi.fn(async (): Promise<unknown> => ({ tenant: 'tenant-1', user_id: 'user-1' })),
  database: vi.fn(async () => ({ knex: {} })),
  profiles: vi.fn<(entityType: string, signature: string, permission: string) => Promise<Array<{ mapping: unknown; name: string }>>>(async () => []),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: mocks.user }));
vi.mock('@alga-psa/auth', () => ({ hasPermission: mocks.permission }));
vi.mock('@alga-psa/db', () => ({
  runWithTenant: async (_tenant: string, fn: () => unknown) => fn(),
  createTenantKnex: mocks.database,
}));
vi.mock('@alga-psa/inventory/lib/tenantCurrency', () => ({ resolveConfiguredTenantCurrency: async () => 'EUR' }));

vi.mock('@/lib/migrations/migrationActions', () => ({ listMigrationMappingProfiles: mocks.profiles }));

import { POST } from '@/app/api/migrations/jobs/inspect/route';

const inspect = (body: BodyInit, { name = 'kunden.csv', entityType = 'organizations' } = {}) => POST(new Request('http://localhost/api/migrations/jobs/inspect', {
  method: 'POST',
  headers: { 'x-amp-file-name': encodeURIComponent(name), 'x-amp-entity-type': entityType },
  body, duplex: 'half',
} as RequestInit));
const leftovers = async () => (await readdir(tmpdir())).filter((name) => name.startsWith('amp-inspect-'));

async function spreadsheetBody(extension: string, headers: string[], values: string[]): Promise<BodyInit> {
  if (extension === 'csv') return [headers.join(','), values.join(',')].join('\n');
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('Contacts').addRows([headers, values]);
  return new Uint8Array(await workbook.xlsx.writeBuffer());
}

describe('spreadsheet inspection endpoint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.permission.mockResolvedValue(true);
    mocks.profiles.mockResolvedValue([]);
  });

  it('returns the columns, samples, format and proposed mapping, and keeps no file', async () => {
    const before = await leftovers();
    const response = await inspect(Buffer.from('Firma;Ort\nMüller GmbH;Köln\n', 'latin1'), { name: 'Kundenliste Köln.CSV' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      headers: ['Firma', 'Ort'],
      sourceHeaders: ['Firma', 'Ort'],
      sampleRows: [{ Firma: 'Müller GmbH', Ort: 'Köln' }],
      mapping: { Firma: 'name' },
      format: expect.objectContaining({ encoding: 'windows-1252', delimiter: ';' }),
      defaultCurrency: 'EUR',
    });
    expect(mocks.permission).toHaveBeenCalledWith(expect.anything(), 'import_export', 'manage');
    expect(await leftovers()).toEqual(before);
  });

  it('signs every ordered header, ignoring case and surrounding whitespace', () => {
    const signature = spreadsheetHeaderSignature(['Name', 'Email']);
    expect(spreadsheetHeaderSignature([' name ', 'EMAIL'])).toBe(signature);
    for (const headers of [['Email', 'Name'], ['Name', 'Email', 'Unused'], ['Name', 'Other'], ['Name,Email']]) {
      expect(spreadsheetHeaderSignature(headers)).not.toBe(signature);
    }
  });

  it.each(['csv', 'xlsx'])('looks up profiles by ordered source labels before %s display suffixes', async (extension) => {
    const signatures: string[] = [];
    for (const headers of [
      ['Name', 'Name', 'Email'],
      ['Name', 'name', 'Email'],
      [' NAME ', ' name ', ' EMAIL '],
      ['Name', 'Name_1', 'Email'],
      ['Email', 'Name', 'Name'],
      ['Name', 'Name', 'Email', 'Phone'],
    ]) {
      const values = headers.map((_, index) => `value-${index}`);
      const body = await spreadsheetBody(extension, headers, values);
      const response = await inspect(body, { name: `contacts.${extension}`, entityType: 'contacts' });
      expect(response.status).toBe(200);
      expect(mocks.profiles).toHaveBeenLastCalledWith('contacts', expect.any(String), 'manage');
      signatures.push(mocks.profiles.mock.calls.at(-1)?.[1] ?? '');
    }
    const [repeated, mixed, spaced, literal, reordered, extended] = signatures;
    expect({ mixed, spaced, literalMatches: repeated === literal }).toEqual({
      mixed: repeated, spaced: repeated, literalMatches: false,
    });
    expect(new Set([repeated, literal, reordered, extended]).size).toBe(4);
  });

  it('drops obsolete headers and fields and skips unusable newer profiles', async () => {
    mocks.profiles.mockResolvedValue([
      { name: 'malformed', mapping: 'not a column mapping' },
      { name: 'stale', mapping: { Removed: 'phone', Name: 'obsolete_field' } },
      { name: 'usable', mapping: { Removed: 'phone', Name: 'obsolete_field', EMAIL: 'email', ['__proto__']: 'phone', Link: 'organization_package_record_id' } },
    ]);
    const response = await inspect('Name, email ,__proto__,Link\nAda,ada@example.com,555-1234,1\n', { entityType: 'contacts' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      mapping: { ' email ': 'email', ['__proto__']: 'phone' },
      inferredMapping: { Name: 'full_name', ' email ': 'email' },
      proposalSource: 'saved',
    });
    expect(mocks.profiles).toHaveBeenCalledWith('contacts', spreadsheetHeaderSignature(['Name', 'Email', '__proto__', 'Link']), 'manage');
  });

  it('uses inference when all matching saved entries are obsolete', async () => {
    mocks.profiles.mockResolvedValue([{ name: 'stale', mapping: { Missing: 'phone', Name: 'obsolete_field' } }]);
    const result = await (await inspect('Name,Email\nAda,ada@example.com\n', { entityType: 'contacts' })).json();
    expect(result.mapping).toEqual({ Name: 'full_name', Email: 'email' });
    expect(result).not.toHaveProperty('proposalSource');
  });

  it.each(['csv', 'xlsx'])('restores repeated %s columns through case, whitespace and blank positions', async (extension) => {
    const sourceHeaders = ['Name', '', 'Name', 'Email'];
    const signature = spreadsheetHeaderSignature(sourceHeaders);
    const profile = {
      name: AUTOMATIC_SPREADSHEET_PROFILE_NAME,
      mapping: mappingForSpreadsheetProfile(
        { sourceHeaders, headers: ['Name', 'Name_1', 'Email'] },
        { Name: 'first_name', Name_1: 'last_name', Email: 'email' },
      ),
    };
    mocks.profiles.mockImplementation(async (_entity, key) => key === signature ? [profile] : []);
    const columns = [' name ', '', 'NAME', ' EMAIL '];
    const values = ['Ada', 'ignored', 'Lovelace', 'ada@example.com'];
    const response = await inspect(await spreadsheetBody(extension, columns, values),
      { name: `contacts.${extension}`, entityType: 'contacts' });
    const [first, , second, email] = extension === 'xlsx' ? columns.map((header) => header.trim()) : columns;
    expect(await response.json()).toMatchObject({
      sourceHeaders: columns,
      sampleRows: [{ [first]: 'Ada', [second]: 'Lovelace', [email]: 'ada@example.com' }],
      mapping: { [first]: 'first_name', [second]: 'last_name', [email]: 'email' },
      proposalSource: 'saved',
    });
    expect(mocks.profiles).toHaveBeenCalledWith('contacts', signature, 'manage');

    for (const different of [['Name', '', 'Name_1', 'Email'], ['Name', 'Name', 'Email']]) {
      const other = await inspect(await spreadsheetBody(extension, different, different.map(() => 'value')),
        { name: `contacts.${extension}`, entityType: 'contacts' });
      expect(await other.json()).not.toHaveProperty('proposalSource');
    }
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
