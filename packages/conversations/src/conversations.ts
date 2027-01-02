import { CONVERSATION_NAME_MAX_CHARACTERS } from './limits';
/**
 * Conversation primitives. Every one applies the capability gate, the owner access provider and
 * the audience predicate, and scopes every statement to the owner's tenant.
 *
 * Reads never say why they returned nothing: a closed capability, a denied or unsupported record,
 * an unreadable audience and an unknown id all look the same.
 */
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { registerAfterCommit, tenantDb, withTransaction } from '@alga-psa/db';
import { invalidateCapability } from '@alga-psa/core/capability';
import { isConversationUuid, resolveConversationAccess, type ConversationAccess } from './access';
import { followAsAuthor } from './attention';
import { ConversationError } from './errors';
import { isTicketConversationsOpen, requireTicketConversations } from './gate';
import { getConversationKind, requireConversationKind } from './kinds';
import { TICKET_CONVERSATIONS_CAPABILITY } from './participation';
import {
  CONVERSATION_AUDIENCES, type Conversation, type ConversationActor, type ConversationKindDefinition,
  type ConversationOwnerRef, type CreateConversationInput,
} from './types';

const TABLE = 'conversations';
type Db = Knex | Knex.Transaction;
type Allowed = Extract<ConversationAccess, { status: 'allowed' }>;

function toConversation(row: any, access: Allowed, kindRegistered: boolean): Conversation {
  return {
    conversationId: row.conversation_id, tenant: row.tenant, ownerType: row.owner_type, ownerId: row.owner_id,
    name: row.name, kind: row.kind, audience: row.audience, status: row.status, revision: row.revision,
    attentionVersion: row.attention_version, createdBy: row.created_by,
    createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
    kindRegistered, canPost: kindRegistered && access.canWrite &&
      // A reviewed send leaves from the organization's own mailbox, which only its staff may use.
      (getConversationKind(row.kind)?.publish !== 'reviewed_send' || access.reader.kind === 'staff'),
  };
}

/** A stored row remains readable when its kind is unavailable to this tenant. */
async function isKindAvailable(kind: string, tenant: string): Promise<boolean> {
  const registration = getConversationKind(kind);
  if (!registration) return false;
  return registration.isAvailable ? registration.isAvailable(tenant) : true;
}

/** The owner's rows the actor may read. The audience filter is what keeps names and counts hidden. */
function readableRows(db: Db, owner: ConversationOwnerRef, access: Allowed) {
  return tenantDb(db, owner.tenant).table<any>(TABLE)
    .where({ owner_type: owner.ownerType, owner_id: owner.ownerId })
    .whereIn('audience', [...access.audiences]);
}

/** Oldest first. Empty when the actor may see nothing. */
export async function listConversations(db: Db, actor: ConversationActor, owner: ConversationOwnerRef): Promise<Conversation[]> {
  if (!isConversationUuid(owner?.tenant) || !await isTicketConversationsOpen(owner.tenant, 'serve')) return [];
  const access = await resolveConversationAccess(owner, actor, { db });
  if (access.status !== 'allowed') return [];
  const rows = await readableRows(db, owner, access).orderBy('created_at').orderBy('conversation_id');
  const available = new Map<string, boolean>();
  for (const kind of new Set<string>(rows.map((row: any) => row.kind))) {
    available.set(kind, await isKindAvailable(kind, owner.tenant));
  }
  return rows.map((row: any) => toConversation(row, access, available.get(row.kind) === true));
}

/** Advisory count for closing the owner. Stored email conversations remain readable after downgrade. */
export async function countOpenEmailConversations(db: Db, actor: ConversationActor, owner: ConversationOwnerRef): Promise<number> {
  if (!isConversationUuid(owner?.tenant) || !await isTicketConversationsOpen(owner.tenant, 'serve')) return 0;
  const access = await resolveConversationAccess(owner, actor, { db });
  if (access.status !== 'allowed') return 0;
  const row = await readableRows(db, owner, access)
    .where({ kind: 'email', status: 'open' })
    .count('* as count')
    .first();
  return Number(row?.count ?? 0);
}

export async function getConversation(db: Db, actor: ConversationActor, owner: ConversationOwnerRef,
  conversationId: string, options?: { readOnly?: boolean }): Promise<Conversation | null> {
  if (!isConversationUuid(owner?.tenant) || !await isTicketConversationsOpen(owner.tenant, 'serve')) return null;
  const access = await resolveConversationAccess(owner, actor, { db, readOnly: options?.readOnly });
  if (access.status !== 'allowed' || !isConversationUuid(conversationId)) return null;
  const row = await readableRows(db, owner, access).where('conversation_id', conversationId).first();
  return row ? toConversation(row, access, await isKindAvailable(row.kind, owner.tenant)) : null;
}

async function requireAccess(db: Db, actor: ConversationActor, owner: ConversationOwnerRef): Promise<Allowed> {
  const access = await resolveConversationAccess(owner, actor, { db });
  if (access.status === 'unsupported') throw new ConversationError('CONVERSATION_NOT_SUPPORTED');
  if (access.status !== 'allowed') throw new ConversationError('CONVERSATION_NOT_FOUND');
  return access;
}

/**
 * The check posting goes through before it writes. Posting serves what exists, so it stays open
 * with the flag off. The returned `kind.publish` says how this kind sends: only `'post'` may be
 * written directly.
 */
