import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import type { SpendByProfileResult } from '../actions/billingProfileReportActions';
type Translator = (key: string, options?: Record<string, unknown>) => string;

/**
 * The spend table as a document: a row per billing profile with its charges, net, tax and total, the
 * part that only landed there because nothing claimed it, and the prior period when the comparison is
 * on. Pure, so the export can be asserted without a browser.
 */
export function buildSpendByProfileCsv(
  result: SpendByProfileResult,
  range: { start: string; end: string },
  t: Translator,
): CsvDocument {
  const priorTotalByProfileId = new Map(
    (result.comparison?.rows ?? []).map((row) => [row.billingProfileId, row.total] as const),
  );

  const headers = [
    t('spendByProfile.columns.profile', { defaultValue: 'Billing profile' }),
    t('spendByProfile.columns.charges', { defaultValue: 'Charges' }),
    t('spendByProfile.columns.net', { defaultValue: 'Net' }),
    t('spendByProfile.columns.tax', { defaultValue: 'Tax' }),
    t('spendByProfile.columns.total', { defaultValue: 'Total' }),
    t('msp/billing:spendByProfile.columns.unattributed', { defaultValue: 'Fell back to default' }),
  ];
  if (result.comparison) {
    headers.push(t('spendByProfile.columns.priorTotal', { defaultValue: 'Prior period total' }));
  }

  const rows = result.rows.map((row) => {
    const cells = [
      row.profileName,
      String(row.chargeCount),
      (row.netAmount / 100).toFixed(2),
      (row.taxAmount / 100).toFixed(2),
      (row.total / 100).toFixed(2),
      (row.clientDefaultFallbackAmount / 100).toFixed(2),
    ];
    if (result.comparison) {
      cells.push(((priorTotalByProfileId.get(row.billingProfileId) ?? 0) / 100).toFixed(2));
    }
    return cells;
  });

  return {
    filename: csvFilename(['spend-by-billing-profile', range.start, 'to', range.end]),
    sections: [{ headers, rows, numericColumns: headers.slice(1).map((_, index) => index + 1) }],
  };
}
