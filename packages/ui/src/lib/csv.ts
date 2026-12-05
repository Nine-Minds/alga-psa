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

/** Quote only when the value would otherwise break the row, and double any embedded quote. */
export function csvCell(value: CsvCell): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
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
