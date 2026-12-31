'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { runTicketRefresh, useTicketDataSource, useTicketScreenReadOnly } from './TicketDataSourceContext';
import { useDocumentsCrossFeature } from '@alga-psa/core/context/DocumentsCrossFeatureContext';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { IDocument } from '@alga-psa/types';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useContentCardVariant } from '@alga-psa/ui/components';
import styles from './TicketDetails.module.css';
import { withDataAutomationId } from '@alga-psa/ui/ui-reflection/withDataAutomationId';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';

interface TicketDocumentsSectionProps {
  id?: string;
  ticketId: string;
  initialDocuments?: IDocument[];
  onDocumentCreated?: () => Promise<void>;
  /** Override the default folder-fetching function (e.g. for client portal) */
  getFoldersFn?: () => Promise<string[]>;
  /** When true, bypass folder chooser and upload directly to root ticket scope. */
  forceUploadToRoot?: boolean;
  /** When false, do not expose share-link surfaces. */
  allowDocumentSharing?: boolean;
  /** When false, do not expose "link existing documents" picker. */
  allowLinkExistingDocuments?: boolean;
  /** When false, do not expose rich-text/block document creation. */
  allowBlockDocuments?: boolean;
  /** Off where the surrounding dialog already names it. */
  showTitle?: boolean;
}

const EMPTY_DOCUMENTS: IDocument[] = [];

const TicketDocumentsSection: React.FC<TicketDocumentsSectionProps> = ({
  id = 'ticket-documents-section',
  ticketId,
  initialDocuments = EMPTY_DOCUMENTS,
  onDocumentCreated,
  getFoldersFn,
  forceUploadToRoot = false,
  allowDocumentSharing = true,
  allowLinkExistingDocuments = true,
  allowBlockDocuments = true,
  showTitle = true,
  }) => {
  const router = useRouter();
  const dataSource = useTicketDataSource();
  const { getDocumentByTicketId, renderDocuments } = useDocumentsCrossFeature();
  const screenReadOnly = useTicketScreenReadOnly();
  const isBento = useContentCardVariant() === 'bento';
  const { t } = useTranslation('features/documents');
  const { data: session } = useSession();
  const userId = session?.user?.id || '';

  const [documents, setDocuments] = useState<IDocument[]>(initialDocuments);
  const [isLoading, setIsLoading] = useState(false);

  // Claims and comment edits change metadata without changing document IDs.
  useEffect(() => {
    setDocuments(initialDocuments);
  }, [initialDocuments]);

  // Fallback fetch function (only used if initialDocuments not provided)
  const fetchDocuments = async () => {
    if (!ticketId) return;

    setIsLoading(true);
    try {
      const docs = await getDocumentByTicketId(ticketId);
      if (isActionPermissionError(docs)) {
        setDocuments([]);
        return;
      }
      setDocuments(docs || []);
    } catch (error) {
      console.error('Error fetching documents:', error);
    } finally {
      setIsLoading(false);
    }
  };

  // Only fetch if we don't have initialDocuments
  useEffect(() => {
    if (initialDocuments.length === 0 && ticketId) {
      fetchDocuments();
    }
  }, [ticketId]);

  // Handle document creation - use callback or router.refresh()
  const handleDocumentCreated = useCallback(async () => {
    if (onDocumentCreated) {
      await onDocumentCreated();
    } else {
      runTicketRefresh(dataSource, 'soft', router);
    }
  }, [onDocumentCreated, router, dataSource]);

  // Create a ref for the upload form container
  const uploadFormRef = useRef<HTMLDivElement>(null);

  return (
    <ReflectionContainer id={id} label={t('ticketDocuments', 'Ticket documents')}>
      <div
        {...withDataAutomationId({ id })}
        className={
          isBento
            ? 'rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] min-w-0'
            : `${styles['card']}`
        }
      >
        <div className="p-card">
          {showTitle && (
            <div className="flex justify-between items-center mb-head">
              <h2 className={isBento ? 'text-sm font-semibold text-[rgb(var(--color-text-800))]' : 'text-xl font-bold'}>
                {t('title', 'Documents')}
              </h2>
            </div>
          )}
          {renderDocuments({
            id: `${id}-documents`,
            documents,
            userId,
            entityId: ticketId,
            entityType: 'ticket',
            isLoading,
            onDocumentCreated: handleDocumentCreated,
            uploadFormRef,
            namespace: 'features/documents',
            getFoldersFn,
            forceUploadToRoot,
            allowDocumentSharing,
            allowLinkExistingDocuments,
            allowBlockDocuments,
            // A read-only ticket screen lists and opens documents but offers no add/upload/link/delete.
            readOnly: screenReadOnly,
          })}
        </div>
      </div>
    </ReflectionContainer>
  );
};

export default TicketDocumentsSection;
