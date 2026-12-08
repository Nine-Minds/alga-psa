'use client';

import { translateConversionDiagnostic, type ConversionDiagnostic } from './migrationConversionMessages';

import { useCallback, useEffect, useState } from 'react';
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
import type { AmpDiagnostic } from '@alga-psa/migration-sdk';
import type { AmpEntityType } from '@alga-psa/migration-spec';
import { listMigrationJobs } from '@/lib/migrations/migrationActions';
import { MAX_MIGRATION_UPLOAD_BYTES, MIGRATION_PHASE_ORDER, type MigrationJobSummary } from '@/lib/migrations/types';
import { MAX_IN_REQUEST_CONVERSION_BYTES } from '@/lib/migrations/conversionThresholds';
import {
  formatMigrationTimestamp,
  migrationEntityLabel,
  migrationDiagnosticMessage,
  migrationDisplayErrorMessage,
  type MigrationDisplayError,
  migrationOutcomeBadge,
  migrationUploadErrorCopy,
} from './migrationUi';

const MAX_PACKAGE_MEGABYTES = Math.round(MAX_MIGRATION_UPLOAD_BYTES / (1024 * 1024));
/** Spreadsheets and source exports are converted in the request, so they get the smaller cap. */
const MAX_CONVERSION_MEGABYTES = Math.round(MAX_IN_REQUEST_CONVERSION_BYTES / (1024 * 1024));

/** True when the selection needs conversion; a prebuilt .amp package does not. */
const converts = (source: string, file: File | null): boolean =>
  source !== 'generic' || (file !== null && /\.(csv|xlsx)$/i.test(file.name));
const AMP_DOCS_URL = 'https://github.com/nine-minds/alga-psa/tree/main/docs/reference/amp';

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

  const handleUploaded = useCallback(
    (migrationJobId: string, rejected: boolean) => {
      if (!rejected) {
        setUploadOpen(false);
        onSelectJob(migrationJobId);
        return;
      }

      void loadJobs(false);
    },
    [loadJobs, onSelectJob]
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
                  const badge = migrationOutcomeBadge(job.state, job.entityCounts, t);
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

      <UploadPackageDialog
        isOpen={isUploadOpen}
        onClose={() => setUploadOpen(false)}
        onUploaded={handleUploaded}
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
  onUploaded: (migrationJobId: string, rejected: boolean) => void;
}

