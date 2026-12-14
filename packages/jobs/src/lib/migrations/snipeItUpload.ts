import { MspManagerUploadError, type FeedUpload, type FileSetBounds } from './mspManagerUpload';

/** Allowlisted Snipe-IT JSON export filenames produced by the API puller or CLI. */
export const SNIPEIT_EXPORT_FILES = [
  'companies.json',
  'locations.json',
  'users.json',
  'categories.json',
  'manufacturers.json',
  'models.json',
  'statuslabels.json',
  'suppliers.json',
  'hardware.json',
  'activity.json',
  'licenses.json',
  'license_seats.json',
  'accessories.json',
  'accessory_checkouts.json',
  'consumables.json',
  'consumable_checkouts.json',
  'components.json',
  'component_assets.json',
] as const;

export const SNIPEIT_REQUIRED_FILES = ['hardware.json'] as const;

/**
 * Validate a Snipe-IT JSON feed upload set. Only canonical basenames from the
 * allowlist are accepted (never user-controlled paths), duplicates are refused,
 * and `hardware.json` is required.
 */
export function validateSnipeItFiles(input: unknown, bounds: FileSetBounds = {}): FeedUpload[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > SNIPEIT_EXPORT_FILES.length) {
    throw new MspManagerUploadError('AMP_SNIPEIT_FILES_INVALID');
  }
  const seen = new Set<string>();
  const files = input.map((file) => {
    const name = typeof file?.name === 'string'
      ? SNIPEIT_EXPORT_FILES.find((candidate) => candidate === file.name.toLowerCase())
      : undefined;
    if (!name) {
      throw new MspManagerUploadError('AMP_SNIPEIT_FEED_UNKNOWN', [String(file?.name ?? '').slice(0, 120)]);
    }
    if (seen.has(name)) {
      throw new MspManagerUploadError('AMP_SNIPEIT_FEED_DUPLICATE', [name]);
    }
    seen.add(name);
    if (!Number.isSafeInteger(file.size) || file.size <= 0) {
      throw new MspManagerUploadError('AMP_SNIPEIT_FILES_INVALID', [name]);
    }
    return { name, size: file.size as number };
  });
  const missing = SNIPEIT_REQUIRED_FILES.filter((name) => !seen.has(name));
  if (missing.length > 0) {
    throw new MspManagerUploadError('AMP_SNIPEIT_FEED_MISSING', missing);
  }
  const maxTotalBytes = bounds.maxTotalBytes ?? null;
  if (maxTotalBytes !== null && files.reduce((sum, file) => sum + file.size, 0) > maxTotalBytes) {
    throw new MspManagerUploadError('AMP_LIMIT_EXCEEDED');
  }
  return files;
}
