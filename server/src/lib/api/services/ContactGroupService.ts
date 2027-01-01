/**
 * Contact Group Service
 * A client's contact groups, their members and the groups a contact is in. Same storage path and rules
 * as the staff screens; a client or contact outside the caller's scope reads as missing. Writes go through
 * the shared record authorizer: group writes need update on the owning client, membership writes on the
 * client and then on each affected contact.
 */

import type { Knex } from 'knex';
import { runWithTenant, tenantDb, withTransaction, type ServiceContext } from '@alga-psa/db';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { authorizeRecordMutation, RecordMutationNotFoundError } from '@alga-psa/authorization/recordMutationAuthorization';
import { canonicalUuid } from '@alga-psa/types';
import { isContactGroupInUse, readContactGroupUsage } from '@alga-psa/core/server';
import {
  ContactGroupInputError,
  deleteContactGroup,
  insertContactGroup,
  listContactGroups,
  updateContactGroup,
  type ContactGroupRecord,
} from '@alga-psa/clients/lib/contactGroupRecords';
import { setClientDefaultContactGroup } from '@alga-psa/shared/models/clientDefaultContactGroup';
import {
  addContactsToGroup,
  countMembersForGroups,
  isContactGroupMembershipError,
  listGroupsForContacts,
  listMembersForGroups,
  removeContactFromGroup,
  replaceContactGroups,
  replaceGroupMembers,
  type ContactGroupSummary,
} from '@alga-psa/shared/models/contactGroupMembership';
import { getConnection } from 'server/src/lib/db/db';
import { ConflictError, NotFoundError, ValidationError } from '../middleware/apiMiddleware';
import type { CreateContactGroupData, UpdateContactGroupData } from '../schemas/contactGroup';
import { subjectFromServiceContext } from './serviceContextSubject';

export interface ContactGroupMemberResource {
  contact_name_id: string;
  full_name: string;
  email: string | null;
  is_inactive: boolean;
}

export interface ContactGroupResource extends ContactGroupRecord {
  client_id: string;
  member_count: number;
}

interface Access {
  trx: Knex.Transaction;
  tenant: string;
  userId: string | null;
  subject: ReturnType<typeof subjectFromServiceContext>;
  requestCache: RequestLocalAuthorizationCache;
  scope: Awaited<ReturnType<typeof createClientScopeContext>>;
}

const clientNotFound = () => new NotFoundError('Client not found');
const contactNotFound = () => new NotFoundError('Contact not found');
const groupNotFound = () => new NotFoundError('Contact group not found');
const memberNotFound = () => new NotFoundError('Contact is not a member of this group');

function contactGroupApiError(error: unknown): unknown {
  if (error instanceof ContactGroupInputError) {
    return new ValidationError(error.message);
  }
  if (isContactGroupMembershipError(error)) {
    return error.code === 'GROUP_NOT_FOUND'
      ? new ValidationError('One or more contact groups do not belong to the client of this contact', { group_ids: error.ids })
      : new ValidationError('One or more contacts do not belong to the client of this group', { contact_ids: error.ids });
  }
  switch ((error as { code?: string } | null)?.code) {
    case '23505':
      return new ConflictError('A contact group with this name already exists for this client');
    case '23503':
      return new ValidationError('A contact, contact group or board in the request no longer exists');
    default:
      return error;
  }
}

export class ContactGroupService {
  private async run<T>(context: ServiceContext, work: (access: Access) => Promise<T>): Promise<T> {
    const { tenant } = context;
    const knex = await getConnection(tenant);
    try {
      return await runWithTenant(tenant, () => withTransaction(knex, async (trx) => {
        const subject = subjectFromServiceContext(context);
        const requestCache = new RequestLocalAuthorizationCache();
        return work({
          trx,
          tenant,
          userId: typeof context.userId === 'string' && context.userId ? context.userId : null,
          subject,
          requestCache,
          scope: await createClientScopeContext(trx, tenant, subject, requestCache),
        });
      }));
    } catch (error) {
      throw contactGroupApiError(error);
    }
  }

  async listForClient(clientId: string, context: ServiceContext): Promise<ContactGroupResource[]> {
    return this.run(context, async (access) => {
      await this.assertClient(access, clientId);
      return this.loadGroups(access, clientId);
    });
  }

  async getForClient(
    clientId: string,
    groupId: string,
    context: ServiceContext
  ): Promise<ContactGroupResource & { members: ContactGroupMemberResource[] }> {
    return this.run(context, async (access) => this.loadGroupWithMembers(access, clientId, groupId));
  }

  async create(clientId: string, data: CreateContactGroupData, context: ServiceContext) {
    return this.run(context, async (access) => {
      await this.assertClient(access, clientId);
      await this.authorizeWrite(access, 'client', clientId, clientNotFound);
      const { trx, tenant, userId } = access;
      const groupId = await insertContactGroup(trx, tenant, clientId, {
        name: data.name,
        description: data.description,
        limitsPortalVisibility: data.limits_portal_visibility,
        ticketScope: data.ticket_scope,
        assetScope: data.asset_scope,
        projectScope: data.project_scope,
        serviceRequestScope: data.service_request_scope,
        boardIds: data.board_ids,
      });
      if (data.contact_ids?.length) {
        await this.assertContactsInScope(access, data.contact_ids);
        await this.authorizeContactWrites(access, data.contact_ids);
        await addContactsToGroup(trx, tenant, { groupId, contactIds: data.contact_ids, createdBy: userId });
      }
      if (data.is_client_default) {
        await setClientDefaultContactGroup(trx, tenant, { clientId, groupId, actorUserId: userId });
      }
      return this.loadGroupWithMembers(access, clientId, groupId);
    });
  }

