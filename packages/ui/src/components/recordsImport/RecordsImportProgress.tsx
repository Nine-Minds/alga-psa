'use client';

import React, { useEffect, useState } from 'react';
import { AlertTriangle, Check } from 'lucide-react';
import { isRecordsImportActive, type ColumnDefinition, type RecordsImportRowView, type RecordsImportStatus } from '@alga-psa/types';
import { useRecordsImportClient } from '../../context/RecordsImportContext';
import { getErrorMessage } from '../../lib/errorHandling';
import { useTranslation } from '../../lib/i18n/client';
import { Alert, AlertDescription } from '../Alert';
import { Button } from '../Button';
import { DataTable } from '../DataTable';
import { Progress } from '../Progress';
import { Switch } from '../Switch';
import { Tooltip } from '../Tooltip';
import type { RecordsImportRun } from './useRecordsImport';

/** A column of the results. `field` is read from the file for a row that has no saved record to name. */
interface ResultColumn {
  label: string;
  field: string;
}

export interface RecordsImportProgressProps {
  idPrefix: string;
  run: RecordsImportRun;
  name: ResultColumn;
  detail?: ResultColumn;
  /** What to do about skipped rows. Set it for a record type that has no "update existing". */
  skippedHint?: string;
  /** Shown between the summary and the rows of an ended import, for example a download button. */
  actions?: React.ReactNode;
}

const problems = (status: RecordsImportStatus): number => status.skipped + status.failed + status.notProcessed;

function Counts({ idPrefix, status }: { idPrefix: string; status: RecordsImportStatus }): React.JSX.Element {
  const { t } = useTranslation('common');
  return (
    <p id={`${idPrefix}-import-counts`} className="text-sm text-muted-foreground">
      {t('recordsImport.summary', {
        defaultValue: '{{created}} created, {{updated}} updated, {{skipped}} already existed, {{failed}} failed',
        created: status.created, updated: status.updated, skipped: status.skipped, failed: status.failed,
      })}
    </p>
  );
}

