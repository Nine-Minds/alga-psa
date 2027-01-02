/**
 * Shape rules for a software write, shared by the REST route and the server
 * actions behind it.
 *
 * Both doors need the same rules: the actions are callable on their own (a
 * server-action id is derivable from the client bundle), so a limit enforced
 * only in the route is not enforced at all. Everything the database would
 * reject — an oversize column, a name that normalizes away and would merge
 * unrelated titles onto one catalog row, a date or a size the driver cannot
 * encode — is caught here and reported as an error, never as a 500.
 */

import { normalizeSoftwareName } from '@alga-psa/shared/rmm/softwareInventory';
import type { AssetSoftwareEntryFields, ReplaceAssetSoftwareItem, UpsertAssetSoftwareEntryParams } from '@alga-psa/types';

/**
 * Ceiling on one full-replace payload, above the few thousand titles a
 * workstation reports. The sync behind it is batched (one read of the asset's
 * rows, chunked catalog lookups, one insert per 500, one UPDATE per distinct
 * patch), so this guards against an unbounded body rather than throughput; the
 * DB-backed test writes a payload of this size.
 */
export const SOFTWARE_REPLACE_MAX_ITEMS = 5000;

/** DB column widths for the three text fields a caller can set. */
export const SOFTWARE_NAME_MAX = 500;
export const SOFTWARE_PUBLISHER_MAX = 255;
export const SOFTWARE_VERSION_MAX = 100;

/** Mapped to a localized message by `assetActionErrorFrom`. */
export const SOFTWARE_NAME_REQUIRED_MESSAGE = 'Software name is required';
export const SOFTWARE_NAME_UNSUPPORTED_MESSAGE = 'Software name is unsupported';

const USABLE_NAME_HINT = "must contain letters, digits, '.', '+' or '-'";

const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `software_id` is a uuid column, so a malformed id is an error here and not a driver exception. */
export function isSoftwareId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export const SOFTWARE_ID_INVALID_MESSAGE = 'software_id must be a UUID';
export const INSTALL_ID_INVALID_MESSAGE = 'install_id must be a UUID';

/** True only for a real calendar date: 2026-02-30 and 2026-13-01 are rejected. */
export function isCalendarDate(value: string): boolean {
  const match = CALENDAR_DATE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

type Parsed<T> = { value: T } | { error: string };

function optionalText(value: unknown, field: string, maxLength: number): Parsed<string | null | undefined> {
  if (value === undefined) return { value: undefined };
  if (value === null) return { value: null };
  if (typeof value !== 'string') return { error: `${field} must be a string or null` };
  if (value.includes('\0')) return { error: `${field} cannot contain NUL characters` };
  if (value.length > maxLength) return { error: `${field} must be at most ${maxLength} characters` };
  return { value };
}

function optionalCalendarDate(value: unknown, field: string): Parsed<string | null | undefined> {
  if (value === undefined) return { value: undefined };
  if (value === null) return { value: null };
  if (typeof value !== 'string' || !isCalendarDate(value)) {
    return { error: `${field} must be a YYYY-MM-DD calendar date or null` };
  }
  return { value };
}

function optionalSize(value: unknown, field: string): Parsed<number | null | undefined> {
  if (value === undefined) return { value: undefined };
  if (value === null) return { value: null };
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return { error: `${field} must be a non-negative integer or null` };
  }
  return { value };
}

/** The per-device fields of one title, each omitted when the caller omitted it. */
function parseEntryFields(
  entry: Record<string, unknown>,
  at: string,
): Parsed<AssetSoftwareEntryFields> {
  const version = optionalText(entry.version, `${at}version`, SOFTWARE_VERSION_MAX);
  if ('error' in version) return version;
  const installDate = optionalCalendarDate(entry.install_date, `${at}install_date`);
  if ('error' in installDate) return installDate;
  const sizeBytes = optionalSize(entry.size_bytes, `${at}size_bytes`);
  if ('error' in sizeBytes) return sizeBytes;

  const path = optionalText(entry.install_path, `${at}install_path`, 32_768);
  if ('error' in path) return path;
  const architecture = optionalText(entry.architecture, `${at}architecture`, 128);
  if ('error' in architecture) return architecture;

  const fields: AssetSoftwareEntryFields = {};
  if (path.value !== undefined) fields.install_path = path.value;
  if (architecture.value !== undefined) fields.architecture = architecture.value;
  if (version.value !== undefined) fields.version = version.value;
  if (installDate.value !== undefined) fields.install_date = installDate.value;
  if (sizeBytes.value !== undefined) fields.size_bytes = sizeBytes.value;
  return { value: fields };
}

/**
 * Validates a full-replace body completely BEFORE anything is written: a bad
 * item never leaves the list half-applied. An absent field keeps the stored
 * value, an explicit null clears it, and an empty `software` array is valid (it
 * marks everything uninstalled).
 */
