import type { MigrationUploadErrorCode } from './migrationUploadErrors';

export const MSP_MANAGER_FEEDS = ['Customers', 'Locations', 'Contacts', 'AssetsView', 'TicketsView', 'TicketsNotes', 'TicketsResponses', 'Users'] as const;
/** Stable across re-exports and independent of the package checksum. GUID source
 * ids share this account namespace; a different account gets an explicit key. */
export function mspManagerImportNamespace(tenant: string, account = 'default'): string {
  const key = account.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(key)) throw new MspManagerUploadError('AMP_MSP_ACCOUNT_INVALID');
  return `upload:${tenant}:account:${key}`;
}

export interface FeedUpload { name: string; size: number }

/**
 * How large the whole selection may be. Each file was already bounded by the
 * storage upload limit when its upload session was created, so the migration
 * path passes `null` rather than a second ceiling; the option stays because a
 * caller with a smaller budget of its own is a reasonable thing to be.
 */
export interface FileSetBounds { maxTotalBytes?: number | null }
export class MspManagerUploadError extends Error {
  constructor(public readonly code: MigrationUploadErrorCode, public readonly files: string[] = []) { super(code); }
}

/** Names are an allowlist, never user-controlled paths. Validate before reading any bytes. */
export function validateMspManagerFiles(input: unknown, bounds: FileSetBounds = {}): FeedUpload[] {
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
  const maxTotalBytes = bounds.maxTotalBytes ?? null;
  if (maxTotalBytes !== null && files.reduce((sum, file) => sum + file.size, 0) > maxTotalBytes) throw new MspManagerUploadError('AMP_LIMIT_EXCEEDED');
  return files;
}