  async update(clientId: string, groupId: string, data: UpdateContactGroupData, context: ServiceContext) {
    return this.run(context, async (access) => {
      const group = await this.loadGroup(access, clientId, groupId);
      await this.authorizeWrite(access, 'client', clientId, groupNotFound);
      await updateContactGroup(access.trx, access.tenant, group, {
        name: data.name ?? group.name,
        description: data.description === undefined ? group.description : data.description,
        limitsPortalVisibility: data.limits_portal_visibility,
        ticketScope: data.ticket_scope,
        assetScope: data.asset_scope,
        projectScope: data.project_scope,
        serviceRequestScope: data.service_request_scope,
        boardIds: data.board_ids ?? group.boards.map((board) => board.board_id),
      });
      // `false` clears only this group's own mark, never the default another group holds.
      if (data.is_client_default !== undefined && data.is_client_default !== group.is_client_default) {
        await setClientDefaultContactGroup(access.trx, access.tenant, {
          clientId,
          groupId: data.is_client_default ? groupId : null,
          actorUserId: access.userId,
        });
      }
      return this.loadGroupWithMembers(access, clientId, groupId);
    });
  }

  /** Refused with what the delete would touch unless forced: members and tickets lose the group, forms lose the audience clause. */
  async delete(clientId: string, groupId: string, force: boolean, context: ServiceContext): Promise<void> {
    return this.run(context, async (access) => {
      const { trx, tenant, userId, scope } = access;
      const group = await this.loadGroup(access, clientId, groupId);
      await this.authorizeWrite(access, 'client', clientId, groupNotFound);
      if (!force) {
        const usage = await readContactGroupUsage(trx, {
          tenant,
          groupId,
          narrowMembers: (await scope.narrowing('contact')).apply,
        });
        if (usage && isContactGroupInUse(usage)) {
          throw new ConflictError('Contact group is in use. Repeat the request with force=true to delete it.', {
            limits_portal_visibility: usage.limitsPortalVisibility,
            service_request_scope: usage.serviceRequestScope,
            members: usage.members,
            hidden_member_count: usage.hiddenMemberCount,
            service_requests: usage.serviceRequests.map(({ definition_id, name, leftWithoutAudience }) => ({
              definition_id,
              name,
              left_without_audience: leftWithoutAudience,
            })),
            ticket_count: usage.ticketCount,
            is_client_default: usage.isClientDefault,
          });
        }
      }
      if (!(await deleteContactGroup(trx, tenant, group, userId ?? undefined))) throw groupNotFound();
    });
  }

  async listMembers(clientId: string, groupId: string, context: ServiceContext): Promise<ContactGroupMemberResource[]> {
    return this.run(context, async (access) => {
      await this.loadGroup(access, clientId, groupId);
      return this.loadMembers(access, clientId, groupId);
    });
  }

  async addMembers(clientId: string, groupId: string, contactIds: string[], context: ServiceContext) {
    return this.run(context, async (access) => {
      await this.loadGroup(access, clientId, groupId);
      await this.authorizeWrite(access, 'client', clientId, groupNotFound);
      await this.assertContactsInScope(access, contactIds);
      await this.authorizeContactWrites(access, contactIds);
      await addContactsToGroup(access.trx, access.tenant, { groupId, contactIds, createdBy: access.userId });
      return this.loadMembers(access, clientId, groupId);
    });
  }

  /** Members the caller may not see are not in the list it sends, so they stay. */
  async replaceMembers(clientId: string, groupId: string, contactIds: string[], context: ServiceContext) {
    return this.run(context, async (access) => {
      const { trx, tenant, userId } = access;
      await this.loadGroup(access, clientId, groupId);
      await this.authorizeWrite(access, 'client', clientId, groupNotFound);
      await this.assertContactsInScope(access, contactIds);
      const visible = new Set((await this.loadMembers(access, clientId, groupId)).map((member) => member.contact_name_id));
      // The contacts being removed (the visible members) are written too.
      await this.authorizeContactWrites(access, [...contactIds, ...visible]);
      const all = await listMembersForGroups(trx, tenant, { clientId, groupIds: [groupId] });
      await replaceGroupMembers(trx, tenant, {
        groupId,
        contactIds,
        keepContactIds: all.map((member) => member.contact_name_id).filter((id) => !visible.has(id)),
        createdBy: userId,
      });
      return this.loadMembers(access, clientId, groupId);
    });
  }

