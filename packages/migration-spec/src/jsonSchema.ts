import { AMP_WORKSPACE_TABLES, workspaceFields } from './workspace';
import { ampContentFields } from './content';
import {
  AMP_ENTITY_TABLES,
  AMP_AUXILIARY_TABLES,
  AMP_PROTECTED_FILE_AUDIENCES,
  AMP_TABLE_COLUMNS,
  AMP_ENTITY_IDENTITY_COLUMNS,
  AMP_DIAGNOSTIC_SEVERITIES,
  type AmpEntityType,
} from './tables';
import { AMP_LIMITS } from './limits';
import { AMP_CHECKOUT_HOLDER_KINDS, AMP_CHECKOUT_ITEM_KINDS, AMP_EXCLUSION_REASONS, AMP_STOCK_ROLES } from './types';

/**
 * JSON Schema (draft 2020-12) for value/semantic validation of package rows.
 * These schemas describe individual rows after SQLite extraction; structural
 * concerns (allowlisted tables, forbidden objects, row counts) are enforced
 * separately by the package validator.
 */

const OPAQUE_ID = {
  type: 'string',
  minLength: 1,
  maxLength: AMP_LIMITS.opaqueIdBytes,
} as const;

const RFC3339_UTC = {
  type: ['string', 'null'],
  pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$',
} as const;

const DATE_ONLY = {
  type: ['string', 'null'],
  pattern: '^\\d{4}-\\d{2}-\\d{2}$',
} as const;

const BOUNDED_TEXT = {
  type: ['string', 'null'],
  maxLength: AMP_LIMITS.textBytes,
} as const;

const REQUIRED_TEXT = {
  type: 'string',
  minLength: 1,
  maxLength: AMP_LIMITS.textBytes,
} as const;

const EXTENSION_JSON = {
  type: ['string', 'null'],
  maxLength: AMP_LIMITS.extensionJsonBytes,
} as const;

/** Tenant content: an editor document, a workflow graph, a long body. */
const CONTENT_JSON = {
  type: ['string', 'null'],
  maxLength: AMP_LIMITS.contentBytes,
} as const;

const NULLABLE_OPAQUE_ID = {
  type: ['string', 'null'],
  minLength: 1,
  maxLength: AMP_LIMITS.opaqueIdBytes,
} as const;

const FLAG = { type: ['integer', 'null'], enum: [0, 1, null] } as const;

/** Non-negative integer minor units, bounded to JS safe-integer range. */
const MINOR_UNITS = {
  type: ['integer', 'null'],
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
} as const;

const CURRENCY_CODE = { type: ['string', 'null'], pattern: '^[A-Z]{3}$' } as const;

const ENTITY_BASE_PROPERTIES = {
  package_record_id: OPAQUE_ID,
  source_record_id: OPAQUE_ID,
  external_identifier_namespace: OPAQUE_ID,
  created_at: RFC3339_UTC,
  updated_at: RFC3339_UTC,
  extension_json: EXTENSION_JSON,
} as const;

/** Row properties of the fields an entity declares in the workspace catalog. */
const declaredProperties = (table: string): Record<string, unknown> => Object.fromEntries(Object.entries(workspaceFields(table)).map(([column, field]) => {
    // `money` is signed: a credit or a discount line is a negative amount in minor units.
    const types: Record<string, unknown> = { text: BOUNDED_TEXT, json: CONTENT_JSON, timestamp: RFC3339_UTC, date: DATE_ONLY, reference: NULLABLE_OPAQUE_ID, flag: FLAG, integer: { type: ['integer', 'null'] }, number: { type: ['number', 'null'] }, money: { type: ['integer', 'null'] }, currency: CURRENCY_CODE };
    const requiredType = field.kind === 'reference' || field.kind === 'text' || field.kind === 'currency' ? 'string'
      : field.kind === 'integer' || field.kind === 'money' ? 'integer'
      : field.kind === 'number' ? 'number' : 'string';
    const required: Record<string, unknown> = { ...(types[field.kind] as object), type: requiredType };
    if (requiredType === 'string') required.minLength = 1;
    return [column, field.required ? required : types[field.kind]];
  }));

