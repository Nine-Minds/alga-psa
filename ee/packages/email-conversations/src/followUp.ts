import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { CONVERSATION_AUDIENCES } from '@alga-psa/conversations/server';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import { silentTicketCreation } from '@alga-psa/shared/lib/tickets/ticketLifecycleEvents';
import { hasLiveTicketSeatArrangement } from '@alga-psa/tickets/lib/conversations/seatEligibility';
import { isTicketSharedAcrossTenants } from '@alga-psa/tickets/lib/conversations/sharedTicket';
import { resolveMailboxSender, validateMailboxReadiness } from './mailbox';
import { CHANNELS } from './storage';

export const FOLLOW_UPS = 'email_conversation_follow_ups';

export interface FollowUp {
  source_conversation_id: string;
  source_ticket_id: string;
  destination_conversation_id: string;
  destination_ticket_id: string;
}

export interface EmailConversation {
  conversation_id: string;
  owner_id: string;
  name: string;
  audience: typeof CONVERSATION_AUDIENCES[number];
  created_by: string;
  kind: 'email';
  owner_type: 'ticket';
}

export interface EmailChannel {
  conversation_id: string;
  mailbox_id: string;
  subject: string;
  root_message_id: string | null;
  reference_chain: string[];
  revision: number;
}

interface SourceTicket {
  ticket_id: string;
  client_id: string | null;
  board_id: string | null;
  contact_name_id: string | null;
  contact_group_id: string | null;
  billing_profile_id: string | null;
  location_id: string | null;
  entered_by: string | null;
  assigned_to: string | null;
  assigned_team_id: string | null;
  priority_id: string | null;
  category_id: string | null;
  subcategory_id: string | null;
}

export function lockConversationTicket(trx: Knex.Transaction, tenant: string, ticketId: string) {
  return tenantDb(trx, tenant).table<SourceTicket>('tickets').where({ ticket_id: ticketId }).forNoKeyUpdate()
    .first('ticket_id', 'client_id', 'board_id', 'contact_name_id', 'contact_group_id', 'billing_profile_id', 'location_id',
      'entered_by', 'assigned_to', 'assigned_team_id', 'priority_id', 'category_id', 'subcategory_id');
}

export async function createConversationFollowUp(
  trx: Knex.Transaction, tenant: string, ticket: SourceTicket,
  source: EmailConversation, channel: EmailChannel, now: Date,
) {
  const db = tenantDb(trx, tenant);
  const boardId = ticket.board_id;
  if (!boardId || !ticket.client_id || !CONVERSATION_AUDIENCES.includes(source.audience)
    || await isTicketSharedAcrossTenants(trx, { tenant, ticketId: ticket.ticket_id, boardId })) {
    throw new Error('Invalid source for email conversation follow-up');
  }

  const owner = { tenant, ownerType: 'ticket', ownerId: ticket.ticket_id };
  if (source.audience === 'shared_it' && !await hasLiveTicketSeatArrangement(trx, owner, ticket.client_id, true)) {
    throw new Error('Email conversation follow-up requires a live seat arrangement');
  }
  // Validate configured send and receive readiness using the inbound transaction.
  const sender = await resolveMailboxSender(trx, tenant, channel.mailbox_id);
  await validateMailboxReadiness(trx, tenant, sender, 'configuration');

  // Use the board's default among its open statuses, or its first open status.
  const status = await db.table('statuses')
    .where({ board_id: boardId, status_type: 'ticket', is_closed: false })
    .orderBy('is_default', 'desc', 'last').orderBy('order_number').orderBy('status_id')
    .forShare().first('status_id');
  if (!status) throw new Error('No open status for email conversation follow-up');

  // Use the normal ticket insert and numbering, with a generic title and no
  // TICKET_CREATED notification. The conversation is the only place with mail content.
  const created = await TicketModel.createTicket({
    title: 'Email conversation follow-up',
    board_id: boardId,
    status_id: status.status_id,
    client_id: ticket.client_id,
    contact_id: ticket.contact_name_id ?? undefined,
    contact_group_id: ticket.contact_group_id,
    billing_profile_id: ticket.billing_profile_id,
    location_id: ticket.location_id,
    entered_by: ticket.entered_by ?? undefined,
    assigned_to: ticket.assigned_to,
    assigned_team_id: ticket.assigned_team_id,
    priority_id: ticket.priority_id ?? undefined,
    category_id: ticket.category_id ?? undefined,
    subcategory_id: ticket.subcategory_id ?? undefined,
    source: 'email',
    ticket_origin: 'inbound_email',
  }, tenant, trx, { boardFieldPolicy: 'fallback' }, silentTicketCreation('Private email conversation follow-up'));

  // Assignment and billing defaults may resolve during normal ticket creation.
  // Refuse a new owner whose record-level audience would differ from the source.
  const saved = await lockConversationTicket(trx, tenant, created.ticket_id);
  if (!saved || saved.assigned_to !== ticket.assigned_to || saved.assigned_team_id !== ticket.assigned_team_id
    || saved.entered_by !== ticket.entered_by || saved.billing_profile_id !== ticket.billing_profile_id) {
    throw new Error('Email conversation follow-up ticket scope changed during creation');
  }

  const conversation = {
    conversation_id: randomUUID(), owner_id: created.ticket_id, name: source.name,
    audience: source.audience, created_by: source.created_by, owner_type: 'ticket' as const, kind: 'email' as const,
  };
  // Inbound already serves this kind. The interactive creation API requires
  // a human author and the start flag, and would add a participant.
  await db.table('conversations').insert({
    ...conversation, tenant,
    creation_operation_id: randomUUID(), created_at: now, updated_at: now,
  });
  const destinationChannel = {
    ...channel, conversation_id: conversation.conversation_id, revision: 1,
  };
  await db.table(CHANNELS).insert({ ...destinationChannel, tenant, created_at: now, updated_at: now });
  await db.table(FOLLOW_UPS).insert({
    tenant, source_conversation_id: source.conversation_id, source_ticket_id: ticket.ticket_id,
    destination_conversation_id: conversation.conversation_id, destination_ticket_id: created.ticket_id, created_at: now,
  });
  return { conversation, channel: destinationChannel };
}
