import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth/rbac';
import { tenantDb } from '@alga-psa/db';
import type { IRmaCase } from '@alga-psa/types';
import { createAssetReadContext, filterReadableAssets } from '@alga-psa/assets/lib/assetReadAuthorization';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { resolveClientReadScope } from '@alga-psa/authorization/clientReadScope';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { rmaCaseQuery } from '../rmaCaseQuery';
import { isAssetTracked } from './stateMachine';

/**
 * Read gate for RMA rows; read them through `readRmaCases`. RBAC: `warranty:read` OR the legacy `inventory:read`.
 * A caller with only the warranty grant sees client-asset claims only (stock-unit RMAs are inventory data). Rows
 * are narrowed to the caller's clients, and every row that references an asset is then dropped unless the caller
 * passes the asset's record-level read check, so a link or scan the user cannot open reveals nothing — not even
 * that the RMA exists.
 */
export async function resolveRmaReadScope(user: any): Promise<{ allowed: boolean; unitCases: boolean }> {
  const inventory = await hasPermission(user, 'inventory', 'read');
  const warranty = inventory ? true : await hasPermission(user, 'warranty', 'read');
  return { allowed: inventory || warranty, unitCases: inventory };
}

export async function filterReadableRmaCases<T extends Pick<IRmaCase, 'asset_id' | 'client_id' | 'returned_unit_id'>>(
  trx: Knex.Transaction,
  tenant: string,
  user: any,
  rows: readonly T[],
  scope: { unitCases: boolean }
): Promise<T[]> {
  const scoped = rows.filter((row) => scope.unitCases || isAssetTracked(row));
  const withAsset = scoped.filter((row) => row.asset_id);
  if (withAsset.length === 0) return [...scoped];
  const ctx = await createAssetReadContext(trx, tenant, user);
  // Check each asset against the client that owns it now: the case keeps the client it was opened for.
  const assets = await tenantDb(trx, tenant)
    .table('assets')
    .whereIn('asset_id', [...new Set(withAsset.map((row) => row.asset_id as string))])
    .select<Array<{ asset_id: string; client_id: string | null }>>('asset_id', 'client_id');
  // An asset with no row is not in `assets`, so its cases are dropped.
  const readable = await filterReadableAssets(trx, tenant, ctx, assets);
  const ok = new Set(readable.map((a) => a.asset_id));
  return scoped.filter((row) => !row.asset_id || ok.has(row.asset_id));
}

/**
 * Which cases this caller may read, as a predicate for any query over `rma_cases` that also joins `clients as c`.
 * Resolve once per request, inside the transaction. A scope that cannot be resolved throws.
 *
 * - A warranty-only caller (`unitCases: false`) reads client-asset claims only.
 * - Client scope (bundle rules and co-managed seats): a case with no client is in nobody's scope.
 * - Client rules on `asset` also apply to the case's client, so a user restricted by asset rules alone does not
 *   see other clients' cases that have no asset.
 *
 * This narrows by the case's own client only. The asset record check is `filterReadableRmaCases`.
 */
export async function createRmaReadNarrowing(
  trx: Knex.Transaction,
  tenant: string,
  user: any,
  scope: { unitCases: boolean }
): Promise<{ apply<T extends Knex.QueryBuilder>(query: T, alias?: string): T }> {
  const requestCache = new RequestLocalAuthorizationCache();
  const clientContext = await createClientScopeContext(trx, tenant, user, requestCache);
  const clients = await clientContext.narrowing('client', 'c');
  const assetClients = await resolveClientReadScope(trx, {
    tenant,
    user,
    resourceType: 'asset',
    // Only client templates survive in this scope, so the client column is the whole mapping.
    createAdapter: () => ({ applyAssignedUsers: (query) => query.whereRaw('1 = 0') }),
    requestCache,
  });

  return {
    // Synchronous on purpose: a knex builder is thenable, so returning one from an async function would run it.
    apply<T extends Knex.QueryBuilder>(query: T, alias = 'r'): T {
      if (!scope.unitCases) query.whereNull(`${alias}.returned_unit_id`);
      clients.apply(query);
      if (assetClients.narrowed) {
        query.andWhere(function narrowToAssetClients(this: Knex.QueryBuilder) {
          assetClients.applyWith(this, {
            clientColumn: `${alias}.client_id`,
            applyAssignedUsers: (builder) => builder.whereRaw('1 = 0'),
          });
        });
      }
      return query;
    },
  };
}

/**
 * The only way to read `rma_cases` rows for a user: narrow in SQL, then check each asset. `refine` adds the
 * caller's filters and order. It must not `limit` or `first`: rows are still dropped after the query.
 */
export async function readRmaCases(
  trx: Knex.Transaction,
  tenant: string,
  user: any,
  scope: { unitCases: boolean },
  refine: (query: Knex.QueryBuilder) => Knex.QueryBuilder
): Promise<IRmaCase[]> {
  const narrowing = await createRmaReadNarrowing(trx, tenant, user, scope);
  const rows = (await refine(narrowing.apply(rmaCaseQuery(trx, tenant)))) as IRmaCase[];
  return filterReadableRmaCases(trx, tenant, user, rows, scope);
}

/**
 * Stock units clients still owe back, soonest due first. The dead-units report and the dashboard both read this, so
 * they list the same cases.
 */
export function readDeadUnitsOwed(trx: Knex.Transaction, tenant: string, user: any): Promise<IRmaCase[]> {
  return readRmaCases(trx, tenant, user, { unitCases: true }, (query) =>
    query
      // Stock-unit track only: a warranty case in dead_unit_owed is a client-asset dead unit owed to the VENDOR,
      // not a stock unit owed by a client, and it has no unit/cost/product to report.
      .andWhere({ 'r.status': 'dead_unit_owed' })
      .whereNotNull('r.returned_unit_id')
      .orderBy('r.dead_unit_due_date', 'asc'),
  );
}
