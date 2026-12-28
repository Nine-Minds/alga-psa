import { describe, expect, it } from 'vitest';
import { readRecordsImportFile, serializeRecordsImportFile, type RecordsImportFields } from './file';

const fields = { name: 'text', notes: 'text', tags: 'json', active: 'json' } as const satisfies RecordsImportFields;
const limits = { maxRows: 10, maxRowBytes: 1_000 };

async function read(text: string, chunkSize = text.length) {
  async function* chunks() { for (let at = 0; at < text.length; at += chunkSize) yield text.slice(at, at + chunkSize); }
  const rows = [];
  for await (const row of readRecordsImportFile(chunks(), fields, limits)) rows.push(row);
  return rows;
}

describe('records import file', () => {
  const rows = [
    { name: 'Comma, "quote"\r\nand newline', notes: '', tags: ['a', 'b;c'], active: false },
    { name: 'Ünï 🐇', notes: 'x', active: null },
    { name: ' spaced ', notes: null },
  ];

  it('reads back what it wrote, however the text is split into chunks', async () => {
    const text = serializeRecordsImportFile(fields, rows, [2, 3, 7]);
    const expected = [
      { rowNumber: 2, values: { name: 'Comma, "quote"\r\nand newline', notes: '', tags: ['a', 'b;c'], active: false } },
      { rowNumber: 3, values: { name: 'Ünï 🐇', notes: 'x', active: null } },
      { rowNumber: 7, values: { name: ' spaced ', notes: '' } },
    ];
    for (const size of [1, 2, 3, 7, text.length]) expect(await read(text, size), `chunks of ${size}`).toEqual(expected);
  });

  it('leaves out columns nobody mapped, so unmapped and blank stay different', async () => {
    const text = serializeRecordsImportFile(fields, [{ name: 'A' }]);
    expect(text).toBe('"name","__row"\r\n"A","1"\r\n');
    expect((await read(text))[0].values).toEqual({ name: 'A' });
  });

  it('keeps a cell a row does not have apart from a blank one', async () => {
    const text = serializeRecordsImportFile(fields, [{ name: 'A', notes: 'x' }, { name: 'B', notes: '' }, { name: 'C', notes: undefined }]);
    expect(text).toBe('"name","notes","__row"\r\n"A","x","1"\r\n"B","","2"\r\n"C",,"3"\r\n');
    for (const size of [1, 2, text.length]) {
      expect((await read(text, size)).map((row) => row.values)).toEqual([{ name: 'A', notes: 'x' }, { name: 'B', notes: '' }, { name: 'C' }]);
      expect(Object.hasOwn((await read(text, size))[2].values, 'notes')).toBe(false);
    }
  });

  it('reads a single unquoted column, a byte order mark and a file without a final newline', async () => {
    expect((await read('\uFEFFname\nA\nB')).map((row) => row.values)).toEqual([{ name: 'A' }, { name: 'B' }]);
  });

  it('drops U+0000, which PostgreSQL cannot store, in text and inside JSON', async () => {
    const text = serializeRecordsImportFile(fields, [{ name: 'a\u0000b', tags: ['c\u0000d'] }]);
    expect((await read(text))[0].values).toEqual({ name: 'ab', tags: ['cd'] });
  });

  it.each([
    ['an unknown column', '"name","role"\r\n"a","b"\r\n', 'file_unreadable'],
    ['a repeated column', '"name","name"\r\n"a","b"\r\n', 'file_unreadable'],
    ['a name from Object.prototype', '"constructor"\r\n"a"\r\n', 'file_unreadable'],
    ['an uneven row', '"name","notes"\r\n"a"\r\n', 'file_unreadable'],
    ['broken JSON', '"tags"\r\n"[1"\r\n', 'file_unreadable'],
    ['an open quote', '"name"\r\n"a', 'file_unreadable'],
    ['an empty file', '', 'file_unreadable'],
    ['too many rows', `"name"\r\n${'"a"\r\n'.repeat(11)}`, 'too_many_rows'],
    ['a huge row', `"name"\r\n"${'x'.repeat(3_000)}"\r\n`, 'row_too_large'],
  ])('refuses %s', async (_label, text, code) => {
    await expect(read(text)).rejects.toMatchObject({ code });
  });
});
