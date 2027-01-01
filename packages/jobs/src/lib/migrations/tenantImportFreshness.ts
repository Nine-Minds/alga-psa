import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { BASELINE_REPORT, type NamedRecords } from './types';
import { WORKSPACE_MAPPING } from './apply/workspaceMapping';
import { ownRows } from './ownRows';
import './unregisteredTables';

/**
 * Whether a tenant may receive a whole-tenant import, table by table.
 *
 * A new tenant is not empty: creating it writes roles, permissions, tax defaults, templates
 * and its own company, and onboarding adds boards, statuses and, when the admin wants to,
 * people, a client, a contact and a service. None of that is a reason to refuse. Work the
 * tenant has already done is: it would sit between the restored records for good.
 *
 * `tenantImportFreshness.test.ts` fails when a table an import can meet has no decision here.
 */

/** Work of the tenant's own. `area` is how a screen names it, `name` the column that identifies a record to its admin. */
interface OwnWork {
  /** An AMP entity or an uncarried area; both already have a label on the screens. */
  area: string;
  name?: string;
  /** Rows of this table the product writes by itself. */
  except?: (query: Knex.QueryBuilder) => void;
}
export const OWN_WORK_TABLES: Readonly<Record<string, OwnWork>> = {
  tickets: { area: 'tickets', name: 'title' },
  projects: { area: 'projects', name: 'project_name' },
  time_entries: { area: 'time_records' },
  schedule_entries: { area: 'calendar_entries', name: 'title' },
  interactions: { area: 'interactions', name: 'title' },
  appointment_requests: { area: 'appointments', name: 'requester_name' },
  online_meetings: { area: 'meetings', name: 'subject' },
  assets: { area: 'assets', name: 'name' },
  // A logo or an avatar is part of setting a tenant up.
  documents: { area: 'documents', name: 'document_name', except: query => {
    query.whereNotExists(function () {
      this.select('association_id').from('document_associations as a').whereRaw('a.tenant = documents.tenant')
        .whereRaw('a.document_id = documents.document_id')
        .where(own => own.where('a.is_entity_logo', true).orWhereIn('a.entity_type', ['user', 'tenant']));
    });
  } },
  kb_articles: { area: 'knowledge_articles', name: 'slug' },
  // Billing setup gives each client a contract of the product's own, which holds nothing.
  contracts: { area: 'billing_contracts', name: 'contract_name', except: query => { query.whereRaw('is_system_managed_default IS NOT TRUE'); } },
  invoices: { area: 'invoices', name: 'invoice_number' },
  quotes: { area: 'quotes', name: 'quote_number' },
  invoice_payments: { area: 'invoice_payments', name: 'reference_number' },
  transactions: { area: 'financial_transactions', name: 'description' },
  credit_tracking: { area: 'credits' },
  usage_tracking: { area: 'usage_records' },
  hour_blocks: { area: 'hour_blocks' },
  // Prices are published through a book: a second set beside the restored one would change what is billed.
  catalog_price_books: { area: 'price_books', name: 'name' },
  tenant_payment_terms: { area: 'payment_terms', name: 'name' },
  opportunities: { area: 'opportunities', name: 'title' },
  sales_orders: { area: 'sales_orders', name: 'so_number' },
  purchase_orders: { area: 'purchase_orders', name: 'po_number' },
  vendor_bills: { area: 'supplier_bills', name: 'bill_number' },
  stock_movements: { area: 'inventory_movements' },
  // Nothing moves until a count is approved, but a count that is open is somebody's work.
  count_sessions: { area: 'inventory_counts' },
  rma_cases: { area: 'returns', name: 'rma_number' },
  marketing_campaigns: { area: 'marketing', name: 'name' },
  service_request_submissions: { area: 'service_requests' },
};

