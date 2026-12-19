import { connectWiseFiles } from '@alga-psa/migration-connectors/recordTypeSelection';
import { MspManagerUploadError, type FeedUpload, type FileSetBounds } from './mspManagerUpload';

export const CONNECTWISE_REQUIRED_FILES = [
  'companies.csv', 'sites.csv', 'contacts.csv', 'service_tickets.csv',
  'ticket_notes.csv', 'configurations.csv',
] as const;

export const CONNECTWISE_EXPORT_FILES = [
  ...CONNECTWISE_REQUIRED_FILES, 'products.csv', 'agreements.csv', 'time_entries.csv', 'attachments.csv',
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
  const missing = CONNECTWISE_REQUIRED_FILES.filter(name => !seen.has(name) && !bounds.excludeRecordTypes?.includes(connectWiseFiles[name]));
  if (missing.length) throw new MspManagerUploadError('AMP_CW_FEED_MISSING', missing);
  const maxTotalBytes = bounds.maxTotalBytes ?? null;
  if (maxTotalBytes !== null && files.reduce((sum, file) => sum + file.size, 0) > maxTotalBytes) throw new MspManagerUploadError('AMP_LIMIT_EXCEEDED');
  return files;
}
