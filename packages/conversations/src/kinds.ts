/**
 * Conversation kind registry. Community registers `internal`; other editions register their own.
 * A stored row whose kind is not registered is still listed and read, but cannot be created or
 * posted to (that is what a downgraded tenant sees).
 */
import type { Knex } from 'knex';
import type { ConversationAccess } from './access';
import { CONVERSATION_AUDIENCES, type ConversationActor, type ConversationKindDefinition,
  type ConversationOwnerRef, type CreateConversationInput } from './types';
import { ConversationError } from './errors';

export interface ConversationKindRegistration extends ConversationKindDefinition {
  /** Tenant authority is evaluated at use time, independently of process registration. */
  isAvailable?: (tenant: string) => Promise<boolean>;
  /** Runs on every creation attempt, including replay, after owner and audience authorization. */
  prepareCreation?: (context: {
    trx: Knex.Transaction;
    owner: ConversationOwnerRef;
    actor: ConversationActor;
    input: CreateConversationInput;
    access: Extract<ConversationAccess, { status: 'allowed' }>;
  }) => Promise<{
    persist: (conversationId: string) => Promise<void>;
    matchesReplay: (conversationId: string) => Promise<boolean>;
  }>;
}

/** Mirrors `conversations_kind_check`. */
const KIND_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const REGISTRY = Symbol.for('alga-psa.conversations.kinds');
const registry = (): Map<string, ConversationKindRegistration> => {
  const host = globalThis as unknown as Record<symbol, Map<string, ConversationKindRegistration> | undefined>;
  return (host[REGISTRY] ??= new Map());
};

// On globalThis with the registry: the copy that registers at boot and the copy a server action loads
// must agree on which definition object is bound.
const BOUND = Symbol.for('alga-psa.conversations.boundKindDefinitions');
const boundDefinitions: WeakMap<ConversationKindRegistration, ConversationKindRegistration> =
  ((globalThis as unknown as Record<symbol, WeakMap<ConversationKindRegistration, ConversationKindRegistration> | undefined>)[BOUND]
    ??= new WeakMap());

/** The defining server module holds the original object. A registry read grants metadata only. */
export function getBoundConversationKind(definition: ConversationKindRegistration): ConversationKindRegistration | undefined {
  const registered = boundDefinitions.get(definition);
  return registered === getConversationKind(definition.kind) ? registered : undefined;
}

/** Idempotent: registering a kind again replaces its definition. */
export function registerConversationKind(definition: ConversationKindRegistration): void {
  const { kind, audiences, publish, composer } = definition;
  if (!KIND_PATTERN.test(kind)) throw new Error('Invalid conversation kind');
  if (!audiences?.length || audiences.some((audience) => !CONVERSATION_AUDIENCES.includes(audience))) {
    throw new Error('A conversation kind needs at least one named-conversation audience');
  }
  if (publish !== 'post' && publish !== 'reviewed_send') throw new Error('Invalid conversation publish mode');
  if (!composer) throw new Error('A conversation kind needs a composer');
  if (publish === 'reviewed_send' && !definition.prepareCreation) {
    throw new Error('A reviewed-send kind needs creation admission');
  }
  const registration = Object.freeze({ ...definition, audiences: Object.freeze([...audiences]) });
  registry().set(kind, registration);
  boundDefinitions.set(definition, registration);
}
export const unregisterConversationKind = (kind: string): boolean => registry().delete(kind);
export const getConversationKind = (kind: string): ConversationKindRegistration | undefined => registry().get(kind);

/** The check every create and post goes through. */
export function requireConversationKind(kind: string): ConversationKindRegistration {
  const definition = registry().get(kind);
  if (!definition) throw new ConversationError('CONVERSATION_KIND_UNAVAILABLE');
  return definition;
}

export const INTERNAL_CONVERSATION_KIND: ConversationKindDefinition = {
  kind: 'internal', audiences: CONVERSATION_AUDIENCES, publish: 'post', composer: 'internal',
};
