// Registering is a side effect of importing this module; it opens no connection.
import { registerConversationAccessProvider } from '@alga-psa/conversations/server';
import { nativeTicketConversationAccess } from './ticketAccessProvider';

export function registerTicketConversationAccess(): void {
  registerConversationAccessProvider('ticket', nativeTicketConversationAccess);
}

registerTicketConversationAccess();
