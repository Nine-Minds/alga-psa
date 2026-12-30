import { lazy } from 'react';
import { conversationComposerModes } from '@enterprise/components/tickets/conversationComposerModes';
import type { ConversationComposer } from './composerTypes';

// Loaded on demand: the editor stays out of ticket screens that never open a named conversation.
const InternalConversationComposer = lazy(() => import('./InternalConversationComposer')
  .then((module) => ({ default: module.InternalConversationComposer as ConversationComposer }))) as unknown as ConversationComposer;

/** Composers by the id a conversation kind registers. An id missing here leaves the conversation read-only. */
const composers: Record<string, ConversationComposer> = {
  internal: InternalConversationComposer,
};

export function conversationComposer(composerId: string | null | undefined): ConversationComposer | null {
  return composerId && Object.hasOwn(composers, composerId) ? composers[composerId] : null;
}

export function conversationComposerMode(composerId: string) {
  return Object.hasOwn(conversationComposerModes, composerId) ? conversationComposerModes[composerId] : null;
}
