import type { Knex } from 'knex';
import { toCalendarDateString } from '@alga-psa/core';
import { tenantDb } from '@alga-psa/db';
import { BundledServiceRateNotAllowedError } from './bundledServiceRateError';
import { loadBilledClientCadenceRecurringPeriods } from './billedClientCadenceRecurringPeriods';
import { fixedMemberRateProvenance, resolveFixedMemberRatePair } from './fixedMemberRate';
import { onlyPublishedPriceBookRows, priceBookCreatedCatalogItemIds } from './publishedCatalogPrices';
import { resolveMemberRate, type ServicePriceRateRow } from './resolveFixedLineRate';

/**
 * A wizard template with no line price stores the catalog price of the day as
 * each bundled member's `custom_rate`. Billing never reads that number: it
 * prices such a bundle from the catalog. So when a clone leaves a Fixed line
 * with no line rate and its members carry those snapshots, the price billing
 * would use for the line's first period is saved as each member's `base_rate`
 * (per unit, so quantity multiplies as it does for a catalog price) and the
 * snapshots are dropped. The first invoice is the same; later catalog changes
 * no longer reach the line.
 *
 * A stored rate that is not a recognisable catalog price is a price somebody
 * chose, and the clone is refused. Template clones only: a live line copy that
 * holds an ignored rate stays refused by `bundledServiceRateRule`.
 */
export async function saveCatalogRatesForClonedBundle(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
): Promise<void> {
  const db = tenantDb(trx, tenant);
  const line = await db.table('contract_lines')
    .where({ contract_line_id: contractLineId })
    .first('contract_line_type', 'custom_rate', 'contract_id', 'cadence_owner', 'start_date');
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
      'cfg.quantity as configuration_quantity',
      'cfg.custom_rate as configuration_custom_rate',
      'cls.quantity as service_quantity',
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
    .first('currency_code', 'owner_client_id');
  const settings = await db.table('default_billing_settings').first('default_currency_code');
  const tenantDefaultCurrency = String(settings?.default_currency_code ?? '').trim() || 'USD';
  const currency = String(contract?.currency_code ?? '').trim() || tenantDefaultCurrency;
  const asOf = await firstBilledPeriodStart(trx, tenant, contractLineId, line, contract?.owner_client_id ?? null);

  const catalogPrices = (await onlyPublishedPriceBookRows(db.table('service_prices'), 'service_prices')
    .whereIn('service_id', serviceIds)
    .select('price_id', 'service_id', 'currency_code', 'rate', 'effective_date', 'created_at', 'display_order', 'is_retired')
  ) as ServicePriceRateRow[];
  const priceBookCreated = await priceBookCreatedCatalogItemIds(trx, tenant, serviceIds);
  const modeDefaults = await db.table('service_catalog_mode_defaults')
    .where({ billing_mode: 'fixed', currency_code: currency })
    .whereIn('service_id', serviceIds)
    .select('service_id', 'rate');

  const priced = members.map((member: any) => ({
    member,
    billedRate: resolveMemberRate(
      { period: { start: asOf, end: asOf }, currency, revisions: [], catalogPrices, tenantDefaultCurrency },
      {
        service_id: member.service_id,
        config_id: member.config_id,
        item_kind: member.item_kind,
        default_rate: member.default_rate,
        legacy_catalog_rate_eligible: !priceBookCreated.has(String(member.service_id)),
      },
    ).rateCents,
  }));

  for (const { member, billedRate } of priced) {
    const catalogRates = new Set<number>(billedRate === null ? [] : [billedRate]);
    for (const row of [...modeDefaults, ...catalogPrices.filter((price) => price.currency_code === currency)]) {
      if (row.service_id === member.service_id) catalogRates.add(Math.round(Number(row.rate)));
    }
    if (storedRates(member).some((rate) => !catalogRates.has(rate))) {
      throw new BundledServiceRateNotAllowedError(member.service_name);
    }
  }

  // A member billing has no price for adds nothing today; it is saved as 0 so
  // that no member drops out of the sum. A bundle that sums to 0 is blocked at
  // invoicing as unpriceable and must stay so, not become a $0 line.
  const total = priced.reduce((sum, { member, billedRate }) => {
    const quantity = Number(member.configuration_quantity ?? member.service_quantity ?? 1) || 1;
    return sum + Math.round((billedRate ?? 0) * quantity);
  }, 0);

  for (const { member, billedRate } of priced) {
    if (total !== 0) {
      const rate = resolveFixedMemberRatePair({ base_rate: billedRate ?? 0, base_rate_basis: 'per_unit' });
      const values = { ...rate, pricing_basis: 'bundle', rate_provenance: fixedMemberRateProvenance(rate) };
      // Bound timestamp: Citus rejects non-IMMUTABLE functions in the DO UPDATE SET of distributed upserts.
      const now = new Date().toISOString();
      await db.table('contract_line_service_fixed_config')
        .insert({ tenant, config_id: member.config_id, ...values, created_at: now, updated_at: now })
        .onConflict(['tenant', 'config_id'])
        .merge({ ...values, updated_at: now });
    }
    for (const table of ['contract_line_service_configuration', 'contract_line_services']) {
      await db.table(table)
        .where({ contract_line_id: contractLineId, service_id: member.service_id })
        .update({ custom_rate: null });
    }
  }
}

/**
 * The date billing prices the line's first service period at: the later of the
 * assignment and line starts, and on client cadence no earlier than what the
 * contract has already been billed through.
 */
async function firstBilledPeriodStart(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  line: { contract_id: string; cadence_owner: string | null; start_date: unknown },
  clientId: string | null,
): Promise<string> {
  // A draft's assignment is still inactive; its start is what will be billed.
  const assignment = await tenantDb(trx, tenant).table('client_contracts')
    .where({ contract_id: line.contract_id })
    .orderBy([{ column: 'is_active', order: 'desc' }, { column: 'start_date', order: 'asc' }])
    .first('start_date');
  const assignmentStart = toCalendarDateString(assignment?.start_date as string | Date | null)
    ?? new Date().toISOString().slice(0, 10);
  const lineStart = toCalendarDateString(line.start_date as string | Date | null);
  const start = lineStart && lineStart > assignmentStart ? lineStart : assignmentStart;
  if ((line.cadence_owner ?? 'client') !== 'client' || !clientId) return start;

  // The contract's latest billed end. `loadClientCadenceLineRules` can start a
  // line earlier when billing profiles put lines on different cycles; it reads
  // `clients`, which callers of the template clone are not authorized to do.
  const billed = await loadBilledClientCadenceRecurringPeriods(trx, { tenant, clientId });
  return billed
    .filter((row) => row.contract_id === line.contract_id)
    .map((row) => toCalendarDateString(row.service_period_end as string | Date | null))
    .reduce<string>((latest, end) => (end && end > latest ? end : latest), start);
}
