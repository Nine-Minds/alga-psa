import type { Knex } from 'knex';
import { auditLog, tenantDb } from '@alga-psa/db';
import { ContactGroupMembershipError } from './contactGroupMembership';

/**
 * The contact group new tickets of a client start with (`client_portal_visibility_groups.is_client_default`,
 * at most one per client). The staff screens, the REST API and the workflow actions all write through here.
 */

const GROUPS = 'client_portal_visibility_groups';

export interface ClientDefaultContactGroup {
  group_id: string;
  name: string;
}

export async function findClientDefaultContactGroup(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string
): Promise<ClientDefaultContactGroup | null> {
  const group = await tenantDb(conn, tenant).table(GROUPS)
    .where({ client_id: clientId, is_client_default: true })
    .first<ClientDefaultContactGroup | undefined>('group_id', 'name');
  return group ?? null;
}

/** The default group id of each client that has one. */
export async function listClientDefaultContactGroupIds(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientIds: readonly string[]
): Promise<Map<string, string>> {
  if (clientIds.length === 0) return new Map();
  const groups: Array<{ client_id: string; group_id: string }> = await tenantDb(conn, tenant).table(GROUPS)
    .where({ is_client_default: true })
    .whereIn('client_id', [...clientIds])
    .select('client_id', 'group_id');
  return new Map(groups.map((group) => [group.client_id, group.group_id]));
}

/**
 * Makes the group the client's only default, or leaves the client without one for `null`. Refuses a
 * group that is not the client's. Existing tickets keep the group they have.
 */
export async function setClientDefaultContactGroup(
  trx: Knex.Transaction,
  tenant: string,
  { clientId, groupId, actorUserId }: { clientId: string; groupId: string | null; actorUserId?: string | null }
): Promise<{ previous: ClientDefaultContactGroup | null; current: ClientDefaultContactGroup | null }> {
  const db = tenantDb(trx, tenant);
  // Locking every group of the client makes two people who choose at the same time take turns.
  const groups: Array<ClientDefaultContactGroup & { is_client_default: boolean }> = await db.table(GROUPS)
    .where({ client_id: clientId })
    .orderBy('group_id')
    .forUpdate()
    .select('group_id', 'name', 'is_client_default');
  const chosen = groupId ? groups.find((group) => group.group_id === groupId) : undefined;
  if (groupId && !chosen) throw new ContactGroupMembershipError('GROUP_NOT_FOUND', [groupId]);

  const summary = (group: ClientDefaultContactGroup | undefined): ClientDefaultContactGroup | null =>
    group ? { group_id: group.group_id, name: group.name } : null;
  const previous = summary(groups.find((group) => group.is_client_default));
  const current = summary(chosen);
  if (previous?.group_id === current?.group_id) return { previous, current };

  // Two statements: the unique index is checked row by row.
  const now = new Date().toISOString();
  if (previous) {
    await db.table(GROUPS).where({ group_id: previous.group_id }).update({ is_client_default: false, updated_at: now });
  }
  if (current) {
    await db.table(GROUPS).where({ group_id: current.group_id }).update({ is_client_default: true, updated_at: now });
  }
  await auditLog(trx, {
    tenant,
    userId: actorUserId ?? undefined,
    operation: 'contact_group_default_changed',
    tableName: 'clients',
    recordId: clientId,
    changedData: {
      previous_group_id: previous?.group_id ?? null,
      group_id: current?.group_id ?? null,
    },
    details: { previous_group_name: previous?.name ?? null, group_name: current?.name ?? null },
  });
  return { previous, current };
}
