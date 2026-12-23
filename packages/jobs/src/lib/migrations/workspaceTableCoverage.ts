import logger from '@alga-psa/core/logger';
import type { Knex } from 'knex';
import { registerTenantTables, tenantDb } from '@alga-psa/db';
import { AMP_BILLING_TABLES, type AmpEntityType, type AmpWorkspaceEntity } from '@alga-psa/migration-spec';
import { WORKSPACE_MAPPING } from './apply/workspaceMapping';
import { ACCEPTABLE_AREAS, BLOCKING_AREAS, UNCARRIED_DETAIL_LABELS, type BillingDetail, type UncarriedDetail } from './uncarriedRecords';
import { notCarriedId } from './transferBlockers';
import type { WorkspaceExclude } from './workspaceExport';

/** Tax rules without a tenant column of their own: the tenant is the rate's. They are absent from the tenant table manifest. */
export const UNCARRIED_PARENT_SCOPED_TABLES: Readonly<Record<string, string>> = {
  tax_holidays: 'tax_rate_id',
  tax_rate_thresholds: 'tax_rate_id',
  composite_tax_mappings: 'composite_tax_id',
};

// Their own modules query these without tenantDb, so the shared registry lacks them.
registerTenantTables(Object.fromEntries(['vendor_bills', 'vendor_bill_lines', 'staging_containers', 'staging_container_members',
  'document_templates', 'document_template_assignments'].map(table => [table, { scope: 'tenant' as const }])));

/** Billing columns on records whose other fields do travel, and that have no AMP field. */
const UNCARRIED_BILLING_COLUMNS: Readonly<Record<string, { table: string; columns: readonly string[] }>> = {
  organizations: { table: 'clients', columns: ['invoice_template_id'] },
};

/** A row the product writes for every tenant is not this tenant's own data. */
const OWN_ROWS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  asset_statuses: { is_builtin: false },
};

/**
 * Fields that a carried record has no AMP field for and that hold no money. They are
 * declared per record type, named by the labels of `UNCARRIED_DETAIL_LABELS`.
 * The database suite pins the columns that are neither carried nor listed here.
 */
