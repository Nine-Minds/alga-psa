/**
 * Which clients' site audits may this internal user see?
 *
 * Audits are client-keyed, and a client-restricted internal user (a bundle with
 * a `same_client` / `client_portfolio` / `selected_clients` rule, or a closed
 * bundle that never names `client`) must not read, open or share another
 * client's run. The audit list and detail had no such limit, so this resolves
 * the caller's client read scope once — the same `resolveClientReadScope`
 * primitive the reporting layer's own scope is built on, against the `client`
 * resource — and hands back two things: the in-scope client ids as a plain
 * `whereIn`, and a yes/no for one client id.
 *
 * The ids are plucked eagerly inside the caller's connection rather than left
 * as a correlated subquery: Citus refuses to push a correlated EXISTS down onto
 * a distributed table, which is how other features learned this the hard way.
 *
 * A subject nothing narrows costs one cached tenant probe and is handed back
 * unnarrowed, so a tenant that does not use authorization bundles pays nothing.
 */

import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { resolveClientReadScope } from '@alga-psa/authorization/clientReadScope';
import { createClientRelationshipSqlAdapter } from '@alga-psa/authorization/clientScopeSqlAdapters';
import type { SubjectUserInput } from '@alga-psa/authorization/subject';

export interface AssetAuditClientScope {
  /** False when nothing narrows the caller: both methods are then permissive. */
  readonly narrowed: boolean;
  /** AND "the audit belongs to one of my clients" onto a query over `asset_audits`. */
  narrowAudits(query: Knex.QueryBuilder, column?: string): Knex.QueryBuilder;
  /** May the caller read this one client's records? */
  permitsClient(clientId: string | null | undefined): boolean;
}

const UNNARROWED: AssetAuditClientScope = Object.freeze({
  narrowed: false,
  narrowAudits: (query: Knex.QueryBuilder) => query,
  permitsClient: () => true,
});

export async function resolveAssetAuditClientScope(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: SubjectUserInput,
): Promise<AssetAuditClientScope> {
  const scope = await resolveClientReadScope(conn, {
    tenant,
    user,
    resourceType: 'client',
    createAdapter: () => createClientRelationshipSqlAdapter('c'),
  });
  if (!scope.narrowed) return UNNARROWED;

  const query = tenantDb(conn, tenant).table('clients as c');
  scope.apply(query);
  const rows: Array<{ client_id: string }> = await query.select('c.client_id');
  const clientIds = rows.map((row) => row.client_id);
  const permitted = new Set(clientIds);

  return {
    narrowed: true,
    // An empty scope matches nothing, which is the point: it must never read as
    // "no filter".
    narrowAudits: (q, column = 'asset_audits.client_id') => q.whereIn(column, clientIds),
    permitsClient: (clientId) => Boolean(clientId) && permitted.has(clientId as string),
  };
}
