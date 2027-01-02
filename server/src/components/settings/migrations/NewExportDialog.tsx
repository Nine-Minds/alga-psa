'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { Label } from '@alga-psa/ui/components/Label';
import { Switch } from '@alga-psa/ui/components/Switch';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import Spinner from '@alga-psa/ui/components/Spinner';
import { estimateTenantExport, startTenantExport } from '@/lib/migrations/tenantExportActions';
import type { TenantExportEstimate, TenantExportFormat } from '@/lib/migrations/types';
import {
  AMP_TRANSFER_VERSION,
  EXPORT_FAILURE_COPY,
  exportLimitMessage,
  formatMigrationBytes,
  formatMigrationCount,
  migrationDisplayErrorMessage,
  migrationEntityLabel,
  type MigrationDisplayError,
} from './migrationUi';

type FormatChoice = 'amp' | 'csv' | 'both';

const FORMATS: Record<FormatChoice, TenantExportFormat[]> = {
  amp: ['amp'],
  csv: ['csv'],
  both: ['amp', 'csv'],
};

/** How many entities the dialog lists before summarising the rest. */
const PREVIEW_ENTITIES = 8;

interface NewExportDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onStarted: (exportJobId: string) => void;
}

const NewExportDialog = ({ isOpen, onClose, onStarted }: NewExportDialogProps): React.JSX.Element => {
  const { t, i18n } = useTranslation('msp/settings');
  const [estimate, setEstimate] = useState<TenantExportEstimate | null>(null);
  const [isEstimating, setIsEstimating] = useState(false);
  const [choice, setChoice] = useState<FormatChoice>('both');
  const [includeFiles, setIncludeFiles] = useState(true);
  const [isStarting, setIsStarting] = useState(false);
  const [error, setError] = useState<MigrationDisplayError | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    let current = true;
    setError(null);
    setEstimate(null);
    setIsEstimating(true);
    void estimateTenantExport()
      .then(next => {
        if (!current) return;
        setEstimate(next);
        // Files that cannot fit are offered as a records-only export instead of
        // letting the admin start a run that is going to fail on a limit. Only
        // a blocking overage does this: an oversize single attachment is a
        // notice, and the export excludes that one file and carries on.
        if (!next.fitsWithFiles && next.fitsRecordsOnly) setIncludeFiles(false);
      })
      .catch(estimateError => {
        if (current) setError({ error: estimateError, key: 'importExport.export.errors.estimate', defaultValue: 'The export estimate could not be loaded.' });
      })
      .finally(() => { if (current) setIsEstimating(false); });
    return () => { current = false; };
  }, [isOpen]);

  const canStart = !isStarting && !isEstimating && estimate !== null
    && (includeFiles ? estimate.fitsWithFiles : estimate.fitsRecordsOnly);

  const handleStart = useCallback(async () => {
    if (!canStart) return;
    setIsStarting(true);
    setError(null);
    try {
      const started = await startTenantExport({ formats: FORMATS[choice], includeFiles });
      if ('error' in started) {
        setError({ key: 'importExport.export.failures.tenantImportActive', defaultValue: EXPORT_FAILURE_COPY.tenantImportActive });
        return;
      }
      onStarted(started.exportJobId);
    } catch (startError) {
      setError({ error: startError, key: 'importExport.export.errors.start', defaultValue: 'The export could not be started.' });
    } finally {
      setIsStarting(false);
    }
  }, [canStart, choice, includeFiles, onStarted]);

  const overLimit = estimate ? estimate.exceeded.length > 0 : false;
  const listed = (estimate?.entities ?? []).slice(0, PREVIEW_ENTITIES);
  const remaining = (estimate?.entities.length ?? 0) - listed.length;

  return (
    <Dialog
      id="tenant-export-new-dialog"
      isOpen={isOpen}
      onClose={() => (isStarting ? undefined : onClose())}
      title={t('importExport.export.dialog.title', { defaultValue: 'New export' })}
    >
      <DialogContent>
        <div className="space-y-field">
          <p className="text-sm text-muted-foreground">
            {t('importExport.export.dialog.scope', { defaultValue: 'This exports the whole book of business for this tenant: clients, contacts, tickets and their comments, assets, projects, documents, knowledge articles, contracts, invoices, quotes, billable time and the audit log of recorded changes. Credentials, sessions, connections to other systems, technical logs and personal display preferences are never included, and neither are audit entries about credentials, passwords and sign-in. Any other business records or details left out are listed on the finished export.' })}
          </p>

          {isEstimating ? (
            <div className="flex h-24 items-center justify-center">
              <Spinner size="sm" />
            </div>
          ) : estimate ? (
            <div className="rounded-md border border-border p-tile text-sm">
              <p className="font-medium text-foreground">
                {t('importExport.export.dialog.estimateTotals', {
                  defaultValue: '{{records}} records · {{files}} files · {{bytes}}',
                  records: formatMigrationCount(estimate.totalRows, i18n.language),
                  files: formatMigrationCount(estimate.fileCount, i18n.language),
                  bytes: formatMigrationBytes(estimate.fileBytes, i18n.language),
                })}
              </p>
              <ul className="mt-head grid grid-cols-1 gap-x-block gap-y-fact text-xs text-muted-foreground sm:grid-cols-2">
                {listed.map(entity => (
                  <li key={entity.entity} className="flex justify-between gap-toolbar">
                    <span>{migrationEntityLabel(entity.entity, t)}</span>
                    <span className="font-medium text-foreground">{formatMigrationCount(entity.count, i18n.language)}</span>
                  </li>
                ))}
              </ul>
              {remaining > 0 && (
                <p className="mt-head text-xs text-muted-foreground">
                  {t('importExport.export.dialog.estimateMore', { defaultValue: 'and {{types}} more record types', types: remaining })}
                </p>
              )}
            </div>
          ) : null}

          {overLimit && estimate && (
            <Alert variant="destructive">
              <AlertDescription>
                <ul className="space-y-fact">
                  {estimate.exceeded.map(overage => (
                    <li key={`${overage.limit}-${overage.entity ?? ''}`}>{exportLimitMessage(overage, t, i18n.language)}</li>
                  ))}
                </ul>
                {estimate.fitsRecordsOnly && (
                  <p className="mt-head">
                    {t('importExport.export.dialog.recordsOnlyOffer', { defaultValue: 'Export records only and the export will fit. The files are listed as an exclusion so nothing is lost silently.' })}
                  </p>
                )}
              </AlertDescription>
            </Alert>
          )}

          {/* What the export handles by itself: said plainly, and nothing to decide. */}
          {estimate && estimate.notices.length > 0 && (
            <div id="tenant-export-notices" className="rounded-md border border-border bg-muted/40 p-tile text-xs text-muted-foreground">
              <ul className="space-y-fact">
                {estimate.notices.map(notice => (
                  <li key={`${notice.limit}-${notice.entity ?? ''}`}>{exportLimitMessage(notice, t, i18n.language)}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="space-y-label">
            <Label htmlFor="tenant-export-format-select">
              {t('importExport.export.dialog.formatLabel', { defaultValue: 'Format' })}
            </Label>
            <CustomSelect
              id="tenant-export-format-select"
              value={choice}
              disabled={isStarting}
              onValueChange={value => setChoice(value as FormatChoice)}
              options={[
                { value: 'both', label: t('importExport.export.dialog.formatBoth', { defaultValue: 'AMP package and CSV bundle' }) },
                { value: 'amp', label: t('importExport.export.formats.amp', { defaultValue: 'AMP package' }) },
                { value: 'csv', label: t('importExport.export.formats.csv', { defaultValue: 'CSV bundle' }) },
              ]}
            />
            <p className="text-xs text-muted-foreground">
              {t('importExport.export.dialog.formatHelp', { version: AMP_TRANSFER_VERSION, defaultValue: 'Choose AMP {{version}} with files to import the data into a new workspace. CSV provides one spreadsheet per record type and cannot be imported back.' })}
            </p>
          </div>

          <div className="flex items-start justify-between gap-field rounded-md border border-border p-tile">
            <div>
              <Label htmlFor="tenant-export-include-files-switch">
                {t('importExport.export.dialog.includeFilesLabel', { defaultValue: 'Include files' })}
              </Label>
              <p className="mt-label text-xs text-muted-foreground">
                {t('importExport.export.dialog.includeFilesHelp', { defaultValue: 'Document and attachment bytes travel with the records. Turn this off for a records-only export.' })}
              </p>
              {includeFiles && (estimate?.invoicePdfsToRender ?? 0) > 0 && (
                <p id="tenant-export-invoice-pdfs-note" className="mt-fact text-xs text-muted-foreground">
                  {t('importExport.export.dialog.invoicePdfs', {
                    defaultValue: 'Finalized invoices and credit notes without a PDF that can be confirmed as the issued one: {{number}}. The export makes a PDF for each and marks it as made for the export, which takes extra time.',
                    number: formatMigrationCount(estimate!.invoicePdfsToRender, i18n.language),
                  })}
                </p>
              )}
            </div>
            <Switch
              id="tenant-export-include-files-switch"
              checked={includeFiles}
              disabled={isStarting}
              onCheckedChange={checked => setIncludeFiles(Boolean(checked))}
            />
          </div>

          {error && (
            <Alert variant="destructive">
              <AlertDescription>{migrationDisplayErrorMessage(error, t)}</AlertDescription>
            </Alert>
          )}
        </div>
      </DialogContent>
      <DialogFooter>
        <Button id="tenant-export-dialog-cancel-button" variant="outline" onClick={onClose} disabled={isStarting}>
          {t('common:actions.cancel', { defaultValue: 'Cancel' })}
        </Button>
        <Button id="tenant-export-dialog-start-button" onClick={() => void handleStart()} disabled={!canStart}>
          {isStarting ? (
            <span className="flex items-center gap-toolbar">
              <Spinner size="button" variant="inverted" />
              {t('importExport.export.dialog.starting', { defaultValue: 'Starting…' })}
            </span>
          ) : (
            t('importExport.export.dialog.start', { defaultValue: 'Start export' })
          )}
        </Button>
      </DialogFooter>
    </Dialog>
  );
};

export default NewExportDialog;