/** Tables whose rows cannot exist without a record of `OWN_WORK_TABLES`, a client or a user; they are not counted twice. */
export const DEPENDENT_TABLES: readonly string[] = [
  'project_phases', 'project_tasks', 'project_status_mappings', 'project_task_dependencies', 'task_checklist_items',
  'project_task_comments', 'project_task_comment_reactions', 'project_ticket_links', 'task_resources',
  'time_sheet_comments', 'time_entry_change_requests', 'schedule_entry_assignees', 'online_meeting_artifacts',
  'comments', 'comment_reactions', 'comment_threads', 'ticket_checklist_items', 'ticket_comment_attachments', 'ticket_resources', 'ticket_audit_logs',
  'handoff_history', 'collaboration_actor_references',
  'document_versions', 'document_content', 'document_block_content', 'document_associations',
  'kb_article_clients', 'kb_article_relations', 'kb_article_reviewers',
  'workstation_assets', 'server_assets', 'network_device_assets', 'printer_assets', 'mobile_device_assets', 'asset_software',
  'asset_facts', 'asset_history', 'asset_relationships', 'asset_service_history', 'asset_maintenance_schedules',
  'asset_maintenance_history', 'asset_maintenance_occurrences', 'asset_document_associations', 'asset_ticket_associations', 'asset_associations',
  'client_contracts', 'contract_lines', 'contract_line_services', 'contract_line_service_configuration', 'contract_pricing_schedules',
  'contract_line_service_bucket_config', 'contract_line_service_fixed_config', 'contract_line_service_hourly_config',
  'contract_line_service_hourly_configs', 'contract_line_service_usage_config', 'contract_line_service_rate_tiers', 'user_type_rates',
  'invoice_charges', 'invoice_charge_details', 'invoice_charge_fixed_details', 'invoice_annotations', 'invoice_time_entries', 'invoice_usage_records',
  'quote_items', 'quote_activities', 'quote_decisions', 'credit_allocations', 'recurring_service_periods',
  'hour_block_time_allocations', 'hour_block_service_scopes', 'hour_block_audit',
  'project_billing_configs', 'project_billing_schedule_entries', 'project_billing_cap_usage', 'project_phase_rate_overrides', 'ticket_fixed_fee_services',
  // A unit, a transfer or a level that holds something was made by a movement.
  'stock_units', 'stock_transfers', 'stock_transfer_lines', 'count_lines', 'rma_events',
  'project_staging_lines', 'staging_containers', 'staging_container_members',
  'purchase_order_lines', 'po_landed_costs', 'vendor_bill_lines', 'sales_order_lines', 'ticket_materials', 'project_materials',
  'template_sections', 'layout_blocks', 'conditional_display_rules',
  'contract_line_buckets', 'contract_line_bucket_services', 'bucket_usage', 'contract_line_prepaid_blocks', 'contract_line_block_issuances',
  'contract_line_service_defaults', 'contract_line_unit_pricing_revisions', 'contract_assignment_unit_pricing_revisions',
  'contract_line_unit_pricing_revision_history', 'contract_recurring_unit_adjustments', 'contract_recurring_unit_adjustment_segments',
  'usage_period_totals', 'usage_measurement_revisions', 'contract_line_discounts', 'contract_discount_assignments', 'external_tax_imports',
  'contract_template_lines', 'contract_template_line_terms', 'contract_template_line_services', 'contract_template_line_service_configuration',
  'contract_template_line_service_fixed_config', 'contract_template_line_service_hourly_config', 'contract_template_line_service_usage_config',
  'contract_template_line_service_bucket_config', 'contract_template_line_fixed_config', 'contract_template_line_buckets',
  'contract_template_line_bucket_services', 'contract_template_line_prepaid_blocks', 'contract_template_line_defaults', 'contract_template_services',
  'contract_template_pricing_schedules', 'contract_template_price_sets', 'contract_template_prices', 'contract_template_discount_copies',
  'contract_line_preset_services', 'contract_line_preset_fixed_config', 'contract_line_preset_prepaid_blocks',
  'marketplace_pricing_policy_versions', 'marketplace_pricing_policy_assignments', 'marketplace_pricing_decisions', 'marketplace_pricing_publications',
  'marketplace_pricing_review_issues', 'marketplace_contract_item_bindings', 'marketplace_reconciliation_issues', 'marketplace_reconciliation_issue_history',
  'marketplace_invoice_evidence_snapshots', 'marketplace_invoice_evidence_snapshot_segments', 'marketplace_renewal_window_rules',
  'tag_mappings',
  // Go with the invoice they describe.
  'tax_provider_documents', 'tax_provider_line_results',
];

