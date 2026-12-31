/**
 * The write side of attention. Every function here runs inside the caller's transaction and does
 * no access check of its own: the writer that calls it has already decided the write is allowed.
 * Per-viewer entry points, which do check access, are in `viewerAttention.ts`.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { queueConversationMessageNotification } from './messageNotificationDispatch';
import type { ConversationMessageOrigin, ConversationStatus } from './types';

/** What each origin does. Only origins with `event` create unread state. */
const ORIGIN_RULES: Record<ConversationMessageOrigin, { event: boolean; reopens: boolean }> = {
  internal_post: { event: true, reopens: false },
  external_reply: { event: true, reopens: true },
  automated_mail: { event: false, reopens: false },
  ai: { event: false, reopens: false },
  system: { event: false, reopens: false },
};

export interface ConversationMessageAttention {
  tenant: string;
  conversationId: string;
  /** A comment already written to a thread of this conversation in the same transaction. */
  commentId: string;
  /** Stated by the writer. Never inferred from the content. */
  origin: ConversationMessageOrigin;
  /** The user who wrote it, who becomes a follower. Null for a sender who is not a user. */
  authorUserId: string | null;
  occurredAt: Date;
}

interface Participant {
  tenant: string;
  conversationId: string;
  userId: string;
  ownerType: string;
  ownerId: string;
}

/** A participant row for `onConflict(PARTICIPANT_KEY)`. */
export function participantRow(participant: Participant, now: Date) {
  return {
    tenant: participant.tenant, conversation_id: participant.conversationId, user_id: participant.userId,
    owner_type: participant.ownerType, owner_id: participant.ownerId, created_at: now, updated_at: now,
  };
}
export const PARTICIPANT_KEY = ['tenant', 'conversation_id', 'user_id'];

/** Creating or posting turns `default` into `on`. An explicit `off` stays. */
export async function followAsAuthor(trx: Knex.Transaction, participant: Participant, now: Date): Promise<void> {
  await tenantDb(trx, participant.tenant).table('conversation_participants')
    .insert({ ...participantRow(participant, now), follow_state: 'on' })
    .onConflict(PARTICIPANT_KEY)
    .merge({ follow_state: 'on', updated_at: now })
    .where('conversation_participants.follow_state', 'default');
}

/** Changes the conversation only. Returns false when it already had that status. */
export async function changeConversationStatus(
  trx: Knex.Transaction, tenant: string, conversationId: string, status: ConversationStatus, now: Date,
): Promise<boolean> {
  // Plain UPDATE of non-key columns: compatible with the key-share lock that publication
  // receipts and events hold on this row. Never take FOR UPDATE here.
  const changed = await tenantDb(trx, tenant).table('conversations')
    .where('conversation_id', conversationId)
    .whereNot('status', status)
    .update({ status, revision: trx.raw('revision + 1'), updated_at: now });
  return changed > 0;
}

/**
 * Records what one new message means for attention: its ordered event, the author's follow and,
 * for an accepted outside reply, the reopen. Call it in the transaction that writes the message,
 * as late as possible: it locks the conversation row until commit, which is what makes positions
 * follow commit order.
 *
 * Returns null, having written nothing, for an origin that deserves no attention, for a message
 * that is unpublished or deleted, and for a message already recorded.
 */
export async function recordConversationMessageAttention(
  trx: Knex.Transaction, message: ConversationMessageAttention,
): Promise<{ position: number } | null> {
  const rule = Object.hasOwn(ORIGIN_RULES, message.origin) ? ORIGIN_RULES[message.origin] : undefined;
  if (!rule) throw new Error('Unknown conversation message origin');
  if (!rule.event) return null;

  const { tenant, conversationId, commentId, origin, authorUserId, occurredAt } = message;
  const scoped = tenantDb(trx, tenant);
  const comments = scoped.table('comments as message').where('message.comment_id', commentId);
  const written = await scoped.tenantJoin(comments, 'comment_threads as thread', 'message.thread_id', 'thread.thread_id', {
    on: (join) => join.andOn('message.ticket_id', '=', 'thread.ticket_id'),
  }).where('thread.conversation_id', conversationId)
    .first('message.publish_state', 'message.deleted_at');
  if (!written) throw new Error('The message is not in this conversation');
  if (written.publish_state !== 'published' || written.deleted_at) return null;

  const events = () => scoped.table('conversation_message_events');
  if (await events().where('comment_id', commentId).first('position')) return null;

  const [conversation] = await scoped.table('conversations')
    .where('conversation_id', conversationId)
    .update({ attention_version: trx.raw('attention_version + 1') })
    .returning(['attention_version', 'owner_type', 'owner_id']);
  if (!conversation) throw new Error('The message is not in this conversation');

  const [event] = await events().insert({
    tenant, conversation_id: conversationId, position: conversation.attention_version,
    owner_type: conversation.owner_type, owner_id: conversation.owner_id,
    comment_id: commentId, author_id: authorUserId, origin, created_at: occurredAt,
    notification_due_at: new Date(),
  }).onConflict(['tenant', 'comment_id']).ignore().returning('position');
  // A concurrent call recorded it first. The unused position is harmless: only order matters.
  if (!event) return null;

  if (authorUserId) {
    await followAsAuthor(trx, {
      tenant, conversationId, userId: authorUserId,
      ownerType: conversation.owner_type, ownerId: conversation.owner_id,
    }, occurredAt);
  }
  if (rule.reopens) await changeConversationStatus(trx, tenant, conversationId, 'open', occurredAt);
  queueConversationMessageNotification(trx, { tenant, commentId });
  return { position: event.position };
}
