/**
 * The HaloPSA files: one CSV per resource, with the columns the puller writes
 * and the connector reads. Both import this list, so neither can drift.
 *
 * A Halo record has 130 to 360 fields, among them portal passwords and the ids
 * of other integrations. These columns are an allowlist: anything not named
 * here is never stored.
 *
 * Names are Halo's own, from the OpenAPI file it publishes (see README.md).
 * `custom_fields` is the one exception: a JSON object of label and value.
 */
export interface HaloPsaFile {
  feed: string;
  fileName: string;
  /** Halo may refuse or lack it; the import goes on without it. */
  optional?: boolean;
  columns: readonly string[];
}

export const HALOPSA_FILES = [
  {
    feed: 'Clients', fileName: 'Clients.csv',
    columns: ['id', 'name', 'website', 'ref', 'toplevel_name', 'inactive', 'custom_fields'],
  },
  {
    feed: 'Sites', fileName: 'Sites.csv',
    columns: ['id', 'client_id', 'name', 'delivery_address_line1', 'delivery_address_line2', 'delivery_address_line3',
      'delivery_address_line4', 'delivery_address_line5', 'country_code_alpha2', 'phonenumber', 'ref', 'timezone',
      'inactive', 'custom_fields'],
  },
  {
    feed: 'Users', fileName: 'Users.csv',
    columns: ['id', 'client_id', 'site_id', 'name', 'firstname', 'surname', 'title', 'emailaddress', 'email2', 'email3',
      'phonenumber', 'mobilenumber', 'inactive', 'custom_fields'],
  },
  {
    feed: 'Agents', fileName: 'Agents.csv',
    columns: ['id', 'name', 'firstname', 'surname', 'email', 'isdisabled'],
  },
  {
    feed: 'Tickets', fileName: 'Tickets.csv',
    columns: ['id', 'client_id', 'site_id', 'user_id', 'user_name', 'summary', 'details', 'status_name', 'priority_name',
      'category_1', 'category_2', 'category_3', 'category_4', 'dateoccurred', 'last_update', 'dateclosed',
      'tickettype_name', 'team', 'agent_name', 'custom_fields'],
  },
  {
    feed: 'Actions', fileName: 'Actions.csv',
    columns: ['ticket_id', 'id', 'datetime', 'note', 'outcome', 'hiddenfromuser', 'who', 'actionby_user_id',
      'actionby_agent_id', 'who_agentid', 'timetaken', 'actisbillable', 'actionarrivaldate', 'actioncompletiondate'],
  },
  {
    feed: 'Attachments', fileName: 'Attachments.csv', optional: true,
    columns: ['ticket_id', 'id', 'filename', 'filesize'],
  },
  {
    feed: 'Assets', fileName: 'Assets.csv',
    columns: ['id', 'client_id', 'site_id', 'inventory_number', 'assettype_name', 'key_field', 'key_field_name',
      'key_field2', 'key_field2_name', 'key_field3', 'key_field3_name', 'manufacturer_name', 'status_name',
      'username', 'supplier_purchasedate', 'warranty_end', 'inactive', 'custom_fields'],
  },
  {
    feed: 'Items', fileName: 'Items.csv', optional: true,
    columns: ['id', 'name', 'description', 'assetgroup_name', 'goodsoutunit', 'manufacturer_name', 'supplier_part_code',
      'isrecurringitem', 'baseprice', 'recurringprice', 'costprice', 'recurringcost', 'sales_currency_code_name',
      'purchase_currency_code_name'],
  },
  {
    feed: 'ItemSuppliers', fileName: 'ItemSuppliers.csv', optional: true,
    columns: ['id', 'item_id', 'supplier_name', 'supplier_sku', 'cost', 'currency_name', 'is_default'],
  },
  {
    feed: 'Contracts', fileName: 'Contracts.csv', optional: true,
    columns: ['id', 'client_id', 'ref', 'refextra', 'contracttype_name', 'contract_status', 'start_date', 'end_date',
      'billing_period_string', 'billingperiod', 'periodchargeamount', 'note', 'custom_fields'],
  },
] as const satisfies readonly HaloPsaFile[];

export type HaloPsaFeedName = (typeof HALOPSA_FILES)[number]['feed'];

export const HALOPSA_REQUIRED_FILES: readonly string[] = HALOPSA_FILES
  .filter((file) => !('optional' in file)).map((file) => file.fileName);

export function haloPsaFile(feed: HaloPsaFeedName): HaloPsaFile {
  return HALOPSA_FILES.find((file) => file.feed === feed)!;
}

/**
 * What the published API documentation does not settle. The README carries the
 * same list with what the code assumes; a pulled directory from a real account
 * is what closes each one. Nothing here has been run against a HaloPSA account.
 */
export const HALOPSA_UNCONFIRMED: readonly string[] = [
  'The page size limit for anything except Tickets, and that order=id gives a stable order.',
  'Whether a ticket list row includes details, user_id, team_id, last_update and attachment_count.',
  'Whether /Tickets includes closed tickets by default, and whether domain=reqs leaves projects out.',
  'How to select tickets by update date in the request.',
  'The largest count /Actions accepts, its default, and whether record_count is the full total.',
  'Any way to read actions in bulk without a ticket id.',
  'The time zone of returned dates. Values without an offset are read as UTC.',
  'The unit of timetaken. Hours are assumed.',
  'The meaning of who_type, and how to tell an agent from a user in every case.',
  'Whether hiddenfromuser covers every kind of private note.',
  'The values of billingperiod and billing_period_string.',
  'The response shape of /Item, /Agent, /Status, /Priority, /TicketType and /Team.',
  'Whether item detail returns item_suppliers.',
  'The currency of item, supplier and contract amounts. Without one, the Alga tenant currency is assumed and recorded.',
  'Which field holds the product SKU. No SKU is mapped.',
  'How /FieldInfo ties a custom field to clients, tickets or assets, and which fields can hold secrets.',
  'Which permissions an API application needs beyond the scope "all".',
  'Whether a 429 response includes Retry-After.',
  'Whether inactive items and expired contracts can be listed. Only active items are requested.',
  'Whether site.client_id, typed as a decimal, always matches the integer client id.',
  'Whether an action id is unique across tickets. It is combined with the ticket id.',
  'What each delivery address line holds. Line 3 is read as the city, 4 as the region and 5 as the postal code.',
  'How an empty date is returned. A date before 1902 is read as empty.',
  'Which asset key field holds the serial number. It is found by the field name.',
];