const UploadPackageDialog = ({ isOpen, onClose, onUploaded }: UploadPackageDialogProps): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  const [source, setSource] = useState('generic');
  const [sourceAccount, setSourceAccount] = useState('default');
  const [feedFiles, setFeedFiles] = useState<File[]>([]);
  const [file, setFile] = useState<File | null>(null);
  const [entityType, setEntityType] = useState<AmpEntityType>('assets');
  const [isUploading, setIsUploading] = useState(false);
  const [uploadError, setUploadError] = useState<MigrationDisplayError | null>(null);
  const [rejectionDiagnostics, setRejectionDiagnostics] = useState<AmpDiagnostic[] | null>(null);
  const [stageDiagnostics, setStageDiagnostics] = useState<ConversionDiagnostic[] | null>(null);
  const [stagedJobId, setStagedJobId] = useState<string | null>(null);

  const resetUploadState = useCallback(() => {
    setFile(null);
    setFeedFiles([]);
    setSource('generic');
    setUploadError(null);
    setRejectionDiagnostics(null);
    setStageDiagnostics(null);
    setStagedJobId(null);
  }, []);

  const resetAndClose = useCallback(() => {
    if (isUploading) {
      return;
    }
    resetUploadState();
    onClose();
  }, [isUploading, onClose, resetUploadState]);

  const continueToStagedJob = useCallback(() => {
    const jobId = stagedJobId;
    resetUploadState();
    if (jobId) {
      onUploaded(jobId, false);
    }
  }, [onUploaded, resetUploadState, stagedJobId]);

  const handleUpload = useCallback(async () => {
    const sourceExport = source !== 'generic';
    if (!file && !sourceExport) {
      return;
    }
    const selectedBytes = sourceExport ? feedFiles.reduce((sum, item) => sum + item.size, 0) : file!.size;
    if (selectedBytes > MAX_MIGRATION_UPLOAD_BYTES) {
      setUploadError({ key: 'importExport.migration.upload.tooLarge', defaultValue: 'Migration packages must be {{megabytes}} MB or smaller.', values: { megabytes: MAX_PACKAGE_MEGABYTES } });
      return;
    }
    // Conversion still happens inside the request, so say so before sending
    // bytes the route will refuse anyway.
    if (converts(source, file) && selectedBytes > MAX_IN_REQUEST_CONVERSION_BYTES) {
      setUploadError({ ...migrationUploadErrorCopy('AMP_CONVERSION_TOO_LARGE'), values: { megabytes: MAX_CONVERSION_MEGABYTES } });
      return;
    }

    setIsUploading(true);
    setUploadError(null);
    setRejectionDiagnostics(null);
    setStageDiagnostics(null);
    setStagedJobId(null);
    try {
      const spreadsheet = converts(source, file);
      const response = await fetch(spreadsheet ? '/api/migrations/spreadsheet' : '/api/migrations/upload', {
        method: 'POST',
        headers: {
          'content-type': file?.type || 'application/vnd.alga.amp+zip',
          'x-amp-file-size': String(sourceExport ? feedFiles.reduce((sum, item) => sum + item.size, 0) : file!.size),
          'x-amp-file-name': encodeURIComponent(file?.name ?? source),
          ...(spreadsheet ? { 'x-amp-entity-type': entityType } : {}),
          ...(sourceExport ? { 'x-amp-source': source, 'x-amp-source-account': sourceAccount, 'x-amp-feed-files': JSON.stringify(feedFiles.map(({ name, size }) => ({ name, size }))) } : {}),
        },
        body: sourceExport ? new Blob(feedFiles) : file,
      });
      const result = await response.json();
      if (!response.ok) {
        // A rejected conversion lists its findings under the rejection heading instead of a one-line error.
        if (result.error === 'AMP_PACKAGE_REJECTED' && Array.isArray(result.diagnostics)) {
          setRejectionDiagnostics(result.diagnostics);
          return;
        }
        const code = typeof result.error === 'string' ? result.error : '';
        const copy = migrationUploadErrorCopy(code);
        setUploadError({ ...copy, values: { files: Array.isArray(result.files) ? result.files.join(', ') : '', megabytes: code === 'AMP_CONVERSION_TOO_LARGE' ? MAX_CONVERSION_MEGABYTES : MAX_PACKAGE_MEGABYTES } });
        return;
      }
      if (result.state === 'rejected') {
        setRejectionDiagnostics(result.diagnostics);
        onUploaded(result.migrationJobId, true);
        return;
      }
      // Surface conversion diagnostics after a successful stage so an ignored
      // client or name column is visible before the user reaches apply.
      const conversionDiagnostics = Array.isArray(result.conversionDiagnostics)
        ? result.conversionDiagnostics.filter(
            (diagnostic: { code?: unknown; message?: unknown }) =>
              typeof diagnostic?.message === 'string' && diagnostic.message.length > 0
          )
        : [];
      if (conversionDiagnostics.length > 0) {
        setStageDiagnostics(conversionDiagnostics);
        setStagedJobId(result.migrationJobId);
        return;
      }
      setFile(null);
      onUploaded(result.migrationJobId, false);
    } catch {
      const copy = migrationUploadErrorCopy('AMP_UPLOAD_FAILED');
      setUploadError(copy);
    } finally {
      setIsUploading(false);
    }
  }, [entityType, file, feedFiles, source, sourceAccount, onUploaded]);

  return (
    <Dialog id="amp-upload-package-dialog" isOpen={isOpen} onClose={resetAndClose} title={t('importExport.migration.upload.title', { defaultValue: 'Upload migration package' })}>
      <DialogContent>
        <div className="space-y-4">
          <Label htmlFor="amp-import-source">{t('importExport.migration.mspManager.source')}</Label>
          <CustomSelect id="amp-import-source" value={source} disabled={isUploading} onValueChange={(value) => { resetUploadState(); setSource(value); }} options={[
            { value: 'generic', label: t('importExport.migration.mspManager.generic') },
            { value: 'mspmanager-odata', label: 'N-able MSP Manager' },
            { value: 'connectwise-psa-csv', label: 'ConnectWise PSA (Manage)' },
          ]} />
          {source !== 'generic' && <>
            <p className="text-sm">{t(source === 'connectwise-psa-csv' ? 'importExport.migration.connectWise.instructions' : 'importExport.migration.mspManager.instructions')}</p>
            <Label htmlFor="amp-source-account">{t('importExport.migration.mspManager.accountLabel')}</Label>
            <Input id="amp-source-account" value={sourceAccount} maxLength={80} disabled={isUploading}
              onChange={(event) => setSourceAccount(event.target.value)} />
            <p className="text-xs text-muted-foreground">{t(source === 'connectwise-psa-csv' ? 'importExport.migration.connectWise.accountHelp' : 'importExport.migration.mspManager.accountHelp')}</p>
            <p className="text-xs text-muted-foreground">{t(source === 'connectwise-psa-csv' ? 'importExport.migration.connectWise.omissions' : 'importExport.migration.mspManager.omissions')}</p>
          </>}
          <div className="space-y-2">
            <Label htmlFor="amp-package-file-input">{t('importExport.migration.upload.fileLabel', { defaultValue: 'Package or spreadsheet' })}</Label>
            <Input
              id="amp-package-file-input"
              type="file"
              key={source}
              multiple={source !== 'generic'}
              accept={source === 'connectwise-psa-csv' ? '.csv' : source === 'mspmanager-odata' ? '.csv,.xlsx,.json' : '.amp,.csv,.xlsx'}
              disabled={isUploading}
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null);
                setFeedFiles(Array.from(event.target.files ?? []));
                setUploadError(null);
                setRejectionDiagnostics(null);
                setStageDiagnostics(null);
                setStagedJobId(null);
              }}
            />
            <p className="text-xs text-muted-foreground">
              {t('importExport.migration.upload.fileHint', { defaultValue: 'AMP (.amp) or CSV/XLSX, up to {{megabytes}} MB. Spreadsheets become an AMP package before staging; nothing is imported until you run the migration.', megabytes: MAX_PACKAGE_MEGABYTES })}
            </p>
            <p className="text-xs text-muted-foreground">
              {t('importExport.migration.upload.conversionLimitHint', { defaultValue: 'Spreadsheets and source exports are converted in the request for now, so they are limited to {{megabytes}} MB. A prebuilt .amp package has no conversion step and keeps the larger limit.', megabytes: MAX_CONVERSION_MEGABYTES })}
            </p>
          </div>
          {source === 'generic' && file && /\.(csv|xlsx)$/i.test(file.name) && (
            <div className="space-y-2">
              <Label htmlFor="amp-spreadsheet-entity">{t('importExport.migration.upload.entityLabel', { defaultValue: 'Spreadsheet records represent' })}</Label>
              <CustomSelect id="amp-spreadsheet-entity" value={entityType} onValueChange={(value) => setEntityType(value as AmpEntityType)} disabled={isUploading} options={[
                { value: 'assets', label: t('importExport.migration.spreadsheet.entities.assets', { defaultValue: 'Assets (legacy asset import)' }) }, { value: 'organizations', label: t('importExport.migration.spreadsheet.entities.organizations', { defaultValue: 'Organizations' }) }, { value: 'locations', label: t('importExport.migration.spreadsheet.entities.locations', { defaultValue: 'Locations' }) }, { value: 'contacts', label: t('importExport.migration.spreadsheet.entities.contacts', { defaultValue: 'Contacts' }) }, { value: 'tickets', label: t('importExport.migration.spreadsheet.entities.tickets', { defaultValue: 'Tickets' }) }, { value: 'ticket_comments', label: t('importExport.migration.spreadsheet.entities.ticketComments', { defaultValue: 'Ticket comments' }) },
                { value: 'products', label: t('importExport.migration.spreadsheet.entities.products', { defaultValue: 'Products (catalog / price list)' }) },
                { value: 'vendor_products', label: t('importExport.migration.spreadsheet.entities.vendorProducts', { defaultValue: 'Vendor price list (distributor costs)' }) },
              ]} />
              <p className="text-xs text-muted-foreground">{t('importExport.migration.spreadsheet.headersHint', { defaultValue: 'Canonical headers are recognized automatically. Other columns can be mapped to custom asset-type fields during Configure. Contacts accept common spellings such as Name, First Name, Last Name, Email, Phone, Title, and Client; legacy asset names such as Asset Name, Asset Type, and Serial Number are preserved through the AMP flow.' })}</p>
              {(entityType === 'products' || entityType === 'vendor_products') && (
                <p className="text-xs text-muted-foreground">{t('importExport.migration.spreadsheet.productsHint', { defaultValue: 'Prices and costs are read as decimal amounts (for example 1,299.50) using the currency column when present, otherwise the tenant currency. Negative, non-numeric or over-precise amounts are dropped and reported; the row is still imported. Products match existing products by SKU; vendor price-list rows reference a product by SKU and create or match the vendor by name.' })}</p>
              )}
            </div>
          )}

          {uploadError && (
            <Alert variant="destructive">
              <AlertDescription>{migrationDisplayErrorMessage(uploadError, t)}</AlertDescription>
            </Alert>
          )}

          {rejectionDiagnostics && (
            <Alert variant="destructive">
              <AlertDescription>
                <span className="font-medium">
                  {t('importExport.migration.upload.rejected', { defaultValue: 'The package was rejected and nothing was staged. Fix these problems in the source package and upload it again:' })}
                </span>
                <ul className="mt-2 max-h-56 space-y-1 overflow-y-auto pl-1 text-sm">
                  {rejectionDiagnostics.map((diagnostic, index) => (
                    <li key={`${diagnostic.code}-${index}`} className="flex items-start gap-2">
                      <Badge variant="outline" size="sm" className="mt-0.5 shrink-0 font-mono">
                        {diagnostic.code}
                      </Badge>
                      <span className="break-words">
                        {migrationDiagnosticMessage(diagnostic, t)}
                        {diagnostic.table ? ` ${t('importExport.migration.upload.tableCaption', { defaultValue: '(table: {{table}})', table: diagnostic.table })}` : ''}
                        {diagnostic.recordId ? ` ${t('importExport.migration.upload.recordCaption', { defaultValue: '(record: {{recordId}})', recordId: diagnostic.recordId })}` : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}

          {stageDiagnostics && (
            <Alert>
              <AlertDescription>
                <span className="font-medium">
                  {t('importExport.migration.upload.stagedWithDiagnostics', { defaultValue: 'The package staged, but some source data needs your attention before you run the import:' })}
                </span>
                <ul className="mt-2 max-h-56 space-y-1 overflow-y-auto pl-1 text-sm">
                  {stageDiagnostics.map((diagnostic, index) => {
                    // Conversion codes (CW_/MSPM_/CSV_*) come from the feed converters and are
                    // not in the generic migration-diagnostic copy map; fall back to that map
                    // for any code the conversion translator does not recognize.
                    const converted = translateConversionDiagnostic(diagnostic, t);
                    return (
                      <li key={`${diagnostic.code}-${index}`} className="flex items-start gap-2">
                        <Badge variant="outline" size="sm" className="mt-0.5 shrink-0 font-mono">
                          {diagnostic.code}
                        </Badge>
                        <span className="break-words">{converted !== diagnostic.message ? converted : migrationDiagnosticMessage(diagnostic, t)}</span>
                      </li>
                    );
                  })}
                </ul>
              </AlertDescription>
            </Alert>
          )}
        </div>
      </DialogContent>
      <DialogFooter>
        {stagedJobId ? (
          <Button id="amp-upload-continue-button" onClick={continueToStagedJob}>
            {t('importExport.migration.upload.continueToConfigure', { defaultValue: 'Continue to configure' })}
          </Button>
        ) : (
          <>
            <Button id="amp-upload-cancel-button" variant="outline" onClick={resetAndClose} disabled={isUploading}>
              {rejectionDiagnostics
                ? t('importExport.migration.actions.close', { defaultValue: 'Close' })
                : t('importExport.migration.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button id="amp-upload-submit-button" onClick={() => void handleUpload()} disabled={(source !== 'generic' ? feedFiles.length === 0 : !file) || isUploading}>
              {isUploading ? (
                <span className="flex items-center gap-2">
                  <Spinner size="sm" />
                  {t('importExport.migration.upload.uploading', { defaultValue: 'Uploading…' })}
                </span>
              ) : (
                t('importExport.migration.upload.submit', { defaultValue: 'Upload' })
              )}
            </Button>
          </>
        )}
      </DialogFooter>
    </Dialog>
  );
};

export default MigrationJobsHome;
