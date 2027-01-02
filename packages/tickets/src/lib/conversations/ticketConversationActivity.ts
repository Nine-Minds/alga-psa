import type { CommentAuthorType } from '@alga-psa/types';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isConversationUuid, isTicketConversationsOpen, missingInboundFileNames, refusedInboundFiles, resolveConversationAccess,
  type ConversationActor, type ConversationOwnerRef, type InboundFileRefusal } from '@alga-psa/conversations/server';
import { commentAudienceVisibleSql, mainStreamThreadSql } from '@alga-psa/shared/lib/commentAudience';
import { isReplyTokenMarker } from '../commentNoise';
import { messageFiles, type TicketConversationFile } from './conversationView';
import { mainMessageFiles } from './mainMessageFiles';
import { getNativeTicketReadAccess } from './ticketAccessProvider';
import './registerTicketConversationAccess';

export interface TicketConversationActivityEntry {
  commentId: string;
  conversationId: string | null;
  conversationName: string | null;
  authorType?: CommentAuthorType;
  note: string | null;
  markdownContent: string | null;
  createdAt: string;
  /**
   * The message's files that this reader can open. A main-stream body is filtered to match: it names
   * no other upload, and `markdownContent` is null whenever `note` holds the body.
   */
  files?: TicketConversationFile[];
  /** Names of files that arrived with a conversation message and could not be saved. */
  missingFiles?: string[];
  /** Files that arrived with a conversation message and were refused on purpose. */
  refusedFiles?: Array<{ name: string; reason: InboundFileRefusal }>;
}

/**
 * A complete, chronological read for All activity. A main-stream link checks one
 * published target using native ticket authority, including on shared tickets.
 */
export async function readTicketConversationActivity(
  db: Knex, actor: ConversationActor, owner: ConversationOwnerRef, mainCommentId?: string,
): Promise<TicketConversationActivityEntry[] | null> {
  const isMainLink = mainCommentId !== undefined;
  if (isMainLink && !isConversationUuid(mainCommentId)) return null;
  if (!await isTicketConversationsOpen(owner.tenant, 'serve') &&
      !(isMainLink && await isTicketConversationsOpen(owner.tenant, 'start'))) return null;
  const decision = isMainLink ? null : await resolveConversationAccess(owner, actor, { db });
  const access = decision?.status === 'allowed' ? decision : null;
  if (!isMainLink && !access) return null;
  const nativeAccess = isMainLink ? await getNativeTicketReadAccess(db, owner, actor) : null;
  const reader = access ? access.reader : await nativeAccess?.readAudience();
  if (!reader) return null;

  const scoped = tenantDb(db, owner.tenant);
  if (access) {
    const readable = await scoped.table('conversations').where({
      owner_type: owner.ownerType, owner_id: owner.ownerId,
    }).whereIn('audience', access.audiences).first('conversation_id');
    if (!readable) return null;
  }

  const messages = scoped.table('comments as message')
    .where('message.ticket_id', owner.ownerId)
    .where('message.publish_state', 'published')
    .whereNull('message.deleted_at');
  scoped.tenantJoin(messages, 'tickets as ticket', 'message.ticket_id', 'ticket.ticket_id');
  scoped.tenantJoin(messages, 'comment_threads as thread', 'message.thread_id', 'thread.thread_id', { type: 'left' });
  scoped.tenantJoin(messages, 'comments as root', 'thread.root_comment_id', 'root.comment_id', {
    type: 'left', rootTenantColumn: 'message.tenant',
    on: (join) => join.andOn('root.ticket_id', '=', 'message.ticket_id'),
  });
  messages.where((query) => query.whereNull('thread.thread_id').orWhere('thread.ticket_id', owner.ownerId));
  messages.whereRaw('?', [commentAudienceVisibleSql(db, reader, {
    thread: 'thread', root: 'root', comment: 'message', ownerTenant: 'message.tenant',
    ownerClient: 'ticket.client_id',
  })]);

  if (access) {
    scoped.tenantJoin(messages, 'conversations as conversation', 'thread.conversation_id', 'conversation.conversation_id', {
      type: 'left', rootTenantColumn: 'message.tenant',
    });
    messages.where((query) => query.whereRaw('?', [mainStreamThreadSql(db, 'thread')]).orWhere((named) => named
      .where('conversation.owner_type', owner.ownerType)
      .where('conversation.owner_id', owner.ownerId)
      .whereIn('conversation.audience', access.audiences)
      .whereRaw('?? = ??', ['thread.collaboration_audience', 'conversation.audience'])
      .where('thread.is_internal', true)
      .where('message.is_internal', true)));
    messages.select('conversation.conversation_id as conversationId', 'conversation.name as conversationName');
  } else {
    messages.where('message.comment_id', mainCommentId).whereRaw('?', [mainStreamThreadSql(db, 'thread')])
      .select(db.raw('NULL AS "conversationId", NULL AS "conversationName"'));
  }

  const rows: Array<Omit<TicketConversationActivityEntry, 'createdAt'> & { createdAt: Date; metadata: unknown }> = await messages
    .select('message.comment_id as commentId', 'message.note', 'message.markdown_content as markdownContent',
      'message.created_at as createdAt', 'message.author_type as authorType', 'message.metadata')
    .orderBy('message.created_at')
    .orderBy('message.comment_id');
  // The native stream suppresses inbound reply-token markers. They are mail
  // routing metadata and have no message to open in the source stream.
  const readable = rows.filter((row) => row.conversationId !== null || !isReplyTokenMarker(row.note ?? row.markdownContent));
  const entries = readable.map(({ metadata, ...row }) => ({
    ...row, createdAt: new Date(row.createdAt).toISOString(), files: [] as TicketConversationFile[],
    missingFiles: row.conversationId === null ? [] : missingInboundFileNames(metadata),
    refusedFiles: row.conversationId === null ? [] : refusedInboundFiles(metadata),
  }));
  // A main link only asks whether its message is readable; that answer needs no file work.
  if (isMainLink) return entries;
  const files = await messageFiles(db, owner.tenant, entries.flatMap((row) => (
    row.conversationId === null ? [] : [{ commentId: row.commentId, conversationId: row.conversationId }])));
  const main = await mainMessageFiles(db, actor, owner, entries.filter((row) => row.conversationId === null));
  return entries.map((row) => ({ ...row, ...(main.get(row.commentId) ?? { files: files.get(row.commentId) ?? [] }) }));
}
