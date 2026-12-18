import logger from '@alga-psa/core/logger';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { AMP_BILLING_TABLES, type AmpWorkspaceEntity } from '@alga-psa/migration-spec';
import { WORKSPACE_MAPPING } from './apply/workspaceMapping';
import type { WorkspaceExclude } from './workspaceExport';

/**
 * Billing tables AMP has no entity for. One that holds rows is declared by the
 * writer, and preflight refuses the transfer, so a tenant is never told that a
 * book of business arrived whole when part of it stayed behind.
 *
 * `workspaceTableCoverage.test.ts` reads the tenant table manifest and fails on
 * a table that is neither carried, listed here, nor reviewed as not billing.
 */
export const UNCARRIED_BILLING_TABLES: readonly string[] = [
  // Pricing a contract line or a service is billed with.
  'contract_line_buckets', 'contract_line_bucket_services', 'contract_line_prepaid_blocks', 'contract_line_block_issuances',
  'contract_line_service_defaults', 'contract_line_unit_pricing_revisions', 'contract_line_unit_pricing_revision_history',
  'contract_recurring_unit_adjustments', 'service_rate_tiers', 'catalog_price_book_staged_prices',
  'discounts', 'contract_line_discounts', 'contract_discount_assignments',
  // Reusable contract setup.
  'contract_templates', 'contract_template_lines', 'contract_template_line_terms', 'contract_template_line_services',
  'contract_template_line_service_configuration', 'contract_template_line_service_fixed_config',
  'contract_template_line_service_hourly_config', 'contract_template_line_service_usage_config',
  'contract_template_line_service_bucket_config', 'contract_template_line_fixed_config', 'contract_template_line_buckets',
  'contract_template_line_bucket_services', 'contract_template_line_prepaid_blocks', 'contract_template_line_defaults',
  'contract_template_services', 'contract_template_pricing_schedules', 'contract_template_price_sets',
  'contract_template_prices', 'contract_template_discount_copies',
  'contract_line_presets', 'contract_line_preset_services', 'contract_line_preset_fixed_config', 'contract_line_preset_prepaid_blocks',
  // Sources of future charges.
  'ticket_materials', 'project_materials', 'sales_orders', 'sales_order_lines',
  // How an invoice or a quote is laid out, and who may see it.
  'invoice_templates', 'invoice_template_assignments', 'template_sections', 'layout_blocks', 'conditional_display_rules',
  'quote_document_templates', 'quote_document_template_assignments',
  'billing_profile_contacts', 'client_portal_user_billing_profiles',
  // Evidence of tax set by an external system.
  'external_tax_imports',
];

/** Metered consumption AMP has no entity for; declared the same way. */
export const UNCARRIED_USAGE_TABLES: readonly string[] = [
  'usage_period_totals', 'usage_measurement_revisions', 'bucket_usage',
];

/** Tax rules without a tenant column of their own: the tenant is the rate's. They are absent from the tenant table manifest. */
export const UNCARRIED_PARENT_SCOPED_TABLES: Readonly<Record<string, string>> = {
  tax_holidays: 'tax_rate_id',
  tax_rate_thresholds: 'tax_rate_id',
  composite_tax_mappings: 'composite_tax_id',
};

/** Billing columns on records whose other fields do travel, and that have no AMP field. */
const UNCARRIED_BILLING_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  clients: ['invoice_template_id'],
};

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

/** Columns of a carried billing record that have no AMP field and are not left behind on purpose. */
export function uncarriedBillingColumns(entity: AmpWorkspaceEntity, columns: readonly string[]): string[] {
  const { key, columns: mapped } = WORKSPACE_MAPPING[entity];
  const known = new Set<string>([key, ...Object.values(mapped), ...COLUMNS_LEFT_BEHIND['*'], ...(COLUMNS_LEFT_BEHIND[entity] ?? [])]);
  return columns.filter(column => !known.has(column));
}

/** Declare every billing table and column of this tenant that holds data the package cannot carry. */
export async function declareUncarriedBilling(trx: Knex.Transaction, tenant: string, exclude: WorkspaceExclude): Promise<void> {
  const own = tenantDb(trx, tenant);
  const declare = (table: string, usage = false) => exclude('deferred',
    usage ? `${table} contains unsupported billing history.` : `${table} contains unsupported pricing records.`,
    { code: usage ? 'USAGE_HISTORY_UNSUPPORTED' : 'FINANCIAL_HISTORY_UNSUPPORTED', entity: table });
  for (const table of [...UNCARRIED_BILLING_TABLES, ...UNCARRIED_USAGE_TABLES]) {
    if (await trx.schema.hasTable(table) && await own.table(table).first('tenant')) declare(table, UNCARRIED_USAGE_TABLES.includes(table));
  }
  const rates: string[] = await own.table('tax_rates').pluck('tax_rate_id');
  for (const [table, column] of Object.entries(UNCARRIED_PARENT_SCOPED_TABLES)) {
    if (rates.length && await trx.schema.hasTable(table) && await own.parentScopedTable(table).whereIn(column, rates).first(column)) declare(table);
  }
  for (const [table, columns] of Object.entries(UNCARRIED_BILLING_COLUMNS)) {
    await declareColumns(table, table, [...columns]);
  }
  for (const entity of [...AMP_BILLING_TABLES, 'services', 'time_records'] as AmpWorkspaceEntity[]) {
    const { table } = WORKSPACE_MAPPING[entity];
    if (await trx.schema.hasTable(table)) await declareColumns(entity, table, uncarriedBillingColumns(entity, Object.keys(await trx(table).columnInfo())));
  }

  async function declareColumns(entity: string, table: string, columns: string[]) {
    if (!columns.length) return;
    const info = await trx(table).columnInfo();
    const query = own.table(table);
    // A product's own fields stay behind with the product, which is declared once.
    if (entity === 'services') query.where({ item_kind: 'service' });
    const held = await query.select(columns.filter(column => info[column]).map((column, index) =>
      trx.raw(info[column].type === 'boolean' ? 'bool_or(coalesce(??, false)) as ??' : 'bool_or(?? is not null) as ??', [column, `c${index}`]))).first();
    const set = columns.filter(column => info[column]).filter((_, index) => held?.[`c${index}`]);
    if (!set.length) return;
    // Column names are for the operator's log, as for fields a schema lacks.
    logger.warn('[tenant_export] billing columns have no AMP field', { entity, table, columns: set });
    exclude('deferred', `${entity} holds billing details this format does not carry.`, { code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity });
  }
}
