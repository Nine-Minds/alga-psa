import type { Knex } from 'knex';
import { removeContactGroup } from '@alga-psa/core/server';
import { auditLog, tenantDb } from '@alga-psa/db';
import {
  areContactGroupBoardsSelectable,
  hasValidContactGroupScopes,
  type ContactGroupPayload,
  type ContactGroupScope,
  type ContactGroupServiceRequestScope,
} from './contactGroupValidation';

/** A client's contact groups with their boards; the staff screens and the REST API share these. */

export interface ContactGroupRecord {
  group_id: string;
  name: string;
  description: string | null;
  limits_portal_visibility: boolean;
  ticket_scope: ContactGroupScope;
  asset_scope: ContactGroupScope;
  project_scope: ContactGroupScope;
  service_request_scope: ContactGroupServiceRequestScope;
  /** New tickets of the client start with this group. Set through setClientDefaultContactGroup, never with the group's own fields. */
  is_client_default: boolean;
  boards: Array<{ board_id: string; board_name: string }>;
}

/** The groups of a client by name, or the one asked for; empty when it is not a group of that client. */
export async function listContactGroups(
  conn: Knex | Knex.Transaction,
  tenant: string,
  { clientId, groupId }: { clientId: string; groupId?: string }
): Promise<ContactGroupRecord[]> {
  const db = tenantDb(conn, tenant);
  const groups: Array<Omit<ContactGroupRecord, 'boards'>> = await db.table('client_portal_visibility_groups')
    .where({ client_id: clientId, ...(groupId ? { group_id: groupId } : {}) })
    .select('group_id', 'name', 'description', 'limits_portal_visibility', 'ticket_scope', 'asset_scope', 'project_scope', 'service_request_scope', 'is_client_default')
    .orderBy('name');
  if (groups.length === 0) return [];

  const boardQuery = db.table('client_portal_visibility_group_boards as gb');
  db.tenantJoin(boardQuery, 'boards as b', 'b.board_id', 'gb.board_id');
  const boards: Array<{ group_id: string; board_id: string; board_name: string }> = await boardQuery
    .whereIn('gb.group_id', groups.map((group) => group.group_id))
    .select('gb.group_id', 'b.board_id', 'b.board_name')
    .orderBy('b.board_name');
  return groups.map((group) => ({
    ...group,
    boards: boards
      .filter((board) => board.group_id === group.group_id)
      .map(({ board_id, board_name }) => ({ board_id, board_name })),
  }));
}

/** The payload cannot be stored. `key` is relative to `msp/contacts:errors.contact`. */
export class ContactGroupInputError extends Error {
  constructor(message: string, readonly key: string) {
    super(message);
    this.name = 'ContactGroupInputError';
  }
}

function parsePayload(input: ContactGroupPayload): { name: string; description: string | null; boardIds: string[] } {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) throw new ContactGroupInputError('Group name is required', 'groupNameRequired');
  if (
    !hasValidContactGroupScopes(input) ||
    (input.limitsPortalVisibility !== undefined && typeof input.limitsPortalVisibility !== 'boolean')
  ) {
    throw new ContactGroupInputError('Invalid contact group data provided.', 'visibilityInvalidData');
  }
  return {
    name,
    description: input.description?.trim() || null,
    boardIds: [...new Set((input.boardIds ?? []).filter(Boolean))],
  };
}

async function assertBoardsSelectable(trx: Knex.Transaction, tenant: string, boardIds: string[], groupId?: string): Promise<void> {
  if (await areContactGroupBoardsSelectable(trx, tenant, boardIds, groupId)) return;
  throw new ContactGroupInputError('One or more boards are invalid for this tenant', 'boardsInvalid');
}

async function writeBoards(trx: Knex.Transaction, tenant: string, groupId: string, boardIds: string[]): Promise<void> {
  if (boardIds.length === 0) return;
  await tenantDb(trx, tenant).table('client_portal_visibility_group_boards')
    .insert(boardIds.map((board_id) => ({ tenant, group_id: groupId, board_id })));
}

export async function insertContactGroup(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  input: ContactGroupPayload
): Promise<string> {
  const { name, description, boardIds } = parsePayload(input);
  const limits = input.limitsPortalVisibility ?? false;
  if (limits) await assertBoardsSelectable(trx, tenant, boardIds);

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
      service_request_scope: input.serviceRequestScope ?? 'contact',
    })
    .returning('group_id');
  if (limits) await writeBoards(trx, tenant, group.group_id, boardIds);
  return group.group_id;
}

/**
 * Boards and scopes of a group that does not limit are left stored, so switching the limit back on
 * restores them. The service request scope is outside the limit and is always saved.
 */
export async function updateContactGroup(
  trx: Knex.Transaction,
  tenant: string,
  group: { group_id: string; limits_portal_visibility: boolean },
  input: ContactGroupPayload
): Promise<void> {
  const { name, description, boardIds } = parsePayload(input);
  const limits = input.limitsPortalVisibility ?? group.limits_portal_visibility !== false;
  if (limits) await assertBoardsSelectable(trx, tenant, boardIds, group.group_id);

  const db = tenantDb(trx, tenant);
  await db.table('client_portal_visibility_groups')
    .where({ group_id: group.group_id })
    .update({
      name,
      description,
      limits_portal_visibility: limits,
      ...(limits && input.ticketScope !== undefined ? { ticket_scope: input.ticketScope } : {}),
      ...(limits && input.assetScope !== undefined ? { asset_scope: input.assetScope } : {}),
      ...(limits && input.projectScope !== undefined ? { project_scope: input.projectScope } : {}),
      ...(input.serviceRequestScope !== undefined ? { service_request_scope: input.serviceRequestScope } : {}),
      updated_at: new Date().toISOString(),
    });
  if (limits) {
    await db.table('client_portal_visibility_group_boards').where({ group_id: group.group_id }).delete();
    await writeBoards(trx, tenant, group.group_id, boardIds);
  }
}

/** Deletes the group with everything that names it, and records who did. False when it is already gone. */
export async function deleteContactGroup(
  trx: Knex.Transaction,
  tenant: string,
  group: { group_id: string; client_id: string; name: string },
  actorUserId: string | undefined
): Promise<boolean> {
  const removed = await removeContactGroup(trx, { tenant, groupId: group.group_id });
  if (!removed) return false;
  await auditLog(trx, {
    tenant,
    userId: actorUserId,
    operation: 'contact_group_deleted',
    tableName: 'client_portal_visibility_groups',
    recordId: group.group_id,
    changedData: {
      removed_contact_ids: removed.contactIds,
      service_request_definition_ids: removed.serviceRequestDefinitionIds,
      cleared_ticket_count: removed.clearedTicketCount,
      was_client_default: removed.wasClientDefault,
    },
    details: { group_name: group.name, client_id: group.client_id },
  });
  return true;
}