const ENTITY_EXTRA_PROPERTIES: Record<AmpEntityType, Record<string, unknown>> = {
  ...Object.fromEntries(AMP_WORKSPACE_TABLES.map(table => [table, declaredProperties(table)])) as Record<(typeof AMP_WORKSPACE_TABLES)[number], Record<string, unknown>>,
  organizations: {
    name: REQUIRED_TEXT,
    website: BOUNDED_TEXT,
    phone: BOUNDED_TEXT,
    ...declaredProperties('organizations'),
  },
  locations: {
    organization_package_record_id: OPAQUE_ID,
    name: REQUIRED_TEXT,
    address_line1: BOUNDED_TEXT,
    address_line2: BOUNDED_TEXT,
    city: BOUNDED_TEXT,
    region: BOUNDED_TEXT,
    postal_code: BOUNDED_TEXT,
    country_code: { type: ['string', 'null'], pattern: '^[A-Z]{2}$' },
    phone: BOUNDED_TEXT,
    ...declaredProperties('locations'),
  },
  contacts: {
    organization_package_record_id: NULLABLE_OPAQUE_ID,
    location_package_record_id: NULLABLE_OPAQUE_ID,
    first_name: BOUNDED_TEXT,
    last_name: BOUNDED_TEXT,
    email: BOUNDED_TEXT,
    phone: BOUNDED_TEXT,
    title: BOUNDED_TEXT,
    ...declaredProperties('contacts'),
  },
  tickets: {
    board_package_record_id: NULLABLE_OPAQUE_ID,
    status_package_record_id: NULLABLE_OPAQUE_ID,
    priority_package_record_id: NULLABLE_OPAQUE_ID,
    category_package_record_id: NULLABLE_OPAQUE_ID,
    assignee_package_record_id: NULLABLE_OPAQUE_ID,
    organization_package_record_id: NULLABLE_OPAQUE_ID,
    location_package_record_id: NULLABLE_OPAQUE_ID,
    requester_package_record_id: NULLABLE_OPAQUE_ID,
    title: REQUIRED_TEXT,
    description: BOUNDED_TEXT,
    status_name: BOUNDED_TEXT,
    priority_name: BOUNDED_TEXT,
    category_name: BOUNDED_TEXT,
    closed_at: RFC3339_UTC,
    source_ticket_number: BOUNDED_TEXT,
    ...declaredProperties('tickets'),
  },
  ticket_comments: {
    ticket_package_record_id: OPAQUE_ID,
    author_package_record_id: NULLABLE_OPAQUE_ID,
    body: REQUIRED_TEXT,
    author_historical_package_record_id: NULLABLE_OPAQUE_ID,
    author_name: BOUNDED_TEXT,
    author_organization: BOUNDED_TEXT,
    publication_state: { type: ['string', 'null'], enum: ['draft', 'scheduled', 'published', 'cancelled', null] },
    scheduled_at: RFC3339_UTC,
    published_at: RFC3339_UTC,
    thread_package_record_id: NULLABLE_OPAQUE_ID,
    author_person_package_record_id: NULLABLE_OPAQUE_ID,
    parent_package_record_id: NULLABLE_OPAQUE_ID,
    is_internal: { type: ['integer', 'null'], enum: [0, 1, null] },
    ...declaredProperties('ticket_comments'),
  },
  assets: {
    organization_package_record_id: NULLABLE_OPAQUE_ID,
    location_package_record_id: NULLABLE_OPAQUE_ID,
    name: REQUIRED_TEXT,
    asset_type_name: BOUNDED_TEXT,
    tag: BOUNDED_TEXT,
    asset_tag: BOUNDED_TEXT,
    warranty_ends_on: DATE_ONLY,
    assignee_package_record_id: NULLABLE_OPAQUE_ID,
    notes_document_package_record_id: NULLABLE_OPAQUE_ID,
    status: BOUNDED_TEXT,
    assignee_external_identifier: BOUNDED_TEXT,
    serial_number: BOUNDED_TEXT,
    manufacturer: BOUNDED_TEXT,
    model: BOUNDED_TEXT,
    purchase_date: DATE_ONLY,
    ...declaredProperties('assets'),
  },
  contracts: {
    organization_package_record_id: OPAQUE_ID,
    name: REQUIRED_TEXT,
    description: BOUNDED_TEXT,
    status: BOUNDED_TEXT,
    starts_on: DATE_ONLY,
    ends_on: DATE_ONLY,
    billing_frequency: BOUNDED_TEXT,
    currency: CURRENCY_CODE,
  },
  time_entries: {
    ticket_package_record_id: OPAQUE_ID,
    technician_email: BOUNDED_TEXT,
    technician_external_identifier: BOUNDED_TEXT,
    technician_name: BOUNDED_TEXT,
    starts_at: { ...RFC3339_UTC, type: 'string' },
    ends_at: RFC3339_UTC,
    duration_minutes: { type: ['integer', 'null'], minimum: 0, maximum: 2147483647 },
    notes: BOUNDED_TEXT,
    billable: FLAG,
  },
  products: {
    name: REQUIRED_TEXT,
    sku: BOUNDED_TEXT,
    category_name: BOUNDED_TEXT,
    unit_of_measure: BOUNDED_TEXT,
    price_minor: MINOR_UNITS,
    price_currency: CURRENCY_CODE,
    cost_minor: MINOR_UNITS,
    cost_currency: CURRENCY_CODE,
    description: BOUNDED_TEXT,
    is_active: FLAG,
  },
  catalog_prices: {
    product_package_record_id: NULLABLE_OPAQUE_ID,
    service_package_record_id: NULLABLE_OPAQUE_ID,
    item_kind: { type: ['string', 'null'], enum: ['product', 'service', null] },
    item_ref: BOUNDED_TEXT,
    sku: BOUNDED_TEXT,
    name: BOUNDED_TEXT,
    service_type_name: BOUNDED_TEXT,
    currency: CURRENCY_CODE,
    rate_minor: MINOR_UNITS,
  },
  vendor_products: {
    product_package_record_id: NULLABLE_OPAQUE_ID,
    product_sku: BOUNDED_TEXT,
    vendor_name: REQUIRED_TEXT,
    vendor_sku: BOUNDED_TEXT,
    unit_cost_minor: MINOR_UNITS,
    cost_currency: CURRENCY_CODE,
    lead_time_days: { type: ['integer', 'null'], minimum: 0, maximum: 3650 },
    is_preferred: FLAG,
  },
  checkouts: {
    item_kind: { type: 'string', enum: [...AMP_CHECKOUT_ITEM_KINDS] },
    item_package_record_id: OPAQUE_ID,
    holder_kind: { type: 'string', enum: [...AMP_CHECKOUT_HOLDER_KINDS] },
    holder_contact_package_record_id: NULLABLE_OPAQUE_ID,
    holder_location_package_record_id: NULLABLE_OPAQUE_ID,
    holder_asset_package_record_id: NULLABLE_OPAQUE_ID,
    holder_organization_package_record_id: NULLABLE_OPAQUE_ID,
    holder_user_email: BOUNDED_TEXT,
    holder_external_identifier: BOUNDED_TEXT,
    holder_name: BOUNDED_TEXT,
    quantity: { type: ['integer', 'null'], minimum: 1, maximum: 1_000_000 },
    checked_out_at: { type: 'string', pattern: RFC3339_UTC.pattern },
    expected_checkin_at: RFC3339_UTC,
    checked_in_at: RFC3339_UTC,
    checkout_note: BOUNDED_TEXT,
    checkin_note: BOUNDED_TEXT,
    is_open: FLAG,
    stock_location_package_record_id: NULLABLE_OPAQUE_ID,
  },
  licenses: {
    organization_package_record_id: NULLABLE_OPAQUE_ID,
    name: REQUIRED_TEXT,
    manufacturer: BOUNDED_TEXT,
    vendor_name: BOUNDED_TEXT,
    seats: { type: ['integer', 'null'], minimum: 1, maximum: 1_000_000 },
    licensed_to_name: BOUNDED_TEXT,
    licensed_to_email: BOUNDED_TEXT,
    purchase_date: DATE_ONLY,
    purchase_cost_minor: MINOR_UNITS,
    purchase_cost_currency: CURRENCY_CODE,
    order_number: BOUNDED_TEXT,
    expiration_date: DATE_ONLY,
    termination_date: DATE_ONLY,
    notes: BOUNDED_TEXT,
    reassignable: FLAG,
  },
  stock_locations: {
    organization_package_record_id: NULLABLE_OPAQUE_ID,
    location_package_record_id: NULLABLE_OPAQUE_ID,
    name: REQUIRED_TEXT,
  },
  product_stock: {
    product_package_record_id: OPAQUE_ID,
    stock_location_package_record_id: OPAQUE_ID,
    stock_role: { type: 'string', enum: [...AMP_STOCK_ROLES] },
    quantity_on_hand: { type: 'integer', minimum: 0, maximum: 1_000_000_000 },
  },
};

