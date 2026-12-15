import type { ProfitabilityMetricFields } from '../actions/profitabilityReportActions';

/** Qualifications shared by the live print view and scheduled attachments. */
export function profitabilityWarningItems(fields: ProfitabilityMetricFields, t: (key: string, options?: Record<string, unknown>) => string): string[] {
  return [
    fields.uncostedMinutes > 0 && t('contractReports.profitability.warnings.uncostedMinutes', {
      defaultValue: '{{hours}} uncosted hours',
      hours: (fields.uncostedMinutes / 60).toFixed(1),
    }),
    fields.unattributedMinutes > 0 && t('contractReports.profitability.warnings.unattributedMinutes', {
      defaultValue: '{{hours}} unattributed hours',
      hours: (fields.unattributedMinutes / 60).toFixed(1),
    }),
    fields.unapprovedMinutes > 0 && t('contractReports.profitability.warnings.unapprovedMinutes', {
      defaultValue: '{{hours}} unapproved hours included',
      hours: (fields.unapprovedMinutes / 60).toFixed(1),
    }),
    fields.zeroDurationEntryCount > 0 && t('contractReports.profitability.warnings.zeroDuration', {
      defaultValue: '{{count}} zero-duration entries',
      count: fields.zeroDurationEntryCount,
    }),
    fields.uncostedMaterialCount > 0 && t('contractReports.profitability.warnings.uncostedMaterials', {
      defaultValue: '{{count}} uncosted materials',
      count: fields.uncostedMaterialCount,
    }),
    fields.unconvertedRevenueCount > 0 && t('contractReports.profitability.warnings.unconvertedRevenue', {
      defaultValue: '{{count}} unconverted revenue rows',
      count: fields.unconvertedRevenueCount,
    }),
    fields.materialCurrencyMismatchCount > 0 && t('contractReports.profitability.warnings.materialCurrencyMismatch', {
      defaultValue: '{{count}} material currency mismatches',
      count: fields.materialCurrencyMismatchCount,
    }),
  ].filter(Boolean) as string[];
}
