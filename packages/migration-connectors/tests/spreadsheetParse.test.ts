import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AmpSqliteReader } from '@alga-psa/migration-sdk';
import {
  convertSpreadsheets, fileRowOf, inspectEntitySpreadsheet, parseSpreadsheet, SpreadsheetParseError, streamSpreadsheet,
} from '../src/csv';

let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'spreadsheet-parse-')); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

it.each([
  ['windows-1252', 'latin1', '', true],
  ['utf-8', 'utf8', '', false],
  ['utf-16le', 'utf16le', '\uFEFF', false],
] as const)('converts contacts as %s through streaming conversion', async (encoding, byteEncoding, bom, assumed) => {
  const path = join(dir, encoding + '.csv');
  const value = 'Bär Böhm Müller Groß';
  await writeFile(path, Buffer.from(`${bom}Name;Email\r\n${value};test@example.com\r\n`, byteEncoding));
  const sheet = await parseSpreadsheet(path);
  expect(sheet).toMatchObject({ encoding, encodingAssumed: assumed, rows: [{ Name: value, Email: 'test@example.com' }] });
  const mapping = { Name: 'full_name', Email: 'email' };
  const config = { outputPath: join(dir, encoding + '.amp'), namespace: 'contacts', sourceSystem: 'csv' };
  const result = await convertSpreadsheets({ ...config, files: [{ path, entityType: 'contacts', mapping }] }, dir);
  const diagnostics = result.diagnostics.filter(({ code }) => code === 'CSV_ENCODING_ASSUMED');
  expect(diagnostics).toEqual(assumed ? [expect.objectContaining({ severity: 'info', message: expect.stringContaining(encoding) })] : []);
  const reader = new AmpSqliteReader(result.outputPath);
  try {
    expect([...reader.rows('contacts')]).toMatchObject([{ first_name: 'Bär Böhm Müller', last_name: 'Groß', email: 'test@example.com' }]);
  } finally {
    reader.close();
  }
});

it.each([
  ['short.csv', 'a,b,c\n"multi\nline",2,3\n\n4,5\n', 'ROW_WIDTH', { row: 4, expected: 3, actual: 2 }],
  ['quotes.csv', 'a,b\n\n1,"open\n', 'MALFORMED_QUOTES', { row: 3 }],
  ['invalid-quotes.csv', 'a;b\n1;"closed"text\n', 'MALFORMED_QUOTES', { row: 2 }],
  ['empty.csv', '\uFEFF \r\n', 'NO_HEADER', {}],
  ['unsupported.csv', 'a\x1fb\n1\x1f2\n', 'UNDETECTABLE_DELIMITER', {}],
  ['corrupt.xlsx', 'not a workbook', 'UNREADABLE_WORKBOOK', {}],
] as const)('reports a sanitized parse error for %s', async (name, text, code, params) => {
  const path = join(dir, name);
  await writeFile(path, text);
  const error = await parseSpreadsheet(path).catch((error: unknown) => error);
  expect(error).toBeInstanceOf(SpreadsheetParseError);
  expect(error).toMatchObject({ code, params });
  expect((error as Error).message).not.toContain(path);
});

it('distinguishes a missing worksheet and a missing XLSX header', async () => {
  const path = join(dir, 'empty.xlsx');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.writeFile(path);
  await expect(parseSpreadsheet(path)).rejects.toMatchObject({ code: 'NO_WORKSHEET', params: {} });
  workbook.addWorksheet('Sheet').getCell('A2').value = 'data';
  await workbook.xlsx.writeFile(path);
  await expect(parseSpreadsheet(path)).rejects.toMatchObject({ code: 'NO_HEADER', params: {} });
});

it('rejects a ZIP archive without a workbook part', async () => {
  const path = join(dir, 'archive.xlsx');
  // A valid empty ZIP archive, consisting only of its end-of-central-directory record.
  const archive = Buffer.alloc(22);
  archive.writeUInt32LE(0x06054b50);
  await writeFile(path, archive);
  await expect(parseSpreadsheet(path)).rejects.toMatchObject({ code: 'UNREADABLE_WORKBOOK', params: {} });
});

