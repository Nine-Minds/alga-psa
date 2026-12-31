/**
 * Client-scope narrowing for the Hudu mapping surfaces (Phase 3, EE-only).
 *
 * `system_settings` gates WHO may administer the integration. It is tenant-wide
 * and says nothing about WHICH clients' records a caller may read or touch — and
 * it is not a kernel resource type, so a co-managed seat technician whose role
 * was widened to hold it keeps it for the whole tenant
 * (packages/co-managed/src/seatAuthority.ts). So every mapping list and every
 * single-row mapping write resolves the client behind the row and asks the
 * authorization kernel, exactly as the per-client run actions do.
 *
 * Lists narrow in SQL (the page's `total` and its rows come from the same
 * predicate, so they cannot disagree); single-row writes ask `permits`.
 *
 * Fast path: a tenant with nothing that can narrow gets `null` here and the
 * queries are byte-identical to what they were before this existed.
 *
 * The central KB (realm `global`) is nobody's client data and stays in scope,
 * matching the central-KB run path in `syncHuduClientKb`.
 */

import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  createClientScopeContext,
  type ClientScopeNarrowing,
} from '@alga-psa/authorization/clientScopeAuthorization';
import { tenantDb } from '@alga-psa/db';
import { HUDU_INTEGRATION_TYPE, HUDU_MAPPING_TABLE } from './contracts';
import { HUDU_MAPPING_ENTITY_TYPE } from './companyMapping';
import { HUDU_KB_GLOBAL_REALM } from './kbMapping';

/** Narrowing for the `contacts` alias a mapping list joins, or null when nothing narrows. */
export async function huduContactScopeNarrowing(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  alias = 'c'
): Promise<ClientScopeNarrowing | null> {
  const context = await createClientScopeContext(knex, tenant, user);
  const narrowing = await context.narrowing('contact', alias);
  return narrowing.narrowed ? narrowing : null;
}

/** Whether the caller may act on this contact (true when nothing narrows). */
export async function permitsHuduContact(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  contactId: string
): Promise<boolean> {
  const context = await createClientScopeContext(knex, tenant, user);
  return context.permits('contact', contactId);
}

/** Whether the caller may act on this client (true when nothing narrows). */
export async function permitsHuduClient(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  clientId: string
): Promise<boolean> {
  const context = await createClientScopeContext(knex, tenant, user);
  return context.permits('client', clientId);
}

/**
 * The Hudu company ids (KB realms) behind the clients the caller may act on, or
 * null when nothing narrows. The central realm is always allowed on top of
 * these, so the list is the client realms only.
 */
export async function huduScopedRealms(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles
): Promise<string[] | null> {
  const context = await createClientScopeContext(knex, tenant, user);
  const narrowing = await context.narrowing('client', 'c');
  if (!narrowing.narrowed) return null;

  const db = tenantDb(knex, tenant);
  const query = db.table(`${HUDU_MAPPING_TABLE} as m`);
  db.tenantJoin(query, 'clients as c', 'c.tenant', 'm.tenant', {
    type: 'inner',
    on(join) {
      join.andOn(knex.raw('c.client_id::text = m.alga_entity_id'));
    },
  });
  query.where({
    'm.integration_type': HUDU_INTEGRATION_TYPE,
    'm.alga_entity_type': HUDU_MAPPING_ENTITY_TYPE,
  });
  narrowing.apply(query);
  const rows = (await query.select('m.external_entity_id')) as Array<{ external_entity_id: string }>;
  return rows.map((row) => String(row.external_entity_id));
}

/**
 * Whether the caller may act on a KB link in this realm. The central KB is
 * nobody's client data; a client realm must resolve to a client in scope, and a
 * realm whose client mapping is gone is refused (fail closed) rather than
 * treated as central.
 */
export async function permitsHuduKbRealm(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  realm: string | null | undefined
): Promise<boolean> {
  if (!realm || realm === HUDU_KB_GLOBAL_REALM) return true;
  const realms = await huduScopedRealms(knex, tenant, user);
  if (realms === null) return true;
  return realms.includes(String(realm));
}
