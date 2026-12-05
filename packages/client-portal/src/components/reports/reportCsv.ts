/**
 * CSV download for the portal's fixed reports.
 *
 * Same shape as the MSP audit export (quoted cells, doubled quotes, a BOM so
 * Excel reads UTF-8, and a blob URL that outlives the click): revoking in the
 * same tick cancels the download the browser was only just handed.
 */

/** One CSV cell: quoted, with embedded quotes doubled. */
export function csvCell(value: string | number | null | undefined): string {
  const text = value == null ? '' : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

export function csvRow(values: Array<string | number | null | undefined>): string {
  return values.map(csvCell).join(',');
}

export function downloadCsv(filename: string, header: Array<string>, rows: string[][]): void {
  const csv = [csvRow(header), ...rows.map((row) => row.join(','))].join('\r\n');
  const url = URL.createObjectURL(new Blob([`\ufeff${csv}`], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
