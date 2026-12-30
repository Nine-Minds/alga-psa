/**
 * What the ticket screen shows beyond a named conversation's messages: authors, files, reactions and
 * the composer to mount. Separate from `readTicketConversation`, whose shape the REST API serves.
 * Call only with a conversation and messages that read already returned to this actor.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { getConversationKind, type ConversationActor } from '@alga-psa/conversations/server';
import { conversationFileUploadLimit } from '@alga-psa/conversations';
import { aggregateReactions, type IAggregatedReaction } from '@alga-psa/types';
import type { TicketConversationDetail, TicketConversationMessage } from './ticketConversations';

export interface TicketConversationFile {
  fileId: string;
  fileName: string;
  size: number;
}

export interface TicketConversationViewMessage extends TicketConversationMessage {
  authorName?: string | null;
  /** The viewer wrote it, which is what offers edit and delete. */
  isOwn?: boolean;
  files?: TicketConversationFile[];
  reactions?: IAggregatedReaction[];
}

export interface TicketConversationViewDetail extends Omit<TicketConversationDetail, 'messages'> {
  messages: TicketConversationViewMessage[];
  /** The kind's composer id. Null or unknown to the client means read-only. */
  composer?: string | null;
  /** Whether posted messages can change. False for reviewed sends, which record what was sent. */
  messagesEditable?: boolean;
  /** Largest file the upload action accepts. */
  maxFileBytes?: number;
  /** Display names of everyone who reacted. */
  userNames?: Record<string, string>;
}

/** The files published with each message, in the order the author attached them. */
async function messageFiles(db: Knex, tenant: string, conversationId: string, commentIds: string[]) {
  const files = new Map<string, TicketConversationFile[]>();
  if (commentIds.length === 0) return files;
  const scoped = tenantDb(db, tenant);
  const published: Array<{ operation_id: string; comment_id: string }> = await scoped
    .table('conversation_message_publications')
    .where({ conversation_id: conversationId }).whereIn('comment_id', commentIds)
    .select('operation_id', 'comment_id');
  // Files that arrived with a share were published under the share's own operation.
  const shared: Array<{ file_operation_id: string; destination_comment_id: string }> = await scoped
    .table('conversation_lineage')
    .where({ destination_conversation_id: conversationId }).whereIn('destination_comment_id', commentIds)
    .whereNotNull('file_operation_id')
    .select('file_operation_id', 'destination_comment_id');
  const publications = [...published, ...shared.map((row) => (
    { operation_id: row.file_operation_id, comment_id: row.destination_comment_id }))];
  if (publications.length === 0) return files;
  const operationIds = publications.map((publication) => publication.operation_id);
  const receipts: Array<{ operation_id: string; manifest: string | Array<{ fileId: string }> }> = await scoped
    .table('conversation_file_publications')
    .where({ status: 'published' }).whereIn('operation_id', operationIds)
    .select('operation_id', 'manifest');
  if (receipts.length === 0) return files;
  const rows: Array<{ file_id: string; file_name: string; file_size: string | number }> = await scoped
    .table('conversation_files')
    .where({ owner_type: 'conversation', owner_id: conversationId, status: 'ready' })
    .whereIn('publication_operation_id', receipts.map((receipt) => receipt.operation_id))
    .whereNull('discarded_at').whereNull('purged_at')
    .select('file_id', 'file_name', 'file_size');
  const byId = new Map(rows.map((row) => [row.file_id,
    { fileId: row.file_id, fileName: row.file_name, size: Number(row.file_size) }]));
  for (const { operation_id, comment_id } of publications) {
    const receipt = receipts.find((candidate) => candidate.operation_id === operation_id);
    if (!receipt) continue;
    const manifest: Array<{ fileId: string }> = typeof receipt.manifest === 'string'
      ? JSON.parse(receipt.manifest) : receipt.manifest;
    files.set(comment_id, [...files.get(comment_id) ?? [], ...manifest.flatMap((entry) => byId.get(entry.fileId) ?? [])]);
  }
  return files;
}

export async function viewTicketConversation(
  db: Knex, actor: ConversationActor, detail: TicketConversationDetail,
): Promise<TicketConversationViewDetail> {
  const { conversation, messages } = detail;
  const scoped = tenantDb(db, conversation.tenant);
  const commentIds = messages.map((message) => message.comment_id);
  const reactionRows: Array<{ comment_id: string; emoji: string; user_id: string }> = commentIds.length
    ? await scoped.table('comment_reactions').whereIn('comment_id', commentIds)
      .select('comment_id', 'emoji', 'user_id').orderBy('created_at', 'asc')
    : [];
  const reactions = aggregateReactions(reactionRows, 'comment_id', actor.userId);
  const userIds = [...new Set([
    ...messages.flatMap((message) => message.user_id ?? []),
    ...reactionRows.map((row) => row.user_id),
  ])];
  const users: Array<{ user_id: string; first_name: string | null; last_name: string | null }> = userIds.length
    ? await scoped.table('users').whereIn('user_id', userIds).select('user_id', 'first_name', 'last_name')
    : [];
  const userNames = Object.fromEntries(users.flatMap((user) => {
    const name = `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim();
    return name ? [[user.user_id, name]] : [];
  }));
  const kind = conversation.kindRegistered ? getConversationKind(conversation.kind) : undefined;
  const files = await messageFiles(db, conversation.tenant, conversation.conversationId, commentIds);
  return {
    conversation,
    composer: kind?.composer ?? null,
    messagesEditable: kind?.publish === 'post',
    maxFileBytes: conversationFileUploadLimit(),
    userNames,
    messages: messages.map((message) => ({
      ...message,
      authorName: message.user_id ? userNames[message.user_id] ?? null : null,
      isOwn: message.user_id === actor.userId,
      files: files.get(message.comment_id) ?? [],
      reactions: reactions[message.comment_id] ?? [],
    })),
  };
}
