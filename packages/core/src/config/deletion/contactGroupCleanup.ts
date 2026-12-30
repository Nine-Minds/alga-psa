import { predicateReferencesValue, removePredicateValue, type PredicateGroup, type PredicateNode } from '@alga-psa/predicates';
import type { Knex } from 'knex';

/**
 * Lifecycle of a contact group (`client_portal_visibility_groups`): everything that points at one.
 * Raw tenant scoping for the same reason as ./index: core must not depend on @alga-psa/db.
 */
const table = (trx: Knex | Knex.Transaction, tenant: string, name: string): Knex.QueryBuilder =>
  trx(name).where(`${name}.tenant`, tenant);

const GROUP_PATH = 'contact.group.id';
const TAG_PATHS = ['client.tags', 'contact.tags'];

export interface ContactGroupUsage {
  limitsPortalVisibility: boolean;
  /** Whose service requests the group shares with its members; 'contact' shares nobody's. */
  serviceRequestScope: 'client' | 'contact' | 'group';
  /** Members that belong to the group's client. */
  members: Array<{ contact_name_id: string; full_name: string; email: string | null }>;
  /** Members of the group's client that `narrowMembers` kept out of `members`. */
  hiddenMemberCount: number;
  /** Forms whose audience names the group; `leftWithoutAudience` ones are offered to nobody once it is gone. */
  serviceRequests: Array<{ definition_id: string; name: string; leftWithoutAudience: boolean }>;
  /** Tickets shared with the group, open and closed. */
  ticketCount: number;
  /** New tickets of the client start with this group; after the delete they start without one. */
  isClientDefault: boolean;
}

/** Whether deleting the group changes anything beyond the group itself, so the caller has to confirm it. */
export function isContactGroupInUse(usage: ContactGroupUsage): boolean {
  return usage.members.length > 0 || usage.hiddenMemberCount > 0 || usage.serviceRequests.length > 0
    || usage.ticketCount > 0 || usage.isClientDefault;
}

export interface ContactGroupRemoval {
  contactIds: string[];
  serviceRequestDefinitionIds: string[];
  clearedTicketCount: number;
  wasClientDefault: boolean;
}

const isNobody = (audience: PredicateGroup): boolean => audience.join === 'or' && audience.clauses.length === 0;

const tagIds = (node: PredicateNode): string[] => {
  if ('clauses' in node) return node.clauses.flatMap(tagIds);
  return TAG_PATHS.includes(node.path) && Array.isArray(node.value) ? node.value.map(String) : [];
};

async function definitionsReferencingGroup(
  trx: Knex | Knex.Transaction,
  tenant: string,
  groupId: string
): Promise<Array<{ definition_id: string; name: string; audience: PredicateGroup }>> {
  const rows: Array<{ definition_id: string; name: string; audience: PredicateGroup }> = await table(trx, tenant, 'service_request_definitions').select('definition_id', 'name', 'audience').orderBy('name');
  return rows.filter((row) => row.audience && predicateReferencesValue(row.audience, GROUP_PATH, groupId));
}

/**
 * What a delete of the group would touch, or null when the group does not exist. `narrowMembers` limits
 * the named members to the contacts the caller may see; the rest are only counted.
 */
