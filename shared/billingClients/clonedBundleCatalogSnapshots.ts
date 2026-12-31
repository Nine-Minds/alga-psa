import type { Knex } from 'knex';
import { toCalendarDateString } from '@alga-psa/core';
import { tenantDb } from '@alga-psa/db';
import { BundledServiceRateNotAllowedError } from './bundledServiceRateError';
import { onlyPublishedPriceBookRows, priceBookCreatedCatalogItemIds } from './publishedCatalogPrices';
import { resolveMemberRate, type ServicePriceRateRow } from './resolveFixedLineRate';

/**
 * A wizard template with no line price stores the catalog price of the day as
 * each bundled member's `custom_rate`. Billing never reads that number: it
 * prices such a bundle from the catalog. So when a clone leaves a Fixed line
 * with no line rate and its members carry those snapshots, they are cleared and
 * nothing is stored in their place. The line keeps following the catalog, and a
 * later copy of it is not refused for holding an ignored rate.
 *
 * A stored rate that is not a recognisable catalog price for its service, in the
 * contract's currency, is a price somebody chose, and the clone is refused: a
 * fixed-mode default, any published dated price, or the legacy `default_rate`
 * where billing would fall back to it. Template clones only: a live line copy
 * that holds an ignored rate stays refused by `bundledServiceRateRule`.
 */
export async function clearClonedBundleCatalogSnapshots(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
): Promise<void> {
  const db = tenantDb(trx, tenant);
  const line = await db.table('contract_lines')
    .where({ contract_line_id: contractLineId })
    .first('contract_line_type', 'custom_rate', 'contract_id', 'start_date');
  if (!line || line.contract_line_type !== 'Fixed' || line.custom_rate != null) return;

  // The members billing prices the bundle from (`queryFixedChargeLineServices`).
  const query = db.table('contract_line_service_configuration as cfg');
  db.tenantJoin(query, 'contract_line_services as cls', 'cfg.contract_line_id', 'cls.contract_line_id', {
    on(join) {
      join.andOn('cls.service_id', '=', 'cfg.service_id');
    },
  });
  db.tenantJoin(query, 'service_catalog as sc', 'cfg.service_id', 'sc.service_id');
  db.tenantJoin(query, 'contract_line_service_fixed_config as fc', 'cfg.config_id', 'fc.config_id', {
    type: 'left',
  });
  const rows = await query
    .where({ 'cfg.contract_line_id': contractLineId, 'cfg.configuration_type': 'Fixed' })
    .whereNot('sc.item_kind', 'product')
    .orderBy('sc.service_name', 'asc')
    .select(
      'cfg.config_id',
      'cfg.service_id',
      'cfg.custom_rate as configuration_custom_rate',
      'cls.custom_rate as service_line_custom_rate',
      'sc.service_name',
      'sc.item_kind',
      'sc.default_rate',
      'fc.base_rate',
      'fc.pricing_basis',
    );
  const members = rows.filter((row: any) => row.pricing_basis !== 'unit');
  const storedRates = (member: any): number[] =>
    [member.configuration_custom_rate, member.service_line_custom_rate]
      .filter((rate) => rate != null)
      .map(Number);
  // A bundle holding no snapshot is left to follow the catalog, as before. One
  // that already has a base_rate is priced from it, and the rule judges the rest.
  if (members.some((member: any) => member.base_rate != null)) return;
  if (!members.some((member: any) => storedRates(member).length > 0)) return;

  const serviceIds: string[] = members.map((member: any) => member.service_id);
  const contract = await db.table('contracts')
    .where({ contract_id: line.contract_id })
    .first('currency_code');
  const settings = await db.table('default_billing_settings').first('default_currency_code');
  const tenantDefaultCurrency = String(settings?.default_currency_code ?? '').trim() || 'USD';
  const currency = String(contract?.currency_code ?? '').trim() || tenantDefaultCurrency;

  // Billing falls back to a legacy `default_rate` only while the service has no
  // price in effect, so that is asked where the line starts, the earliest date it
  // can be billed. A draft's assignment is still inactive; its start counts too.
  const assignment = await db.table('client_contracts')
    .where({ contract_id: line.contract_id })
    .orderBy([{ column: 'is_active', order: 'desc' }, { column: 'start_date', order: 'asc' }])
    .first('start_date');
  const assignmentStart = toCalendarDateString(assignment?.start_date as string | Date | null)
    ?? new Date().toISOString().slice(0, 10);
  const lineStart = toCalendarDateString(line.start_date as string | Date | null);
  const start = lineStart && lineStart > assignmentStart ? lineStart : assignmentStart;

  const catalogPrices = (await onlyPublishedPriceBookRows(db.table('service_prices'), 'service_prices')
    .whereIn('service_id', serviceIds)
    .select('price_id', 'service_id', 'currency_code', 'rate', 'effective_date', 'created_at', 'display_order', 'is_retired')
  ) as ServicePriceRateRow[];
  const priceBookCreated = await priceBookCreatedCatalogItemIds(trx, tenant, serviceIds);
  const modeDefaults = await db.table('service_catalog_mode_defaults')
    .where({ billing_mode: 'fixed', currency_code: currency })
    .whereIn('service_id', serviceIds)
    .select('service_id', 'rate');

  for (const member of members as any[]) {
    const catalogRates = new Set<number>();
    for (const row of [...modeDefaults, ...catalogPrices.filter((price) => price.currency_code === currency)]) {
      if (row.service_id === member.service_id) catalogRates.add(Math.round(Number(row.rate)));
    }
    const billedAtStart = resolveMemberRate(
      { period: { start, end: start }, currency, revisions: [], catalogPrices, tenantDefaultCurrency },
      {
        service_id: member.service_id,
        config_id: member.config_id,
        item_kind: member.item_kind,
        default_rate: member.default_rate,
        legacy_catalog_rate_eligible: !priceBookCreated.has(String(member.service_id)),
      },
    ).rateCents;
    if (billedAtStart !== null) catalogRates.add(billedAtStart);
    if (storedRates(member).some((rate) => !catalogRates.has(rate))) {
      throw new BundledServiceRateNotAllowedError(member.service_name);
    }
  }

  for (const table of ['contract_line_service_configuration', 'contract_line_services']) {
    await db.table(table)
      .where({ contract_line_id: contractLineId })
      .whereIn('service_id', serviceIds)
      .update({ custom_rate: null });
  }
}
