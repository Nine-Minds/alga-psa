import { AMP_WORKSPACE_TABLES, workspaceFields, type AmpCoreDetailEntity } from './workspace';
/**
 * AMP v2 table allowlist.
 *
 * A conforming package contains only these tables. The manifest table holds
 * exactly one row; entity tables hold canonical records; auxiliary tables hold
 * namespaced identifiers, preserved custom fields, and producer diagnostics.
 */

export const AMP_ENTITY_TABLES = [
  'organizations',
  'locations',
  'contacts',
  'tickets',
  'ticket_comments',
  'assets',
  'contracts',
  'time_entries',
  'products',
  'catalog_prices',
  'vendor_products',
  'checkouts',
  'licenses',
  'stock_locations',
  'product_stock',
  ...AMP_WORKSPACE_TABLES,
] as const;

export const AMP_AUXILIARY_TABLES = [
  'external_identifiers',
  'custom_field_values',
  'package_diagnostics',
  'attachments',
  'exclusions',
  'protected_files',
] as const;

export const AMP_MANIFEST_TABLE = 'amp_manifest' as const;

export const AMP_ALLOWLISTED_TABLES = [
  AMP_MANIFEST_TABLE,
  ...AMP_ENTITY_TABLES,
  ...AMP_AUXILIARY_TABLES,
] as const;

export type AmpEntityType = (typeof AMP_ENTITY_TABLES)[number];
export type AmpAuxiliaryTable = (typeof AMP_AUXILIARY_TABLES)[number];
export type AmpTable = (typeof AMP_ALLOWLISTED_TABLES)[number];

/** Columns shared by every canonical entity table. */
export const AMP_ENTITY_IDENTITY_COLUMNS = [
  'package_record_id',
  'source_record_id',
  'external_identifier_namespace',
  'created_at',
  'updated_at',
  'extension_json',
] as const;

/** Declared references of an entity as edges. */
const declaredEdges = (table: string) => Object.entries(workspaceFields(table)).filter(([, field]) => field.kind === 'reference')
  .map(([column, field]) => ({ column, targetTable: field.target as AmpEntityType, required: Boolean(field.required), deferred: Boolean(field.deferred) }));
/** Columns 2.10 added to a core table, after the ones listed by hand. */
const coreDetails = (table: AmpCoreDetailEntity): readonly string[] => Object.keys(workspaceFields(table));

/**
 * Exact column set per allowlisted table. Validators reject packages whose
 * tables carry any other column, and treat a missing column as a schema error.
 */