export async function assertConversationPostable(db: Db, actor: ConversationActor, owner: ConversationOwnerRef,
  conversationId: string): Promise<{ conversation: Conversation; kind: ConversationKindDefinition; reader: Allowed['reader'] }> {
  const { conversation, canWrite, reader } = await requireReadableConversation(db, actor, owner, conversationId);
  if (!canWrite) throw new ConversationError('CONVERSATION_FORBIDDEN');
  const kind = requireConversationKind(conversation.kind);
  if (!conversation.kindRegistered) throw new ConversationError('CONVERSATION_KIND_UNAVAILABLE');
  if (!conversation.canPost) throw new ConversationError('CONVERSATION_FORBIDDEN');
  return { conversation, kind, reader };
}

/**
 * The `serve` gate, the access provider and the audience filter for one stored conversation. An
 * unreadable one is reported exactly as a missing one.
 */
export async function requireReadableConversation(db: Db, actor: ConversationActor, owner: ConversationOwnerRef,
  conversationId: string): Promise<{ conversation: Conversation; canWrite: boolean; reader: Allowed['reader'] }> {
  if (!isConversationUuid(owner?.tenant)) throw new ConversationError('CONVERSATION_NOT_FOUND');
  await requireTicketConversations(owner.tenant, 'serve');
  const access = await requireAccess(db, actor, owner);
  const row = isConversationUuid(conversationId)
    ? await readableRows(db, owner, access).where('conversation_id', conversationId).first()
    : undefined;
  if (!row) throw new ConversationError('CONVERSATION_NOT_FOUND');
  return {
    conversation: toConversation(row, access, await isKindAvailable(row.kind, owner.tenant)),
    canWrite: access.canWrite,
    reader: access.reader,
  };
}

/**
 * Idempotent on `creationOperationId`: the same id and request returns the first row, a different
 * request is a conflict. Concurrent calls are settled by the unique key.
 *
 * The owner adapter can require additional creation eligibility inside the write transaction.
 * Pass a connection, or a transaction opened by `withTransaction`: the "this tenant is now served"
 * invalidation runs after that transaction commits and is dropped on rollback.
 */
export async function createConversation(db: Db, actor: ConversationActor, owner: ConversationOwnerRef,
  input: CreateConversationInput, requireEligibility?: (trx: Knex.Transaction, access: Allowed) => Promise<void>,
): Promise<Conversation> {
  if (!isConversationUuid(owner?.tenant)) throw new ConversationError('CONVERSATION_NOT_FOUND');
  await requireTicketConversations(owner.tenant, 'start');

  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  // PostgreSQL text cannot store NUL, and UTF-8 encoding would replace lone surrogates before replay.
  if (!name || name.includes('\0') || /\p{Surrogate}/u.test(name) || [...name].length > CONVERSATION_NAME_MAX_CHARACTERS ||
      !isConversationUuid(input.creationOperationId) || !CONVERSATION_AUDIENCES.includes(input.audience)) {
    throw new ConversationError('INVALID_CONVERSATION');
  }
  const kind = requireConversationKind(input.kind);
  if (!kind.audiences.includes(input.audience)) {
    throw new ConversationError('CONVERSATION_AUDIENCE_NOT_ALLOWED');
  }

  const write = async (trx: Knex.Transaction): Promise<{ conversation: Conversation; inserted: boolean }> => {
    const access = await requireAccess(trx, actor, owner);
    if (!access.canWrite) throw new ConversationError('CONVERSATION_FORBIDDEN');
    if (!access.audiences.includes(input.audience)) throw new ConversationError('CONVERSATION_AUDIENCE_NOT_ALLOWED');
    if (kind.isAvailable && !await kind.isAvailable(owner.tenant)) {
      throw new ConversationError('CONVERSATION_KIND_UNAVAILABLE');
    }
    await requireEligibility?.(trx, access);
    const creation = await kind.prepareCreation?.({ trx, owner, actor, input, access });

    const table = () => tenantDb(trx, owner.tenant).table<any>(TABLE);
    const now = new Date();
    // What makes two requests "the same". Ids are lower-cased as Postgres returns them.
    const request = {
      owner_type: owner.ownerType, owner_id: owner.ownerId.toLowerCase(), name, kind: kind.kind,
      audience: input.audience, created_by: actor.userId.toLowerCase(),
    };
    const [inserted] = await table()
      .insert({ ...request, tenant: owner.tenant, conversation_id: randomUUID(),
        creation_operation_id: input.creationOperationId, created_at: now, updated_at: now })
      .onConflict(['tenant', 'creation_operation_id']).ignore()
      .returning('*');
    if (inserted) {
      await creation?.persist(inserted.conversation_id);
      await followAsAuthor(trx, {
        tenant: inserted.tenant, conversationId: inserted.conversation_id, userId: inserted.created_by,
        ownerType: inserted.owner_type, ownerId: inserted.owner_id,
      }, now);
      return { conversation: toConversation(inserted, access, true), inserted: true };
    }

    // LEVERAGE: friction creation-request-hash — replay compares stored columns because `conversations`
    // has no request hash; whoever adds rename must store one, or a replay after a rename conflicts.
    const first = await table().where('creation_operation_id', input.creationOperationId).first();
    if (!first || Object.entries(request).some(([column, value]) => first[column] !== value) ||
        (creation && !await creation.matchesReplay(first.conversation_id))) {
      throw new ConversationError('CONVERSATION_OPERATION_CONFLICT');
    }
    return { conversation: toConversation(first, access, true), inserted: false };
  };

  return withTransaction(db, async (trx) => {
    // Kind-owned writes are indivisible even when an outer transaction catches a creation error.
    const { conversation, inserted } = kind.prepareCreation && db.isTransaction
      ? await trx.transaction(write)
      : await write(trx);
    if (inserted) {
      registerAfterCommit(trx, () => invalidateCapability(TICKET_CONVERSATIONS_CAPABILITY, owner.tenant),
        'ticket-conversations participation');
    }
    return conversation;
  });
}
