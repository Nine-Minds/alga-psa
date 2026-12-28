'use server';

import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { hasPermission, withAuth } from '@alga-psa/auth';
import type { Knex } from 'knex';
import { getAuthorizedDocumentById } from '@shared/lib/documentAccess';
import { resolveMeetingDocumentBrowserActor } from '@alga-psa/auth/lib/meetingDocumentActor';
import { isDocumentFieldRedacted } from '@shared/lib/documentAuthorization';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  createBlockDocumentAs,
  updateBlockContentAs,
  type BlockContentInput,
  type CreateBlockDocumentInput,
} from '../lib/blockContentWrites';

export type { CreateBlockDocumentInput } from '../lib/blockContentWrites';

export const createBlockDocument = withAuth(async (user, { tenant }, input: CreateBlockDocumentInput) =>
  createBlockDocumentAs(user, tenant, input)
);

export const getBlockContent = withAuth(async (
  user,
  { tenant },
  documentId: string
) => {
  const { knex } = await createTenantKnex();

  if (!await hasPermission(user, 'document', 'read')) {
    return permissionError('Permission denied: Cannot read documents', 'documents:errors.permissions.read');
  }

  const authorizedDocument = await withTransaction(knex, (trx: Knex.Transaction) =>
    getAuthorizedDocumentById(trx, tenant, user, documentId, () => resolveMeetingDocumentBrowserActor(user, tenant))
  );
  if (!authorizedDocument) {
    return permissionError('Permission denied: Cannot read documents', 'documents:errors.permissions.read');
  }
  if (isDocumentFieldRedacted(authorizedDocument, 'content')) {
    return null;
  }

  const content = await tenantDb(knex, tenant).table('document_block_content')
    .where({ document_id: documentId })
    .select('content_id', 'block_data', 'version_id', 'created_at', 'updated_at')
    .first();

  return content || null;
});

export const updateBlockContent = withAuth(async (
  user, { tenant }, documentId: string, input: BlockContentInput & { user_id: string }
) => updateBlockContentAs(user, tenant, documentId, input));
