import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  writeTicketActivity,
} from '@alga-psa/shared/lib/ticketActivity';
import {
  getTicketContactGroupRecipients,
  listTicketContactGroupRecipients,
  type TicketContactGroupMember,
  type TicketContactGroupRecipients,
} from '@alga-psa/shared/lib/tickets/ticketContactGroupRecipients';
import { normalizeRecipientEmail } from './watcherRecipients';

/** A ticket row carrying `ticket_id` and `contact_group_id`. */
type GroupedTicket = Record<string, any>;

export type ContactGroupNotification = 'created' | 'updated' | 'assigned' | 'comment' | 'closed' | 'auto_close_warning';

interface ContactGroupRound {
  db: Knex;
  tenantId: string;
  ticket: GroupedTicket;
  notification: ContactGroupNotification;
  /** The comment the email quotes, when it is this ticket's own. */
  commentId?: string;
  /** Whether this event's email reached the (normalized) address, as a member or as anyone else. */
  isReached: (email: string) => boolean;
}

/** One statement for all the tickets that carry a group, none when no ticket does. */
export async function loadContactGroupRecipients(
  db: Knex,
  tenantId: string,
  tickets: readonly GroupedTicket[]
): Promise<Map<string, TicketContactGroupRecipients>> {
  const ticketIds = tickets.filter((ticket) => ticket.contact_group_id).map((ticket) => ticket.ticket_id);
  if (ticketIds.length === 0) return new Map();
  try {
    return await listTicketContactGroupRecipients(db, tenantId, ticketIds);
  } catch (error) {
    logger.error('[ContactGroupRecipients] Could not read contact group members', { tenantId, ticketIds, error });
    return new Map();
  }
}

/** Tells staff in the ticket's activity how many members this email round reached. Never throws. */
export async function recordContactGroupNotified(
  round: ContactGroupRound & { group: TicketContactGroupRecipients }
): Promise<void> {
  const { db, tenantId, ticket, group, notification, commentId, isReached } = round;
  try {
    await writeTicketActivity(db, {
      tenant: tenantId,
      ticketId: ticket.ticket_id,
      eventType: TICKET_ACTIVITY_EVENT.CONTACT_GROUP_NOTIFIED,
      entityType: commentId ? TICKET_ACTIVITY_ENTITY.COMMENT : TICKET_ACTIVITY_ENTITY.TICKET,
      entityId: commentId ?? ticket.ticket_id,
      actor: { actorType: TICKET_ACTIVITY_ACTOR.SYSTEM },
      source: TICKET_ACTIVITY_SOURCE.SYSTEM,
      details: {
        group_id: group.groupId,
        group_name: group.groupName,
        notification,
        member_count: group.members.length,
        notified_count: group.members.filter((member) => isReached(normalizeRecipientEmail(member.email))).length,
      },
    });
  } catch (error) {
    logger.error('[ContactGroupRecipients] Could not record the contact group notification', {
      tenantId, ticketId: ticket.ticket_id, notification, error,
    });
  }
}

/**
 * Sends the requester's email of one event to each member of the ticket's contact group, then
 * records the round. Call it after every other send: `send` skips an address already written to, so
 * nobody else's copy depends on the group.
 *
 * Never throws. A rethrow would redeliver the event and mail the requester again because one
 * member's copy failed; that member is missing from the recorded count instead.
 *
 * `group` is for callers that resolved several tickets at once; left out, it is read here.
 */
export async function sendContactGroupCopies(
  round: ContactGroupRound & {
    group?: TicketContactGroupRecipients | null;
    send: (member: TicketContactGroupMember) => Promise<unknown>;
  }
): Promise<void> {
  const { db, tenantId, ticket, notification, send } = round;
  if (!ticket.contact_group_id) return;

  let group = round.group;
  if (group === undefined) {
    try {
      group = await getTicketContactGroupRecipients(db, tenantId, ticket.ticket_id);
    } catch (error) {
      logger.error('[ContactGroupRecipients] Could not read contact group members', { tenantId, ticketId: ticket.ticket_id, error });
    }
  }
  if (!group) return;

  for (const member of group.members) {
    try {
      await send(member);
    } catch (error) {
      logger.error('[ContactGroupRecipients] Contact group member email failed', {
        tenantId, ticketId: ticket.ticket_id, notification, contactId: member.contactId, error,
      });
    }
  }
  await recordContactGroupNotified({ ...round, group });
}
