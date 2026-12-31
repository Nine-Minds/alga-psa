import { lazy } from 'react';
import type { ConversationComposerModes } from '@alga-psa/tickets/components/ticket/conversation/composerTypes';

export const conversationComposerModes: ConversationComposerModes = {
  internal: lazy(() => import('./AskAiComposerMode')),
};
