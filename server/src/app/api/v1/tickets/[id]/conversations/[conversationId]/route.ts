import {
  getTicketConversation, withTicketConversationCapability,
} from 'server/src/lib/api/controllers/ApiTicketConversationController';
import { ticketConversationParams } from 'server/src/lib/api/schemas/ticketConversation';

export const GET = withTicketConversationCapability('serve', ticketConversationParams, getTicketConversation);

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