/** Tables a new tenant may hold rows in: what creation and onboarding write, and settings an admin makes while getting ready. */
export const SETUP_TABLES: readonly string[] = [
  'tenants', 'users', 'user_roles', 'roles', 'permissions', 'role_permissions', 'teams', 'team_members', 'user_work_schedules', 'user_cost_rates',
  'clients', 'client_locations', 'contacts', 'contact_phone_numbers', 'contact_additional_email_addresses',
  'contact_phone_type_definitions', 'contact_email_type_definitions',
  'client_billing_profiles', 'client_tax_settings', 'client_tax_rates', 'client_billing_settings', 'client_billing_cycles',
  'boards', 'statuses', 'priorities', 'categories', 'severities', 'urgencies', 'impacts',
  'tax_regions', 'tax_rates', 'tax_components', 'service_types', 'service_catalog', 'service_prices', 'service_categories',
  'service_catalog_mode_defaults', 'tenant_units_of_measure',
  'default_billing_settings', 'tenant_settings', 'next_number',
  'asset_type_registry', 'document_types', 'document_folders', 'document_default_folders', 'external_files', 'interaction_types',
  'business_hours_schedules', 'business_hours_entries', 'holidays', 'sla_policies', 'sla_policy_targets', 'sla_settings', 'sla_notification_thresholds',
  // Opening the time sheet screen is enough to have an empty one.
  'availability_settings', 'availability_exceptions', 'time_sheets', 'time_periods', 'time_period_settings', 'time_period_types',
  'kb_article_templates', 'checklist_templates', 'checklist_template_items', 'checklist_template_apply_rules', 'software_catalog',
  'workflow_definitions', 'workflow_definition_versions', 'workflow_form_definitions', 'workflow_form_schemas', 'workflow_task_definitions',
  'workflow_tasks', 'workflow_task_history',
  // Vendors, stock locations, how products are stocked and sold as kits, and document layouts. An empty level is written with the settings.
  'vendors', 'vendor_products', 'stock_locations', 'product_inventory_settings', 'kit_components', 'stock_levels',
  'invoice_templates', 'invoice_template_assignments', 'quote_document_templates', 'quote_document_template_assignments',
  // Discounts and rate tiers prepared before the first contract, what a tax rate was set up with, and who sees a billing profile.
  'discounts', 'service_rate_tiers', 'tax_holidays', 'tax_rate_thresholds', 'composite_tax_mappings',
  'billing_profile_contacts', 'client_portal_user_billing_profiles',
  // What the first contracts will be made from.
  'contract_templates', 'contract_line_presets',
  // Pricing policies prepared before the first contract, and price lists of a supplier that is not connected.
  'marketplace_pricing_policies', 'marketplace_supplier_offers', 'marketplace_offer_costs',
  // Tags prepared before the first record that has one, and fields added to invoices.
  'tag_definitions', 'tag_display_rules', 'tag_references', 'custom_fields', 'attribute_definitions',
  // The queue of calls to a tax provider has no foreign key to invoices, so that a queued void outlives a deleted one. A row
  // whose invoice is here is counted by that invoice. One whose invoice is gone concerns only this tenant's own provider
  // account: an import writes none and gives its invoices new ids, so it meets nothing, and nothing could clear it to
  // let a tenant that was refused for it try again.
  'tax_provider_operations',
  // Creating the tenant is itself recorded.
  'audit_logs',
];

const SAMPLE_NAMES = 5;

async function ownWork(knex: Knex, tenant: string, table: string, extra?: (query: Knex.QueryBuilder) => void): Promise<{ count: number; names: string[] }> {
  if (!await knex.schema.hasTable(table)) return { count: 0, names: [] };
  const { name, except } = OWN_WORK_TABLES[table] ?? { name: undefined, except: undefined };
  const rows = () => {
    const query = tenantDb(knex, tenant).table(table);
    except?.(query);
    extra?.(query);
    return query;
  };
  const count = Number((await rows().count({ count: '*' }).first())?.count ?? 0);
  const named = count && name ? await rows().whereNotNull(name).orderBy(name).limit(SAMPLE_NAMES).pluck(name) : [];
  return { count, names: named.map(value => String(value).slice(0, 80)).filter(Boolean) };
}

/** One entry per area: a screen names the area, and two tables can share one. */
function addFinding(findings: NamedRecords[], { area, count, names }: NamedRecords): void {
  const listed = findings.find(entry => entry.area === area);
  if (!listed) { findings.push({ area, count, names }); return; }
  listed.count += count;
  listed.names = [...listed.names, ...names].slice(0, SAMPLE_NAMES);
}

