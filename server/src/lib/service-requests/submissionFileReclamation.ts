import type { Knex } from 'knex';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { StorageService } from '@alga-psa/storage/StorageService';

/**
 * Reclaiming a deleted submission's uploaded files: deciding whether a stored object is still
 * referenced anywhere else in the tenant before the storage provider is asked to remove it.
 *
 * This module's own reads answer that referential-integrity question — "is anything else still
 * pointing at this file?" — and never return a document's (or any other covered record's) data
 * to the caller; the only thing a caller observes is whether the file was reclaimed. Opaque for
 * the same reason `shared/lib/notificationAudience.ts` is: see
 * `server/src/test/unit/product/support/coverageDefinitions.ts` (`OPAQUE_FILES`).
 */

/**
 * Removes one uploaded file: the object in the storage provider and the external_files row
 * it is recorded in. Injectable so a test can observe the decision without a provider.
 */
export type ServiceRequestSubmissionFileRemover = (
  tenant: string,
  fileId: string,
  removedBy: string
) => Promise<void>;

export const removeSubmissionFileFromStorage: ServiceRequestSubmissionFileRemover = (
  tenant,
  fileId,
  removedBy
) => runWithTenant(tenant, () => StorageService.deleteFile(fileId, removedBy));

/** Enumerate FK references to external_files so a new owning relationship fails closed too. */
async function externalFileReferences(
  knex: Knex
): Promise<Array<{ table_name: string; column_name: string }>> {
  const result = await knex.raw(
    `SELECT DISTINCT cl.relname AS table_name, a.attname AS column_name
     FROM pg_constraint c JOIN pg_class cl ON cl.oid=c.conrelid
     JOIN LATERAL unnest(c.conkey, c.confkey) AS k(local_key, remote_key) ON true
     JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.local_key
     JOIN pg_attribute b ON b.attrelid=c.confrelid AND b.attnum=k.remote_key
     WHERE c.contype='f' AND c.confrelid='external_files'::regclass AND b.attname <> 'tenant'`
  );
  return result.rows as Array<{ table_name: string; column_name: string }>;
}

/**
 * Reclaims the files a deleted submission carried. The submission and its attachment rows
 * are already gone, so anything still pointing at a file belongs to someone else and keeps
 * it: another submission's attachment (that column has no FK of its own), a document, a
 * sibling external_files row on the same stored object, or any FK reference to
 * external_files. Best effort per file — the rows are committed, and a storage provider
 * that refuses must not turn a completed delete into an error.
 */
export async function removeUnreferencedSubmissionFiles(input: {
  knex: Knex;
  tenant: string;
  fileIds: string[];
  removedBy?: string | null;
  removeFile: ServiceRequestSubmissionFileRemover;
}): Promise<void> {
  const { knex, tenant, fileIds, removedBy, removeFile } = input;
  if (fileIds.length === 0) {
    return;
  }

  const db = tenantDb(knex, tenant);
  const fileRefs = await externalFileReferences(knex);

  for (const fileId of new Set(fileIds)) {
    try {
      const file = await db.table('external_files')
        .where({ file_id: fileId })
        .first<{ storage_path: string; is_deleted: boolean; uploaded_by_id: string } | undefined>(
          'storage_path',
          'is_deleted',
          'uploaded_by_id'
        );
      if (!file || file.is_deleted) {
        continue;
      }

      const stillAttached = await db.table('service_request_submission_attachments')
        .where({ file_id: fileId })
        .first();
      if (stillAttached) {
        continue;
      }

      const sharesStoredObject = await db.table('external_files')
        .where({ storage_path: file.storage_path, is_deleted: false })
        .whereNot('file_id', fileId)
        .first();
      if (sharesStoredObject) {
        continue;
      }

      const document = await db.table('documents')
        .where((builder) => {
          builder
            .where('file_id', fileId)
            .orWhere('preview_file_id', fileId)
            .orWhere('thumbnail_file_id', fileId);
        })
        .first();
      if (document) {
        continue;
      }

      let referenced = false;
      for (const ref of fileRefs) {
        if (await db.table(ref.table_name).where(ref.column_name, fileId).first()) {
          referenced = true;
          break;
        }
      }
      if (referenced) {
        continue;
      }

      await removeFile(tenant, fileId, removedBy ?? file.uploaded_by_id);
    } catch (error) {
      console.error(
        `[service-request-submission] Failed to remove file ${fileId} of a deleted submission:`,
        error,
      );
    }
  }
}
