'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  acknowledgeCsvImport,
  cancelCsvImport,
  createCsvImport,
  getCsvImportStatus,
  getLatestCsvImport,
  startCsvImport,
  uploadCsvImportRows,
} from '@alga-psa/clients/actions';
import {
  chunkCsvImportRows,
  isCsvImportActive,
  type CsvImportEntityType,
  type CsvImportStatus,
} from '@alga-psa/shared/lib/csvImport/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

const POLL_MS = 2_000;
const POLL_AFTER_ERROR_MS = 10_000;

export interface CsvImportRunState {
  /** The import the dialog shows: the one just started, or one the user comes back to. */
  status: CsvImportStatus | null;
  /** Set while the browser is still sending rows; from then on the import no longer needs it. */
  upload: { sent: number; total: number } | null;
  error: string | null;
  /** An ended import whose results the user has already closed once. */
  previous: CsvImportStatus | null;
  start(rows: ReadonlyArray<Record<string, unknown>>, updateExisting: boolean): Promise<void>;
  cancel(): Promise<void>;
  /** The results have been seen: go back to choosing a file. */
  dismiss(): void;
  showPrevious(): void;
}

const isFailure = (value: unknown) => isActionMessageError(value) || isActionPermissionError(value);

/** Drives one dialog's background import: upload, progress, and finding it again after a reload. */
export function useCsvImportRun(
  entityType: CsvImportEntityType,
  { isOpen, onFinished }: { isOpen: boolean; onFinished: () => void },
): CsvImportRunState {
  const { t } = useTranslation('common');
  const [status, setStatus] = useState<CsvImportStatus | null>(null);
  const [previous, setPrevious] = useState<CsvImportStatus | null>(null);
  const [upload, setUpload] = useState<CsvImportRunState['upload']>(null);
  const [error, setError] = useState<string | null>(null);
  const uploading = useRef(false);
  const finished = useRef(onFinished);
  finished.current = onFinished;
  const translate = useRef(t);
  translate.current = t;

  const accept = useCallback((next: CsvImportStatus) => {
    setError(null);
    setStatus(next);
    if (!isCsvImportActive(next.state)) finished.current();
  }, []);

  useEffect(() => {
    if (!isOpen || uploading.current) return;
    let stale = false;
    setError(null);
    void getLatestCsvImport(entityType).then((latest) => {
      if (stale || uploading.current) return;
      const pending = latest && (isCsvImportActive(latest.state) || !latest.acknowledged);
      setStatus(pending ? latest : null);
      setPrevious(pending ? null : latest);
    }).catch(() => undefined); // only a convenience: the dialog still works for a new file
    return () => { stale = true; };
  }, [entityType, isOpen]);

  const activeRunId = isOpen && status && isCsvImportActive(status.state) ? status.importRunId : null;
  useEffect(() => {
    if (!activeRunId) return;
    let stale = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      let delay = POLL_MS;
      try {
        const next = await getCsvImportStatus(activeRunId);
        if (stale) return;
        if (isFailure(next)) {
          setError(getErrorMessage(next));
          setStatus(null);
          return;
        }
        accept(next as CsvImportStatus);
      } catch {
        if (stale) return;
        delay = POLL_AFTER_ERROR_MS;
        setError(translate.current('csvImport.statusUnavailable', {
          defaultValue: 'The progress could not be loaded. The import itself is not affected.',
        }));
      }
      if (!stale) timer = setTimeout(poll, delay);
    };
    timer = setTimeout(poll, POLL_MS);
    return () => { stale = true; clearTimeout(timer); };
  }, [activeRunId, accept]);

  const start = useCallback<CsvImportRunState['start']>(async (rows, updateExisting) => {
    if (uploading.current) return;
    uploading.current = true;
    setError(null);
    setPrevious(null);
    setUpload({ sent: 0, total: rows.length });
    try {
      const created = await createCsvImport({ entityType, totalRows: rows.length, updateExisting });
      if (isFailure(created)) return setError(getErrorMessage(created));
      const { importRunId } = created as { importRunId: string };
      let sent = 0;
      for (const chunk of chunkCsvImportRows(rows)) {
        const stored = await uploadCsvImportRows(importRunId, sent, chunk);
        if (isFailure(stored)) return setError(getErrorMessage(stored));
        sent += chunk.length;
        setUpload({ sent, total: rows.length });
      }
      const started = await startCsvImport(importRunId);
      if (isFailure(started)) return setError(getErrorMessage(started));
      accept(started as CsvImportStatus);
    } catch (cause) {
      console.error('Error starting CSV import:', cause);
      setError(translate.current('csvImport.startFailed', { defaultValue: 'The import could not be started. Please try again.' }));
    } finally {
      uploading.current = false;
      setUpload(null);
    }
  }, [accept, entityType]);

  const cancel = useCallback(async () => {
    if (!status) return;
    const next = await cancelCsvImport(status.importRunId);
    if (isFailure(next)) setError(getErrorMessage(next));
    else accept(next as CsvImportStatus);
  }, [accept, status]);

  const dismiss = useCallback(() => {
    setError(null);
    if (!status || isCsvImportActive(status.state)) return;
    if (!status.acknowledged) void acknowledgeCsvImport(status.importRunId).catch(() => undefined);
    setPrevious({ ...status, acknowledged: true });
    setStatus(null);
  }, [status]);

  const showPrevious = useCallback(() => setStatus(previous), [previous]);

  return { status, upload, error, previous, start, cancel, dismiss, showPrevious };
}
