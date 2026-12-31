'use client';

import React, { useCallback, useEffect, useState } from 'react';
import type { IDocument } from '@alga-psa/types';
import { useDocumentsCrossFeature } from '@alga-psa/core/context/DocumentsCrossFeatureContext';
import { getCurrentUser } from '@alga-psa/user-composition/actions/currentUserAction';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

/** Images and files of a saved product. Renders nothing for a user who may not read documents. */
export function ProductDocumentsSection({ productId }: { productId: string }): React.JSX.Element | null {
  const { t } = useTranslation('msp/billing-settings');
  const { getDocumentsByEntity, renderDocuments } = useDocumentsCrossFeature();
  const [userId, setUserId] = useState<string | null>(null);
  const [documents, setDocuments] = useState<IDocument[] | null>(null);

  const loadDocuments = useCallback(async () => {
    // All files: the list has no pager, and the default product image is the oldest one.
    const result = await getDocumentsByEntity(productId, 'product', undefined, 1, 1000);
    setDocuments(isActionPermissionError(result) || isActionMessageError(result) ? null : result.documents);
  }, [getDocumentsByEntity, productId]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([getCurrentUser(), loadDocuments()])
      .then(([user]) => { if (!cancelled) setUserId(user?.user_id ?? null); })
      .catch((error) => console.error('[ProductDocumentsSection] Failed to load product documents:', error));
    return () => { cancelled = true; };
  }, [loadDocuments]);

  if (!userId || !documents) return null;

  return (
    <div id="product-documents-section">
      <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-label">
        {t('quickAddProduct.fields.documents.label', { defaultValue: 'Images and files' })}
      </label>
      <p className="mb-block text-xs text-muted-foreground">
        {t('quickAddProduct.fields.documents.help', {
          defaultValue: 'Internal only. Use a JPEG or PNG for the product image; HEIC files cannot be shown.',
        })}
      </p>
      {renderDocuments({
        id: 'product-documents',
        documents,
        userId,
        entityId: productId,
        entityType: 'product',
        gridColumns: 3,
        // Files go to the product's own folder, so there is no folder to choose.
        forceUploadToRoot: true,
        allowBlockDocuments: false,
        onDocumentCreated: loadDocuments,
      })}
    </div>
  );
}
