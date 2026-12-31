'use client';

import React from 'react';
import { Download, X } from 'lucide-react';
import { isRecordsExportActive, type RecordsExportStatus as Status } from '@alga-psa/types';
import { useFormatters, useTranslation } from '../../lib/i18n/client';
import { Alert, AlertDescription } from '../Alert';
import { Button } from '../Button';
import { useRecordsExport, type RecordsExportRun } from './useRecordsExport';

const FAILURES: Record<NonNullable<Status['failureCode']>, string> = {
  limit: 'It holds more than {{value}} rows. Narrow the filters and export again.',
  too_large: 'The file is larger than the {{value}} MB this installation can store. Narrow the filters and export again.',
  requester_unavailable: 'The user who started it is no longer active.',
  permission_denied: 'You no longer have permission to read these records.',
  session_ended: 'You signed out before it was finished. Start the export again and stay signed in until it is ready.',
  interrupted: 'It was interrupted. Start the export again.',
  unknown: 'Start the export again. If it keeps failing, contact support.',
};

/** The notice a list shows about its export: running, ready with a download, or ended without a file. */
export function RecordsExportStatus({ idPrefix, run, className }: {
  idPrefix: string; run: RecordsExportRun; className?: string;
}): React.JSX.Element | null {
  const { t } = useTranslation('common');
  const { formatNumber, formatDate } = useFormatters();
  const { status, error } = run;
  if (!status) {
    return error ? <Alert variant="destructive" className={className}><AlertDescription>{error}</AlertDescription></Alert> : null;
  }

  const running = isRecordsExportActive(status.state);
  const rows = formatNumber(status.rows);
  const failure = status.state === 'failed' ? status.failureCode ?? 'unknown' : null;
  const text = {
    queued: () => t('recordsExport.queued', { defaultValue: 'The export is waiting to start.' }),
    running: () => t('recordsExport.running', { rows, defaultValue: 'Exporting: {{rows}} rows so far.' }),
    completed: () => t('recordsExport.completed', { rows, file: status.fileName, defaultValue: '{{file}} is ready: {{rows}} rows.' }),
    cancelled: () => t('recordsExport.cancelled', { defaultValue: 'The export was stopped. No file was kept.' }),
    expired: () => t('recordsExport.expired', { defaultValue: 'The exported file has expired. Start the export again.' }),
    failed: () => t('recordsExport.failed', { defaultValue: 'The export could not finish.' }),
  }[status.state]();
  const hint = running
    ? t('recordsExport.backgroundHint', { defaultValue: 'You can leave this page. The file will be here when you come back.' })
    : failure
      ? t(`recordsExport.failure.${failure}`, {
        value: formatNumber(failure === 'too_large' ? Math.floor((status.failureValue ?? 0) / 1024 / 1024) : status.failureValue ?? 0),
        defaultValue: FAILURES[failure],
      })
      : status.state === 'completed' && status.expiresAt
        ? t('recordsExport.expires', {
          date: formatDate(status.expiresAt, { dateStyle: 'medium' }), defaultValue: 'You can download it until {{date}}.',
        })
        : null;

  return (
    <Alert
      id={`${idPrefix}-export-status`}
      data-state={status.state}
      variant={failure ? 'destructive' : status.state === 'completed' ? 'success' : status.state === 'expired' ? 'warning' : 'info'}
      className={className}
    >
      <AlertDescription>
        <div className="flex flex-wrap items-center justify-between gap-toolbar">
          <div>
            <p>{status.cancelRequested && running ? t('recordsExport.stopping', { defaultValue: 'Stopping the export...' }) : text}</p>
            {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
            {error && <p className="text-xs text-destructive">{error}</p>}
          </div>
          <div className="flex items-center gap-toolbar">
            {status.state === 'completed' && (
              <Button id={`${idPrefix}-export-download`} size="sm" onClick={run.download}>
                <Download className="mr-1 h-4 w-4" />
                {t('recordsExport.download', { defaultValue: 'Download' })}
              </Button>
            )}
            {running ? (
              <Button id={`${idPrefix}-export-cancel`} size="sm" variant="outline" disabled={status.cancelRequested} onClick={() => void run.cancel()}>
                {t('recordsExport.stop', { defaultValue: 'Stop export' })}
              </Button>
            ) : (
              <Button
                id={`${idPrefix}-export-dismiss`} size="sm" variant="ghost" onClick={run.dismiss}
                aria-label={t('recordsExport.dismiss', { defaultValue: 'Close this message' })}
              >
                <X className="h-4 w-4" />
              </Button>
            )}
          </div>
        </div>
      </AlertDescription>
    </Alert>
  );
}

/** The notice for a list whose export is started somewhere else, such as in a dialog on its own route. */
export function RecordsExportNotice({ source, idPrefix, className }: {
  source: string; idPrefix: string; className?: string;
}): React.JSX.Element | null {
  return <RecordsExportStatus idPrefix={idPrefix} run={useRecordsExport(source)} className={className} />;
}
