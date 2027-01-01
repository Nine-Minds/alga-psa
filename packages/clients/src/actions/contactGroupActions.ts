'use server';

import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { withAuth } from '@alga-psa/auth';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { isContactGroupInUse, readContactGroupUsage, type ContactGroupUsage } from '@alga-psa/core/server';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { setClientDefaultContactGroup as storeClientDefaultContactGroup } from '@alga-psa/shared/models/clientDefaultContactGroup';
import { countMailableMembersForGroups } from '@alga-psa/shared/lib/tickets/ticketContactGroupRecipients';
import {
  addContactsToGroup,
  countMembersForGroups,
  isContactGroupMembershipError,
  listGroupsForContacts,
  listMembersForGroups,
  removeContactFromGroup as deleteMembership,
} from '@alga-psa/shared/models/contactGroupMembership';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { hasMspPermission } from '../lib/authHelpers';
import {
  ContactGroupInputError,
  deleteContactGroup,
  insertContactGroup,
  listContactGroups,
  updateContactGroup,
  type ContactGroupRecord,
} from '../lib/contactGroupRecords';
import type { ContactGroupPayload } from '../lib/contactGroupValidation';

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

export interface ClientContactGroup extends ContactGroupRecord {
  members: ContactGroupMember[];
}

export interface ContactGroupOptions {
  boards: Array<{ board_id: string; board_name: string }>;
  contacts: Array<ContactGroupMember & { group_ids: string[] }>;
}

export interface ClientContactGroupOption {
  group_id: string;
  name: string;
  member_count: number;
  /** Members a ticket email reaches: active, with an email address. */
  mailable_count: number;
  is_client_default: boolean;
}

export type DeleteContactGroupResult =
  | { ok: true }
  | { ok: false; code: 'CONFIRMATION_REQUIRED'; usage: ContactGroupUsage };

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
  if (error instanceof ContactGroupInputError) return actionError(error.message, `${CONTACT_ERRORS}.${error.key}`);
  if (isContactGroupMembershipError(error)) {
    return (error.code === 'GROUP_NOT_FOUND' ? groupNotFound() : contactNotFound()).result;
  }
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

/** The groups of a client with their members. `canManage` tells the view whether to offer controls. */
export const listClientContactGroups = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<{ groups: ClientContactGroup[]; canManage: boolean } | ContactGroupActionError> => run(async (trx) => {
  const access = { trx, tenant, user };
  await assertClientAccess(access, clientId, 'read');
  const canManage = await hasMspPermission(user, 'contact', 'update', trx);
  const groups = await listContactGroups(trx, tenant, { clientId });
  const members = await listMembersForGroups(trx, tenant, {
    clientId,
    groupIds: groups.map((group) => group.group_id),
    narrow: (await (await createClientScopeContext(trx, tenant, user)).narrowing('contact', 'c')).apply,
  });

  return {
    canManage,
    groups: groups.map((group) => ({
      ...group,
      members: members
        .filter((member) => member.group_id === group.group_id)
        .map(({ group_id: _groupId, ...member }) => member),
    })),
  };
}));

/** The client's groups as a picker shows them, with the one that is its default. */
export const listClientContactGroupOptions = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<{ groups: ClientContactGroupOption[]; canManage: boolean } | ContactGroupActionError> => run(async (trx) => {
  await assertClientAccess({ trx, tenant, user }, clientId, 'read');
  const groups = await listContactGroups(trx, tenant, { clientId });
  const groupIds = groups.map((group) => group.group_id);
  const members = await countMembersForGroups(trx, tenant, { clientId, groupIds });
  const mailable = await countMailableMembersForGroups(trx, tenant, groupIds);
  return {
    canManage: await hasMspPermission(user, 'contact', 'update', trx),
    groups: groups.map(({ group_id, name, is_client_default }) => ({
      group_id,
      name,
      member_count: members.get(group_id) ?? 0,
      mailable_count: mailable.get(group_id) ?? 0,
      is_client_default,
    })),
  };
}));