function requiredColumns(table: AmpEntityType): string[] {
  const extras = ENTITY_EXTRA_PROPERTIES[table];
  const requiredExtras = Object.entries(extras)
    .filter(([, schema]) => (schema as { type?: unknown }).type === 'string')
    .map(([column]) => column);
  return ['package_record_id', 'source_record_id', 'external_identifier_namespace', ...requiredExtras];
}

function entityRowSchema(table: AmpEntityType): Record<string, unknown> {
  const properties: Record<string, unknown> = { ...ENTITY_BASE_PROPERTIES, ...ENTITY_EXTRA_PROPERTIES[table] };
  // Authored content answers to the content limit, not the plain-text one: a
  // knowledge article or a long comment is not an ordinary short field.
  for (const column of ampContentFields(table)) {
    const schema = properties[column] as { maxLength?: number } | undefined;
    if (schema && typeof schema.maxLength === 'number') properties[column] = { ...schema, maxLength: AMP_LIMITS.contentBytes };
  }
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: `https://spec.algapsa.com/amp/v2/${table}.json`,
    type: 'object',
    properties,
    required: requiredColumns(table),
    additionalProperties: false,
  };
}

/** Row schema per canonical entity table. */
export const AMP_ENTITY_ROW_SCHEMAS: Record<AmpEntityType, Record<string, unknown>> =
  Object.fromEntries(AMP_ENTITY_TABLES.map((table) => [table, entityRowSchema(table)])) as Record<
    AmpEntityType,
    Record<string, unknown>
  >;

