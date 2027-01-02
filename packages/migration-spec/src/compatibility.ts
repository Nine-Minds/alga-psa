import { AMP_210_TABLES, AMP_211_TABLES, AMP_212_TABLES, AMP_213_TABLES, AMP_27_TABLES, AMP_28_TABLES, AMP_29_TABLES, type AmpWorkspaceEntity } from './workspace';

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
  supportedMinor: 20,
} as const;

/**
 * The minor a producer stamps unless its package needs a newer one. An importer refuses a minor
 * newer than it knows, so stamping the newest one would turn older destinations away from packages
 * that hold nothing new to them.
 */
const PRODUCED_MINOR = 13;
const currentMinor = `${AMP_COMPATIBILITY.supportedMajor}.${PRODUCED_MINOR}` as const;
export const AMP_FORMAT_VERSION = `${currentMinor}.0` as const;
export const AMP_FORMAT_SERIES = `${currentMinor}.x` as const;
/** Stamped on a package that holds `protected_files` rows, and on no other. */
export const AMP_PROTECTED_FILES_VERSION = '2.14.0';
/** Stamped on a package in which a document or a folder names its audience, and on no other. */
export const AMP_DOCUMENT_AUDIENCE_VERSION = '2.15.0';
/** Stamped on a package in which a record holds a tax provider setting, and on no other. */
export const AMP_TAX_PROVIDER_VERSION = '2.16.0';
/** Stamped on a package in which a quote line's description was edited for its quote, and on no other. */
export const AMP_QUOTE_DESCRIPTION_EDITED_VERSION = '2.17.0';
/** Stamped on a package in which a quote decision holds signed content, and on no other. */
export const AMP_QUOTE_SNAPSHOT_VERSION = '2.18.0';
/** Stamped on a package in which a time sheet holds the audit of its reversal, and on no other. */
export const AMP_TIME_SHEET_REVERSAL_VERSION = '2.19.0';
/** Stamped on a package in which a prepaid block's price was chosen by hand or follows the catalog, and on no other. */
export const AMP_PREPAID_BLOCK_PRICE_PROVENANCE_VERSION = '2.20.0';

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
/** Columns 2.10 added to tables of an earlier minor. */
export const AMP_210_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  organizations: ['notes', 'notes_document_package_record_id', 'account_manager_package_record_id', 'kind', 'lifecycle', 'client_since', 'timezone', 'asset_prefix',
    'policy_package_record_id', 'merged_into_package_record_id', 'merged_at'],
  locations: ['notes', 'address_line3', 'fax', 'fax_extension', 'phone_extension', 'shipping'],
  contacts: ['notes', 'notes_document_package_record_id', 'manager_package_record_id', 'approver', 'work_arrangement', 'kind', 'client_admin',
    'email_kind', 'email_label_package_record_id'],
  tickets: ['due_at', 'team_package_record_id', 'opener_package_record_id', 'closer_package_record_id', 'subcategory_package_record_id',
    'severity_package_record_id', 'urgency_package_record_id', 'impact_package_record_id', 'itil_impact', 'itil_urgency', 'itil_priority_level',
    'escalated', 'escalated_at', 'escalator_package_record_id', 'escalation_level', 'response_state', 'state_changed_at', 'url', 'source', 'origin',
    'policy_package_record_id', 'sla_started_at', 'sla_response_due_at', 'sla_response_at', 'sla_response_met', 'sla_resolution_due_at',
    'sla_resolution_at', 'sla_resolution_met', 'sla_paused_at', 'sla_total_pause_minutes'],
  ticket_comments: ['resolution', 'automatic'],
  assets: ['purchase_cost_minor', 'purchase_cost_currency', 'order_number', 'ownership', 'last_audited_at', 'audit_result', 'requestable', 'location_text'],
  people: ['manager_package_record_id', 'phone_extension', 'date_of_birth', 'rate'],
  work_boards: ['default', 'inactive', 'position', 'default_assignee_package_record_id', 'default_team_package_record_id', 'default_priority_package_record_id',
    'manager_package_record_id', 'policy_package_record_id', 'priority_model', 'category_model', 'client_visible', 'pinned', 'list_view',
    'live_timer', 'reply_reopens', 'reply_reopen_hours', 'reply_reopen_state_package_record_id', 'reply_acknowledgements_ignored', 'shows_contact',
    'shows_priority', 'shows_severity', 'shows_urgency', 'shows_impact', 'shows_category', 'shows_subcategory', 'shows_assignee', 'shows_state',
    'shows_due_date'],
  work_statuses: ['icon', 'color', 'default', 'client_selectable'],
  work_priorities: ['itil_level', 'itil_standard'],
  work_categories: ['itil_standard', 'standard_name'],
  service_policies: ['itil_standard'],
  projects: ['number', 'contact_package_record_id', 'inactive', 'client_view'],
  project_phases: ['completed_at'],
  work_items: ['starts_at', 'team_package_record_id', 'kind', 'rich_description'],
  time_sheets: ['approver_package_record_id'],
  calendar_entries: ['all_day'],
  interactions: ['duration_minutes', 'state_package_record_id', 'labels'],
  appointments: ['approver_package_record_id', 'approved_at', 'decline_reason', 'requester_phone', 'preferred_person_package_record_id', 'company_name'],
  documents: ['locale'],
  knowledge_articles: ['category_package_record_id', 'reviewer_package_record_id', 'reviewed_at', 'publisher_package_record_id', 'helpful_count', 'not_helpful_count',
    'view_count'],
  knowledge_reviewers: ['assigner_package_record_id'],
  workflow_definitions: ['concurrency_limit', 'pauses_on_failure', 'failure_rate_threshold', 'failure_rate_minimum_runs', 'retention'],
  workflow_task_types: ['default_priority', 'default_due_days'],
  teams: ['description'],
  ticket_checklists: ['completed_at', 'completed_by_package_record_id', 'required', 'template_package_record_id', 'origin'],
  service_targets: ['escalation_1_percent', 'escalation_2_percent', 'escalation_3_percent'],
  time_change_requests: ['handler_package_record_id'],
  availability: ['service_package_record_id', 'open_without_contract', 'daily_limit', 'advance_days', 'notice_hours', 'configuration'],
  document_links: ['entity_logo', 'entity_logo_variant'],
  interaction_kinds: ['color', 'position', 'request'],
  service_types: ['position'],
  workspaces: ['settings', 'ticket_display'],
  checklist_templates: ['organization_package_record_id'],
  checklist_rules: ['organizations', 'subcategory_package_record_id', 'applies_when', 'applies_when_version', 'ticket_origins', 'keywords', 'keyword_target',
    'keyword_mode', 'from_service_request'],
  time_rules: ['start_month', 'start_day_of_month', 'end_month', 'end_day_of_month'],
  asset_network_devices: ['power_draw_watts'],
  asset_printers: ['paper_types', 'monthly_duty_cycle'],
  asset_maintenance_rules: ['archived_at'],
  asset_maintenance_occurrences: ['closer_package_record_id'],
  billing_profiles: ['no_invoice_copies'],
};
/** Columns 2.11 added to tables of an earlier minor. */
export const AMP_211_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  client_contracts: ['template_package_record_id'],
  quote_items: ['tax_unresolved'],
};
/** Columns 2.12 added to tables of an earlier minor. */
export const AMP_212_COLUMNS: Readonly<Record<string, readonly string[]>> = {};
/** Columns 2.13 added to tables of an earlier minor. */
export const AMP_213_COLUMNS: Readonly<Record<string, readonly string[]>> = {};
/** Columns 2.15 added to tables of an earlier minor. */
export const AMP_215_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  documents: ['audience'],
  document_folders: ['audience'],
};
/** Columns 2.16 added to tables of an earlier minor: the tax provider settings. */
export const AMP_216_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  workspaces: ['default_tax_provider', 'default_provider_tax_code'],
  services: ['provider_tax_code'],
  client_tax_settings: ['tax_provider'],
  invoices: ['tax_provider'],
};
/** Columns 2.17 added to tables of an earlier minor: whether a quote line's description was edited for its quote. */
export const AMP_217_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  quote_items: ['catalog_description_edited'],
};
/** Columns 2.18 added to tables of an earlier minor: the signed content of a quote decision. */
export const AMP_218_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  quote_decisions: ['snapshot_id', 'snapshot_version', 'snapshot_content', 'snapshot_hash', 'snapshot_standard_layout_code'],
};
/** Columns 2.19 added to tables of an earlier minor: who reversed a time sheet's approval, when, and why. */
export const AMP_219_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  time_sheets: ['reversal_reason', 'reversed_at', 'reversed_by_package_record_id'],
};
/** Columns 2.20 added to tables of an earlier minor: where a prepaid block's price came from. */
export const AMP_220_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  prepaid_block_terms: ['price_provenance'],
  contract_template_prepaid_blocks: ['price_provenance'],
  contract_line_preset_prepaid_blocks: ['price_provenance'],
};
const ADDITIVE_COLUMNS = [EARLIER_ADDITIVE_COLUMNS, AMP_28_COLUMNS, AMP_29_COLUMNS, AMP_210_COLUMNS, AMP_211_COLUMNS, AMP_212_COLUMNS, AMP_213_COLUMNS, AMP_215_COLUMNS, AMP_216_COLUMNS, AMP_217_COLUMNS, AMP_218_COLUMNS, AMP_219_COLUMNS, AMP_220_COLUMNS];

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

