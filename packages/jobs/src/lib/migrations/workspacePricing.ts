import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

// Child rows are owned by a single configuration. Their identities never
// escape that parent. No table name or column name comes from the archive.
export const pricingTables = {
  contract_line_service_fixed_config: ['base_rate', 'pricing_basis', 'rate_provenance', 'base_rate_basis'],
  contract_line_service_hourly_config: ['minimum_billable_time', 'round_up_to_nearest', 'enable_overtime', 'overtime_rate', 'overtime_threshold', 'enable_after_hours_rate', 'after_hours_multiplier'],
  contract_line_service_hourly_configs: ['hourly_rate', 'minimum_billable_time', 'round_up_to_nearest'],
  contract_line_service_bucket_config: ['total_minutes', 'overage_rate', 'allow_rollover', 'billing_period'],
  contract_line_service_usage_config: ['unit_of_measure', 'enable_tiered_pricing', 'minimum_usage', 'base_rate', 'measurement_mode', 'unit_code'],
  user_type_rates: ['user_type', 'rate'],
  contract_line_service_rate_tiers: ['min_quantity', 'max_quantity', 'rate'],
};

export async function readPricing(db: Knex, tenant: string, configId: string) {
  const pricing: Record<string, unknown[]> = {};
  for (const [table, fields] of Object.entries(pricingTables)) {
    const query = tenantDb(db, tenant).table(table).where({ config_id: configId }).select(fields);
    if (table.endsWith('_tiers')) query.orderBy('min_quantity');
    if (table === 'user_type_rates') query.orderBy('user_type');
    pricing[table] = await query;
  }
  return JSON.stringify({ pricing });
}

export function pricingRows(extension: unknown) {
  const pricing = JSON.parse(String(extension))?.pricing;
  if (!pricing || Object.keys(pricing).length !== Object.keys(pricingTables).length) throw new Error('Incomplete service pricing');
  return Object.entries(pricingTables).map(([table, fields]) => {
    const rows: Record<string, unknown>[] = pricing[table];
    if (!Array.isArray(rows) || rows.some(row => !row || Object.keys(row).length !== fields.length ||
      fields.some(key => !Object.hasOwn(row, key) || (row[key] !== null && !['boolean', 'number', 'string'].includes(typeof row[key]))))) {
      throw new Error(`Unsupported service pricing fields for ${table}`);
    }
    return { table, rows };
  });
}
