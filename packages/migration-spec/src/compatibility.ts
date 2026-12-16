/**
 * AMP format versioning. Additive changes (new optional columns or tables)
 * bump the minor version; any breaking semantic change bumps the major
 * version. A consumer accepts a documented range and reports exactly why a
 * version is refused.
 */

export const AMP_FORMAT_VERSION = '2.4.0';

export const AMP_COMPATIBILITY = {
  /** Format major version this implementation understands. */
  supportedMajor: 2,
  /** Highest minor version this implementation understands within the major. */
  supportedMinor: 4,
} as const;

/**
 * Columns added by a minor version after the one that introduced their table.
 * A package written by an older producer legitimately lacks them, so the
 * validator's exact column-set check treats them as optional and readers
 * select only the columns a file actually has.
 */
export const AMP_ADDITIVE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  tickets: ['source_ticket_number'],
  // Financial history and billing-profile ownership were added in 2.4.
  invoices: ['billing_profile_package_record_id'],
  assets: ['asset_tag'],
  checkouts: ['stock_location_package_record_id'],
  services: ['sku', 'service_type_name', 'category_name', 'unit_of_measure', 'is_active'],
  // Extended tenant exports are 2.3. The unpublished export branch also used
  // 2.2, independently of main's catalog additions. Accept both old shapes.
  // Whole new tables need no entry: an older file legitimately omits them.
  service_prices: ['effective_date'],
  invoice_charges: ['contract_line_package_record_id', 'parent_package_record_id', 'service_period_start', 'service_period_end', 'billing_timing'],
  time_records: ['billable_minutes', 'service_package_record_id', 'contract_line_package_record_id', 'tax_region', 'tax_rate_package_record_id'],
};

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
