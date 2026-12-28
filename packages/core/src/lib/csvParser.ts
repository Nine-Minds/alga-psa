export interface CSVParseResult<T> {
  data: T[];
  errors: string[];
}

export interface CSVParseOptions {
  header?: boolean;
}

export function parseCSV(text: string, options?: CSVParseOptions): string[][] | Record<string, string>[] {
  const rawRows = splitCsvRecords(text).rows;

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
    } else if (char === '\n' && !insideQuotes) {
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

const FORMULA_LEAD = /^(?:[=+@\t\r-]|[ \t\r]+[=+@-])/;
const DECIMAL = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i;

export function neutralizeCsvInjection(text: string): string {
  return FORMULA_LEAD.test(text) ? `'${text}` : text;
}

export interface CsvCellOptions {
  numeric?: boolean;
  quote?: 'always' | 'whitespace';
}

export function serializeCsvCell(value: unknown, { numeric, quote }: CsvCellOptions = {}): string {
  let text = value == null ? '' : String(value);
  const numberColumn = numeric ?? (typeof value === 'number' && Number.isFinite(value));
  if (numberColumn && text !== '') {
    if (!DECIMAL.test(text) || !Number.isFinite(Number(text))) throw new Error('Invalid CSV decimal');
  } else {
    text = neutralizeCsvInjection(text);
  }
  return quoteCsvText(text, quote);
}

function quoteCsvText(text: string, quote?: CsvCellOptions['quote']): string {
  return (quote === 'always' || /[",\n\r]/.test(text) || (quote === 'whitespace' && /^\s|\s$/.test(text)))
    ? `"${text.replaceAll('"', '""')}"`
    : text;
}

/** Encodes machine-replay input without changing field values. */
export function serializeCsvReplay(
  data: readonly Record<string, string>[],
  fields: readonly string[],
): string {
  return [
    fields.map(field => quoteCsvText(field)).join(','),
    ...data.map(row => fields.map(field => quoteCsvText(row[field] ?? '', 'whitespace')).join(',')),
  ].join('\n');
}

export function serializeCsvRow(
  row: readonly unknown[],
  options: { numericColumns?: readonly number[]; quote?: CsvCellOptions['quote'] } = {},
): string {
  return row.map((value, index) => serializeCsvCell(value, {
    numeric: options.numericColumns?.includes(index) || undefined,
    quote: options.quote,
  })).join(',');
}

export function unparseCSV(
  data: readonly object[],
  fields: readonly string[],
  numericFields: readonly string[] = [],
): string {
  const numericColumns = fields.flatMap((field, index) => numericFields.includes(field) ? [index] : []);
  return [
    serializeCsvRow(fields),
    ...data.map((row) => serializeCsvRow(fields.map((field) => (row as Record<string, unknown>)[field]), { numericColumns })),
  ].join('\n');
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
