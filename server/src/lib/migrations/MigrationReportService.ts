import type { PreflightResult } from './types';

export * from '@alga-psa/jobs/lib/migrations/MigrationReportService';

/** Excluded types have no staged rows, so both preflight CSVs add one row per type. */
export function exclusionCsvRows(report: PreflightResult | null) {
  return (report?.excludedRecordTypes ?? []).map(({ type, atSource }) => ({
    severity: 'info',
    code: 'RECORD_TYPE_EXCLUDED',
    entity_type: type,
    record_count: atSource ?? '',
    message: 'Excluded by operator',
  }));
}
