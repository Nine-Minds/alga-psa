import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { MigrationUploadErrorCode } from './migrationUploadErrors';
import { MAX_MIGRATION_UPLOAD_BYTES } from './types';

export const MSP_MANAGER_FEEDS = ['Customers', 'Locations', 'Contacts', 'AssetsView', 'TicketsView', 'TicketsNotes', 'TicketsResponses', 'Users'] as const;
/** Stable across re-exports and independent of the package checksum. GUID source
 * ids share this account namespace; a different account gets an explicit key. */
export function mspManagerImportNamespace(tenant: string, account = 'default'): string {
  const key = account.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(key)) throw new MspManagerUploadError('AMP_MSP_ACCOUNT_INVALID');
  return `upload:${tenant}:account:${key}`;
}

/** Stored name of a single-workbook upload; the uploaded name never becomes a path. */
export const MSP_MANAGER_WORKBOOK_FILE = 'workbook.xlsx';

/** An .xlsx not named after a feed. */
function isWorkbookName(name: unknown): name is string {
  if (typeof name !== 'string' || !/\.xlsx$/i.test(name)) return false;
  const base = name.slice(0, -'.xlsx'.length).toLowerCase();
  return !MSP_MANAGER_FEEDS.some((feed) => feed.toLowerCase() === base);
}

export interface FeedUpload { name: string; size: number }
export class MspManagerUploadError extends Error {
  constructor(public readonly code: MigrationUploadErrorCode, public readonly files: string[] = []) { super(code); }
}

/** Names are an allowlist, never user-controlled paths. Validate before reading any bytes. */
export function validateMspManagerFiles(input: unknown): FeedUpload[] {
  if (!Array.isArray(input) || input.length > 16) throw new MspManagerUploadError('AMP_MSP_FILES_INVALID');
  // One workbook holding the feeds as worksheets: stored under a fixed name; the connector matches its sheets.
  if (input.length === 1 && isWorkbookName(input[0]?.name)) {
    const size = input[0].size;
    if (!Number.isSafeInteger(size) || size <= 0) throw new MspManagerUploadError('AMP_MSP_FILES_INVALID');
    if (size > MAX_MIGRATION_UPLOAD_BYTES) throw new MspManagerUploadError('AMP_LIMIT_EXCEEDED');
    return [{ name: MSP_MANAGER_WORKBOOK_FILE, size }];
  }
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
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_MIGRATION_UPLOAD_BYTES) throw new MspManagerUploadError('AMP_LIMIT_EXCEEDED');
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
    // Content fingerprint only: never use this as the source-account identity.
    return createHash('sha256').update(JSON.stringify(hashes.sort(([a], [b]) => a.localeCompare(b)))).digest('hex');
  } finally { await reader.cancel(); reader.releaseLock(); }
}