/** The tenant's own work, in the order a screen lists it. Empty means the tenant may receive an import. */
export async function findOwnWork(knex: Knex, tenant: string): Promise<NamedRecords[]> {
  const findings: NamedRecords[] = [];
  for (const [table, { area }] of Object.entries(OWN_WORK_TABLES)) {
    const { count, names } = await ownWork(knex, tenant, table);
    if (count) addFinding(findings, { area, count, names });
  }
  return findings;
}

/**
 * The sources this tenant already received records from, or is receiving them from now.
 *
 * The ledger knows a record by its source, not by the import that brought it: a second import
 * from one source would leave out every record it knows, even one deleted here since, and could
 * never match its package. It is decided before the tenant is held, which nothing would end.
 */
export async function receivedSources(knex: Knex, tenant: string, exceptJobId?: string): Promise<Set<string>> {
  const own = tenantDb(knex, tenant);
  const others = (query: Knex.QueryBuilder) => { if (exceptJobId) query.whereNot({ migration_job_id: exceptJobId }); };
  // Running jobs first: one that ends in between has its records in the ledger.
  const running: string[] = await own.table('migration_jobs').whereIn('state', ['queued', 'applying']).modify(others).pluck('migration_job_id');
  const arriving: string[] = running.length
    ? await own.table('migration_staged_records').whereIn('migration_job_id', running).distinct('namespace').pluck('namespace') : [];
  const received: string[] = await own.table('migration_identity_mappings')
    .where(query => { if (exceptJobId) query.whereNull('migration_job_id').orWhereNot({ migration_job_id: exceptJobId }); })
    .distinct('namespace').pluck('namespace');
  return new Set([...arriving, ...received]);
}

/** Whether the staged records of a job come from a source this tenant already received records from. */
export async function sourceAlreadyReceived(knex: Knex, tenant: string, jobId: string): Promise<boolean> {
  const received = await receivedSources(knex, tenant, jobId);
  if (!received.size) return false;
  const staged: string[] = await tenantDb(knex, tenant).table('migration_staged_records')
    .where({ migration_job_id: jobId }).distinct('namespace').pluck('namespace');
  return staged.some(namespace => received.has(namespace));
}

/** What the tenant held when its import started, by table. */
export type TenantBaseline = Readonly<Record<string, readonly string[]>>;

/** The identity of a row in each table an import writes or lists: the columns that make up its key. */
const IDENTITIES: Readonly<Record<string, readonly string[]>> = {
  ...Object.fromEntries(Object.values(WORKSPACE_MAPPING).map(mapping =>
    [mapping.table, 'identity' in mapping ? [...mapping.identity] : [mapping.key]])),
  clients: ['client_id'], contacts: ['contact_name_id'], tickets: ['ticket_id'], assets: ['asset_id'],
};
/** Never matched against and not listed to anyone: a surrounding table names them, or nobody would know them by name. */
const NOT_IN_BASELINE: ReadonlySet<string> = new Set(['tenants', 'sla_settings', 'audit_logs', ...DEPENDENT_TABLES]);

export async function readBaselineRows(knex: Knex, tenant: string): Promise<TenantBaseline> {
  const baseline: Record<string, string[]> = {};
  for (const [table, identity] of Object.entries(IDENTITIES)) {
    if (NOT_IN_BASELINE.has(table) || !await knex.schema.hasTable(table)) continue;
    const rows: Record<string, unknown>[] = await ownRows(tenantDb(knex, tenant), table).select([...identity]);
    if (rows.length) baseline[table] = rows.map(row => identity.map(column => String(row[column])).join(':'));
  }
  return baseline;
}

/** What a person would recognize in the tenant, and the column that names it. */
const LISTED: ReadonlyArray<{ table: string; area: string; name: string }> = [
  { table: 'users', area: 'people', name: 'email' },
  { table: 'teams', area: 'teams', name: 'team_name' },
  { table: 'clients', area: 'organizations', name: 'client_name' },
  { table: 'contacts', area: 'contacts', name: 'full_name' },
  { table: 'service_catalog', area: 'services', name: 'service_name' },
  { table: 'boards', area: 'work_boards', name: 'board_name' },
  { table: 'priorities', area: 'work_priorities', name: 'priority_name' },
  { table: 'categories', area: 'work_categories', name: 'category_name' },
  { table: 'roles', area: 'roles', name: 'role_name' },
  { table: 'vendors', area: 'suppliers', name: 'vendor_name' },
  { table: 'stock_locations', area: 'inventory_locations', name: 'name' },
  { table: 'invoice_templates', area: 'invoice_layouts', name: 'name' },
  { table: 'quote_document_templates', area: 'quote_layouts', name: 'name' },
  { table: 'discounts', area: 'discounts', name: 'discount_name' },
  { table: 'contract_templates', area: 'contract_templates', name: 'template_name' },
  { table: 'contract_line_presets', area: 'contract_line_presets', name: 'preset_name' },
  { table: 'marketplace_pricing_policies', area: 'marketplace_pricing_policies', name: 'policy_name' },
];