export const UNCARRIED_DETAILS: Partial<Record<AmpEntityType, { table: string; details: Partial<Record<UncarriedDetail, readonly string[]>> }>> = {
  organizations: { table: 'clients', details: {
    notes: ['notes', 'notes_document_id'], account_manager: ['account_manager_id'],
    profile: ['client_type', 'lifecycle_status', 'client_since', 'timezone', 'asset_prefix', 'properties'],
    automatic_invoicing: ['auto_invoice'], routing: ['sla_policy_id', 'inbound_ticket_defaults_id'],
  } },
  locations: { table: 'client_locations', details: {
    notes: ['notes'], additional_fields: ['address_line3', 'fax', 'fax_extension', 'phone_extension', 'is_shipping_address'],
  } },
  contacts: { table: 'contacts', details: {
    notes: ['notes', 'notes_document_id'], profile: ['manager_contact_id', 'approver', 'work_arrangement', 'contact_kind'],
    portal: ['is_client_admin', 'portal_visibility_group_id'], routing: ['inbound_ticket_defaults_id'],
  } },
  tickets: { table: 'tickets', details: {
    due_date: ['due_date'], team: ['assigned_team_id'], opened_closed_by: ['entered_by', 'closed_by'],
    classification: ['subcategory_id', 'severity_id', 'urgency_id', 'impact_id', 'itil_impact', 'itil_urgency', 'itil_priority_level'],
    escalation: ['escalated', 'escalated_at', 'escalated_by', 'escalation_level'],
    service_timers: ['sla_policy_id', 'sla_started_at', 'sla_response_due_at', 'sla_response_at', 'sla_response_met', 'sla_resolution_due_at',
      'sla_resolution_at', 'sla_resolution_met', 'sla_paused_at', 'sla_total_pause_minutes'],
    bundle: ['master_ticket_id', 'duplicated_from_ticket_id'], response_state: ['response_state'],
    additional_fields: ['attributes', 'url', 'source', 'ticket_origin'],
  } },
  ticket_comments: { table: 'comments', details: { resolution: ['is_resolution'], scheduled_publication: ['publish_state'] } },
  assets: { table: 'assets', details: {
    purchase: ['purchase_cost', 'order_number', 'vendor_id', 'service_id'],
    holder: ['ownership', 'holder_id', 'last_audited_at', 'requestable'], additional_fields: ['location'],
  } },
  people: { table: 'users', details: { profile: ['reports_to', 'phone_extension', 'date_of_birth', 'rate'] } },
  work_boards: { table: 'boards', details: { settings: [
    'is_default', 'is_inactive', 'display_order', 'default_assigned_to', 'default_assigned_team_id', 'default_priority_id', 'manager_user_id',
    'priority_type', 'category_type', 'sla_policy_id', 'client_portal_visible', 'is_pinned', 'list_view_settings', 'enable_live_ticket_timer',
    'inbound_reply_reopen_enabled', 'inbound_reply_reopen_cutoff_hours', 'inbound_reply_reopen_status_id', 'inbound_reply_ai_ack_suppression_enabled',
    'display_priority', 'display_urgency', 'display_impact', 'display_status', 'display_itil_urgency', 'display_itil_impact', 'display_contact_name_id',
    'display_category', 'display_subcategory', 'display_assigned_to', 'display_severity', 'display_due_date'] } },
  work_statuses: { table: 'statuses', details: { settings: ['icon', 'color', 'is_default', 'portal_selectable'] } },
  work_priorities: { table: 'priorities', details: { settings: ['itil_priority_level'] } },
  projects: { table: 'projects', details: {
    number: ['project_number'], portal: ['client_portal_config'], additional_fields: ['contact_name_id', 'is_inactive'],
  } },
  project_phases: { table: 'project_phases', details: { additional_fields: ['completed_at'] } },
  work_items: { table: 'project_tasks', details: {
    start_date: ['start_date'], team: ['assigned_team_id'], additional_fields: ['task_type_key', 'description_rich_text'],
  } },
  time_sheets: { table: 'time_sheets', details: { additional_fields: ['approved_by'] } },
  calendar_entries: { table: 'schedule_entries', details: { work_link: ['work_item_type'], additional_fields: ['is_all_day', 'calendar_id'] } },
  interactions: { table: 'interactions', details: { additional_fields: ['duration', 'status_id', 'tags', 'opportunity_id'] } },
  appointments: { table: 'appointment_requests', details: { additional_fields: [
    'approved_by_user_id', 'approved_at', 'declined_reason', 'requester_phone', 'preferred_assigned_user_id', 'company_name'] } },
  knowledge_articles: { table: 'kb_articles', details: { additional_fields: [
    'category_id', 'last_reviewed_by', 'last_reviewed_at', 'published_by', 'helpful_count', 'not_helpful_count', 'view_count'] } },
  workflow_definitions: { table: 'workflow_definitions', details: { settings: [
    'concurrency_limit', 'auto_pause_on_failure', 'failure_rate_threshold', 'failure_rate_min_runs', 'retention_policy_override'] } },
  workflow_task_types: { table: 'workflow_task_definitions', details: { settings: ['default_priority', 'default_sla_days'] } },
  teams: { table: 'teams', details: { additional_fields: ['description'] } },
  ticket_checklists: { table: 'ticket_checklist_items', details: { additional_fields: ['completed_at', 'completed_by', 'is_required', 'template_id'] } },
  service_targets: { table: 'sla_policy_targets', details: { escalation: ['escalation_1_percent', 'escalation_2_percent', 'escalation_3_percent'] } },
  time_change_requests: { table: 'time_entry_change_requests', details: { additional_fields: ['handled_by'] } },
  availability: { table: 'availability_settings', details: { settings: [
    'config_json', 'allow_without_contract', 'max_appointments_per_day', 'advance_booking_days', 'service_id', 'minimum_notice_hours'] } },
  // Copy recipients are declared as records; this is the switch that turns them off for one profile.
  billing_profiles: { table: 'client_billing_profiles', details: { settings: ['no_invoice_copies'] } },
  // Opportunities stay at the source, and so does a quote's link to one.
  quotes: { table: 'quotes', details: { opportunity: ['opportunity_id'] } },
  // How a generated PDF was rendered. The file itself travels.
  documents: { table: 'documents', details: { additional_fields: ['source_template_id', 'source_template_version', 'rendered_locale'] } },
  document_links: { table: 'document_associations', details: { settings: ['is_entity_logo', 'entity_logo_variant'] } },
  interaction_kinds: { table: 'interaction_types', details: { settings: ['color', 'display_order', 'is_request'] } },
  service_types: { table: 'service_types', details: { settings: ['order_number'] } },
  workspaces: { table: 'tenant_settings', details: { settings: ['settings', 'ticket_display_settings'] } },
  checklist_templates: { table: 'checklist_templates', details: { additional_fields: ['client_id'] } },
  checklist_rules: { table: 'checklist_template_apply_rules', details: { conditions: [
    'client_ids', 'subcategory_id', 'where', 'ticket_origins', 'keywords', 'keyword_target', 'keyword_mode', 'service_request_definition_id', 'from_service_request'] } },
  time_rules: { table: 'time_period_settings', details: { settings: ['start_month', 'start_day_of_month', 'end_month', 'end_day_of_month'] } },
  asset_network_devices: { table: 'network_device_assets', details: { additional_fields: ['power_draw_watts'] } },
  asset_printers: { table: 'printer_assets', details: { additional_fields: ['supported_paper_types', 'monthly_duty_cycle'] } },
};

