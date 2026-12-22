'use server';

import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { withAuth } from '@alga-psa/auth';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { readContactGroupUsage, removeContactGroup, type ContactGroupUsage } from '@alga-psa/core/server';
import { auditLog, createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { hasMspPermission } from '../lib/authHelpers';
import {
  areContactGroupBoardsSelectable,
  hasValidContactGroupScopes,
  type ContactGroupPayload,
  type ContactGroupScope,
} from '../lib/contactGroupValidation';

/**
 * MSP management of a client's contact groups (`client_portal_visibility_groups`), keyed by client or
 * group. Staff limited to certain clients get the same "not found" for another client's group as for a
 * missing one.
 */

type ContactGroupActionError = ActionMessageError | ActionPermissionError;

export interface ContactGroupMember {
  contact_name_id: string;
  full_name: string;
  email: string | null;
  is_inactive: boolean;
}

export interface ClientContactGroup {
  group_id: string;
  name: string;
  description: string | null;
  limits_portal_visibility: boolean;
  ticket_scope: ContactGroupScope;
  asset_scope: ContactGroupScope;
  project_scope: ContactGroupScope;
  boards: Array<{ board_id: string; board_name: string }>;
  members: ContactGroupMember[];
}

export interface ContactGroupOptions {
  boards: Array<{ board_id: string; board_name: string }>;
  contacts: Array<ContactGroupMember & { group_id: string | null }>;
}

export type DeleteContactGroupResult =
  | { ok: true }
  | { ok: false; code: 'CONFIRMATION_REQUIRED'; usage: ContactGroupUsage };

export type AddContactToGroupResult =
  | { ok: true }
  | {
      ok: false;
      code: 'ALREADY_IN_GROUP';
      currentGroup: { group_id: string; name: string; limits_portal_visibility: boolean };
    };

const CONTACT_ERRORS = 'msp/contacts:errors.contact';

class ExpectedError extends Error {
  constructor(readonly result: ContactGroupActionError) {
    super('Expected contact group error');
  }
}

const fail = (message: string, key: string) => new ExpectedError(actionError(message, `${CONTACT_ERRORS}.${key}`));
const groupNotFound = () => fail('Contact group not found', 'groupNotFound');
const contactNotFound = () => fail('Contact not found', 'notFound');

function expectedErrorFrom(error: unknown): ContactGroupActionError | null {
  if (error instanceof ExpectedError) return error.result;
  switch ((error as { code?: string } | null)?.code) {
    case '23503':
      return actionError(
        'The selected contact, contact group, or board is no longer valid. Please refresh and try again.',
        `${CONTACT_ERRORS}.visibilityReferenceInvalid`
      );
    case '23505':
      return actionError(
        'A contact group with these details already exists for this client.',
        `${CONTACT_ERRORS}.visibilityDuplicate`
      );
    case '22P02':
    case '23514':
      return actionError(
        'Invalid contact group data provided. Please check the group details and selected boards.',
        `${CONTACT_ERRORS}.visibilityInvalidData`
      );
    default:
      return null;
  }
}

async function run<T>(work: (trx: Knex.Transaction) => Promise<T>): Promise<T | ContactGroupActionError> {
  const { knex } = await createTenantKnex();
  try {
    return await withTransaction(knex, work);
  } catch (error) {
    const expected = expectedErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
}

async function assertPermission(user: IUserWithRoles, action: 'read' | 'update', trx: Knex.Transaction): Promise<void> {
  if (await hasMspPermission(user, 'contact', action, trx)) return;
  throw new ExpectedError(action === 'read'
    ? permissionError('Permission denied: Cannot read contacts', `${CONTACT_ERRORS}.permissions.readContacts`)
    : permissionError('Permission denied: Cannot update contacts', `${CONTACT_ERRORS}.permissions.updateContacts`));
}

type Access = { trx: Knex.Transaction; tenant: string; user: IUserWithRoles };

async function assertClientAccess({ trx, tenant, user }: Access, clientId: string, action: 'read' | 'update'): Promise<void> {
  await assertPermission(user, action, trx);
  const scope = await createClientScopeContext(trx, tenant, user);
  const client = await tenantDb(trx, tenant).table('clients').where({ client_id: clientId }).first('client_id');
  if (!client || !(await scope.permits('client', clientId))) {
    throw fail('The selected client is no longer valid', 'clientInvalid');
  }
}

type GroupRow = { group_id: string; client_id: string; name: string; limits_portal_visibility: boolean };

async function loadGroupForUpdate({ trx, tenant, user }: Access, groupId: string): Promise<GroupRow> {
  await assertPermission(user, 'update', trx);
  const group = await tenantDb(trx, tenant).table('client_portal_visibility_groups')
    .where({ group_id: groupId })
    .first('group_id', 'client_id', 'name', 'limits_portal_visibility') as GroupRow | undefined;
  if (!group) throw groupNotFound();
  const scope = await createClientScopeContext(trx, tenant, user);
  if (!(await scope.permits('client', group.client_id))) throw groupNotFound();
  return group;
}

async function readClientContacts(
  { trx, tenant, user }: Access,
  clientId: string
): Promise<Array<ContactGroupMember & { group_id: string | null }>> {
  const query = tenantDb(trx, tenant).table('contacts as c').where('c.client_id', clientId);
  (await (await createClientScopeContext(trx, tenant, user)).narrowing('contact', 'c')).apply(query);
  const rows = await query
    .select('c.contact_name_id', 'c.full_name', 'c.email', 'c.is_inactive', 'c.portal_visibility_group_id')
    .orderBy('c.full_name');
  return rows.map(({ portal_visibility_group_id, is_inactive, ...contact }) => ({
    ...contact,
    is_inactive: Boolean(is_inactive),
    group_id: portal_visibility_group_id ?? null,
  }));
}

/** The groups of a client with their members. `canManage` tells the view whether to offer controls. */
export const listClientContactGroups = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<{ groups: ClientContactGroup[]; canManage: boolean } | ContactGroupActionError> => run(async (trx) => {
  const access = { trx, tenant, user };
  await assertClientAccess(access, clientId, 'read');
  const canManage = await hasMspPermission(user, 'contact', 'update', trx);
  const db = tenantDb(trx, tenant);

  const groups: Array<Omit<ClientContactGroup, 'boards' | 'members'>> = await db.table('client_portal_visibility_groups')
    .where({ client_id: clientId })
    .select('group_id', 'name', 'description', 'limits_portal_visibility', 'ticket_scope', 'asset_scope', 'project_scope')
    .orderBy('name');
  if (groups.length === 0) return { groups: [], canManage };

  const boardQuery = db.table('client_portal_visibility_group_boards as gb');
  db.tenantJoin(boardQuery, 'boards as b', 'b.board_id', 'gb.board_id');
  const boards: Array<{ group_id: string; board_id: string; board_name: string }> = await boardQuery
    .whereIn('gb.group_id', groups.map((group) => group.group_id))
    .select('gb.group_id', 'b.board_id', 'b.board_name')
    .orderBy('b.board_name');
  const contacts = await readClientContacts(access, clientId);

  return {
    canManage,
    groups: groups.map((group) => ({
      ...group,
      boards: boards
        .filter((board) => board.group_id === group.group_id)
        .map(({ board_id, board_name }) => ({ board_id, board_name })),
      members: contacts
        .filter((contact) => contact.group_id === group.group_id)
        .map(({ group_id: _groupId, ...member }) => member),
    })),
  };
}));

/** What the group forms offer: active boards and the client's contacts with the group each is in now. */
export const getClientContactGroupOptions = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<ContactGroupOptions | ContactGroupActionError> => run(async (trx) => {
  const access = { trx, tenant, user };
  await assertClientAccess(access, clientId, 'update');
  const boards = await tenantDb(trx, tenant).table('boards')
    .where('is_inactive', false)
    .select('board_id', 'board_name')
    .orderBy('board_name');
  return { boards, contacts: await readClientContacts(access, clientId) };
}));

