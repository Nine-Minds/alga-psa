import { haloPsaFiles } from '@alga-psa/migration-connectors/recordTypeSelection';
import { MspManagerUploadError, type FeedUpload, type FileSetBounds } from './mspManagerUpload';

/**
 * The files a HaloPSA pull writes. Named here rather than imported from the
 * connector, so a host never loads a parser to check a file list. A test holds
 * the two lists together.
 */
export const HALOPSA_REQUIRED_UPLOAD_FILES = [
  'Clients.csv', 'Sites.csv', 'Users.csv', 'Agents.csv', 'Tickets.csv', 'Actions.csv', 'Assets.csv',
] as const;

export const HALOPSA_UPLOAD_FILES = [
  ...HALOPSA_REQUIRED_UPLOAD_FILES, 'Attachments.csv', 'Items.csv', 'ItemSuppliers.csv', 'Contracts.csv',
] as const;

/** Accept only the known basenames; uploaded names never become paths. */
export function validateHaloPsaFiles(input: unknown, bounds: FileSetBounds = {}): FeedUpload[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > 16) throw new MspManagerUploadError('AMP_HALO_FILES_INVALID');
  const seen = new Set<string>();
  const files = input.map((file) => {
    const name = typeof file?.name === 'string'
      ? HALOPSA_UPLOAD_FILES.find((candidate) => candidate.toLowerCase() === file.name.toLowerCase())
      : undefined;
    if (!name) throw new MspManagerUploadError('AMP_HALO_FEED_UNKNOWN', [String(file?.name ?? '').slice(0, 120)]);
    if (seen.has(name)) throw new MspManagerUploadError('AMP_HALO_FEED_DUPLICATE', [name]);
    seen.add(name);
    if (!Number.isSafeInteger(file.size) || file.size <= 0) throw new MspManagerUploadError('AMP_HALO_FILES_INVALID', [name]);
    return { name, size: file.size as number };
  });
  const missing = HALOPSA_REQUIRED_UPLOAD_FILES.filter((name) => !seen.has(name) && !bounds.excludeRecordTypes?.includes(haloPsaFiles[name]));
  if (missing.length > 0) throw new MspManagerUploadError('AMP_HALO_FEED_MISSING', missing);
  const maxTotalBytes = bounds.maxTotalBytes ?? null;
  if (maxTotalBytes !== null && files.reduce((sum, file) => sum + file.size, 0) > maxTotalBytes) throw new MspManagerUploadError('AMP_LIMIT_EXCEEDED');
  return files;
}
