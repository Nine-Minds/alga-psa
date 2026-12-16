import { csvLine as csvRow } from '@alga-psa/ui/lib/csv';

/**
 * The neutral shape every schedulable report renders into, and the two
 * renderers (print HTML for the PDF, CSV for the spreadsheet attachment).
 *
 * A new report declares how to fill a {@link ReportDocument}; it never writes
 * HTML or CSV of its own, so the attachments of every report look alike and a
 * rendering fix lands once. Pure — no DB, no server imports — so both
 * renderers are unit testable.
 */

export interface ReportMetric {
  label: string;
  value: string | number;
}

/** Keep spreadsheet amounts numeric while retaining their currency for print. */
export interface ReportMoneyCell {
  amount: string | number;
  currencyCode: string;
}

export interface ReportTable {
  title: string;
  columns: string[];
  rows: Array<Array<string | number | ReportMoneyCell>>;
  /** Shown instead of the body when `rows` is empty. */
  emptyMessage: string;
}

export interface ReportDocument {
  title: string;
  locale?: string;
  /** The window the numbers cover, already localized. */
  subtitle: string;
  metrics: ReportMetric[];
  tables: ReportTable[];
  /** Derivation caveats the report wants disclosed; rendered under the tables. */
  notes?: string[];
}

function escapeHtml(value: string | number): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * A self-contained print document. No external stylesheet, font or image: the
 * renderer loads it with `setContent` into an isolated page that reaches
 * nothing, so everything it needs has to be in the string.
 */
export function renderReportHtml(document: ReportDocument): string {
  const displayCell = (cell: string | number | ReportMoneyCell): string | number =>
    typeof cell === 'object'
      ? new Intl.NumberFormat(document.locale ?? 'en', { style: 'currency', currency: cell.currencyCode }).format(Number(cell.amount))
      : typeof cell === 'number' ? new Intl.NumberFormat(document.locale === 'xx' || document.locale === 'yy' ? 'en' : document.locale ?? 'en', { maximumFractionDigits: 20 }).format(cell) : cell;
  const metrics = document.metrics
    .map(
      (metric) => `
        <td class="metric">
          <span class="metric-label">${escapeHtml(metric.label)}</span>
          <span class="metric-value">${escapeHtml(displayCell(metric.value))}</span>
        </td>`,
    )
    .join('');

  const tables = document.tables
    .map((table) => {
      const head = table.columns.map((column) => `<th>${escapeHtml(column)}</th>`).join('');
      const body = table.rows.length
        ? table.rows
            .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(displayCell(cell))}</td>`).join('')}</tr>`)
            .join('')
        : `<tr><td class="empty" colspan="${Math.max(table.columns.length, 1)}">${escapeHtml(table.emptyMessage)}</td></tr>`;
      return `
      <section>
        <h2>${escapeHtml(table.title)}</h2>
        <table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>
      </section>`;
    })
    .join('');

  const notes = document.notes?.length
    ? `<section class="notes"><ul>${document.notes.map((note) => `<li>${escapeHtml(note)}</li>`).join('')}</ul></section>`
    : '';

  return `<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>${escapeHtml(document.title)}</title>
    <style>
      body { font-family: Helvetica, Arial, sans-serif; color: #111827; font-size: 11px; margin: 0; }
      h1 { font-size: 18px; margin: 0 0 4px; }
      h2 { font-size: 13px; margin: 18px 0 6px; }
      .subtitle { color: #6b7280; margin: 0 0 14px; }
      table { width: 100%; border-collapse: collapse; }
      th, td { border-bottom: 1px solid #e5e7eb; padding: 5px 6px; text-align: left; vertical-align: top; }
      th { background: #f3f4f6; font-weight: 600; }
      .metrics td { border: 1px solid #e5e7eb; padding: 8px; width: 20%; }
      .metric-label { display: block; color: #6b7280; font-size: 9px; text-transform: uppercase; }
      .metric-value { display: block; font-size: 15px; font-weight: 600; margin-top: 2px; }
      .empty { color: #6b7280; font-style: italic; }
      .notes { color: #6b7280; font-size: 10px; }
      section { page-break-inside: auto; }
      tr { page-break-inside: avoid; }
    </style>
  </head>
  <body>
    <h1>${escapeHtml(document.title)}</h1>
    <p class="subtitle">${escapeHtml(document.subtitle)}</p>
    ${metrics ? `<table class="metrics"><tbody><tr>${metrics}</tr></tbody></table>` : ''}
    ${tables}
    ${notes}
  </body>
</html>`;
}

/**
 * One CSV holding the whole document: the summary metrics first, then each
 * table under its own title, blank-line separated. Spreadsheets open it, and a
 * reader can still tell the sections apart.
 */
export function renderReportCsv(document: ReportDocument): string {
  const lines: string[] = [csvRow([document.title]), csvRow([document.subtitle]), ''];

  if (document.metrics.length) {
    lines.push(csvRow(document.metrics.map((metric) => metric.label)));
    lines.push(csvRow(document.metrics.map((metric) => metric.value)));
    lines.push('');
  }

  for (const table of document.tables) {
    lines.push(csvRow([table.title]));
    lines.push(csvRow(table.columns));
    if (table.rows.length) {
      for (const row of table.rows) lines.push(csvRow(row.map((cell) => typeof cell === 'object' ? cell.amount : cell)));
    } else {
      lines.push(csvRow([table.emptyMessage]));
    }
    lines.push('');
  }

  if (document.notes?.length) {
    for (const note of document.notes) lines.push(csvRow([note]));
  }

  return `${lines.join('\n').trimEnd()}\n`;
}
