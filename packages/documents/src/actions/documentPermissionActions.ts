'use server';

import type { Knex } from 'knex';
import type { IUser } from '@alga-psa/types';
import { hasPermission, withAuth } from '@alga-psa/auth';
import { resolveMeetingDocumentBrowserActor } from '@alga-psa/auth/lib/meetingDocumentActor';
import { canMutateKnowledgeBaseArticles } from '@alga-psa/authorization/knowledgeBaseReadAuthorization';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import { loadAuthorizedDocumentById } from '@shared/lib/documentAccess';
import { isDocumentFieldRedacted } from '@shared/lib/documentAuthorization';
import { documentActionErrorFrom, documentActionErrorMessage } from './documentActionErrors';

export interface DocumentPermissions {
  canEdit: boolean;
  /** Why editing is refused, in the user's language. */
  message?: string;
}

/**
 * Asks for the record's `update` check, as a rename does. It is stricter than the `read` check of the
 * body writes, so a document readable only through a published article is not offered for editing.
 */
async function mayEditDocument(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  documentId: string,
): Promise<boolean> {
  const document = await loadAuthorizedDocumentById(
    trx, tenant, user, documentId, 'update', () => resolveMeetingDocumentBrowserActor(user, tenant),
  );
  if (!document || document.file_id || isDocumentFieldRedacted(document, 'content')) return false;

  // The body of a knowledge base article follows the article's own rule wherever it is opened.
  const article = await tenantDb(trx, tenant).table('kb_articles')
    .where({ document_id: documentId })
    .first('article_id');
  return !article || canMutateKnowledgeBaseArticles(trx, tenant, user, 'update');
}

/** What the user may do with an in-app document, so the screen offers Edit only where it would be accepted. */
export const getDocumentPermissions = withAuth(async (
  user,
  { tenant },
  documentId: string,
): Promise<DocumentPermissions> => {
  try {
    if (await hasPermission(user, 'document', 'read') && await hasPermission(user, 'document', 'update')) {
      const { knex } = await createTenantKnex();
      if (await withTransaction(knex, (trx) => mayEditDocument(trx, tenant, user, documentId))) {
        return { canEdit: true };
      }
    }
  } catch (error) {
    const expectedError = documentActionErrorFrom(error);
    if (!expectedError) throw error;
    return { canEdit: false, message: await documentActionErrorMessage(expectedError) };
  }

  return {
    canEdit: false,
    message: await documentActionErrorMessage(
      permissionError('Permission denied: Cannot update documents', 'documents:errors.permissions.update'),
    ),
  };
});
