import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { FILES, PUBLICATIONS } from './access';
import { CONVERSATION_FILE_OWNER_TYPE } from './owners';

/**
 * Removes the file rows and receipts of deleted conversations, in the caller's delete transaction.
 * Returns the locators of the objects still stored: remove them only after that transaction commits,
 * so a rolled-back delete keeps its bytes.
 */
export async function deleteConversationFileRows(trx: Knex.Transaction, tenant: string, conversationIds: readonly string[]): Promise<string[]> {
  if (conversationIds.length === 0) return [];
  const scoped = tenantDb(trx, tenant);
  const owned = (table: string) => scoped.table(table)
    .where('owner_type', CONVERSATION_FILE_OWNER_TYPE).whereIn('owner_id', [...conversationIds]);
  const rows: Array<{ storage_path: string; purged_at: Date | null }> = await owned(FILES).forUpdate().select('storage_path', 'purged_at');
  // Files first: they reference their receipt.
  await owned(FILES).delete();
  await owned(PUBLICATIONS).delete();
  return rows.filter((row) => !row.purged_at).map((row) => row.storage_path);
}

/**
 * Best effort, after commit: the rows are already gone, so a failure cannot be retried from the
 * database. The log line carries the locator an operator needs to remove the object.
 */
export async function removeStoredConversationFiles(paths: readonly string[], remove: (path: string) => Promise<void>): Promise<void> {
  for (const path of paths) {
    try {
      await remove(path);
    } catch (error) {
      logger.error('conversation_file_object_not_removed', {
        event: 'conversation_file_object_not_removed', storagePath: path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
