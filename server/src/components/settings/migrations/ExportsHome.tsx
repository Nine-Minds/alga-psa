'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import Spinner from '@alga-psa/ui/components/Spinner';
import { cancelTenantExport, listTenantExports } from '@/lib/migrations/tenantExportActions';
import type { TenantExportJobView, TenantExportList } from '@/lib/migrations/types';
import { exportRestoreVerdict } from '@alga-psa/jobs/lib/migrations/transferBlockers';
import NewExportDialog from './NewExportDialog';
import { useExportDownload } from './useExportDownload';
import { useExportExpiry } from './useExportExpiry';
import {
  AMP_DOCS_URL,
  AMP_TRANSFER_VERSION,
  exportArtifactLabel,
  exportArtifactsAreContent,
  exportDisplayState,
  exportDownloadError,
  exportFailureMessage,
  exportRestoreBadge,
  exportStateBadge,
  formatMigrationBytes,
  formatMigrationCount,
  formatMigrationTimestamp,
  migrationDisplayErrorMessage,
  migrationEntityLabel,
  type MigrationDisplayError,
} from './migrationUi';

/** While an export is queued or running the view refreshes itself at this cadence. */
const ACTIVE_REFRESH_MS = 5_000;

interface ExportsHomeProps {
  onSelectExport: (exportJobId: string) => void;
  /** Open the new-export dialog as soon as the history is known: "Run again" from a detail view. */
  startNewExport?: boolean;
  onNewExportHandled?: () => void;
}

export const exportTotalBytes = (record: TenantExportJobView): number =>
  record.artifacts.reduce((total, artifact) => total + artifact.size, 0);

