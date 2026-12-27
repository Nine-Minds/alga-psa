'use server';

import type { Knex } from 'knex';
import { hasPermission, withAuth } from '@alga-psa/auth';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import { assertAuthorizedAssociationTarget } from '@shared/lib/documentAssociationTargetAuthorization';
import { loadAuthorizedDocumentById } from '@shared/lib/documentAccess';
import { resolveDocumentReadScope } from '@shared/lib/documentAuthorization';
import { findProductImages, markProductImage, PRODUCT_DOCUMENT_ENTITY_TYPE } from '@shared/lib/productDocuments';
import { resolveMeetingDocumentBrowserActor } from '@alga-psa/auth/lib/meetingDocumentActor';
import type { DocumentActionError } from './documentActionErrors';

export interface ProductImageState {
  /** The attached image that stands for the product, or null when there is none. */
  documentId: string | null;
  /** True when a user chose it; false when it is only the oldest attached image. */
  isMarked: boolean;
  /** Whether the caller may attach, detach and choose. */
  canUpdate: boolean;
}

export const getProductImage = withAuth(async (
  user,
  { tenant },
  productId: string,
): Promise<ProductImageState | DocumentActionError> => {
  if (!await hasPermission(user, 'document', 'read')) {
    return permissionError('Permission denied: Cannot read documents', 'documents:errors.permissions.read');
  }
  const canUpdate = await hasPermission(user, 'document', 'update') && await hasPermission(user, 'service', 'update');
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: Knex.Transaction): Promise<ProductImageState | DocumentActionError> => {
    if (!await assertAuthorizedAssociationTarget(trx, tenant, user, PRODUCT_DOCUMENT_ENTITY_TYPE, productId, 'read')) {
      return permissionError('Permission denied: Cannot read documents', 'documents:errors.permissions.read');
    }
    const readScope = await resolveDocumentReadScope(trx, tenant, user);
    const image = (await findProductImages(trx, tenant, [productId], (query) => readScope?.apply(query, 'documents')))
      .get(productId);
    return { documentId: image?.document_id ?? null, isMarked: image?.is_marked ?? false, canUpdate };
  });
});

/** "Use as product image". Needs what attaching needs: document update and service update. */
export const setProductImage = withAuth(async (
  user,
  { tenant },
  productId: string,
  documentId: string,
): Promise<{ success: true } | DocumentActionError> => {
  const denied = () => permissionError(
    'Permission denied: Cannot update document associations', 'documents:errors.permissions.updateAssociations');
  if (!await hasPermission(user, 'document', 'update')) return denied();

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: Knex.Transaction): Promise<{ success: true } | DocumentActionError> => {
    if (!await assertAuthorizedAssociationTarget(trx, tenant, user, PRODUCT_DOCUMENT_ENTITY_TYPE, productId, 'update')) {
      return denied();
    }
    if (!await loadAuthorizedDocumentById(trx, tenant, user, documentId, 'update',
      () => resolveMeetingDocumentBrowserActor(user, tenant))) {
      return denied();
    }
    const result = await markProductImage(trx, tenant, productId, documentId);
    if (result === 'not_attached') {
      return actionError('Document not found. It may have been deleted or moved. Please refresh and try again.', 'documents:errors.document.notFound');
    }
    if (result === 'not_an_image') {
      return actionError('Only a JPEG, PNG or another readable image can be the product image.', 'documents:errors.productImage.notAnImage');
    }
    return { success: true };
  });
});
