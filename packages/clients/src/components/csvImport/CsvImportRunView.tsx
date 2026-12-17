'use client';

import React, { useEffect, useState } from 'react';
import { AlertTriangle, Check } from 'lucide-react';
import { getCsvImportResults, type CsvImportResultRow } from '@alga-psa/clients/actions';
import { isCsvImportActive, type CsvImportStatus } from '@alga-psa/shared/lib/csvImport/types';
import type { ColumnDefinition } from '@alga-psa/types';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Progress } from '@alga-psa/ui/components/Progress';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { CsvImportRunState } from './useCsvImportRun';

const isFailure = (value: unknown) => isActionMessageError(value) || isActionPermissionError(value);

/** True while the dialog has an import to show instead of its own steps. */
export const showsCsvImportRun = (run: CsvImportRunState): boolean => Boolean(run.upload || run.status);

/** Every row of an ended import that was not imported, with the CSV values it was sent with. */
export async function loadProblemRows(importRunId: string): Promise<CsvImportResultRow[]> {
  const pageSize = 500;
  const rows: CsvImportResultRow[] = [];
  for (let page = 1; ; page += 1) {
    const result = await getCsvImportResults(importRunId, { page, pageSize, onlyProblems: true });
    if (!('rows' in result)) throw new Error(getErrorMessage(result));
    rows.push(...result.rows.filter((row) => row.originalData));
    if (page * pageSize >= result.total) return rows;
  }
}

function ImportProgress({ idPrefix, run }: { idPrefix: string; run: CsvImportRunState }): React.JSX.Element {
  const { t } = useTranslation('common');
  const { status, upload } = run;
  const [done, total] = upload ? [upload.sent, upload.total] : [status?.processed ?? 0, status?.total ?? 0];
  const label = upload
    ? t('csvImport.uploading', { defaultValue: 'Sending rows: {{done}} of {{total}}', done, total })
    : status?.cancelRequested
      ? t('csvImport.stopping', { defaultValue: 'Stopping...' })
      : status?.state === 'queued'
        ? t('csvImport.queued', { defaultValue: 'Waiting to start: {{total}} rows', total })
        : t('csvImport.running', { defaultValue: 'Importing: {{done}} of {{total}} rows', done, total });
  return (
    <div id={`${idPrefix}-import-progress`} className="space-y-4 py-4" aria-live="polite">
      <div className="flex justify-between text-sm text-muted-foreground">
        <span>{label}</span>
        {!upload && status?.state === 'running' && <span>{Math.floor((done / Math.max(total, 1)) * 100)}%</span>}
      </div>
      <Progress value={done} max={Math.max(total, 1)} indeterminate={!upload && status?.state === 'queued'} />
      <p className="text-sm text-muted-foreground">
        {upload
          ? t('csvImport.uploadingHint', { defaultValue: 'Keep this page open until all rows are sent.' })
          : t('csvImport.backgroundHint', {
            defaultValue: 'You can close this window or leave the page. The import continues, and opening this window again shows its progress.',
          })}
      </p>
      {!upload && (
        <Button
          id={`${idPrefix}-import-stop-btn`}
          variant="outline"
          disabled={status?.cancelRequested}
          onClick={() => void run.cancel()}
        >
          {t('csvImport.stop', { defaultValue: 'Stop import' })}
        </Button>
      )}
    </div>
  );
}

function ResultsTable({ idPrefix, status, onlyProblems, showEmail }: {
  idPrefix: string; status: CsvImportStatus; onlyProblems: boolean; showEmail: boolean;
}): React.JSX.Element | null {
  const { t } = useTranslation('common');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [result, setResult] = useState<{ rows: CsvImportResultRow[]; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    getCsvImportResults(status.importRunId, { page, pageSize, onlyProblems }).then((next) => {
      if (stale) return;
      if (isFailure(next)) setError(getErrorMessage(next));
      else setResult(next as { rows: CsvImportResultRow[]; total: number });
    }).catch(() => {
      if (!stale) setError(t('csvImport.resultsUnavailable', { defaultValue: 'The results could not be loaded. Please try again.' }));
    });
    return () => { stale = true; };
  }, [status.importRunId, page, pageSize, onlyProblems, t]);

  if (error) return <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>;
  if (!result || result.total === 0) return null;
  const columns: ColumnDefinition<CsvImportResultRow>[] = [
    {
      title: t('csvImport.table.status', { defaultValue: 'Status' }),
      dataIndex: 'outcome',
      width: '10%',
      render: (outcome: CsvImportResultRow['outcome']) => {
        const saved = outcome === 'created' || outcome === 'updated';
        return (
          <div className="flex justify-center">
            <Tooltip content={saved
              ? t('csvImport.table.imported', { defaultValue: 'Imported' })
              : t('csvImport.table.notImported', { defaultValue: 'Not imported' })}
            >
              {saved
                ? <Check className="h-5 w-5 text-success cursor-help" />
                : <AlertTriangle className="h-5 w-5 text-destructive cursor-help" />}
            </Tooltip>
          </div>
        );
      },
    },
    {
      title: t('csvImport.table.name', { defaultValue: 'Name' }),
      dataIndex: 'name',
      render: (value: string | null) => value || '-',
    },
    ...(showEmail ? [{
      title: t('csvImport.table.email', { defaultValue: 'Email' }),
      dataIndex: 'email',
      render: (value: string | null) => value || '-',
    } as ColumnDefinition<CsvImportResultRow>] : []),
    {
      title: t('csvImport.table.message', { defaultValue: 'Message' }),
      dataIndex: 'message',
      width: '45%',
      render: (value: string, row: CsvImportResultRow) => (
        <div className="whitespace-normal break-words text-sm min-w-0">
          {value}
          {row.warnings.map((warning) => <div key={warning} className="text-warning">{warning}</div>)}
        </div>
      ),
    },
  ];
  return (
    <DataTable
      key={`${page}-${pageSize}`}
      id={`${idPrefix}-import-results-table`}
      data={result.rows}
      columns={columns}
      pagination
      currentPage={page}
      onPageChange={setPage}
      pageSize={pageSize}
      onItemsPerPageChange={(next) => { setPageSize(next); setPage(1); }}
      totalItems={result.total}
    />
  );
}

