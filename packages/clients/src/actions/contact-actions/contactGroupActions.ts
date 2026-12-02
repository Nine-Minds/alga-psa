'use server';

/**
 * Contact group actions: CRUD, membership, and scoped member reads.
 *
 * Groups follow the `contact` resource exactly like asset groups follow
 * `asset`: reads need `contact:read`, create needs `contact:create`, every
 * mutation `contact:update`, removal `contact:delete`. No new permission
 * resource exists, so custom roles and co-managed seats keep working through
 * the existing contact grants.
 *
 * Two authorization layers, both compiled into SQL (no post-filtering):
 *  - the group row is bounded by the caller's *client* read scope, and
 *  - member rows are bounded by the caller's *contact* read scope, so a user
 *    with a contact-narrowing bundle never sees or addresses contacts they
 *    cannot read, even inside a group they can see.
 *
 * Query budget per action: one connection, one ClientScopeContext (its tenant
 * probe and subject resolution are cached on the context), and the fewest
 * statements that answer the question — never a per-row round trip.
 *
 * Co-managed seat technicians stay `user_type: 'internal'`, so the guard above
 * never rejects them; access is decided purely by the seat role's grants. That
 * role holds `contact:read` but not create/update/delete, so a seat technician
 * can list and open groups of their own client (the client narrowing pins them
 * there) but cannot manage groups — the MSP keeps that. `contact_groups` is not
 * an operational-write table, so group writes are not additionally gated by the
 * kernel's seat-suspend rules; RBAC alone governs them, matching the contact
 * surface groups ride on.
 */

import type { CreateContactGroupInput, IContactGroup, IContactGroupMember, UpdateContactGroupInput } from '@alga-psa/types';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { Knex } from 'knex';
import { revalidateGroupPaths } from './contactGroupRevalidation';
import {
  findForeignContactGroupMembers,
  getContactGroupMemberCounts,
  listContactGroupMembers,
  replaceContactGroupMembers,
} from '@alga-psa/shared/models/contactGroups';
import { getClientLogoUrlsBatch } from '@alga-psa/formatting/avatarUtils';
import { deleteEntityTags } from '@alga-psa/tags/lib/tagCleanup';
import { hasPermissionAsync } from '../../lib/authHelpers';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

type GroupActionUser = {
  user_id: string;
  tenant?: string;
  user_type?: string | null;
  clientId?: string | null;
  contact_id?: string | null;
};

type GroupActionError = ActionMessageError | ActionPermissionError;

function groupActionErrorFrom(error: unknown): GroupActionError | null {
  if (!(error instanceof Error)) return null;
  if (error.message.includes('Permission denied')) return permissionError(error.message);
  if (error.message === 'Contact group not found') {
    return actionError('Contact group not found', 'msp/contacts:errors.contactGroup.notFound');
  }
  if (error.message === 'Client not found') {
    return actionError('Client not found', 'msp/clients:errors.client.notFound');
  }
  if (error.message.startsWith('VALIDATION_ERROR:')) {
    return actionError(error.message.slice('VALIDATION_ERROR:'.length).trim());
  }
  if ((error as any)?.code === '23505' || /duplicate key/i.test(error.message)) {
    return actionError('A group with this name already exists for this client', 'msp/contacts:errors.contactGroup.duplicateName');
  }
  return null;
}

async function assertPermission(
  user: GroupActionUser,
  action: 'read' | 'create' | 'update' | 'delete',
): Promise<void> {
  const message = `Permission denied: Cannot ${action} contact groups`;
  if (user.user_type !== 'internal') throw new Error(message);
  if (!await hasPermissionAsync(user, 'contact', action)) throw new Error(message);
}

async function findContactsOutsideScope(
  trx: Knex | Knex.Transaction,
  tenant: string,
  contactIds: readonly string[],
  narrowing: { apply: (query: Knex.QueryBuilder) => unknown },
): Promise<string[]> {
  if (contactIds.length === 0) return [];
  const query = tenantDb(trx, tenant).table('contacts as c')
    .whereIn('c.contact_name_id', contactIds as string[])
    .select('c.contact_name_id');
  narrowing.apply(query);
  const rows = await query;
  const visibleIds = new Set(rows.map((row: Record<string, unknown>) => String(row.contact_name_id)));
  return contactIds.filter((contactId) => !visibleIds.has(contactId));
}

const GROUP_SELECT_COLUMNS = [
  'g.group_id',
  'g.client_id',
  'g.name',
  'g.description',
  'g.notes_document_id',
  'g.created_by',
  'g.is_inactive',
  'g.created_at',
  'g.updated_at',
  'c.client_name',
] as const;

