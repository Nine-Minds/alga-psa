'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { isRecordsExportActive, type RecordsExportStatus } from '@alga-psa/types';
import { useRecordsExportClient } from '../../context/RecordsExportContext';
import { useExportDownload } from '../../hooks/useExportDownload';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '../../lib/errorHandling';
import { useTranslation } from '../../lib/i18n/client';

const POLL_MS = 2_000;
const POLL_AFTER_ERROR_MS = 10_000;

export interface RecordsExportRun {
  /** The export the list shows: the one just started, or one the user comes back to. */
  status: RecordsExportStatus | null;
  /** An export of this list is running, so a second one would be refused. */
  active: boolean;
  starting: boolean;
  error: string | null;
  /** True once the export has started. A refused start reports why in `error`. */
  start(params: Record<string, unknown>): Promise<boolean>;
  cancel(): Promise<void>;
  download(): void;
  /** The user has seen the result: the list stops showing it. */
  dismiss(): void;
}

/** An export may be started from a dialog on its own route while the list under it is already on screen. */
const startListeners = new Set<(started: RecordsExportStatus) => void>();

const isFailure = (value: unknown) => isActionMessageError(value) || isActionPermissionError(value);

/**
 * Drives one list's export: start, progress, download, and finding it again when the user comes back. `subjectId` is
 * the project or client whose list it is, for a list that each of them has: another one's export is not shown.
 */
export function useRecordsExport(source: string, subjectId?: string): RecordsExportRun {
  const { t } = useTranslation('common');
  const client = useRecordsExportClient();
  const [held, setStatus] = useState<RecordsExportStatus | null>(null);
  const isOfThisList = useCallback(
    (run: RecordsExportStatus) => run.source === source && run.subjectId === (subjectId ?? null), [source, subjectId],
  );
  // The page may move to another project or client while this stays mounted.
  const status = held && isOfThisList(held) ? held : null;
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const translate = useRef(t);
  translate.current = t;
  const fetchFile = useExportDownload((code) => {
    if (code === 'EXPORT_EXPIRED') setStatus((current) => current && { ...current, state: 'expired' });
    else setError(translate.current('recordsExport.downloadFailed', { defaultValue: 'The file could not be downloaded. Please try again.' }));
  });

  useEffect(() => {
    if (!client) return undefined;
    let stale = false;
    setError(null);
    void client.latest(source, subjectId).then((latest) => {
      if (stale || !latest || (latest.dismissed && !isRecordsExportActive(latest.state))) return;
      setStatus((current) => (current && isOfThisList(current) ? current : latest));
    }).catch(() => {
      // Only the notice is missing. The list works, and a start says it when an export is still running.
    });
    return () => { stale = true; };
  }, [client, source, subjectId, isOfThisList]);

  useEffect(() => {
    const onStart = (started: RecordsExportStatus) => {
      if (isOfThisList(started)) setStatus(started);
    };
    startListeners.add(onStart);
    return () => { startListeners.delete(onStart); };
  }, [isOfThisList]);

  const exportJobId = status && isRecordsExportActive(status.state) ? status.exportJobId : null;
  useEffect(() => {
    if (!client || !exportJobId) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const poll = async () => {
      // A hidden page asks nothing; it asks at once when it is shown again.
      if (document.hidden) return;
      let wait = POLL_MS;
      try {
        const next = await client.status(exportJobId);
        if (stopped) return;
        if (isFailure(next)) {
          setStatus(null);
          setError(getErrorMessage(next));
          return;
        }
        setStatus(next as RecordsExportStatus);
        if (!isRecordsExportActive((next as RecordsExportStatus).state)) return;
      } catch {
        wait = POLL_AFTER_ERROR_MS;
      }
      if (!stopped) timer = setTimeout(() => void poll(), wait);
    };
    const shown = () => {
      clearTimeout(timer);
      void poll();
    };
    timer = setTimeout(() => void poll(), POLL_MS);
    document.addEventListener('visibilitychange', shown);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', shown);
    };
  }, [client, exportJobId]);

  const start = useCallback(async (params: Record<string, unknown>) => {
    if (!client) return false;
    setStarting(true);
    setError(null);
    try {
      const started = await client.start({ source, params });
      if (isFailure(started)) {
        setError(getErrorMessage(started));
        return false;
      }
      const queued: RecordsExportStatus = {
        exportJobId: (started as { exportJobId: string }).exportJobId,
        source, subjectId: subjectId ?? null, state: 'queued', rows: 0, fileName: null, size: null, cancelRequested: false, dismissed: false,
        failureCode: null, failureValue: null, createdAt: new Date().toISOString(), expiresAt: null,
      };
      startListeners.forEach((listener) => listener(queued));
      toast.success(translate.current('recordsExport.started', { defaultValue: 'Export started' }));
      return true;
    } catch {
      setError(translate.current('recordsExport.startFailed', { defaultValue: 'The export could not be started. Please try again.' }));
      return false;
    } finally {
      setStarting(false);
    }
  }, [client, source, subjectId]);

  const cancel = useCallback(async () => {
    if (!client || !exportJobId) return;
    setError(null);
    try {
      const next = await client.cancel(exportJobId);
      if (isFailure(next)) setError(getErrorMessage(next));
      else setStatus((current) => (current?.exportJobId === exportJobId ? next as RecordsExportStatus : current));
    } catch {
      setError(translate.current('recordsExport.stopFailed', { defaultValue: 'The export could not be stopped. Please try again.' }));
    }
  }, [client, exportJobId]);

  const shownId = status?.exportJobId;
  const download = useCallback(() => {
    setError(null);
    if (shownId) fetchFile(shownId, 'records_csv');
  }, [fetchFile, shownId]);

  const dismiss = useCallback(() => {
    setStatus(null);
    setError(null);
    // If this is lost, the notice only comes back once more.
    if (client && shownId) void client.dismiss(shownId).catch(() => {});
  }, [client, shownId]);

  return { status, active: exportJobId !== null, starting, error, start, cancel, download, dismiss };
}
