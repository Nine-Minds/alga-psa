/**
 * The access seam: who may reach the conversations of one owning record. The engine asks a
 * registered provider and never learns what a ticket is.
 *
 * A provider answers WHO the actor is as a reader and whether they may write. The engine then
 * decides which audiences that reader sees with `isContentAudienceVisible`, the one predicate.
 *
 * Not decided here: whether `shared_it` is offered at all. Offering it only when the ticket's
 * client has a live seat arrangement is the calling action's rule; this engine does not check it.
 */
import type { Knex } from 'knex';
import { getConnection } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { isContentAudienceVisible, type ContentAudienceReader } from '@alga-psa/shared/lib/contentAudience';
import { CONVERSATION_AUDIENCES, type ConversationActor, type ConversationAudience, type ConversationOwnerRef } from './types';

export type ConversationProviderDecision =
  | { status: 'allowed'; reader: ContentAudienceReader; ownerClientId: string | null; canWrite: boolean }
  | { status: 'denied' }
  /** The provider has no authority over this record (a ticket shared between tenants). */
  | { status: 'unsupported' };

export type ConversationAccess =
  | (Extract<ConversationProviderDecision, { status: 'allowed' }> & { audiences: readonly ConversationAudience[] })
  | { status: 'denied' }
  /** Server callers can tell this from `denied`; user-facing reads must not. */
  | { status: 'unsupported' };

export type ConversationAccessProvider = (
  db: Knex | Knex.Transaction, owner: ConversationOwnerRef, actor: ConversationActor,
  // Read-only callers need the same record scope without probing mutation admission.
  options?: { readOnly?: boolean },
) => Promise<ConversationProviderDecision>;

interface Providers { primary: Map<string, ConversationAccessProvider>; shared: Map<string, ConversationAccessProvider> }
const REGISTRY = Symbol.for('alga-psa.conversations.accessProviders');
const registry = (): Providers => {
  const host = globalThis as unknown as Record<symbol, Providers | undefined>;
  return (host[REGISTRY] ??= { primary: new Map(), shared: new Map() });
};

export function registerConversationAccessProvider(ownerType: string, provider: ConversationAccessProvider): void {
  registry().primary.set(ownerType, provider);
}
/**
 * Takes over the records the primary provider calls `unsupported`, and only those, so it can never
 * widen access to a record the primary provider decides. It must verify the share itself and deny
 * when it cannot: `unsupported` also covers "could not tell whether this is shared".
 */
export function registerSharedConversationAccessProvider(ownerType: string, provider: ConversationAccessProvider): void {
  registry().shared.set(ownerType, provider);
}
export const unregisterConversationAccessProvider = (ownerType: string): boolean => registry().primary.delete(ownerType);
export const unregisterSharedConversationAccessProvider = (ownerType: string): boolean => registry().shared.delete(ownerType);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isConversationUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

const DENIED = { status: 'denied' } as const;

/** Fails closed: a malformed id, unknown owner type, missing provider or provider error is `denied` unless a durable caller
 * opts to handle provider errors as retryable failures. Says nothing about the capability gate; the conversation primitives apply that. */
export async function resolveConversationAccess(
  owner: ConversationOwnerRef, actor: ConversationActor,
  options: { db?: Knex | Knex.Transaction; throwOnProviderError?: boolean; readOnly?: boolean } = {},
): Promise<ConversationAccess> {
  if (![owner?.tenant, owner?.ownerId, actor?.tenant, actor?.userId].every(isConversationUuid)) return DENIED;
  const provider = registry().primary.get(owner.ownerType);
  if (!provider) return DENIED;
  try {
    const db = options.db ?? await getConnection(owner.tenant);
    const admission = { readOnly: options.readOnly };
    let decision = await provider(db, owner, actor, admission);
    if (decision.status === 'unsupported') {
      const shared = registry().shared.get(owner.ownerType);
      if (!shared) return { status: 'unsupported' };
      decision = await shared(db, owner, actor, admission);
      if (decision.status === 'unsupported') return { status: 'unsupported' };
    }
    if (decision.status !== 'allowed' || decision.reader.tenant !== actor.tenant) return DENIED;
    const contentOwner = { tenant: owner.tenant, clientId: decision.ownerClientId };
    const reader = decision.reader;
    const audiences = CONVERSATION_AUDIENCES.filter((audience) => isContentAudienceVisible(audience, contentOwner, reader));
    if (audiences.length === 0) return DENIED;
    return { ...decision, canWrite: !options.readOnly && decision.canWrite === true, audiences };
  } catch (error) {
    logger.warn('conversation_access_failed', {
      event: 'conversation_access_failed', ownerType: owner.ownerType, tenantId: owner.tenant,
      error: error instanceof Error ? error.message : String(error),
    });
    if (options.throwOnProviderError) throw error;
    return DENIED;
  }
}
