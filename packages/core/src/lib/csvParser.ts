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
  const sample = new DelimitedColumnSample(candidates, preferWider);
  sample.push(text);
  return sample.finish();
}

/** Counts complete records across chunks without storing their contents. */
export class DelimitedColumnSample<Delimiter extends string> {
  private readonly records: number[][] = [];
  /** Records of nothing but separators. They decide only when no record has content. */
  private readonly separatorRecords: number[][] = [];
  private counts: number[];
  private hasContent = false;
  private insideQuotes = false;
  private afterQuote = false;
  private atCellStart = true;
  private initialCr = false;
  newline?: '\n' | '\r' | '\r\n';

  constructor(private readonly candidates: readonly Delimiter[], private readonly preferWider = false) {
    this.counts = candidates.map(() => 0);
  }

  get complete(): boolean {
    return this.records.length >= SAMPLED_RECORDS;
  }

  push(text: string): void {
    for (let i = 0; i < text.length && !this.complete; i++) {
      const char = text[i];
      if (this.initialCr) {
        this.initialCr = false;
        if (char === '\n') {
          this.newline = '\r\n';
          continue;
        }
      }
      if (this.afterQuote) {
        this.afterQuote = false;
        if (char === '"') continue;
        this.insideQuotes = false;
      }
      if (this.insideQuotes) {
        this.afterQuote = char === '"';
        continue;
      }
      if (!this.newline && (char === '\r' || char === '\n')) {
        this.newline = char;
        this.initialCr = char === '\r';
        this.finishRecord();
        continue;
      }
      if (char === (this.newline === '\r' ? '\r' : '\n')) {
        this.finishRecord();
        continue;
      }
      const candidate = this.candidates.indexOf(char as Delimiter);
      if (candidate >= 0) {
        this.counts[candidate]++;
        this.atCellStart = true;
      } else if (char === '"' && this.atCellStart) {
        this.insideQuotes = true;
        this.hasContent = true;
        this.atCellStart = false;
      } else if (char.trim()) {
        this.hasContent = true;
        this.atCellStart = false;
      }
    }
  }

  /** EOF completes a final record even without a line ending. */
  finish(): Delimiter | ',' {
    if (!this.complete) this.finishRecord();
    const records = this.records.length > 0 ? this.records : this.separatorRecords;
    const [header] = records;
    let best = { delimiter: ',' as Delimiter | ',', consistent: 0, columns: 0 };
    for (const [index, delimiter] of this.candidates.entries()) {
      const columns = header?.[index] ?? 0;
      if (columns === 0) continue;
      const consistent = records.filter(record => record[index] === columns).length;
      if (consistent > best.consistent || (this.preferWider && consistent === best.consistent && columns > best.columns)) {
        best = { delimiter, consistent, columns };
      }
    }
    return best.delimiter;
  }

  private finishRecord(): void {
    if (this.hasContent) {
      this.records.push(this.counts);
    } else if (this.separatorRecords.length < SAMPLED_RECORDS && this.counts.some(count => count > 0)) {
      this.separatorRecords.push(this.counts);
    }
    this.counts = this.candidates.map(() => 0);
    this.hasContent = false;
    this.atCellStart = true;
  }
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
