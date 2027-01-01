'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { isRecordsImportActive, type RecordsImportExisting, type RecordsImportRowView, type RecordsImportStatus } from '@alga-psa/types';
import { useRecordsImportClient } from '../../context/RecordsImportContext';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '../../lib/errorHandling';
import { useTranslation } from '../../lib/i18n/client';

const POLL_MS = 2_000;
const POLL_AFTER_ERROR_MS = 10_000;
const PROBLEM_PAGE_SIZE = 500;

export interface RecordsImportRun {
  /** The import the dialog shows: the one just started, or one the user comes back to. */
  status: RecordsImportStatus | null;
  /** Set while the browser still sends the file. From then on the import no longer needs it. */
  upload: { sent: number; total: number } | null;
  /** True while the dialog has an import to show instead of its own steps. */
  shown: boolean;
  error: string | null;
  /** False until the last import was looked up. A file chosen earlier would be pushed aside by what that finds. */
  ready: boolean;
  /** An ended import whose results the user has already closed once. */
  previous: RecordsImportStatus | null;
  /**
   * Uploads the file `serializeRecordsImportFile` wrote and starts the import. True once it has started: the dialog
   * then goes back to its first step, which `dismiss` shows again. A refused start leaves the dialog where it is.
   */
  start(csvText: string, fileName: string, existing: RecordsImportExisting, options?: Record<string, unknown>): Promise<boolean>;
  cancel(): Promise<void>;
  /** The results have been seen: go back to choosing a file. */
  dismiss(): void;
  showPrevious(): void;
  /** Every row of the shown import that was not imported, with the values it was sent with. */
  loadProblemRows(): Promise<RecordsImportRowView[]>;
}

const isFailure = (value: unknown) => isActionMessageError(value) || isActionPermissionError(value);

