import { lazy } from 'react';
import type { ConversationComposer } from '@alga-psa/tickets/components/ticket/conversation/composerTypes';
import type { EmailConversationExtension } from '@alga-psa/tickets/components/ticket/conversation/emailConversationTypes';

// Loaded on demand, like the other conversation composers.
export const emailConversationExtension: EmailConversationExtension | null = {
  Composer: lazy(() => import('./email/EmailConversationComposer')) as unknown as ConversationComposer,
  CreationFields: lazy(() => import('./email/EmailConversationCreationFields')),
  MessageStatus: lazy(() => import('./email/EmailMessageStatus')),
};
