export interface CSVParseResult<T> {
  data: T[];
  errors: string[];
}

export interface CSVParseOptions {
  header?: boolean;
  delimiter?: string;
}

export function parseCSV(text: string, options?: CSVParseOptions): string[][] | Record<string, string>[] {
  const delimiter = options?.delimiter ?? detectDelimitedColumns(text, [',', ';', '\t']);
  const rawRows = splitCsvRecords(text, { delimiter }).rows;

  if (options?.header && rawRows.length > 0) {
    const headers = rawRows[0];
    const dataRows = rawRows.slice(1);
    return dataRows.map(row => {
      const obj: Record<string, string> = {};
      headers.forEach((header, index) => {
        obj[header] = row[index] ?? '';
      });
      return obj;
    });
  }

  return rawRows;
}

const SAMPLED_RECORDS = 50;

/**
 * The separator that splits the header row, and splits most of the first rows into as many cells as the header has.
 * Separators inside quotes do not count. A file with one column, or one that leaves the choice open, reads as commas.
 */
export function detectDelimitedColumns<Delimiter extends string>(
  text: string,
  candidates: readonly Delimiter[],
  preferWider = false,
): Delimiter | ',' {
  const lineEnd = text.includes('\n') ? '\n' : '\r'; // Excel for Mac can end its rows with a lone carriage return
  const records: number[][] = [];
  let counts = candidates.map(() => 0);
  let hasContent = false;
  let insideQuotes = false;
  let atCellStart = true;
  const finishRecord = () => {
    if (hasContent || counts.some((count) => count > 0)) records.push(counts);
    counts = candidates.map(() => 0);
    hasContent = false;
    atCellStart = true;
  };
  for (let i = 0; i < text.length && records.length < SAMPLED_RECORDS; i++) {
    const char = text[i];
    if (insideQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') i++;
        else insideQuotes = false;
      }
      continue;
    }
    if (char === lineEnd) {
      finishRecord();
      continue;
    }
    const candidate = candidates.indexOf(char as Delimiter);
    if (candidate >= 0) {
      counts[candidate]++;
      atCellStart = true;
    } else if (char === '"' && atCellStart) {
      insideQuotes = true;
      hasContent = true;
      atCellStart = false;
    } else if (char.trim()) {
      hasContent = true;
      atCellStart = false;
    }
  }
  // The text may stop in the middle of a record, which then says nothing. A header row alone still does.
  if (records.length < SAMPLED_RECORDS) finishRecord();

  const [header] = records;
  let best = { delimiter: ',' as Delimiter | ',', share: 0, columns: 0 };
  for (const [index, delimiter] of candidates.entries()) {
    const columns = header?.[index] ?? 0;
    if (columns === 0) continue;
    const share = records.filter((record) => record[index] === columns).length / records.length;
    if (share > best.share || (preferWider && share === best.share && columns > best.columns)) best = { delimiter, share, columns };
  }
  return best.delimiter;
}

export interface CsvRecords {
  rows: string[][];
  /** Position of each row in the file, as a spreadsheet counts it: the first record is 1, blank ones count too. */
  rowNumbers: number[];
  /** The record holding a quote that is never closed. */
  openQuoteRow?: number;
}

export interface CsvRecordOptions {
  delimiter?: string;
  /**
   * Keep a quote inside an unquoted cell (`6" cable`) as text. By default such a quote opens a quoted section, as
   * `parseCSV` always did.
   */
  literalInnerQuotes?: boolean;
}

/** Splits CSV text into its records. Records without any content are left out. */
export function splitCsvRecords(text: string, options: CsvRecordOptions = {}): CsvRecords {
  const { delimiter = ',', literalInnerQuotes = false } = options;
  const lineEnd = text.includes('\n') ? '\n' : '\r';
  const rows: string[][] = [];
  const rowNumbers: number[] = [];
  let recordNumber = 1;
  let openQuoteRow = 1;
  let currentRow: string[] = [];
  let currentValue = '';
  let insideQuotes = false;
  // Quoting is how a CSV author marks a literal value, so a quoted field keeps
  // its leading and trailing spaces. Unquoted fields stay trimmed, which is what
  // hand-edited exports rely on ("name, email" headers, padded columns).
  let currentFieldQuoted = false;

  const finishField = (): string => {
    const value = currentFieldQuoted ? currentValue : currentValue.trim();
    currentValue = '';
    currentFieldQuoted = false;
    return value;
  };

  const finishRow = () => {
    if (currentValue || currentFieldQuoted || currentRow.length > 0) {
      currentRow.push(finishField());
      if (currentRow.some(cell => cell)) { // Skip empty rows
        rows.push(currentRow);
        rowNumbers.push(recordNumber);
      }
      currentRow = [];
    }
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const nextChar = text[i + 1];

    if (char === '"' && (insideQuotes || !literalInnerQuotes || (currentValue === '' && !currentFieldQuoted))) {
      if (insideQuotes && nextChar === '"') {
        // Handle escaped quotes
        currentValue += '"';
        i++; // Skip next quote
      } else {
        // Toggle quote state
        insideQuotes = !insideQuotes;
        currentFieldQuoted = true;
        if (insideQuotes) openQuoteRow = recordNumber;
      }
    } else if (char === delimiter && !insideQuotes) {
      // End of field
      currentRow.push(finishField());
    } else if (char === lineEnd && !insideQuotes) {
      // End of row
      finishRow();
      recordNumber++;
    } else if (char === '\r' && !insideQuotes) {
      // Skip carriage return
      continue;
    } else {
      currentValue += char;
    }
  }

  // Handle last row if it doesn't end with newline
  finishRow();

  return { rows, rowNumbers, ...(insideQuotes ? { openQuoteRow } : {}) };
}

// LEVERAGE: pattern duplicate-code — csvParser exists verbatim at packages/core/src/lib/csvParser.ts and server/src/lib/utils/csvParser.ts; both must be patched in lock-step
export function unparseCSV(data: any[], fields: string[]): string {
  const escapeField = (field: unknown): string => {
    // Only absent values become blank. `|| ''` would also blank a numeric 0 and a
    // boolean false, erasing the difference between "zero" and "not recorded".
    let stringField = field === null || field === undefined ? '' : String(field);

    // Guard against CSV injection: a leading =, +, -, @, tab or CR makes Excel
    // and Google Sheets evaluate the cell as a formula when the export is opened.
    // Matches the guard the ticket and project-task exporters already apply.
    if (/^[=+\-@\t\r]/.test(stringField)) {
      stringField = `'${stringField}`;
    }

    if (stringField.includes(',') || stringField.includes('"') || stringField.includes('\n') || stringField.includes('\r')) {
      return `"${stringField.replace(/"/g, '""')}"`;
    }
    return stringField;
  };

  const rows = [
    fields.join(','),
    ...data.map((row):string =>
      fields.map((field):string=> escapeField(row[field])).join(',')
    )
  ];

  return rows.join('\n');
}

export function validateCSVHeaders(headers: string[], requiredFields: string[]): string[] {
  const errors: string[] = [];
  const missingFields = requiredFields.filter(
    field => !headers.some(header => header.toLowerCase() === field.toLowerCase())
  );

  if (missingFields.length > 0) {
    errors.push(`Missing required fields: ${missingFields.join(', ')}`);
  }

  return errors;
}
