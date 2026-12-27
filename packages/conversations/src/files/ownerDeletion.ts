import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { FILES, PUBLICATIONS } from './access';
import { CONVERSATION_FILE_OWNER_TYPE } from './owners';

// Loaded on use: the storage providers must not enter the module graph of every delete helper.
const uploads = () => import('@alga-psa/storage/fileUploadTransaction');

/** How long an upload that had not finished is given to land before its object is removed. */
const PENDING_UPLOAD_GRACE_MS = 60 * 60 * 1000;

/**
 * Removes the file rows and receipts of deleted conversations, in the caller's delete transaction,
 * and records their stored objects for removal. Nothing is removed from storage here, so a
 * rolled-back delete keeps its bytes. Lock the conversations first: an upload reserving a row then
 * waits for this delete and is refused. Returns the records for `removeDeletedConversationFiles`.
 */
export async function deleteConversationFileRows(trx: Knex.Transaction, tenant: string, conversationIds: readonly string[]): Promise<string[]> {
  if (conversationIds.length === 0) return [];
  const scoped = tenantDb(trx, tenant);
  const owned = (table: string) => scoped.table(table)
    .where('owner_type', CONVERSATION_FILE_OWNER_TYPE).whereIn('owner_id', [...conversationIds]);
  const rows: Array<{ file_id: string; storage_path: string; status: string; purged_at: Date | null }> =
    await owned(FILES).forUpdate().select('file_id', 'storage_path', 'status', 'purged_at');
  const stored = (pending: boolean) => rows.filter((row) => !row.purged_at && (row.status === 'pending') === pending)
    .map((row) => ({ fileId: row.file_id, storagePath: row.storage_path }));
  const sessions: string[] = [];
  for (const [objects, notBefore] of [[stored(false), undefined], [stored(true), new Date(Date.now() + PENDING_UPLOAD_GRACE_MS)]] as const) {
    if (!objects.length) continue;
    const session = await (await uploads()).scheduleStoredObjectDeletion(trx, tenant, objects, notBefore);
    if (session) sessions.push(session);
  }
  // Files first: they reference their receipt.
  await owned(FILES).delete();
  await owned(PUBLICATIONS).delete();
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
