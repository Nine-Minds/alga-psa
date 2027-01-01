import {
  listTicketConversations, createTicketConversation, withTicketConversationCapability,
} from 'server/src/lib/api/controllers/ApiTicketConversationController';
import { ticketConversationTicketParams } from 'server/src/lib/api/schemas/ticketConversation';

export const GET = withTicketConversationCapability('list', ticketConversationTicketParams, listTicketConversations);
export const POST = withTicketConversationCapability('start', ticketConversationTicketParams, createTicketConversation);

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
