import type { Knex } from 'knex';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { tenantDb } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';

interface Source {
  resource: 'client' | 'contact';
  table: string;
  id: string;
  name: string;
  detail?: string;
}

/** Names of imported records, read through the user's current client scope. */
export async function describeVisibleRecords(
  { resource, table, id, name, detail }: Source,
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  ids: string[],
): Promise<Map<string, { name: string | null; detail: string | null }>> {
  if (ids.length === 0 || !await hasPermission({ ...user, tenant }, resource, 'read', knex)) return new Map();
  const narrowing = await (await createClientScopeContext(knex, tenant, user)).narrowing(resource, table);
  const records = await narrowing.apply(tenantDb(knex, tenant).table(table).whereIn(`${table}.${id}`, ids))
    .select(`${table}.${id} as id`, `${table}.${name} as name`, ...(detail ? [`${table}.${detail} as detail`] : []));
  return new Map((records as Array<{ id: string; name: string | null; detail?: string | null }>)
    .map((record) => [record.id, { name: record.name, detail: record.detail ?? null }]));
}