/** Map a raw group row onto the shared interface. */
function toGroup(row: Record<string, any>): IContactGroup {
  return {
    ...row,
    is_inactive: Boolean(row.is_inactive),
  } as IContactGroup;
}

/**
 * Groups of one client for the client-detail Groups tab. Newest first;
 * member counts come from one batched statement. Inactive groups are hidden
 * unless asked for.
 */
export const getContactGroupsByClient = withAuth(async (
  user: GroupActionUser,
  { tenant },
  clientId: string,
  includeInactive = false,
): Promise<IContactGroup[] | GroupActionError> => {
  try {
    await assertPermission(user, 'read');
    if (!clientId) throw new Error('VALIDATION_ERROR: Client ID is required');

    const { knex: db } = await createTenantKnex();
    const scope = await createClientScopeContext(db, tenant, user as any);

    const rows = await withTransaction(db, async (trx: Knex.Transaction) => {
      const dbx = tenantDb(trx, tenant);
      const query = dbx.table('contact_groups as g')
        .where('g.client_id', clientId);
      dbx.tenantJoin(query, 'clients as c', 'c.client_id', 'g.client_id');
      (await scope.narrowing('client', 'c')).apply(query);
      if (!includeInactive) query.where('g.is_inactive', false);
      return await query.select(...GROUP_SELECT_COLUMNS).orderBy('g.created_at', 'desc');
    });

    const groups = (rows as Record<string, any>[]).map(toGroup);
    const counts = await getContactGroupMemberCounts(db, tenant, groups.map((group) => group.group_id));
    return groups.map((group) => ({ ...group, member_count: counts.get(group.group_id) ?? 0 }));
  } catch (error) {
    const expected = groupActionErrorFrom(error);
    if (expected) return expected;
    console.error('Error fetching contact groups for client:', error);
    throw error;
  }
});

/**
 * Every group the caller can see, for the sidebar Groups screen. Same single
 * scoped join as the per-client list (no client filter), so cross-client
 * visibility is decided entirely by the client-narrowing predicate; member
 * counts and client logos each come from one batched statement.
 */
export const getAllContactGroups = withAuth(async (
  user: GroupActionUser,
  { tenant },
  includeInactive = false,
): Promise<IContactGroup[] | GroupActionError> => {
  try {
    await assertPermission(user, 'read');

    const { knex: db } = await createTenantKnex();
    const scope = await createClientScopeContext(db, tenant, user as any);

    const rows = await withTransaction(db, async (trx: Knex.Transaction) => {
      const dbx = tenantDb(trx, tenant);
      const query = dbx.table('contact_groups as g');
      dbx.tenantJoin(query, 'clients as c', 'c.client_id', 'g.client_id');
      (await scope.narrowing('client', 'c')).apply(query);
      if (!includeInactive) query.where('g.is_inactive', false);
      return await query.select(...GROUP_SELECT_COLUMNS).orderBy('g.created_at', 'desc');
    });

    const groups = (rows as Record<string, any>[]).map(toGroup);
    const [counts, logos] = await Promise.all([
      getContactGroupMemberCounts(db, tenant, groups.map((group) => group.group_id)),
      getClientLogoUrlsBatch([...new Set(groups.map((group) => group.client_id))], tenant),
    ]);
    return groups.map((group) => ({
      ...group,
      member_count: counts.get(group.group_id) ?? 0,
      client_logo_url: logos.get(group.client_id) ?? null,
    }));
  } catch (error) {
    const expected = groupActionErrorFrom(error);
    if (expected) return expected;
    console.error('Error fetching contact groups:', error);
    throw error;
  }
});

/**
 * One group with members for the detail page and quick view. The group row is
 * client-scoped; members are contact-scoped, and members the caller cannot
 * read are dropped rather than blanked. Default phone numbers arrive via one
 * batched statement, not per member.
 */
