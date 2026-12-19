/**
 * The file a records import reads: a UTF-8 CSV with the record type's own field names as headers, written by
 * the screen after the user confirmed the mapping. The worker therefore guesses nothing.
 *
 * A field without a column was not mapped. An empty cell without quotes means the row says nothing about that field,
 * such as a row of the user's file that ends early; an update leaves the stored value alone. A quoted `text` cell is
 * taken as it stands, so `""` means "mapped but empty". A `json` cell carries a list, flag or null.
 *
 * Free of server imports: the browser writes the file, the worker reads it.
 */

export type RecordsImportFieldKind = 'text' | 'json';
/** Field name to the way its cells are written. A record type accepts these headers and no others. */
export type RecordsImportFields = Readonly<Record<string, RecordsImportFieldKind>>;

/** Optional column with the row's number in the file the user chose. */
export const RECORDS_IMPORT_ROW_COLUMN = '__row';

/** The file is not one this module wrote, or does not belong to this record type. */
export class RecordsImportFileError extends Error {
  constructor(readonly code: 'file_unreadable' | 'too_many_rows' | 'row_too_large', message: string) {
    super(message);
    this.name = 'RecordsImportFileError';
  }
}

const quoted = (value: string) => `"${value.replaceAll('"', '""')}"`;

export function serializeRecordsImportFile(
  fields: RecordsImportFields,
  rows: ReadonlyArray<object>,
  rowNumbers?: readonly number[],
): string {
  const records = rows as ReadonlyArray<Record<string, unknown>>;
  const columns = Object.keys(fields).filter((field) => records.some((row) => row[field] !== undefined));
  const cell = (row: Record<string, unknown>, field: string): string => {
    const value = row[field];
    if (value === undefined) return '';
    if (fields[field] === 'json') return quoted(JSON.stringify(value));
    return quoted(value === null ? '' : String(value));
  };
  const lines = [[...columns, RECORDS_IMPORT_ROW_COLUMN].map(quoted).join(',')];
  records.forEach((row, index) => {
    lines.push([...columns.map((field) => cell(row, field)), quoted(String(rowNumbers?.[index] ?? index + 1))].join(','));
  });
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * Splits CSV text into records, holding no more than one chunk and one record at a time. An empty cell without quotes
 * is undefined.
 */
async function* csvRecords(chunks: AsyncIterable<string>, maxRecordLength: number): AsyncGenerator<Array<string | undefined>> {
  let record: Array<string | undefined> = [];
  let cell = '';
  let wasQuoted = false;
  let inQuotes = false;
  let quoteSeen = false; // a quote inside a quoted cell: it closes the cell unless another one follows
  let length = 0;
  const endCell = () => { record.push(cell === '' && !wasQuoted ? undefined : cell); cell = ''; wasQuoted = false; };
  for await (const chunk of chunks) {
    for (const char of chunk) {
      if ((length += char.length) > maxRecordLength) throw new RecordsImportFileError('row_too_large', 'A row is too large to import.');
      if (inQuotes && quoteSeen) {
        quoteSeen = false;
        if (char === '"') { cell += '"'; continue; }
        inQuotes = false;
      }
      if (inQuotes) {
        if (char === '"') quoteSeen = true;
        else cell += char;
      } else if (char === '"' && cell === '') inQuotes = wasQuoted = true;
      else if (char === ',') endCell();
      else if (char === '\n') {
        endCell();
        yield record;
        record = [];
        length = 0;
      } else if (char !== '\r') cell += char;
    }
  }
  if (inQuotes && !quoteSeen) throw new RecordsImportFileError('file_unreadable', 'The file ends inside a quoted cell.');
  if (cell !== '' || wasQuoted || record.length > 0) { endCell(); yield record; }
}

export interface RecordsImportFileRow {
  rowNumber: number;
  values: Record<string, unknown>;
}

export async function* readRecordsImportFile(
  chunks: AsyncIterable<string>,
  fields: RecordsImportFields,
  limits: { maxRows: number; maxRowBytes: number },
): AsyncGenerator<RecordsImportFileRow> {
  const unreadable = (message: string) => new RecordsImportFileError('file_unreadable', message);
  let headers: string[] | undefined;
  let count = 0;
  for await (const cells of csvRecords(chunks, limits.maxRowBytes * 2)) {
    if (!headers) {
      headers = cells.map((header = '', index) => (index === 0 ? header.replace(/^\uFEFF/, '') : header));
      const unknown = headers.find((header) => header !== RECORDS_IMPORT_ROW_COLUMN && !Object.hasOwn(fields, header));
      if (unknown !== undefined || new Set(headers).size !== headers.length) {
        throw unreadable(`Unexpected column "${unknown ?? ''}" in the import file.`);
      }
      continue;
    }
    if (cells.length !== headers.length) throw unreadable(`Row ${count + 1} has ${cells.length} cells instead of ${headers.length}.`);
    if ((count += 1) > limits.maxRows) throw new RecordsImportFileError('too_many_rows', `A file can hold at most ${limits.maxRows} rows.`);
    const values: Record<string, unknown> = {};
    let rowNumber = count;
    headers.forEach((header, index) => {
      // PostgreSQL cannot store U+0000, and one such character must not refuse the whole file.
      const text = cells[index]?.replaceAll('\u0000', '');
      if (text === undefined) return;
      if (header === RECORDS_IMPORT_ROW_COLUMN) {
        if (/^\d{1,9}$/.test(text)) rowNumber = Number(text);
      } else if (fields[header] === 'text') values[header] = text;
      else if (text !== '') {
        try {
          values[header] = withoutNul(JSON.parse(text));
        } catch {
          throw unreadable(`Row ${count}: the cell for "${header}" cannot be read.`);
        }
      }
    });
    yield { rowNumber, values };
  }
  if (!headers) throw unreadable('The import file is empty.');
}

/** JSON can spell U+0000 as an escape, which only shows once it is parsed. */
function withoutNul(value: unknown): unknown {
  if (typeof value === 'string') return value.replaceAll('\u0000', '');
  if (Array.isArray(value)) return value.map(withoutNul);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutNul(item)]));
  }
  return value;
}
