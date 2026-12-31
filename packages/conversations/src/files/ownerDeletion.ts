import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { FILES, PUBLICATIONS } from './access';
import { CONVERSATION_FILE_OWNER_TYPE, MAIN_STREAM_SHARE_FILE_OWNER_TYPE } from './owners';
import { claimedConversationFileIds } from './retention';

// Loaded on use: the storage providers must not enter the module graph of every delete helper.
const uploads = () => import('@alga-psa/storage/fileUploadTransaction');

/** How long an upload that had not finished is given to land before its object is removed. */
const PENDING_UPLOAD_GRACE_MS = 60 * 60 * 1000;

interface StoredRow { file_id: string; storage_path: string; status: string; purged_at: Date | null }
const STORED_COLUMNS = ['file_id', 'storage_path', 'status', 'purged_at'] as const;

/** Records the objects of rows about to be deleted, in the same transaction. */
async function scheduleRowObjects(trx: Knex.Transaction, tenant: string, rows: readonly StoredRow[]): Promise<string[]> {
  const stored = (pending: boolean) => rows.filter((row) => !row.purged_at && (row.status === 'pending') === pending)
    .map((row) => ({ fileId: row.file_id, storagePath: row.storage_path }));
  const sessions: string[] = [];
  for (const [objects, notBefore] of [[stored(false), undefined], [stored(true), new Date(Date.now() + PENDING_UPLOAD_GRACE_MS)]] as const) {
    if (!objects.length) continue;
    const session = await (await uploads()).scheduleStoredObjectDeletion(trx, tenant, objects, notBefore);
    if (session) sessions.push(session);
  }
  return sessions;
}

/**
 * Removes the file rows and receipts of deleted conversations, in the caller's delete transaction,
 * and records their stored objects for removal. Nothing is removed from storage here, so a
 * rolled-back delete keeps its bytes. Lock the conversations first: an upload reserving a row then
 * waits for this delete and is refused. Returns the records for `removeDeletedConversationFiles`.
 */
export async function deleteConversationFileRows(trx: Knex.Transaction, tenant: string, conversationIds: readonly string[], mainStreamTicketId?: string): Promise<string[]> {
  if (conversationIds.length === 0 && !mainStreamTicketId) return [];
  const scoped = tenantDb(trx, tenant);
  const owned = (table: string) => scoped.table(table).where(query => {
    query.where({ owner_type: CONVERSATION_FILE_OWNER_TYPE }).whereIn('owner_id', [...conversationIds]);
    if (mainStreamTicketId) query.orWhere({ owner_type: MAIN_STREAM_SHARE_FILE_OWNER_TYPE, owner_id: mainStreamTicketId });
  });
  const rows: StoredRow[] = await owned(FILES).forUpdate().select(...STORED_COLUMNS);
  const sessions = await scheduleRowObjects(trx, tenant, rows);
  // Files first: they reference their receipt.
  await owned(FILES).delete();
  await owned(PUBLICATIONS).delete();
  return sessions;
}

/**
 * Removes the files of one deleted message, in the caller's delete transaction: the message's
 * copies, and each upload they were made from once no other copy was made from it. The message's
 * file receipt stays, without its file names, so a retried post still replays. Returns the records
 * for `removeDeletedConversationFiles`.
 */
export async function deleteConversationMessageFileRows(trx: Knex.Transaction, tenant: string,
  message: { ticketId: string; commentId: string }): Promise<string[]> {
  const scoped = tenantDb(trx, tenant);
  const published = await scoped.table('conversation_message_publications')
    .where({ owner_type: 'ticket', owner_id: message.ticketId, comment_id: message.commentId })
    .first('operation_id');
  if (!published) return [];
  const share = await scoped.table('conversation_lineage').where({
    ticket_id: message.ticketId, destination_comment_id: message.commentId,
  }).first('file_operation_id');
  const operationId: string = published.operation_id;
  const operationIds = [...new Set<string>([operationId, ...(share?.file_operation_id ? [share.file_operation_id] : [])])];
  const copies: Array<StoredRow & { source_file_id: string; publication_operation_id: string }> = await scoped.table(FILES)
    .whereIn('publication_operation_id', operationIds).orderBy('file_id').forUpdate()
    .select(...STORED_COLUMNS, 'source_file_id', 'publication_operation_id');
  if (copies.length === 0) return [];

  // Locked before asking who else used them: a delete of the other message waits here, then sees
  // these copies gone. Another message's copy used as a source belongs to that message.
  const sourceIds = copies.filter(copy => copy.publication_operation_id !== share?.file_operation_id)
    .map(copy => copy.source_file_id);
  const sources: StoredRow[] = await scoped.table(FILES).whereIn('file_id', sourceIds)
    .whereNull('publication_operation_id').orderBy('file_id').forUpdate().select(...STORED_COLUMNS);
  const usedElsewhere = new Set<string>(await scoped.table(FILES).whereIn('source_file_id', sourceIds)
    .whereNotIn('publication_operation_id', operationIds).whereNull('discarded_at').pluck('source_file_id'));
  const claimed = await claimedConversationFileIds(trx, tenant, sourceIds);
  const rows = [...copies, ...sources.filter((row) => !usedElsewhere.has(row.file_id) && !claimed.has(row.file_id))];

  const sessions = await scheduleRowObjects(trx, tenant, rows);
  await scoped.table(FILES).whereIn('file_id', rows.map((row) => row.file_id)).delete();
  for (const id of new Set(copies.map(copy => copy.publication_operation_id))) {
    const receipt = await scoped.table(PUBLICATIONS).where('operation_id', id).first('manifest');
    const manifest = typeof receipt.manifest === 'string' ? JSON.parse(receipt.manifest) : receipt.manifest;
    await scoped.table(PUBLICATIONS).where('operation_id', id).update({
      manifest: JSON.stringify(manifest.map((entry: object) => ({ ...entry, fileName: 'Removed file' }))),
    });
  }
  return sessions;
}

/**
 * Call after the delete committed. A removal that fails here, or never runs because the process
 * died, is retried by the `recover-file-uploads` maintenance job from the records.
 */
export async function removeDeletedConversationFiles(knex: Knex, tenant: string, sessionIds: readonly string[]): Promise<void> {
  for (const sessionId of sessionIds) {
    try {
      await (await uploads()).recoverFileUploads(knex, tenant, sessionId);
    } catch (error) {
      logger.error('conversation_file_removal_deferred', {
        event: 'conversation_file_removal_deferred', sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
