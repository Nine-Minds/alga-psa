/**
 * The files of main-stream messages in All activity: ticket documents and protected files shared in.
 * No permission rule lives here; each file passes the check its download route applies.
 * Takes only messages the reader was already authorized to see.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { CONVERSATION_SHARE_READ_BATCH_SIZE } from '@alga-psa/conversations';
import { isTicketConversationsOpen, listConversationShareDetails, readReadableTicketDocuments,
  type ConversationActor, type ConversationOwnerRef } from '@alga-psa/conversations/server';
import type { TicketConversationFile } from './conversationView';
import { filterMessageBody, messageUploadIds } from './mainMessageBody';

interface MainMessage { commentId: string; note: string | null; markdownContent: string | null }

/** Each message's files and its body with every unreadable upload removed, keyed by comment id. */
export async function mainMessageFiles(
  db: Knex, actor: ConversationActor, owner: ConversationOwnerRef, messages: MainMessage[],
) {
  const result = new Map<string, MainMessage & { files: TicketConversationFile[] }>();
  if (messages.length === 0) return result;
  const commentIds = messages.map((message) => message.commentId);
  const uploadIds = new Map(messages.map((message) => [message.commentId,
    [...new Set([...messageUploadIds(message.note), ...messageUploadIds(message.markdownContent)])]]));

  const { attached, named, readable } = await db.transaction(async (trx) => {
    const scoped = tenantDb(trx, owner.tenant);
    const attached: Array<{ comment_id: string; document_id: string }> = await scoped.table('ticket_comment_attachments')
      .where({ ticket_id: owner.ownerId, state: 'attached' }).whereIn('comment_id', commentIds)
      .select('comment_id', 'document_id').orderBy('attachment_id');
    // Older messages have no attachment row; their note's URL carries a file or document id.
    const ids = [...new Set([...uploadIds.values()].flat())];
    const named: Array<{ document_id: string; file_id: string | null }> = ids.length
      ? await scoped.table('documents')
        .where((query) => query.whereIn('file_id', ids).orWhereIn('document_id', ids))
        .select('document_id', 'file_id')
      : [];
    const readable = await readReadableTicketDocuments(trx, actor, owner,
      [...new Set([...attached, ...named].map((row) => row.document_id))]);
    return { attached, named, readable };
  });

  const documentIdOf = new Map(named.flatMap((row) => [
    [row.document_id, row.document_id], ...(row.file_id ? [[row.file_id, row.document_id]] : []),
  ] as Array<[string, string]>));
  const fileOf = (uploadId: string) => readable.get(documentIdOf.get(uploadId) ?? '');

  for (const { commentId, note, markdownContent } of messages) {
    const ids = uploadIds.get(commentId)!;
    const reachable = new Map(ids.flatMap((id) => {
      const file = fileOf(id);
      return file ? [[id, file] as const] : [];
    }));
    // The client only falls back to the markdown copy, which can repeat a removed name.
    const body = note ?? markdownContent;
    const filtered = body === null ? null : filterMessageBody(body, reachable);
    const shown = new Set([...filtered?.shown ?? []].map((id) => reachable.get(id)!.fileId));
    const documents = [...reachable.values(), ...attached.flatMap((row) => (
      row.comment_id === commentId ? readable.get(row.document_id) ?? [] : []))];
    const files = new Map(documents.filter((file) => !shown.has(file.fileId)).map((file) => [file.fileId,
      { fileId: file.fileId, fileName: file.fileName, size: file.size, source: 'document' as const }]));
    result.set(commentId, {
      commentId,
      note: note === null ? null : filtered!.body,
      markdownContent: note === null ? filtered?.body ?? null : null,
      files: [...files.values()],
    });
  }

  // The main conversation lists shared files only while the capability admits `start`.
  if (await isTicketConversationsOpen(owner.tenant, 'start')) {
    for (let offset = 0; offset < commentIds.length; offset += CONVERSATION_SHARE_READ_BATCH_SIZE) {
      const shares = await listConversationShareDetails(db, actor, owner,
        commentIds.slice(offset, offset + CONVERSATION_SHARE_READ_BATCH_SIZE));
      for (const [commentId, share] of Object.entries(shares)) result.get(commentId)?.files.push(...share.files);
    }
  }
  return result;
}
