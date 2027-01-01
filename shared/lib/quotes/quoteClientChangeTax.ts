/**
 * What happens to a quote's line tax areas when its client changes.
 *
 * A recalculation saves the area it resolved into `quote_items.tax_region`, and
 * the next one reads any saved area as hand-picked. So on a client change an area
 * that belongs to the old client is cleared, to be resolved again for the new
 * one; any other area is kept. Both outcomes are reported.
 *
 * No rate logic: the tax engine resolves whatever area and location are left.
 * The save and the editor's preview both classify through here.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IQuoteTaxAreaChanges } from '@alga-psa/types';

export interface ClientTaxAreas {
  /** The client's own area and the area of every one of its locations, active or not. */
  areas: Set<string>;
  locationIds: Set<string>;
}

export interface ClientChangeTaxLine {
  id: string;
  is_discount?: boolean | null;
  tax_region?: string | null;
  location_id?: string | null;
}

export interface LineTaxAreaPlan {
  /** Lines, discounts included, whose saved area is the old client's and is cleared. */
  clearRegionIds: Set<string>;
  /** Lines sited at a location the new client does not own. */
  clearLocationIds: Set<string>;
  /** Non-discount lines among `clearRegionIds`, with the area each had. */
  released: Array<{ id: string; from: string }>;
  kept: IQuoteTaxAreaChanges['kept'];
}

/** True when `nextClientId` is supplied and names a different client (or none). */
export function isQuoteClientChange(
  savedClientId: string | null | undefined,
  nextClientId: string | null | undefined
): boolean {
  return nextClientId !== undefined
    && (nextClientId?.toLowerCase() ?? null) !== (savedClientId?.toLowerCase() ?? null);
}

export async function loadClientTaxAreas(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string | null | undefined
): Promise<ClientTaxAreas> {
  if (!clientId) return { areas: new Set(), locationIds: new Set() };

  const db = tenantDb(conn, tenant);
  const client = await db.table('clients').where({ client_id: clientId }).select('region_code').first();
  const locations = await db.table('client_locations')
    .where({ client_id: clientId })
    .select('location_id', 'region_code') as Array<{ location_id: string; region_code: string | null }>;

  return {
    areas: new Set(
      [client?.region_code as string | null | undefined, ...locations.map((location) => location.region_code)]
        .filter((code): code is string => Boolean(code))
    ),
    locationIds: new Set(locations.map((location) => location.location_id)),
  };
}

export function classifyLineTaxAreas(
  lines: ClientChangeTaxLine[],
  oldAreas: ReadonlySet<string>,
  newLocationIds: ReadonlySet<string>
): LineTaxAreaPlan {
  const plan: LineTaxAreaPlan = {
    clearRegionIds: new Set(),
    clearLocationIds: new Set(),
    released: [],
    kept: [],
  };

  for (const line of lines) {
    if (line.location_id && !newLocationIds.has(line.location_id)) {
      plan.clearLocationIds.add(line.id);
    }
    if (!line.tax_region) continue;

    if (oldAreas.has(line.tax_region)) {
      plan.clearRegionIds.add(line.id);
      if (line.is_discount !== true) plan.released.push({ id: line.id, from: line.tax_region });
    } else if (line.is_discount !== true) {
      plan.kept.push({ quote_item_id: line.id, tax_region: line.tax_region });
    }
  }

  return plan;
}

/** The report, once the released lines have been resolved for the new client. */
export function reportTaxAreaChanges(
  plan: LineTaxAreaPlan,
  resolvedRegionOf: (lineId: string) => string | null | undefined
): IQuoteTaxAreaChanges {
  return {
    changed: plan.released
      .map(({ id, from }) => ({ quote_item_id: id, from, to: resolvedRegionOf(id) ?? null }))
      .filter((change) => change.from !== change.to),
    kept: plan.kept,
  };
}

/**
 * Clear the old client's areas, and any location the new client does not own,
 * from a quote's saved lines. The caller recalculates afterwards.
 */
export async function releaseOldClientTaxAreas(
  trx: Knex.Transaction,
  tenant: string,
  input: { quoteId: string; oldClientId: string | null | undefined; newClientId: string | null | undefined }
): Promise<{ plan: LineTaxAreaPlan; clearedLocations: Array<{ quote_item_id: string; location_id: string }> }> {
  const db = tenantDb(trx, tenant);
  const oldClient = await loadClientTaxAreas(trx, tenant, input.oldClientId);
  const newClient = await loadClientTaxAreas(trx, tenant, input.newClientId);
  const lines = await db.table('quote_items')
    .where({ quote_id: input.quoteId })
    .orderBy('display_order', 'asc')
    .orderBy('created_at', 'asc')
    .select('quote_item_id as id', 'is_discount', 'tax_region', 'location_id') as ClientChangeTaxLine[];

  const plan = classifyLineTaxAreas(lines, oldClient.areas, newClient.locationIds);

  if (plan.clearRegionIds.size > 0) {
    await db.table('quote_items')
      .where({ quote_id: input.quoteId })
      .whereIn('quote_item_id', [...plan.clearRegionIds])
      .update({ tax_region: null });
  }
  if (plan.clearLocationIds.size > 0) {
    await db.table('quote_items')
      .where({ quote_id: input.quoteId })
      .whereIn('quote_item_id', [...plan.clearLocationIds])
      .update({ location_id: null });
  }

  return {
    plan,
    clearedLocations: lines
      .filter((line) => plan.clearLocationIds.has(line.id))
      .map((line) => ({ quote_item_id: line.id, location_id: line.location_id as string })),
  };
}