function parsePayload(input: ContactGroupPayload): { name: string; description: string | null; boardIds: string[] } {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) throw fail('Group name is required', 'groupNameRequired');
  if (
    !hasValidContactGroupScopes(input) ||
    (input.limitsPortalVisibility !== undefined && typeof input.limitsPortalVisibility !== 'boolean')
  ) {
    throw fail('Invalid contact group data provided.', 'visibilityInvalidData');
  }
  return {
    name,
    description: input.description?.trim() || null,
    boardIds: [...new Set((input.boardIds ?? []).filter(Boolean))],
  };
}

async function writeBoards({ trx, tenant }: Access, groupId: string, boardIds: string[]): Promise<void> {
  if (boardIds.length === 0) return;
  await tenantDb(trx, tenant).table('client_portal_visibility_group_boards')
    .insert(boardIds.map((board_id) => ({ tenant, group_id: groupId, board_id })));
}

export const createClientContactGroup = withAuth(async (
  user,
  { tenant },
  clientId: string,
  input: ContactGroupPayload
): Promise<{ group_id: string } | ContactGroupActionError> => run(async (trx) => {
  const access = { trx, tenant, user };
  await assertClientAccess(access, clientId, 'update');
  const { name, description, boardIds } = parsePayload(input);
  const limits = input.limitsPortalVisibility ?? false;
  if (limits && !(await areContactGroupBoardsSelectable(trx, tenant, boardIds))) {
    throw fail('One or more boards are invalid for this tenant', 'boardsInvalid');
  }

  const [group] = await tenantDb(trx, tenant).table('client_portal_visibility_groups')
    .insert({
      tenant,
      client_id: clientId,
      name,
      description,
      limits_portal_visibility: limits,
      ticket_scope: (limits && input.ticketScope) || 'client',
      asset_scope: (limits && input.assetScope) || 'client',
      project_scope: (limits && input.projectScope) || 'client',
    })
    .returning('group_id');
  if (limits) await writeBoards(access, group.group_id, boardIds);
  return { group_id: group.group_id };
}));

