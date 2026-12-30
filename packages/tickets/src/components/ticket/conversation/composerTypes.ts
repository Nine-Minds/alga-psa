import type { ForwardRefExoticComponent, RefAttributes } from 'react';
import type { TicketConversationViewMessage } from '../../../actions/ticketConversationActions';
import type { TicketNamedConversationMethods } from '../../../lib/ticketDataSource';

export interface ConversationComposerHandle {
  replyTo: (commentId: string) => void;
}

/** What the conversation screen gives the composer its kind names. */
export interface ConversationComposerProps {
  id: string;
  ticketId: string;
  conversationId: string;
  api: TicketNamedConversationMethods;
  messages: TicketConversationViewMessage[];
  maxFileBytes: number;
  onDraftChanged: () => void;
  onMessagesChanged: () => void;
}

export type ConversationComposer = ForwardRefExoticComponent<
  ConversationComposerProps & RefAttributes<ConversationComposerHandle>
>;
