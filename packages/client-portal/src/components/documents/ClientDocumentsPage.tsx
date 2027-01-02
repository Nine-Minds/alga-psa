'use client';

import React, { Component, useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Button } from '@alga-psa/ui/components/Button';
import { CollapseToggleButton } from '@alga-psa/ui/components/CollapseToggleButton';
import Spinner from '@alga-psa/ui/components/Spinner';
import { ChevronRight, ChevronDown, Download, FileText, Image, File, Video, ChevronUp, FolderOpen, Eye } from 'lucide-react';
import { Card, CardContent } from '@alga-psa/ui/components/Card';
import type { IDocument, IFolderNode } from '@alga-psa/types';
import { getClientDocuments, getClientDocumentFolders, getClientDocumentContent, ClientDocumentFilters } from '@alga-psa/client-portal/actions/client-portal-actions/client-documents';
import { useDocumentsCrossFeature } from '@alga-psa/core/context/DocumentsCrossFeatureContext';
import { isInlineTextDocumentMimeType } from '@alga-psa/core';
import { getErrorMessage, isActionMessageError, isActionPermissionError, UserFacingError, userFacingErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { DocumentRequestError, fetchAndSaveFile } from '../../lib/fetchAndSaveFile';
import { toast } from 'react-hot-toast';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@alga-psa/ui/components/DropdownMenu';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { TextPreview } from '@alga-psa/ui/components/Code';

const isReturnedActionError = (
  value: unknown
): value is { readonly actionError: string } | { readonly permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

// Uploads are allowed up to the storage cap, and buffering a multi-megabyte log
// or CSV export for preview wedges the tab. Bigger text files stay download-only.
const MAX_INLINE_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;

const canPreviewAsText = (doc: IDocument): boolean =>
  isInlineTextDocumentMimeType(doc.mime_type)
  && !(typeof doc.file_size === 'number' && doc.file_size > MAX_INLINE_TEXT_PREVIEW_BYTES);

function getDocumentIcon(mimeType: string | undefined): React.ReactNode {
  if (!mimeType) return <File className="w-5 h-5" />;

  if (mimeType.startsWith('image/')) {
    return <Image className="w-5 h-5 text-green-500" />;
  }
  if (mimeType.startsWith('video/')) {
    return <Video className="w-5 h-5 text-purple-500" />;
  }
  if (mimeType === 'application/pdf') {
    return <FileText className="w-5 h-5 text-red-500" />;
  }
  if (mimeType.includes('word') || mimeType.includes('document')) {
    return <FileText className="w-5 h-5 text-blue-500" />;
  }
  if (mimeType.includes('sheet') || mimeType.includes('excel')) {
    return <FileText className="w-5 h-5 text-green-600" />;
  }

  return <File className="w-5 h-5 text-gray-500" />;
}

function formatFileSize(bytes: number | undefined): string {
  if (!bytes) return '--';

  const units = ['B', 'KB', 'MB', 'GB'];
  let unitIndex = 0;
  let size = bytes;

  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex++;
  }

  return `${size.toFixed(1)} ${units[unitIndex]}`;
}

function formatDate(dateString: string | Date | undefined): string {
  if (!dateString) return '--';
  const date = new Date(dateString);
  return date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric'
  });
}

interface FolderTreeNodeProps {
  node: IFolderNode;
  selectedPath: string | null;
  onSelect: (path: string | null) => void;
  level?: number;
}

function FolderTreeNode({ node, selectedPath, onSelect, level = 0 }: FolderTreeNodeProps) {
  const [isExpanded, setIsExpanded] = useState(true);
  const hasChildren = node.children && node.children.length > 0;
  const isSelected = selectedPath === node.path;

  return (
    <div>
      <div
        className={`flex items-center gap-toolbar py-list-row px-inset-x cursor-pointer rounded transition-colors ${
          isSelected
            ? 'bg-primary/10 text-primary'
            : 'hover:bg-muted'
        }`}
        style={{ paddingLeft: `${level * 12 + 8}px` }}
        onClick={() => onSelect(node.path)}
      >
        {hasChildren && (
          <Button
            id={`client-document-folder-toggle-${node.path}`}
            onClick={(e) => {
              e.stopPropagation();
              setIsExpanded(!isExpanded);
            }}
            variant="ghost"
            size="icon-xs"
          >
            {isExpanded ? (
              <ChevronDown className="w-3 h-3" />
            ) : (
              <ChevronRight className="w-3 h-3" />
            )}
          </Button>
        )}
        {!hasChildren && <span className="w-control-xs shrink-0" />}
        <FolderOpen className="w-4 h-4 text-muted-foreground" />
        <span className="text-sm truncate">{node.name}</span>
      </div>
      {hasChildren && isExpanded && (
        <div>
          {node.children.map((child) => (
            <FolderTreeNode
              key={child.path}
              node={child}
              selectedPath={selectedPath}
              onSelect={onSelect}
              level={level + 1}
            />
          ))}
        </div>
      )}
    </div>
  );
}

