'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import Spinner from '@alga-psa/ui/components/Spinner';
import { SettingsSection, SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import { cancelTenantExport, getTenantExportDetails } from '@/lib/migrations/tenantExportActions';
import { useExportDownload } from '@alga-psa/ui/hooks/useExportDownload';
import { useExportExpiry } from './useExportExpiry';
import { INVOICE_PDF_COUNTS, UNFINISHED_CLOCKS, exportRestoreVerdict } from '@alga-psa/jobs/lib/migrations/transferBlockers';
import type { TenantExportDetails } from '@/lib/migrations/types';
import {
  exportArtifactLabel,
  exportArtifactsAreContent,
  exportDisplayState,
  exportDownloadError,
  exportExclusionDetailMessage,
  exportExclusionReasonLabel,
  exportFailureMessage,
  exportProgressMessage,
  exportRestoreBadge,
  exportStateBadge,
  formatMigrationBytes,
  formatMigrationCount,
  formatMigrationTimestamp,
  migrationDisplayErrorMessage,
  migrationEntityLabel,
  recordsExportLabel,
  type MigrationDisplayError,
} from './migrationUi';

const ACTIVE_REFRESH_MS = 5_000;
/** How many invoice numbers the screen names before the reader asks for all of them. */
const LISTED_INVOICES = 50;
/** Said in the card about invoice PDFs. */
const INVOICE_PDF_CODES = ['INVOICE_PDFS_RENDERED', 'INVOICE_PDF_MISSING'];

interface ExportDetailProps {
  exportJobId: string;
  onBack: () => void;
  onRunAgain: () => void;
}

const ExportDetail = ({ exportJobId, onBack, onRunAgain }: ExportDetailProps): React.JSX.Element => {
  const { t, i18n } = useTranslation('msp/settings');
  const [details, setDetails] = useState<TenantExportDetails | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<MigrationDisplayError | null>(null);
  const isMounted = useRef(true);
  const now = useExportExpiry(details ? [details.export] : []);
  const download = useExportDownload(code => setError(exportDownloadError(code)));

  const load = useCallback(
    async (showSpinner: boolean) => {
      if (showSpinner) setIsLoading(true);
      try {
        const next = await getTenantExportDetails(exportJobId);
        if (!isMounted.current) return;
        setDetails(next);
        setError(null);
      } catch (loadError) {
        if (!isMounted.current) return;
        setError({ error: loadError, key: 'importExport.export.errors.load', defaultValue: 'Failed to load exports.' });
      } finally {
        if (isMounted.current) setIsLoading(false);
      }
    },
    [exportJobId]
  );

  useEffect(() => {
    isMounted.current = true;
    void load(true);
    return () => {
      isMounted.current = false;
    };
  }, [load]);

  const record = details?.export ?? null;
  const displayState = record ? exportDisplayState(record, now) : null;
  const active = record ? ['queued', 'running'].includes(record.state) : false;
  // A list or REST export is stopped and repeated where it was started, and downloaded by the person who started it.
  const wholeTenant = !record?.exportKind;
  const mayDownload = wholeTenant ? details?.canManage : record?.origin === 'list' && record.requestedBy === details?.viewerId;
  const canRunAgain = displayState ? ['failed', 'cancelled', 'expired'].includes(displayState) : false;

  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(() => void load(false), ACTIVE_REFRESH_MS);
    return () => clearInterval(timer);
  }, [active, load]);

  const handleCancel = useCallback(async () => {
    try {
      await cancelTenantExport(exportJobId);
      await load(false);
    } catch (cancelError) {
      setError({ error: cancelError, key: 'importExport.export.errors.cancel', defaultValue: 'The export could not be cancelled.' });
    }
  }, [exportJobId, load]);

  if (isLoading && !record) {
    return (
      <SettingsPageFrame crumb={false} title={t('importExport.heading', { defaultValue: 'Import and export settings' })}>
        <div className="flex h-40 items-center justify-center">
          <Spinner size="md" />
        </div>
      </SettingsPageFrame>
    );
  }

  const byReason = new Map<string, string[]>();
  for (const exclusion of record?.exclusions ?? []) {
    if (INVOICE_PDF_CODES.includes(exclusion.code ?? '')) continue;
    byReason.set(exclusion.reason, [
      ...(byReason.get(exclusion.reason) ?? []),
      exportExclusionDetailMessage(exclusion, t),
    ]);
  }
  const failure = record ? exportFailureMessage(record, t, i18n.language) : null;
  // Exclusions have their own card and the byte index its own artifact; every
  // other table of the snapshot is a count, with a label and a CSV of its own.
  const counts = Object.entries(record?.rowCounts ?? {})
    .filter(([entity, count]) => count > 0 && !['exclusions', 'attachments', UNFINISHED_CLOCKS, ...Object.values<string>(INVOICE_PDF_COUNTS)].includes(entity))
    .sort(([, left], [, right]) => right - left);
  const badge = displayState ? exportStateBadge(displayState, t) : null;

  return (
    <SettingsPageFrame
      crumb={false}
      back={<BackNav id="tenant-export-detail-back-button" onBack={onBack} backTo="exports" />}
      title={record
        ? t('importExport.export.detail.title', { defaultValue: 'Export of {{started}}', started: formatMigrationTimestamp(record.queuedAt ?? record.createdAt, i18n.language) })
        : t('importExport.heading', { defaultValue: 'Import and export settings' })}
      badges={badge && <Badge variant={badge.variant}>{badge.label}</Badge>}
      actions={details?.canManage && wholeTenant && (active || canRunAgain) && (
        <>
          {active && (
            <Button id="tenant-export-detail-cancel-button" variant="outline" size="sm" onClick={() => void handleCancel()}>
              {t('common:actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
          )}
          {canRunAgain && (
            <Button id="tenant-export-detail-run-again-button" variant="outline" size="sm" onClick={onRunAgain}>
              {t('importExport.export.actions.runAgain', { defaultValue: 'Run again' })}
            </Button>
          )}
        </>
      )}
    >
      <SettingsSections>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{migrationDisplayErrorMessage(error, t)}</AlertDescription>
          </Alert>
        )}

        {record && (
          <>
            <SettingsSection
              title={t('importExport.export.detail.about', { defaultValue: 'About this export' })}
              description={t('importExport.export.detail.aboutDescription', { defaultValue: 'Who started it, what it contains and how long its files can be downloaded.' })}
            >
              <div className="space-y-fact text-sm">
                <p>
                  {t('importExport.export.detail.startedBy', { defaultValue: 'Started by {{name}}', name: details?.userNames[record.requestedBy] ?? '—' })}
                </p>
                <p>
                  {t('importExport.export.detail.formats', {
                    defaultValue: 'Formats: {{formats}}',
                    formats: record.formats.map(format => exportArtifactLabel(format, t)).join(', '),
                  })}
                  {' · '}
                  {record.exportKind
                    ? recordsExportLabel(record.exportKind, t, record.subjectName)
                    : record.includeFiles
                      ? t('importExport.export.detail.withFiles', { defaultValue: 'with files' })
                      : t('importExport.export.detail.recordsOnly', { defaultValue: 'records only' })}
                </p>
                {displayState === 'completed' && record.expiresAt && (
                  <p>
                    {t('importExport.export.detail.expires', { defaultValue: 'Downloads expire {{expires}}', expires: formatMigrationTimestamp(record.expiresAt, i18n.language) })}
                  </p>
                )}
                {record.state === 'expired' && (
                  <p className="text-muted-foreground">
                    {t('importExport.export.detail.expired', { defaultValue: 'The artifacts of this export have been deleted; its record of what was exported is kept.' })}
                  </p>
                )}
                {record.state === 'completed' && displayState === 'expired' && (
                  <p className="text-muted-foreground">
                    {migrationDisplayErrorMessage(exportDownloadError('EXPORT_EXPIRED'), t)}
                  </p>
                )}
                {failure && (
                  <div className="text-destructive">
                    <p>{failure.message}</p>
                    {failure.detail && <p className="text-xs text-muted-foreground">{failure.detail}</p>}
                  </div>
                )}
                {active && record.progress?.entity && (
                  <p className="text-muted-foreground">
                    {exportProgressMessage(record.progress, t, i18n.language, !wholeTenant)}
                  </p>
                )}
              </div>
            </SettingsSection>

            {record.state === 'completed' && wholeTenant && <RestoreVerdict record={record} />}

            {exportArtifactsAreContent(record) && (
              <SettingsSection
                title={t('importExport.export.detail.artifacts', { defaultValue: 'Artifacts' })}
                description={t('importExport.export.detail.artifactsDescription', { defaultValue: 'The files this export made. The SHA-256 value shows whether a downloaded file is complete and unchanged.' })}
              >
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('importExport.export.columns.formats', { defaultValue: 'Formats' })}</TableHead>
                        <TableHead>{t('importExport.export.columns.size', { defaultValue: 'Size' })}</TableHead>
                        <TableHead>{t('importExport.export.columns.sha256', { defaultValue: 'SHA-256' })}</TableHead>
                        <TableHead className="text-right">{t('importExport.export.columns.actions', { defaultValue: 'Actions' })}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {record.artifacts.map(artifact => (
                        <TableRow key={artifact.kind}>
                          <TableCell>{exportArtifactLabel(artifact.kind, t)}</TableCell>
                          <TableCell>{formatMigrationBytes(artifact.size, i18n.language)}</TableCell>
                          <TableCell className="font-identifier text-xs break-all">{artifact.sha256}</TableCell>
                          <TableCell className="text-right">
                            {mayDownload && displayState === 'completed' && (
                              <Button
                                id={`tenant-export-detail-download-${artifact.kind}-button`}
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                  setError(null);
                                  if (exportDisplayState(record) !== 'completed') setError(exportDownloadError('EXPORT_EXPIRED'));
                                  else download(record.exportJobId, artifact.kind);
                                }}
                              >
                                {t('importExport.export.actions.download', { defaultValue: 'Download {{format}}', format: exportArtifactLabel(artifact.kind, t) })}
                              </Button>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </SettingsSection>
            )}

            {counts.length > 0 && (
              <SettingsSection
                title={t('importExport.export.detail.counts', { defaultValue: 'Records exported' })}
                description={t('importExport.export.detail.countsDescription', { defaultValue: 'How many records of each type the export contains.' })}
              >
                <ul className="grid grid-cols-1 gap-x-block gap-y-fact text-sm sm:grid-cols-2">
                  {counts.map(([entity, count]) => (
                    <li key={entity} className="flex justify-between gap-toolbar">
                      <span className="text-muted-foreground">{wholeTenant ? migrationEntityLabel(entity, t) : recordsExportLabel(entity, t)}</span>
                      <span className="font-medium text-foreground">{formatMigrationCount(count, i18n.language)}</span>
                    </li>
                  ))}
                </ul>
              </SettingsSection>
            )}

            <InvoicePdfs record={record} />

            {byReason.size > 0 && (
              <SettingsSection
                title={t('importExport.export.detail.exclusions', { defaultValue: 'Left out of this export' })}
                description={t('importExport.export.detail.exclusionsDescription', { defaultValue: 'What the export does not contain, and why.' })}
              >
                {[...byReason.entries()].map(([reason, details_]) => (
                  <div key={reason} className="text-sm">
                    <p className="font-medium text-foreground">{exportExclusionReasonLabel(reason, t)}</p>
                    <ul className="mt-help list-disc space-y-fact pl-indent text-muted-foreground">
                      {[...new Set(details_)].map((detail, index) => (
                        <li key={`${reason}-${index}`}>{detail}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </SettingsSection>
            )}

            <SettingsSection
              title={t('importExport.export.detail.downloads', { defaultValue: 'Download history' })}
              description={t('importExport.export.detail.downloadsDescription', { defaultValue: 'Who downloaded files of this export, and when.' })}
            >
              {(details?.downloads.length ?? 0) === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {t('importExport.export.detail.noDownloads', { defaultValue: 'No one has downloaded this export yet.' })}
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('importExport.export.columns.downloadedAt', { defaultValue: 'Downloaded' })}</TableHead>
                        <TableHead>{t('importExport.export.columns.downloadedBy', { defaultValue: 'By' })}</TableHead>
                        <TableHead>{t('importExport.export.columns.formats', { defaultValue: 'Formats' })}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(details?.downloads ?? []).map(download => (
                        <TableRow key={download.downloadId}>
                          <TableCell>{formatMigrationTimestamp(download.downloadedAt, i18n.language)}</TableCell>
                          <TableCell>{details?.userNames[download.userId] ?? '—'}</TableCell>
                          <TableCell>{exportArtifactLabel(download.artifactKind, t)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </SettingsSection>
          </>
        )}
      </SettingsSections>
    </SettingsPageFrame>
  );
};

/** Where the PDF of every finalized invoice and credit note came from, and which have none. */
const InvoicePdfs = ({ record }: { record: TenantExportDetails['export'] }): React.JSX.Element | null => {
  const { t, i18n } = useTranslation('msp/settings');
  const [showAll, setShowAll] = useState(false);
  const [stored, rendered, missing] = [INVOICE_PDF_COUNTS.stored, INVOICE_PDF_COUNTS.rendered_for_export, INVOICE_PDF_COUNTS.none].map(key => record.rowCounts[key] ?? 0);
  if (!stored && !rendered && !missing) return null;
  const statement = (code: string) => record.exclusions.find(exclusion => exclusion.code === code);
  const numbers = statement('INVOICE_PDF_MISSING')?.names ?? [];
  const listed = showAll ? numbers : numbers.slice(0, LISTED_INVOICES);
  const lines: Array<[string, number, string]> = [
    ['stored', stored, t('importExport.export.invoicePdfs.stored', { defaultValue: 'The PDF stored with the invoice, unchanged' })],
    ['rendered', rendered, t('importExport.export.invoicePdfs.rendered', {
      defaultValue: 'Made for this export on {{date}}, because no stored PDF could be confirmed as the issued one. It may differ from what the client received, and its file name says so.',
      date: formatMigrationTimestamp(statement('INVOICE_PDFS_RENDERED')?.fields ?? record.completedAt, i18n.language),
    })],
    ['missing', missing, t('importExport.export.invoicePdfs.missing', { defaultValue: 'No PDF: no stored PDF could be confirmed as the issued one, and none could be made. Run the export again to try once more.' })],
  ];
  return (
    <SettingsSection
      id="tenant-export-invoice-pdfs"
      title={t('importExport.export.invoicePdfs.title', { defaultValue: 'PDFs of finalized invoices and credit notes' })}
      description={t('importExport.export.invoicePdfs.description', { defaultValue: 'Where the PDF of each finalized invoice and credit note in this export came from.' })}
    >
      <ul className="space-y-fact text-sm">
        {lines.filter(([, count]) => count > 0).map(([key, count, label]) => (
          <li key={key} className="flex justify-between gap-block">
            <span className="text-muted-foreground">{label}</span>
            <span className="font-medium text-foreground">{formatMigrationCount(count, i18n.language)}</span>
          </li>
        ))}
      </ul>
      {numbers.length > 0 && (
        <div className="text-sm">
          <p className="font-medium text-foreground">{t('importExport.export.invoicePdfs.missingList', { defaultValue: 'Without a PDF' })}</p>
          <p id="tenant-export-invoices-without-pdf" className="mt-help break-words text-muted-foreground">{listed.join(', ')}</p>
          {numbers.length > LISTED_INVOICES && (
            <Button id="tenant-export-invoices-without-pdf-button" className="mt-toolbar" variant="outline" size="sm" aria-expanded={showAll} aria-controls="tenant-export-invoices-without-pdf"
              onClick={() => setShowAll(shown => !shown)}>
              {showAll
                ? t('importExport.export.invoicePdfs.showFirst', { defaultValue: 'Show the first {{number}} only', number: LISTED_INVOICES })
                : t('importExport.export.invoicePdfs.showAll', { defaultValue: 'Show all {{number}}', number: formatMigrationCount(numbers.length, i18n.language) })}
            </Button>
          )}
        </div>
      )}
    </SettingsSection>
  );
};

/** Said on the export itself, before anyone deletes a workspace because of it. */
const RestoreVerdict = ({ record }: { record: TenantExportDetails['export'] }): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  const { verdict, reasons } = exportRestoreVerdict(record);
  const badge = exportRestoreBadge(verdict, t);
  const money = reasons.filter(reason => reason.category === 'money'), others = reasons.filter(reason => reason.category !== 'money');
  const list = (items: typeof reasons) => (
    <ul className="list-disc space-y-fact pl-indent">
      {[...new Set(items.map(item => exportExclusionDetailMessage(item, t)))].map(message => <li key={message}>{message}</li>)}
    </ul>
  );
  return (
    <SettingsSection
      title={t('importExport.export.restore.title', { defaultValue: 'Import into another workspace' })}
      badges={<Badge variant={badge.variant}>{badge.label}</Badge>}
      description={t('importExport.export.restore.description', { defaultValue: 'Whether this export can be imported again, and what would not come back.' })}
    >
      <div className="space-y-field text-sm">
        <p>
          {verdict === 'none'
            ? t('importExport.export.restore.noneText', { defaultValue: 'This export has no AMP package, so it cannot be imported back. Run an export with an AMP package for that.' })
            : verdict === 'full'
              ? t('importExport.export.restore.fullText', { defaultValue: 'An administrator can import the AMP package into a new workspace and get everything back except credentials and connections.' })
              : t('importExport.export.restore.partialText', { defaultValue: 'An administrator can import the AMP package into a new workspace, but not everything comes back as it was. Keep this workspace for as long as you need it.' })}
        </p>
        {verdict !== 'none' && (
          <p>{t('importExport.export.restore.switchedOff', { defaultValue: 'After an import, people are inactive, workflows are paused and automatic invoicing is off until an administrator turns them on.' })}</p>
        )}
        {money.length > 0 && (
          <Alert variant="warning">
            <AlertDescription>
              <p className="font-medium">{t('importExport.tenantImport.gaps.money', { defaultValue: 'Billing and money: check these before you send the next invoice' })}</p>
              {list(money)}
            </AlertDescription>
          </Alert>
        )}
        {others.length > 0 && list(others)}
      </div>
    </SettingsSection>
  );
};

export default ExportDetail;
