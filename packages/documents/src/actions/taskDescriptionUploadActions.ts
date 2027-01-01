'use server';

import { resolveMeetingDocumentBrowserActor } from '@alga-psa/auth/lib/meetingDocumentActor';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { StorageService } from '@alga-psa/storage/StorageService';
import { loadAuthorizedDocumentById } from '@shared/lib/documentAccess';
import { DESCRIPTION_SESSIONS, lockTaskDescriptionSession, type TaskDescriptionUploadScope } from '@shared/lib/taskDescriptionUploadSession';
import { uploadDocument } from './documentActions';

export async function uploadTaskDescriptionImage(formData: FormData, scope: TaskDescriptionUploadScope & { userId: string }) {
  return uploadDocument(formData, { userId: scope.userId, taskDescriptionUpload: scope });
}

/** A committed task remains durable even after the session's unused images are discarded. */
export const getTaskDescriptionUploadStatus = withAuth(async (user, { tenant }, scope: TaskDescriptionUploadScope) => {
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async trx => {
    const session = await lockTaskDescriptionSession(trx, tenant, user, scope);
    return { state: (session.committed_task_id ? 'saved' : session.state) as 'open' | 'saved' | 'discarded', taskId: session.committed_task_id as string | null };
  });
});

export const discardTaskDescriptionImages = withAuth(async (user, { tenant }, scope: TaskDescriptionUploadScope) => {
  const { knex } = await createTenantKnex();
  // Claim discard durably before irreversible storage operations. If the cleanup
  // transaction rolls back, its remaining documents must never become saveable
  // drafts again. A committed task is still recoverable through committed_task_id.
  await withTransaction(knex, async trx => {
    await lockTaskDescriptionSession(trx, tenant, user, scope);
    await tenantDb(trx, tenant).table(DESCRIPTION_SESSIONS).where({ session_id: scope.sessionId }).update({ state: 'discarded' });
  });
  return withTransaction(knex, async trx => {
    const session = await lockTaskDescriptionSession(trx, tenant, user, scope);
    const db = tenantDb(trx, tenant);
    const deletedDocumentIds: string[] = [];
    const failures: Array<{ documentId: string; reason: string }> = [];
    // The session lock serializes upload/save/discard. Document row locks also
    // coordinate reference validation and association foreign keys, without
    // blocking unrelated tenants or tasks while the storage provider responds.
    for (const documentId of session.document_ids as string[]) {
      const doc = await db.table('documents').where({ document_id: documentId }).forUpdate().first();
      if (!doc) { deletedDocumentIds.push(documentId); continue; }
      const associated = await db.table('document_associations').where({ document_id: documentId }).first();
      const ids = [doc.document_id, doc.file_id].filter(Boolean);
      const references = async (table: string, columns: string[]) => db.table(table).where(builder => {
        for (const column of columns) for (const id of ids) builder.orWhereRaw('??::text LIKE ?', [column, `%${id}%`]);
      }).first();
      const referenced = associated ||
        await references('project_tasks', ['description', 'description_rich_text']) ||
        await references('project_template_tasks', ['description', 'description_rich_text']) ||
        await db.table('project_template_task_images').where({ document_id: documentId }).first() ||
        await references('project_task_comments', ['note']) ||
        await references('comments', ['note']) ||
        await references('tickets', ['attributes']) ||
        await db.table('comment_attachment_drafts').where({ document_id: documentId }).first();
      if (referenced) {
        // A textual reference or unrelated association is not an authorized
        // description commit. Keep draft privacy and retry ownership intact.
        // Only commitTaskDescriptionImages may release pending ownership.
        failures.push({ documentId, reason: 'Image is still referenced' });
        continue;
      }
      if (!await hasPermission(user, 'document', 'delete', trx) || doc.created_by !== user.user_id || !await loadAuthorizedDocumentById(trx, tenant, user, documentId, 'delete', () => resolveMeetingDocumentBrowserActor(user, tenant))) {
        failures.push({ documentId, reason: 'Permission denied: Cannot delete this image' });
        continue;
      }
      try {
        // A savepoint retains retry metadata if storage cleanup fails. The durable
        // discard claim prevents reusing bytes that storage may already have removed.
        await trx.transaction(async cleanup => {
          const scoped = tenantDb(cleanup, tenant);
          for (const fileId of [...new Set([doc.file_id, doc.preview_file_id, doc.thumbnail_file_id].filter(Boolean))] as string[]) {
            // Serialize shared-file checks with other deletions and FK writers.
            await scoped.table('external_files').where({ file_id: fileId }).forUpdate().first();
            const shared = await scoped.table('documents').whereNot({ document_id: documentId }).where(builder => {
              builder.where({ file_id: fileId }).orWhere({ preview_file_id: fileId }).orWhere({ thumbnail_file_id: fileId });
            }).first();
            if (!shared) await StorageService.deleteFile(fileId, user.user_id, cleanup);
          }
          await scoped.table('documents').where({ document_id: documentId }).delete();
        });
        deletedDocumentIds.push(documentId);
      } catch (error) {
        failures.push({ documentId, reason: error instanceof Error ? error.message : 'Image cleanup failed' });
      }
    }
    await db.table(DESCRIPTION_SESSIONS).where({ session_id: scope.sessionId })
      .update({ document_ids: JSON.stringify(session.document_ids.filter((id: string) => !deletedDocumentIds.includes(id))) });
    return { deletedDocumentIds, failures };
  });
});