const ExportsHome = ({ onSelectExport, startNewExport, onNewExportHandled }: ExportsHomeProps): React.JSX.Element => {
  const { t, i18n } = useTranslation('msp/settings');
  const [list, setList] = useState<TenantExportList | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<MigrationDisplayError | null>(null);
  const [actionError, setActionError] = useState<MigrationDisplayError | null>(null);
  const [isNewExportOpen, setNewExportOpen] = useState(false);
  const [busyExportId, setBusyExportId] = useState<string | null>(null);
  const isMounted = useRef(true);
  const now = useExportExpiry(list?.exports ?? []);
  const download = useExportDownload(code => setActionError(exportDownloadError(code)));

  const load = useCallback(async (showSpinner: boolean) => {
    if (showSpinner) setIsLoading(true);
    try {
      const next = await listTenantExports();
      if (!isMounted.current) return;
      setList(next);
      setLoadError(null);
    } catch (error) {
      if (!isMounted.current) return;
      setLoadError({ error, key: 'importExport.export.errors.load', defaultValue: 'Failed to load exports.' });
    } finally {
      if (isMounted.current) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    isMounted.current = true;
    void load(true);
    return () => {
      isMounted.current = false;
    };
  }, [load]);

  // "Run again" elsewhere asks for this dialog; it waits for the history so an
  // export that is already running refuses the second one quietly instead of
  // offering a start the database would reject.
  useEffect(() => {
    if (!startNewExport || !list) return;
    onNewExportHandled?.();
    if (list.canManage && !list.active) setNewExportOpen(true);
  }, [startNewExport, list, onNewExportHandled]);

  // A running export reports its progress on its row, so the view polls while
  // one is active and stops as soon as it ends.
  useEffect(() => {
    if (!list?.active) return undefined;
    const timer = setInterval(() => void load(false), ACTIVE_REFRESH_MS);
    return () => clearInterval(timer);
  }, [list?.active, load]);

  const handleCancel = useCallback(
    async (exportJobId: string) => {
      setBusyExportId(exportJobId);
      setActionError(null);
      try {
        await cancelTenantExport(exportJobId);
        await load(false);
      } catch (error) {
        setActionError({ error, key: 'importExport.export.errors.cancel', defaultValue: 'The export could not be cancelled.' });
      } finally {
        setBusyExportId(null);
      }
    },
    [load]
  );

  const active = list?.active ?? null;
  const canManage = list?.canManage ?? false;

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
          <div>
            <CardTitle>{t('importExport.export.home.title', { defaultValue: 'Exports' })}</CardTitle>
            <CardDescription>
              {t('importExport.export.home.description', { version: AMP_TRANSFER_VERSION, defaultValue: 'Export this workspace’s records and files as an AMP package, a CSV ZIP, or both. Downloads expire after seven days. Secrets are excluded. To move to a new workspace, include files, then upload the AMP {{version}} package there under Settings > Import/Export.' })}
            </CardDescription>
          </div>
          {canManage && (
            <div className="flex flex-col items-start gap-1 md:items-end">
              <Button
                id="tenant-export-new-button"
                onClick={() => setNewExportOpen(true)}
                disabled={Boolean(active)}
                className="w-full md:w-auto"
              >
                {t('importExport.export.actions.new', { defaultValue: 'New export' })}
              </Button>
              {active && (
                <span className="text-xs text-muted-foreground">
                  {t('importExport.export.home.activeExplanation', { defaultValue: 'One export runs at a time. Wait for the current one to finish, or cancel it.' })}
                </span>
              )}
            </div>
          )}
        </CardHeader>
        <CardContent>
          {loadError && (
            <Alert variant="destructive" className="mb-4">
              <AlertDescription>{migrationDisplayErrorMessage(loadError, t)}</AlertDescription>
            </Alert>
          )}
          {actionError && (
            <Alert variant="destructive" className="mb-4">
              <AlertDescription>{migrationDisplayErrorMessage(actionError, t)}</AlertDescription>
            </Alert>
          )}

          {isLoading ? (
            <div className="flex h-40 items-center justify-center">
              <Spinner size="md" />
            </div>
          ) : (list?.exports.length ?? 0) === 0 && !loadError ? (
            <ExportsEmptyState />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('importExport.export.columns.started', { defaultValue: 'Started' })}</TableHead>
                  <TableHead>{t('importExport.export.columns.startedBy', { defaultValue: 'Started by' })}</TableHead>
                  <TableHead>{t('importExport.export.columns.formats', { defaultValue: 'Formats' })}</TableHead>
                  <TableHead>{t('importExport.export.columns.state', { defaultValue: 'State' })}</TableHead>
                  <TableHead>{t('importExport.export.columns.size', { defaultValue: 'Size' })}</TableHead>
                  <TableHead>{t('importExport.export.columns.expires', { defaultValue: 'Expires' })}</TableHead>
                  <TableHead className="text-right">{t('importExport.export.columns.actions', { defaultValue: 'Actions' })}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(list?.exports ?? []).map(record => {
                  const displayState = exportDisplayState(record, now);
                  const badge = exportStateBadge(displayState, t);
                  const running = record.state === 'running' || record.state === 'queued';
                  const failure = record.state === 'failed' ? exportFailureMessage(record, t, i18n.language) : null;
                  return (
                    <TableRow
                      key={record.exportJobId}
                      onClick={() => onSelectExport(record.exportJobId)}
                      className="cursor-pointer transition-colors hover:bg-muted/60"
                    >
                      <TableCell className="font-medium text-foreground">
                        {formatMigrationTimestamp(record.queuedAt ?? record.createdAt, i18n.language)}
                      </TableCell>
                      <TableCell>{list?.userNames[record.requestedBy] ?? '—'}</TableCell>
                      <TableCell>{record.formats.map(format => exportArtifactLabel(format, t)).join(', ')}</TableCell>
                      <TableCell>
                        <div className="flex flex-col gap-1">
                          <Badge variant={badge.variant}>{badge.label}</Badge>
                          {displayState === 'completed' && (
                            <Badge variant={exportRestoreBadge(exportRestoreVerdict(record).verdict, t).variant} size="sm">
                              {exportRestoreBadge(exportRestoreVerdict(record).verdict, t).label}
                            </Badge>
                          )}
                          {running && record.progress?.entity && (
                            <span className="text-xs text-muted-foreground">
                              {t('importExport.export.home.progress', {
                                defaultValue: '{{entity}} · {{rows}} records · {{files}} files',
                                entity: migrationEntityLabel(record.progress.entity, t),
                                rows: formatMigrationCount(record.progress.rows, i18n.language),
                                files: formatMigrationCount(record.progress.files, i18n.language),
                              })}
                            </span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell>{exportArtifactsAreContent(record) ? formatMigrationBytes(exportTotalBytes(record), i18n.language) : '—'}</TableCell>
                      <TableCell>
                        {record.state === 'completed' && record.expiresAt
                          ? formatMigrationTimestamp(record.expiresAt, i18n.language)
                          : '—'}
                      </TableCell>
                      <TableCell className="text-right" onClick={event => event.stopPropagation()}>
                        <div className="flex flex-wrap justify-end gap-2">
                          {canManage && displayState === 'completed' &&
                            record.artifacts.map(artifact => (
                              <Button
                                key={artifact.kind}
                                id={`tenant-export-download-${artifact.kind}-button`}
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                  setActionError(null);
                                  if (exportDisplayState(record) !== 'completed') setActionError(exportDownloadError('EXPORT_EXPIRED'));
                                  else download(record.exportJobId, artifact.kind);
                                }}
                              >
                                {t('importExport.export.actions.download', {
                                  defaultValue: 'Download {{format}}',
                                  format: exportArtifactLabel(artifact.kind, t),
                                })}
                              </Button>
                            ))}
                          {canManage && running && (
                            <Button
                              id="tenant-export-cancel-button"
                              variant="outline"
                              size="sm"
                              disabled={busyExportId === record.exportJobId}
                              onClick={() => void handleCancel(record.exportJobId)}
                            >
                              {t('common:actions.cancel', { defaultValue: 'Cancel' })}
                            </Button>
                          )}
                          {canManage && (displayState === 'failed' || displayState === 'cancelled' || displayState === 'expired') && (
                            <Button
                              id="tenant-export-run-again-button"
                              variant="outline"
                              size="sm"
                              disabled={Boolean(active)}
                              onClick={() => setNewExportOpen(true)}
                            >
                              {t('importExport.export.actions.runAgain', { defaultValue: 'Run again' })}
                            </Button>
                          )}
                        </div>
                        {failure && (
                          <div className="mt-1 text-xs text-destructive">
                            <p>{failure.message}</p>
                            {failure.detail && <p className="text-muted-foreground">{failure.detail}</p>}
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <NewExportDialog
        isOpen={isNewExportOpen}
        onClose={() => setNewExportOpen(false)}
        onStarted={exportJobId => {
          setNewExportOpen(false);
          void load(false);
          onSelectExport(exportJobId);
        }}
      />
    </div>
  );
};

const ExportsEmptyState = (): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  return (
    <div className="rounded-md border border-dashed border-border px-6 py-10 text-center">
      <h3 className="text-sm font-semibold text-foreground">
        {t('importExport.export.home.empty.title', { defaultValue: 'No exports yet' })}
      </h3>
      <p className="mx-auto mt-2 max-w-xl text-sm text-muted-foreground">
        {t('importExport.export.home.empty.amp', { version: AMP_TRANSFER_VERSION, defaultValue: 'AMP is a validated archive of records and files. An administrator can import an AMP {{version}} package with files into a new workspace. The export says what would stay behind.' })}
      </p>
      <p className="mx-auto mt-2 max-w-xl text-sm text-muted-foreground">
        {t('importExport.export.home.empty.csv', { defaultValue: 'A CSV bundle is a ZIP with one spreadsheet per record type, for reading the same data outside Alga.' })}
      </p>
      <p className="mt-3 text-sm">
        <a
          id="tenant-export-docs-link"
          href={AMP_DOCS_URL}
          target="_blank"
          rel="noreferrer"
          className="font-medium text-primary-500 underline-offset-4 hover:underline"
        >
          {t('importExport.export.home.empty.docsLink', { defaultValue: 'Read the AMP package reference' })}
        </a>
      </p>
    </div>
  );
};

export default ExportsHome;