export function tablesRequiringAmp210(version: string): readonly AmpWorkspaceEntity[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 10 ? AMP_210_TABLES : [];
}

export function columnsRequiringAmp210(version: string, table: string): readonly string[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 10 ? AMP_210_COLUMNS[table] ?? [] : [];
}

export function tablesRequiringAmp211(version: string): readonly AmpWorkspaceEntity[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 11 ? AMP_211_TABLES : [];
}

export function columnsRequiringAmp211(version: string, table: string): readonly string[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 11 ? AMP_211_COLUMNS[table] ?? [] : [];
}

export function tablesRequiringAmp212(version: string): readonly AmpWorkspaceEntity[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 12 ? AMP_212_TABLES : [];
}

export function columnsRequiringAmp212(version: string, table: string): readonly string[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 12 ? AMP_212_COLUMNS[table] ?? [] : [];
}

export function tablesRequiringAmp213(version: string): readonly AmpWorkspaceEntity[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 13 ? AMP_213_TABLES : [];
}

export function columnsRequiringAmp213(version: string, table: string): readonly string[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 13 ? AMP_213_COLUMNS[table] ?? [] : [];
}

/** `protected_files` is new in 2.14. */
export function tablesRequiringAmp214(version: string): readonly 'protected_files'[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 14 ? ['protected_files'] : [];
}

