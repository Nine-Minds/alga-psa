import { AMP_27_TABLES, AMP_28_TABLES, AMP_29_TABLES, type AmpWorkspaceEntity } from './workspace';

/**
 * AMP format versioning. Additive changes (new optional columns or tables)
 * bump the minor version; any breaking semantic change bumps the major
 * version. A consumer accepts a documented range and reports exactly why a
 * version is refused.
 */

export const AMP_COMPATIBILITY = {
  /** Format major version this implementation understands. */
  supportedMajor: 2,
  /** Highest minor version this implementation understands within the major. */
  supportedMinor: 9,
} as const;

const currentMinor = `${AMP_COMPATIBILITY.supportedMajor}.${AMP_COMPATIBILITY.supportedMinor}` as const;
export const AMP_FORMAT_VERSION = `${currentMinor}.0` as const;
export const AMP_FORMAT_SERIES = `${currentMinor}.x` as const;

/** Columns 2.1 to 2.7 added to tables of an earlier minor. */
const EARLIER_ADDITIVE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  people: ['principal_type', 'contact_package_record_id', 'inactive'],
  workflow_history: ['author_package_record_id'],
  projects: ['billing_profile_package_record_id', 'service_package_record_id'],
  project_phases: ['service_package_record_id'],
  work_items: ['service_package_record_id'],
  project_ticket_links: ['bill_under_project'],
  document_folders: ['target_type', 'target_id'],
  tickets: ['source_ticket_number'],
  assets: ['asset_tag'],
  checkouts: ['stock_location_package_record_id'],
  services: ['billing_method', 'default_rate', 'tax_rate_package_record_id', 'category_package_record_id', 'sku', 'service_type_name', 'category_name', 'unit_of_measure', 'is_active', 'available_from_package_record_id', 'available_from', 'available_requested_active', 'unit_code', 'cost_minor', 'cost_currency_code'],
  time_records: ['billing_mode', 'invoiced', 'contract_line_source', 'billable_minutes', 'service_package_record_id', 'contract_line_package_record_id', 'tax_region', 'tax_rate_package_record_id', 'work_item_kind', 'calendar_entry_package_record_id', 'interaction_package_record_id', 'unresolved_reason', 'acknowledged_at', 'acknowledged_by_package_record_id'],
};

/** Columns 2.8 added to tables of an earlier minor. */
export const AMP_28_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  services: ['item_kind', 'vendor_name', 'manufacturer', 'product_category', 'barcode', 'is_license', 'license_term', 'license_billing_cadence'],
  invoices: ['layout_package_record_id'],
  invoice_charges: ['sales_order_line_package_record_id'],
  quotes: ['layout_package_record_id', 'standard_layout_code'],
  quote_items: ['image_document_package_record_id', 'image_file_package_record_id', 'image_hidden'],
  billing_profiles: ['layout_package_record_id', 'standard_layout_code'],
};

/** Columns 2.9 added to tables of an earlier minor. */
export const AMP_29_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  hour_blocks: ['issuance_package_record_id', 'replenishment_bucket_usage_package_record_id'],
  invoice_charge_details: ['effective_pricing'],
  invoice_charges: ['adjustment_discount_package_record_id', 'adjustment_discount_assignment_package_record_id',
    'adjustment_pricing_revision_package_record_id', 'adjustment_assignment_revision_package_record_id',
    'adjustment_segment_package_record_id', 'adjustment_reference'],
  invoices: ['custom_field_values'],
};
const ADDITIVE_COLUMNS = [EARLIER_ADDITIVE_COLUMNS, AMP_28_COLUMNS, AMP_29_COLUMNS];

/**
 * Columns added by a minor version after the one that introduced their table.
 * A package written by an older producer legitimately lacks them, so the
 * validator's exact column-set check treats them as optional and readers
 * select only the columns a file actually has. Tables introduced whole by the
 * current minor have no entry: their column set is exact.
 */
export const AMP_ADDITIVE_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  [...new Set(ADDITIVE_COLUMNS.flatMap(columns => Object.keys(columns)))]
    .map(table => [table, ADDITIVE_COLUMNS.flatMap(columns => columns[table] ?? [])])
);

const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;

export function parseFormatVersion(
  version: string
): { major: number; minor: number; patch: number } | null {
  const match = VERSION_PATTERN.exec(version);
  if (!match) {
    return null;
  }
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

// Even empty tables outside an older reader's allowlist prevent it from opening the package.
export function tablesRequiringAmp23(version: string): readonly ('contracts' | 'time_entries')[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 3 ? ['contracts', 'time_entries'] : [];
}

/** The billing domain is new in 2.7. Minors 2.4 to 2.6 were never published. */
export function tablesRequiringAmp27(version: string): readonly AmpWorkspaceEntity[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 7 ? AMP_27_TABLES : [];
}

export function tablesRequiringAmp28(version: string): readonly AmpWorkspaceEntity[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 8 ? AMP_28_TABLES : [];
}

/** Columns of a table that a package of this version was written without. */
export function columnsRequiringAmp28(version: string, table: string): readonly string[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 8 ? AMP_28_COLUMNS[table] ?? [] : [];
}

export function tablesRequiringAmp29(version: string): readonly AmpWorkspaceEntity[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 9 ? AMP_29_TABLES : [];
}

export function columnsRequiringAmp29(version: string, table: string): readonly string[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 9 ? AMP_29_COLUMNS[table] ?? [] : [];
}

/**
 * A package is supported when its major version matches and its minor version
 * is not newer than what this implementation understands. Patch versions never
 * affect compatibility.
 */
export function isSupportedFormatVersion(version: string): boolean {
  const parsed = parseFormatVersion(version);
  if (!parsed) {
    return false;
  }
  return (
    parsed.major === AMP_COMPATIBILITY.supportedMajor &&
    parsed.minor <= AMP_COMPATIBILITY.supportedMinor
  );
}

export function unsupportedVersionReason(version: string): string {
  const parsed = parseFormatVersion(version);
  if (!parsed) {
    return `Format version "${version}" is not a semantic version.`;
  }
  if (parsed.major !== AMP_COMPATIBILITY.supportedMajor) {
    return `Format major version ${parsed.major} is not supported; this consumer supports major version ${AMP_COMPATIBILITY.supportedMajor}.`;
  }
  return `Format version ${version} is newer than the highest supported ${AMP_COMPATIBILITY.supportedMajor}.${AMP_COMPATIBILITY.supportedMinor}.x.`;
}
