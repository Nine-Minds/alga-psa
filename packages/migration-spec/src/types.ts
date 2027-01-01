import type { AMP_CORE_DETAIL_FIELDS, AmpCoreDetailEntity, AmpWorkspaceEntity } from './workspace';
import type { AmpEntityType } from './tables';

/** The single row of `amp_manifest`. */
export interface AmpManifest {
  format_version: string;
  package_id: string;
  created_at: string;
  producer_name: string;
  producer_version: string;
  source_system: string;
  source_instance_id?: string | null;
  export_started_at?: string | null;
  export_completed_at?: string | null;
  content_sha256: string;
  attachments_sha256?: string | null;
  capabilities_json?: string | null;
}

/** Columns every canonical entity record carries. */
export interface AmpEntityRecordBase {
  package_record_id: string;
  source_record_id: string;
  external_identifier_namespace: string;
  created_at?: string | null;
  updated_at?: string | null;
  extension_json?: string | null;
}

/** The fields 2.10 added to a core record, typed as they travel. */
type AmpCoreDetails<Entity extends AmpCoreDetailEntity> = {
  [Column in keyof (typeof AMP_CORE_DETAIL_FIELDS)[Entity]]?:
    ((typeof AMP_CORE_DETAIL_FIELDS)[Entity][Column] extends { kind: 'flag' | 'integer' | 'number' | 'money' } ? number : string) | null;
};

export interface AmpOrganizationRecord extends AmpEntityRecordBase, AmpCoreDetails<'organizations'> {
  name: string;
  website?: string | null;
  phone?: string | null;
}

export interface AmpLocationRecord extends AmpEntityRecordBase, AmpCoreDetails<'locations'> {
  organization_package_record_id: string;
  name: string;
  address_line1?: string | null;
  address_line2?: string | null;
  city?: string | null;
  region?: string | null;
  postal_code?: string | null;
  country_code?: string | null;
  phone?: string | null;
}

export interface AmpContactRecord extends AmpEntityRecordBase, AmpCoreDetails<'contacts'> {
  organization_package_record_id?: string | null;
  location_package_record_id?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  email?: string | null;
  phone?: string | null;
  title?: string | null;
}

export interface AmpTicketRecord extends AmpEntityRecordBase, AmpCoreDetails<'tickets'> {
  board_package_record_id?: string | null;
  status_package_record_id?: string | null;
  priority_package_record_id?: string | null;
  category_package_record_id?: string | null;
  assignee_package_record_id?: string | null;

  organization_package_record_id?: string | null;
  location_package_record_id?: string | null;
  requester_package_record_id?: string | null;
  title: string;
  description?: string | null;
  status_name?: string | null;
  priority_name?: string | null;
  category_name?: string | null;
  closed_at?: string | null;
  /**
   * The source system's human ticket number (its "#1234"), not its record id.
   * Additive in AMP 2.1. Alga's own `ticket_number` is never written from this;
   * the applier records it as an `origin` external link so the old number is
   * visible on the ticket and findable by search.
   */
  source_ticket_number?: string | null;
}

export interface AmpTicketCommentRecord extends AmpEntityRecordBase, AmpCoreDetails<'ticket_comments'> {
  ticket_package_record_id: string;
  author_package_record_id?: string | null;
  body: string;
  author_historical_package_record_id?: string | null;
  author_name?: string | null;
  author_organization?: string | null;
  publication_state?: string | null;
  scheduled_at?: string | null;
  published_at?: string | null;
  thread_package_record_id?: string | null;
  author_person_package_record_id?: string | null;
  parent_package_record_id?: string | null;
  is_internal?: number | null;
}

export interface AmpAssetRecord extends AmpEntityRecordBase, AmpCoreDetails<'assets'> {
  tag?: string | null;
  /** Physical asset tag preserved verbatim on import (FR-K K6); supersedes legacy `tag`. */
  asset_tag?: string | null;
  warranty_ends_on?: string | null;
  assignee_package_record_id?: string | null;
  notes_document_package_record_id?: string | null;
  organization_package_record_id?: string | null;
  location_package_record_id?: string | null;
  name: string;
  asset_type_name?: string | null;
  serial_number?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  /** Source lifecycle state; mapped to an asset_statuses slug on apply (FR-B2). */
  status?: string | null;
  /** External identifier of the person the asset is assigned to (FR-C3). */
  assignee_external_identifier?: string | null;
  purchase_date?: string | null;
}

