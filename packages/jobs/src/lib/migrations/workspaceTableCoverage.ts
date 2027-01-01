import logger from '@alga-psa/core/logger';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { AMP_BILLING_TABLES, type AmpEntityType, type AmpWorkspaceEntity } from '@alga-psa/migration-spec';
import { mainStreamCommentSql } from '@alga-psa/shared/lib/commentAudience';
import { WORKSPACE_MAPPING } from './apply/workspaceMapping';
import { ACCEPTABLE_AREAS, BLOCKING_AREAS, RECORD_AREAS, STAY_BEHIND_REASONS, UNCARRIED_DETAIL_LABELS, type BillingDetail, type UncarriedDetail } from './uncarriedRecords';
import { UNDECIDED_TENANT_SETTINGS } from './workspaceSettings';
import { notCarriedId } from './transferBlockers';
import { ownRows } from './ownRows';
import './unregisteredTables';
import type { WorkspaceExclude } from './workspaceExport';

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
  organizations: { table: 'clients', details: { automatic_invoicing: ['auto_invoice'], inbound_defaults: ['inbound_ticket_defaults_id'] } },
  contacts: { table: 'contacts', details: { inbound_defaults: ['inbound_ticket_defaults_id'] } },
  // The contact group a ticket is shared with stays behind with the groups.
  tickets: { table: 'tickets', details: { bundle: ['master_ticket_id', 'duplicated_from_ticket_id'], portal: ['contact_group_id'] } },
  // So does the choice to keep a board's tickets from them. The column defaults to true, so only a board with it off counts.
  work_boards: { table: 'boards', details: { contact_group_sharing: ['use_client_default_contact_group'] } },
  ticket_comments: { table: 'comments', details: { scheduled_publication: ['publish_state'] } },
  assets: { table: 'assets', details: { asset_holder: ['holder_id'] } },
  calendar_entries: { table: 'schedule_entries', details: { work_link: ['work_item_type'], calendar: ['calendar_id'] } },
  // Opportunities stay at the source, and so does the link to one.
  interactions: { table: 'interactions', details: { opportunity: ['opportunity_id'] } },
  quotes: { table: 'quotes', details: { opportunity: ['opportunity_id'] } },
  // Check-outs, loans and the custody of an asset stay at the source; what they did to the stock travels.
  inventory_movements: { table: 'stock_movements', details: { check_out: ['source_doc_id'] } },
  returns: { table: 'rma_cases', details: { check_out: ['custody_id'] } },
  // Which template a generated PDF was made from. The file itself travels.
  documents: { table: 'documents', details: { document_template: ['source_template_id', 'source_template_version'] } },
  // Whether Xero assigns the number (alga-2026-0002746). The Xero connection does not travel, so a restored
  // invoice is always numbered by Alga: one that was still waiting for Xero's number keeps its provisional number
  // and arrives with the default source `alga`, never as `pending_external` (which no destination could settle).
  invoices: { table: 'invoices', details: { invoice_numbering: ['invoice_number_source'] } },
  workspaces: { table: 'tenant_settings', details: { settings: ['settings'] } },
  checklist_rules: { table: 'checklist_template_apply_rules', details: { service_request: ['service_request_definition_id', 'where'] } },
};
/** Entities older packages declare details of, all of which this build carries. */
const DETAILS_CARRIED_SINCE: readonly AmpEntityType[] = [
  'locations', 'people', 'work_statuses', 'work_priorities', 'projects', 'project_phases', 'work_items', 'time_sheets', 'appointments',
  'knowledge_articles', 'workflow_definitions', 'workflow_task_types', 'teams', 'ticket_checklists', 'service_targets', 'time_change_requests', 'availability',
  'billing_profiles', 'document_links', 'interaction_kinds', 'service_types', 'checklist_templates', 'time_rules', 'asset_network_devices', 'asset_printers'];

/** Documents whose named values travel as custom field values, without the parts that have a place of their own. `watch_list` repeats `ticket_watchers`, which is declared. */
export const CUSTOM_FIELD_DOCUMENTS = {
  organizations: { table: 'clients', key: 'client_id', fields: "properties::jsonb - 'phone'" },
  tickets: { table: 'tickets', key: 'ticket_id', fields: "attributes::jsonb - 'description' - 'source_category' - 'watch_list'" },
} as const;

/** Columns part of which travels: only what is left of one counts. */
export const REMAINDERS: Readonly<Record<string, string>> = {
  'comments.publish_state': "publish_state = 'scheduled'",
  // Tickets and project tasks are linked by an AMP reference; an ad-hoc entry has nothing to link.
  'schedule_entries.work_item_type': "work_item_id is not null and lower(work_item_type) not in ('ticket', 'project_task', 'project task', 'ad_hoc')",
  // Every other origin is an AMP reference.
  'stock_movements.source_doc_id': "source_doc_id is not null and source_doc_type in ('checkout', 'loan')",
  'tenant_settings.settings': UNDECIDED_TENANT_SETTINGS,
  'checklist_template_apply_rules.where': `"where"::text like '%"service_request_definition_id"%'`,
};

