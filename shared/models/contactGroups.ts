import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * Contact-group reads shared by packages/clients (lists, detail, quick view),
 * the ticket pickers, and the ticket email fanout — the same reason
 * `shared/models/contactLocation.ts` exists: one rule, every surface.
 *
 * Tenant scoping rides the `tenantDb` facade; per-user authorization (bundle
 * and seat narrowing over `contact` / `client`) stays in the calling action,
 * which knows the subject. Inactive members are kept here because they remain
 * addressable individually; only recipients drop them, via
 * `resolveActiveContactGroupRecipients`.
 */

/** Identity columns a member row carries through from `contacts`. */
export interface ContactGroupMemberRow {
  contact_name_id: string;
  full_name: string;
  email: string | null;
  is_inactive: boolean | null;
  added_at: string;
}

export async function contactGroupBelongsToClient(
  trx: Knex | Knex.Transaction,
  tenant: string,
  groupId: string,
  clientId: string,
): Promise<boolean> {
  const group = await tenantDb(trx, tenant).table('contact_groups')
    .where({ group_id: groupId, client_id: clientId })
    .first('group_id');
  return Boolean(group);
}

export async function assertContactGroupBelongsToClient(
  trx: Knex | Knex.Transaction,
  tenant: string,
  groupId: string,
  clientId: string,
): Promise<void> {
  if (!await contactGroupBelongsToClient(trx, tenant, groupId, clientId)) {
    throw new Error('Invalid contact group: Group does not belong to the selected client');
  }
}

/** A resolved `ClientScopeNarrowing` — see `@alga-psa/authorization/clientScopeAuthorization`. */
export type MemberRowScopeNarrowing = { apply: (query: Knex.QueryBuilder) => unknown };

/**
 * Members of one group with the contact identity read through, in the group's
 * saved order (`position`, then join time). Callers that must bound members by the viewer's read scope pass the
 * resolved contact narrowing (the `contacts as c` join below is exactly the
 * alias the narrowing expects), so scoping never needs a second query.
 */
export async function listContactGroupMembers(
  trx: Knex | Knex.Transaction,
  tenant: string,
  groupId: string,
  narrowing?: MemberRowScopeNarrowing,
): Promise<ContactGroupMemberRow[]> {
  const db = tenantDb(trx, tenant);
  const query = db.table('contact_group_members as m')
    .where('m.group_id', groupId)
    .orderBy('m.position', 'asc')
    .orderBy('m.added_at', 'asc');
  db.tenantJoin(query, 'contacts as c', 'c.contact_name_id', 'm.contact_name_id');
  if (narrowing) narrowing.apply(query);
  return await query.select(
    'm.contact_name_id',
    'm.added_at',
    'c.full_name',
    'c.email',
    'c.is_inactive',
  ) as ContactGroupMemberRow[];
}

/**
 * Members a group notification may address: active contacts with an email,
 * group order preserved. Inactive members are deliberately excluded — the
 * author's spec is that deactivating a contact stops group mail but leaves the
 * contact individually addressable. The filter runs in SQL so the fanout pays
 * exactly one statement per group, never a full member fetch it discards.
 */
export async function resolveActiveContactGroupRecipients(
  trx: Knex | Knex.Transaction,
  tenant: string,
  groupId: string,
): Promise<Array<{ contact_name_id: string; full_name: string; email: string }>> {
  const db = tenantDb(trx, tenant);
  const query = db.table('contact_group_members as m')
    .where('m.group_id', groupId)
    .where('g.is_inactive', false)
    .whereRaw('coalesce(c.is_inactive, false) = false')
    .whereNotNull('c.email')
    .orderBy('m.position', 'asc')
    .orderBy('m.added_at', 'asc');
  db.tenantJoin(query, 'contacts as c', 'c.contact_name_id', 'm.contact_name_id');
  db.tenantJoin(query, 'contact_groups as g', 'g.group_id', 'm.group_id');
  return await query.select('m.contact_name_id', 'c.full_name', 'c.email') as Array<{
    contact_name_id: string;
    full_name: string;
    email: string;
  }>;
}

/**
 * The member that stands in for the group wherever only one address fits
 * (work tags, Stripe receipts): the FIRST ACTIVE member in group order, same
 * rule `primaryContactGroupMemberId` applies to a loaded member list. Email is
 * required so the single address is always usable, matching the recipient
 * resolver below. Returns `null` when the group is inactive or has no active
 * member.
 */
export async function resolvePrimaryContactGroupRecipient(
  trx: Knex | Knex.Transaction,
  tenant: string,
  groupId: string,
): Promise<{ contact_name_id: string; full_name: string; email: string } | null> {
  const db = tenantDb(trx, tenant);
  const query = db.table('contact_group_members as m')
    .where('m.group_id', groupId)
    .where('g.is_inactive', false)
    .whereRaw('coalesce(c.is_inactive, false) = false')
    .whereNotNull('c.email')
    .orderBy('m.position', 'asc')
    .orderBy('m.added_at', 'asc')
    .limit(1);
  db.tenantJoin(query, 'contacts as c', 'c.contact_name_id', 'm.contact_name_id');
  db.tenantJoin(query, 'contact_groups as g', 'g.group_id', 'm.group_id');
  const row = (await query.select('m.contact_name_id', 'c.full_name', 'c.email').first()) as
    | { contact_name_id: string; full_name: string; email: string }
    | undefined;
  return row ?? null;
}