export function parseReplaceAssetSoftwareBody(
  body: unknown,
): { items: ReplaceAssetSoftwareItem[] } | { error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Request body must be a JSON object with a software array' };
  }
  return parseReplaceAssetSoftwareItems((body as { software?: unknown }).software);
}

export function parseReplaceAssetSoftwareItems(
  software: unknown,
): { items: ReplaceAssetSoftwareItem[] } | { error: string } {
  if (!Array.isArray(software)) {
    return { error: 'software must be an array' };
  }
  if (software.length > SOFTWARE_REPLACE_MAX_ITEMS) {
    return { error: `software must contain at most ${SOFTWARE_REPLACE_MAX_ITEMS} items` };
  }

  const items: ReplaceAssetSoftwareItem[] = [];
  for (let index = 0; index < software.length; index += 1) {
    const raw = software[index];
    const at = `software[${index}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { error: `${at} must be an object` };
    }
    const entry = raw as Record<string, unknown>;

    if (typeof entry.name !== 'string' || entry.name.trim() === '') {
      return { error: `${at}.name is required` };
    }
    if (entry.name.length > SOFTWARE_NAME_MAX) {
      return { error: `${at}.name must be at most ${SOFTWARE_NAME_MAX} characters` };
    }
    // The catalog matches a new title on its normalized name; one that
    // normalizes away (punctuation or non-Latin script only) would merge
    // unrelated software into a single catalog row.
    if (entry.install_id === undefined && normalizeSoftwareName(entry.name) === '') {
      return { error: `${at}.name ${USABLE_NAME_HINT}` };
    }

    const publisher = optionalText(entry.publisher, `${at}.publisher`, SOFTWARE_PUBLISHER_MAX);
    if ('error' in publisher) return { error: publisher.error };
    const fields = parseEntryFields(entry, `${at}.`);
    if ('error' in fields) return { error: fields.error };

    const item: ReplaceAssetSoftwareItem = { name: entry.name };
    if (publisher.value !== undefined) item.publisher = publisher.value;
    if (entry.install_id !== undefined) {
      if (!isSoftwareId(entry.install_id)) return { error: `${at}.${INSTALL_ID_INVALID_MESSAGE}` };
      item.install_id = entry.install_id.toLowerCase();
    }
    items.push({ ...item, ...fields.value });
  }

  return { items };
}

/**
 * Validates one add-or-edit entry. `software_id` identifies a row the asset
 * already has (and then name and publisher play no part); without it the entry
 * is a new title, which needs a name the catalog can key on.
 */
export function parseUpsertAssetSoftwareEntry(
  entry: unknown,
): { entry: UpsertAssetSoftwareEntryParams } | { error: string } {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { error: 'software entry must be an object' };
  }
  const raw = entry as Record<string, unknown>;
  if (raw.intent !== undefined && raw.intent !== 'add') return { error: 'intent must be add when supplied' };
  if (raw.intent === 'add' && (raw.software_id !== undefined || raw.install_id !== undefined)) {
    return { error: 'Add requires a title without software_id or install_id' };
  }

  const fields = parseEntryFields(raw, '');
  if ('error' in fields) return { error: fields.error };

  if (raw.software_id !== undefined && raw.software_id !== null) {
    if (!isSoftwareId(raw.software_id)) return { error: SOFTWARE_ID_INVALID_MESSAGE };
    if (raw.install_id !== undefined && !isSoftwareId(raw.install_id)) return { error: INSTALL_ID_INVALID_MESSAGE };
    return { entry: {
      software_id: raw.software_id.toLowerCase(),
      ...(typeof raw.install_id === 'string' ? { install_id: raw.install_id.toLowerCase() } : {}),
      ...fields.value,
    } };
  }

  if (raw.install_id !== undefined) return { error: 'install_id requires software_id' };
  if (typeof raw.name !== 'string' || raw.name.trim() === '') {
    return { error: SOFTWARE_NAME_REQUIRED_MESSAGE };
  }
  if (raw.name.length > SOFTWARE_NAME_MAX) {
    return { error: `name must be at most ${SOFTWARE_NAME_MAX} characters` };
  }
  if (normalizeSoftwareName(raw.name) === '') {
    return { error: SOFTWARE_NAME_UNSUPPORTED_MESSAGE };
  }
  const publisher = optionalText(raw.publisher, 'publisher', SOFTWARE_PUBLISHER_MAX);
  if ('error' in publisher) return { error: publisher.error };

  return {
    entry: {
      name: raw.name,
      ...(raw.intent === 'add' ? { intent: raw.intent } : {}),
      ...(publisher.value !== undefined ? { publisher: publisher.value } : {}),
      ...fields.value,
    },
  };
}
