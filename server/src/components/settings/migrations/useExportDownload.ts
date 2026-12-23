'use client';

import { useCallback, useEffect, useRef } from 'react';
import type { TenantExportFormat } from '@/lib/migrations/types';
import { EXPORT_DOWNLOAD_MESSAGE, EXPORT_DOWNLOAD_REQUEST } from '@/lib/migrations/exportDownloadProtocol';

/** Let the browser stream the attachment to disk. Only failures send a small
 * message back to Settings; fetching a Blob would buffer the entire package.
 * A sandboxed response has an opaque origin, so authenticate its WindowProxy
 * and unpredictable request ID rather than accepting messages by origin alone.
 */
export function useExportDownload(onError: (code: string) => void) {
  const frames = useRef(new Map<string, HTMLIFrameElement>());
  const errorHandler = useRef(onError);
  errorHandler.current = onError;

  useEffect(() => {
    const pending = frames.current;
    const receive = (event: MessageEvent) => {
      if (event.origin !== 'null' || event.data?.type !== EXPORT_DOWNLOAD_MESSAGE) return;
      const frame = pending.get(event.data.requestId);
      if (!frame || event.source !== frame.contentWindow) return;
      pending.delete(event.data.requestId);
      frame.remove();
      errorHandler.current(typeof event.data.error === 'string' ? event.data.error : 'EXPORT_DOWNLOAD_FAILED');
    };
    window.addEventListener('message', receive);
    return () => {
      window.removeEventListener('message', receive);
      for (const frame of pending.values()) frame.remove();
      pending.clear();
    };
  }, []);

  return useCallback((exportJobId: string, artifact: TenantExportFormat) => {
    const requestId = crypto.randomUUID();
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('sandbox', 'allow-scripts allow-downloads');
    frame.src = `/api/migrations/exports/${encodeURIComponent(exportJobId)}/download?artifact=${artifact}&${EXPORT_DOWNLOAD_REQUEST}=${requestId}`;
    frames.current.set(requestId, frame);
    document.body.appendChild(frame);
  }, []);
}