/**
 * Active recipients for many groups at once: one
 * statement, group order preserved per group.
 */
export async function resolveActiveContactGroupRecipientsBatch(
  trx: Knex | Knex.Transaction,
  tenant: string,
  groupIds: readonly string[],
): Promise<Map<string, Array<{ contact_name_id: string; full_name: string; email: string }>>> {
  const byGroup = new Map<string, Array<{ contact_name_id: string; full_name: string; email: string }>>();
  if (groupIds.length === 0) return byGroup;
  const db = tenantDb(trx, tenant);
  const query = db.table('contact_group_members as m')
    .whereIn('m.group_id', groupIds as string[])
    .where('g.is_inactive', false)
    .whereRaw('coalesce(c.is_inactive, false) = false')
    .whereNotNull('c.email')
    .orderBy('m.position', 'asc')
    .orderBy('m.added_at', 'asc');
  db.tenantJoin(query, 'contacts as c', 'c.contact_name_id', 'm.contact_name_id');
  db.tenantJoin(query, 'contact_groups as g', 'g.group_id', 'm.group_id');
  const rows = await query.select('m.group_id', 'm.contact_name_id', 'c.full_name', 'c.email') as Array<{
    group_id: string;
    contact_name_id: string;
    full_name: string;
    email: string;
  }>;
  for (const row of rows) {
    const list = byGroup.get(String(row.group_id)) ?? [];
    list.push({ contact_name_id: row.contact_name_id, full_name: row.full_name, email: row.email });
    byGroup.set(String(row.group_id), list);
  }
  return byGroup;
}

/** Live member counts for a batch of groups, one statement. */
export async function getContactGroupMemberCounts(
  trx: Knex | Knex.Transaction,
  tenant: string,
  groupIds: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (groupIds.length === 0) return counts;
  const db = tenantDb(trx, tenant);
  const rows = await db.table('contact_group_members')
    .whereIn('group_id', groupIds as string[])
    .select('group_id')
    .count('group_id as count')
    .groupBy('group_id') as unknown as Array<{ group_id: string; count: string | number }>;
  for (const row of rows) counts.set(String(row.group_id), Number(row.count));
  return counts;
}

/**
 * Whether every `memberIds` contact exists and belongs to `clientId`. Group
 * membership is client-homogeneous by schema intent (the picker only offers
 * the group's client's contacts); this is the server-side guard so a crafted
 * action call cannot mix clients. Returns the offending ids.
 */
export async function findForeignContactGroupMembers(
  trx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  memberIds: readonly string[],
): Promise<string[]> {
  if (memberIds.length === 0) return [];
  const db = tenantDb(trx, tenant);
  const rows = await db.table('contacts')
    .whereIn('contact_name_id', memberIds as string[])
    .select('contact_name_id', 'client_id');
  const found = new Map(rows.map((row) => [String(row.contact_name_id), row.client_id]));
  return memberIds.filter((id) => found.get(id) !== clientId);
}

/**
 * Replace a group's membership with exactly `memberIds` (already validated).
 * `position` follows the requested array, so the order the editor saves is
 * the order every reader (and the single-address fallback) sees.
 */
export async function replaceContactGroupMembers(
  trx: Knex.Transaction,
  tenant: string,
  groupId: string,
  memberIds: readonly string[],
  addedBy: string | null,
): Promise<void> {
  const db = tenantDb(trx, tenant);
  const existing = await db.table('contact_group_members')
    .where('group_id', groupId)
    .select('contact_name_id', 'added_at', 'added_by') as Array<{ contact_name_id: string; added_at: string; added_by: string | null }>;
  const kept = new Map(existing.map((row) => [String(row.contact_name_id), row]));
  await db.table('contact_group_members').where('group_id', groupId).delete();
  if (memberIds.length === 0) return;
  // Reordering keeps each member's original added_at/added_by; only new members are stamped now.
  await db.table('contact_group_members').insert(
    memberIds.map((contactNameId, position) => {
      const previous = kept.get(contactNameId);
      return {
        tenant,
        group_id: groupId,
        contact_name_id: contactNameId,
        position,
        added_by: previous ? previous.added_by : addedBy,
        ...(previous ? { added_at: previous.added_at } : {}),
      };
    }),
  );
}

/** Next free `position` in a group, so appended members land after everyone else. */
export async function nextContactGroupMemberPosition(
  trx: Knex | Knex.Transaction,
  tenant: string,
  groupId: string,
): Promise<number> {
  const row = await tenantDb(trx, tenant).table('contact_group_members')
    .where('group_id', groupId)
    .max('position as max')
    .first() as { max: number | string | null } | undefined;
  return row?.max === null || row?.max === undefined ? 0 : Number(row.max) + 1;
}