  async removeMember(clientId: string, groupId: string, contactId: string, context: ServiceContext): Promise<void> {
    return this.run(context, async (access) => {
      await this.loadGroup(access, clientId, groupId);
      await this.authorizeWrite(access, 'client', clientId, groupNotFound);
      if (!(await access.scope.permits('contact', contactId))) throw memberNotFound();
      await this.authorizeWrite(access, 'contact', contactId, memberNotFound);
      if (!(await removeContactFromGroup(access.trx, access.tenant, { groupId, contactId }))) throw memberNotFound();
    });
  }

  async listForContact(contactId: string, context: ServiceContext): Promise<ContactGroupSummary[]> {
    return this.run(context, async (access) => this.loadContactGroups(access, contactId));
  }

  async replaceForContact(contactId: string, groupIds: string[], context: ServiceContext): Promise<ContactGroupSummary[]> {
    return this.run(context, async (access) => {
      const { client_id } = await this.assertContact(access, contactId);
      if (client_id) await this.authorizeWrite(access, 'client', client_id, contactNotFound);
      const contact = await this.authorizeWrite(access, 'contact', contactId, contactNotFound);
      // Moved to another client while the first client was being locked.
      if (contact.client_id !== client_id) throw contactNotFound();
      await replaceContactGroups(access.trx, access.tenant, { contactId, groupIds, createdBy: access.userId });
      return this.loadContactGroups(access, contactId);
    });
  }

  /** Locks the record and requires update on it; a refused record reads as the given "not found". */
  private async authorizeWrite(
    { trx, tenant, subject, requestCache }: Access,
    resourceType: 'client' | 'contact',
    recordId: string,
    notFound: () => NotFoundError
  ) {
    try {
      return await authorizeRecordMutation(trx, { tenant, user: subject, resourceType, action: 'update', recordId, requestCache });
    } catch (error) {
      if (error instanceof RecordMutationNotFoundError) throw notFound();
      throw error;
    }
  }

  /** One at a time in ID order, so two writers lock shared contacts in the same order. */
  private async authorizeContactWrites(access: Access, contactIds: string[]): Promise<void> {
    for (const contactId of [...new Set(contactIds.map((id) => canonicalUuid(id)))].sort()) {
      await this.authorizeWrite(access, 'contact', contactId, contactNotFound);
    }
  }

  private async assertClient({ trx, tenant, scope }: Access, clientId: string): Promise<void> {
    const client = await tenantDb(trx, tenant).table('clients').where({ client_id: clientId }).first('client_id');
    if (!client || !(await scope.permits('client', clientId))) throw clientNotFound();
  }

  private async assertContact({ trx, tenant, scope }: Access, contactId: string): Promise<{ client_id: string | null }> {
    const contact = await tenantDb(trx, tenant).table('contacts').where({ contact_name_id: contactId }).first('client_id');
    if (!contact || !(await scope.permits('contact', contactId))) throw contactNotFound();
    return contact;
  }

  /** A contact the caller may not see is refused exactly like one of another client. */
  private async assertContactsInScope({ trx, tenant, scope }: Access, contactIds: string[]): Promise<void> {
    if (contactIds.length === 0) return;
    const query = tenantDb(trx, tenant).table('contacts as c').whereIn('c.contact_name_id', contactIds);
    const visible = new Set<string>(await (await scope.narrowing('contact', 'c')).apply(query).pluck('c.contact_name_id'));
    const missing = contactIds.filter((id) => !visible.has(id));
    if (missing.length > 0) {
      throw new ValidationError('One or more contacts do not belong to the client of this group', { contact_ids: missing });
    }
  }

  private async loadGroups({ trx, tenant }: Access, clientId: string, groupId?: string): Promise<ContactGroupResource[]> {
    const groups = await listContactGroups(trx, tenant, { clientId, groupId });
    const counts = await countMembersForGroups(trx, tenant, { clientId, groupIds: groups.map((group) => group.group_id) });
    return groups.map((group) => ({
      ...group,
      client_id: clientId,
      member_count: counts.get(group.group_id) ?? 0,
    }));
  }

  private async loadGroup(access: Access, clientId: string, groupId: string): Promise<ContactGroupResource> {
    await this.assertClient(access, clientId);
    const [group] = await this.loadGroups(access, clientId, groupId);
    if (!group) throw groupNotFound();
    return group;
  }

  private async loadMembers({ trx, tenant, scope }: Access, clientId: string, groupId: string): Promise<ContactGroupMemberResource[]> {
    const members = await listMembersForGroups(trx, tenant, {
      clientId,
      groupIds: [groupId],
      narrow: (await scope.narrowing('contact', 'c')).apply,
    });
    return members.map(({ group_id: _groupId, ...member }) => member);
  }

  private async loadGroupWithMembers(access: Access, clientId: string, groupId: string) {
    const group = await this.loadGroup(access, clientId, groupId);
    return { ...group, members: await this.loadMembers(access, clientId, groupId) };
  }

  private async loadContactGroups(access: Access, contactId: string): Promise<ContactGroupSummary[]> {
    const { client_id } = await this.assertContact(access, contactId);
    const groups = await listGroupsForContacts(access.trx, access.tenant, [{ contact_name_id: contactId, client_id }]);
    return groups.get(contactId) ?? [];
  }
}
