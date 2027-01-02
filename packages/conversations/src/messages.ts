import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { getConnection, registerAfterCommitWithConnection, tenantDb, withSavepoint, withTransaction } from '@alga-psa/db';
import { withCurrentWriteOrigin } from '@alga-psa/db/writeOrigin';
import { buildWorkflowPayload } from '@alga-psa/event-schemas';
import { buildTicketConversationMessageAddedPayload } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import { extractMentionUserIds } from '@alga-psa/shared/lib/mentionUserIds';
import { isConversationUuid, resolveConversationAccess } from './access';
import { recordConversationMessageAttention } from './attention';
import { assertConversationPostable } from './conversations';
import { ConversationError } from './errors';
import { ConversationFileError } from './files/errors';
import { getBoundConversationKind, type ConversationKindRegistration } from './kinds';
import type { ConversationFileRow } from './files/types';
import {
  abandonInboundMessageFiles, attachInboundMessageFile, inboundMissingFilesMetadata, pendingInboundMessageFiles,
  refuseInboundMessageFiles, settleInboundMessageFiles,
} from './files/inboundMessageFile';
import { CONVERSATION_FILE_OWNER_TYPE } from './files/owners';
import { publishConversationFilePublication } from './files/publication';
import { publishShareFiles } from './shareFiles';
import { CONVERSATION_FILE_MAX_COUNT } from './limits';
import { dispatchConversationMessageEvent } from './messageWorkflowDelivery';
import type {
  Conversation, ConversationActor, ConversationMessagePublication, ConversationOwnerRef, PostConversationMessageInput,
} from './types';

type MessageDestination = Pick<Conversation, 'tenant' | 'ownerType' | 'ownerId' | 'conversationId' | 'kind' | 'audience'>;

interface PublicationReceipt {
  request_hash: string;
  draft_revision: number | null;
  comment_id: string;
  thread_id: string | null;
}