export const AMP_TABLE_COLUMNS: Record<AmpTable, readonly string[]> = {
  ...Object.fromEntries(AMP_WORKSPACE_TABLES.map(table => [table, [...AMP_ENTITY_IDENTITY_COLUMNS, ...Object.keys(workspaceFields(table))]])) as unknown as Record<(typeof AMP_WORKSPACE_TABLES)[number], readonly string[]>,
  amp_manifest: [
    'format_version',
    'package_id',
    'created_at',
    'producer_name',
    'producer_version',
    'source_system',
    'source_instance_id',
    'export_started_at',
    'export_completed_at',
    'content_sha256',
    'attachments_sha256',
    'capabilities_json',
  ],
  organizations: [...AMP_ENTITY_IDENTITY_COLUMNS, 'name', 'website', 'phone', ...coreDetails('organizations')],
  locations: [
    ...AMP_ENTITY_IDENTITY_COLUMNS,
    'organization_package_record_id',
    'name',
    'address_line1',
    'address_line2',
    'city',
    'region',
    'postal_code',
    'country_code',
    'phone',
    ...coreDetails('locations'),
  ],
  contacts: [
    ...AMP_ENTITY_IDENTITY_COLUMNS,
    'organization_package_record_id',
    'location_package_record_id',
    'first_name',
    'last_name',
    'email',
    'phone',
    'title',
    ...coreDetails('contacts'),
  ],
  tickets: [
    ...AMP_ENTITY_IDENTITY_COLUMNS,
    'board_package_record_id',
    'status_package_record_id',
    'priority_package_record_id',
    'category_package_record_id',
    'assignee_package_record_id',

    'organization_package_record_id',
    'location_package_record_id',
    'requester_package_record_id',
    'title',
    'description',
    'status_name',
    'priority_name',
    'category_name',
    'closed_at',
    // Additive in 2.1: the source system's human ticket number (never Alga's
    // own `ticket_number`, which stays under model control). Carried so a tech
    // or client quoting the old number still finds the ticket.
    'source_ticket_number',
    ...coreDetails('tickets'),
  ],
  ticket_comments: [
    ...AMP_ENTITY_IDENTITY_COLUMNS,
    'ticket_package_record_id',
    'author_package_record_id',
    'body',
    'author_historical_package_record_id',
    'author_name',
    'author_organization',
    'publication_state',
    'scheduled_at',
    'published_at',
    'thread_package_record_id',
    'author_person_package_record_id',
    'parent_package_record_id',
    'is_internal',
    ...coreDetails('ticket_comments'),
  ],
  assets: [
    ...AMP_ENTITY_IDENTITY_COLUMNS,
    'organization_package_record_id',
    'location_package_record_id',
    'name',
    'asset_type_name',
    'tag',
    'warranty_ends_on',
    'assignee_package_record_id',
    'notes_document_package_record_id',
    'status',
    'assignee_external_identifier',
    'serial_number',
    'manufacturer',
    'model',
    'purchase_date',
    // Additive in 2.1: canonical physical asset tag preserved verbatim on import
    // instead of allocating a fresh sequence tag. Legacy `tag` remains accepted
    // and resolves as `asset_tag ?? tag`.
    'asset_tag',
    ...coreDetails('assets'),
  ],
  contracts: [
    ...AMP_ENTITY_IDENTITY_COLUMNS,
    'organization_package_record_id', 'name', 'description', 'status',
    'starts_on', 'ends_on', 'billing_frequency', 'currency',
  ],
  time_entries: [
    ...AMP_ENTITY_IDENTITY_COLUMNS,
    'ticket_package_record_id', 'technician_email', 'technician_external_identifier',
    'technician_name', 'starts_at', 'ends_at', 'duration_minutes', 'notes', 'billable',
  ],
  products: [
    ...AMP_ENTITY_IDENTITY_COLUMNS,
    'name',
    'sku',
    'category_name',
    'unit_of_measure',
    'price_minor',
    'price_currency',
    'cost_minor',
    'cost_currency',
    'description',
    'is_active',
  ],
  catalog_prices: [
    ...AMP_ENTITY_IDENTITY_COLUMNS,
    'product_package_record_id',
    'service_package_record_id',
    'item_kind',
    'item_ref',
    'sku',
    'name',
    'service_type_name',
    'currency',
    'rate_minor',
  ],
  vendor_products: [
    ...AMP_ENTITY_IDENTITY_COLUMNS,
    'product_package_record_id',
    'product_sku',
    'vendor_name',
    'vendor_sku',
    'unit_cost_minor',
    'cost_currency',
    'lead_time_days',
    'is_preferred',
  ],
  checkouts: [
    ...AMP_ENTITY_IDENTITY_COLUMNS,
    'item_kind',
    'item_package_record_id',
    'holder_kind',
    'holder_contact_package_record_id',
    'holder_location_package_record_id',
    'holder_asset_package_record_id',
    'holder_organization_package_record_id',
    'holder_user_email',
    'holder_external_identifier',
    'holder_name',
    'quantity',
    'checked_out_at',
    'expected_checkin_at',
    'checked_in_at',
    'checkout_note',
    'checkin_note',
    'is_open',
    // Additive: the stock location a product checkout (accessory, consumable,
    // component) draws from.
    'stock_location_package_record_id',
  ],
  licenses: [
    ...AMP_ENTITY_IDENTITY_COLUMNS,
    'organization_package_record_id',
    'name',
    'manufacturer',
    'vendor_name',
    'seats',
    'licensed_to_name',
    'licensed_to_email',
    'purchase_date',
    'purchase_cost_minor',
    'purchase_cost_currency',
    'order_number',
    'expiration_date',
    'termination_date',
    'notes',
    'reassignable',
  ],
  stock_locations: [
    ...AMP_ENTITY_IDENTITY_COLUMNS,
    'organization_package_record_id',
    'location_package_record_id',
    'name',
  ],
  product_stock: [
    ...AMP_ENTITY_IDENTITY_COLUMNS,
    'product_package_record_id',
    'stock_location_package_record_id',
    'stock_role',
    'quantity_on_hand',
  ],
  external_identifiers: [
    'package_record_id',
    'entity_type',
    'entity_package_record_id',
    'namespace',
    'value',
  ],
  custom_field_values: [
    'package_record_id',
    'entity_type',
    'entity_package_record_id',
    'field_name',
    'value_json',
  ],
  package_diagnostics: [
    'package_record_id',
    'severity',
    'code',
    'message',
    'entity_type',
    'entity_package_record_id',
  ],
  attachments: [
    'package_record_id', 'entity_type', 'entity_package_record_id', 'sha256', 'size', 'media_type', 'file_name',
  ],
  exclusions: [
    'package_record_id', 'entity_type', 'entity_package_record_id', 'reason', 'detail',
  ],
  protected_files: [
    'package_record_id', 'file_id', 'conversation_id', 'audience', 'ticket_source_record_id', 'ticket_package_record_id',
    'message_source_record_id', 'file_name', 'media_type', 'sha256', 'size',
  ],
} as const;

