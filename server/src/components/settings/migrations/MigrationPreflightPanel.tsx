'use client';

import { MigrationExclusions } from './MigrationRecordTypePicker';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import Spinner from '@alga-psa/ui/components/Spinner';
import {
  executeMigrationJob,
  getMigrationPreflightReport,
  getMigrationReportCsv,
  preflightMigrationJob,
} from '@/lib/migrations/migrationActions';
import type { MigrationJobDetails, PreflightIssue, PreflightResult } from '@/lib/migrations/types';
import MigrationCarriedSummary from './MigrationCarriedSummary';
import MigrationPreflightRecordsSection from './MigrationPreflightRecordsSection';
import {
  downloadTextFile,
  formatMigrationTimestamp,
  migrationEntityLabel,
  migrationDiagnosticMessage,
  migrationDisplayErrorMessage,
  migrationUploadErrorCopy,
  type MigrationDisplayError,
} from './migrationUi';

interface MigrationPreflightPanelProps {
  details: MigrationJobDetails;
  /** Called after preflight or execute changes the job's state. */
  onStateChanged: () => Promise<void> | void;
}

/**
 * Dry-run validation of the staged package against the tenant and the saved
 * configuration. The migration can only run from a clean (`ready`) preflight —
 * blocking issues always disable the run button.
 */
