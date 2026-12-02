import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { MigrationUploadErrorCode } from './migrationUploadErrors';
import { MAX_MIGRATION_PACKAGE_BYTES } from './types';

export const MSP_MANAGER_FEEDS = ['Customers', 'Locations', 'Contacts', 'AssetsView', 'TicketsView', 'TicketsNotes', 'TicketsResponses', 'Users'] as const;
export interface FeedUpload { name: string; size: number }
export class MspManagerUploadError extends Error {
  constructor(public readonly code: MigrationUploadErrorCode, public readonly files: string[] = []) { super(code); }
}

/** Names are an allowlist, never user-controlled paths. Validate before reading any bytes. */
export function validateMspManagerFiles(input: unknown): FeedUpload[] {
  if (!Array.isArray(input) || input.length > 16) throw new MspManagerUploadError('AMP_MSP_FILES_INVALID');
  const seen = new Set<string>();
  const files = input.map((file) => {
    const match = typeof file?.name === 'string' && /^([a-z]+)\.(csv|xlsx|json)$/i.exec(file.name);
    if (!match) throw new MspManagerUploadError('AMP_MSP_FEED_UNKNOWN', [String(file?.name ?? '').slice(0, 120)]);
    const feed = MSP_MANAGER_FEEDS.find((name) => name.toLowerCase() === match[1].toLowerCase());
    if (!feed) throw new MspManagerUploadError('AMP_MSP_FEED_UNKNOWN', [String(file?.name ?? '').slice(0, 120)]);
    if (seen.has(feed)) throw new MspManagerUploadError('AMP_MSP_FEED_DUPLICATE', [feed]);
    seen.add(feed);
    if (!Number.isSafeInteger(file.size) || file.size <= 0) throw new MspManagerUploadError('AMP_MSP_FILES_INVALID', [feed]);
    return { name: `${feed}.${match[2].toLowerCase()}`, size: file.size as number };
  });
  const missing = MSP_MANAGER_FEEDS.filter((feed) => !seen.has(feed));
  if (missing.length) throw new MspManagerUploadError('AMP_MSP_FEED_MISSING', missing);
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_MIGRATION_PACKAGE_BYTES) throw new MspManagerUploadError('AMP_LIMIT_EXCEEDED');
  return files;
}

/** The browser sends a Blob of the files in manifest order. Stream bounded slices
 * to disk without buffering a multipart request (exports may be large). */
export async function receiveMspManagerFiles(body: ReadableStream<Uint8Array>, files: FeedUpload[], directory: string): Promise<string> {
  const reader = body.getReader();
  let pending: Uint8Array = new Uint8Array(0);
  const hashes: Array<[string, string]> = [];
  try {
    for (const file of files) {
      const handle = await open(join(directory, file.name), 'wx', 0o600);
      const hash = createHash('sha256');
      let remaining = file.size;
      try {
        while (remaining > 0) {
          if (!pending.length) {
            const next = await reader.read();
            if (next.done) throw new MspManagerUploadError('AMP_UPLOAD_SIZE_MISMATCH');
            pending = next.value;
          }
          const chunk = pending.subarray(0, remaining);
          await handle.writeFile(chunk);
          hash.update(chunk);
          remaining -= chunk.length;
          pending = pending.subarray(chunk.length);
        }
      } finally { await handle.close(); }
      hashes.push([file.name, hash.digest('hex')]);
    }
    if (pending.length || !(await reader.read()).done) throw new MspManagerUploadError('AMP_UPLOAD_SIZE_MISMATCH');
    // Selection order cannot change the identity namespace on a re-upload.
    return createHash('sha256').update(JSON.stringify(hashes.sort(([a], [b]) => a.localeCompare(b)))).digest('hex');
  } finally { await reader.cancel(); reader.releaseLock(); }
}
