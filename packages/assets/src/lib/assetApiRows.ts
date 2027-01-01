import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { hydrateAssetIdentityDetails, type HydrateAssetIdentityOptions } from './assetIdentityDerivation';

/** What the REST API selects for an asset of a collection: the given asset columns with client, vendor and warranty status. */
export function selectAssetApiColumns(
  query: Knex.QueryBuilder, knex: Knex | Knex.Transaction, tenant: string, columns: readonly string[],
): Knex.QueryBuilder {
  const db = tenantDb(knex, tenant);
  db.tenantJoin(query, 'clients', 'assets.client_id', 'clients.client_id', { type: 'left' });
  db.tenantJoin(query, 'vendors', 'assets.vendor_id', 'vendors.vendor_id', { type: 'left' });
  return query.select(
    ...columns,
    'clients.client_name',
    'vendors.vendor_name',
    knex.raw(`
      CASE
        WHEN assets.warranty_end_date IS NULL THEN 'no_warranty'
        WHEN assets.warranty_end_date < NOW() THEN 'expired'
        WHEN assets.warranty_end_date < NOW() + INTERVAL '30 days' THEN 'expiring_soon'
        ELSE 'active'
      END as warranty_status
    `),
  );
}

/** Adds each asset's owner, holder and physical location. */
export async function withAssetIdentity(
  knex: Knex | Knex.Transaction, tenant: string, assets: any[], options: HydrateAssetIdentityOptions,
): Promise<Array<Record<string, any>>> {
  const identity = await hydrateAssetIdentityDetails(knex, tenant, assets, options);
  return assets.map((asset) => ({ ...asset, ...(identity.get(asset.asset_id) ?? {}) }));
}