/** Drives one dialog's import: upload, start, progress, and finding it again after a reload. */
export function useRecordsImport(
  recordType: string,
  { isOpen, onFinished }: { isOpen: boolean; onFinished: () => void },
): RecordsImportRun {
  const { t } = useTranslation('common');
  const client = useRecordsImportClient();
  const [status, setStatus] = useState<RecordsImportStatus | null>(null);
  const [previous, setPrevious] = useState<RecordsImportStatus | null>(null);
  const [upload, setUpload] = useState<RecordsImportRun['upload']>(null);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const uploading = useRef(false);
  /** The import whose end was already reported. */
  const reported = useRef<string | null>(null);
  const finished = useRef(onFinished);
  finished.current = onFinished;
  const translate = useRef(t);
  translate.current = t;

  const accept = useCallback((next: RecordsImportStatus) => {
    setError(null);
    setStatus(next);
    if (isRecordsImportActive(next.state) || reported.current === next.migrationJobId) return;
    reported.current = next.migrationJobId;
    finished.current();
  }, []);

  useEffect(() => {
    if (!isOpen || uploading.current) return;
    let stale = false;
    setError(null);
    setReady(false);
    void client.latest(recordType).then((latest) => {
      if (stale || uploading.current) return;
      if (latest && (isRecordsImportActive(latest.state) || !latest.dismissed)) {
        setPrevious(null);
        accept(latest);
      } else {
        setStatus(null);
        setPrevious(latest);
      }
    }).catch(() => undefined) // only a convenience: the dialog still works for a new file
      .finally(() => { if (!stale) setReady(true); });
    return () => { stale = true; };
  }, [accept, client, isOpen, recordType]);

  const activeId = isOpen && status && isRecordsImportActive(status.state) ? status.migrationJobId : null;
  useEffect(() => {
    if (!activeId) return;
    let stale = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      let delay = POLL_MS;
      try {
        const next = await client.status(activeId);
        if (stale) return;
        if (isFailure(next)) {
          setError(getErrorMessage(next));
          setStatus(null);
          return;
        }
        accept(next as RecordsImportStatus);
      } catch {
        if (stale) return;
        delay = POLL_AFTER_ERROR_MS;
        setError(translate.current('recordsImport.statusUnavailable', {
          defaultValue: 'The progress could not be loaded. The import itself is not affected.',
        }));
      }
      if (!stale) timer = setTimeout(poll, delay);
    };
    timer = setTimeout(poll, POLL_MS);
    return () => { stale = true; clearTimeout(timer); };
  }, [activeId, accept, client]);

  const start = useCallback<RecordsImportRun['start']>(async (csvText, fileName, existing, options) => {
    if (uploading.current) return false;
    uploading.current = true;
    setError(null);
    const file = new File([csvText], /\.csv$/i.test(fileName) ? fileName : `${fileName}.csv`, { type: 'text/csv' });
    setUpload({ sent: 0, total: file.size });
    try {
      const { fileId } = await client.upload(file, recordType, (sent, total) => setUpload({ sent, total }));
      const started = await client.start({ recordType, fileId, fileName: file.name, existing, ...(options ? { options } : {}) });
      if (isFailure(started)) {
        setError(getErrorMessage(started));
        return false;
      }
      const { migrationJobId } = started as { migrationJobId: string };
      setPrevious(null);
      // Shown at once; the first poll brings the server's own view of it.
      setStatus({
        migrationJobId, recordType, existing, fileName: file.name, state: 'preparing', total: null, processed: 0, created: 0, updated: 0,
        skipped: 0, failed: 0, notProcessed: 0, cancelRequested: false, dismissed: false, resultsAvailable: false, failureCode: null,
        createdAt: new Date().toISOString(), finishedAt: null,
      });
      return true;
    } catch (cause) {
      console.error('Error starting a records import:', cause);
      setError(startError(cause, translate.current));
      return false;
    } finally {
      uploading.current = false;
      setUpload(null);
    }
  }, [client, recordType]);

  const cancel = useCallback(async () => {
    if (!status) return;
    try {
      const next = await client.cancel(status.migrationJobId);
      if (isFailure(next)) setError(getErrorMessage(next));
      else accept(next as RecordsImportStatus);
    } catch {
      setError(translate.current('recordsImport.stopFailed', { defaultValue: 'The import could not be stopped. Please try again.' }));
    }
  }, [accept, client, status]);

  const dismiss = useCallback(() => {
    setError(null);
    if (!status || isRecordsImportActive(status.state)) return;
    if (!status.dismissed) void client.dismiss(status.migrationJobId).catch(() => undefined);
    setPrevious({ ...status, dismissed: true });
    setStatus(null);
  }, [client, status]);

  const showPrevious = useCallback(() => setStatus(previous), [previous]);

  const shownId = status?.migrationJobId;
  const loadProblemRows = useCallback(async () => {
    const rows: RecordsImportRowView[] = [];
    if (!shownId) return rows;
    for (let page = 1; ; page += 1) {
      const result = await client.results(shownId, { page, pageSize: PROBLEM_PAGE_SIZE, onlyProblems: true });
      if (!('rows' in result)) throw new Error(getErrorMessage(result));
      rows.push(...result.rows.filter((row) => row.values));
      if (page * PROBLEM_PAGE_SIZE >= result.total) return rows;
    }
  }, [client, shownId]);

  return { status, upload, shown: Boolean(upload || status), error, ready, previous, start, cancel, dismiss, showPrevious, loadProblemRows };
}

/** The upload client names its reasons; only these have something to tell the user beyond "try again". */
function startError(cause: unknown, t: ReturnType<typeof useTranslation>['t']): string {
  const reason = (cause as { reason?: string } | null)?.reason;
  if (reason === 'permissionDenied') {
    return t('recordsImport.errors.permission', { defaultValue: 'You do not have permission to import these records.' });
  }
  if (reason === 'tooLarge') {
    return t('recordsImport.errors.file_too_large', { defaultValue: 'This file is too large to import. Split it into smaller files.' });
  }
  return t('recordsImport.startFailed', { defaultValue: 'The import could not be started. Please try again.' });
}
