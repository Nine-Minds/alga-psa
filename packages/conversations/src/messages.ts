import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { extractMentionUserIds } from '@alga-psa/shared/lib/mentionUserIds';
import { isConversationUuid, resolveConversationAccess } from './access';
import { recordConversationMessageAttention } from './attention';
import { assertConversationPostable } from './conversations';
import { ConversationError } from './errors';
import type {
  Conversation, ConversationActor, ConversationMessagePublication, ConversationOwnerRef, PostConversationMessageInput,
} from './types';

interface PublicationReceipt {
  request_hash: string;
  comment_id: string;
  thread_id: string | null;
}

async function resolveReplyThread(trx: Knex.Transaction, destination: Conversation, parentCommentId: string): Promise<string> {
  const scoped = tenantDb(trx, destination.tenant);
  const parents = scoped.table('comments as parent').where({
    'parent.ticket_id': destination.ownerId,
    'parent.comment_id': parentCommentId,
    'parent.is_internal': true,
    'parent.publish_state': 'published',
  }).whereNull('parent.deleted_at');
  // Keep the parent live until the reply commits. Named deletion locks the same comment row.
  const parent = await scoped.tenantJoin(parents, 'comment_threads as thread', 'parent.thread_id', 'thread.thread_id', {
    on: (join) => join.andOn('parent.ticket_id', '=', 'thread.ticket_id'),
  }).where({
    'thread.conversation_id': destination.conversationId,
    'thread.collaboration_audience': destination.audience,
    'thread.is_internal': true,
  }).forShare('parent').first('parent.thread_id');
  if (!parent) throw new ConversationError('CONVERSATION_PARENT_NOT_FOUND');
  return parent.thread_id;
}

export async function assertMentionsReadable(trx: Knex.Transaction, conversation: Conversation, content: string): Promise<void> {
  const { tenant, ownerType, ownerId, audience } = conversation;
  const owner = { tenant, ownerType, ownerId };
  const mentions = extractMentionUserIds(content, { includeNestedContent: true });
  for (const userId of new Set(mentions.map((id) => id.toLowerCase()))) {
    // Broadcast mentions have no individual reader whose access can be checked.
    if (!isConversationUuid(userId)) throw new ConversationError('CONVERSATION_MENTION_NOT_ALLOWED');
    const access = await resolveConversationAccess(owner, { tenant, userId }, { db: trx });
    if (access.status !== 'allowed' || !access.audiences.includes(audience)) {
      throw new ConversationError('CONVERSATION_MENTION_NOT_ALLOWED');
    }
  }
}

/** The direct internal publisher. Its transaction (or savepoint) owns the operation claim,
 * named thread and message. Calling it never enters native ticket comment processing. */
export async function publishConversationMessage(
  db: Knex | Knex.Transaction, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string,
  input: PostConversationMessageInput, parentCommentId: string | null,
): Promise<ConversationMessagePublication> {
  const { operationId, content } = input ?? {};
  if (!isConversationUuid(operationId) || typeof content !== 'string' || !content.trim() ||
      content.includes('\0') || /\p{Surrogate}/u.test(content)) {
    throw new ConversationError('INVALID_CONVERSATION_MESSAGE');
  }
  if (parentCommentId !== null && !isConversationUuid(parentCommentId)) {
    throw new ConversationError('CONVERSATION_PARENT_NOT_FOUND');
  }
  if (owner.ownerType !== 'ticket') throw new ConversationError('CONVERSATION_NOT_SUPPORTED');
  if (actor.tenant.toLowerCase() !== owner.tenant.toLowerCase()) {
    throw new ConversationError('CONVERSATION_NOT_FOUND');
  }

  return db.transaction(async (trx) => {
    const requireInternalDestination = async () => {
      const { conversation, kind } = await assertConversationPostable(trx, actor, owner, conversationId);
      if (kind.kind !== 'internal' || kind.publish !== 'post' || !kind.audiences.includes(conversation.audience)) {
        throw new ConversationError('CONVERSATION_KIND_UNAVAILABLE');
      }
      return conversation;
    };
    const conversation = await requireInternalDestination();
    const { tenant, ownerType, ownerId, audience } = conversation;
    const authorId = actor.userId.toLowerCase();
    const parentId = parentCommentId?.toLowerCase() ?? null;
    const requestHash = createHash('sha256').update(JSON.stringify([
      tenant, authorId, ownerType, ownerId, conversation.conversationId, conversation.kind, audience, parentId, content,
    ])).digest('hex');

    const scoped = tenantDb(trx, tenant);
    const receipts = () => scoped.table('conversation_message_publications');
    const now = new Date();
    const commentId = randomUUID();

    const [claim] = await receipts().insert({
      tenant, operation_id: operationId, conversation_id: conversation.conversationId, owner_type: ownerType,
      owner_id: ownerId, author_id: authorId, request_hash: requestHash, comment_id: commentId, created_at: now,
    }).onConflict(['tenant', 'operation_id']).ignore().returning('operation_id');

    if (!claim) {
      // The insert may have waited for another transaction. Check current authority before replay.
      await requireInternalDestination();
      const first: PublicationReceipt | undefined = await receipts().where({
        operation_id: operationId, owner_type: ownerType, owner_id: ownerId,
        conversation_id: conversation.conversationId, author_id: authorId,
      }).first('request_hash', 'comment_id', 'thread_id');
      if (!first || first.request_hash !== requestHash) {
        throw new ConversationError('CONVERSATION_OPERATION_CONFLICT');
      }
      if (!first.thread_id) throw new Error('Conversation publication receipt is incomplete');
      return { commentId: first.comment_id, threadId: first.thread_id };
    }

    const threadId = parentId === null ? randomUUID() : await resolveReplyThread(trx, conversation, parentId);
    await assertMentionsReadable(trx, conversation, content);

    if (parentId === null) {
      await scoped.table('comment_threads').insert({
        tenant, thread_id: threadId, ticket_id: ownerId, conversation_id: conversation.conversationId,
        root_comment_id: commentId, collaboration_audience: audience, is_internal: true, reply_count: 0,
        last_activity_at: now, created_at: now, created_by: authorId,
      });
    }

    await scoped.table('comments').insert({
      tenant, comment_id: commentId, thread_id: threadId, ticket_id: ownerId, parent_comment_id: parentId,
      user_id: authorId, author_type: 'internal', note: content, is_internal: true, is_resolution: false,
      publish_state: 'published',
      created_at: now, updated_at: now, published_at: now,
    });

    if (parentId !== null) {
      const updated = await scoped.table('comment_threads').where({
        thread_id: threadId, ticket_id: ownerId, conversation_id: conversation.conversationId,
        collaboration_audience: audience, is_internal: true,
      }).update({
        reply_count: trx.raw('reply_count + 1'),
        last_activity_at: trx.raw('GREATEST(last_activity_at, ?)', [now]),
      });
      if (updated !== 1) throw new ConversationError('CONVERSATION_PARENT_NOT_FOUND');
    }

    await receipts().where({ operation_id: operationId, owner_type: ownerType, owner_id: ownerId })
      .update({ thread_id: threadId });
    // Last: it locks the conversation row until commit.
    await recordConversationMessageAttention(trx, {
      tenant, conversationId: conversation.conversationId, commentId, origin: 'internal_post',
      authorUserId: authorId, occurredAt: now,
    });
    return { commentId, threadId };
  });
}
