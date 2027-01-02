import type { ComponentType } from 'react';
import type { Conversation, ConversationAudience } from '@alga-psa/conversations';
import type { ConversationComposer } from './composerTypes';

/** The kind of conversation chosen in New conversation, when it is not the built-in one. */
export interface ConversationCreationChoice {
  /** Changes with what would be created, so a retry of the same request keeps its operation id. */
  requestKey: string;
  ready: boolean;
  create: (request: { name: string; audience: ConversationAudience; creationOperationId: string }) => Promise<
    { ok: true; conversation: Conversation } | { ok: false; message: string }>;
}

export interface ConversationCreationFieldsProps {
  id: string;
  ticketId: string;
  disabled: boolean;
  /** Null: the dialog creates its built-in kind. */
  onChange: (choice: ConversationCreationChoice | null) => void;
}

export interface ConversationMessageStatusProps {
  id: string;
  ticketId: string;
  conversationId: string;
  commentId: string;
  readOnly?: boolean;
}

/** What the edition adds for email conversations. Community provides nothing. */
export interface EmailConversationExtension {
  Composer: ConversationComposer;
  CreationFields: ComponentType<ConversationCreationFieldsProps>;
  MessageStatus: ComponentType<ConversationMessageStatusProps>;
}
