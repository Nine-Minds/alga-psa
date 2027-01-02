import {
  postTicketConversationMessage, withTicketConversationCapability,
} from 'server/src/lib/api/controllers/ApiTicketConversationController';
import { ticketConversationParams } from 'server/src/lib/api/schemas/ticketConversation';

export const POST = withTicketConversationCapability('serve', ticketConversationParams, postTicketConversationMessage);

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