export function columnsRequiringAmp215(version: string, table: string): readonly string[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 15 ? AMP_215_COLUMNS[table] ?? [] : [];
}

export function columnsRequiringAmp216(version: string, table: string): readonly string[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 16 ? AMP_216_COLUMNS[table] ?? [] : [];
}

export function columnsRequiringAmp217(version: string, table: string): readonly string[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 17 ? AMP_217_COLUMNS[table] ?? [] : [];
}

export function columnsRequiringAmp218(version: string, table: string): readonly string[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 18 ? AMP_218_COLUMNS[table] ?? [] : [];
}

export function columnsRequiringAmp219(version: string, table: string): readonly string[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 19 ? AMP_219_COLUMNS[table] ?? [] : [];
}

export function columnsRequiringAmp220(version: string, table: string): readonly string[] {
  const parsed = parseFormatVersion(version);
  return parsed?.major === 2 && parsed.minor < 20 ? AMP_220_COLUMNS[table] ?? [] : [];
}

/**
 * Whether a prepaid block needs a destination that knows where its price came from. A block without a provenance,
 * or one still `unreviewed`, bills its stored price as every older destination does; one whose price was chosen by
 * hand, or that has no price and follows the catalog, does not.
 */
export function prepaidBlockNeedsProvenance(row: { price_minor?: unknown; price_provenance?: unknown }): boolean {
  return row.price_minor == null || (row.price_provenance != null && row.price_provenance !== 'unreviewed');
}

/** The version a producer stamps on these rows. */
export function packageFormatVersion(rows: { protected_files?: readonly unknown[]; documents?: readonly object[]; document_folders?: readonly object[];
  workspaces?: readonly object[]; services?: readonly object[]; client_tax_settings?: readonly object[]; invoices?: readonly object[]; quote_items?: readonly object[];
  quote_decisions?: readonly object[]; time_sheets?: readonly object[]; prepaid_block_terms?: readonly object[];
  contract_template_prepaid_blocks?: readonly object[]; contract_line_preset_prepaid_blocks?: readonly object[] }): string {
  const tables = rows as Readonly<Record<string, readonly object[] | undefined>>;
  const holdsValue = (additions: Readonly<Record<string, readonly string[]>>) => Object.entries(additions).some(([table, columns]) =>
    tables[table]?.some(row => columns.some(column => (row as Record<string, unknown>)[column] != null)));
  // The highest minor wins: a 2.20 reader also reads everything below it.
  // An older destination would bill a catalog-priced block at no price, so it has to refuse the package.
  if (Object.keys(AMP_220_COLUMNS).some(table => tables[table]?.some(row => prepaidBlockNeedsProvenance(row as Record<string, unknown>)))) {
    return AMP_PREPAID_BLOCK_PRICE_PROVENANCE_VERSION;
  }
  if (holdsValue(AMP_219_COLUMNS)) return AMP_TIME_SHEET_REVERSAL_VERSION;
  if (holdsValue(AMP_218_COLUMNS)) return AMP_QUOTE_SNAPSHOT_VERSION;
  // The flag is NOT NULL, so `false` is the ordinary value and only a line that was edited needs a destination that carries it.
  // The export writes a flag as 1 or 0.
  const edited = (row: { catalog_description_edited?: unknown }) => row.catalog_description_edited === true || row.catalog_description_edited === 1;
  if (rows.quote_items?.some(row => edited(row as { catalog_description_edited?: unknown }))) return AMP_QUOTE_DESCRIPTION_EDITED_VERSION;
  // An older destination would drop the provider and bill with its own tax, so it has to refuse the package.
  const namesTaxProvider = holdsValue(AMP_216_COLUMNS);
  if (namesTaxProvider) return AMP_TAX_PROVIDER_VERSION;
  const namesAudience = (row: { audience?: unknown }) => row.audience != null;
  if (rows.documents?.some(namesAudience) || rows.document_folders?.some(namesAudience)) return AMP_DOCUMENT_AUDIENCE_VERSION;
  return rows.protected_files?.length ? AMP_PROTECTED_FILES_VERSION : AMP_FORMAT_VERSION;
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