/** Upload and progress of a background import and, once it has ended, its summary and row results. */
export function CsvImportRunView({ idPrefix, run, onlyProblems = false, showEmail = false, actions }: {
  idPrefix: string;
  run: CsvImportRunState;
  onlyProblems?: boolean;
  showEmail?: boolean;
  actions?: React.ReactNode;
}): React.JSX.Element | null {
  const { t } = useTranslation('common');
  const { status, upload } = run;
  if (upload || (status && isCsvImportActive(status.state))) return <ImportProgress idPrefix={idPrefix} run={run} />;
  if (!status) return null;

  const clean = status.state === 'completed' && status.failed === 0;
  const title = {
    completed: clean
      ? t('csvImport.completed', { defaultValue: 'Import complete' })
      : t('csvImport.completedWithErrors', { defaultValue: 'Import completed with errors' }),
    cancelled: t('csvImport.cancelled', { defaultValue: 'Import stopped' }),
    failed: t('csvImport.failed', { defaultValue: 'The import could not finish' }),
  }[status.state as 'completed' | 'cancelled' | 'failed'];
  const reason = status.failureCode && {
    requester_unavailable: t('csvImport.failure.requester_unavailable', { defaultValue: 'The user who started it is no longer active.' }),
    permission_denied: t('csvImport.failure.permission_denied', { defaultValue: 'The user who started it no longer has permission to import these records.' }),
    interrupted: t('csvImport.failure.interrupted', { defaultValue: 'It was interrupted too many times. Import the remaining rows again.' }),
    unsupported: t('csvImport.failure.unsupported', { defaultValue: 'This kind of import is not supported.' }),
  }[status.failureCode];

  return (
    <div id={`${idPrefix}-import-summary`}>
      <div className="text-center">
        {clean
          ? <Check className="h-12 w-12 text-success mx-auto mb-4" />
          : <AlertTriangle className="h-12 w-12 text-warning mx-auto mb-4" />}
        <h3 className="text-lg font-medium mb-2">{title}</h3>
        {reason && <p className="text-muted-foreground mb-2">{reason}</p>}
        <p className="text-muted-foreground mb-4">
          {t('csvImport.summary', {
            defaultValue: '{{created}} created, {{updated}} updated, {{skipped}} already existed, {{failed}} failed',
            created: status.created, updated: status.updated, skipped: status.skipped, failed: status.failed,
          })}
          {status.notProcessed > 0 && (
            <>
              <br />
              {t('csvImport.notProcessed', { defaultValue: 'Rows not processed: {{rows}}', rows: status.notProcessed })}
            </>
          )}
        </p>
      </div>
      {status.skipped > 0 && !status.updateExisting && (
        <Alert variant="info" className="mb-4">
          <AlertDescription>
            {t('csvImport.skippedHint', {
              defaultValue: 'Records that already exist were left unchanged. To change them, import the file again with "update existing" turned on.',
            })}
          </AlertDescription>
        </Alert>
      )}
      {actions}
      {status.resultsAvailable
        ? <ResultsTable idPrefix={idPrefix} status={status} onlyProblems={onlyProblems} showEmail={showEmail} />
        : (
          <p className="text-sm text-muted-foreground text-center">
            {t('csvImport.resultsExpired', { defaultValue: 'The row details of this import are no longer stored.' })}
          </p>
        )}
    </div>
  );
}

/** Footer of the run view. Closing is always allowed except while rows are still being sent. */
export function CsvImportRunFooter({ idPrefix, run, onClose }: {
  idPrefix: string; run: CsvImportRunState; onClose: () => void;
}): React.JSX.Element {
  const { t } = useTranslation('common');
  const ended = Boolean(run.status && !isCsvImportActive(run.status.state));
  return (
    <div className="flex justify-end space-x-2">
      {ended && (
        <Button id={`${idPrefix}-import-another-btn`} variant="outline" onClick={run.dismiss}>
          {t('csvImport.another', { defaultValue: 'Import another file' })}
        </Button>
      )}
      <Button id={`${idPrefix}-import-close-btn`} onClick={onClose} disabled={Boolean(run.upload)}>
        {t('actions.close', { defaultValue: 'Close' })}
      </Button>
    </div>
  );
}

/** Link to the last ended import, for the step where a file is chosen. */
export function PreviousCsvImportButton({ idPrefix, run }: { idPrefix: string; run: CsvImportRunState }): React.JSX.Element | null {
  const { t } = useTranslation('common');
  if (!run.previous) return null;
  return (
    <Button id={`${idPrefix}-import-previous-btn`} variant="link" onClick={run.showPrevious}>
      {t('csvImport.showPrevious', { defaultValue: 'Show the results of the last import' })}
    </Button>
  );
}
