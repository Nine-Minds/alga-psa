import { mspManagerFeeds } from '@alga-psa/migration-connectors/recordTypeSelection';
import type { MigrationUploadErrorCode } from './migrationUploadErrors';

export const MSP_MANAGER_REQUIRED_FEEDS = ['Customers', 'Locations', 'Contacts', 'AssetsView', 'TicketsView', 'TicketsNotes', 'TicketsResponses', 'Users'] as const;
export const MSP_MANAGER_FEEDS = [
  ...MSP_MANAGER_REQUIRED_FEEDS, 'ServiceItems', 'ServiceItemRates', 'TicketTimeEntriesView', 'TicketsAttachments',
] as const;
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

/**
 * How large the whole selection may be. Each file was already bounded by the
 * storage upload limit when its upload session was created, so the migration
 * path passes `null` rather than a second ceiling; the option stays because a
 * caller with a smaller budget of its own is a reasonable thing to be.
 */
export interface FileSetBounds {
  maxTotalBytes?: number | null;
  excludeRecordTypes?: readonly string[];
}

/** True when the selection's total passes a bound the caller actually set. */
function exceeds(bounds: FileSetBounds, totalBytes: number): boolean {
  const maxTotalBytes = bounds.maxTotalBytes ?? null;
  return maxTotalBytes !== null && totalBytes > maxTotalBytes;
}

export class MspManagerUploadError extends Error {
  constructor(public readonly code: MigrationUploadErrorCode, public readonly files: string[] = []) { super(code); }
}

/** Names are an allowlist, never user-controlled paths. Validate before reading any bytes. */
export function validateMspManagerFiles(input: unknown, bounds: FileSetBounds = {}): FeedUpload[] {
  if (!Array.isArray(input) || input.length > 16) throw new MspManagerUploadError('AMP_MSP_FILES_INVALID');
  // One workbook holding the feeds as worksheets: stored under a fixed name; the connector matches its sheets.
  if (input.length === 1 && isWorkbookName(input[0]?.name)) {
    const size = input[0].size;
    if (!Number.isSafeInteger(size) || size <= 0) throw new MspManagerUploadError('AMP_MSP_FILES_INVALID');
    if (exceeds(bounds, size)) throw new MspManagerUploadError('AMP_LIMIT_EXCEEDED');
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
  const missing = MSP_MANAGER_REQUIRED_FEEDS.filter((feed) => !seen.has(feed) && !bounds.excludeRecordTypes?.includes(mspManagerFeeds[feed]));
  if (missing.length) throw new MspManagerUploadError('AMP_MSP_FEED_MISSING', missing);
  if (exceeds(bounds, files.reduce((sum, file) => sum + file.size, 0))) throw new MspManagerUploadError('AMP_LIMIT_EXCEEDED');
  return files;
}