export const getContactGroupById = withAuth(async (
  user: GroupActionUser,
  { tenant },
  groupId: string,
): Promise<IContactGroup | GroupActionError> => {
  try {
    await assertPermission(user, 'read');
    if (!groupId) throw new Error('VALIDATION_ERROR: Group ID is required');

    const { knex: db } = await createTenantKnex();
    const scope = await createClientScopeContext(db, tenant, user as any);

    const group = await withTransaction(db, async (trx: Knex.Transaction) => {
      const dbx = tenantDb(trx, tenant);
      const query = dbx.table('contact_groups as g').where('g.group_id', groupId);
      dbx.tenantJoin(query, 'clients as c', 'c.client_id', 'g.client_id');
      (await scope.narrowing('client', 'c')).apply(query);
      const row = await query.first(...GROUP_SELECT_COLUMNS);
      if (!row) throw new Error('Contact group not found');
      return row as Record<string, any>;
    });

    const rawMembers = await listContactGroupMembers(db, tenant, groupId, await scope.narrowing('contact', 'c'));
    const members: IContactGroupMember[] = rawMembers.map((row) => ({
      contact_name_id: String(row.contact_name_id),
      full_name: String(row.full_name),
      email: row.email ?? null,
      is_inactive: Boolean(row.is_inactive),
      added_at: row.added_at,
    }));
    const phoneByContact = await getDefaultPhoneNumbers(db, tenant, members.map((m) => m.contact_name_id));
    const withPhones = members.map((m) => ({ ...m, default_phone_number: phoneByContact.get(m.contact_name_id) ?? null }));

    const result = toGroup(group);
    result.members = withPhones;
    result.member_count = withPhones.length;
    return result;
  } catch (error) {
    const expected = groupActionErrorFrom(error);
    if (expected) return expected;
    console.error('Error fetching contact group:', error);
    throw error;
  }
});

/** Default phone number per contact in one statement. */
async function getDefaultPhoneNumbers(
  db: Knex,
  tenant: string,
  contactIds: readonly string[],
): Promise<Map<string, string>> {
  const phones = new Map<string, string>();
  if (contactIds.length === 0) return phones;
  const dbx = tenantDb(db, tenant);
  const rows = await dbx.table('contact_phone_numbers')
    .whereIn('contact_name_id', contactIds as string[])
    .where('is_default', true)
    .select('contact_name_id', 'phone_number');
  for (const row of rows as Record<string, any>[]) {
    if (!phones.has(String(row.contact_name_id))) phones.set(String(row.contact_name_id), String(row.phone_number));
  }
  return phones;
}

/**
 * Create a group (empty or seeded with members). One transaction: client
 * existence + membership homogeneity check (one statement each), then insert
 * group + members. Duplicate (client, name) surfaces as a returned error.
 */
export const createContactGroup = withAuth(async (
  user: GroupActionUser,
  { tenant },
  input: CreateContactGroupInput,
): Promise<IContactGroup | GroupActionError> => {
  try {
    await assertPermission(user, 'create');
    const name = (input?.name ?? '').trim();
    if (!input?.client_id) throw new Error('VALIDATION_ERROR: Client ID is required');
    if (!name) throw new Error('VALIDATION_ERROR: Group name is required');
    if (name.length > 255) throw new Error('VALIDATION_ERROR: Group name must be at most 255 characters');

    const { knex: db } = await createTenantKnex();
    const scope = await createClientScopeContext(db, tenant, user as any);
    const memberIds = [...new Set(input.member_ids ?? [])];

    const created = await withTransaction(db, async (trx: Knex.Transaction) => {
      const dbx = tenantDb(trx, tenant);
      const clientQuery = dbx.table('clients').where('client_id', input.client_id);
      (await scope.narrowing('client', 'clients')).apply(clientQuery);
      const client = await clientQuery.first('client_id');
      if (!client) throw new Error('Client not found');

      const foreign = await findForeignContactGroupMembers(trx, tenant, input.client_id, memberIds);
      if (foreign.length > 0) {
        throw new Error(`VALIDATION_ERROR: Contacts do not belong to this client: ${foreign.join(', ')}`);
      }
      const outsideScope = await findContactsOutsideScope(
        trx,
        tenant,
        memberIds,
        await scope.narrowing('contact', 'c'),
      );
      if (outsideScope.length > 0) {
        throw new Error('Permission denied: Cannot add contacts outside your contact scope');
      }

      const [row] = await dbx.table('contact_groups').insert({
        tenant,
        client_id: input.client_id,
        name,
        description: input.description?.trim() || null,
        created_by: user.user_id,
      }).returning('*');
      await replaceContactGroupMembers(trx, tenant, String(row.group_id), memberIds, user.user_id);
      return row as Record<string, any>;
    });

    const result = toGroup(created);
    result.member_count = memberIds.length;
    revalidateGroupPaths(result.client_id, result.group_id);
    return result;
  } catch (error) {
    const expected = groupActionErrorFrom(error);
    if (expected) return expected;
    console.error('Error creating contact group:', error);
    throw error;
  }
});

/**
 * Update name/description/inactive and optionally replace membership, all in
 * one transaction. Membership changes are validated against the group's own
 * client, and each added contact must also be in the caller's contact read
 * scope (the sender must be able to read everyone they address).
 */
