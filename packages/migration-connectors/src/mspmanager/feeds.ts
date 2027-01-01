import type { AmpEntityType } from '@alga-psa/migration-spec';

/**
 * The N-able MSP Manager OData v4 feeds this connector reads, and how each
 * one's columns become AMP columns.
 *
 * Shapes come from the public schema documents, no account required:
 *   https://api.mspmanager.com/odata/$metadata
 *   https://api.mspmanager.com/odata/swagger/v1/swagger.json
 * Ids are GUIDs, so a reference column carries the target's own id and the
 * conversion engine resolves it against the exported rows directly.
 */

export interface MspManagerFeed {
  /** OData entity set name, also the dump file's base name (lowercased). */
  feed: string;
  optional?: boolean;
  entityType: AmpEntityType;
  /** Source column -> canonical AMP column for `entityType`. */
  mapping: Record<string, string>;
  /**
   * Columns the engine must not preserve as custom field values: ids, join
   * keys and display duplicates that would only add noise to every row.
   */
  dropColumns?: readonly string[];
}

/** Feeds that only resolve other feeds' authors; they produce no AMP rows. */
export const MSPMANAGER_LOOKUP_FEEDS = ['Users'] as const;

export const MSPMANAGER_FEEDS: readonly MspManagerFeed[] = [
  {
    feed: 'Customers',
    entityType: 'organizations',
    mapping: {
      CustomerId: 'source_record_id',
      CustomerName: 'name',
      PhoneMain: 'phone',
      StartDate: 'created_at',
    },
  },
  {
    feed: 'Locations',
    entityType: 'locations',
    mapping: {
      LocationId: 'source_record_id',
      CustomerId: 'organization_package_record_id',
      LocationName: 'name',
      Address1: 'address_line1',
      Address2: 'address_line2',
      City: 'city',
      State: 'region',
      Zip: 'postal_code',
      Country: 'country_code',
      PhoneMain: 'phone',
    },
  },
  {
    feed: 'Contacts',
    entityType: 'contacts',
    mapping: {
      ContactId: 'source_record_id',
      CustomerId: 'organization_package_record_id',
      LocationId: 'location_package_record_id',
      FirstName: 'first_name',
      LastName: 'last_name',
      EmailAddress: 'email',
      Title: 'title',
      PhoneMain: 'phone',
    },
    // PhoneMobile is preserved as a custom field value: AMP contacts carry one
    // phone, and dropping the mobile silently would lose a real number.
  },
  {
    feed: 'AssetsView',
    entityType: 'assets',
    mapping: {
      AssetId: 'source_record_id',
      CustomerId: 'organization_package_record_id',
      LocationId: 'location_package_record_id',
      AssetName: 'name',
      AssetClassName: 'asset_type_name',
      SerialNumber: 'serial_number',
      Manufacturer: 'manufacturer',
      ModelNumber: 'model',
      PurchaseDate: 'purchase_date',
      WarrantyExpiryDate: 'warranty_ends_on',
    },
    // IP/MAC/OS/CPU/RAM and the rest of the inventory columns stay unmapped on
    // purpose: the engine preserves them as custom field values, which the
    // operator maps onto asset-type fields during configuration.
    dropColumns: ['AssetClassId', 'CustomerName', 'LocationName'],
  },
  {
    feed: 'TicketsView',
    entityType: 'tickets',
    // The view, not the plain `Tickets` entity: only the view carries CustomerId.
    mapping: {
      TicketId: 'source_record_id',
      CustomerId: 'organization_package_record_id',
      LocationId: 'location_package_record_id',
      ContactId: 'requester_package_record_id',
      TicketTitle: 'title',
      TicketDescription: 'description',
      TicketPriorityName: 'priority_name',
      TicketNumber: 'source_ticket_number',
      CreatedDate: 'created_at',
      UpdatedDate: 'updated_at',
      CompletedDate: 'closed_at',
    },
    dropColumns: [
      'CustomerName',
      'LocationName',
      'ContactName',
      'TicketStatusId',
      'TicketPriorityId',
      'TicketIssueTypeId',
      'TicketSubIssueTypeId',
    ],
  },
  {
    feed: 'TicketsNotes',
    entityType: 'ticket_comments',
    mapping: {
      TicketNoteId: 'source_record_id',
      TicketId: 'ticket_package_record_id',
      Description: 'body',
      IsPrivate: 'is_internal',
      CreatedDate: 'created_at',
    },
    dropColumns: ['UserId', 'FromAddress', 'FromDisplay'],
  },
  {
    feed: 'TicketsResponses',
    entityType: 'ticket_comments',
    // A response is what the customer saw, so it is never internal.
    mapping: {
      TicketResponseId: 'source_record_id',
      TicketId: 'ticket_package_record_id',
      Description: 'body',
      CreatedDate: 'created_at',
    },
    dropColumns: ['UserId', 'FromAddress', 'FromDisplay'],
  },
  {
    feed: 'ServiceItems', optional: true, entityType: 'contracts',
    mapping: {
      ServiceItemId: 'source_record_id', CustomerId: 'organization_package_record_id',
      ServiceItemName: 'name', InvoiceDescription: 'description', StartDate: 'starts_on', EndDate: 'ends_on',
      RenewalPeriodName: 'billing_frequency', Currency: 'currency',
    },
    dropColumns: ['IsActive', 'ServiceItemRates'],
  },
  {
    feed: 'ServiceItemRates', optional: true, entityType: 'catalog_prices',
    mapping: { ServiceItemRateId: 'source_record_id', RateName: 'name', Rate: 'rate_minor', Currency: 'currency' },
  },
  {
    feed: 'TicketTimeEntriesView', optional: true, entityType: 'time_entries',
    mapping: {
      TicketTimeEntryId: 'source_record_id', TicketId: 'ticket_package_record_id',
      UserId: 'technician_external_identifier', StartTime: 'starts_at', EndTime: 'ends_at',
      Description: 'notes', IsBilled: 'billable',
    },
    dropColumns: ['TimeActualHrs', 'TimeActual', 'UserEmailAddress', 'UserFirstName', 'UserLastName'],
  },
];

/**
 * Where each AMP entity's records come from, for the connector descriptor.
 * Two feeds land in `ticket_comments`, so the labels are joined.
 */
export function mspManagerEntityCoverage(): Partial<Record<AmpEntityType, string>> {
  const coverage: Partial<Record<AmpEntityType, string>> = {};
  for (const feed of MSPMANAGER_FEEDS) {
    const label = `${feed.feed} (OData feed)`;
    coverage[feed.entityType] = coverage[feed.entityType]
      ? `${coverage[feed.entityType]} + ${label}`
      : label;
  }
  return coverage;
}