function ActiveImport({ idPrefix, run }: { idPrefix: string; run: RecordsImportRun }): React.JSX.Element {
  const { t } = useTranslation('common');
  const { status, upload } = run;
  const [done, total] = upload ? [upload.sent, upload.total] : [status?.processed ?? 0, status?.total ?? 0];
  const percent = Math.floor((done / Math.max(total, 1)) * 100);
  const measured = Boolean(upload) || status?.state === 'running';
  const label = upload
    ? t('recordsImport.uploading', { defaultValue: 'Uploading the file...' })
    : status?.cancelRequested
      ? t('recordsImport.stopping', { defaultValue: 'Stopping...' })
      : status?.state === 'preparing'
        ? t('recordsImport.preparing', { defaultValue: 'Reading the file...' })
        : status?.state === 'queued'
          ? t('recordsImport.queued', { defaultValue: 'Waiting to start: {{total}} rows', total })
          : t('recordsImport.running', { defaultValue: 'Importing: {{done}} of {{total}} rows', done, total });
  return (
    <div id={`${idPrefix}-import-progress`} className="space-y-block">
      <div className="flex justify-between text-sm">
        <span aria-live="polite">{label}</span>
        {measured && <span>{percent}%</span>}
      </div>
      <Progress value={done} max={Math.max(total, 1)} indeterminate={!measured} />
      {!upload && status && status.state === 'running' && <Counts idPrefix={idPrefix} status={status} />}
      <p className="text-sm text-muted-foreground">
        {upload
          ? t('recordsImport.uploadingHint', { defaultValue: 'Keep this page open until the file is uploaded.' })
          : t('recordsImport.backgroundHint', {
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
          {t('recordsImport.stop', { defaultValue: 'Stop import' })}
        </Button>
      )}
    </div>
  );
}

function Results({ idPrefix, status, name, detail }: {
  idPrefix: string; status: RecordsImportStatus; name: ResultColumn; detail?: ResultColumn;
}): React.JSX.Element {
  const { t } = useTranslation('common');
  const client = useRecordsImportClient();
  const [onlyProblems, setOnlyProblems] = useState(problems(status) > 0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [result, setResult] = useState<{ rows: RecordsImportRowView[]; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    client.results(status.migrationJobId, { page, pageSize, onlyProblems }).then((next) => {
      if (stale) return;
      if ('rows' in next) {
        setResult(next);
        setError(null);
      } else setError(getErrorMessage(next));
    }).catch(() => {
      if (!stale) setError(t('recordsImport.resultsUnavailable', { defaultValue: 'The results could not be loaded. Please try again.' }));
    });
    return () => { stale = true; };
  }, [client, status.migrationJobId, page, pageSize, onlyProblems, t]);

  const text = (saved: string | null, row: RecordsImportRowView, field: string): string =>
    saved || String(row.values?.[field] ?? '') || '-';
  const columns: ColumnDefinition<RecordsImportRowView>[] = [
    {
      title: t('recordsImport.table.row', { defaultValue: 'Row' }),
      dataIndex: 'rowNumber',
      kind: 'number',
      keep: 4,
      sortable: false,
    },
    {
      title: t('recordsImport.table.status', { defaultValue: 'Status' }),
      dataIndex: 'outcome',
      kind: 'status',
      keep: 1,
      sortable: false,
      render: (outcome: RecordsImportRowView['outcome']) => {
        const saved = outcome === 'created' || outcome === 'updated';
        const label = saved
          ? t('recordsImport.table.imported', { defaultValue: 'Imported' })
          : t('recordsImport.table.notImported', { defaultValue: 'Not imported' });
        return (
          <Tooltip content={label}>
            {saved
              ? <Check aria-label={label} className="h-5 w-5 text-success" />
              : <AlertTriangle aria-label={label} className="h-5 w-5 text-warning" />}
          </Tooltip>
        );
      },
    },
    {
      title: name.label,
      dataIndex: 'name',
      kind: 'name',
      keep: 'always',
      sortable: false,
      render: (value: string | null, row: RecordsImportRowView) => text(value, row, name.field),
    },
    ...(detail ? [{
      title: detail.label,
      dataIndex: 'detail',
      kind: 'text',
      keep: 3,
      sortable: false,
      render: (value: string | null, row: RecordsImportRowView) => text(value, row, detail.field),
    } as ColumnDefinition<RecordsImportRowView>] : []),
    {
      title: t('recordsImport.table.message', { defaultValue: 'Message' }),
      dataIndex: 'message',
      kind: 'longText',
      keep: 2,
      sortable: false,
      render: (value: string, row: RecordsImportRowView) => (
        <div className="whitespace-normal break-words text-sm min-w-0">
          {value}
          {row.warnings.map((warning, index) => <div key={index} className="text-warning">{warning}</div>)}
        </div>
      ),
    },
  ];
  return (
    <div className="space-y-2">
      <Switch
        id={`${idPrefix}-import-only-problems`}
        checked={onlyProblems}
        onCheckedChange={(checked) => { setOnlyProblems(checked); setPage(1); }}
        label={t('recordsImport.onlyProblems', { defaultValue: 'Show only rows that need attention' })}
      />
      {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
      {!error && result?.total === 0 && (
        <p className="text-sm text-muted-foreground">{t('recordsImport.noRows', { defaultValue: 'No rows to show.' })}</p>
      )}
      {!error && result && result.total > 0 && (
        <DataTable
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
      )}
    </div>
  );
}

/**
 * The shared view of a records import: its upload and progress and, once it has ended, its summary and the result
 * of every row. It knows no record type.
 */
export function RecordsImportProgress({ idPrefix, run, name, detail, skippedHint, actions }: RecordsImportProgressProps): React.JSX.Element | null {
  const { t } = useTranslation('common');
  const { status, upload } = run;
  if (upload || (status && isRecordsImportActive(status.state))) return <ActiveImport idPrefix={idPrefix} run={run} />;
  if (!status) return null;

  const clean = status.state === 'completed' && status.failed === 0;
  const title = status.state === 'cancelled'
    ? t('recordsImport.cancelled', { defaultValue: 'Import stopped' })
    : status.state === 'failed'
      ? t('recordsImport.failed', { defaultValue: 'The import could not finish' })
      : clean
        ? t('recordsImport.completed', { defaultValue: 'Import complete' })
        : t('recordsImport.completedWithErrors', { defaultValue: 'Import completed with errors' });
  const reason = status.failureCode && {
    requester_unavailable: t('recordsImport.failure.requester_unavailable', { defaultValue: 'The user who started it is no longer active.' }),
    permission_denied: t('recordsImport.failure.permission_denied', {
      defaultValue: 'The user who started it no longer has permission to import these records.',
    }),
    interrupted: t('recordsImport.failure.interrupted', { defaultValue: 'It was interrupted too many times. Import the remaining rows again.' }),
    unsupported: t('recordsImport.failure.unsupported', { defaultValue: 'This kind of import is not supported.' }),
    file_unreadable: t('recordsImport.failure.file_unreadable', { defaultValue: 'The file could not be read.' }),
    too_many_rows: t('recordsImport.failure.too_many_rows', { defaultValue: 'A file can hold at most 100,000 rows.' }),
    row_too_large: t('recordsImport.failure.row_too_large', { defaultValue: 'A row in this file is too large to import.' }),
  }[status.failureCode];

  return (
    <div id={`${idPrefix}-import-summary`} className="space-y-block">
      <div className="text-center space-y-2">
        {clean
          ? <Check className="h-12 w-12 text-success mx-auto" />
          : <AlertTriangle className="h-12 w-12 text-warning mx-auto" />}
        <h3 className="text-lg font-medium">{title}</h3>
        <p className="text-sm text-muted-foreground">{status.fileName}</p>
        {reason && <p>{reason}</p>}
        <Counts idPrefix={idPrefix} status={status} />
        {status.notProcessed > 0 && (
          <p className="text-sm text-muted-foreground">
            {t('recordsImport.notProcessed', { defaultValue: 'Rows not processed: {{rows}}', rows: status.notProcessed })}
          </p>
        )}
      </div>
      {status.skipped > 0 && status.existing === 'skip' && (
        <Alert variant="info" id={`${idPrefix}-import-skipped-hint`}>
          <AlertDescription>
            {skippedHint ?? t('recordsImport.skippedHint', {
              defaultValue: 'Records that already exist were left unchanged. To change them, import the file again with "update existing" turned on.',
            })}
          </AlertDescription>
        </Alert>
      )}
      {actions}
      {status.resultsAvailable
        ? <Results key={status.migrationJobId} idPrefix={idPrefix} status={status} name={name} detail={detail} />
        : status.total !== null && (
          <p className="text-sm text-muted-foreground text-center">
            {t('recordsImport.resultsExpired', { defaultValue: 'The row details of this import are no longer stored.' })}
          </p>
        )}
    </div>
  );
}

/** Footer of the view. Closing is always allowed, except while the file is still being uploaded. */
export function RecordsImportFooter({ idPrefix, run, onClose }: {
  idPrefix: string; run: RecordsImportRun; onClose: () => void;
}): React.JSX.Element {
  const { t } = useTranslation('common');
  const ended = Boolean(run.status && !isRecordsImportActive(run.status.state));
  return (
    <div className="flex justify-end space-x-2">
      {ended && (
        <Button id={`${idPrefix}-import-another-btn`} variant="outline" onClick={run.dismiss}>
          {t('recordsImport.another', { defaultValue: 'Import another file' })}
        </Button>
      )}
      <Button id={`${idPrefix}-import-close-btn`} onClick={onClose} disabled={Boolean(run.upload)}>
        {t('actions.close', { defaultValue: 'Close' })}
      </Button>
    </div>
  );
}

/** Link to the last ended import, for the step where a file is chosen. */
export function PreviousRecordsImportButton({ idPrefix, run }: { idPrefix: string; run: RecordsImportRun }): React.JSX.Element | null {
  const { t } = useTranslation('common');
  if (!run.previous) return null;
  return (
    <Button id={`${idPrefix}-import-previous-btn`} variant="link" onClick={run.showPrevious}>
      {t('recordsImport.showPrevious', { defaultValue: 'Show the results of the last import' })}
    </Button>
  );
}