/** Ids this job restored or matched, whatever they were in the package. */
const mappedBy = (knex: Knex, tenant: string, jobId: string) =>
  tenantDb(knex, tenant).table('migration_identity_mappings').where({ migration_job_id: jobId }).select('target_entity_id');

/** Records that were here before the import and that nothing in the package was matched to. */
export async function keptFromBefore(knex: Knex, tenant: string, jobId: string, baseline: TenantBaseline): Promise<NamedRecords[]> {
  const kept: NamedRecords[] = [];
  for (const { table, area, name } of LISTED) {
    const ids = baseline[table];
    if (!ids?.length) continue;
    const key = IDENTITIES[table][0];
    const names: string[] = await tenantDb(knex, tenant).table(table).whereIn(key, [...ids])
      .whereNotIn(key, mappedBy(knex, tenant, jobId)).orderBy(name).pluck(name);
    if (names.length) kept.push({ area, count: names.length, names: names.map(String) });
  }
  return kept;
}

/** Records somebody made in the tenant while the import ran. They stay, and the admin is told about them. */
export async function madeDuringImport(knex: Knex, tenant: string, jobId: string, baseline: TenantBaseline): Promise<NamedRecords[]> {
  const made: NamedRecords[] = [];
  // The board, statuses and priorities the import itself made for tickets that named none.
  const job = await tenantDb(knex, tenant).table('migration_jobs').where({ migration_job_id: jobId }).first('configuration');
  const { boardId = null, statusMapping = {}, priorityMapping = {} } =
    (typeof job?.configuration === 'string' ? JSON.parse(job.configuration) : job?.configuration)?.tickets ?? {};
  const placeholders: string[] = [boardId, ...Object.values(statusMapping), ...Object.values(priorityMapping)].filter(Boolean);
  const tables = [...Object.entries(OWN_WORK_TABLES).map(([table, { area }]) => ({ table, area })), ...LISTED];
  for (const { table, area } of tables) {
    const identity = IDENTITIES[table];
    // An uncarried table: the import never writes to it, so every row it holds is new.
    const { count, names } = await ownWork(knex, tenant, table, query => {
      if (!identity) return;
      query.whereNotIn(identity[0], mappedBy(knex, tenant, jobId));
      if (baseline[table]?.length) query.whereNotIn(identity[0], [...baseline[table]]);
      if (placeholders.length) query.whereNotIn(identity[0], placeholders);
    });
    if (count) addFinding(made, { area, count, names: names.length ? names : await listedNames(knex, tenant, jobId, baseline, table, placeholders) });
  }
  return made;
}

async function listedNames(knex: Knex, tenant: string, jobId: string, baseline: TenantBaseline, table: string, placeholders: string[]): Promise<string[]> {
  const listed = LISTED.find(entry => entry.table === table);
  if (!listed) return [];
  const key = IDENTITIES[table][0];
  const names = await tenantDb(knex, tenant).table(table).whereNotIn(key, mappedBy(knex, tenant, jobId))
    .whereNotIn(key, [...(baseline[table] ?? []), ...placeholders]).orderBy(listed.name).limit(SAMPLE_NAMES).pluck(listed.name);
  return names.map(String);
}

/** The stored baseline of a job, or an empty one for a job that has not started writing. */
export async function loadBaseline(knex: Knex, tenant: string, jobId: string): Promise<TenantBaseline> {
  const row = await tenantDb(knex, tenant).table('migration_reports')
    .where({ migration_job_id: jobId, report_type: BASELINE_REPORT }).first('summary');
  const summary = typeof row?.summary === 'string' ? JSON.parse(row.summary) : row?.summary;
  return (summary?.rows ?? {}) as TenantBaseline;
}