interface DocumentCardProps {
  document: IDocument;
  onView: (doc: IDocument) => void;
  onDownload: (doc: IDocument, format?: 'md' | 'pdf') => void;
  isDownloading: boolean;
  labels: { view: string; download: string; downloadPdf: string; downloadMarkdown: string };
}

function DocumentCard({ document, onView, onDownload, isDownloading, labels }: DocumentCardProps) {
  return (
    <Card className="hover:shadow-md transition-shadow">
      <CardContent>
        {/* Beside an expanded folder sidebar an 800px portal leaves a 224px card,
            and sharing the name's row with the actions cut the name to ~15px.
            Under 18rem of card width the actions take their own line (~126px of
            name instead); wider cards keep the original single row. */}
        <div className="@container flex items-start gap-block">
          <div className="flex-shrink-0 p-toolbar bg-muted rounded-lg">
            {getDocumentIcon(document.mime_type)}
          </div>
          <div className="flex flex-1 min-w-0 flex-col gap-fact @[18rem]:flex-row @[18rem]:items-start @[18rem]:gap-toolbar">
            <div className="flex-1 min-w-0">
              <button type="button" id={`client-docs-title-view-${document.document_id}`} className="block w-full text-sm font-medium truncate text-left" title={document.document_name} onClick={() => onView(document)}>{document.document_name}</button>
              <div className="flex flex-wrap items-center gap-toolbar mt-help text-xs text-muted-foreground">
                <span>{formatFileSize(document.file_size)}</span>
                <span>·</span>
                <span>{formatDate(document.entered_at)}</span>
              </div>
            </div>
            <div className="flex flex-shrink-0 items-center justify-end gap-toolbar">
              <Button
                id={`client-docs-view-document-${document.document_id}`}
                variant="ghost" size="icon" onClick={() => onView(document)} aria-label={labels.view}
                className="flex-shrink-0"><Eye className="w-4 h-4" /></Button>
              {document.file_id ? <Button
                id={`client-docs-download-document-${document.document_id}`}
                variant="ghost"
                size="icon"
                onClick={() => onDownload(document)}
                disabled={isDownloading}
                className="flex-shrink-0"
              >
                <Download className="w-4 h-4" />
              </Button> : <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button id={`client-docs-download-document-${document.document_id}`} variant="ghost" size="icon" disabled={isDownloading} aria-label={labels.download} className="flex-shrink-0">
                    <Download className="w-4 h-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem id={`client-docs-download-pdf-${document.document_id}`} onSelect={() => onDownload(document, 'pdf')}>{labels.downloadPdf}</DropdownMenuItem>
                  <DropdownMenuItem id={`client-docs-download-markdown-${document.document_id}`} onSelect={() => onDownload(document, 'md')}>{labels.downloadMarkdown}</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>}
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

export default function ClientDocumentsPage() {
  const { renderDocumentViewer } = useDocumentsCrossFeature();
  const { t } = useTranslation('features/documents');
  const { t: tPortal } = useTranslation('client-portal');

  const [documents, setDocuments] = useState<IDocument[]>([]);
  const [folders, setFolders] = useState<IFolderNode[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
  const [totalPages, setTotalPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [isFolderSidebarCollapsed, setIsFolderSidebarCollapsed] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [preview, setPreview] = useState<IDocument | null>(null);
  const [previewContent, setPreviewContent] = useState<any>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const previewRequestId = useRef(0);
  const previewUrlRef = useRef<string | null>(null);

  const list = useListController({
    id: 'client-documents',
    search: { placeholder: t('portal.searchPlaceholder', 'Search documents...') },
    filters: [],
    pageSize: 20,
  });
  const { query: { search, page, pageSize }, setPage } = list;

  const loadDocuments = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const filters: ClientDocumentFilters = {};
      if (search) {
        filters.search = search;
      }
      if (selectedFolder) {
        filters.folderPath = selectedFolder;
      }

      const result = await getClientDocuments(page, pageSize, filters);
      if (isReturnedActionError(result)) {
        setLoadError(getErrorMessage(result));
        return;
      }
      setDocuments(result.documents);
      setTotalPages(result.totalPages);
      setTotal(result.total);
    } catch (error) {
      console.error('Failed to load documents:', error);
      setLoadError(t('portal.loadError', 'Failed to load documents. Please try again.'));
    } finally {
      setIsLoading(false);
    }
  }, [page, pageSize, search, selectedFolder, t]);

  const loadFolders = useCallback(async () => {
    try {
      const result = await getClientDocumentFolders();
      if (isReturnedActionError(result)) {
        setLoadError(getErrorMessage(result));
        return;
      }
      setFolders(result);
    } catch (error) {
      console.error('Failed to load folders:', error);
    }
  }, []);

  useEffect(() => {
    void loadFolders();
  }, [loadFolders]);

  useEffect(() => {
    void loadDocuments();
  }, [loadDocuments]);

  const handleFolderSelect = useCallback((path: string | null) => {
    setSelectedFolder(path === selectedFolder ? null : path);
    setPage(1);
  }, [selectedFolder, setPage]);

  const handleDownload = useCallback(async (doc: IDocument, format?: 'md' | 'pdf') => {
    try {
      setDownloadingId(doc.document_id);
      const url = doc.file_id
        ? `/api/client-portal/documents/${encodeURIComponent(doc.document_id)}/file?disposition=attachment`
        : `/api/client-portal/documents/${encodeURIComponent(doc.document_id)}/export?format=${format || 'pdf'}`;
      await fetchAndSaveFile(url, `${doc.document_name}${format === 'md' ? '.md' : format === 'pdf' && !doc.file_id ? '.pdf' : ''}`);
    } catch (error) {
      console.error('Failed to download document:', error);
      const message = error instanceof DocumentRequestError && error.code === 'no_content'
        ? t('portal.noContent', 'This document has no content to export.')
        : error instanceof DocumentRequestError && error.code === 'export_failed'
          ? t('portal.exportFailed', 'PDF export failed. Try Markdown instead.')
        : error instanceof DocumentRequestError && (error.code === 'no_file' || error.code === 'missing_file' || error.code === 'not_found')
          ? t('portal.notFound', 'This document is no longer available.')
          : error instanceof DocumentRequestError && (error.status === 403 || error.status === 401)
            ? t('portal.accessDenied', 'You do not have access to this document.')
            : t('portal.downloadError', 'Could not download this document. Please try again.');
      toast.error(message);
    } finally {
      setDownloadingId(null);
    }
  }, [t]);

  const handleView = useCallback(async (doc: IDocument) => {
    const requestId = ++previewRequestId.current;
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    previewUrlRef.current = null;
    setPreviewUrl(null);
    setPreview(doc); setPreviewContent(null); setPreviewError(null); setIsPreviewLoading(true);
    try {
      const content = await getClientDocumentContent(doc.document_id);
      if (requestId !== previewRequestId.current) return;
      if (isReturnedActionError(content)) throw new UserFacingError(getErrorMessage(content));
      if (!content || !('content' in content)) throw new Error('Document preview returned no content');
      if (content.content.kind === 'file' && canPreviewAsText(doc)) {
        const response = await fetch(`/api/client-portal/documents/${encodeURIComponent(doc.document_id)}/file?disposition=inline`, { credentials: 'include' });
        if (requestId !== previewRequestId.current) return;
        if (!response.ok) throw new UserFacingError(t('portal.previewError', 'Could not load this preview. Please try again.'));
        const text = await response.text();
        if (requestId !== previewRequestId.current) return;
        setPreviewContent({ ...content, content: { kind: 'text', content: text, mimeType: doc.mime_type } });
        return;
      }
      if (content.content.kind === 'file' && (doc.mime_type === 'application/pdf' || doc.mime_type?.startsWith('image/') && doc.mime_type !== 'image/svg+xml')) {
        const response = await fetch(`/api/client-portal/documents/${encodeURIComponent(doc.document_id)}/file?disposition=inline`, { credentials: 'include' });
        if (requestId !== previewRequestId.current) return;
        if (!response.ok) throw new UserFacingError(t('portal.previewError', 'Could not load this preview. Please try again.'));
        const objectUrl = URL.createObjectURL(await response.blob());
        if (requestId !== previewRequestId.current) { URL.revokeObjectURL(objectUrl); return; }
        previewUrlRef.current = objectUrl;
        setPreviewUrl(objectUrl);
      }
      if (requestId === previewRequestId.current) setPreviewContent(content);
    } catch (error) {
      if (requestId === previewRequestId.current) setPreviewError(userFacingErrorMessage(error, t('portal.previewError', 'Could not load this preview. Please try again.')));
    } finally {
      if (requestId === previewRequestId.current) setIsPreviewLoading(false);
    }
  }, [t]);

  const closePreview = useCallback(() => {
    previewRequestId.current += 1;
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    previewUrlRef.current = null;
    setPreview(null);
    setPreviewContent(null);
    setPreviewError(null);
    setPreviewUrl(null);
    setIsPreviewLoading(false);
  }, []);

  useEffect(() => () => {
    previewRequestId.current += 1;
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
  }, []);

  return (
    <ListPage edge="shell" className="h-full">
      <ListPageHeading
        title={tPortal('nav.documents', { defaultValue: 'Documents' })}
      />
      <div className="flex flex-1 gap-block min-h-0">
        {/* Folder Sidebar */}
        {folders.length > 0 && (
          <div className={`flex flex-shrink-0 transition-all ${isFolderSidebarCollapsed ? 'w-10' : 'w-64'}`}>
            <Card className="w-full">
              <div className="p-tile h-full overflow-auto">
                {isFolderSidebarCollapsed ? (
                  <CollapseToggleButton
                    id="client-docs-expand-sidebar"
                    isCollapsed={true}
                    collapsedLabel={t('folders.show', { defaultValue: 'Show folders' })}
                    expandedLabel={t('folders.collapse', { defaultValue: 'Collapse folders' })}
                    expandDirection="right"
                    onClick={() => setIsFolderSidebarCollapsed(false)}
                    className="mx-auto"
                  />
                ) : (
                  <>
                    <div className="flex items-center justify-between px-inset-x py-fact mb-label">
                      <span className="text-sm font-medium">{t('folders.title', 'Folders')}</span>
                      <CollapseToggleButton
                        id="client-docs-collapse-sidebar"
                        isCollapsed={false}
                        collapsedLabel={t('folders.show', { defaultValue: 'Show folders' })}
                        expandedLabel={t('folders.collapse', { defaultValue: 'Collapse folders' })}
                        expandDirection="right"
                        onClick={() => setIsFolderSidebarCollapsed(true)}
                      />
                    </div>
                    <div
                      className={`py-list-row px-inset-x cursor-pointer rounded transition-colors ${
                        selectedFolder === null
                          ? 'bg-primary/10 text-primary'
                          : 'hover:bg-muted'
                      }`}
                      onClick={() => handleFolderSelect(null)}
                    >
                      <span className="text-sm">{t('folders.allDocuments', 'All documents')}</span>
                    </div>
                    {folders.map((folder) => (
                      <FolderTreeNode
                        key={folder.path}
                        node={folder}
                        selectedPath={selectedFolder}
                        onSelect={handleFolderSelect}
                      />
                    ))}
                  </>
                )}
              </div>
            </Card>
          </div>
        )}

        {/* Main Content */}
        <div className="flex-1 flex flex-col min-w-0">
          {/* Search and Filters */}
          <ListFilterToolbar
            controller={list}
            className="mb-block"
            end={(
              <span className="text-sm text-muted-foreground">
                {t('portal.showing', '{{count}} documents', { count: total })}
              </span>
            )}
          />

          {/* Error State */}
          {loadError && (
            <div className="mb-block p-tile rounded-md bg-destructive/10 text-destructive text-sm">
              {loadError}
            </div>
          )}

          {/* Document Grid */}
          <div className="flex-1 overflow-auto">
            {isLoading ? (
              <div className="flex items-center justify-center h-32">
                <Spinner size="sm" />
              </div>
            ) : documents.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-32 text-muted-foreground">
                <FileText className="w-12 h-12 mb-head opacity-50" />
                <p>{t('empty.default', 'No documents found')}</p>
              </div>
            ) : (
              /* Columns follow the space left by the folder sidebar: a fixed 3-up grid
                 squeezed cards to ~130px at 1024px, leaving no room for the name. */
              <div className="grid grid-cols-[repeat(auto-fill,minmax(min(18rem,100%),1fr))] gap-block">
                {documents.map((doc) => (
                  <DocumentCard
                    key={doc.document_id}
                    document={doc}
                    onView={handleView}
                    onDownload={handleDownload}
                    isDownloading={downloadingId === doc.document_id}
                    labels={{
                      view: t('portal.view', 'View'),
                      download: t('portal.download', 'Download'),
                      downloadPdf: t('portal.downloadPdf', 'Download PDF'),
                      downloadMarkdown: t('portal.downloadMarkdown', 'Download Markdown'),
                    }}
                  />
                ))}
              </div>
            )}
          </div>

          {/* Pagination */}
          {totalPages > 1 && (
            <div className="flex items-center justify-center gap-toolbar mt-block pt-block border-t">
              <Button
                id="client-docs-previous-page"
                variant="outline"
                size="sm"
                onClick={() => setPage(Math.max(1, page - 1))}
                disabled={page === 1}
              >
                {t('common:pagination.previous', 'Previous')}
              </Button>
              <span className="text-sm text-muted-foreground">
                {t('common:pagination.pageOf', 'Page {{current}} of {{total}}', { current: page, total: totalPages })}
              </span>
              <Button
                id="client-docs-next-page"
                variant="outline"
                size="sm"
                onClick={() => setPage(Math.min(totalPages, page + 1))}
                disabled={page === totalPages}
              >
                {t('common:pagination.next', 'Next')}
              </Button>
            </div>
          )}
        </div>
      </div>
      <Dialog isOpen={!!preview} onClose={closePreview} title={preview?.document_name || t('portal.view', 'View')} className="max-w-4xl" footer={preview && <div className="flex justify-end gap-toolbar">{preview.file_id ? <Button id={`client-docs-preview-download-${preview.document_id}`} onClick={() => void handleDownload(preview)}>{t('portal.download', 'Download')}</Button> : <><Button id={`client-docs-preview-download-pdf-${preview.document_id}`} onClick={() => void handleDownload(preview, 'pdf')}>{t('portal.downloadPdf', 'Download PDF')}</Button><Button id={`client-docs-preview-markdown-${preview.document_id}`} variant="outline" onClick={() => void handleDownload(preview, 'md')}>{t('portal.downloadMarkdown', 'Download Markdown')}</Button></>}</div>}>
        <DialogContent>
          {previewError ? <p role="alert" className="text-destructive">{previewError}</p> : isPreviewLoading || !previewContent ? <div role="status" aria-label={t('portal.loadingPreview', 'Loading preview…')}><Spinner size="sm" /></div> : previewContent.content.kind === 'block' ? <DocumentRenderBoundary key={preview?.document_id} fallback={t('portal.previewError', 'Could not load this preview. Please try again.')}><DocumentViewerRenderer render={renderDocumentViewer} content={previewContent.content.blockData} /></DocumentRenderBoundary> : previewContent.content.kind === 'text' ? (
            <TextPreview mimeType={previewContent.content.mimeType}>{previewContent.content.content}</TextPreview>
          ) : previewUrl && preview?.mime_type === 'application/pdf' ? <iframe title={preview.document_name} src={previewUrl} onError={() => setPreviewError(t('portal.previewError', 'Could not load this preview. Please try again.'))} className="w-full h-[70vh]" /> : previewUrl ? <img alt={preview?.document_name} src={previewUrl} onError={() => setPreviewError(t('portal.previewError', 'Could not load this preview. Please try again.'))} className="max-w-full max-h-[70vh] mx-auto" /> : <p>{t('portal.previewUnavailable', 'Preview is not available for this file type.')}</p>}
        </DialogContent>
      </Dialog>
    </ListPage>
  );
}

class DocumentRenderBoundary extends Component<React.PropsWithChildren<{ fallback: string }>, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <p role="alert" className="text-destructive">{this.props.fallback}</p> : this.props.children; }
}

function DocumentViewerRenderer({ render, content }: { render: (props: { content: unknown }) => React.ReactNode; content: unknown }) {
  return <>{render({ content })}</>;
}
