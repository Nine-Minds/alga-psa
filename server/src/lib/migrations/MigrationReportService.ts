import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { translateMigrationMessage } from '@/components/settings/migrations/migrationMessages';
import { migrationDiagnosticMessage } from '@/components/settings/migrations/migrationUi';
import type { AmpExclusionRecord } from '@alga-psa/migration-spec';
import type { PreflightResult } from './types';

export * from '@alga-psa/jobs/lib/migrations/MigrationReportService';

export async function outcomeCsvFormatter() {
  const { t } = await getServerTranslation(undefined, 'msp/settings');
  return (messages: string[]) => messages.map(message => translateMigrationMessage(message, t)).join('; ');
}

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
export async function preflightRecordCsvFormatter(report: PreflightResult | null) {
  const { t } = await getServerTranslation(undefined, 'msp/settings');
  return {
    excluded: report ? exclusionRows(report, t) : [],
    validationErrors(entityType: string, raw: unknown) {
      let errors = raw;
      if (typeof raw === 'string') {
        try { errors = JSON.parse(raw); } catch { return raw; }
      }
      if (!Array.isArray(errors)) return errors;
      return errors.map(issue => {
        if (typeof issue?.code !== 'string' || typeof issue.message !== 'string') return issue;
        const message = migrationDiagnosticMessage({ entityType, recordCount: 1, ...issue }, t);
        return { ...issue, message };
      });
    },
  };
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

/** Resolve the operator's locale once for the whole attachment download. */
export async function attachmentCsvFormatter() {
  const { t } = await getServerTranslation(undefined, 'msp/settings');
  return (row: AmpExclusionRecord) => {
    if (row.reason !== 'attachment_unreadable') return row;
    const params = attachmentParams(row.detail);
    return params ? { ...row, detail: t('importExport.migration.conversion.attachmentUnavailable', params) } : row;
  };
}

function attachmentParams(detail: string) {
  if (detail.startsWith('{')) {
    try {
      const value = JSON.parse(detail);
      if (value.code !== 'ATTACHMENT_UNREADABLE') return;
      const { ticket, name, size } = value.params ?? {};
      if (typeof ticket === 'string' && typeof name === 'string' && typeof size === 'string') {
        return { ticket, name, size };
      }
    } catch { /* Other producers may store arbitrary text. */ }
    return;
  }
  // Older connector packages persisted this fixed English description.
  const legacy = /^Ticket (.+?) — (.*) \((\d+) bytes\)\. File contents unavailable\.$/.exec(detail);
  if (legacy) return { ticket: legacy[1], name: legacy[2], size: legacy[3] };
}
