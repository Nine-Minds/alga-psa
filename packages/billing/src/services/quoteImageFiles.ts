import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { getConnection, registerAfterCommit, runWithTenant, tenantDb, withTransaction } from '@alga-psa/db';

/** Clears the mark set by shared/lib/quotes/quoteLineImages when no line shows the file any more. Returns whether it did. */
async function stopKeeping(knex: Knex, tenant: string, fileId: string): Promise<boolean> {
  return withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, tenant);
    // A line that is taking the file holds this row; once it commits, the line is visible below.
    await db.table('external_files').where({ file_id: fileId }).forUpdate().first('file_id');
    if (await db.table('quote_items').where({ image_file_id: fileId }).first('quote_item_id')) return false;
    await db.table('external_files').where({ file_id: fileId })
      .update({ metadata: trx.raw("metadata - 'kept_for_quotes'") });
    return true;
  });
}

/**
 * A quote line stopped using these pictures (line or quote deleted, picture changed). Once the change is
 * committed, delete each file that no other line uses, unless its document still shows it. Never fails
 * the edit: a file that could not be removed is logged and stays in storage.
 */
export async function releaseQuoteImageFiles(
  conn: Knex | Knex.Transaction,
  tenant: string,
  fileIds: ReadonlyArray<string | null | undefined>,
): Promise<void> {
  const candidates = [...new Set(fileIds.filter((id): id is string => Boolean(id)))];
  if (candidates.length === 0) return;

  const release = () => runWithTenant(tenant, async () => {
    const { StorageService } = await import('@alga-psa/storage/StorageService');
    const knex = await getConnection(tenant);
    for (const fileId of candidates) {
      try {
        if (!await stopKeeping(knex, tenant, fileId)) continue;
        const db = tenantDb(knex, tenant);
        // An older preview can be the uploaded file itself, so look at every file of a document.
        if (await db.table('documents').where((query) => query
          .where({ file_id: fileId })
          .orWhere({ preview_file_id: fileId })
          .orWhere({ thumbnail_file_id: fileId })).first('document_id')) continue;
        const file = await db.table('external_files').where({ file_id: fileId, is_deleted: false }).first('uploaded_by_id');
        if (file) await StorageService.deleteFile(fileId, file.uploaded_by_id);
      } catch (error) {
        logger.error('[releaseQuoteImageFiles] Could not remove an unused quote picture', { tenant, fileId, error });
      }
    }
  });

  if ('isTransaction' in conn && conn.isTransaction) {
    registerAfterCommit(conn as Knex.Transaction, release, 'release quote pictures');
  } else {
    await release();
  }
}
