/**
 * The HaloPSA feeds a pull downloads, and how fast it may ask for them.
 *
 * File names and columns come from the connector, so a pulled file is the file
 * the connector reads. CSV rather than JSON, because the conversion reads CSV
 * as a stream and the actions of a large account do not fit in its memory.
 */
import { HALOPSA_FILES, type HaloPsaFeedName } from '@alga-psa/migration-connectors';
import { haloPsaFiles, haloPsaRecordTypes } from '@alga-psa/migration-connectors/recordTypeSelection';
import type { PullFeedDescriptor } from '../framework';

/** Documented for Tickets only; the other lists are asked for the same (unconfirmed). */
export const HALOPSA_PAGE_SIZE = 100;

/** 700 requests per rolling 300 seconds is the documented limit; this is 667. */
export const HALOPSA_REQUEST_INTERVAL_MS = 450;

/**
 * Enough attempts for a 429 without `Retry-After` to outlast that window: the
 * client waits 1, 2, 4, … 32 seconds and then 60 each time, 303 in all.
 */
export const HALOPSA_MAX_ATTEMPTS = 11;

/** Actions asked for per ticket before asking again for the rest. */
export const HALOPSA_ACTION_COUNT = 500;

/** Tickets and what hangs off them follow the review step's options. */
const TICKET_FEEDS: ReadonlySet<HaloPsaFeedName> = new Set(['Tickets', 'Actions', 'Attachments']);

/** Where a file feeds other tables than its record type alone. */
const AMP_ENTITIES: Partial<Record<HaloPsaFeedName, readonly string[]>> = {
  Agents: [],
  Actions: ['ticket_comments', 'time_entries'],
  Attachments: [],
  Items: ['products', 'catalog_prices'],
  ItemSuppliers: ['vendor_products'],
};

export const HALOPSA_PULL_FEEDS: readonly (PullFeedDescriptor & { feed: HaloPsaFeedName })[] = HALOPSA_FILES.map((file) => ({
  feed: file.feed,
  recordType: haloPsaFiles[file.fileName],
  ...(AMP_ENTITIES[file.feed] ? { ampEntities: AMP_ENTITIES[file.feed] } : {}),
  excludable: haloPsaRecordTypes.some((item) => item.type === haloPsaFiles[file.fileName] && !item.always),
  fileName: file.fileName,
  format: 'csv' as const,
  columns: file.columns,
  ...(TICKET_FEEDS.has(file.feed) ? { filteredBySince: true, filteredByBoards: true } : {}),
}));

export const HALOPSA_OPTIONAL_FEEDS: ReadonlySet<string> = new Set(
  HALOPSA_FILES.filter((file) => 'optional' in file).map((file) => file.feed),
);
