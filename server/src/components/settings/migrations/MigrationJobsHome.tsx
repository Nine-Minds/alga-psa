'use client';

import { MigrationRecordTypePicker } from './MigrationRecordTypePicker';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Dialog, DialogContent, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import Spinner from '@alga-psa/ui/components/Spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@alga-psa/ui/components/Tabs';
import type { AmpEntityType } from '@alga-psa/migration-spec';
import { connectWiseRecordTypes, haloPsaRecordTypes, mspManagerRecordTypes } from '@alga-psa/migration-connectors/recordTypeSelection';
import {
  UploadSessionClientError,
  uploadFileInSession,
  type UploadedSourceFile,
} from '@alga-psa/documents/lib/uploadSessionClient';
import {
  getMigrationPullCapabilities,
  getMigrationUploadLimit,
  listMigrationJobs,
  listMigrationSourceConnections,
} from '@/lib/migrations/migrationActions';
import {
  MIGRATION_PHASE_ORDER,
  migrationSourceTypeForSelection,
  type MigrationJobSummary,
  type MigrationPullCapabilities,
  type MigrationPullSourceDescriptor,
  type MigrationSourceConnectionSummary,
  type MigrationSourceType,
} from '@/lib/migrations/types';
import { isSpreadsheetEntityType, MAX_SPREADSHEET_INSPECT_BYTES, type SpreadsheetEntityType } from '@/lib/migrations/spreadsheetInspection';
import { isSpreadsheetMappingComplete, MigrationSpreadsheetMappingStep, type SpreadsheetColumns } from './MigrationSpreadsheetMappingStep';
import { translateConversionDiagnostic } from './migrationConversionMessages';
import type { ConversionNote } from '@alga-psa/jobs/lib/migrations/conversionWorker';
import MigrationConnectForm, { connectionDefaults, type ConnectionValues } from './MigrationConnectForm';
import MigrationConnectionsCard from './MigrationConnectionsCard';
import {
  AMP_DOCS_URL,
  formatMigrationTimestamp,
  isMigrationStateTransient,
  MIGRATION_SOURCE_PICKER,
  migrationEntityLabel,
  migrationDisplayErrorMessage,
  type MigrationDisplayError,
  migrationJobBadge,
  migrationSourceTypeLabel,
  migrationUploadErrorCopy,
} from './migrationUi';

/** How often the list refreshes while a job is converting, inspecting or applying. */
const TRANSIENT_POLL_MS = 4000;

const megabytes = (bytes: number): number => Math.round(bytes / (1024 * 1024));

function spreadsheetErrorValues(params: unknown): Record<string, number> {
  const fields = params as Record<string, unknown> | null | undefined;
  return Object.fromEntries(
    ['row', 'actual', 'expected'].flatMap((key) => {
      const value = fields?.[key];
      return typeof value === 'number' && Number.isSafeInteger(value) ? [[key, value]] : [];
    }),
  );
}

/** The upload-session failure reasons, as codes the dialog already has copy for. */
const SESSION_ERROR_CODES = {
  tooLarge: 'AMP_LIMIT_EXCEEDED',
  typeNotAllowed: 'AMP_SOURCE_TYPE_NOT_ALLOWED',
  permissionDenied: 'IMPORT_EXPORT_PERMISSION_DENIED',
  sessionGone: 'AMP_UPLOAD_INTERRUPTED',
  network: 'AMP_UPLOAD_INTERRUPTED',
  cancelled: 'AMP_UPLOAD_INTERRUPTED',
  unknown: 'AMP_UPLOAD_FAILED',
} as const;

/** What the upload form says and accepts for each source with files of its own. */
const SOURCE_UPLOAD: Partial<Record<MigrationSourceType, { accept: string; instructions: string; omissions: string; accountHelp: string }>> = {
  'mspmanager-odata': {
    accept: '.csv,.xlsx,.json',
    instructions: 'importExport.migration.mspManager.instructions',
    omissions: 'importExport.migration.mspManager.omissions',
    accountHelp: 'importExport.migration.mspManager.accountHelp',
  },
  'connectwise-psa-csv': {
    accept: '.csv',
    instructions: 'importExport.migration.connectWise.instructions',
    omissions: 'importExport.migration.connectWise.omissions',
    accountHelp: 'importExport.migration.connectWise.accountHelp',
  },
  'halopsa-rest': {
    accept: '.csv',
    instructions: 'importExport.migration.haloPsa.instructions',
    omissions: 'importExport.migration.haloPsa.omissions',
    accountHelp: 'importExport.migration.haloPsa.accountHelp',
  },
};

interface MigrationJobsHomeProps {
  onSelectJob: (migrationJobId: string) => void;
}

