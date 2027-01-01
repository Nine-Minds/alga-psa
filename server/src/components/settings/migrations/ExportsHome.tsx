'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import { SettingsRow, SettingsSection, SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import Spinner from '@alga-psa/ui/components/Spinner';
import { cancelTenantExport, listTenantExports } from '@/lib/migrations/tenantExportActions';
import { cancelRecordsExportAction } from '@/lib/recordsExport/recordsExportActions';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { TenantExportJobView, TenantExportList } from '@/lib/migrations/types';
import { exportRestoreVerdict } from '@alga-psa/jobs/lib/migrations/transferBlockers';
import NewExportDialog from './NewExportDialog';
import { useExportDownload } from '@alga-psa/ui/hooks/useExportDownload';
import { useExportExpiry } from './useExportExpiry';
import {
  AMP_DOCS_URL,
  AMP_TRANSFER_VERSION,
  exportArtifactLabel,
  exportArtifactsAreContent,
  exportDisplayState,
  exportDownloadError,
  exportFailureMessage,
  exportProgressMessage,
  exportRestoreBadge,
  exportStateBadge,
  formatMigrationBytes,
  formatMigrationTimestamp,
  migrationDisplayErrorMessage,
  recordsExportLabel,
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

  const anyRunning = Boolean(list?.exports.some(record => record.state === 'queued' || record.state === 'running'));
  // A running export reports its progress on its row, so the view polls while
  // one is active and stops as soon as it ends.
  useEffect(() => {
    if (!anyRunning) return undefined;
    const timer = setInterval(() => void load(false), ACTIVE_REFRESH_MS);
    return () => clearInterval(timer);
  }, [anyRunning, load]);

  const handleCancel = useCallback(
    async ({ exportJobId, exportKind }: TenantExportJobView) => {
      setBusyExportId(exportJobId);
      setActionError(null);
      try {
        if (exportKind) {
          const cancelled = await cancelRecordsExportAction(exportJobId);
          if (isActionMessageError(cancelled) || isActionPermissionError(cancelled)) throw new Error(getErrorMessage(cancelled));
        } else {
          await cancelTenantExport(exportJobId);
        }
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
    <SettingsSections>
      {/* Above the table: at the right, the seven columns do not fit in every language. */}
      <SettingsSection
        wide
        title={t('importExport.export.home.title', { defaultValue: 'Exports' })}
        description={t('importExport.export.home.description', { version: AMP_TRANSFER_VERSION, defaultValue: 'Export this workspace’s records and files as an AMP package, a CSV ZIP, or both. Downloads expire after seven days. Secrets are excluded. To move to a new workspace, include files, then upload the AMP {{version}} package there under Settings > Import/export.' })}
      >
        {loadError && (
          <Alert variant="destructive">
            <AlertDescription>{migrationDisplayErrorMessage(loadError, t)}</AlertDescription>
          </Alert>
        )}
        {actionError && (
          <Alert variant="destructive">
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
          <div className="overflow-x-auto">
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
                  // A list or REST export belongs to the person who started it, whatever the viewer may manage.
                  const mayUse = record.exportKind ? record.origin === 'list' && record.requestedBy === list?.viewerId : canManage;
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
                      <TableCell>
                        {[
                          ...(record.exportKind ? [recordsExportLabel(record.exportKind, t, record.subjectName)] : []),
                          ...record.formats.map(format => exportArtifactLabel(format, t)),
                        ].join(', ')}
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-col gap-fact">
                          <Badge variant={badge.variant}>{badge.label}</Badge>
                          {displayState === 'completed' && !record.exportKind && (
                            <Badge variant={exportRestoreBadge(exportRestoreVerdict(record).verdict, t).variant} size="sm">
                              {exportRestoreBadge(exportRestoreVerdict(record).verdict, t).label}
                            </Badge>
                          )}
                          {running && record.progress?.entity && (
                            <span className="text-xs text-muted-foreground">
                              {exportProgressMessage(record.progress, t, i18n.language, Boolean(record.exportKind))}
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
                        <div className="flex flex-wrap justify-end gap-toolbar">
                          {mayUse && displayState === 'completed' &&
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
                          {mayUse && running && (
                            <Button
                              id="tenant-export-cancel-button"
                              variant="outline"
                              size="sm"
                              disabled={busyExportId === record.exportJobId}
                              onClick={() => void handleCancel(record)}
                            >
                              {t('common:actions.cancel', { defaultValue: 'Cancel' })}
                            </Button>
                          )}
                          {canManage && !record.exportKind && (displayState === 'failed' || displayState === 'cancelled' || displayState === 'expired') && (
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
                          <div className="mt-help text-xs text-destructive">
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
          </div>
        )}
        {canManage && (
          <SettingsRow className="items-center">
            <CreateButton
              id="tenant-export-new-button"
              onClick={() => setNewExportOpen(true)}
              disabled={Boolean(active)}
              label={t('importExport.export.actions.new', { defaultValue: 'New export' })}
            />
            {active && (
              <span className="text-xs text-muted-foreground">
                {t('importExport.export.home.activeExplanation', { defaultValue: 'One export runs at a time. Wait for the current one to finish, or cancel it.' })}
              </span>
            )}
          </SettingsRow>
        )}
      </SettingsSection>

      <NewExportDialog
        isOpen={isNewExportOpen}
        onClose={() => setNewExportOpen(false)}
        onStarted={exportJobId => {
          setNewExportOpen(false);
          void load(false);
          onSelectExport(exportJobId);
        }}
      />
    </SettingsSections>
  );
};

const ExportsEmptyState = (): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  return (
    <EmptyState
      title={t('importExport.export.home.empty.title', { defaultValue: 'No exports yet' })}
      description={[
        t('importExport.export.home.empty.amp', { version: AMP_TRANSFER_VERSION, defaultValue: 'AMP is a validated archive of records and files. An administrator can import an AMP {{version}} package with files into a new workspace. The export says what would stay behind.' }),
        t('importExport.export.home.empty.csv', { defaultValue: 'A CSV bundle is a ZIP with one spreadsheet per record type, for reading the same data outside Alga.' }),
      ].join(' ')}
      action={(
        <a
          id="tenant-export-docs-link"
          href={AMP_DOCS_URL}
          target="_blank"
          rel="noreferrer"
          className="text-sm font-medium text-primary-500 underline-offset-4 hover:underline"
        >
          {t('importExport.export.home.empty.docsLink', { defaultValue: 'Read the AMP package reference' })}
        </a>
      )}
    />
  );
};

export default ExportsHome;