/** Source rates and limits travel in extension_json. Contracts always import as drafts. */
export interface AmpContractRecord extends AmpEntityRecordBase {
  organization_package_record_id: string;
  name: string;
  description?: string | null;
  status?: string | null;
  starts_on?: string | null;
  ends_on?: string | null;
  billing_frequency?: string | null;
  currency?: string | null;
}

export interface AmpTimeEntryRecord extends AmpEntityRecordBase {
  ticket_package_record_id: string;
  technician_email?: string | null;
  technician_external_identifier?: string | null;
  technician_name?: string | null;
  starts_at: string;
  ends_at?: string | null;
  duration_minutes?: number | null;
  notes?: string | null;
  /** Historical source data only. Imported MSP work uses commercial mode with zero billable minutes. */
  billable?: number | null;
}

/** Money is integer minor units + ISO 4217 code; a null currency means "tenant currency at apply time". */
export interface AmpProductRecord extends AmpEntityRecordBase {
  name: string;
  sku?: string | null;
  category_name?: string | null;
  unit_of_measure?: string | null;
  price_minor?: number | null;
  price_currency?: string | null;
  cost_minor?: number | null;
  cost_currency?: string | null;
  description?: string | null;
  is_active?: number | null;
}

export interface AmpServiceRecord extends AmpEntityRecordBase {
  name: string;
  description?: string | null;
  unit?: string | null;
  type_package_record_id?: string | null;
  active?: number | null;
  sku?: string | null;
  service_type_name?: string | null;
  category_name?: string | null;
  unit_of_measure?: string | null;
  is_active?: number | null;
}

/** One price for one (item, currency); the item is a package reference, an Alga item ref, a SKU or a name. */
export interface AmpCatalogPriceRecord extends AmpEntityRecordBase {
  product_package_record_id?: string | null;
  service_package_record_id?: string | null;
  item_kind?: 'product' | 'service' | null;
  item_ref?: string | null;
  sku?: string | null;
  name?: string | null;
  service_type_name?: string | null;
  currency?: string | null;
  rate_minor?: number | null;
}

export interface AmpVendorProductRecord extends AmpEntityRecordBase {
  product_package_record_id?: string | null;
  product_sku?: string | null;
  vendor_name: string;
  vendor_sku?: string | null;
  unit_cost_minor?: number | null;
  cost_currency?: string | null;
  lead_time_days?: number | null;
  is_preferred?: number | null;
}

export const AMP_CHECKOUT_ITEM_KINDS = ['asset', 'license', 'product'] as const;
export type AmpCheckoutItemKind = (typeof AMP_CHECKOUT_ITEM_KINDS)[number];

export const AMP_CHECKOUT_HOLDER_KINDS = ['contact', 'user', 'location', 'asset', 'client'] as const;
export type AmpCheckoutHolderKind = (typeof AMP_CHECKOUT_HOLDER_KINDS)[number];

export interface AmpCheckoutRecord extends AmpEntityRecordBase {
  item_kind: AmpCheckoutItemKind;
  item_package_record_id: string;
  holder_kind: AmpCheckoutHolderKind;
  holder_contact_package_record_id?: string | null;
  holder_location_package_record_id?: string | null;
  holder_asset_package_record_id?: string | null;
  holder_organization_package_record_id?: string | null;
  holder_user_email?: string | null;
  holder_external_identifier?: string | null;
  holder_name?: string | null;
  quantity?: number | null;
  checked_out_at: string;
  expected_checkin_at?: string | null;
  checked_in_at?: string | null;
  checkout_note?: string | null;
  checkin_note?: string | null;
  is_open?: number | null;
  /** Source stock location of a `product` checkout (accessory, consumable, component). */
  stock_location_package_record_id?: string | null;
}

/**
 * A software license with its seat count. Product keys are never carried: a
 * package is plain data, so keys stay in the source system (or are re-entered
 * through the protected license key field after import).
 */
export interface AmpLicenseRecord extends AmpEntityRecordBase {
  organization_package_record_id?: string | null;
  name: string;
  manufacturer?: string | null;
  vendor_name?: string | null;
  seats?: number | null;
  licensed_to_name?: string | null;
  licensed_to_email?: string | null;
  purchase_date?: string | null;
  purchase_cost_minor?: number | null;
  purchase_cost_currency?: string | null;
  order_number?: string | null;
  expiration_date?: string | null;
  termination_date?: string | null;
  notes?: string | null;
  reassignable?: number | null;
}

/**
 * A stock location. With an organization it is a client-owned stock location
 * (a client site); without one it is an MSP-owned warehouse.
 */
export interface AmpStockLocationRecord extends AmpEntityRecordBase {
  organization_package_record_id?: string | null;
  location_package_record_id?: string | null;
  name: string;
}

