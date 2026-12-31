import type { Conversation } from '@alga-psa/conversations';
import type { TicketNamedConversationMethods } from '../../../lib/ticketDataSource';

/** Optional edition-specific actions on the selected stream or conversation. */
export interface ConversationToolbarProps {
  id: string;
  ticketId: string;
  source: Conversation | null;
  destinations: Conversation[];
  api: TicketNamedConversationMethods;
  isDestinationOpen: (conversationId: string) => boolean;
  onDialogOpenChange: (open: boolean) => void;
  onPrepared: (conversationId: string | null, navigate: boolean) => void;
}