it('keeps CRLF records intact and finds Windows-1252 past the first streaming chunk', async () => {
  const path = join(dir, 'split-crlf.csv');
  const header = 'Name;Email\r\n';
  const email = 'test@example.com';
  const firstName = 'A'.repeat(64 * 1024 - header.length - email.length - 2);
  const lastName = 'Bär Böhm Müller Groß';
  // End the first 64 KiB at the CR. The first non-ASCII byte is in the next chunk.
  await writeFile(path, Buffer.from(`${header}${firstName};${email}\r\n${lastName};${email}\r\n`, 'latin1'));
  const sheet = await streamSpreadsheet(path, {}, 'spreadsheet');
  expect(sheet.format).toMatchObject({ encoding: 'windows-1252', delimiter: ';' });
  expect(sheet.encodingAssumed).toBe(true);
  const rows = [];
  for await (const row of sheet.rows) rows.push(row);
  expect(rows).toEqual([{ Name: firstName, Email: email }, { Name: lastName, Email: email }]);
});

it.each([
  ['single-column', 'Name\nAcme\n', { Name: 'Acme' }],
  ['pipe-delimited', 'Name|Email\nAda|ada@example.com\n', { Name: 'Ada', Email: 'ada@example.com' }],
  ['quoted separators', '";;"\nAcme\n', { ';;': 'Acme' }],
] as const)('preserves %s input in both parsers', async (name, text, row) => {
  const path = join(dir, name + '.csv');
  const headers = Object.keys(row);
  await writeFile(path, text);
  await expect(parseSpreadsheet(path)).resolves.toMatchObject({ headers, rows: [row] });
  await expect(inspectEntitySpreadsheet(path, 'contacts')).resolves.toMatchObject({ headers, sampleRows: [row] });
});

it.each([
  ['malformed-marked-utf8', Buffer.concat([Buffer.from('\uFEFFName;Email\nAda;ada@example.com\n'), Buffer.from([0xc3, 0x28])]), 'csv_encoding'],
  ['truncated-marked-utf16', Buffer.concat([
    Buffer.from('\uFEFFName;Email\n' + 'Ada;ada@example.com\n'.repeat(2000), 'utf16le'),
    Buffer.from([0x41]),
  ]), 'csv_encoding'],
  ['separator-only', Buffer.from(';;\n;;\n'), 'NO_HEADER'],
] as const)('rejects %s in buffered parsing, inspection and conversion', async (name, bytes, code) => {
  const path = join(dir, name + '.csv');
  await writeFile(path, bytes);
  await expect(parseSpreadsheet(path)).rejects.toMatchObject({ code });
  await expect(inspectEntitySpreadsheet(path, 'contacts')).rejects.toMatchObject({ code });
  await expect(convertSpreadsheets({
    outputPath: join(dir, name + '.amp'),
    namespace: 'contacts',
    sourceSystem: 'csv',
    files: [{ path, entityType: 'contacts', mapping: { Name: 'full_name', Email: 'email' } }],
  }, dir)).rejects.toMatchObject({ code });
});

