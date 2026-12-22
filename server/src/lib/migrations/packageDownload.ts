import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import type { AmpExportResult } from '@alga-psa/jobs/lib/migrations/AmpExportService';

/**
 * Stream a sealed package from private temporary disk and delete it when the
 * download ends, fails or is cancelled. Nothing is buffered: the browser pulls
 * 64 KiB at a time. A package that is never pulled is removed by the SDK's
 * 24 h temporary-directory sweep.
 */
export function packageDownloadStream(result: Pick<AmpExportResult, 'path' | 'dispose'>, signal?: AbortSignal): ReadableStream<Uint8Array> {
  const source = createReadStream(result.path, { highWaterMark: 64 * 1024 });
  let disposed = false;
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    void result.dispose().catch(() => { /* the 24 h sweep removes what remains */ });
  };
  source.once('close', cleanup);
  source.once('error', cleanup);
  if (signal) {
    if (signal.aborted) source.destroy();
    else signal.addEventListener('abort', () => source.destroy(), { once: true });
  }
  return Readable.toWeb(source) as ReadableStream<Uint8Array>;
}