const MigrationPreflightPanel = ({ details, onStateChanged }: MigrationPreflightPanelProps): React.JSX.Element => {
  const { t, i18n } = useTranslation('msp/settings');
  const [report, setReport] = useState<PreflightResult | null>(null);
  const [isLoadingReport, setIsLoadingReport] = useState(true);
  const [loadError, setLoadError] = useState<MigrationDisplayError | null>(null);
  const [isPreflighting, setIsPreflighting] = useState(false);
  const [isExecuting, setIsExecuting] = useState(false);
  const [actionError, setActionError] = useState<MigrationDisplayError | null>(null);
  const [isDownloading, setIsDownloading] = useState(false);
  const [jobConflictCount, setJobConflictCount] = useState<number | null>(null);
  const [isRecordActionBusy, setIsRecordActionBusy] = useState(false);
  const [recordsRefreshCounter, setRecordsRefreshCounter] = useState(0);

  useEffect(() => {
    setJobConflictCount(null);
  }, [details.migrationJobId, details.preflightedAt]);

  useEffect(() => {
    let cancelled = false;
    setIsLoadingReport(true);
    setLoadError(null);

    getMigrationPreflightReport(details.migrationJobId)
      .then((loaded) => {
        if (!cancelled) {
          setReport(loaded);
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setLoadError({ error, key: 'importExport.migration.preflight.errors.loadReport', defaultValue: 'Failed to load the preflight report.' });
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingReport(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [details.migrationJobId, details.preflightedAt]);

  const handleRunPreflight = useCallback(async () => {
    setIsPreflighting(true);
    setActionError(null);
    try {
      const result = await preflightMigrationJob(details.migrationJobId);
      setReport(result);
      setJobConflictCount(null);
      setRecordsRefreshCounter((count) => count + 1);
      await onStateChanged();
    } catch (error) {
      setActionError({ error, key: 'importExport.migration.preflight.errors.runFailed', defaultValue: 'Preflight failed to run.' });
      await onStateChanged();
    } finally {
      setIsPreflighting(false);
    }
  }, [details.migrationJobId, onStateChanged]);

  const handleConflictResolved = useCallback(
    async (nextReport: PreflightResult) => {
      setReport(nextReport);
      setJobConflictCount(null);
      setActionError(null);
      await onStateChanged();
    },
    [onStateChanged]
  );

  const handleRunMigration = useCallback(async () => {
    setIsExecuting(true);
    setActionError(null);
    try {
      const started = await executeMigrationJob(details.migrationJobId);
      if ('error' in started) {
        setActionError(migrationUploadErrorCopy(started.error));
        return;
      }
      await onStateChanged();
    } catch (error) {
      setActionError({ error, key: 'importExport.migration.preflight.errors.startMigration', defaultValue: 'Failed to start the migration.' });
    } finally {
      setIsExecuting(false);
    }
  }, [details.migrationJobId, onStateChanged]);

  const handleDownloadCsv = useCallback(async (kind: 'preflight' | 'prices' | 'exclusions' = 'preflight') => {
    setIsDownloading(true);
    setActionError(null);
    try {
      const csv = await getMigrationReportCsv(details.migrationJobId, kind);
      downloadTextFile(`${kind}-${details.migrationJobId}.csv`, csv, 'text/csv');
    } catch (error) {
      const errors = {
        preflight: { key: 'importExport.migration.preflight.errors.downloadCsv', defaultValue: 'Failed to download the preflight CSV.' },
        prices: { key: 'importExport.migration.preflight.errors.downloadPrices', defaultValue: 'Failed to download the price book CSV.' },
        exclusions: { key: 'importExport.migration.preflight.errors.downloadExclusions', defaultValue: 'Failed to download the excluded files CSV.' },
      };
      setActionError({ error, ...errors[kind] });
    } finally {
      setIsDownloading(false);
    }
  }, [details.migrationJobId]);

  const handleDownloadJson = useCallback(async () => {
    setIsDownloading(true);
    setActionError(null);
    try {
      const latest = await getMigrationPreflightReport(details.migrationJobId);
      downloadTextFile(
        `preflight-${details.migrationJobId}.json`,
        JSON.stringify(latest, null, 2),
        'application/json'
      );
    } catch (error) {
      setActionError({ error, key: 'importExport.migration.preflight.errors.downloadJson', defaultValue: 'Failed to download the preflight JSON.' });
    } finally {
      setIsDownloading(false);
    }
  }, [details.migrationJobId]);

  const blockingIssues = useMemo(
    () => (report?.issues ?? []).filter((issue) => issue.severity === 'blocking'),
    [report]
  );
  const warningIssues = useMemo(
    () => (report?.issues ?? []).filter((issue) => issue.severity === 'warning'),
    [report]
  );

  const reportConflictCount = useMemo(
    () => (report?.plan ?? []).reduce((sum, item) => sum + (item.conflicts ?? 0), 0),
    [report]
  );
  const unresolvedConflictCount = jobConflictCount ?? reportConflictCount;

  const isPreflightRunning = isPreflighting || details.state === 'preflighting';
  const canEditResolutions =
    ['needs_configuration', 'ready', 'blocked', 'failed'].includes(details.state) &&
    !isPreflightRunning &&
    !isExecuting;
  const canRunMigration =
    details.state === 'ready' &&
    unresolvedConflictCount === 0 &&
    blockingIssues.length === 0 &&
    !isExecuting &&
    !isPreflightRunning &&
    !isRecordActionBusy;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div>
          <h3 className="text-sm font-semibold text-foreground">{t('importExport.migration.preflight.title', { defaultValue: 'Preflight' })}</h3>
          <p className="text-sm text-muted-foreground">
            {t('importExport.migration.preflight.description', { defaultValue: 'A dry run that validates every staged record against this tenant and your configuration. Nothing is created by preflight.' })}
          </p>
        </div>
        <Button
          id="amp-run-preflight-button"
          variant="outline"
          onClick={() => void handleRunPreflight()}
          disabled={isPreflightRunning || isExecuting}
          className="w-full md:w-auto"
        >
          {isPreflightRunning ? (
            <span className="flex items-center gap-2">
              <Spinner size="sm" />
              {t('importExport.migration.preflight.running', { defaultValue: 'Preflight running…' })}
            </span>
          ) : report ? (
            t('importExport.migration.preflight.runAgain', { defaultValue: 'Run preflight again' })
          ) : (
            t('importExport.migration.preflight.run', { defaultValue: 'Run preflight' })
          )}
        </Button>
      </div>

      <MigrationExclusions entries={report?.excludedRecordTypes ?? details.excludedRecordTypes} />

      {actionError && (
        <Alert variant="destructive">
          <AlertDescription>{migrationDisplayErrorMessage(actionError, t)}</AlertDescription>
        </Alert>
      )}
      {loadError && (
        <Alert variant="destructive">
          <AlertDescription>{migrationDisplayErrorMessage(loadError, t)}</AlertDescription>
        </Alert>
      )}

      {isLoadingReport ? (
        <div className="flex h-32 items-center justify-center">
          <Spinner size="md" />
        </div>
      ) : !report ? (
        <p className="rounded-md border border-dashed border-border p-4 text-sm text-muted-foreground">
          {t('importExport.migration.preflight.empty', { defaultValue: 'No preflight has run for this configuration yet. Run preflight to see the per-entity plan and any issues.' })}
        </p>
      ) : (
        <>
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-sm font-medium text-foreground">
                {t('importExport.migration.preflight.plan', { defaultValue: 'Plan' })}
                <span className="ml-2 text-xs font-normal text-muted-foreground">
                  {t('importExport.migration.preflight.preflightedAt', { defaultValue: 'Preflighted {{timestamp}}', timestamp: formatMigrationTimestamp(report.preflightedAt, i18n.language) })}
                </span>
              </h4>
              <div className="flex flex-wrap gap-2">
                {warningIssues.some(issue => issue.code === 'CATALOG_PRICES_DEFERRED') && (
                  <Button id="amp-download-prices" variant="ghost" size="sm" disabled={isDownloading}
                    onClick={() => void handleDownloadCsv('prices')}>
                    {t('importExport.migration.preflight.downloadPrices', { defaultValue: 'Download price book CSV' })}
                  </Button>
                )}
                {warningIssues.some(issue => issue.code === 'ATTACHMENT_FILES_EXCLUDED') && (
                  <Button id="amp-download-exclusions" variant="ghost" size="sm" disabled={isDownloading}
                    onClick={() => void handleDownloadCsv('exclusions')}>
                    {t('importExport.migration.preflight.downloadExclusions', { defaultValue: 'Download excluded files CSV' })}
                  </Button>
                )}
                <Button
                  id="amp-download-preflight-csv-button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleDownloadCsv()}
                  disabled={isDownloading}
                >
                  {t('importExport.migration.preflight.downloadCsv', { defaultValue: 'Download CSV' })}
                </Button>
                <Button
                  id="amp-download-preflight-json-button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleDownloadJson()}
                  disabled={isDownloading}
                >
                  {t('importExport.migration.preflight.downloadJson', { defaultValue: 'Download JSON' })}
                </Button>
              </div>
            </div>
            <div className="overflow-x-auto rounded-md border border-border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('importExport.migration.preflight.columns.entity', { defaultValue: 'Entity' })}</TableHead>
                    <TableHead className="text-right">{t('importExport.migration.preflight.columns.staged', { defaultValue: 'Staged' })}</TableHead>
                    <TableHead className="text-right">{t('importExport.migration.preflight.columns.toCreate', { defaultValue: 'To create' })}</TableHead>
                    <TableHead className="text-right">{t('importExport.migration.preflight.columns.matched', { defaultValue: 'Matched' })}</TableHead>
                    <TableHead className="text-right">{t('importExport.migration.preflight.columns.toSkip', { defaultValue: 'To skip' })}</TableHead>
                    <TableHead className="text-right">{t('importExport.migration.preflight.columns.carried', { defaultValue: 'Carried, not created' })}</TableHead>
                    <TableHead className="text-right">{t('importExport.migration.preflight.columns.conflicts', { defaultValue: 'Conflicts' })}</TableHead>
                    <TableHead className="text-right">{t('importExport.migration.preflight.columns.blocked', { defaultValue: 'Blocked' })}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {report.plan.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={8} className="py-6 text-center text-sm text-muted-foreground">
                        {t('importExport.migration.preflight.noStagedRecords', { defaultValue: 'The package staged no records.' })}
                      </TableCell>
                    </TableRow>
                  ) : (
                    report.plan.map((entityPlan) => {
                      const matchedCount = entityPlan.matched ?? 0;
                      const conflictCount = entityPlan.conflicts ?? 0;
                      return (
                        <TableRow key={entityPlan.entityType}>
                          <TableCell className="font-medium text-foreground">
                            {migrationEntityLabel(entityPlan.entityType, t)}
                          </TableCell>
                          <TableCell className="text-right">{entityPlan.stagedCount}</TableCell>
                          <TableCell className="text-right">{entityPlan.toCreate}</TableCell>
                          <TableCell className="text-right">{matchedCount}</TableCell>
                          <TableCell className="text-right">{entityPlan.toSkipIdentityMapped}</TableCell>
                          <TableCell className="text-right">{entityPlan.carriedNotApplied ?? 0}</TableCell>
                          <TableCell
                            className={`text-right ${conflictCount > 0 ? 'font-medium text-destructive' : ''}`}
                          >
                            {conflictCount}
                          </TableCell>
                          <TableCell
                            className={`text-right ${entityPlan.blocked > 0 ? 'font-medium text-destructive' : ''}`}
                          >
                            {entityPlan.blocked}
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>
          </div>

          <MigrationCarriedSummary carried={report.carried} />

          {report.plan.length > 0 && (
            <MigrationPreflightRecordsSection
              migrationJobId={details.migrationJobId}
              canEdit={canEditResolutions}
              initialConflictCount={reportConflictCount}
              refreshToken={`${report.preflightedAt ?? ''}:${recordsRefreshCounter}`}
              onConflictResolved={handleConflictResolved}
              onJobConflictCountChange={setJobConflictCount}
              onActionBusyChange={setIsRecordActionBusy}
            />
          )}

          <IssueList
            title={t('importExport.migration.preflight.blockingIssues', { defaultValue: 'Blocking issues ({{count}})', count: blockingIssues.length })}
            issues={blockingIssues}
            severity="blocking"
          />
          <IssueList
            title={t('importExport.migration.preflight.warnings', { defaultValue: 'Warnings ({{count}})', count: warningIssues.length })}
            issues={warningIssues}
            severity="warning"
          />
        </>
      )}

      <div className="flex flex-col items-end gap-2 border-t border-border pt-4">
        {unresolvedConflictCount > 0 ? (
          <p className="text-sm text-destructive" data-testid="amp-preflight-conflicts-blocking-message">
            {t('importExport.migration.preflight.blockedWithConflicts', {
              defaultValue: 'The migration cannot run: {{count}} unresolved conflict must be resolved first.',
              count: unresolvedConflictCount,
            })}
          </p>
        ) : details.state === 'blocked' ? (
          <p className="text-sm text-destructive">
            {blockingIssues.length > 0
              ? t('importExport.migration.preflight.blockedWithIssues', { defaultValue: 'The migration cannot run: {{count}} blocking issues must be resolved first.', count: blockingIssues.length })
              : t('importExport.migration.preflight.blockedNoPreflight', { defaultValue: 'The migration cannot run until a preflight passes without blocking issues.' })}
          </p>
        ) : null}
        {details.state === 'needs_configuration' && unresolvedConflictCount === 0 && (
          <p className="text-sm text-muted-foreground">
            {t('importExport.migration.preflight.needsConfiguration', { defaultValue: 'The migration can run once a preflight of the saved configuration passes.' })}
          </p>
        )}
        <Button id="amp-run-migration-button" onClick={() => void handleRunMigration()} disabled={!canRunMigration}>
          {isExecuting ? (
            <span className="flex items-center gap-2">
              <Spinner size="sm" />
              {t('importExport.migration.preflight.starting', { defaultValue: 'Starting…' })}
            </span>
          ) : (
            t('importExport.migration.preflight.runMigration', { defaultValue: 'Run migration' })
          )}
        </Button>
      </div>
    </div>
  );
};

const IssueList = ({
  title,
  issues,
  severity,
}: {
  title: string;
  issues: PreflightIssue[];
  severity: 'blocking' | 'warning';
}): React.JSX.Element | null => {
  const { t } = useTranslation('msp/settings');
  if (issues.length === 0) {
    return null;
  }

  return (
    <div className="space-y-2">
      <h4 className={`text-sm font-medium ${severity === 'blocking' ? 'text-destructive' : 'text-foreground'}`}>
        {title}
      </h4>
      <ul className="space-y-2">
        {issues.map((issue, index) => (
          <li
            key={`${issue.code}-${issue.entityType ?? 'all'}-${index}`}
            className="rounded-md border border-border bg-muted/40 p-3"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={severity === 'blocking' ? 'error' : 'warning'} size="sm" className="font-mono">
                {issue.code}
              </Badge>
              {issue.entityType && (
                <Badge variant="outline" size="sm">
                  {migrationEntityLabel(issue.entityType, t)}
                </Badge>
              )}
              {typeof issue.recordCount === 'number' && (
                <span className="text-xs text-muted-foreground">
                  {t('importExport.migration.preflight.recordsAffected', { defaultValue: '{{count}} records affected', count: issue.recordCount })}
                </span>
              )}
            </div>
            <p className="mt-1 break-words text-sm text-foreground">
              {/* Diagnostics with no copy of their own fall back to the message
                  code the server sent (TICKET_SOURCE_DATES_UNUSABLE, BOARD_*). */}
              {migrationDiagnosticMessage(issue, t)}
            </p>
            {issue.sampleRecordIds && issue.sampleRecordIds.length > 0 && (
              <p className="mt-1 break-all text-xs text-muted-foreground">
                {t('importExport.migration.preflight.sampleRecords', { defaultValue: 'Sample records:' })} {issue.sampleRecordIds.join(', ')}
              </p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
};

export default MigrationPreflightPanel;