/**
 * Relationship columns per entity table and the entity table each one must
 * resolve into. References use `package_record_id` values, never Alga IDs.
 */
export const AMP_ENTITY_REFERENCES: Record<
  AmpEntityType,
  ReadonlyArray<{ column: string; targetTable: AmpEntityType; required: boolean; deferred?: boolean }>
> = {
  ...Object.fromEntries(AMP_WORKSPACE_TABLES.map(table => [table, declaredEdges(table)])) as Record<(typeof AMP_WORKSPACE_TABLES)[number], Array<{ column: string; targetTable: AmpEntityType; required: boolean; deferred?: boolean }>>,
  organizations: declaredEdges('organizations'),
  locations: [
    { column: 'organization_package_record_id', targetTable: 'organizations', required: true },
    ...declaredEdges('locations'),
  ],
  contacts: [
    { column: 'organization_package_record_id', targetTable: 'organizations', required: false },
    { column: 'location_package_record_id', targetTable: 'locations', required: false },
    ...declaredEdges('contacts'),
  ],
  tickets: [
    { column: 'board_package_record_id', targetTable: 'work_boards', required: false },
    { column: 'status_package_record_id', targetTable: 'work_statuses', required: false },
    { column: 'priority_package_record_id', targetTable: 'work_priorities', required: false },
    { column: 'category_package_record_id', targetTable: 'work_categories', required: false },
    { column: 'assignee_package_record_id', targetTable: 'people', required: false },
    { column: 'organization_package_record_id', targetTable: 'organizations', required: false },
    { column: 'location_package_record_id', targetTable: 'locations', required: false },
    { column: 'requester_package_record_id', targetTable: 'contacts', required: false },
    ...declaredEdges('tickets'),
  ],
  ticket_comments: [
    { column: 'author_historical_package_record_id', targetTable: 'historical_people', required: false },
    { column: 'thread_package_record_id', targetTable: 'conversation_threads', required: false },
    { column: 'author_person_package_record_id', targetTable: 'people', required: false },
    { column: 'parent_package_record_id', targetTable: 'ticket_comments', required: false },
    { column: 'ticket_package_record_id', targetTable: 'tickets', required: true },
    { column: 'author_package_record_id', targetTable: 'contacts', required: false },
    ...declaredEdges('ticket_comments'),
  ],
  assets: [
    { column: 'assignee_package_record_id', targetTable: 'contacts', required: false },
    { column: 'notes_document_package_record_id', targetTable: 'documents', required: false },
    { column: 'organization_package_record_id', targetTable: 'organizations', required: false },
    { column: 'location_package_record_id', targetTable: 'locations', required: false },
    ...declaredEdges('assets'),
  ],
  contracts: [
    { column: 'organization_package_record_id', targetTable: 'organizations', required: true },
  ],
  time_entries: [
    { column: 'ticket_package_record_id', targetTable: 'tickets', required: true },
  ],
  products: [],
  catalog_prices: [
    { column: 'product_package_record_id', targetTable: 'products', required: false },
    { column: 'service_package_record_id', targetTable: 'services', required: false },
  ],
  // product_package_record_id is optional at the reference level because a row
  // may instead carry product_sku (matched against the tenant catalog at apply
  // time); the validator enforces "one of the two".
  vendor_products: [
    { column: 'product_package_record_id', targetTable: 'products', required: false },
  ],
  // `item_package_record_id` resolves per `item_kind` (see AMP_POLYMORPHIC_REFERENCES).
  checkouts: [
    { column: 'holder_contact_package_record_id', targetTable: 'contacts', required: false },
    { column: 'holder_location_package_record_id', targetTable: 'locations', required: false },
    { column: 'holder_asset_package_record_id', targetTable: 'assets', required: false },
    { column: 'holder_organization_package_record_id', targetTable: 'organizations', required: false },
    { column: 'stock_location_package_record_id', targetTable: 'stock_locations', required: false },
  ],
  licenses: [
    { column: 'organization_package_record_id', targetTable: 'organizations', required: false },
  ],
  stock_locations: [
    { column: 'organization_package_record_id', targetTable: 'organizations', required: false },
    { column: 'location_package_record_id', targetTable: 'locations', required: false },
  ],
  product_stock: [
    { column: 'product_package_record_id', targetTable: 'products', required: true },
    { column: 'stock_location_package_record_id', targetTable: 'stock_locations', required: true },
  ],
};

/** Who may read the conversation a protected file came from. */
export const AMP_PROTECTED_FILE_AUDIENCES = ['organization_private', 'shared_it'] as const;
/** Who may read a document or a folder, from the widest to the narrowest. */
export const AMP_DOCUMENT_AUDIENCES = ['requester', 'shared_it', 'organization_private'] as const;
export type AmpDocumentAudience = (typeof AMP_DOCUMENT_AUDIENCES)[number];
/** Every `protected_files` record id starts with this, and no record of any other table may. */
export const AMP_PROTECTED_FILE_ID_PREFIX = 'protected-file:';