export const updateContactGroup = withAuth(async (
  user: GroupActionUser,
  { tenant },
  groupId: string,
  input: UpdateContactGroupInput,
): Promise<IContactGroup | GroupActionError> => {
  try {
    await assertPermission(user, 'update');
    if (!groupId) throw new Error('VALIDATION_ERROR: Group ID is required');

    const { knex: db } = await createTenantKnex();
    const scope = await createClientScopeContext(db, tenant, user as any);
    const memberIds = input.member_ids ? [...new Set(input.member_ids)] : undefined;

    const updated = await withTransaction(db, async (trx: Knex.Transaction) => {
      const dbx = tenantDb(trx, tenant);
      const groupQuery = dbx.table('contact_groups as g').where('g.group_id', groupId);
      dbx.tenantJoin(groupQuery, 'clients as c', 'c.client_id', 'g.client_id');
      (await scope.narrowing('client', 'c')).apply(groupQuery);
      const existing = await groupQuery.first('g.group_id', 'g.client_id');
      if (!existing) throw new Error('Contact group not found');

      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (input.name !== undefined) {
        const name = input.name.trim();
        if (!name) throw new Error('VALIDATION_ERROR: Group name is required');
        if (name.length > 255) throw new Error('VALIDATION_ERROR: Group name must be at most 255 characters');
        patch.name = name;
      }
      if (input.description !== undefined) patch.description = input.description.trim() || null;
      if (input.is_inactive !== undefined) patch.is_inactive = input.is_inactive;

      let memberCount: number | undefined;
      if (memberIds) {
        const foreign = await findForeignContactGroupMembers(trx, tenant, String(existing.client_id), memberIds);
        if (foreign.length > 0) {
          throw new Error(`VALIDATION_ERROR: Contacts do not belong to this client: ${foreign.join(', ')}`);
        }
        const contactNarrowing = await scope.narrowing('contact', 'c');
        const outsideScope = await findContactsOutsideScope(trx, tenant, memberIds, contactNarrowing);
        if (outsideScope.length > 0) {
          throw new Error('Permission denied: Cannot add contacts outside your contact scope');
        }

        const allMemberRows = await dbx.table('contact_group_members')
          .where('group_id', groupId)
          .select('contact_name_id');
        const visibleMemberRows = await listContactGroupMembers(trx, tenant, groupId, contactNarrowing);
        const visibleMemberIds = new Set(visibleMemberRows.map((member) => String(member.contact_name_id)));
        const hiddenMemberIds = allMemberRows
          .map((member) => String(member.contact_name_id))
          .filter((contactId) => !visibleMemberIds.has(contactId));
        memberCount = hiddenMemberIds.length + memberIds.length;
        await replaceContactGroupMembers(
          trx,
          tenant,
          groupId,
          [...hiddenMemberIds, ...memberIds],
          user.user_id,
        );
      }

      const [row] = await dbx.table('contact_groups')
        .where('group_id', groupId)
        .update(patch)
        .returning('*');
      return { row: row as Record<string, any>, memberCount };
    });

    const result = toGroup(updated.row);
    if (updated.memberCount !== undefined) result.member_count = updated.memberCount;
    revalidateGroupPaths(result.client_id, result.group_id);
    return result;
  } catch (error) {
    const expected = groupActionErrorFrom(error);
    if (expected) return expected;
    console.error('Error updating contact group:', error);
    throw error;
  }
});

/** Delete a group; membership cascades in the database (no extra statement). */
export const deleteContactGroup = withAuth(async (
  user: GroupActionUser,
  { tenant },
  groupId: string,
): Promise<{ success: true } | GroupActionError> => {
  try {
    await assertPermission(user, 'delete');
    if (!groupId) throw new Error('VALIDATION_ERROR: Group ID is required');

    const { knex: db } = await createTenantKnex();
    const scope = await createClientScopeContext(db, tenant, user as any);

    const deleted = await withTransaction(db, async (trx: Knex.Transaction) => {
      const dbx = tenantDb(trx, tenant);
      const groupQuery = dbx.table('contact_groups as g').where('g.group_id', groupId)
        .select('g.client_id', 'g.notes_document_id');
      dbx.tenantJoin(groupQuery, 'clients as c', 'c.client_id', 'g.client_id');
      (await scope.narrowing('client', 'c')).apply(groupQuery);
      const existing = await groupQuery.first();
      if (!existing) throw new Error('Contact group not found');

      await dbx.table('tickets')
        .where('contact_group_id', groupId)
        .update({ contact_group_id: null });

      if (existing.notes_document_id) {
        const documentId = String(existing.notes_document_id);
        await deleteEntityTags(trx, documentId, 'document');
        await dbx.table('document_associations').where('document_id', documentId).delete();
        await dbx.table('document_associations')
          .where({ entity_id: documentId, entity_type: 'document' })
          .delete();
        await dbx.table('document_content').where('document_id', documentId).delete();
        await dbx.table('document_block_content').where('document_id', documentId).delete();
        await dbx.table('documents').where('document_id', documentId).delete();
      }

      await dbx.table('contact_groups').where('group_id', groupId).delete();
      return String(existing.client_id);
    });

    revalidateGroupPaths(deleted, groupId);
    return { success: true };
  } catch (error) {
    const expected = groupActionErrorFrom(error);
    if (expected) return expected;
    console.error('Error deleting contact group:', error);
    throw error;
  }
});

