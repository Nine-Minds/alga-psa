/**
 * Conversation kind registry. Community registers `internal`; other editions register their own.
 * A stored row whose kind is not registered is still listed and read, but cannot be created or
 * posted to (that is what a downgraded tenant sees).
 */
import { CONVERSATION_AUDIENCES, type ConversationKindDefinition } from './types';
import { ConversationError } from './errors';

/** Mirrors `conversations_kind_check`. */
const KIND_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const REGISTRY = Symbol.for('alga-psa.conversations.kinds');
const registry = (): Map<string, ConversationKindDefinition> => {
  const host = globalThis as unknown as Record<symbol, Map<string, ConversationKindDefinition> | undefined>;
  return (host[REGISTRY] ??= new Map());
};

/** Idempotent: registering a kind again replaces its definition. */
export function registerConversationKind(definition: ConversationKindDefinition): void {
  const { kind, audiences, publish, composer } = definition;
  if (!KIND_PATTERN.test(kind)) throw new Error('Invalid conversation kind');
  if (!audiences?.length || audiences.some((audience) => !CONVERSATION_AUDIENCES.includes(audience))) {
    throw new Error('A conversation kind needs at least one named-conversation audience');
  }
  if (publish !== 'post' && publish !== 'reviewed_send') throw new Error('Invalid conversation publish mode');
  if (!composer) throw new Error('A conversation kind needs a composer');
  registry().set(kind, Object.freeze({ kind, audiences: Object.freeze([...audiences]), publish, composer }));
}
export const unregisterConversationKind = (kind: string): boolean => registry().delete(kind);
export const getConversationKind = (kind: string): ConversationKindDefinition | undefined => registry().get(kind);

/** The check every create and post goes through. */
export function requireConversationKind(kind: string): ConversationKindDefinition {
  const definition = registry().get(kind);
  if (!definition) throw new ConversationError('CONVERSATION_KIND_UNAVAILABLE');
  return definition;
}

export const INTERNAL_CONVERSATION_KIND: ConversationKindDefinition = {
  kind: 'internal', audiences: CONVERSATION_AUDIENCES, publish: 'post', composer: 'internal',
};