export const AMP_DIAGNOSTIC_SEVERITIES = ['info', 'warning'] as const;

/**
 * Reserved `extension_json` key carrying the source client/company name from a
 * single-sheet contacts import. AMP contacts have no client-name column and
 * references must resolve inside the package, so the name travels as bounded
 * data and the contacts applier resolves it against existing tenant clients.
 */
export const AMP_CONTACT_CLIENT_NAME_EXTENSION_KEY = '__contact_client_name';

/**
 * Reserved `extension_json` key set by spreadsheet producers when a money
 * column was parsed against an assumed currency (the tenant default) because
 * the row's currency cell was blank. The value is the ISO 4217 code whose
 * minor-unit exponent was used. The applier refuses to apply the amount if the
 * tenant currency at apply time differs, since the minor-unit scale could differ.
 */
export const AMP_ASSUMED_CURRENCY_EXTENSION_KEY = '__assumed_currency';

/**
 * Reserved `extension_json` keys set by the price book spreadsheet producer on a
 * `catalog_prices` record whose price could not be read. `rate_minor` is then
 * null, `__price_text` carries the original cell text and `__price_error` the
 * reason: `currency_unresolved` (no row currency and no job/tenant currency),
 * `currency_unsupported`, `negative`, `precision`, `invalid`, `overflow` or `ambiguous`.
 * The planner reports such a row as invalid instead of silently dropping it.
 */
export const AMP_PRICE_TEXT_EXTENSION_KEY = '__price_text';
export const AMP_PRICE_ERROR_EXTENSION_KEY = '__price_error';

/**
 * The same for the cost of the item on that row. The item is still created, without a cost, and the price preview names
 * the cell. `__cost_error` is a reason of an amount, never of a currency.
 */
export const AMP_COST_TEXT_EXTENSION_KEY = '__cost_text';
export const AMP_COST_ERROR_EXTENSION_KEY = '__cost_error';

/**
 * Reserved `extension_json` key holding a contract's billing frequency as the
 * source wrote it. `billing_frequency` then carries the supported cadence, or
 * null when the source cadence has no equivalent.
 */
export const AMP_BILLING_FREQUENCY_TEXT_EXTENSION_KEY = '__billing_frequency_text';

/** Business-bearing rows protected by the canonical content digest. */
export const AMP_CONTENT_TABLES = [...AMP_ENTITY_TABLES, 'attachments', 'exclusions', 'custom_field_values', 'external_identifiers', 'protected_files'] as const;

/** Polymorphic association targets are canonical records, never other association edges or an entry of the audit log. */
export const AMP_LINK_TARGETS: readonly AmpEntityType[] = AMP_ENTITY_TABLES.filter(entity => !['asset_links', 'document_links', 'tag_links', 'tag_references', 'audit_entries'].includes(entity));
/** The kinds of record a tag can be on. */
export const AMP_TAG_TARGETS: readonly AmpEntityType[] = ['organizations', 'contacts', 'tickets', 'projects', 'work_items', 'workflow_forms', 'documents', 'knowledge_articles'];
export const AMP_POLYMORPHIC_REFERENCES: Partial<Record<AmpEntityType, {
  typeColumn: string;
  idColumn: string;
  targetTables: readonly AmpEntityType[];
  /** Maps a type-column value to its entity table when the value is not the table name itself. */
  typeToTable?: Readonly<Record<string, AmpEntityType>>;
  /**
   * The record stands without its owner, which can also be applied after it. A consumer that
   * does not find the owner leaves the record out instead of refusing the package.
   */
  optional?: boolean;
}>> = {
  document_folders: { typeColumn: 'target_type', idColumn: 'target_id', targetTables: AMP_LINK_TARGETS, optional: true },
  document_links: { typeColumn: 'target_type', idColumn: 'target_id', targetTables: AMP_LINK_TARGETS },
  asset_links: { typeColumn: 'target_type', idColumn: 'target_id', targetTables: AMP_LINK_TARGETS },
  tag_links: { typeColumn: 'target_type', idColumn: 'target_id', targetTables: AMP_TAG_TARGETS },
  tag_references: { typeColumn: 'target_type', idColumn: 'target_id', targetTables: ['tag_display_rules', 'checklist_rules'] },
  checkouts: {
    typeColumn: 'item_kind',
    idColumn: 'item_package_record_id',
    // `product_stock` is never an item target; listing it makes it apply (and so put
    // stock on hand) before any product checkout draws from it.
    targetTables: ['assets', 'licenses', 'products', 'product_stock'],
    typeToTable: { asset: 'assets', license: 'licenses', product: 'products' },
  },
};