/**
 * Add contacts to a group without touching the rest of the membership (the
 * quick-edit menu path). One insert with an ON CONFLICT ignore, after a single
 * validation statement; re-adding an existing member is a no-op.
 */
export const addContactsToContactGroup = withAuth(async (
  user: GroupActionUser,
  { tenant },
  groupId: string,
  memberIds: string[],
): Promise<{ added: number } | GroupActionError> => {
  try {
    await assertPermission(user, 'update');
    if (!groupId) throw new Error('VALIDATION_ERROR: Group ID is required');
    const ids = [...new Set(memberIds ?? [])];
    if (ids.length === 0) return { added: 0 };

    const { knex: db } = await createTenantKnex();
    const scope = await createClientScopeContext(db, tenant, user as any);

    const added = await withTransaction(db, async (trx: Knex.Transaction) => {
      const dbx = tenantDb(trx, tenant);
      const groupQuery = dbx.table('contact_groups as g').where('g.group_id', groupId).select('g.client_id');
      dbx.tenantJoin(groupQuery, 'clients as c', 'c.client_id', 'g.client_id');
      (await scope.narrowing('client', 'c')).apply(groupQuery);
      const existing = await groupQuery.first();
      if (!existing) throw new Error('Contact group not found');

      const foreign = await findForeignContactGroupMembers(trx, tenant, String(existing.client_id), ids);
      if (foreign.length > 0) {
        throw new Error(`VALIDATION_ERROR: Contacts do not belong to this client: ${foreign.join(', ')}`);
      }
      const outsideScope = await findContactsOutsideScope(
        trx,
        tenant,
        ids,
        await scope.narrowing('contact', 'c'),
      );
      if (outsideScope.length > 0) {
        throw new Error('Permission denied: Cannot add contacts outside your contact scope');
      }

      const inserted = await dbx.table('contact_group_members')
        .insert(ids.map((contactNameId) => ({ tenant, group_id: groupId, contact_name_id: contactNameId, added_by: user.user_id })))
        .onConflict(['tenant', 'group_id', 'contact_name_id'])
        .ignore();
      // Knex reports the affected row count for ignore-on-conflict inserts.
      return typeof inserted === 'number' ? inserted : ids.length;
    });

    revalidateGroupPaths(undefined, groupId);
    return { added };
  } catch (error) {
    const expected = groupActionErrorFrom(error);
    if (expected) return expected;
    console.error('Error adding contacts to contact group:', error);
    throw error;
  }
});

/** Remove one contact from a group (quick-edit menu path). Single delete. */
export const removeContactFromContactGroup = withAuth(async (
  user: GroupActionUser,
  { tenant },
  groupId: string,
  contactNameId: string,
): Promise<{ success: true } | GroupActionError> => {
  try {
    await assertPermission(user, 'update');
    if (!groupId || !contactNameId) throw new Error('VALIDATION_ERROR: Group ID and contact ID are required');

    const { knex: db } = await createTenantKnex();
    const scope = await createClientScopeContext(db, tenant, user as any);

    await withTransaction(db, async (trx: Knex.Transaction) => {
      const dbx = tenantDb(trx, tenant);
      const groupQuery = dbx.table('contact_groups as g').where('g.group_id', groupId).select('g.client_id');
      dbx.tenantJoin(groupQuery, 'clients as c', 'c.client_id', 'g.client_id');
      (await scope.narrowing('client', 'c')).apply(groupQuery);
      if (!await groupQuery.first()) throw new Error('Contact group not found');
      await dbx.table('contact_group_members')
        .where('group_id', groupId)
        .where('contact_name_id', contactNameId)
        .delete();
    });

    revalidateGroupPaths(undefined, groupId);
    return { success: true };
  } catch (error) {
    const expected = groupActionErrorFrom(error);
    if (expected) return expected;
    console.error('Error removing contact from contact group:', error);
    throw error;
  }
});
