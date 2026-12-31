import { AMP_WORKSPACE_TABLES, workspaceFields } from './workspace';
import { AMP_TABLE_COLUMNS, AMP_ALLOWLISTED_TABLES, type AmpTable } from './tables';

const COLUMN_TYPES: Record<string, string> = {
  billable: 'INTEGER',
  duration_minutes: 'INTEGER',
  is_internal: 'INTEGER',
  is_active: 'INTEGER',
  is_preferred: 'INTEGER',
  is_open: 'INTEGER',
  quantity: 'INTEGER',
  price_minor: 'INTEGER',
  cost_minor: 'INTEGER',
  unit_cost_minor: 'INTEGER',
  rate_minor: 'INTEGER',
  lead_time_days: 'INTEGER',
  seats: 'INTEGER',
  quantity_on_hand: 'INTEGER',
  purchase_cost_minor: 'INTEGER',
  reassignable: 'INTEGER',
  size: 'INTEGER',
};

const NOT_NULL_COLUMNS: Record<AmpTable, readonly string[]> = {
  ...Object.fromEntries(AMP_WORKSPACE_TABLES.map(table => [table, ['package_record_id', 'source_record_id', 'external_identifier_namespace', ...Object.entries(workspaceFields(table)).filter(([, field]) => field.required).map(([column]) => column)]])) as Record<(typeof AMP_WORKSPACE_TABLES)[number], string[]>,
  amp_manifest: [
    'format_version',
    'package_id',
    'created_at',
    'producer_name',
    'producer_version',
    'source_system',
    'content_sha256',
    'attachments_sha256',
  ],
  organizations: ['package_record_id', 'source_record_id', 'external_identifier_namespace', 'name'],
  locations: [
    'package_record_id',
    'source_record_id',
    'external_identifier_namespace',
    'organization_package_record_id',
    'name',
  ],
  contacts: ['package_record_id', 'source_record_id', 'external_identifier_namespace'],
  tickets: ['package_record_id', 'source_record_id', 'external_identifier_namespace', 'title'],
  ticket_comments: [
    'package_record_id',
    'source_record_id',
    'external_identifier_namespace',
    'ticket_package_record_id',
    'body',
  ],
  assets: ['package_record_id', 'source_record_id', 'external_identifier_namespace', 'name'],
  contracts: ['package_record_id', 'source_record_id', 'external_identifier_namespace', 'organization_package_record_id', 'name'],
  time_entries: ['package_record_id', 'source_record_id', 'external_identifier_namespace', 'ticket_package_record_id', 'starts_at'],
  products: ['package_record_id', 'source_record_id', 'external_identifier_namespace', 'name'],
  catalog_prices: ['package_record_id', 'source_record_id', 'external_identifier_namespace'],
  vendor_products: [
    'package_record_id',
    'source_record_id',
    'external_identifier_namespace',
    'vendor_name',
  ],
  checkouts: [
    'package_record_id',
    'source_record_id',
    'external_identifier_namespace',
    'item_kind',
    'item_package_record_id',
    'holder_kind',
    'checked_out_at',
  ],
  licenses: ['package_record_id', 'source_record_id', 'external_identifier_namespace', 'name'],
  stock_locations: ['package_record_id', 'source_record_id', 'external_identifier_namespace', 'name'],
  product_stock: [
    'package_record_id',
    'source_record_id',
    'external_identifier_namespace',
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
  package_diagnostics: ['package_record_id', 'severity', 'code', 'message'],
  attachments: ['package_record_id', 'entity_type', 'entity_package_record_id', 'sha256', 'size'],
  exclusions: ['package_record_id', 'reason', 'detail'],
  protected_files: ['package_record_id', 'file_id', 'conversation_id', 'audience', 'ticket_source_record_id', 'file_name', 'media_type', 'sha256', 'size'],
};

function createTableSql(table: AmpTable): string {
  const columns = AMP_TABLE_COLUMNS[table].map((column) => {
    const field = workspaceFields(table)[column];
    const type = field ? field.kind === 'number' ? 'REAL' : ['integer', 'flag', 'money'].includes(field.kind) ? 'INTEGER' : 'TEXT' : COLUMN_TYPES[column] ?? 'TEXT';
    const notNull = NOT_NULL_COLUMNS[table].includes(column) ? ' NOT NULL' : '';
    const primaryKey = column === 'package_record_id' ? ' PRIMARY KEY' : '';
    return `  "${column}" ${type}${primaryKey}${notNull}`;
  });
  return `CREATE TABLE ${table} (\n${columns.join(',\n')}\n);`;
}

/** Canonical DDL for a conforming AMP v2 data.sqlite. */
export const AMP_SCHEMA_SQL = AMP_ALLOWLISTED_TABLES.map(createTableSql).join('\n');
