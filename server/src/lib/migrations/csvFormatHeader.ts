import { CSV_DELIMITERS, CSV_ENCODINGS, type CsvFormat } from '@alga-psa/core/csvFile';

/** Carries what the operator corrected in how a CSV file is read; the rest is detected. */
export const CSV_FORMAT_HEADER = 'x-amp-csv-format';

const ALLOWED: Record<keyof CsvFormat, readonly string[]> = {
  encoding: CSV_ENCODINGS,
  delimiter: [...CSV_DELIMITERS, '|'],
  decimalMark: ['point', 'comma'],
};

export const csvFormatHeader = (chosen: Partial<CsvFormat>): Record<string, string> =>
  Object.keys(chosen).length > 0 ? { [CSV_FORMAT_HEADER]: encodeURIComponent(JSON.stringify(chosen)) } : {};

/** Undefined when the header is absent. Throws when it holds anything a CSV file cannot be read as. */
export function readCsvFormatHeader(request: Request): Partial<CsvFormat> | undefined {
  const raw = request.headers.get(CSV_FORMAT_HEADER);
  if (!raw) return undefined;
  const parsed: unknown = JSON.parse(decodeURIComponent(raw));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || !Object.entries(parsed).every(([key, value]) => Object.hasOwn(ALLOWED, key) && ALLOWED[key as keyof CsvFormat].includes(value))) {
    throw new Error('AMP_SPREADSHEET_INVALID');
  }
  return parsed as Partial<CsvFormat>;
}