const MigrationJobsHome = ({ onSelectJob }: MigrationJobsHomeProps): React.JSX.Element => {
  const { t, i18n } = useTranslation('msp/settings');
  const [jobs, setJobs] = useState<MigrationJobSummary[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<MigrationDisplayError | null>(null);
  const [isUploadOpen, setUploadOpen] = useState(false);

  const loadJobs = useCallback(async (showSpinner: boolean) => {
    if (showSpinner) {
      setIsLoading(true);
    }
    setLoadError(null);
    try {
      setJobs(await listMigrationJobs());
    } catch (error) {
      setLoadError({ error, key: 'importExport.migration.errors.loadJobs', defaultValue: 'Failed to load migration jobs.' });
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadJobs(true);
  }, [loadJobs]);

  // A job converts and inspects in the background now, so the list follows it
  // rather than showing a state the operator has to refresh to leave.
  const hasTransientJob = jobs.some((job) => isMigrationStateTransient(job.state));
  useEffect(() => {
    if (!hasTransientJob) return undefined;
    const timer = setInterval(() => void loadJobs(false), TRANSIENT_POLL_MS);
    return () => clearInterval(timer);
  }, [hasTransientJob, loadJobs]);

  const [connectionsToken, setConnectionsToken] = useState(0);

  const handleCreated = useCallback(
    (migrationJobId: string) => {
      setUploadOpen(false);
      // A new job may have saved a connection, and a pull stamps the one it
      // used, so the list below is no longer current.
      setConnectionsToken((token) => token + 1);
      onSelectJob(migrationJobId);
    },
    [onSelectJob]
  );

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
          <div>
            <CardTitle>{t('importExport.migration.home.title', { defaultValue: 'Migrations' })}</CardTitle>
            <CardDescription>
              {t('importExport.migration.home.description', { defaultValue: 'Bring data from another PSA into Alga by uploading an AMP package or a CSV/XLSX spreadsheet. Each upload is inspected, configured, and preflighted before anything is created.' })}
            </CardDescription>
          </div>
          <Button id="amp-upload-package-button" onClick={() => setUploadOpen(true)} className="w-full md:w-auto">
            {t('importExport.migration.actions.upload', { defaultValue: 'Upload package' })}
          </Button>
        </CardHeader>
        <CardContent>
          {loadError && (
            <Alert variant="destructive" className="mb-4">
              <AlertDescription>{migrationDisplayErrorMessage(loadError, t)}</AlertDescription>
            </Alert>
          )}

          {isLoading ? (
            <div className="flex h-40 items-center justify-center">
              <Spinner size="md" />
            </div>
          ) : jobs.length === 0 && !loadError ? (
            <MigrationsEmptyState />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('importExport.migration.home.columns.package', { defaultValue: 'Package' })}</TableHead>
                  <TableHead>{t('importExport.migration.home.columns.sourceSystem', { defaultValue: 'Source system' })}</TableHead>
                  <TableHead>{t('importExport.migration.home.columns.state', { defaultValue: 'State' })}</TableHead>
                  <TableHead>{t('importExport.migration.home.columns.progress', { defaultValue: 'Progress' })}</TableHead>
                  <TableHead className="text-right">{t('importExport.migration.home.columns.created', { defaultValue: 'Created' })}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {jobs.map((job) => {
                  const badge = migrationJobBadge(job, t);
                  return (
                    <TableRow
                      key={job.migrationJobId}
                      onClick={() => onSelectJob(job.migrationJobId)}
                      className="cursor-pointer transition-colors hover:bg-muted/60"
                    >
                      <TableCell className="font-medium text-foreground">{job.sourceFileName}</TableCell>
                      <TableCell>{job.sourceSystem ?? '—'}</TableCell>
                      <TableCell>
                        <Badge variant={badge.variant}>{badge.label}</Badge>
                      </TableCell>
                      <TableCell>
                        <JobEntitySummary job={job} />
                      </TableCell>
                      <TableCell className="text-right">{formatMigrationTimestamp(job.createdAt, i18n.language)}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <MigrationConnectionsCard onJobCreated={handleCreated} reloadToken={connectionsToken} />

      <UploadPackageDialog
        isOpen={isUploadOpen}
        onClose={() => setUploadOpen(false)}
        onCreated={handleCreated}
      />
    </div>
  );
};

const MigrationsEmptyState = (): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  return (
    <div className="rounded-md border border-dashed border-border px-6 py-10 text-center">
      <h3 className="text-sm font-semibold text-foreground">{t('importExport.migration.home.empty.title', { defaultValue: 'No migrations yet' })}</h3>
      <p className="mx-auto mt-2 max-w-xl text-sm text-muted-foreground">
        {t('importExport.migration.home.empty.descriptionPrefix', { defaultValue: 'An Alga Migration Package (' })}<span className="font-mono">.amp</span>{t('importExport.migration.home.empty.descriptionSuffix', { defaultValue: ') is a portable, validated archive of organizations, locations, contacts, tickets, comments, and assets exported from another system. Upload one to inspect its contents, map its reference data to this tenant, and run a preflighted, repeat-safe import.' })}
      </p>
      <p className="mt-3 text-sm">
        <a
          id="amp-docs-link"
          href={AMP_DOCS_URL}
          target="_blank"
          rel="noreferrer"
          className="font-medium text-primary-500 underline-offset-4 hover:underline"
        >
          {t('importExport.migration.home.empty.docsLink', { defaultValue: 'Read the AMP package reference' })}
        </a>
      </p>
    </div>
  );
};

const JobEntitySummary = ({ job }: { job: MigrationJobSummary }): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  const parts = MIGRATION_PHASE_ORDER.flatMap((entityType: AmpEntityType) => {
    const progress = job.entityCounts[entityType];
    return progress ? [{ entityType, progress }] : [];
  });

  if (parts.length === 0) {
    return <span className="text-sm text-muted-foreground">—</span>;
  }

  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {parts.map(({ entityType, progress }) => (
        <span key={entityType} className="whitespace-nowrap">
          <span className="font-medium text-foreground">{migrationEntityLabel(entityType, t)}</span>{' '}
          {progress.appliedCount}/{progress.plannedCount}
          {progress.failedCount > 0 && (
            <span className="text-destructive"> ({t('importExport.migration.home.failedCount', { defaultValue: '{{count}} failed', count: progress.failedCount })})</span>
          )}
        </span>
      ))}
    </div>
  );
};

interface UploadPackageDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onCreated: (migrationJobId: string) => void;
}

interface FileProgress {
  name: string;
  committed: number;
  total: number;
}

/**
 * Selecting a source and getting it to the server.
 *
 * Nothing is converted here, and nothing waits for a conversion: each file goes
 * to object storage through the chunked upload-session API (purpose
 * `migration-source`), the resulting file ids become a migration job, and the
 * dialog closes onto that job, which shows Converting while a background job
 * does the work. The one size limit comes from the storage upload policy, is
 * shown in the hint, and refuses an oversized selection before any byte leaves
 * the browser.
 */
const UploadPackageDialog = ({ isOpen, onClose, onCreated }: UploadPackageDialogProps): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  const { t: tCommon } = useTranslation('common');
  const [source, setSource] = useState<MigrationSourceType>('generic');
  const [sourceAccount, setSourceAccount] = useState('default');
  const [snipeItMode, setSnipeItMode] = useState<'api' | 'files'>('api');
  const [snipeItBaseUrl, setSnipeItBaseUrl] = useState('');
  const [snipeItApiToken, setSnipeItApiToken] = useState('');
  const [selected, setSelected] = useState<File[]>([]);
  const [entityType, setEntityType] = useState<SpreadsheetEntityType>('assets');
  /** The columns of the chosen spreadsheet and where each goes. Kept while the user steps back to look at the form. */
  const [columns, setColumns] = useState<{ read: SpreadsheetColumns; mapping: Record<string, string> } | null>(null);
  const [isMapping, setIsMapping] = useState(false);
  const [isReadingColumns, setIsReadingColumns] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [progress, setProgress] = useState<FileProgress[]>([]);
  const [excludeRecordTypes, setExcludeRecordTypes] = useState<string[]>([]);
  const [uploadError, setUploadError] = useState<(MigrationDisplayError & { file?: string; diagnostics?: ConversionNote[] }) | null>(null);
  const [maxFileSize, setMaxFileSize] = useState<number | null>(null);
  const abort = useRef<AbortController | null>(null);
  // The Connect half: what the sources with a puller declare, the operator's
  // saved connections, and the form state for a new one.
  const [capabilities, setCapabilities] = useState<MigrationPullCapabilities | null>(null);
  const [connections, setConnections] = useState<MigrationSourceConnectionSummary[]>([]);
  const [tab, setTab] = useState<'connect' | 'upload'>('connect');
  const [connectionId, setConnectionId] = useState('');
  const [connectionName, setConnectionName] = useState('');
  const [connectionValues, setConnectionValues] = useState<ConnectionValues>({});
  const [isConnecting, setIsConnecting] = useState(false);

  // The limit is the storage policy's, read once the dialog opens rather than
  // restated as a browser constant.
  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    void getMigrationUploadLimit()
      .then((policy) => { if (active) setMaxFileSize(policy.maxFileSize); })
      .catch(() => { if (active) setMaxFileSize(null); });
    return () => { active = false; };
  }, [isOpen]);

  // Uploads can use the connectors' data-only rosters even while pull
  // discovery is pending or unavailable.
  const uploadRoster = source === 'connectwise-psa-csv' ? connectWiseRecordTypes
    : source === 'mspmanager-odata' ? mspManagerRecordTypes
      : source === 'halopsa-rest' ? haloPsaRecordTypes : undefined;

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    void Promise.all([
      getMigrationPullCapabilities().catch(() => null),
      listMigrationSourceConnections().catch(() => []),
    ]).then(([pull, saved]) => {
      if (!active) return;
      setCapabilities(pull);
      setConnections(saved);
    });
    return () => { active = false; };
  }, [isOpen]);

  const pullSource: MigrationPullSourceDescriptor | undefined = useMemo(
    () => capabilities?.sources.find((candidate) => candidate.sourceType === source),
    [capabilities, source],
  );
  const savedForSource = useMemo(
    () => connections.filter((connection) => connection.sourceType === source),
    [connections, source],
  );

  // A source without a puller has nothing to connect to, so the tabs are not
  // offered and the upload form is the whole dialog (F042).
  useEffect(() => {
    setTab(pullSource ? 'connect' : 'upload');
    setConnectionId('');
    setConnectionValues(pullSource ? connectionDefaults(pullSource) : {});
    setConnectionName('');
  }, [pullSource]);

  const limitMegabytes = maxFileSize === null ? null : megabytes(maxFileSize);
  const totals = useMemo(() => ({
    committed: progress.reduce((sum, item) => sum + item.committed, 0),
    total: progress.reduce((sum, item) => sum + item.total, 0),
  }), [progress]);

  /** Another file or record type has other columns or fields. */
  const forgetColumns = useCallback(() => {
    setColumns(null);
    setIsMapping(false);
  }, []);

  const resetUploadState = useCallback(() => {
    setSelected([]);
    forgetColumns();
    setExcludeRecordTypes([]);
    setProgress([]);
    setUploadError(null);
    setSnipeItApiToken('');
  }, [forgetColumns]);

  const resetAndClose = useCallback(() => {
    if (isUploading || isReadingColumns) {
      // The same button cancels: an upload in flight is aborted, not abandoned.
      abort.current?.abort();
      return;
    }
    resetUploadState();
    setSnipeItBaseUrl('');
    setSnipeItMode('api');
    setSource('generic');
    onClose();
  }, [isReadingColumns, isUploading, onClose, resetUploadState]);

  const handleSnipeItApiConnect = useCallback(async () => {
    const trimmedUrl = snipeItBaseUrl.trim();
    const trimmedToken = snipeItApiToken.trim();
    if (!trimmedUrl) {
      setUploadError(migrationUploadErrorCopy('AMP_SNIPEIT_URL_INVALID'));
      return;
    }
    if (!trimmedToken) {
      setUploadError(migrationUploadErrorCopy('AMP_SNIPEIT_TOKEN_MISSING'));
      return;
    }

    const controller = new AbortController();
    abort.current = controller;
    setIsUploading(true);
    setUploadError(null);
    try {
      const response = await fetch('/api/migrations/jobs/snipeit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          baseUrl: trimmedUrl,
          apiToken: trimmedToken,
          sourceAccountKey: sourceAccount,
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        const code = typeof result.error === 'string' ? result.error : 'AMP_SNIPEIT_PULL_FAILED';
        setUploadError({
          ...migrationUploadErrorCopy(code),
          values: {
            files: Array.isArray(result.files) ? result.files.join(', ') : '',
            megabytes: limitMegabytes ?? 0,
          },
        });
        return;
      }
      resetUploadState();
      setSnipeItBaseUrl('');
      onCreated(result.migrationJobId);
    } catch (error) {
      if ((error as { name?: string })?.name === 'AbortError') {
        setUploadError(migrationUploadErrorCopy('AMP_UPLOAD_INTERRUPTED'));
        return;
      }
      setUploadError(migrationUploadErrorCopy('AMP_SNIPEIT_PULL_FAILED'));
    } finally {
      abort.current = null;
      setIsUploading(false);
    }
  }, [onCreated, resetUploadState, snipeItApiToken, snipeItBaseUrl, sourceAccount]);

  /** Says what is wrong with the selection before anything leaves the browser. */
  const selectionIsUsable = useCallback((): boolean => {
    if (selected.length === 0) return false;
    // Storage takes no file without bytes, so the converter never gets to say this one is empty.
    const empty = selected.find((file) => file.size === 0 && file.name.toLowerCase().endsWith('.csv'));
    if (empty) {
      setUploadError({ ...migrationUploadErrorCopy(source === 'generic' ? 'AMP_SPREADSHEET_NO_HEADER' : 'AMP_CSV_EMPTY'), ...(selected.length > 1 && { file: empty.name }) });
      return false;
    }
    if (maxFileSize !== null && selected.some((file) => file.size > maxFileSize)) {
      setUploadError({ ...migrationUploadErrorCopy('AMP_LIMIT_EXCEEDED'), values: { megabytes: megabytes(maxFileSize) } });
      return false;
    }
    return true;
  }, [maxFileSize, selected, source]);

  /** Reads the columns of the chosen spreadsheet on the server and shows where they will go. */
  const handleReadColumns = useCallback(async () => {
    if (!selectionIsUsable()) return;
    if (columns) {
      setIsMapping(true);
      return;
    }
    const controller = new AbortController();
    abort.current = controller;
    setIsReadingColumns(true);
    setUploadError(null);
    try {
      const response = await fetch('/api/migrations/jobs/inspect', {
        method: 'POST',
        headers: { 'x-amp-file-name': encodeURIComponent(selected[0].name), 'x-amp-entity-type': entityType },
        signal: controller.signal,
        body: selected[0],
      });
      const result = await response.json();
      if (!response.ok) {
        const { error, row, found, expected, params } = result;
        setUploadError({
          ...migrationUploadErrorCopy(typeof error === 'string' ? error : 'AMP_SPREADSHEET_INVALID'),
          values: { row, found, expected, ...spreadsheetErrorValues(params), megabytes: megabytes(MAX_SPREADSHEET_INSPECT_BYTES) },
        });
        return;
      }
      setColumns({ read: result, mapping: result.mapping });
      setIsMapping(true);
    } catch {
      // Cancelling is the user's own doing and needs no message.
      if (!controller.signal.aborted) setUploadError(migrationUploadErrorCopy('AMP_SPREADSHEET_INVALID'));
    } finally {
      abort.current = null;
      setIsReadingColumns(false);
    }
  }, [columns, entityType, selected, selectionIsUsable]);

  const handleUpload = useCallback(async () => {
    if (!selectionIsUsable()) return;
    const controller = new AbortController();
    abort.current = controller;
    setIsUploading(true);
    setUploadError(null);
    setProgress([]);
    try {
      if (source === 'generic' && columns && selected.length === 1) {
        const [file] = selected;
        const mapping = encodeURIComponent(JSON.stringify(columns.mapping));
        // Large mappings travel in the JSON job request so the HTTP headers stay small.
        if (file.size <= MAX_SPREADSHEET_INSPECT_BYTES && mapping.length <= 4096) {
          const response = await fetch('/api/migrations/spreadsheet', {
            method: 'POST',
            headers: {
              'x-amp-file-name': encodeURIComponent(file.name),
              'x-amp-file-size': String(file.size),
              'x-amp-entity-type': entityType,
              'x-amp-column-mapping': mapping,
            },
            body: file,
            signal: controller.signal,
          });
          const result = await response.json();
          if (!response.ok) {
            setUploadError({
              ...migrationUploadErrorCopy(typeof result.error === 'string' ? result.error : ''),
              values: { ...spreadsheetErrorValues(result.params), megabytes: megabytes(MAX_SPREADSHEET_INSPECT_BYTES) },
              diagnostics: Array.isArray(result.diagnostics) ? result.diagnostics : [],
            });
            return;
          }
          resetUploadState();
          onCreated(result.migrationJobId);
          return;
        }
      }
      setProgress(selected.map((file) => ({ name: file.name, committed: 0, total: file.size })));
      const uploaded: UploadedSourceFile[] = [];
      for (const [index, file] of selected.entries()) {
        const stored = await uploadFileInSession({
          file,
          purpose: 'migration-source',
          signal: controller.signal,
          onProgress: ({ committed }) => setProgress((current) => current.map(
            (item, position) => (position === index ? { ...item, committed } : item),
          )),
        });
        uploaded.push(stored);
      }

      // The selector's first option offers a package and a spreadsheet as one
      // choice; the file decides which of the two this is. An .amp package
      // needs neither an entity type nor a source account.
      const sourceType = migrationSourceTypeForSelection(source, uploaded.map((file) => file.file_name));
      const response = await fetch('/api/migrations/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fileIds: uploaded.map((file) => file.file_id),
          ...(excludeRecordTypes.length ? { excludeRecordTypes } : {}),
          sourceType,
          ...(sourceType === 'generic' ? { entityType, ...(columns ? { columnMapping: columns.mapping } : {}) }
            : sourceType === 'amp' ? {} : { sourceAccountKey: sourceAccount }),
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        const code = typeof result.error === 'string' ? result.error : '';
        setUploadError({
          ...migrationUploadErrorCopy(code),
          values: {
            files: Array.isArray(result.files) ? result.files.join(', ') : '',
            megabytes: limitMegabytes ?? 0,
          },
        });
        return;
      }
      resetUploadState();
      onCreated(result.migrationJobId);
    } catch (error) {
      if (controller.signal.aborted) {
        setUploadError(migrationUploadErrorCopy('AMP_UPLOAD_INTERRUPTED'));
        return;
      }
      if (error instanceof UploadSessionClientError) {
        // A cancelled upload is the operator's own doing: say what happened and
        // let them select again, rather than reporting a failure.
        const copy = migrationUploadErrorCopy(SESSION_ERROR_CODES[error.reason]);
        setUploadError({
          ...copy,
          values: { megabytes: error.details.maxFileSize ? megabytes(error.details.maxFileSize) : (limitMegabytes ?? 0) },
        });
        return;
      }
      setUploadError(migrationUploadErrorCopy('AMP_UPLOAD_FAILED'));
    } finally {
      abort.current = null;
      setIsUploading(false);
    }
  }, [columns, entityType, excludeRecordTypes, limitMegabytes, onCreated, resetUploadState, selected, selectionIsUsable, source, sourceAccount]);

  /**
   * Save the connection (or name one already saved) and let the job do the
   * rest. Nothing here talks to the source: the check runs in the pull runner,
   * so it always happens from the same network position as the copy itself.
   */
  const handleConnect = useCallback(async () => {
    if (!pullSource) return;
    setIsConnecting(true);
    setUploadError(null);
    try {
      const response = await fetch('/api/migrations/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sourceType: pullSource.sourceType,
          sourceAccountKey: sourceAccount,
          ...(excludeRecordTypes.length ? { excludeRecordTypes } : {}),
          ...(connectionId
            ? { connectionId }
            : { connectionName, connection: connectionValues }),
        }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        setUploadError(migrationUploadErrorCopy(typeof result.error === 'string' ? result.error : ''));
        return;
      }
      // The secret leaves browser state the moment the job exists.
      setConnectionValues(connectionDefaults(pullSource));
      setConnectionName('');
      setExcludeRecordTypes([]);
      onCreated(result.migrationJobId);
    } catch {
      setUploadError(migrationUploadErrorCopy('AMP_UPLOAD_FAILED'));
    } finally {
      setIsConnecting(false);
    }
  }, [connectionId, connectionName, connectionValues, excludeRecordTypes, onCreated, pullSource, sourceAccount]);

  const canConnect = Boolean(pullSource) && (
    connectionId !== ''
    || (connectionName.trim().length > 0 && pullSource!.fields.some(
      (field) => field.kind === 'secret' && String(connectionValues[field.name] ?? '').length > 0,
    ))
  );

  const sourceUpload = SOURCE_UPLOAD[source];
  const spreadsheetSelected = source === 'generic' && selected.length === 1 && /\.(csv|xlsx)$/i.test(selected[0].name);

  // A file too large to read while the user waits goes straight to the import, which matches the column names it knows.
  const tooLargeToMap = spreadsheetSelected && selected[0].size > MAX_SPREADSHEET_INSPECT_BYTES;
  const columnsComeFirst = spreadsheetSelected && !tooLargeToMap && !isMapping;
  const formDisabled = isUploading || isReadingColumns;

  const uploadProgress = progress.length > 0 && (
    <div className="space-y-2" data-testid="amp-upload-progress">
      <p className="text-xs font-medium text-foreground">
        {t('importExport.migration.upload.progressOverall', {
          defaultValue: 'Uploaded {{uploaded}} of {{total}} MB',
          uploaded: megabytes(totals.committed),
          total: megabytes(totals.total),
        })}
      </p>
      <ul className="space-y-1 text-xs text-muted-foreground">
        {progress.map((item) => (
          <li key={item.name} className="flex items-center justify-between gap-2">
            <span className="truncate">{item.name}</span>
            <span className="shrink-0 font-mono">
              {item.total === 0 ? 100 : Math.floor((item.committed / item.total) * 100)}%
            </span>
          </li>
        ))}
      </ul>
    </div>
  );

  /** One error line for both halves of the dialog, and for the step after them. */
  const errorLine = uploadError && (
    <Alert variant="destructive" className="mt-4">
      <AlertDescription>
        {uploadError.file ? `${uploadError.file}: ` : ''}
        {migrationDisplayErrorMessage(uploadError, t)}
        {!!uploadError.diagnostics?.length && (
          <ul className="mt-2 max-h-56 space-y-1 overflow-y-auto pl-1 text-sm">
            {uploadError.diagnostics.map((note, index) => (
              <li key={`${note.code}-${index}`} className="flex items-start gap-2">
                <Badge variant="outline" size="sm" className="mt-0.5 shrink-0 font-mono">{note.code}</Badge>
                <span className="break-words">{translateConversionDiagnostic(note, t)}</span>
              </li>
            ))}
          </ul>
        )}
      </AlertDescription>
    </Alert>
  );

  /**
   * The upload form is the fallback and the only way in for a
   * source with no puller (FR, goal 10), and Snipe-IT's own files mode.
   * Declared here so both the tabbed and the untabbed dialog render exactly
   * the same thing.
   */
  const uploadBody = (
    <>
      {sourceUpload && <>
        <p className="text-sm">{t(excludeRecordTypes.length > 0
          ? 'importExport.migration.selection.upload'
          : sourceUpload.instructions)}</p>
        {source === 'mspmanager-odata' && <p className="text-sm">{t('importExport.migration.mspManager.workbook')}</p>}
        <p className="text-xs text-muted-foreground">
          {/* A source with a record type roster states these per selection; others say it in their omissions. */}
          {uploadRoster && <>
            {!excludeRecordTypes.includes('contracts') && t('importExport.migration.selection.contractDrafts')}{' '}
            {!excludeRecordTypes.includes('time_entries') && t('importExport.migration.selection.technicians')}{' '}
            {!excludeRecordTypes.includes('attachments') && t('importExport.migration.selection.attachmentMetadata')}{' '}
          </>}
          {t(sourceUpload.omissions)}
        </p>
      </>}
          <div className="space-y-2">
            <Label htmlFor="amp-package-file-input">{t('importExport.migration.upload.fileLabel', { defaultValue: 'Package or spreadsheet' })}</Label>
            <Input
              id="amp-package-file-input"
              type="file"
              key={`${source}-${snipeItMode}`}
              multiple={source !== 'generic'}
              accept={sourceUpload?.accept ?? (source === 'snipeit' ? '.json' : '.amp,.csv,.xlsx')}
              disabled={formDisabled}
              onChange={(event) => {
                setSelected(Array.from(event.target.files ?? []));
                forgetColumns();
                setProgress([]);
                setUploadError(null);
              }}
            />
            <p className="text-xs text-muted-foreground">
              {limitMegabytes === null
                ? t('importExport.migration.upload.fileHintNoLimit', { defaultValue: 'AMP (.amp) or CSV/XLSX. Spreadsheets and source exports are converted in the background; nothing is imported until you run the migration.' })
                : t('importExport.migration.upload.fileHint', { defaultValue: 'AMP (.amp) or CSV/XLSX, up to {{megabytes}} MB per file. Spreadsheets and source exports are converted in the background; nothing is imported until you run the migration.', megabytes: limitMegabytes })}
            </p>
          </div>
          {spreadsheetSelected && (
            <div className="space-y-2">
              <Label htmlFor="amp-spreadsheet-entity">{t('importExport.migration.upload.entityLabel', { defaultValue: 'Spreadsheet records represent' })}</Label>
              <CustomSelect id="amp-spreadsheet-entity" value={entityType} onValueChange={(value) => { if (isSpreadsheetEntityType(value)) { setEntityType(value); forgetColumns(); } }} disabled={formDisabled} options={[
                { value: 'assets', label: t('importExport.migration.spreadsheet.entities.assets', { defaultValue: 'Assets (legacy asset import)' }) }, { value: 'organizations', label: t('importExport.migration.spreadsheet.entities.organizations', { defaultValue: 'Organizations' }) }, { value: 'locations', label: t('importExport.migration.spreadsheet.entities.locations', { defaultValue: 'Locations' }) }, { value: 'contacts', label: t('importExport.migration.spreadsheet.entities.contacts', { defaultValue: 'Contacts' }) }, { value: 'tickets', label: t('importExport.migration.spreadsheet.entities.tickets', { defaultValue: 'Tickets' }) }, { value: 'ticket_comments', label: t('importExport.migration.spreadsheet.entities.ticketComments', { defaultValue: 'Ticket comments' }) },
                { value: 'products', label: t('importExport.migration.spreadsheet.entities.products', { defaultValue: 'Products (catalog / price list)' }) },
                { value: 'vendor_products', label: t('importExport.migration.spreadsheet.entities.vendorProducts', { defaultValue: 'Vendor price list (distributor costs)' }) },
              ]} />
              {!tooLargeToMap && (
                <p className="text-xs text-muted-foreground">{t('importExport.migration.spreadsheet.headersHint', { defaultValue: 'Common English and German column names are recognized automatically. In the next step you check which field each column goes to. Columns without a field are kept as extra fields; for assets you can match them to custom asset type fields during Configure.' })}</p>
              )}
              {(entityType === 'products' || entityType === 'vendor_products') && (
                <p className="text-xs text-muted-foreground">{t('importExport.migration.spreadsheet.productsHint', { defaultValue: 'Prices and costs are read as decimal amounts (for example 1,299.50) using the currency column when present, otherwise the tenant currency. Negative, non-numeric or over-precise amounts are dropped and reported; the row is still imported. Products match existing products by SKU; vendor price-list rows reference a product by SKU and create or match the vendor by name.' })}</p>
              )}
              {tooLargeToMap && (
                <Alert id="amp-spreadsheet-too-large-to-map" variant="info"><AlertDescription>
                  {t('importExport.migration.spreadsheet.mapping.tooLarge', {
                    defaultValue: 'The columns of files over {{megabytes}} MB cannot be checked here. Columns with known names are matched automatically; the others are kept as extra fields.',
                    megabytes: megabytes(MAX_SPREADSHEET_INSPECT_BYTES),
                  })}
                </AlertDescription></Alert>
              )}
            </div>
          )}

          {!isMapping && uploadProgress}
    </>
  );

  return (
    <Dialog id="amp-upload-package-dialog" isOpen={isOpen} onClose={resetAndClose} title={pullSource
      // A source Alga can connect to opens a dialog that is not about
      // uploading at all, so it is not titled as though it were.
      ? t('importExport.migration.pull.dialogTitle', { defaultValue: 'Start a migration' })
      : isMapping
        ? t('importExport.migration.spreadsheet.mapping.title', { defaultValue: 'Match columns to fields' })
        : t('importExport.migration.upload.title', { defaultValue: 'Upload migration package' })}>
      <DialogContent>
        {isMapping && columns && (
          <div className="space-y-4">
            <p className="text-sm font-medium break-words">{selected[0]?.name}</p>
            <MigrationSpreadsheetMappingStep
              entityType={entityType}
              columns={columns.read}
              mapping={columns.mapping}
              onMappingChange={(mapping) => { setColumns({ ...columns, mapping }); setUploadError(null); }}
              disabled={isUploading}
            />
            {uploadProgress}
          </div>
        )}
        {/* Hidden, not removed: a file input that is made again no longer names the chosen file. */}
        <div className={isMapping ? 'hidden' : 'space-y-4'}>
          <Label htmlFor="amp-import-source">{t('importExport.migration.mspManager.source')}</Label>
          <CustomSelect id="amp-import-source" value={source} disabled={formDisabled} onValueChange={(value) => { resetUploadState(); setSource(value as MigrationSourceType); }} options={MIGRATION_SOURCE_PICKER.map((entry) => ({
            value: entry.sourceType,
            label: migrationSourceTypeLabel(entry.sourceType, t),
          }))} />
          {source === 'snipeit' ? (
            <div className="space-y-3">
              <p className="text-sm">
                {t('importExport.migration.snipeIt.instructions', {
                  defaultValue: 'Connect to Snipe-IT via read-only API to pull companies, locations, users, categories, manufacturers, models, status labels, suppliers, hardware with custom fields, open checkouts, checkout activity history, licenses with seats, accessories, consumables, and components — or upload JSON files saved with alga-migrate snipeit pull.',
                })}
              </p>
              <div className="space-y-2">
                <Label htmlFor="amp-snipeit-mode">
                  {t('importExport.migration.snipeIt.modeLabel', { defaultValue: 'Import method' })}
                </Label>
                <CustomSelect
                  id="amp-snipeit-mode"
                  value={snipeItMode}
                  disabled={isUploading}
                  onValueChange={(value) => {
                    resetUploadState();
                    setSnipeItMode(value as 'api' | 'files');
                  }}
                  options={[
                    { value: 'api', label: t('importExport.migration.snipeIt.modeApi', { defaultValue: 'Connect to Snipe-IT API (read-only)' }) },
                    { value: 'files', label: t('importExport.migration.snipeIt.modeFiles', { defaultValue: 'Upload pulled Snipe-IT JSON files' }) },
                  ]}
                />
              </div>
              {snipeItMode === 'api' && (
                <>
                  <div className="space-y-2">
                    <Label htmlFor="amp-snipeit-base-url">
                      {t('importExport.migration.snipeIt.baseUrlLabel', { defaultValue: 'Snipe-IT base URL' })}
                    </Label>
                    <Input
                      id="amp-snipeit-base-url"
                      type="url"
                      placeholder="https://assets.example.com"
                      value={snipeItBaseUrl}
                      disabled={isUploading}
                      onChange={(event) => {
                        setSnipeItBaseUrl(event.target.value);
                        setUploadError(null);
                      }}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="amp-snipeit-api-token">
                      {t('importExport.migration.snipeIt.apiTokenLabel', { defaultValue: 'API token' })}
                    </Label>
                    <Input
                      id="amp-snipeit-api-token"
                      type="password"
                      autoComplete="off"
                      value={snipeItApiToken}
                      disabled={isUploading}
                      onChange={(event) => {
                        setSnipeItApiToken(event.target.value);
                        setUploadError(null);
                      }}
                    />
                    <p className="text-xs text-muted-foreground">
                      {t('importExport.migration.snipeIt.tokenSecurityHint', {
                        defaultValue: 'Used once for read-only GET requests during this pull. Never stored, logged, or included in the migration package.',
                      })}
                    </p>
                  </div>
                </>
              )}
              <div className="space-y-2">
                <Label htmlFor="amp-source-account">{t('importExport.migration.mspManager.accountLabel')}</Label>
                <Input id="amp-source-account" value={sourceAccount} maxLength={80} disabled={isUploading}
                  onChange={(event) => setSourceAccount(event.target.value)} />
                <p className="text-xs text-muted-foreground">
                  {t('importExport.migration.snipeIt.accountHelp', {
                    defaultValue: 'Keep the same key on re-imports from this Snipe-IT instance so matched assets keep their source identity.',
                  })}
                </p>
              </div>
              <p className="text-xs text-muted-foreground">
                {t('importExport.migration.snipeIt.omissions', {
                  defaultValue: 'Hardware is reconciled against existing RMM-synced devices before anything is written. Licenses import with their seat holders; accessories, consumables, and components import as stock in one stock location per Snipe-IT location. Product keys are never pulled.',
                })}
              </p>
            </div>
          ) : sourceUpload && (
            <>
              <Label htmlFor="amp-source-account">{t('importExport.migration.mspManager.accountLabel')}</Label>
              <Input id="amp-source-account" value={sourceAccount} maxLength={80} disabled={isUploading || isConnecting}
                onChange={(event) => setSourceAccount(event.target.value)} />
              <p className="text-xs text-muted-foreground">{t(sourceUpload.accountHelp)}</p>
            </>
          )}

          <MigrationRecordTypePicker roster={pullSource?.recordTypes ?? uploadRoster} excluded={excludeRecordTypes}
            pullSourceType={tab === 'connect' ? pullSource?.sourceType : undefined}
            onChange={setExcludeRecordTypes} disabled={isUploading || isConnecting} />
          {pullSource && (
            <Tabs value={tab} onValueChange={(next) => setTab(next as 'connect' | 'upload')}>
              <TabsList>
                <TabsTrigger id="amp-pull-connect-tab" value="connect">
                  {t('importExport.migration.pull.tabs.connect', { defaultValue: 'Connect' })}
                </TabsTrigger>
                <TabsTrigger id="amp-pull-upload-tab" value="upload">
                  {t('importExport.migration.pull.tabs.upload', { defaultValue: 'Upload files' })}
                </TabsTrigger>
              </TabsList>
              <TabsContent value="connect" className="space-y-4 pt-4">
                <p className="text-sm text-muted-foreground">
                  {t('importExport.migration.pull.connect.description', {
                    defaultValue: 'Alga connects to the source system and downloads the data itself. You will see what it holds, and what your options select, before anything is copied.',
                  })}
                </p>
                {savedForSource.length > 0 && (
                  <div className="space-y-1">
                    <Label htmlFor="amp-pull-saved-connection">
                      {t('importExport.migration.pull.connect.savedLabel', { defaultValue: 'Use a saved connection' })}
                    </Label>
                    <CustomSelect
                      id="amp-pull-saved-connection"
                      value={connectionId}
                      disabled={isConnecting}
                      onValueChange={(value) => setConnectionId(value)}
                      options={[
                        { value: '', label: t('importExport.migration.pull.connect.savedNew', { defaultValue: 'A new connection' }) },
                        ...savedForSource.map((connection) => ({
                          value: connection.connectionId,
                          label: connection.name,
                        })),
                      ]}
                    />
                  </div>
                )}
                {connectionId === '' && (
                  <>
                    <div className="space-y-1">
                      <Label htmlFor="amp-pull-connection-name">
                        {t('importExport.migration.pull.connect.nameLabel', { defaultValue: 'Name for this connection' })}
                      </Label>
                      <Input
                        id="amp-pull-connection-name"
                        value={connectionName}
                        maxLength={120}
                        disabled={isConnecting}
                        onChange={(event) => setConnectionName(event.target.value)}
                      />
                      <p className="text-xs text-muted-foreground">
                        {t('importExport.migration.pull.connect.nameHelp', { defaultValue: 'Shown in your list of saved connections.' })}
                      </p>
                    </div>
                    <MigrationConnectForm
                      source={pullSource}
                      capabilities={capabilities ?? { sources: [], outboundAddresses: [], allowPrivateAddresses: false }}
                      values={connectionValues}
                      onChange={setConnectionValues}
                      disabled={isConnecting}
                    />
                  </>
                )}
              </TabsContent>
              <TabsContent value="upload" className="space-y-4 pt-4">
                {uploadBody}
              </TabsContent>
            </Tabs>
          )}
          {!pullSource && !(source === 'snipeit' && snipeItMode === 'api') && uploadBody}

        </div>
        {errorLine}
      </DialogContent>
      <DialogFooter>
        <Button id="amp-upload-cancel-button" variant="outline" onClick={resetAndClose}>
          {isUploading || isReadingColumns
            ? t('importExport.migration.actions.cancel', { defaultValue: 'Cancel' })
            : t('importExport.migration.actions.close', { defaultValue: 'Close' })}
        </Button>
        {isMapping && (
          <Button id="amp-spreadsheet-mapping-back" variant="outline" onClick={() => { setIsMapping(false); setUploadError(null); }} disabled={isUploading}>
            {tCommon('actions.back', { defaultValue: 'Back' })}
          </Button>
        )}
        {columnsComeFirst ? (
          <Button id="amp-upload-next-button" onClick={() => void handleReadColumns()} disabled={isReadingColumns}>
            {isReadingColumns ? (
              <span className="flex items-center gap-2">
                <Spinner size="sm" />
                {t('importExport.migration.spreadsheet.mapping.reading', { defaultValue: 'Reading columns…' })}
              </span>
            ) : (
              tCommon('actions.next', { defaultValue: 'Next' })
            )}
          </Button>
        ) : pullSource && tab === 'connect' ? (
          <Button id="amp-pull-connect-button" onClick={() => void handleConnect()} disabled={!canConnect || isConnecting}>
            {isConnecting ? (
              <span className="flex items-center gap-2">
                <Spinner size="sm" />
                {t('importExport.migration.pull.connect.connecting', { defaultValue: 'Connecting…' })}
              </span>
            ) : (
              t('importExport.migration.pull.connect.submit', { defaultValue: 'Connect and continue' })
            )}
          </Button>
        ) : (
          <Button
            id="amp-upload-submit-button"
            onClick={() => void (source === 'snipeit' && snipeItMode === 'api' ? handleSnipeItApiConnect() : handleUpload())}
            disabled={
              isUploading ||
              (isMapping && columns !== null && !isSpreadsheetMappingComplete(entityType, columns.mapping)) ||
              (source === 'snipeit' && snipeItMode === 'api'
                ? !snipeItBaseUrl.trim() || !snipeItApiToken.trim()
                : selected.length === 0)
            }
          >
            {isUploading ? (
              <span className="flex items-center gap-2">
                <Spinner size="sm" />
                {source === 'snipeit' && snipeItMode === 'api'
                  ? t('importExport.migration.snipeIt.pulling', { defaultValue: 'Pulling from Snipe-IT…' })
                  : t('importExport.migration.upload.uploading', { defaultValue: 'Uploading…' })}
              </span>
            ) : source === 'snipeit' && snipeItMode === 'api' ? (
              t('importExport.migration.snipeIt.connectSubmit', { defaultValue: 'Pull & start import' })
            ) : (
              t('importExport.migration.upload.submit', { defaultValue: 'Upload' })
            )}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
};

export default MigrationJobsHome;
