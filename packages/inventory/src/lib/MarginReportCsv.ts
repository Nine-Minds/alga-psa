import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import type { MarginReport as MarginReportData } from '../actions';
type InventoryTranslator = (key: string, fallback: string) => string;

/** The window's margin as CSV: the four totals, then a row per product. Cents and percents, not money text. */
export function buildMarginCsv(
  report: MarginReportData,
  window: { from: string; to: string },
  t: InventoryTranslator,
): CsvDocument {
  return {
    filename: csvFilename(['margin-report', window.from, window.to]),
    sections: [
      {
        title: t('margin.title', 'Margin report'),
        headers: [
          t('margin.metrics.revenue', 'Revenue'),
          t('margin.metrics.cogs', 'COGS'),
          t('margin.metrics.margin', 'Margin'),
          t('margin.metrics.marginPct', 'Margin %'),
        ],
        rows: [[
          report.total_revenue_cents,
          report.total_cogs_cents,
          report.total_margin_cents,
          report.total_margin_pct ?? '',
        ]],
      },
      {
        // Same columns the print layout uses, so the file and the paper agree.
        headers: [
          t('margin.columns.product', 'Product'),
          t('margin.columns.qtySold', 'Qty sold'),
          t('margin.columns.revenue', 'Revenue'),
          t('margin.columns.cogs', 'COGS'),
          t('margin.columns.margin', 'Margin'),
          t('margin.columns.marginPct', 'Margin %'),
        ],
        rows: (report.rows ?? []).map((row) => [
          [row.service_name, row.sku].filter(Boolean).join(' · '),
          Number(row.qty_sold ?? 0),
          row.revenue_cents,
          row.cogs_cents,
          row.margin_cents,
          row.margin_pct ?? '',
        ]),
      },
    ],
  };
}
