import { MspManagerUploadError, type FeedUpload, type FileSetBounds } from './mspManagerUpload';
import { MAX_MIGRATION_UPLOAD_BYTES } from './types';

export const CONNECTWISE_EXPORT_FILES = [
  'companies.csv', 'sites.csv', 'contacts.csv', 'service_tickets.csv',
  'ticket_notes.csv', 'configurations.csv',
] as const;

/** Accept only the connector's known basenames; uploaded names never become paths. */
export function validateConnectWiseFiles(input: unknown, bounds: FileSetBounds = {}): FeedUpload[] {
  if (!Array.isArray(input) || input.length > 12) throw new MspManagerUploadError('AMP_CW_FILES_INVALID');
  const seen = new Set<string>();
  const files = input.map((file) => {
    const name = typeof file?.name === 'string'
      ? CONNECTWISE_EXPORT_FILES.find(candidate => candidate === file.name.toLowerCase())
      : undefined;
    if (!name) throw new MspManagerUploadError('AMP_CW_FEED_UNKNOWN', [String(file?.name ?? '').slice(0, 120)]);
    if (seen.has(name)) throw new MspManagerUploadError('AMP_CW_FEED_DUPLICATE', [name]);
    seen.add(name);
    if (!Number.isSafeInteger(file.size) || file.size <= 0) throw new MspManagerUploadError('AMP_CW_FILES_INVALID', [name]);
    return { name, size: file.size as number };
  });
  const missing = CONNECTWISE_EXPORT_FILES.filter(name => !seen.has(name));
  if (missing.length) throw new MspManagerUploadError('AMP_CW_FEED_MISSING', missing);
  const maxTotalBytes = bounds.maxTotalBytes === undefined ? MAX_MIGRATION_UPLOAD_BYTES : bounds.maxTotalBytes;
  if (maxTotalBytes !== null && files.reduce((sum, file) => sum + file.size, 0) > maxTotalBytes) throw new MspManagerUploadError('AMP_LIMIT_EXCEEDED');
  return files;
}
