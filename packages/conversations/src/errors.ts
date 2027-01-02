import type { ConversationErrorCode } from './types';

const MESSAGES: Record<ConversationErrorCode, string> = {
  INVALID_CONVERSATION_DRAFT: 'The draft is not valid.',
  CONVERSATION_DRAFT_CONFLICT: 'The draft has changed. Reload it before retrying.',
  CONVERSATION_DRAFT_COMMENT_NOT_FOUND: 'The published comment does not match this prepared draft.',
  CONVERSATION_UNAVAILABLE: 'This feature is not available.',
  INVALID_CONVERSATION_MESSAGE: 'The message is not valid.',
  CONVERSATION_PARENT_NOT_FOUND: 'The message you are replying to is not available.',
  CONVERSATION_MENTION_NOT_ALLOWED: 'A mention refers to someone who cannot read this conversation.',
  INVALID_CONVERSATION: 'The conversation is not valid.',
  CONVERSATION_NOT_FOUND: 'The conversation is not available.',
  CONVERSATION_FORBIDDEN: 'You do not have permission to change this conversation.',
  CONVERSATION_NOT_SUPPORTED: 'Conversations are not supported on this record yet.',
  CONVERSATION_KIND_UNAVAILABLE: 'This kind of conversation is not available.',
  CONVERSATION_AUDIENCE_NOT_ALLOWED: 'This audience is not allowed for this conversation.',
  CONVERSATION_OPERATION_CONFLICT: 'This operation was already used for a different request.',
};

/** Messages are fixed: they never echo tenant, owner or conversation details. */
export class ConversationError extends Error {
  constructor(public readonly code: ConversationErrorCode) {
    super(MESSAGES[code]);
    this.name = 'ConversationError';
  }
}
// By name, not `instanceof`: Next bundles this module more than once, and a kind registered by one copy
// throws into callers holding another.
export const isConversationError = (error: unknown): error is ConversationError =>
  error instanceof Error && error.name === 'ConversationError' && 'code' in error;