/** Sets the group new tickets of the client start with, or clears it with `null`. */
export const setClientDefaultContactGroup = withAuth(async (
  user,
  { tenant },
  clientId: string,
  groupId: string | null
): Promise<{ group_id: string | null } | ContactGroupActionError> => run(async (trx) => {
  await assertClientAccess({ trx, tenant, user }, clientId, 'update');
  await storeClientDefaultContactGroup(trx, tenant, { clientId, groupId, actorUserId: user.user_id });
  return { group_id: groupId };
}));

/** What the group forms offer: active boards and the client's contacts with the groups each is in now. */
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
  const query = tenantDb(trx, tenant).table('contacts as c').where('c.client_id', clientId);
  (await (await createClientScopeContext(trx, tenant, user)).narrowing('contact', 'c')).apply(query);
  const contacts: ContactGroupMember[] = await query
    .select('c.contact_name_id', 'c.full_name', 'c.email', 'c.is_inactive')
    .orderBy('c.full_name');
  const groups = await listGroupsForContacts(trx, tenant, contacts.map(({ contact_name_id }) => ({ contact_name_id, client_id: clientId })));
  return {
    boards,
    contacts: contacts.map((contact) => ({
      ...contact,
      is_inactive: Boolean(contact.is_inactive),
      group_ids: (groups.get(contact.contact_name_id) ?? []).map((group) => group.group_id),
    })),
  };
}));

export const createClientContactGroup = withAuth(async (
  user,
  { tenant },
  clientId: string,
  input: ContactGroupPayload
): Promise<{ group_id: string } | ContactGroupActionError> => run(async (trx) => {
  const access = { trx, tenant, user };
  await assertClientAccess(access, clientId, 'update');
  return { group_id: await insertContactGroup(trx, tenant, clientId, input) };
}));

export const updateClientContactGroup = withAuth(async (
  user,
  { tenant },
  groupId: string,
  input: ContactGroupPayload
): Promise<{ group_id: string } | ContactGroupActionError> => run(async (trx) => {
  const access = { trx, tenant, user };
  const group = await loadGroupForUpdate(access, groupId);
  await updateContactGroup(trx, tenant, group, input);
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
    if (isContactGroupInUse(usage)) {
      return { ok: false, code: 'CONFIRMATION_REQUIRED', usage };
    }
  }

  if (!(await deleteContactGroup(trx, tenant, group, user.user_id))) throw groupNotFound();
  return { ok: true };
}));

async function assertContactOfGroup(
  { trx, tenant, user }: Access,
  group: GroupRow,
  contactId: string
): Promise<void> {
  const contact = await tenantDb(trx, tenant).table('contacts')
    .where({ contact_name_id: contactId, client_id: group.client_id })
    .first('contact_name_id');
  if (!contact) throw contactNotFound();
  const scope = await createClientScopeContext(trx, tenant, user);
  if (!(await scope.permits('contact', contactId))) throw contactNotFound();
}

/** Adds to whatever groups the contact is already in; adding a member again changes nothing. */
export const addContactToGroup = withAuth(async (
  user,
  { tenant },
  groupId: string,
  contactId: string
): Promise<{ ok: true } | ContactGroupActionError> => run<{ ok: true }>(async (trx) => {
  const access = { trx, tenant, user };
  await assertContactOfGroup(access, await loadGroupForUpdate(access, groupId), contactId);
  await addContactsToGroup(trx, tenant, { groupId, contactIds: [contactId], createdBy: user.user_id });
  return { ok: true };
}));

export const removeContactFromGroup = withAuth(async (
  user,
  { tenant },
  groupId: string,
  contactId: string
): Promise<{ ok: true } | ContactGroupActionError> => run<{ ok: true }>(async (trx) => {
  const access = { trx, tenant, user };
  await assertContactOfGroup(access, await loadGroupForUpdate(access, groupId), contactId);
  await deleteMembership(trx, tenant, { groupId, contactId });
  return { ok: true };
}));