it('agrees on the delimiter when the first streaming chunk ends inside a notes field', async () => {
  const path = join(dir, 'notes-boundary.csv');
  const padding = 'x'.repeat(65_455);
  const notes = 'The complete notes for Jane Doe';
  const text = `Last, First;Notes;Email\nSmith, Pat;${padding};pat@example.com\nDoe, Jane;${notes};jane@example.com`;
  const notesStart = text.indexOf('Doe, Jane;') + 'Doe, Jane;'.length;
  expect(Buffer.byteLength(text.slice(0, notesStart))).toBeLessThan(65_536);
  expect(Buffer.byteLength(text.slice(0, notesStart + notes.length))).toBeGreaterThan(65_536);
  await writeFile(path, text);

  const rows = [
    { 'Last, First': 'Smith, Pat', Notes: padding, Email: 'pat@example.com' },
    { 'Last, First': 'Doe, Jane', Notes: notes, Email: 'jane@example.com' },
  ];
  await expect(parseSpreadsheet(path)).resolves.toMatchObject({ format: { delimiter: ';' }, rows });
  await expect(inspectEntitySpreadsheet(path, 'contacts')).resolves.toMatchObject({
    format: { delimiter: ';' },
    sampleRows: [{ ...rows[0], Notes: padding.slice(0, 120) }, rows[1]],
  });
  // Inspection validates the full values from the stream and caps the preview at 120 characters.
  const inspected = await streamSpreadsheet(path, {}, 'spreadsheet');
  const inspectedRows = [];
  for await (const row of inspected.rows) inspectedRows.push(row);
  expect(inspectedRows).toEqual(rows);
  const result = await convertSpreadsheets({
    outputPath: join(dir, 'notes-boundary.amp'), namespace: 'boundary', sourceSystem: 'csv',
    files: [{ path, entityType: 'contacts', mapping: { 'Last, First': 'first_name', Notes: 'notes', Email: 'email' } }],
  }, dir);
  expect(result.valid).toBe(true);
  expect(result.diagnostics).toContainEqual(expect.objectContaining({
    code: 'CSV_FILE_FORMAT', params: expect.objectContaining({ delimiter: ';' }),
  }));
  const reader = new AmpSqliteReader(result.outputPath);
  try {
    expect([...reader.rows('contacts')]).toMatchObject(rows.map(row => ({
      first_name: row['Last, First'], notes: row.Notes, email: row.Email,
    })));
  } finally {
    reader.close();
  }
});

it('counts the last record at EOF when that record breaks a wider delimiter tie', async () => {
  const path = join(dir, 'delimiter-eof.csv');
  const notes = 'x'.repeat(65_536);
  // The comma would win on width if the last record were left out.
  await writeFile(path, `Last, First;Notes, details;Email, address\nDoe, Jane;${notes},extra;jane@example.com,work\nSmith;Last note;pat@example.com`);
  const rows = [
    { 'Last, First': 'Doe, Jane', 'Notes, details': notes + ',extra', 'Email, address': 'jane@example.com,work' },
    { 'Last, First': 'Smith', 'Notes, details': 'Last note', 'Email, address': 'pat@example.com' },
  ];
  await expect(parseSpreadsheet(path)).resolves.toMatchObject({ format: { delimiter: ';' }, rows });
  await expect(inspectEntitySpreadsheet(path, 'contacts')).resolves.toMatchObject({
    format: { delimiter: ';' }, sampleRows: [{ ...rows[0], 'Notes, details': notes.slice(0, 120) }, rows[1]],
  });
});

it('samples a quoted record with an escaped quote split across chunks and an embedded newline', async () => {
  const path = join(dir, 'escaped-quote-boundary.csv');
  const start = 'Last, First;Notes;Email\r\nDoe, Jane;"';
  const padding = 'x'.repeat(65_535 - Buffer.byteLength(start));
  const text = `${start}${padding}""with quotes""\r\nand a newline";jane@example.com`;
  expect(Buffer.from(text).subarray(65_535, 65_537).toString()).toBe('""');
  await writeFile(path, text);
  const sheet = await streamSpreadsheet(path, {}, 'spreadsheet');
  expect(sheet.format?.delimiter).toBe(';');
  const rows = [];
  for await (const row of sheet.rows) rows.push(row);
  expect(rows).toEqual([{
    'Last, First': 'Doe, Jane', Notes: `${padding}"with quotes"\r\nand a newline`, Email: 'jane@example.com',
  }]);
});

const separatorConversion = (path: string, outputPath: string) => convertSpreadsheets({
  outputPath, namespace: 'separators', sourceSystem: 'csv',
  files: [{ path, entityType: 'organizations', mapping: { a: 'name' } }],
}, dir);

async function streamedRows(path: string, mode: 'feed' | 'spreadsheet') {
  const sheet = await streamSpreadsheet(path, {}, mode);
  const rows = [];
  for await (const row of sheet.rows) rows.push(row);
  return { headers: sheet.headers, delimiter: sheet.format?.delimiter, rows };
}

