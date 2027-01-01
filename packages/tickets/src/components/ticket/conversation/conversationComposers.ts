import { lazy } from 'react';
import { conversationComposerModes as editionComposerModes } from '@enterprise/components/tickets/conversationComposerModes';
import { emailConversationExtension } from '@enterprise/components/tickets/emailConversations';
import type { ConversationComposer, ConversationComposerModes } from './composerTypes';

// Loaded on demand: the editor stays out of ticket screens that never open a named conversation.
const InternalConversationComposer = lazy(() => import('./InternalConversationComposer')
  .then((module) => ({ default: module.InternalConversationComposer as ConversationComposer }))) as unknown as ConversationComposer;

/** Composers by the id a conversation kind registers. An id missing here leaves the conversation read-only. */
const composers: Record<string, ConversationComposer> = {
  internal: InternalConversationComposer,
  ...(emailConversationExtension && { email: emailConversationExtension.Composer }),
};

export function conversationComposer(composerId: string | null | undefined): ConversationComposer | null {
  return composerId && Object.hasOwn(composers, composerId) ? composers[composerId] : null;
}

const conversationComposerModes: ConversationComposerModes = editionComposerModes;

export function conversationComposerMode(composerId: string) {
  return Object.hasOwn(conversationComposerModes, composerId) ? conversationComposerModes[composerId] : null;
}
