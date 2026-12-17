/**
 * AMP format versioning. Additive changes (new optional columns or tables)
 * bump the minor version; any breaking semantic change bumps the major
 * version. A consumer accepts a documented range and reports exactly why a
 * version is refused.
 */

export const AMP_FORMAT_VERSION = '2.7.0';

export const AMP_COMPATIBILITY = {
  /** Format major version this implementation understands. */
  supportedMajor: 2,
  /** Highest minor version this implementation understands within the major. */
  supportedMinor: 7,
} as const;

/**
 * Columns added by a minor version after the one that introduced their table.
 * A package written by an older producer legitimately lacks them, so the
 * validator's exact column-set check treats them as optional and readers
 * select only the columns a file actually has.
 */
export const AMP_ADDITIVE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  people: ['principal_type', 'contact_package_record_id', 'inactive'],
  contracts: ['currency_code', 'state', 'template', 'organization_package_record_id', 'starts_at', 'ends_at', 'renewal_of_package_record_id', 'system_default'],
  client_contracts: ['billing_profile_package_record_id', 'state', 'purchase_order_number', 'purchase_order_required', 'purchase_order_amount', 'credit_drawdown_opt_out', 'renewal_mode', 'renewal_term_months', 'notice_period_days'],
  contract_lines: ['billing_profile_package_record_id', 'location_package_record_id', 'category_package_record_id', 'billing_timing', 'cadence_owner', 'billing_cycle_alignment', 'enable_proration', 'custom_rate', 'minimum_billable_time', 'round_up_to_nearest', 'template', 'position', 'starts_on', 'ends_on'],
  tax_rates: ['currency_code', 'tax_type', 'country_code', 'active', 'composite', 'reverse_charge', 'cap_amount'],
  quotes: ['parent_quote_package_record_id', 'converted_invoice_package_record_id', 'converted_contract_package_record_id', 'template', 'tax_source'],
  quote_items: ['applies_to_item_package_record_id', 'applies_to_service_package_record_id', 'tax_rate', 'billing_method'],
  tickets: ['source_ticket_number'],
  // Financial history and billing-profile ownership were added in 2.4.
  invoices: ['project_package_record_id', 'ticket_package_record_id', 'invoice_type', 'prepayment', 'payment_method', 'billing_period_start', 'billing_period_end', 'exchange_rate_basis_points', 'billing_profile_package_record_id', 'billing_cycle_package_record_id'],
  assets: ['asset_tag'],
  checkouts: ['stock_location_package_record_id'],
  services: ['billing_method', 'default_rate', 'tax_rate_package_record_id', 'category_package_record_id', 'sku', 'service_type_name', 'category_name', 'unit_of_measure', 'is_active', 'available_from_package_record_id', 'available_from', 'available_requested_active'],
  // Extended tenant exports are 2.3. The unpublished export branch also used
  // 2.2, independently of main's catalog additions. Accept both old shapes.
  // Whole new tables need no entry: an older file legitimately omits them.
  // Billing fidelity completed in 2.7: price-book ownership, billing cadence
  // and per-client billing policy, payment reversal identity and the remaining
  // billable work-item kinds. 2.7 has never shipped outside this change, so it
  // names one schema only; a reader refuses a 2.7 file missing any of it.
  service_prices: ['retired', 'position', 'effective_date', 'price_book_package_record_id'],
  invoice_payments: ['reversed_payment_package_record_id'],
  invoice_charges: ['billing_profile_package_record_id', 'location_package_record_id', 'applies_to_charge_package_record_id', 'applies_to_service_package_record_id', 'billing_charge_type', 'tax_treatment', 'contract_line_package_record_id', 'parent_package_record_id', 'service_period_start', 'service_period_end', 'billing_timing'],
  time_records: ['billing_mode', 'invoiced', 'contract_line_source', 'billable_minutes', 'service_package_record_id', 'contract_line_package_record_id', 'tax_region', 'tax_rate_package_record_id', 'work_item_kind', 'calendar_entry_package_record_id', 'interaction_package_record_id'],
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