/** Row schema for the manifest table. */
export const AMP_MANIFEST_SCHEMA: Record<string, unknown> = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://spec.algapsa.com/amp/v2/amp_manifest.json',
  type: 'object',
  properties: {
    format_version: { type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+$' },
    package_id: OPAQUE_ID,
    created_at: { type: 'string', pattern: RFC3339_UTC.pattern },
    producer_name: REQUIRED_TEXT,
    producer_version: REQUIRED_TEXT,
    source_system: REQUIRED_TEXT,
    source_instance_id: NULLABLE_OPAQUE_ID,
    export_started_at: RFC3339_UTC,
    export_completed_at: RFC3339_UTC,
    content_sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    attachments_sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    capabilities_json: EXTENSION_JSON,
  },
  required: [
    'format_version',
    'package_id',
    'created_at',
    'producer_name',
    'producer_version',
    'source_system',
    'content_sha256',
    'attachments_sha256',
  ],
  additionalProperties: false,
};

/** Row schemas for auxiliary tables. */
export const AMP_AUXILIARY_ROW_SCHEMAS: Record<string, Record<string, unknown>> = {
  external_identifiers: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://spec.algapsa.com/amp/v2/external_identifiers.json',
    type: 'object',
    properties: {
      package_record_id: OPAQUE_ID,
      entity_type: { type: 'string', enum: [...AMP_ENTITY_TABLES] },
      entity_package_record_id: OPAQUE_ID,
      namespace: OPAQUE_ID,
      value: REQUIRED_TEXT,
    },
    required: ['package_record_id', 'entity_type', 'entity_package_record_id', 'namespace', 'value'],
    additionalProperties: false,
  },
  custom_field_values: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://spec.algapsa.com/amp/v2/custom_field_values.json',
    type: 'object',
    properties: {
      package_record_id: OPAQUE_ID,
      entity_type: { type: 'string', enum: [...AMP_ENTITY_TABLES] },
      entity_package_record_id: OPAQUE_ID,
      field_name: REQUIRED_TEXT,
      value_json: { type: 'string', maxLength: AMP_LIMITS.extensionJsonBytes },
    },
    required: ['package_record_id', 'entity_type', 'entity_package_record_id', 'field_name', 'value_json'],
    additionalProperties: false,
  },
  package_diagnostics: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://spec.algapsa.com/amp/v2/package_diagnostics.json',
    type: 'object',
    properties: {
      package_record_id: OPAQUE_ID,
      severity: { type: 'string', enum: [...AMP_DIAGNOSTIC_SEVERITIES] },
      code: REQUIRED_TEXT,
      message: REQUIRED_TEXT,
      entity_type: { type: ['string', 'null'], enum: [...AMP_ENTITY_TABLES, null] },
      entity_package_record_id: NULLABLE_OPAQUE_ID,
    },
    required: ['package_record_id', 'severity', 'code', 'message'],
    additionalProperties: false,
  },
  attachments: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://spec.algapsa.com/amp/v2/attachments.json',
    type: 'object',
    properties: {
      package_record_id: OPAQUE_ID,
      entity_type: { type: 'string', enum: [...AMP_ENTITY_TABLES] },
      entity_package_record_id: OPAQUE_ID,
      sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      size: { type: 'integer', minimum: 0, maximum: AMP_LIMITS.attachmentBytes },
      media_type: BOUNDED_TEXT,
      file_name: BOUNDED_TEXT,
    },
    required: ['package_record_id', 'entity_type', 'entity_package_record_id', 'sha256', 'size'],
    additionalProperties: false,
  },
  exclusions: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://spec.algapsa.com/amp/v2/exclusions.json',
    type: 'object',
    properties: {
      package_record_id: OPAQUE_ID,
      entity_type: { type: ['string', 'null'], enum: [...AMP_ENTITY_TABLES, null] },
      entity_package_record_id: NULLABLE_OPAQUE_ID,
      reason: { type: 'string', enum: [...AMP_EXCLUSION_REASONS] },
      detail: REQUIRED_TEXT,
    },
    required: ['package_record_id', 'reason', 'detail'],
    additionalProperties: false,
  },
  protected_files: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://spec.algapsa.com/amp/v2/protected_files.json',
    type: 'object',
    properties: {
      package_record_id: OPAQUE_ID,
      file_id: OPAQUE_ID,
      conversation_id: OPAQUE_ID,
      audience: { type: 'string', enum: [...AMP_PROTECTED_FILE_AUDIENCES] },
      ticket_source_record_id: OPAQUE_ID,
      ticket_package_record_id: NULLABLE_OPAQUE_ID,
      message_source_record_id: NULLABLE_OPAQUE_ID,
      file_name: BOUNDED_TEXT,
      media_type: BOUNDED_TEXT,
      sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      size: { type: 'integer', minimum: 0, maximum: AMP_LIMITS.attachmentBytes },
    },
    required: ['package_record_id', 'file_id', 'conversation_id', 'audience', 'ticket_source_record_id', 'file_name', 'media_type', 'sha256', 'size'],
    additionalProperties: false,
  },
};

/** Sanity guard: schemas and column allowlists must agree. */
for (const table of AMP_ENTITY_TABLES) {
  const schemaColumns = Object.keys(
    (AMP_ENTITY_ROW_SCHEMAS[table] as { properties: Record<string, unknown> }).properties
  ).sort();
  const specColumns = [...AMP_TABLE_COLUMNS[table]].sort();
  if (JSON.stringify(schemaColumns) !== JSON.stringify(specColumns)) {
    throw new Error(`AMP JSON Schema for ${table} disagrees with AMP_TABLE_COLUMNS`);
  }
}
for (const table of AMP_AUXILIARY_TABLES) {
  const schema = AMP_AUXILIARY_ROW_SCHEMAS[table];
  if (!schema) throw new Error(`AMP JSON Schema is missing auxiliary table ${table}`);
  const schemaColumns = Object.keys((schema as { properties: Record<string, unknown> }).properties).sort();
  const specColumns = [...AMP_TABLE_COLUMNS[table]].sort();
  if (JSON.stringify(schemaColumns) !== JSON.stringify(specColumns)) {
    throw new Error(`AMP JSON Schema for ${table} disagrees with AMP_TABLE_COLUMNS`);
  }
}