export async function readContactGroupUsage(
  trx: Knex | Knex.Transaction,
  { tenant, groupId, narrowMembers }: {
    tenant: string;
    groupId: string;
    narrowMembers?: <T extends Knex.QueryBuilder>(query: T) => T;
  }
): Promise<ContactGroupUsage | null> {
  const group = await table(trx, tenant, 'client_portal_visibility_groups')
    .where({ group_id: groupId })
    .first('client_id', 'limits_portal_visibility', 'service_request_scope', 'is_client_default');
  if (!group) return null;

  const clientMembersQuery = () => trx('contacts')
    .join('client_portal_visibility_group_contacts as m', function onMembership() {
      this.on('m.tenant', 'contacts.tenant').andOn('m.contact_name_id', 'contacts.contact_name_id');
    })
    .where({ 'contacts.tenant': tenant, 'm.tenant': tenant, 'm.group_id': groupId, 'contacts.client_id': group.client_id });
  const clientMembers: ContactGroupUsage['members'] = await clientMembersQuery()
    .select('contacts.contact_name_id', 'contacts.full_name', 'contacts.email')
    .orderBy('contacts.full_name');
  let members = clientMembers;
  if (narrowMembers && clientMembers.length > 0) {
    const visible = new Set<string>(await narrowMembers(clientMembersQuery()).pluck('contacts.contact_name_id'));
    members = clientMembers.filter((member) => visible.has(member.contact_name_id));
  }
  const definitions = await definitionsReferencingGroup(trx, tenant, groupId);
  const tickets = await table(trx, tenant, 'tickets')
    .where({ contact_group_id: groupId })
    .count<Array<{ count: string }>>('* as count');

  return {
    limitsPortalVisibility: group.limits_portal_visibility !== false,
    serviceRequestScope: group.service_request_scope,
    members,
    hiddenMemberCount: clientMembers.length - members.length,
    serviceRequests: definitions.map(({ definition_id, name, audience }) => ({
      definition_id,
      name,
      leftWithoutAudience: isNobody(removePredicateValue(audience, GROUP_PATH, groupId)),
    })),
    ticketCount: Number(tickets[0].count),
    isClientDefault: group.is_client_default === true,
  };
}

/** Deletes the group and every reference to it. Memberships are deleted here, not left to the cascade. */
export async function removeContactGroup(
  trx: Knex.Transaction,
  { tenant, groupId }: { tenant: string; groupId: string }
): Promise<ContactGroupRemoval | null> {
  const group = await table(trx, tenant, 'client_portal_visibility_groups')
    .where({ group_id: groupId })
    .forUpdate()
    .first('group_id', 'is_client_default');
  if (!group) return null;

  const now = new Date().toISOString();
  const removedMembers = await table(trx, tenant, 'client_portal_visibility_group_contacts')
    .where({ group_id: groupId })
    .delete()
    .returning('contact_name_id') as unknown as Array<{ contact_name_id: string }>;

  const definitions = await definitionsReferencingGroup(trx, tenant, groupId);
  for (const { definition_id } of definitions) {
    const current = await table(trx, tenant, 'service_request_definitions').where({ definition_id }).forUpdate().first('audience');
    if (!current?.audience) continue;
    const audience = removePredicateValue(current.audience, GROUP_PATH, groupId);
    await table(trx, tenant, 'service_request_definitions')
      .where({ definition_id })
      .update({ audience: JSON.stringify(audience), updated_at: now });
    // Dropping a clause can drop the tags that narrowed it.
    await table(trx, tenant, 'tag_references')
      .where({ referrer_type: 'service_request_audience', referrer_id: definition_id })
      .whereNotIn('tag_id', tagIds(audience))
      .delete();
  }

  // Not an edit of the tickets: no updated_at, no timeline entry. The deletion's audit entry has the count.
  // write-admission: exempt — clears the reference to a deleted group, which is client configuration; the ticket's work is untouched.
  const clearedTicketCount: number = await table(trx, tenant, 'tickets')
    .where({ contact_group_id: groupId })
    .update({ contact_group_id: null });

  await table(trx, tenant, 'client_portal_visibility_group_boards').where({ group_id: groupId }).delete();
  await table(trx, tenant, 'client_portal_visibility_groups').where({ group_id: groupId }).delete();

  return {
    contactIds: removedMembers.map((member) => member.contact_name_id),
    serviceRequestDefinitionIds: definitions.map((definition) => definition.definition_id),
    clearedTicketCount,
    wasClientDefault: group.is_client_default === true,
  };
}

/** Groups are configuration owned by the client: they go with it and never block its deletion. */
export async function removeClientContactGroups(
  trx: Knex.Transaction,
  { tenant, clientId }: { tenant: string; clientId: string }
): Promise<void> {
  const groups: Array<{ group_id: string }> = await table(trx, tenant, 'client_portal_visibility_groups')
    .where({ client_id: clientId })
    .select('group_id');
  for (const { group_id } of groups) {
    await removeContactGroup(trx, { tenant, groupId: group_id });
  }
}
