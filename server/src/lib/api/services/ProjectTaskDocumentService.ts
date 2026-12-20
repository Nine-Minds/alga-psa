/**
 * Documents attached to a project task, for API-key clients (mobile).
 *
 * Project and task access is decided by the controller. This service applies the same per-document
 * read policy as the web document list (client scope, asset links, comment-attachment drafts).
 */
import { tenantDb, withTransaction } from '@alga-psa/db';
import { authorizeDocumentsForAction } from '@shared/lib/documentAccess';
import { applyDocumentProductReadScope } from '@shared/lib/documentProductReadScope';
import type { Knex } from 'knex';
import type { IDocument } from 'server/src/interfaces/document.interface';
import type { AuthenticatedApiRequest } from '../middleware/apiMiddleware';

type ApiContext = AuthenticatedApiRequest['context'];

export class ProjectTaskDocumentService {
  async listDocuments(knex: Knex, taskId: string, context: ApiContext, documentId?: string): Promise<IDocument[]> {
    const { tenant } = context;
    const user = context.user as Parameters<typeof authorizeDocumentsForAction>[2];

    return withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);
      const query = db.table('documents');
      db.tenantJoin(query, 'document_associations as da', 'documents.document_id', 'da.document_id');
      db.tenantJoin(query, 'users as u', 'documents.created_by', 'u.user_id', { type: 'left' });
      db.tenantJoin(query, 'document_types as dt', 'documents.type_id', 'dt.type_id', { type: 'left' });
      query
        .leftJoin('shared_document_types as sdt', 'documents.shared_type_id', 'sdt.type_id')
        .where({ 'da.entity_id': taskId, 'da.entity_type': 'project_task' })
        .modify((builder: Knex.QueryBuilder) => applyDocumentProductReadScope(builder, trx, user));
      if (documentId) query.where('documents.document_id', documentId);

      const rows = await query
        .select(
          'documents.*',
          trx.raw("CONCAT(u.first_name, ' ', u.last_name) as created_by_full_name"),
          trx.raw('COALESCE(dt.type_name, sdt.type_name) as type_name'),
          trx.raw('COALESCE(dt.icon, sdt.icon) as type_icon'),
        )
        .orderBy('documents.updated_at', 'desc') as IDocument[];

      return authorizeDocumentsForAction(trx, tenant, user, rows, 'read', async () => ({
        kind: 'api_key',
        tenant,
        userId: context.userId,
        apiKeyId: context.apiKeyId!,
      }));
    });
  }
}
