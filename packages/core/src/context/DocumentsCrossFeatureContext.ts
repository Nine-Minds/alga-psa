import { createContext, createElement, useContext, type ReactNode } from 'react';

export interface DocumentsRenderProps {
  [key: string]: unknown;
}

export interface DocumentUploadRenderProps {
  [key: string]: unknown;
}

export interface DocumentSelectorRenderProps {
  [key: string]: unknown;
}

export interface FolderSelectorModalRenderProps {
  [key: string]: unknown;
}

export interface DocumentStorageCardRenderProps {
  [key: string]: unknown;
}

export interface DocumentsCrossFeatureCallbacks {
  renderDocumentViewer: (props: { content: unknown }) => ReactNode;
  renderDocuments: (props: DocumentsRenderProps) => ReactNode;
  renderDocumentUpload: (props: DocumentUploadRenderProps) => ReactNode;
  renderDocumentSelector: (props: DocumentSelectorRenderProps) => ReactNode;
  renderFolderSelectorModal: (props: FolderSelectorModalRenderProps) => ReactNode;
  renderDocumentStorageCard: (props: DocumentStorageCardRenderProps) => ReactNode;
  downloadDocument: (
    documentUrl: string,
    fileName?: string,
    useFileSystemAPI?: boolean
  ) => Promise<unknown>;
  getDocumentDownloadUrl: (documentId: string, fileName?: string) => Promise<string>;
  getDocumentsByEntity: (entityId: string, entityType: any, filters?: any, page?: number, limit?: number) => Promise<any>;
  /**
   * One document by id, through the authorised action: the document, null when it does not
   * exist, or a `{ permissionError }` result when the caller may not read it.
   */
  getDocument: (documentId: string) => Promise<any>;
  getDocumentCountsForEntities: (entityIds: string[], entityType: any) => Promise<any>;
  getDocumentsByContractId: (contractId: string) => Promise<any>;
  getDocumentByTicketId: (ticketId: string) => Promise<any>;
  getImageUrl: (fileId: string) => Promise<any>;
  createDocumentAssociations: (
    entityId: string,
    entityType: any,
    documentIds: string[]
  ) => Promise<any>;
  removeDocumentAssociations: (
    entityId: string,
    entityType: any,
    documentIds?: string[]
  ) => Promise<any>;
  deleteDocument: (documentId: string, userId: string) => Promise<any>;
  updateDocument: (documentId: string, data: any) => Promise<any>;
  getBlockContent: (documentId: string) => Promise<any>;
  updateBlockContent: (documentId: string, input: any) => Promise<any>;
  downloadDocumentInBrowser: (documentId: string, documentName: string) => Promise<any>;
  uploadDocument: (formData: FormData, metadata: any) => Promise<any>;
  createBlockDocument: (input: {
    document_name: string;
    user_id: string;
    block_data: any;
    entityId?: string;
    entityType?: 'ticket' | 'client' | 'contact' | 'asset' | 'project_task' | 'contract' | 'opportunity' | 'product';
    folder_path?: string | null;
  }) => Promise<{ document_id: string; content_id: string } | { permissionError: string } | { actionError: string }>;
  ensureEntityFolders: (entityId: string, entityType: string) => Promise<any>;
}

const DocumentsCrossFeatureContext = createContext<DocumentsCrossFeatureCallbacks | null>(null);

export function useDocumentsCrossFeature(): DocumentsCrossFeatureCallbacks {
  const ctx = useContext(DocumentsCrossFeatureContext);
  if (!ctx) {
    throw new Error(
      'useDocumentsCrossFeature must be used within a DocumentsCrossFeatureProvider. ' +
      'Wrap your page in a provider from a composition layer.'
    );
  }
  return ctx;
}

export function DocumentsCrossFeatureProvider({
  value,
  children,
}: {
  value: DocumentsCrossFeatureCallbacks;
  children: ReactNode;
}) {
  return createElement(DocumentsCrossFeatureContext.Provider, { value }, children);
}
