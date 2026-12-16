/**
 * The N-able MSP Manager feeds a pull downloads, and the file name each
 * is stored under.
 *
 * Files use the OData entity set names, plus the expanded ServiceItemRates
 * collection. Users resolves note authors and time entry technicians.
 */
import { mspManagerFeeds, mspManagerRecordTypes } from '@alga-psa/migration-connectors/recordTypeSelection';
import type { PullFeedDescriptor } from '../framework';

export const MSPMANAGER_DEFAULT_BASE_URL = 'https://api.mspmanager.com/odata';

/**
 * Feed GETs declare `$top` as 10, 20 or 30 in the public OpenAPI.
 * Thirty is the largest documented page; the service's own `@odata.nextLink` is
 * preferred when it supplies one.
 */
export const MSPMANAGER_PAGE_SIZE = 30;

/** Hard stop so a service that never stops paging cannot spin forever. */
export const MSPMANAGER_MAX_PAGES_PER_FEED = 200_000;

/**
 * The ticket feed's date columns. `since` selects a ticket created *or* updated
 * on or after the date: a ticket opened last year and answered yesterday is
 * part of "what happened since yesterday".
 */
export const MSPMANAGER_TICKET_DATE_COLUMNS = ['CreatedDate', 'UpdatedDate'] as const;

const feeds: PullFeedDescriptor[] = [
  // Organisations, locations, contacts and assets are always pulled complete
  // (FR9): they are small, and a ticket must not arrive without its client or
  // its requester.
  { feed: 'Customers', fileName: 'Customers.json', format: 'odata-json' },
  { feed: 'Locations', fileName: 'Locations.json', format: 'odata-json' },
  { feed: 'Contacts', fileName: 'Contacts.json', format: 'odata-json' },
  { feed: 'AssetsView', fileName: 'AssetsView.json', format: 'odata-json' },
  { feed: 'TicketsView', fileName: 'TicketsView.json', format: 'odata-json', filteredBySince: true },
  // The comment feeds follow the selected tickets, never their own dates
  // (FR11): a comment whose ticket was not pulled would reference a row that is
  // not in the files and the validator would refuse the package.
  { feed: 'TicketsNotes', fileName: 'TicketsNotes.json', format: 'odata-json', filteredBySince: true },
  { feed: 'TicketsResponses', fileName: 'TicketsResponses.json', format: 'odata-json', filteredBySince: true },
  { feed: 'Users', ampEntities: [], fileName: 'Users.json', format: 'odata-json' },
  { feed: 'ServiceItems', fileName: 'ServiceItems.json', format: 'odata-json' },
  { feed: 'ServiceItemRates', ampEntities: ['catalog_prices'], fileName: 'ServiceItemRates.json', format: 'odata-json' },
  { feed: 'TicketTimeEntriesView', fileName: 'TicketTimeEntriesView.json', format: 'odata-json', filteredBySince: true },
  { feed: 'TicketsAttachments', ampEntities: [], fileName: 'TicketsAttachments.json', format: 'odata-json', filteredBySince: true },
];

export const MSPMANAGER_PULL_FEEDS: readonly PullFeedDescriptor[] = feeds.map(feed => ({
  ...feed,
  recordType: mspManagerFeeds[feed.feed],
  excludable: mspManagerRecordTypes.some(item => item.type === mspManagerFeeds[feed.feed] && !item.always),
}));

/** The ticket id column of each feed that references a ticket. */
export const MSPMANAGER_TICKET_REFERENCE = 'TicketId';