/** Declarations the operator's preflight accepts when its operator does; it refuses any other omission. */
export const ACCEPTABLE_EXCLUSIONS: ReadonlySet<string> = new Set([
  ...[...RECORD_AREAS].map(area => notCarriedId('records', area)),
  ...[...Object.keys(UNCARRIED_DETAILS), ...DETAILS_CARRIED_SINCE].map(entity => notCarriedId('details', entity)),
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
  // Made again from what the price names.
  contract_template_prices: ['slot_key'],
  usage_records: ['request_id'],
  usage_period_totals: ['request_id'],
  unit_pricing_revisions: ['idempotency_key', 'request_fingerprint'],
  assignment_unit_pricing_revisions: ['idempotency_key', 'request_fingerprint'],
  // The low-balance alert that asked for the block.
  prepaid_block_issuances: ['alert_id'],
  // The emailed link that was used; its token is never exported.
  quote_decisions: ['link_id'],
  // What a provider's feed is known by here. What depends on it is declared by count; a rule names it in words (`marketplaceRecords`).
  marketplace_supplier_offers: ['connection_id', 'external_identity_id'],
  marketplace_offer_costs: ['connection_id', 'observation_id'],
  marketplace_quantity_links: ['subject_mapping_id'],
  // Only an acknowledged issue says who acknowledged it, and that one is still open.
  marketplace_reconciliation_issues: ['subject_mapping_id', 'connection_id', 'source_id', 'acknowledged_at', 'acknowledged_by', 'acknowledged_reason'],
  marketplace_invoice_evidence_segments: ['subject_mapping_id', 'observation_ids', 'share_ids'],
  marketplace_renewal_rules: ['connection_id', 'subject_mapping_id', 'external_identity_id'],
};

/** The name an admin knows an uncarried billing column by. The database suite fails when a column has none. */
export const BILLING_DETAIL_OF: Readonly<Record<string, BillingDetail>> = {
  refund_origin_leg_id: 'refund_origin',
  // Contract line repair. Losing any of these changes what the restored line bills, so a tenant that
  // holds one is declared rather than restored with the column's default.
  usage_pool_only: 'contract_line_repair',
  bucket_membership_only: 'contract_line_repair',
  repair_effective_from: 'contract_line_repair',
  hourly_rate_explicit_zero: 'contract_line_repair',
};

/** Columns of a carried billing record that have no AMP field, are not left behind on purpose and are not an acceptable detail. */
export function uncarriedBillingColumns(entity: AmpWorkspaceEntity, columns: readonly string[]): string[] {
  const { key, columns: mapped } = WORKSPACE_MAPPING[entity];
  const known = new Set<string>([key, ...Object.values(mapped), ...COLUMNS_LEFT_BEHIND['*'], ...(COLUMNS_LEFT_BEHIND[entity] ?? []),
    ...Object.values(UNCARRIED_DETAILS[entity]?.details ?? {}).flat()]);
  return columns.filter(column => !known.has(column));
}

const stayBehindReason = (area: string): string => Object.hasOwn(STAY_BEHIND_REASONS, area) ? ` ${STAY_BEHIND_REASONS[area as keyof typeof STAY_BEHIND_REASONS]}` : '';

/** Declare every table and column of this tenant that holds data the package cannot carry. */
export async function declareUncarriedData(trx: Knex.Transaction, tenant: string, exclude: WorkspaceExclude): Promise<void> {
  const own = tenantDb(trx, tenant);
  const holdsRows = async (table: string) => {
    if (!await trx.schema.hasTable(table)) return false;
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
      { code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity: area });
  }
  for (const entity of [...AMP_BILLING_TABLES, 'services', 'time_records'] as AmpWorkspaceEntity[]) {
    const { table } = WORKSPACE_MAPPING[entity];
    if (await trx.schema.hasTable(table)) await declareBillingColumns(entity, table, uncarriedBillingColumns(entity, Object.keys(await trx(table).columnInfo())));
  }
  for (const [area, { label, tables }] of Object.entries(ACCEPTABLE_AREAS)) {
    if (await heldTables(area, tables)) exclude('deferred', `${label}: these records are not part of this export.${stayBehindReason(area)}`, { code: 'RECORDS_NOT_CARRIED', entity: area });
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
    const query = ownRows(own, table);
    // A deleted comment is not exported, so nothing of it is missing.
    if (entity === 'ticket_comments') query.whereNull('deleted_at').whereRaw('?', [mainStreamCommentSql(trx, 'comments')]);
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
