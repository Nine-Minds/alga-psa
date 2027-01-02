import type { ProfitabilityMetricFields } from '../actions/profitabilityReportActions';

/** Qualifications shared by the live print view and scheduled attachments. */
export function profitabilityWarningItems(fields: ProfitabilityMetricFields, t: (key: string, options?: Record<string, unknown>) => string, locale = 'en'): string[] {
  const number = (value: number, digits = 0) => new Intl.NumberFormat(locale === 'xx' || locale === 'yy' ? 'en' : locale, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
  // A counter the server withheld is `null` and raises no warning.
  return [
    fields.uncostedMinutes !== null && fields.uncostedMinutes > 0 && t('contractReports.profitability.warnings.uncostedMinutes', {
      defaultValue: '{{hours}} uncosted hours',
      hours: number(fields.uncostedMinutes / 60, 1),
    }),
    fields.unattributedMinutes > 0 && t('contractReports.profitability.warnings.unattributedMinutes', {
      defaultValue: '{{hours}} unattributed hours',
      hours: number(fields.unattributedMinutes / 60, 1),
    }),
    fields.unapprovedMinutes > 0 && t('contractReports.profitability.warnings.unapprovedMinutes', {
      defaultValue: '{{hours}} unapproved hours included',
      hours: number(fields.unapprovedMinutes / 60, 1),
    }),
    fields.zeroDurationEntryCount > 0 && t('contractReports.profitability.warnings.zeroDuration', {
      defaultValue: '{{formattedCount}} zero-duration entries',
      count: fields.zeroDurationEntryCount,
      formattedCount: number(fields.zeroDurationEntryCount),
    }),
    fields.uncostedMaterialCount !== null && fields.uncostedMaterialCount > 0 && t('contractReports.profitability.warnings.uncostedMaterials', {
      defaultValue: '{{formattedCount}} uncosted materials',
      count: fields.uncostedMaterialCount,
      formattedCount: number(fields.uncostedMaterialCount),
    }),
    fields.unconvertedRevenueCount > 0 && t('contractReports.profitability.warnings.unconvertedRevenue', {
      defaultValue: '{{formattedCount}} unconverted revenue rows',
      count: fields.unconvertedRevenueCount,
      formattedCount: number(fields.unconvertedRevenueCount),
    }),
    fields.materialCurrencyMismatchCount !== null && fields.materialCurrencyMismatchCount > 0 && t('contractReports.profitability.warnings.materialCurrencyMismatch', {
      defaultValue: '{{formattedCount}} material currency mismatches',
      count: fields.materialCurrencyMismatchCount,
      formattedCount: number(fields.materialCurrencyMismatchCount),
    }),
  ].filter(Boolean) as string[];
}