/** Columns part of which travels: only what is left of one counts. */
const REMAINDERS: Readonly<Record<string, string>> = {
  'comments.publish_state': "publish_state = 'scheduled'",
  'clients.properties': "jsonb_strip_nulls(properties::jsonb - 'phone') not in ('{}'::jsonb, 'null'::jsonb)",
  // Tickets and project tasks are linked by an AMP reference; an ad-hoc entry has nothing to link.
  'schedule_entries.work_item_type': "work_item_id is not null and lower(work_item_type) not in ('ticket', 'project_task', 'project task', 'ad_hoc')",
  'tickets.attributes': "jsonb_strip_nulls(attributes::jsonb - 'description' - 'source_category') not in ('{}'::jsonb, 'null'::jsonb)",
};

/** Declarations the operator's preflight accepts when its operator does; it refuses any other omission. */
export const ACCEPTABLE_EXCLUSIONS: ReadonlySet<string> = new Set([
  ...Object.keys(ACCEPTABLE_AREAS).map(area => notCarriedId('records', area)),
  ...Object.keys(UNCARRIED_DETAILS).map(entity => notCarriedId('details', entity)),
  // Folders whose record is gone or stays behind.
  notCarriedId('records', 'document_folders'),
  // Written until folders named their record. Such packages, and transfers admitted with one, are still valid.
  notCarriedId('details', 'document_folders'),
]);

/** Native columns a billing record is restored without on purpose. Any other one that holds a value is declared. */
const COLUMNS_LEFT_BEHIND: Readonly<Record<string, readonly string[]>> = {
  // The import actor owns restored records; the moments themselves travel.
  '*': ['tenant', 'created_at', 'updated_at', 'created_by', 'updated_by', 'created_via_principal_id', 'updated_via_principal_id'],
  // Payment provider preferences: the provider is connected again at the destination.
  client_billing_settings: ['algapay_preferences'],
  invoices: ['algapay_preferences'],
  billing_profiles: ['algapay_preferences'],
  // Job bookkeeping, accounting sync and idempotency keys of the source installation.
  price_books: ['source_migration_job_id', 'applied_by'],
  financial_transactions: ['metadata', 'accounting_export_batch_id'], // the financial links inside metadata travel separately
  recurring_periods: ['schedule_key', 'source_run_key'],
  usage_records: ['request_id'],
  // The emailed link that was used; its token is never exported.
  quote_decisions: ['link_id'],
  // Product rows are declared as a whole by the product catalog exclusion.
  services: ['item_kind'],
};

/** The name an admin knows an uncarried billing column by. The database suite fails when a column has none. */
export const BILLING_DETAIL_OF: Readonly<Record<string, BillingDetail>> = {
  invoice_template_id: 'billing_layout', template_id: 'billing_layout',
  template_contract_id: 'contract_template',
  refund_origin_leg_id: 'refund_origin',
  issuance_id: 'prepaid_origin', replenishment_bucket_usage_id: 'prepaid_origin',
  effective_pricing: 'pricing_snapshot',
  adjustment_source_id: 'adjustment_source',
  so_line_id: 'sales_order_line',
  custom_fields: 'custom_field_values',
  image_document_id: 'line_images', image_file_id: 'line_images', image_hidden: 'line_images',
  vendor: 'catalog_information', manufacturer: 'catalog_information', product_category: 'catalog_information', barcode: 'catalog_information',
  is_license: 'catalog_information', license_term: 'catalog_information', license_billing_cadence: 'catalog_information',
};

/** Columns of a carried billing record that have no AMP field, are not left behind on purpose and are not an acceptable detail. */
export function uncarriedBillingColumns(entity: AmpWorkspaceEntity, columns: readonly string[]): string[] {
  const { key, columns: mapped } = WORKSPACE_MAPPING[entity];
  const known = new Set<string>([key, ...Object.values(mapped), ...COLUMNS_LEFT_BEHIND['*'], ...(COLUMNS_LEFT_BEHIND[entity] ?? []),
    ...Object.values(UNCARRIED_DETAILS[entity]?.details ?? {}).flat()]);
  return columns.filter(column => !known.has(column));
}

