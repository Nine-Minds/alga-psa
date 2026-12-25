/**
 * Which Salesbuildr orders a user limited to some clients may see and decide.
 *
 * An imported order follows its quote, by the rules of the quotes list; one that
 * has no quote yet follows the client its company is linked to. An order of a
 * company nobody linked belongs to no client in scope.
 */
import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createClientRelationshipSqlAdapter } from '@alga-psa/authorization/clientScopeSqlAdapters';
import { RequestLocalAuthorizationCache, type RelationshipSqlAdapter } from '@alga-psa/authorization/kernel';
import { applyReadScope, resolveNarrowedReadScope } from '@alga-psa/authorization/readScope';
import { orderOrigins } from '@alga-psa/ee-salesbuildr/lib/inbound';
import { getAlgaIds, type LinkScope } from '@alga-psa/ee-salesbuildr/lib/links';

/** Same facts as the record the quotes list checks: the quote, who created it, and its client. */
const QUOTE_ADAPTER: RelationshipSqlAdapter = {
  idColumn: 'q.quote_id',
  ownerColumn: 'q.created_by',
  clientColumn: 'q.client_id',
  applyAssignedUsers: (query) => { query.whereRaw('1 = 0'); },
};

/** Salesbuildr ids of the orders this user may see, or null when nothing narrows them. */
export async function visibleOrderIds(knex: Knex, scope: LinkScope, user: IUserWithRoles): Promise<string[] | null> {
  const { tenant } = scope;
  const requestCache = new RequestLocalAuthorizationCache();
  const clients = await (await createClientScopeContext(knex, tenant, user, requestCache)).narrowing('client', 'c');
  const billing = await resolveNarrowedReadScope(knex, { tenant, user, resourceType: 'billing', requestCache });
  if (!clients.narrowed && !billing) return null;

  const db = tenantDb(knex, tenant);
  const narrowBilling = (query: Knex.QueryBuilder, adapter: RelationshipSqlAdapter) => {
    if (billing) query.andWhere((inner) => applyReadScope(inner, billing, { resourceType: 'billing', adapter }));
    return query;
  };
  const orders = await orderOrigins(knex, scope);
  const quotes: Array<{ quote_id: string; client_id: string | null }> = await db.table('quotes as q')
    .whereIn('q.quote_id', orders.flatMap(({ quoteId }) => quoteId ?? [])).select('q.quote_id', 'q.client_id');
  const quoteClients = new Map(quotes.map((quote) => [quote.quote_id, quote.client_id]));
  // An excluded company is still linked, and its orders still belong to that client.
  const linked = await getAlgaIds(knex, scope, 'client', [...new Set(orders.flatMap(({ companyId }) => companyId ?? []))], { withExcluded: true });

  const inScope = () => clients.apply(db.table('clients as c').whereIn('c.client_id', [...new Set([...linked.values(), ...quoteClients.values()])].filter(Boolean)));
  const clientIds = new Set<string>(await inScope().pluck('c.client_id'));
  const billedClientIds = new Set<string>(await narrowBilling(inScope(), createClientRelationshipSqlAdapter('c')).pluck('c.client_id'));
  const quoteIds = new Set<string>(await narrowBilling(db.table('quotes as q').whereIn('q.quote_id', [...quoteClients.keys()]), QUOTE_ADAPTER).pluck('q.quote_id'));

  return orders.filter(({ quoteId, companyId }) => (quoteId && quoteClients.has(quoteId)
    ? quoteIds.has(quoteId) && clientIds.has(quoteClients.get(quoteId) ?? '')
    : billedClientIds.has(linked.get(companyId ?? '') ?? ''))).map(({ externalId }) => externalId);
}
