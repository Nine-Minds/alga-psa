import type { ComponentType, ForwardRefExoticComponent, RefAttributes } from 'react';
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
  audienceLabel?: string;
  onDraftChanged: () => void;
  onMessagesChanged: () => void;
}

export type ConversationComposer = ForwardRefExoticComponent<
  ConversationComposerProps & RefAttributes<ConversationComposerHandle>
>;

export interface ConversationComposerModeProps {
  id: string;
  ticketId: string;
  conversationId: string;
  audienceLabel: string;
  active: boolean;
  setActive: (active: boolean) => void;
  onMessagesChanged: () => void;
}

/** Optional alternate modes contributed by the edition for a registered composer. */
export type ConversationComposerModes = Readonly<Record<string, ComponentType<ConversationComposerModeProps>>>;