/** Boards and scopes of a group that does not limit are left stored, so switching the limit back on restores them. */
export const updateClientContactGroup = withAuth(async (
  user,
  { tenant },
  groupId: string,
  input: ContactGroupPayload
): Promise<{ group_id: string } | ContactGroupActionError> => run(async (trx) => {
  const access = { trx, tenant, user };
  const group = await loadGroupForUpdate(access, groupId);
  const { name, description, boardIds } = parsePayload(input);
  const limits = input.limitsPortalVisibility ?? group.limits_portal_visibility !== false;
  if (limits && !(await areContactGroupBoardsSelectable(trx, tenant, boardIds, groupId))) {
    throw fail('One or more boards are invalid for this tenant', 'boardsInvalid');
  }

  const db = tenantDb(trx, tenant);
  await db.table('client_portal_visibility_groups')
    .where({ group_id: groupId })
    .update({
      name,
      description,
      limits_portal_visibility: limits,
      ...(limits && input.ticketScope !== undefined ? { ticket_scope: input.ticketScope } : {}),
      ...(limits && input.assetScope !== undefined ? { asset_scope: input.assetScope } : {}),
      ...(limits && input.projectScope !== undefined ? { project_scope: input.projectScope } : {}),
      updated_at: new Date().toISOString(),
    });
  if (limits) {
    await db.table('client_portal_visibility_group_boards').where({ group_id: groupId }).delete();
    await writeBoards(access, groupId, boardIds);
  }
  return { group_id: groupId };
}));

/** Names only the members the tab shows this user; the rest are counted. */
async function readDeleteUsage({ trx, tenant, user }: Access, groupId: string): Promise<ContactGroupUsage> {
  const { apply } = await (await createClientScopeContext(trx, tenant, user)).narrowing('contact');
  const usage = await readContactGroupUsage(trx, { tenant, groupId, narrowMembers: apply });
  if (!usage) throw groupNotFound();
  return usage;
}