/** Declare every table and column of this tenant that holds data the package cannot carry. */
export async function declareUncarriedData(trx: Knex.Transaction, tenant: string, exclude: WorkspaceExclude): Promise<void> {
  const own = tenantDb(trx, tenant);
  const rates: string[] = await own.table('tax_rates').pluck('tax_rate_id');
  const holdsRows = async (table: string) => {
    if (!await trx.schema.hasTable(table)) return false;
    const parent = UNCARRIED_PARENT_SCOPED_TABLES[table];
    if (parent) return rates.length > 0 && Boolean(await own.parentScopedTable(table).whereIn(parent, rates).first(parent));
    return Boolean(await own.table(table).where(OWN_ROWS[table] ?? {}).first(trx.raw('1 as held')));
  };
  const heldTables = async (area: string, tables: readonly string[]) => {
    const held: string[] = [];
    for (const table of tables) if (await holdsRows(table)) held.push(table);
    // Table names are for the operator's log; the package and the Exports screen are read by customers.
    if (held.length) logger.warn('[tenant_export] records have no AMP entity', { area, tables: held });
    return held.length > 0;
  };
  for (const [area, { label, tables }] of Object.entries(BLOCKING_AREAS)) {
    if (!await heldTables(area, tables)) continue;
    exclude('deferred', `${label}: this format does not carry these records, which prevents a complete transfer.`,
      { code: area === 'usage_totals' ? 'USAGE_HISTORY_UNSUPPORTED' : 'FINANCIAL_HISTORY_UNSUPPORTED', entity: area });
  }
  for (const [entity, { table, columns }] of Object.entries(UNCARRIED_BILLING_COLUMNS)) {
    await declareBillingColumns(entity, table, columns);
  }
  for (const entity of [...AMP_BILLING_TABLES, 'services', 'time_records'] as AmpWorkspaceEntity[]) {
    const { table } = WORKSPACE_MAPPING[entity];
    if (await trx.schema.hasTable(table)) await declareBillingColumns(entity, table, uncarriedBillingColumns(entity, Object.keys(await trx(table).columnInfo())));
  }
  for (const [area, { label, tables }] of Object.entries(ACCEPTABLE_AREAS)) {
    if (await heldTables(area, tables)) exclude('deferred', `${label}: these records are not part of this export.`, { code: 'RECORDS_NOT_CARRIED', entity: area });
  }
  for (const [entity, { table, details }] of Object.entries(UNCARRIED_DETAILS)) {
    if (!await trx.schema.hasTable(table)) continue;
    const held = new Set(await heldColumns(entity, table, Object.values(details).flat()));
    const names = (Object.keys(details) as UncarriedDetail[]).filter(detail => details[detail]!.some(column => held.has(column)));
    if (!names.length) continue;
    exclude('deferred', `${entity}: the records travel without ${names.map(name => UNCARRIED_DETAIL_LABELS[name]).join(', ')}.`,
      { code: 'DETAILS_NOT_CARRIED', entity, fields: names.join(',') });
  }

  async function declareBillingColumns(entity: string, table: string, columns: readonly string[]) {
    const held = await heldColumns(entity, table, columns);
    if (!held.length) return;
    const names = [...new Set(held.map(column => BILLING_DETAIL_OF[column] ?? 'additional_fields'))];
    exclude('deferred', `${entity}: the billing records travel without ${names.map(name => UNCARRIED_DETAIL_LABELS[name]).join(', ')}.`,
      { code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity, fields: names.join(',') });
  }

  /** Columns in which some row says more than the schema's own default. */
  async function heldColumns(entity: string, table: string, wanted: readonly string[]): Promise<string[]> {
    if (!wanted.length) return [];
    const info = await trx(table).columnInfo();
    const columns = wanted.filter(column => info[column]);
    if (!columns.length) return [];
    const query = own.table(table);
    // A product's own fields stay behind with the product, which is declared once.
    if (entity === 'services') query.where({ item_kind: 'service' });
    // A deleted comment is not exported, so nothing of it is missing.
    if (entity === 'ticket_comments') query.whereNull('deleted_at');
    const row = await query.select(columns.map((column, index) => {
      const remainder = REMAINDERS[`${table}.${column}`];
      if (remainder) return trx.raw(`bool_or(${remainder}) as ??`, [`c${index}`]);
      const initial = info[column].type === 'boolean' ? info[column].defaultValue ?? 'false' : info[column].defaultValue;
      // The default is the catalog's own expression for this column.
      return initial == null ? trx.raw('bool_or(?? is not null) as ??', [column, `c${index}`])
        : trx.raw(`bool_or(?? is not null and ?? is distinct from (${String(initial).replaceAll('?', '\\?')})) as ??`, [column, column, `c${index}`]);
    })).first();
    const held = columns.filter((_, index) => row?.[`c${index}`]);
    if (held.length) logger.warn('[tenant_export] columns have no AMP field', { entity, table, columns: held });
    return held;
  }
}