export const AMP_STOCK_ROLES = ['accessory', 'consumable', 'component'] as const;
export type AmpStockRole = (typeof AMP_STOCK_ROLES)[number];

/** Opening on-hand stock of one product at one stock location, with the product's checkout role. */
export interface AmpProductStockRecord extends AmpEntityRecordBase {
  product_package_record_id: string;
  stock_location_package_record_id: string;
  stock_role: AmpStockRole;
  quantity_on_hand: number;
}

export interface AmpExternalIdentifierRecord {
  package_record_id: string;
  entity_type: AmpEntityType;
  entity_package_record_id: string;
  namespace: string;
  value: string;
}

export interface AmpCustomFieldValueRecord {
  package_record_id: string;
  entity_type: AmpEntityType;
  entity_package_record_id: string;
  field_name: string;
  value_json: string;
}

export interface AmpPackageDiagnosticRecord {
  package_record_id: string;
  severity: 'info' | 'warning';
  code: string;
  message: string;
  entity_type?: AmpEntityType | null;
  entity_package_record_id?: string | null;
}

/** Binary content is stored at attachments/<first-two-hex>/<sha256> in the ZIP. */
export interface AmpAttachmentRecord {
  package_record_id: string;
  entity_type: string;
  entity_package_record_id: string;
  sha256: string;
  size: number;
  media_type?: string | null;
  file_name?: string | null;
}

/**
 * A published file of a named conversation. Its bytes are stored like an attachment's, but it has no
 * owning entity: the package carries neither the conversation nor its message. An importer must not
 * make it readable by anyone unless it can prove that conversation's audience at the destination.
 */
export interface AmpProtectedFileRecord {
  /** `protected-file:<file id>`. */
  package_record_id: string;
  file_id: string;
  conversation_id: string;
  audience: 'organization_private' | 'shared_it';
  ticket_source_record_id: string;
  ticket_package_record_id?: string | null;
  message_source_record_id?: string | null;
  file_name: string;
  media_type: string;
  sha256: string;
  size: number;
}

/** The canonical exclusion reason codes; the JSON schema enum and the reference docs must list exactly these. */
export const AMP_EXCLUSION_REASONS = ['msp_private', 'commercial', 'secret', 'deferred', 'attachment_unreadable'] as const;
export type AmpExclusionReason = (typeof AMP_EXCLUSION_REASONS)[number];

/** Exclusions explain material deliberately or necessarily omitted from an export. */
export interface AmpExclusionRecord {
  package_record_id: string;
  entity_type?: string | null;
  entity_package_record_id?: string | null;
  reason: AmpExclusionReason;
  detail: string;
}

export type AmpEntityRecordMap = Record<AmpWorkspaceEntity, AmpEntityRecordBase & Record<string, unknown>> & {
  organizations: AmpOrganizationRecord;
  locations: AmpLocationRecord;
  contacts: AmpContactRecord;
  tickets: AmpTicketRecord;
  ticket_comments: AmpTicketCommentRecord;
  assets: AmpAssetRecord;
  contracts: AmpContractRecord;
  time_entries: AmpTimeEntryRecord;
  products: AmpProductRecord;
  services: AmpServiceRecord;
  catalog_prices: AmpCatalogPriceRecord;
  vendor_products: AmpVendorProductRecord;
  checkouts: AmpCheckoutRecord;
  licenses: AmpLicenseRecord;
  stock_locations: AmpStockLocationRecord;
  product_stock: AmpProductStockRecord;
}

export type AmpEntityRecord = AmpEntityRecordMap[AmpEntityType];

/** Generic compatibility shape for readers and connectors; new domain code
 * should use the table-specific records above. */
export type AmpRecord = AmpEntityRecordBase & Record<string, unknown>;

/** All entity rows of a package, keyed by entity table. */
export type AmpEntityRows = {
  [K in AmpEntityType]?: ReadonlyArray<AmpEntityRecordMap[K]>;
};

/** Auxiliary rows of a package. */
export interface AmpAuxiliaryRows {
  external_identifiers?: ReadonlyArray<AmpExternalIdentifierRecord>;
  custom_field_values?: ReadonlyArray<AmpCustomFieldValueRecord>;
  package_diagnostics?: ReadonlyArray<AmpPackageDiagnosticRecord>;
  attachments?: ReadonlyArray<AmpAttachmentRecord>;
  exclusions?: ReadonlyArray<AmpExclusionRecord>;
  protected_files?: ReadonlyArray<AmpProtectedFileRecord>;
}

export type AmpPackageRows = AmpEntityRows & AmpAuxiliaryRows;