const ONE = { a: '1', b: '2', c: '3' };
const TWO = { a: '4', b: '5', c: '6' };

it.each([
  ['blank-data-comma', 'a,b,c\n1,2,3\n,\n4,5,6\n', ',', [ONE, TWO], [2, 4]],
  ['blank-data-semicolon', 'a;b;c\n1;2;3\n;\n4;5;6\n', ';', [ONE, TWO], [2, 4]],
  ['blank-above-comma-header', ',,\na,b,c\n1,2,3\n', ',', [ONE], [3]],
  ['blank-above-semicolon-header', ';;\na;b;c\n1;2;3\n', ';', [ONE], [3]],
  ['comma-blank-above-semicolon-header', ',,\na;b;c\n1;2;3\n', ';', [ONE], [3]],
  ['two-comma-blanks-above-semicolon-header', ',,\n,,\na;b;c\n1;2;3\n', ';', [ONE], [4]],
] as const)('skips separator-only records and counts them in row numbers: %s', async (name, text, delimiter, rows, rowNumbers) => {
  const path = join(dir, name + '.csv');
  await writeFile(path, text);
  const headers = ['a', 'b', 'c'];

  const parsed = await parseSpreadsheet(path);
  expect(parsed).toMatchObject({ headers, format: { delimiter } });
  expect(parsed.rows).toEqual(rows);
  expect(parsed.rows.map(fileRowOf)).toEqual(rowNumbers);

  const inspected = await inspectEntitySpreadsheet(path, 'contacts');
  expect(inspected).toMatchObject({ headers, format: { delimiter } });
  expect(inspected.sampleRows).toEqual(rows);

  const streamed = await streamedRows(path, 'spreadsheet');
  expect(streamed).toEqual({ headers, delimiter, rows });
  expect(streamed.rows.map(fileRowOf)).toEqual(rowNumbers);

  const result = await separatorConversion(path, join(dir, name + '.amp'));
  const reader = new AmpSqliteReader(result.outputPath);
  try {
    expect([...reader.rows('organizations')]).toMatchObject(rows.map(row => ({ name: row.a })));
  } finally {
    reader.close();
  }
});

it('reads a semicolon header below a comma-only record in feed mode', async () => {
  const path = join(dir, 'feed-mixed.csv');
  await writeFile(path, ',,\na;b;c\n1;2;3\n');
  const streamed = await streamedRows(path, 'feed');
  expect(streamed).toEqual({ headers: ['a', 'b', 'c'], delimiter: ';', rows: [ONE] });
  expect(streamed.rows.map(fileRowOf)).toEqual([3]);
});

it('counts skipped separator-only records in a row-width error', async () => {
  const path = join(dir, 'blank-then-short.csv');
  await writeFile(path, 'a,b,c\n1,2,3\n,\n4,5\n');
  const failure = { code: 'ROW_WIDTH', params: { row: 4, expected: 3, actual: 2 } };
  await expect(parseSpreadsheet(path)).rejects.toMatchObject(failure);
  await expect(inspectEntitySpreadsheet(path, 'contacts')).rejects.toMatchObject(failure);
  await expect(separatorConversion(path, join(dir, 'blank-then-short.amp'))).rejects.toMatchObject(failure);
});

it('keeps a lone separator cell that is the header or a value of a one-column file', async () => {
  const path = join(dir, 'one-column-separators.csv');
  await writeFile(path, ';;\nAcme\n;;\n');
  const rows = [{ ';;': 'Acme' }, { ';;': ';;' }];
  await expect(parseSpreadsheet(path)).resolves.toMatchObject({ headers: [';;'], rows });
  await expect(streamedRows(path, 'spreadsheet')).resolves.toMatchObject({ headers: [';;'], rows });
});

it('keeps the feed error for a file made only of separators', async () => {
  const path = join(dir, 'feed-separators.csv');
  await writeFile(path, ';;\n;;\n');
  await expect(streamSpreadsheet(path)).rejects.toMatchObject({ code: 'csv_no_header' });
});
