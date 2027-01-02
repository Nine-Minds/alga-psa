import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  BundledServiceRateNotAllowedError,
  type IgnoredBundledServiceRate,
} from './bundledServiceRateError';

export * from './bundledServiceRateError';

/**
 * The one place that knows when a custom rate on a fixed-fee line's service is a
 * price nobody will ever bill.
 *
 * A bundle is priced by its line (`resolveFixedPlanLevelBaseRate`: line rate,
 * then the members' `base_rate`, then the catalog), never by a member's
 * `custom_rate`. So a bundled member may carry one only when the line has a rate
 * (authoring stores each member's share of it there) or the member has its own
 * `base_rate`. Per-unit members (`custom_rate` is their unit rate), products
 * (billed outside the bundle) and non-Fixed lines are not bundle members.
 *
 * Writers call `assertBundledServiceRatesAreBilled` AFTER their rows are written,
 * on the same transaction, so the refusal rolls back the whole write. Call it
 * only when the write sets or copies a custom rate: an edit that leaves the rate
 * alone is not refused.
 *
 * Rows written before that rule may still hold such a price. Listing, clearing
 * and refusing them all go through `listIgnoredBundledServiceRates`.
 */
export interface ListIgnoredBundledServiceRatesOptions {
  /** Narrows the result to these services. */
  serviceIds?: readonly string[];
  /** Answer for the state after the line rate is cleared. */
  assumeLineRateCleared?: boolean;
  /** Answer for the state after the members' `base_rate` is cleared (reset to standard). */
  assumeBaseRatesCleared?: boolean;
}

const toCents = (value: unknown): number | null => (value == null ? null : Number(value));

/**
 * The bundled members of these lines whose custom rate no billed price sits
 * above, keyed by contract line and ordered by service name. Lines without any
 * are omitted.
 */
export async function listIgnoredBundledServiceRates(
  knex: Knex | Knex.Transaction,
  tenant: string,
  contractLineIds: readonly string[],
  options: ListIgnoredBundledServiceRatesOptions = {},
): Promise<Map<string, IgnoredBundledServiceRate[]>> {
  const result = new Map<string, IgnoredBundledServiceRate[]>();
  if (contractLineIds.length === 0) return result;

  const db = tenantDb(knex, tenant);
  const query = db.table('contract_line_service_configuration as cfg');
  db.tenantJoin(query, 'contract_lines as cl', 'cfg.contract_line_id', 'cl.contract_line_id');
  db.tenantJoin(query, 'service_catalog as sc', 'cfg.service_id', 'sc.service_id');
  db.tenantJoin(query, 'contract_line_service_fixed_config as fc', 'cfg.config_id', 'fc.config_id', {
    type: 'left',
  });
  db.tenantJoin(query, 'contract_line_services as cls', 'cfg.contract_line_id', 'cls.contract_line_id', {
    type: 'left',
    on(join) {
      join.andOn('cls.service_id', '=', 'cfg.service_id');
    },
  });
  if (options.serviceIds) query.whereIn('cfg.service_id', [...options.serviceIds]);
  if (!options.assumeLineRateCleared) query.whereNull('cl.custom_rate');
  if (!options.assumeBaseRatesCleared) query.whereNull('fc.base_rate');

  const rows: any[] = await query
    .whereIn('cfg.contract_line_id', [...contractLineIds])
    .where({ 'cl.contract_line_type': 'Fixed', 'cfg.configuration_type': 'Fixed' })
    .whereNot('sc.item_kind', 'product')
    .where((builder) => builder.whereNull('fc.pricing_basis').orWhereNot('fc.pricing_basis', 'unit'))
    .where((builder) => builder.whereNotNull('cfg.custom_rate').orWhereNotNull('cls.custom_rate'))
    .orderBy('sc.service_name', 'asc')
    .orderBy('cfg.service_id', 'asc')
    .select(
      'cfg.contract_line_id',
      'cfg.service_id',
      'cfg.config_id',
      'sc.service_name',
      'cfg.custom_rate as config_rate',
      'cls.custom_rate as membership_rate',
    );

  for (const row of rows) {
    const lineId = String(row.contract_line_id);
    const list = result.get(lineId) ?? [];
    list.push({
      serviceId: String(row.service_id),
      serviceName: row.service_name,
      configId: String(row.config_id),
      configRateCents: toCents(row.config_rate),
      membershipRateCents: toCents(row.membership_rate),
    });
    result.set(lineId, list);
  }
  return result;
}

/** True when what the user was shown is exactly what is stored now. */
export function sameIgnoredBundledServiceRates(
  shown: readonly IgnoredBundledServiceRate[],
  current: readonly IgnoredBundledServiceRate[],
): boolean {
  const key = (rate: IgnoredBundledServiceRate) =>
    [rate.serviceId, rate.configId, rate.configRateCents, rate.membershipRateCents].join('|');
  const currentKeys = new Set(current.map(key));
  return shown.length === current.length && shown.every((rate) => currentKeys.has(key(rate)));
}

/**
 * Clears both custom-rate columns for exactly these members. The caller holds
 * the transaction and has checked `rates` against the current list.
 */
export async function clearIgnoredBundledServiceRates(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  rates: readonly IgnoredBundledServiceRate[],
): Promise<void> {
  if (rates.length === 0) return;
  const db = tenantDb(trx, tenant);
  await db.table('contract_line_service_configuration')
    .where({ contract_line_id: contractLineId })
    .whereIn('config_id', rates.map((rate) => rate.configId))
    .update({ custom_rate: null });
  await db.table('contract_line_services')
    .where({ contract_line_id: contractLineId })
    .whereIn('service_id', rates.map((rate) => rate.serviceId))
    .update({ custom_rate: null });
}

/**
 * Throws when a bundled member of the line holds a custom rate that no billed
 * price sits above. `serviceIds` narrows the check to the services being
 * written; omit it when the whole line was just created.
 */
export async function assertBundledServiceRatesAreBilled(
  knex: Knex | Knex.Transaction,
  tenant: string,
  contractLineId: string,
  serviceIds?: readonly string[],
): Promise<void> {
  const ignored = (
    await listIgnoredBundledServiceRates(knex, tenant, [contractLineId], { serviceIds })
  ).get(contractLineId);
  if (ignored) {
    throw new BundledServiceRateNotAllowedError(ignored[0].serviceName);
  }
}
