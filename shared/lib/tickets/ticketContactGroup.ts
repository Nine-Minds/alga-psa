import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { findClientDefaultContactGroup } from '../../models/clientDefaultContactGroup';
import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  buildCuratedTicketDiffWithLabels,
  writeTicketActivity,
} from '../ticketActivity';

/**
 * The one rule for `tickets.contact_group_id`: a ticket may only carry a contact group of its own
 * client, a new ticket nobody chose a group for starts with the client's default, and moving the
 * ticket to another client drops the group. Every writer calls this.
 */

const TICKET_CONTACT_GROUP_ERROR_CODE = 'TICKET_CONTACT_GROUP_UNAVAILABLE';

/**
 * The same answer for a group that does not exist and for a group of another client. Recognise it
 * with {@link isTicketContactGroupError}: the authorization package, which cannot import this file,
 * raises its own error with the same code when the group is outside the caller's client scope.
 */
export class TicketContactGroupError extends Error {
  readonly code = TICKET_CONTACT_GROUP_ERROR_CODE;
  readonly field = 'contact_group_id';
  readonly messageKey = 'features/tickets:errors.action.contactGroupUnavailable';

  constructor() {
    super("This contact group is not available for the ticket's client. Choose another group.");
    this.name = 'TicketContactGroupError';
  }
}

export function isTicketContactGroupError(
  error: unknown
): error is Error & { field: 'contact_group_id'; messageKey: string } {
  return error instanceof Error
    && (error as { code?: unknown }).code === TICKET_CONTACT_GROUP_ERROR_CODE;
}

/** The share lock keeps a concurrent group delete from clearing its tickets before this one is linked. */
async function lockGroupOfClient(
  conn: Knex | Knex.Transaction,
  tenant: string,
  groupId: string,
  clientId: string | null | undefined
): Promise<boolean> {
  if (!clientId) return false;
  const group = await tenantDb(conn, tenant).table('client_portal_visibility_groups')
    .where({ group_id: groupId, client_id: clientId })
    .forShare()
    .first('group_id');
  return Boolean(group);
}

async function assertGroupOfClient(
  conn: Knex | Knex.Transaction,
  tenant: string,
  groupId: string,
  clientId: string | null | undefined
): Promise<void> {
  if (!(await lockGroupOfClient(conn, tenant, groupId, clientId))) throw new TicketContactGroupError();
}

/**
 * Sharing a ticket with a contact group notifies nobody, so the writer marks an update that changed
 * nothing else. Pass every field the write changed: the event's own `changes` leaves out the client,
 * requester, location and description, so subscribers cannot tell from it.
 */
export function isContactGroupOnlyChange(changedFields: string[]): boolean {
  return changedFields.length === 1 && changedFields[0] === 'contact_group_id';
}

/** The client's default group, unless the board keeps its tickets out. Never a reason to refuse a ticket. */
async function resolveDefaultGroup(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string | null | undefined,
  boardId: string | null | undefined
): Promise<string | null> {
  if (!clientId) return null;
  const group = await findClientDefaultContactGroup(conn, tenant, clientId);
  if (!group) return null;
  if (boardId) {
    const board = await tenantDb(conn, tenant).table('boards')
      .where({ board_id: boardId })
      .first('use_client_default_contact_group');
    if (board?.use_client_default_contact_group === false) return null;
  }
  return (await lockGroupOfClient(conn, tenant, group.group_id, clientId)) ? group.group_id : null;
}

/**
 * `undefined` means nobody said, so the client's default group applies; `null` (or an empty value)
 * means somebody chose none, and is kept. A group chosen by hand wins on every board.
 */
export async function resolveTicketContactGroupForCreate(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: { clientId?: string | null; boardId?: string | null; contactGroupId?: string | null }
): Promise<string | null> {
  if (input.contactGroupId === undefined) return resolveDefaultGroup(conn, tenant, input.clientId, input.boardId);
  if (!input.contactGroupId) return null;
  await assertGroupOfClient(conn, tenant, input.contactGroupId, input.clientId);
  return input.contactGroupId;
}

export interface TicketContactGroupState {
  client_id?: string | null;
  contact_group_id?: string | null;
}

/**
 * Checks and completes an update in place. Call it before any diff is taken, so a group dropped by
 * a client change is part of the change that is recorded and published. A stored group the patch
 * does not touch is not read again.
 */
export async function prepareTicketContactGroupPatch(
  conn: Knex | Knex.Transaction,
  tenant: string,
  current: TicketContactGroupState,
  patch: TicketContactGroupState
): Promise<void> {
  const clientId = patch.client_id === undefined ? current.client_id : patch.client_id;
  const clientChanged = (clientId ?? null) !== (current.client_id ?? null);
  const currentGroupId = current.contact_group_id ?? null;

  if (patch.contact_group_id === undefined) {
    if (clientChanged && currentGroupId) patch.contact_group_id = null;
    return;
  }

  const groupId = patch.contact_group_id || null;
  patch.contact_group_id = groupId;
  if (groupId && (clientChanged || groupId !== currentGroupId)) {
    await assertGroupOfClient(conn, tenant, groupId, clientId);
  }
}

/** Timeline entry for a group set or changed by a writer that records no curated diff of its own. */
export async function recordTicketContactGroupChange(
  trx: Knex.Transaction,
  tenant: string,
  change: {
    ticketId: string;
    from: string | null;
    to: string | null;
    source?: string;
    userId?: string | null;
    occurredAt?: Date;
  }
): Promise<void> {
  if (change.from === change.to) return;
  await writeTicketActivity(trx, {
    tenant,
    ticketId: change.ticketId,
    eventType: TICKET_ACTIVITY_EVENT.UPDATED,
    entityType: TICKET_ACTIVITY_ENTITY.TICKET,
    entityId: change.ticketId,
    actor: change.userId
      ? { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: change.userId }
      : { actorType: TICKET_ACTIVITY_ACTOR.SYSTEM },
    source: change.source ?? TICKET_ACTIVITY_SOURCE.SYSTEM,
    occurredAt: change.occurredAt ?? new Date(),
    changes: await buildCuratedTicketDiffWithLabels(
      trx, tenant, { contact_group_id: change.from }, { contact_group_id: change.to }
    ),
  });
}
