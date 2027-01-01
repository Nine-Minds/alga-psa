/**
 * CSV for reports: one escaper, one download, one shape.
 *
 * A report hands back the rows it is showing — section headings included, because a report is usually
 * several tables and a reader opening the file needs to see which is which. Kept pure apart from
 * `downloadCsv`, so a report's CSV can be asserted in a test without a browser.
 */

export type CsvCell = string | number | null | undefined;
export type CsvRow = readonly CsvCell[];

/** A titled block of rows: the title becomes its own line, then the header row, then the body. */
export interface CsvSection {
  title?: string;
  headers?: readonly string[];
  rows: readonly CsvRow[];
}

export interface CsvDocument {
  /** Without the `.csv` suffix; `downloadCsv` adds it. */
  filename: string;
  sections: readonly CsvSection[];
}

/**
 * A leading =, +, -, @, tab or CR makes Excel and Google Sheets evaluate the cell as a formula when
 * the file is opened, so a CSAT comment typed as `=HYPERLINK(...)` would run on the reader's machine.
 */
const FORMULA_LEAD = /^[=+\-@\t\r]/;

/**
 * A value that is only a number evaluates to itself, so it is no formula — and a negative margin or
 * a write-off has to stay a number the reader can sum, whether it arrives as a number or as the
 * string Postgres hands back for a numeric column.
 */
const PLAIN_NUMBER = /^[+-]?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$/;

/**
 * Quote only when the value would otherwise break the row, double any embedded quote, and prefix a
 * formula-looking value with a single quote — the same injection guard the ticket and project-task
 * exporters apply — so no report cell can execute in a spreadsheet.
 */
export function csvCell(value: CsvCell): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (FORMULA_LEAD.test(text) && !PLAIN_NUMBER.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvLine(row: CsvRow): string {
  return row.map(csvCell).join(',');
}

/** The document as CSV text: sections separated by a blank line, so they read as separate tables. */
export function toCsv(document: CsvDocument): string {
  const blocks = document.sections.map((section) => {
    const lines: string[] = [];
    if (section.title) lines.push(csvLine([section.title]));
    if (section.headers) lines.push(csvLine(section.headers));
    for (const row of section.rows) lines.push(csvLine(row));
    return lines.join('\n');
  });
  return blocks.filter((block) => block.length > 0).join('\n\n');
}

/** A filename-safe slug, so a translated report title cannot produce an unopenable file. */
export function csvFilename(parts: readonly (string | null | undefined)[]): string {
  return (
    parts
      .filter((part): part is string => !!part && part.trim().length > 0)
      .join('-')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'report'
  );
}

/** Save the document as a file. Browser-only; callers are click handlers. */
export function downloadCsv(document_: CsvDocument): void {
  // A BOM, so Excel opens UTF-8 report names (client names, service names) as text rather than mojibake.
  const blob = new Blob([`\uFEFF${toCsv(document_)}`], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', `${document_.filename}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
