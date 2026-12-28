/**
 * The trace of a requester an unattended write could not keep, in one place.
 *
 * A ticket only ever names a contact of its own client. Where nobody is waiting for an error, the
 * ticket is saved without the other client's contact and this entry says who was left off. The
 * create/update funnel (`TicketModel`) and the writers that insert their own row call it.
 * The activity timeline is internal-only, so the contact's name is not shown to any client.
 */

import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  writeTicketActivity,
} from '../ticketActivity';

export interface DroppedRequesterTrace {
  ticketId: string;
  contactId: string;
  /** One of TICKET_ACTIVITY_SOURCE. */
  source?: string;
  userId?: string | null;
  occurredAt?: Date;
}

export async function recordDroppedRequester(
  trx: Knex.Transaction,
  tenant: string,
  trace: DroppedRequesterTrace
): Promise<void> {
  const contact = await tenantDb(trx, tenant).table('contacts')
    .where({ contact_name_id: trace.contactId })
    .first('full_name');
  await writeTicketActivity(trx, {
    tenant,
    ticketId: trace.ticketId,
    eventType: TICKET_ACTIVITY_EVENT.REQUESTER_DROPPED,
    entityType: TICKET_ACTIVITY_ENTITY.TICKET,
    entityId: trace.ticketId,
    actor: trace.userId
      ? { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: trace.userId }
      : { actorType: TICKET_ACTIVITY_ACTOR.SYSTEM },
    source: trace.source ?? TICKET_ACTIVITY_SOURCE.SYSTEM,
    occurredAt: trace.occurredAt ?? new Date(),
    details: { contact_id: trace.contactId, contact_name: (contact?.full_name as string | undefined) ?? null },
  });
}
