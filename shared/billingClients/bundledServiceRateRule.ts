import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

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
 */
export const BUNDLED_SERVICE_RATE_NOT_ALLOWED_CODE = 'BUNDLED_SERVICE_RATE_NOT_ALLOWED';

export const BUNDLED_SERVICE_RATE_NOT_ALLOWED_KEY =
  'msp/contract-lines:errors.line.bundledServiceRateNotAllowed';

export class BundledServiceRateNotAllowedError extends Error {
  readonly code = BUNDLED_SERVICE_RATE_NOT_ALLOWED_CODE;
  readonly statusCode = 400;

  constructor(readonly serviceName: string) {
    super(
      `"${serviceName}" is part of a fixed-fee bundle, so it cannot have its own custom rate. The price of a bundle is set on the contract line.`,
    );
    this.name = 'BundledServiceRateNotAllowedError';
  }
}

/** Cross-bundle safe check, as `isContractLineTimingNotAllowedError`. */
export function isBundledServiceRateNotAllowedError(
  error: unknown,
): error is BundledServiceRateNotAllowedError {
  return (
    error instanceof BundledServiceRateNotAllowedError
    || (
      typeof error === 'object'
      && error !== null
      && (error as { code?: unknown }).code === BUNDLED_SERVICE_RATE_NOT_ALLOWED_CODE
    )
  );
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
  const db = tenantDb(knex, tenant);
  const line = await db.table('contract_lines')
    .where({ contract_line_id: contractLineId })
    .first('contract_line_type', 'custom_rate');
  if (!line || line.contract_line_type !== 'Fixed' || line.custom_rate != null) return;

  const query = db.table('contract_line_service_configuration as cfg');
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
  if (serviceIds) query.whereIn('cfg.service_id', [...serviceIds]);

  const ignored = await query
    .where({ 'cfg.contract_line_id': contractLineId, 'cfg.configuration_type': 'Fixed' })
    .whereNot('sc.item_kind', 'product')
    .whereNull('fc.base_rate')
    .where((builder) => builder.whereNull('fc.pricing_basis').orWhereNot('fc.pricing_basis', 'unit'))
    .where((builder) => builder.whereNotNull('cfg.custom_rate').orWhereNotNull('cls.custom_rate'))
    .orderBy('sc.service_name', 'asc')
    .first('sc.service_name');

  if (ignored) {
    throw new BundledServiceRateNotAllowedError(ignored.service_name);
  }
}