export const getContactGroupDeleteImpact = withAuth(async (
  user,
  { tenant },
  groupId: string
): Promise<ContactGroupUsage | ContactGroupActionError> => run(async (trx) => {
  const access = { trx, tenant, user };
  await loadGroupForUpdate(access, groupId);
  return readDeleteUsage(access, groupId);
}));

export const deleteClientContactGroup = withAuth(async (
  user,
  { tenant },
  groupId: string,
  options: { confirmed?: boolean } = {}
): Promise<DeleteContactGroupResult | ContactGroupActionError> => run<DeleteContactGroupResult>(async (trx) => {
  const access = { trx, tenant, user };
  const group = await loadGroupForUpdate(access, groupId);
  if (options.confirmed !== true) {
    const usage = await readDeleteUsage(access, groupId);
    if (usage.members.length > 0 || usage.hiddenMemberCount > 0 || usage.serviceRequests.length > 0) {
      return { ok: false, code: 'CONFIRMATION_REQUIRED', usage };
    }
  }

  const removed = await removeContactGroup(trx, { tenant, groupId });
  if (!removed) throw groupNotFound();
  await auditLog(trx, {
    tenant,
    userId: user.user_id,
    operation: 'contact_group_deleted',
    tableName: 'client_portal_visibility_groups',
    recordId: groupId,
    changedData: {
      removed_contact_ids: removed.contactIds,
      service_request_definition_ids: removed.serviceRequestDefinitionIds,
    },
    details: { group_name: group.name, client_id: group.client_id },
  });
  return { ok: true };
}));

async function loadContactOfGroup(
  { trx, tenant, user }: Access,
  group: GroupRow,
  contactId: string
): Promise<{ portal_visibility_group_id: string | null }> {
  const contact = await tenantDb(trx, tenant).table('contacts')
    .where({ contact_name_id: contactId, client_id: group.client_id })
    .first('portal_visibility_group_id');
  if (!contact) throw contactNotFound();
  const scope = await createClientScopeContext(trx, tenant, user);
  if (!(await scope.permits('contact', contactId))) throw contactNotFound();
  return contact;
}

/** A contact is in one group at a time, so adding one that already has a group moves it once confirmed. */
export const addContactToGroup = withAuth(async (
  user,
  { tenant },
  groupId: string,
  contactId: string,
  options: { confirmMove?: boolean } = {}
): Promise<AddContactToGroupResult | ContactGroupActionError> => run<AddContactToGroupResult>(async (trx) => {
  const access = { trx, tenant, user };
  const group = await loadGroupForUpdate(access, groupId);
  const contact = await loadContactOfGroup(access, group, contactId);
  const currentGroupId = contact.portal_visibility_group_id;
  if (currentGroupId === groupId) return { ok: true };

  const db = tenantDb(trx, tenant);
  if (currentGroupId && options.confirmMove !== true) {
    const current = await db.table('client_portal_visibility_groups')
      .where({ group_id: currentGroupId })
      .first('group_id', 'name', 'limits_portal_visibility');
    if (current) return { ok: false, code: 'ALREADY_IN_GROUP', currentGroup: current };
  }
  await db.table('contacts')
    .where({ contact_name_id: contactId })
    .update({ portal_visibility_group_id: groupId, updated_at: new Date().toISOString() });
  return { ok: true };
}));

export const removeContactFromGroup = withAuth(async (
  user,
  { tenant },
  groupId: string,
  contactId: string
): Promise<{ ok: true } | ContactGroupActionError> => run<{ ok: true }>(async (trx) => {
  const access = { trx, tenant, user };
  const group = await loadGroupForUpdate(access, groupId);
  await loadContactOfGroup(access, group, contactId);
  await tenantDb(trx, tenant).table('contacts')
    .where({ contact_name_id: contactId, portal_visibility_group_id: groupId })
    .update({ portal_visibility_group_id: null, updated_at: new Date().toISOString() });
  return { ok: true };
}));