async function resolveReplyThread(trx: Knex.Transaction, destination: MessageDestination, parentCommentId: string): Promise<string> {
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

/** Whether `userId` may read this conversation: who may be mentioned in it. */
export async function canReadConversation(
  db: Knex | Knex.Transaction, conversation: MessageDestination, userId: string,
): Promise<boolean> {
  const { tenant, ownerType, ownerId, audience } = conversation;
  const access = await resolveConversationAccess({ tenant, ownerType, ownerId }, { tenant, userId }, { db });
  return access.status === 'allowed' && access.audiences.includes(audience);
}

export async function assertMentionsReadable(trx: Knex.Transaction, conversation: MessageDestination, content: string): Promise<void> {
  const mentions = extractMentionUserIds(content, { includeNestedContent: true });
  for (const userId of new Set(mentions.map((id) => id.toLowerCase()))) {
    // Broadcast mentions have no individual reader whose access can be checked.
    if (!isConversationUuid(userId) || !await canReadConversation(trx, conversation, userId)) {
      throw new ConversationError('CONVERSATION_MENTION_NOT_ALLOWED');
    }
  }
}

/** Publishes the copies prepared under the message's operation id, in the message transaction. */
async function publishMessageFiles(trx: Knex.Transaction, conversation: MessageDestination, authorId: string,
  operationId: string, fileIds: readonly string[], verifyCopy?: ReviewedPublication['verifyCopy']) {
  // Refuses a missing receipt and another author's.
  const publication = await publishConversationFilePublication(trx, { tenant: conversation.tenant, userId: authorId }, operationId, verifyCopy);
  if (publication.ownerType !== CONVERSATION_FILE_OWNER_TYPE || publication.ownerId !== conversation.conversationId) {
    throw new ConversationFileError('FILE_NOT_FOUND');
  }
  const prepared = publication.manifest.map((entry) => entry.sourceFileId);
  if (prepared.length !== fileIds.length || prepared.some((fileId, index) => fileId !== fileIds[index])) {
    throw new ConversationFileError('FILE_OPERATION_CONFLICT');
  }
}

type ConversationTransaction = Knex.Transaction & { parentTransaction?: ConversationTransaction };

/** Kick committed delivery promptly. The recurring recovery job also picks up the intent. */
function queueConversationMessageEvent(
  trx: Knex.Transaction,
  outer: Knex.Transaction | undefined,
  publication: { tenant: string; operationId: string; commentId: string },
): void {
  let attempt: Promise<void> | undefined;
  const dispatch = (connection: Knex) => attempt ??= dispatchConversationMessageEvent(connection, publication);
  registerAfterCommitWithConnection(trx, dispatch,
    `TICKET_CONVERSATION_MESSAGE_ADDED message=${publication.commentId}`);

  if (!outer) return;
  let root: ConversationTransaction = outer;
  while (root.parentTransaction) root = root.parentTransaction;
  // Raw owners don't flush hooks. Knex can resolve after rollback, so the
  // dispatcher's claim must find the exact receipt in committed data.
  void root.executionPromise.then(() => {
    setImmediate(() => {
      if (attempt) return;
      void getConnection(publication.tenant)
        .then(dispatch)
        .catch(() => logger.error('[conversations] Workflow event delivery will retry', { commentId: publication.commentId }));
    });
  }, () => undefined);
}

interface ReviewedPublication {
  envelopeHash: string;
  verifyCopy: (sourceFileId: string, copy: ConversationFileRow) => Promise<void>;
  beforeWrite?: (trx: Knex.Transaction) => Promise<void>;
}

/** Bind the server writer to a live kind registration. The edition owns the review, authorization
 * and transaction. Direct post and draft APIs never receive this publisher. */
export function bindReviewedConversationPublisher(definition: ConversationKindRegistration) {
  const registration = getBoundConversationKind(definition);
  if (registration?.publish !== 'reviewed_send') {
    throw new ConversationError('CONVERSATION_KIND_UNAVAILABLE');
  }
  return (
    trx: Knex.Transaction, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string,
    input: PostConversationMessageInput, parentCommentId: string | null, draftRevision: number, review: ReviewedPublication,
    sharedFiles?: SharedMessageFiles,
  ) => writeConversationMessage(trx, actor, owner, conversationId, input, parentCommentId, draftRevision,
    { purpose: 'post', review: { ...review, registration }, sharedFiles });
}

function assertInboundKind(definition: ConversationKindRegistration): void {
  if (definition.kind !== 'email' || getBoundConversationKind(definition)?.publish !== 'reviewed_send') {
    throw new ConversationError('CONVERSATION_KIND_UNAVAILABLE');
  }
}

/** The edition owns authentication and routing. This publisher is available only
 * to the defining email kind and accepts text from a verified external sender.
 * The edition also says whether a machine wrote it, which raises no attention. */
export function bindInboundConversationPublisher(definition: ConversationKindRegistration) {
  assertInboundKind(definition);
  return (
    trx: Knex.Transaction, owner: ConversationOwnerRef, conversationId: string,
    input: Pick<PostConversationMessageInput, 'operationId' | 'content'>, sender: string, automated: boolean,
    files: ReadonlyArray<{ id: string; name: string }> = [],
  ) => writeConversationMessage(trx, null, owner, conversationId, input, null, null,
    { purpose: 'inbound', registration: definition, sender, automated, files });
}

/** The same edition's trusted writer for the files of a message it published inbound. */
export function bindInboundConversationFileWriter(definition: ConversationKindRegistration) {
  assertInboundKind(definition);
  return {
    attach: attachInboundMessageFile, settle: settleInboundMessageFiles,
    refuse: refuseInboundMessageFiles, abandon: abandonInboundMessageFiles, pending: pendingInboundMessageFiles,
  };
}

type SharedMessageFiles = { operationId: string; fileIds: readonly string[] };

/** How a message enters the writer. A reviewed send is a `post`, so an AI purpose cannot carry a review. */
type ConversationWrite =
  | { purpose: 'post'; review?: ReviewedPublication & { registration: ConversationKindRegistration }; sharedFiles?: SharedMessageFiles }
  | { purpose: 'ai_question' | 'ai_answer' }
  | {
    purpose: 'inbound'; registration: ConversationKindRegistration; sender: string; automated: boolean;
    files: ReadonlyArray<{ id: string; name: string }>;
  };

/** The direct internal publisher. Its transaction (or savepoint) owns the operation claim,
 * named thread, message, the message's files and workflow intent. Files are copied beforehand with
 * `prepareConversationMessageFiles`. The draft engine supplies its already-locked revision; direct
 * posts omit it. It bypasses native ticket comment processing. */
export function publishConversationMessage(
  db: Knex | Knex.Transaction, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string,
  input: PostConversationMessageInput, parentCommentId: string | null, draftRevision: number | null = null, sharedFiles?: SharedMessageFiles,
): Promise<ConversationMessagePublication> {
  return writeConversationMessage(db, actor, owner, conversationId, input, parentCommentId, draftRevision,
    { purpose: 'post', sharedFiles });
}

async function writeConversationMessage(
  db: Knex | Knex.Transaction, actor: ConversationActor | null, owner: ConversationOwnerRef, conversationId: string,
  input: PostConversationMessageInput, parentCommentId: string | null, draftRevision: number | null,
  intent: ConversationWrite,
): Promise<ConversationMessagePublication> {
  const { review, sharedFiles }: Extract<ConversationWrite, { purpose: 'post' }> =
    intent.purpose === 'post' ? intent : { purpose: 'post' };
  const { operationId, content } = input ?? {};
  if (!isConversationUuid(operationId) || typeof content !== 'string' || !content.trim() ||
      content.includes('\0') || /\p{Surrogate}/u.test(content)) {
    throw new ConversationError('INVALID_CONVERSATION_MESSAGE');
  }
  const named: unknown = input.fileIds ?? [];
  if (!Array.isArray(named) || named.length > CONVERSATION_FILE_MAX_COUNT || !named.every(isConversationUuid)) {
    throw new ConversationError('INVALID_CONVERSATION_MESSAGE');
  }
  const fileIds = named.map((id: string) => id.toLowerCase());
  if (new Set(fileIds).size !== fileIds.length) {
    throw new ConversationError('INVALID_CONVERSATION_MESSAGE');
  }
  if (parentCommentId !== null && !isConversationUuid(parentCommentId)) {
    throw new ConversationError('CONVERSATION_PARENT_NOT_FOUND');
  }
  if (owner.ownerType !== 'ticket') throw new ConversationError('CONVERSATION_NOT_SUPPORTED');
  if (actor && actor.tenant.toLowerCase() !== owner.tenant.toLowerCase()) {
    throw new ConversationError('CONVERSATION_NOT_FOUND');
  }

  const outer = db.isTransaction ? db as Knex.Transaction : undefined;
  const write = async (trx: Knex.Transaction): Promise<ConversationMessagePublication> => {
    const requireDestination = async () => {
      if (intent.purpose === 'inbound') {
        const kind = getBoundConversationKind(intent.registration);
        const row = await tenantDb(trx, owner.tenant).table('conversations').where({
          conversation_id: conversationId, owner_type: owner.ownerType, owner_id: owner.ownerId, kind: 'email',
        }).first('audience');
        if (!kind || !row || !kind.audiences.includes(row.audience)) {
          throw new ConversationError('CONVERSATION_KIND_UNAVAILABLE');
        }
        return { ...owner, conversationId, kind: 'email', audience: row.audience as Conversation['audience'] };
      }
      if (!actor) throw new ConversationError('CONVERSATION_FORBIDDEN');
      const { conversation, kind } = await assertConversationPostable(trx, actor, owner, conversationId);
      const admitted = review
        ? kind === review.registration && kind.publish === 'reviewed_send'
        : kind.kind === 'internal' && kind.publish === 'post';
      if (!admitted || !kind.audiences.includes(conversation.audience)) {
        throw new ConversationError('CONVERSATION_KIND_UNAVAILABLE');
      }
      return conversation;
    };
    const conversation = await requireDestination();
    const { tenant, ownerType, ownerId, audience } = conversation;
    // External publications have no user. The receipt's non-null idempotency
    // principal is the operation itself; the comment and thread have no user ID.
    const authorId = actor?.userId.toLowerCase() ?? operationId;
    const authorType = intent.purpose === 'inbound' ? 'unknown' : intent.purpose === 'ai_answer' ? 'ai' : 'internal';
    const parentId = parentCommentId?.toLowerCase() ?? null;
    const requestHash = createHash('sha256').update(JSON.stringify([
      tenant, authorId, ownerType, ownerId, conversation.conversationId, conversation.kind, audience, parentId, content,
      ...(intent.purpose === 'post' ? [] : [intent.purpose]),
      // Appended only when present, so receipts of messages without files still replay.
      ...(fileIds.length ? [fileIds] : []),
      ...(sharedFiles ? [sharedFiles.operationId] : []),
      ...(review ? [review.envelopeHash] : []),
      ...(intent.purpose === 'inbound' ? [intent.sender] : []),
    ])).digest('hex');

    const scoped = tenantDb(trx, tenant);
    const receipts = () => scoped.table('conversation_message_publications');
    const now = new Date();
    const commentId = randomUUID();

    const [claim] = await receipts().insert({
      tenant, operation_id: operationId, conversation_id: conversation.conversationId, owner_type: ownerType,
      owner_id: ownerId, author_id: authorId, request_hash: requestHash, comment_id: commentId, created_at: now, draft_revision: draftRevision,
    }).onConflict(['tenant', 'operation_id']).ignore().returning('operation_id');

    if (!claim) {
      // The insert may have waited for another transaction. Check current authority before replay.
      await requireDestination();
      const first: PublicationReceipt | undefined = await receipts().where({
        operation_id: operationId, owner_type: ownerType, owner_id: ownerId,
        conversation_id: conversation.conversationId, author_id: authorId,
      }).first('request_hash', 'draft_revision', 'comment_id', 'thread_id');
      if (!first || first.request_hash !== requestHash || first.draft_revision !== draftRevision) {
        throw new ConversationError('CONVERSATION_OPERATION_CONFLICT');
      }
      if (!first.thread_id) throw new Error('Conversation publication receipt is incomplete');
      return { commentId: first.comment_id, threadId: first.thread_id };
    }

    const threadId = parentId === null ? randomUUID() : await resolveReplyThread(trx, conversation, parentId);
    if (authorType === 'internal') await assertMentionsReadable(trx, conversation, content);
    if (fileIds.length && actor) {
      const sharedIds = new Set(sharedFiles?.fileIds);
      if (sharedFiles) {
        if (sharedFiles.operationId === operationId.toLowerCase()) throw new ConversationFileError('FILE_OPERATION_CONFLICT');
        await publishShareFiles(trx, actor, owner, conversationId, sharedFiles.operationId,
          fileIds.filter(id => sharedIds.has(id)));
      }
      const attachmentIds = fileIds.filter(id => !sharedIds.has(id));
      if (attachmentIds.length) {
        await publishMessageFiles(trx, conversation, authorId, operationId, attachmentIds, review?.verifyCopy);
      }
    }
    await review?.beforeWrite?.(trx);

    if (parentId === null) {
      await scoped.table('comment_threads').insert({
        tenant, thread_id: threadId, ticket_id: ownerId, conversation_id: conversation.conversationId,
        root_comment_id: commentId, collaboration_audience: audience, is_internal: true, reply_count: 0,
        last_activity_at: now, created_at: now, created_by: actor ? authorId : null,
      });
    }

    await scoped.table('comments').insert({
      tenant, comment_id: commentId, thread_id: threadId, ticket_id: ownerId, parent_comment_id: parentId,
      user_id: authorType === 'internal' ? authorId : null, author_type: authorType, note: content, is_internal: true, is_resolution: false,
      publish_state: 'published',
      ...(intent.purpose === 'inbound' ? { metadata: JSON.stringify({
        email: {
          from: intent.sender, ...(intent.automated ? { automated: true } : {}),
          ...inboundMissingFilesMetadata(intent.files, now),
        },
      }) } : {}),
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

    const payload = buildTicketConversationMessageAddedPayload({
      ticketId: ownerId,
      conversationId: conversation.conversationId,
      messageId: commentId,
      threadId,
      kind: review || intent.purpose === 'inbound' ? 'email' : 'internal',
      audience,
      direction: intent.purpose === 'inbound' ? 'inbound' : review ? 'outbound' : 'internal',
      authorType,
    });
    await receipts().where({ operation_id: operationId, owner_type: ownerType, owner_id: ownerId })
      .update({
        thread_id: threadId,
        workflow_event_payload: JSON.stringify(withCurrentWriteOrigin(buildWorkflowPayload(payload, {
          tenantId: tenant, occurredAt: now,
        }))),
        workflow_event_due_at: now,
      });
    // The last write: it locks the conversation row until commit.
    await recordConversationMessageAttention(trx, {
      tenant, conversationId: conversation.conversationId, commentId,
      origin: intent.purpose === 'inbound' ? (intent.automated ? 'automated_mail' : 'external_reply')
        : authorType === 'ai' ? 'ai' : 'internal_post',
      authorUserId: authorType === 'internal' ? authorId : null, occurredAt: now,
    });
    queueConversationMessageEvent(trx, outer, { tenant, operationId, commentId });
    return { commentId, threadId };
  };

  return outer ? withSavepoint(outer, write) : withTransaction(db, write);
}

/** Trusted server writer for an AI exchange. The caller must authorize the model
 * output in this transaction. The receipt records the requester; the reply has
 * AI authorship and no user identity. */
export function publishConversationAiExchange(
  trx: Knex.Transaction, actor: ConversationActor, owner: ConversationOwnerRef, conversationId: string,
  question: PostConversationMessageInput, answer: PostConversationMessageInput,
): Promise<{ question: ConversationMessagePublication; answer: ConversationMessagePublication }> {
  return withSavepoint(trx, async exchange => {
    const asked = await writeConversationMessage(exchange, actor, owner, conversationId, question, null, null, { purpose: 'ai_question' });
    const answered = await writeConversationMessage(exchange, actor, owner, conversationId, answer, asked.commentId, null, { purpose: 'ai_answer' });
    return { question: asked, answer: answered };
  });
}
