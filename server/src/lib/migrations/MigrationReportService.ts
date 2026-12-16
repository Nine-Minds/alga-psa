import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { migrationDiagnosticMessage } from '@/components/settings/migrations/migrationUi';
import type { PreflightResult } from './types';

export * from '@alga-psa/jobs/lib/migrations/MigrationReportService';

export async function preflightCsvRows(report: PreflightResult) {
  const { t } = await getServerTranslation(undefined, 'msp/settings');
  return [
    ...report.issues.map(issue => ({
      severity: issue.severity,
      code: issue.code,
      entity_type: issue.entityType ?? '',
      record_count: issue.recordCount ?? '',
      message: migrationDiagnosticMessage(issue, t),
    })),
    ...exclusionRows(report, t),
  ];
}

/** The record CSV also includes exclusions, but has its own per-record columns. */
export async function preflightExclusionRows(report: PreflightResult | null) {
  if (!report?.excludedRecordTypes?.length) return [];
  const { t } = await getServerTranslation(undefined, 'msp/settings');
  return exclusionRows(report, t);
}

function exclusionRows(report: PreflightResult, t: Awaited<ReturnType<typeof getServerTranslation>>['t']) {
  return (report.excludedRecordTypes ?? []).map(({ type, atSource }) => ({
    severity: 'info',
    code: 'RECORD_TYPE_EXCLUDED',
    entity_type: type,
    record_count: atSource,
    message: t('importExport.migration.pull.feedState.excluded', { defaultValue: 'Excluded by operator' }),
  }));
}
