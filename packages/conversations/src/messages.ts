import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { getConnection, registerAfterCommit, registerAfterCommitWithConnection, tenantDb, withSavepoint, withTransaction } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildTicketConversationMessageAddedPayload } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import { extractMentionUserIds } from '@alga-psa/shared/lib/mentionUserIds';
import { isConversationUuid, resolveConversationAccess } from './access';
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
  const parent = await scoped.tenantJoin(parents, 'comment_threads as thread', 'parent.thread_id', 'thread.thread_id', {
    on: (join) => join.andOn('parent.ticket_id', '=', 'thread.ticket_id'),
  }).where({
    'thread.conversation_id': destination.conversationId,
    'thread.collaboration_audience': destination.audience,
    'thread.is_internal': true,
  }).first('parent.thread_id');
  if (!parent) throw new ConversationError('CONVERSATION_PARENT_NOT_FOUND');
  return parent.thread_id;
}

async function assertMentionsReadable(trx: Knex.Transaction, owner: ConversationOwnerRef, conversation: Conversation, content: string) {
  const mentions = extractMentionUserIds(content, { includeNestedContent: true });
  for (const userId of new Set(mentions.map((id) => id.toLowerCase()))) {
    // Broadcast mentions have no individual reader whose access can be checked.
    if (!isConversationUuid(userId)) throw new ConversationError('CONVERSATION_MENTION_NOT_ALLOWED');
    const access = await resolveConversationAccess(owner, { tenant: owner.tenant, userId }, { db: trx });
    if (access.status !== 'allowed' || !access.audiences.includes(conversation.audience)) {
      throw new ConversationError('CONVERSATION_MENTION_NOT_ALLOWED');
    }
  }
}

type ConversationTransaction = Knex.Transaction & { parentTransaction?: ConversationTransaction };

/** A raw Knex owner does not flush the repository's after-commit queue. A resolved Knex
 * completion promise can also mean rollback, so confirm our exact receipt outside the transaction. */
function queueConversationMessageEvent(
  trx: Knex.Transaction,
  outer: Knex.Transaction | undefined,
  publication: { tenant: string; operationId: string; commentId: string; threadId: string },
  publish: () => Promise<void>,
): void {
  const { tenant, operationId, commentId, threadId } = publication;
  const label = `TICKET_CONVERSATION_MESSAGE_ADDED message=${commentId}`;
  if (!outer) {
    registerAfterCommit(trx, publish, label);
    return;
  }

  let root: ConversationTransaction = outer;
  while (root.parentTransaction) root = root.parentTransaction;

  let attempt: Promise<void> | undefined;
  const dispatch = (connection?: Knex) => attempt ??= (async () => {
    const conn = connection ?? await getConnection(tenant);
    const committed = await tenantDb(conn, tenant).table('conversation_message_publications').where({
      operation_id: operationId, comment_id: commentId, thread_id: threadId,
    }).first('operation_id');
    if (committed) await publish();
  })().catch(() => {
    logger.error('[conversations] After-commit workflow event dispatch failed', { label });
  });

  // Wrapped owners can await delivery and supply their own pool. The fallback runs one attempt
  // for a raw owner. Both paths share the same promise if the wrapped owner also flushes its hooks.
  registerAfterCommitWithConnection(trx, dispatch, label);
  void root.executionPromise.then(() => {
    // Give the owning wrapper's post-commit continuation first use of its connection.
    setImmediate(() => { void dispatch(); });
  }, () => undefined);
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

  const outer = db.isTransaction ? db as Knex.Transaction : undefined;
  const write = async (trx: Knex.Transaction): Promise<ConversationMessagePublication> => {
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
    const authorType = 'internal';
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
    await assertMentionsReadable(trx, owner, conversation, content);

    if (parentId === null) {
      await scoped.table('comment_threads').insert({
        tenant, thread_id: threadId, ticket_id: ownerId, conversation_id: conversation.conversationId,
        root_comment_id: commentId, collaboration_audience: audience, is_internal: true, reply_count: 0,
        last_activity_at: now, created_at: now, created_by: authorId,
      });
    }

    await scoped.table('comments').insert({
      tenant, comment_id: commentId, thread_id: threadId, ticket_id: ownerId, parent_comment_id: parentId,
      user_id: authorId, author_type: authorType, note: content, is_internal: true, is_resolution: false,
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
    const payload = buildTicketConversationMessageAddedPayload({
      ticketId: ownerId,
      conversationId: conversation.conversationId,
      messageId: commentId,
      threadId,
      kind: 'internal',
      audience,
      direction: 'internal',
      authorType,
    });
    queueConversationMessageEvent(trx, outer, { tenant, operationId, commentId, threadId }, () =>
      publishWorkflowEvent({
        eventType: 'TICKET_CONVERSATION_MESSAGE_ADDED',
        payload,
        ctx: { tenantId: tenant, occurredAt: now },
      }, { eventId: commentId, strict: true }),
    );
    return { commentId, threadId };
  };

  return outer ? withSavepoint(outer, write) : withTransaction(db, write);
}
