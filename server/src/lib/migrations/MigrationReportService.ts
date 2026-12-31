import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import type { PreflightResult } from './types';

export * from '@alga-psa/jobs/lib/migrations/MigrationReportService';

/** Excluded types have no staged rows, so both preflight CSVs add one row per type. */
export async function exclusionCsvRows(report: PreflightResult | null) {
  if (!report?.excludedRecordTypes?.length) return [];
  const { t } = await getServerTranslation(undefined, 'msp/settings');
  return report.excludedRecordTypes.map(({ type, atSource }) => ({
    severity: 'info',
    code: 'RECORD_TYPE_EXCLUDED',
    entity_type: type,
    record_count: atSource ?? '',
    message: t('importExport.migration.pull.feedState.excluded', { defaultValue: 'Excluded by operator' }),
  }));
}
