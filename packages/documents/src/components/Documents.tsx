'use client';

import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { BlockNoteEditor, PartialBlock } from '@blocknote/core';
import type { Editor } from '@tiptap/react';
import type { IDocument, DocumentFilters } from '@alga-psa/types';
import DocumentStorageCard, { type ProductImageCardState } from './DocumentStorageCard';
import DocumentUpload from './DocumentUpload';
import Spinner from '@alga-psa/ui/components/Spinner';
import DocumentSelector from './DocumentSelector';
import DocumentsPagination from './DocumentsPagination';
import { DocumentsGridSkeleton } from './DocumentsPageSkeleton';
import { DocumentCredentialsSection } from './DocumentCredentialsSection';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { BulkActionBar } from '@alga-psa/ui/components/BulkActionBar';
import { CollapseToggleButton } from '@alga-psa/ui/components/CollapseToggleButton';
import Drawer, { DrawerFooter, DrawerHeader } from '@alga-psa/ui/components/Drawer';
import { Input } from '@alga-psa/ui/components/Input';
import { TextEditor } from '@alga-psa/ui/editor';
import { CollaborativeEditor, type CollaborativeEditorHandle } from './CollaborativeEditor';
import FolderTreeView from './FolderTreeView';
import FolderManager from './FolderManager';
import DocumentListView from './DocumentListView';
import ShareLinkDialog from './ShareLinkDialog';
import ViewSwitcher from '@alga-psa/ui/components/ViewSwitcher';
import FolderSelectorModal from './FolderSelectorModal';
import { Plus, Link, FileText, Edit3, Download, Grid, List as ListIcon, X, FolderInput, Trash2, Printer } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { downloadDocument, getDocumentDownloadUrl } from '@alga-psa/documents/lib/documentUtils';
import { isAwaitingPreview } from '../lib/documentPreviewPending';
import toast from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useRegisterUnsavedChanges } from '@alga-psa/ui/context';
import { useFitToAvailableHeight } from '@alga-psa/ui/hooks/useFitToAvailableHeight';
import { useUserPreference } from '@alga-psa/user-composition/hooks';
import { getCurrentUser, searchUsersForMentions } from '@alga-psa/user-composition/actions';
import { getExperimentalFeatures } from '@alga-psa/tenancy/actions';
import {
  getDocument,
  getDocumentsByEntity,
  getDocumentsByFolder,
  moveDocumentsToFolder,
  createFolder,
  deleteDocument,
  removeDocumentAssociations,
  updateDocument,
  toggleDocumentVisibility,
  ensureEntityFolders
} from '../actions/documentActions';
import {
  getBlockContent,
  updateBlockContent,
  createBlockDocument
} from '../actions/documentBlockContentActions';
import { getProductImage, setProductImage, type ProductImageState } from '../actions/productImageActions';
import { syncCollabSnapshot } from '../actions/collaborativeEditingActions';
import { getDocumentPermissions, type DocumentPermissions } from '../actions/documentPermissionActions';
import { DocumentEditor, type DocumentEditorController } from './DocumentEditor';
import { DocumentViewer } from './DocumentViewer';

// Longest Save waits for the live document to reach the server.
const COLLAB_SAVE_SYNC_TIMEOUT_MS = 5_000;
// Stored as the document's name when the field is left blank, so it is not translated.
const UNTITLED_DOCUMENT_NAME = 'Untitled Document';

const DEFAULT_BLOCKS: PartialBlock[] = [{
  type: "paragraph",
  props: {
    textAlignment: "left",
    backgroundColor: "default",
    textColor: "default"
  },
  content: [{
    type: "text",
    text: "",
    styles: {}
  }]
}];

const DOCUMENT_VIEW_MODE_SETTING = 'documents_view_mode';
const DOCUMENT_GRID_PAGE_SIZE_SETTING = 'documents_grid_page_size';
const DOCUMENT_LIST_PAGE_SIZE_SETTING = 'documents_list_page_size';

type DocumentsNamespace = 'common' | 'features/documents';
type CollabConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

const isDocumentActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionPermissionError(value) || isActionMessageError(value);

const PREVIEW_POLL_BASE_MS = 2000;
const PREVIEW_POLL_MAX_MS = 10000;
const PREVIEW_POLL_MAX_ATTEMPTS = 8;

/** Shortest folder view worth showing; shorter windows scroll the page instead. */
const FOLDER_VIEW_MIN_HEIGHT = 400;

interface DocumentsProps {
  /** Open the standard document editor without showing the document manager. */
  documentToOpen?: IDocument;
  drawerOnly?: boolean;
  onDocumentClosed?: () => void;
  id?: string;
  documents: IDocument[];
  gridColumns?: 3 | 4;
  userId: string;
  searchTermFromParent?: string;
  entityId?: string;
  entityType?: 'ticket' | 'client' | 'contact' | 'asset' | 'project_task' | 'contract' | 'opportunity' | 'product';
  isLoading?: boolean;
  onDocumentCreated?: () => Promise<void>;
  isInDrawer?: boolean;
  uploadFormRef?: React.RefObject<HTMLDivElement | null>;
  filters?: DocumentFilters;
  namespace?: DocumentsNamespace;
  /** Override the default folder-fetching function (e.g. for client portal) */
  getFoldersFn?: () => Promise<string[]>;
  /** Skip folder chooser and upload directly into root scope. */
  forceUploadToRoot?: boolean;
  /** Allow share-link surfaces. */
  allowDocumentSharing?: boolean;
  /** Allow linking existing documents from broader document surfaces. */
  allowLinkExistingDocuments?: boolean;
  /** Allow creating rich-text/block documents from this surface. */
  allowBlockDocuments?: boolean;
  /** List and open documents only: no add, upload, link, delete or detach (for example an ended co-managed workspace). */
  readOnly?: boolean;
}

const Documents = ({
  documentToOpen,
  drawerOnly = false,
  onDocumentClosed,
  id = 'documents',
  documents: initialDocuments,
  gridColumns,
  userId,
  entityId,
  entityType,
  isLoading = false,
  onDocumentCreated,
  isInDrawer = false,
  uploadFormRef,
  searchTermFromParent = '',
  filters,
  namespace = 'common',
  getFoldersFn,
  forceUploadToRoot = false,
  allowDocumentSharing: allowDocumentSharingProp = true,
  allowLinkExistingDocuments = true,
  allowBlockDocuments = true,
  readOnly: readOnlyProp = false,
}: DocumentsProps): React.JSX.Element => {
  const { t } = useTranslation(namespace);
  const documentKeyPrefix = namespace === 'common' ? 'documents.' : '';
  const tDoc = (key: string, options?: Record<string, any> | string): string => {
    if (typeof options === 'string') {
      return t(`${documentKeyPrefix}${key}`, { defaultValue: options }) as string;
    }
    return t(`${documentKeyPrefix}${key}`, options) as string;
  };
  const router = useRouter();
  const searchParams = useSearchParams();
  const [documentsToDisplay, setDocumentsToDisplay] = useState<IDocument[]>(initialDocuments);
  const [currentPage, setCurrentPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totalDocuments, setTotalDocuments] = useState(0);

  const [showUpload, setShowUpload] = useState(false);
  const [showSelector, setShowSelector] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedDocument, setSelectedDocument] = useState<IDocument | null>(null);
  const [currentUserName, setCurrentUserName] = useState('');
  const [currentTenantId, setCurrentTenantId] = useState('');
  const [currentUserId, setCurrentUserId] = useState(userId);
  const [collabConnectionStatus, setCollabConnectionStatus] = useState<CollabConnectionStatus>('connecting');
  const [isFallbackMode, setIsFallbackMode] = useState(false);
  const collabStatusRef = useRef<CollabConnectionStatus>('connecting');
  const fallbackEditorRef = useRef<Editor | null>(null);
  const fallbackControllerRef = useRef<DocumentEditorController | null>(null);
  const collabEditorRef = useRef<CollaborativeEditorHandle | null>(null);
  const [fallbackContent, setFallbackContent] = useState<Record<string, any> | null>(null);
  const [fallbackHasUnsavedChanges, setFallbackHasUnsavedChanges] = useState(false);
  const preCreatedDocIdRef = useRef<string | null>(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isCreatingNew, setIsCreatingNew] = useState(false);
  const [newDocumentName, setNewDocumentName] = useState('');
  const [documentName, setDocumentName] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [isLoadingContent, setIsLoadingContent] = useState(false);
  // The stored body in whatever format it was saved; null when it could not be loaded.
  const [currentContent, setCurrentContent] = useState<unknown>(DEFAULT_BLOCKS);
  const [hasContentChanged, setHasContentChanged] = useState(false);
  const editorRef = useRef<BlockNoteEditor | null>(null);
  const [isEditModeInDrawer, setIsEditModeInDrawer] = useState(false);
  // What the server says about the open document; null until it has answered.
  const [documentPermissions, setDocumentPermissions] = useState<DocumentPermissions | null>(null);
  const [isStartingEdit, setIsStartingEdit] = useState(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [editedDocumentId, setEditedDocumentId] = useState<string | null>(null);
  const [refreshTimestamp, setRefreshTimestamp] = useState<number>(0);
  const [showUnsavedChangesDialog, setShowUnsavedChangesDialog] = useState(false);
  const [visibilityUpdatingIds, setVisibilityUpdatingIds] = useState<Set<string>>(new Set());
  const [isClientUserContext, setIsClientUserContext] = useState(false);
  const [aiAssistantEnabled, setAiAssistantEnabled] = useState(false);
  const [shareDialogDocument, setShareDialogDocument] = useState<IDocument | null>(null);

  // Product files are internal: no client visibility switch and no share links, whatever the caller passes.
  // Until the server says the viewer may change the product, its files are read-only.
  const isProduct = entityType === 'product';
  const [productImage, setProductImageState] = useState<ProductImageState | null>(null);
  const allowDocumentSharing = allowDocumentSharingProp && !isProduct;
  const readOnly = readOnlyProp || (isProduct && !productImage?.canUpdate);

  // Determine if we're in folder mode (no entity specified) early
  // This affects whether we need user preferences
  const inFolderMode = !entityId && !entityType;

  // The folder view ends where the page ends; the tree and the documents scroll inside it.
  const folderViewRef = useRef<HTMLDivElement>(null);
  const folderViewHeight = useFitToAvailableHeight(folderViewRef, {
    enabled: inFolderMode && !drawerOnly,
    minHeight: FOLDER_VIEW_MIN_HEIGHT,
  });

  // User preferences are only needed in folder mode (main Documents page)
  // In entity mode (contract/ticket documents), we use simple defaults
  const {
    value: folderViewMode,
    setValue: setFolderViewMode
  } = useUserPreference<'grid' | 'list'>(
    DOCUMENT_VIEW_MODE_SETTING,
    {
      defaultValue: 'grid',
      localStorageKey: DOCUMENT_VIEW_MODE_SETTING,
      debounceMs: 300,
      userId,
      skipServerFetch: !inFolderMode // Only fetch from server in folder mode
    }
  );

  const {
    value: folderGridPageSize,
    setValue: setFolderGridPageSize
  } = useUserPreference<number>(
    DOCUMENT_GRID_PAGE_SIZE_SETTING,
    {
      defaultValue: 9,
      localStorageKey: DOCUMENT_GRID_PAGE_SIZE_SETTING,
      debounceMs: 300,
      userId,
      skipServerFetch: !inFolderMode
    }
  );

  const {
    value: folderListPageSize,
    setValue: setFolderListPageSize
  } = useUserPreference<number>(
    DOCUMENT_LIST_PAGE_SIZE_SETTING,
    {
      defaultValue: 10,
      localStorageKey: DOCUMENT_LIST_PAGE_SIZE_SETTING,
      debounceMs: 300,
      userId,
      skipServerFetch: !inFolderMode
    }
  );

  // In folder mode, use preferences; in entity mode, use defaults
  const viewMode = inFolderMode ? folderViewMode : 'grid';
  const setViewMode = setFolderViewMode;
  const gridPageSize = inFolderMode ? folderGridPageSize : 9;
  const setGridPageSize = setFolderGridPageSize;
  const listPageSize = inFolderMode ? folderListPageSize : 10;
  const setListPageSize = setFolderListPageSize;

  // Current page size based on view mode
  const pageSize = viewMode === 'grid' ? gridPageSize : listPageSize;

  const [currentFolder, setCurrentFolder] = useState<string | null>(() => {
    // Initialize from URL on mount (only in folder mode)
    if (!entityId && !entityType) {
      const folderParam = searchParams?.get('folder') ?? null;
      return folderParam || null;
    }
    return null;
  });
  const [selectedDocumentsForMove, setSelectedDocumentsForMove] = useState<Set<string>>(new Set());
  // Answers that arrive after the drawer was closed or moved on to another document are ignored.
  const openDocumentRef = useRef<IDocument | null>(null);
  openDocumentRef.current = isDrawerOpen ? selectedDocument : null;
  const isEditingDocument = Boolean(!isCreatingNew && selectedDocument && isEditModeInDrawer);
  const isCollaborativeEdit = Boolean(isEditingDocument && !isFallbackMode);

  const handleCollabConnectionStatusChange = useCallback((status: CollabConnectionStatus) => {
    collabStatusRef.current = status;
    setCollabConnectionStatus(status);
  }, []);

  useEffect(() => {
    if (!isEditingDocument || !selectedDocument) {
      setIsFallbackMode(false);
      return;
    }

    setIsFallbackMode(false);
    setCollabConnectionStatus('connecting');
    collabStatusRef.current = 'connecting';

    const timeout = setTimeout(() => {
      // A synced editor stays through a drop: the typed text is in it. 'connected'
      // alone proves nothing, as a refusal is reported that way first.
      if (collabStatusRef.current !== 'connected' && collabEditorRef.current?.hasSynced() !== true) {
        setIsFallbackMode(true);
      }
    }, 3000);

    return () => {
      clearTimeout(timeout);
    };
  }, [isEditingDocument, selectedDocument?.document_id]);

  useEffect(() => {
    let mounted = true;

    const loadCurrentUser = async () => {
      try {
        const user = await getCurrentUser();
        if (!mounted || !user) return;
        const nameParts = [user.first_name, user.last_name].filter(Boolean);
        const displayName = nameParts.join(' ').trim() || user.email || tDoc('fallbackUserName', 'User');
        setCurrentUserName(displayName);
        setCurrentTenantId(user.tenant ?? '');
        setCurrentUserId(user.user_id);
        setIsClientUserContext(user.user_type === 'client');
      } catch (loadError) {
        console.error('[Documents] Failed to load current user for collab editor:', loadError);
      }
    };

    const loadAiFeatureFlag = async () => {
      try {
        const features = await getExperimentalFeatures();
        if (!mounted) return;
        setAiAssistantEnabled(features.aiAssistant ?? false);
      } catch {
        // Feature flag not available — leave disabled
      }
    };

    void loadCurrentUser();
    void loadAiFeatureFlag();

    return () => {
      mounted = false;
    };
  }, []);

  // In entity mode, ensure default folders are created on first visit
  useEffect(() => {
    if (entityId && entityType) {
      void ensureEntityFolders(entityId, entityType).then((result) => {
        if (isDocumentActionError(result)) {
          console.error('[Documents] Failed to ensure entity folders:', getErrorMessage(result));
        }
      });
    }
  }, [entityId, entityType]);

  // Sync currentFolder with URL changes (for breadcrumb/back-forward navigation)
  const prevSearchParamsRef = useRef(searchParams?.get('folder') ?? null);
  useEffect(() => {
    if (!entityId && !entityType) {
      const folderParam = searchParams?.get('folder') || null;
      // Only sync when the URL actually changed (avoids loop with handleFolderSelect)
      if (folderParam !== prevSearchParamsRef.current) {
        prevSearchParamsRef.current = folderParam;
        setCurrentFolder(folderParam);
      }
    }
  }, [searchParams, entityId, entityType]);

  // Reset to first page when view mode changes
  useEffect(() => {
    setCurrentPage(1);
  }, [viewMode]);
  const [showFolderManager, setShowFolderManager] = useState(false);
  const [folderTreeKey, setFolderTreeKey] = useState(0); // For forcing tree refresh
  const [isFoldersPaneCollapsed, setIsFoldersPaneCollapsed] = useState(false);
  const [isFiltersPaneCollapsed, setIsFiltersPaneCollapsed] = useState(false);

  // Folder selector for new in-app documents
  const [showDocumentFolderModal, setShowDocumentFolderModal] = useState(false);
  const [documentFolderPath, setDocumentFolderPath] = useState<string | null>(null);

  // Move document modal
  const [showMoveFolderModal, setShowMoveFolderModal] = useState(false);
  const [showBulkMoveFolderModal, setShowBulkMoveFolderModal] = useState(false);
  const [documentToMove, setDocumentToMove] = useState<IDocument | null>(null);

  // Preview modal for images/videos/PDFs
  const [showPreviewModal, setShowPreviewModal] = useState(false);
  const [previewDocument, setPreviewDocument] = useState<IDocument | null>(null);

  // Folder mode: fetch documents from server
  // Track all fetch dependencies to detect actual changes vs reference-only changes
  const prevFetchKeyRef = useRef<string>('');

  useEffect(() => {
    if (!inFolderMode) return;

    // Create a stable key from all dependencies that should trigger a fetch
    const currentFiltersString = JSON.stringify(filters || {});
    const fetchKey = `${currentPage}-${pageSize}-${currentFolder}-${currentFiltersString}`;

    // Skip if nothing actually changed (prevents fetch on reference-only filter changes)
    if (fetchKey === prevFetchKeyRef.current) {
      return;
    }
    prevFetchKeyRef.current = fetchKey;

    let cancelled = false;

    const fetchDocuments = async () => {
      try {
        const includeSubfolders = filters?.showAllDocuments || false;
        const folderToFetch = filters?.showAllDocuments ? null : currentFolder;

        const response = await getDocumentsByFolder(folderToFetch, includeSubfolders, currentPage, pageSize, filters);

        if (isDocumentActionError(response)) {
          if (!cancelled) {
            handleError(response, getErrorMessage(response));
            setDocumentsToDisplay([]);
            setTotalPages(1);
          }
          return;
        }

        if (!cancelled) {
          setDocumentsToDisplay(response.documents);
          setTotalDocuments(response.total);
          setTotalPages(Math.ceil(response.total / pageSize));
        }
      } catch (err) {
        if (!cancelled) {
          console.error('Error fetching documents by folder:', err);
          setError(tDoc('messages.fetchFailed', 'Failed to fetch documents.'));
          setDocumentsToDisplay([]);
          setTotalPages(1);
        }
      }
    };

    fetchDocuments();

    return () => {
      cancelled = true;
    };
  // Include filters in deps but use ref-based comparison to skip duplicate fetches
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPage, pageSize, inFolderMode, currentFolder, filters]);

  // Entity mode: sync the complete rows, including same-ID attachment metadata
  // after claim/edit, and apply search in the same effect.
  useEffect(() => {
    if (inFolderMode) return;

    let filtered = initialDocuments;

    if (searchTermFromParent) {
      filtered = filtered.filter(doc =>
        doc.document_name.toLowerCase().includes(searchTermFromParent.toLowerCase())
      );
    }

    setDocumentsToDisplay(filtered);
    setTotalDocuments(initialDocuments.length);
  }, [searchTermFromParent, inFolderMode, initialDocuments]);

  // Refresh documents - handles both folder mode and entity mode.
  // Returns false when the refresh failed so upload batch completion can
  // surface reload guidance instead of silently swallowing the failure.
  const refreshDocuments = useCallback(async (): Promise<boolean> => {
    if (inFolderMode) {
      // Folder mode: refetch from server
      try {
        const includeSubfolders = filters?.showAllDocuments || false;
        const folderToFetch = filters?.showAllDocuments ? null : currentFolder;
        const response = await getDocumentsByFolder(folderToFetch, includeSubfolders, currentPage, pageSize, filters);
        if (isDocumentActionError(response)) {
          handleError(response, getErrorMessage(response));
          return false;
        }
        setDocumentsToDisplay(response.documents);
        setTotalDocuments(response.total);
        setTotalPages(Math.ceil(response.total / pageSize));
        return true;
      } catch (err) {
        console.error('Error refreshing documents:', err);
        setError(tDoc('messages.fetchFailed', 'Failed to fetch documents.'));
        return false;
      }
    } else {
      // Entity mode: directly fetch updated documents
      if (entityId && entityType) {
        try {
          // A product shows all its files at once, like the list its screen passes in.
          const response = isProduct
            ? await getDocumentsByEntity(entityId, entityType, filters, 1, 1000)
            : await getDocumentsByEntity(entityId, entityType, filters, currentPage, pageSize);
          if (isDocumentActionError(response)) {
            handleError(response, getErrorMessage(response));
            return false;
          }
          setDocumentsToDisplay(response.documents);
          setTotalDocuments(response.totalCount);
          setTotalPages(response.totalPages);
        } catch (err) {
          console.error('Error refreshing entity documents:', err);
          setError(tDoc('messages.fetchFailed', 'Failed to fetch documents.'));
          return false;
        }
      }
      // Also notify parent in case it needs to update other state. Await it so
      // a rejected refresh propagates instead of becoming an unhandled promise.
      if (onDocumentCreated) {
        try {
          await onDocumentCreated();
        } catch (err) {
          console.error('Error notifying parent after document refresh:', err);
          setError(tDoc('messages.fetchFailed', 'Failed to fetch documents.'));
          return false;
        }
      }
      return true;
    }
  }, [inFolderMode, entityId, entityType, isProduct, filters, currentFolder, currentPage, pageSize, onDocumentCreated, tDoc]);

  // Previews are generated by a background job after upload, so a freshly uploaded image/PDF/video
  // arrives without thumbnail_file_id (the placeholder icon renders). Re-run the same
  // refreshDocuments used after upload, with backoff and a hard cap, until the thumbnail shows up.
  const pendingPreviewKey = documentsToDisplay
    .filter((doc) => isAwaitingPreview(doc))
    .map((doc) => doc.document_id)
    .join(',');
  const refreshDocumentsRef = useRef(refreshDocuments);
  refreshDocumentsRef.current = refreshDocuments;
  useEffect(() => {
    if (!pendingPreviewKey) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async (attempt: number) => {
      if (cancelled || attempt >= PREVIEW_POLL_MAX_ATTEMPTS) return;
      timer = setTimeout(async () => {
        const ok = await refreshDocumentsRef.current();
        if (ok && !cancelled) void poll(attempt + 1);
      }, Math.min(PREVIEW_POLL_BASE_MS * 2 ** attempt, PREVIEW_POLL_MAX_MS));
    };
    void poll(0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [pendingPreviewKey]);

  const loadProductImage = useCallback(async () => {
    if (!isProduct || !entityId) return;
    try {
      const result = await getProductImage(entityId);
      setProductImageState(isDocumentActionError(result) ? null : result);
    } catch (err) {
      console.error('Error loading the product image:', err);
      setProductImageState(null);
    }
  }, [isProduct, entityId]);
  // The default image changes when files come and go, and when a thumbnail is finished.
  const productFilesKey = isProduct
    ? documentsToDisplay.map((doc) => `${doc.document_id}:${doc.thumbnail_file_id ?? ''}`).join(',')
    : '';
  useEffect(() => {
    void loadProductImage();
  }, [loadProductImage, productFilesKey]);

  const handleUseAsProductImage = useCallback(async (document: IDocument) => {
    if (!entityId) return;
    try {
      const result = await setProductImage(entityId, document.document_id);
      if (isDocumentActionError(result)) {
        handleError(result, getErrorMessage(result));
        return;
      }
      await loadProductImage();
    } catch (err) {
      handleError(err, t(`${documentKeyPrefix}productImage.setFailed`, { defaultValue: 'Failed to set the product image' }) as string);
    }
  }, [entityId, loadProductImage, t, documentKeyPrefix]);

  // Only an image with a thumbnail can be the picture; HEIC never gets one.
  const productImageStateOf = (document: IDocument): ProductImageCardState | undefined => {
    if (!isProduct || !document.thumbnail_file_id || !document.mime_type?.startsWith('image/')) return undefined;
    if (productImage?.documentId !== document.document_id) return 'available';
    return productImage.isMarked ? 'chosen' : 'default';
  };

  // Shared post-save step for every drawer change (collab save, fallback save,
  // edit/rename, orphan delete on cancel). The change itself already succeeded,
  // so a failed refetch must never block closing the drawer.
  const finalizeDrawerSave = useCallback(async (): Promise<void> => {
    try {
      const refreshed = await refreshDocuments();
      if (!refreshed) {
        toast.error(tDoc('messages.fetchFailed', 'Failed to fetch documents.'));
      }
    } catch (err) {
      console.error('Error refreshing documents after drawer change:', err);
      toast.error(tDoc('messages.fetchFailed', 'Failed to fetch documents.'));
    }
    if (inFolderMode) {
      setFolderTreeKey(prev => prev + 1);
    }
  }, [refreshDocuments, inFolderMode, tDoc]);

  const handlePageChange = (newPage: number) => {
    setCurrentPage(newPage);
  };

  const handlePageSizeChange = (newPageSize: number) => {
    // Save to the appropriate preference based on current view mode
    if (viewMode === 'grid') {
      setGridPageSize(newPageSize);
    } else {
      setListPageSize(newPageSize);
    }
    setCurrentPage(1); // Reset to first page when page size changes
  };

  // Page size options for grid view (list view uses DataTable defaults)
  const gridPageSizeOptions = useMemo(
    () => [
      { value: '9', label: tDoc('pagination.perPage', { count: 9, defaultValue: '{{count}} per page' }) },
      { value: '18', label: tDoc('pagination.perPage', { count: 18, defaultValue: '{{count}} per page' }) },
      { value: '27', label: tDoc('pagination.perPage', { count: 27, defaultValue: '{{count}} per page' }) },
      { value: '36', label: tDoc('pagination.perPage', { count: 36, defaultValue: '{{count}} per page' }) }
    ],
    [t]
  );

  // Folder-specific handlers
  const handleFolderSelect = (folderPath: string | null) => {
    setCurrentFolder(folderPath);
    setCurrentPage(1); // Reset to first page when changing folders

    // Update URL to persist folder selection
    if (inFolderMode) {
      prevSearchParamsRef.current = folderPath;
      const params = new URLSearchParams(searchParams?.toString() ?? '');
      if (folderPath) {
        params.set('folder', folderPath);
      } else {
        params.delete('folder');
      }
      const newUrl = params.toString() ? `?${params.toString()}` : window.location.pathname;
      router.replace(newUrl);
    }
  };

  const handleFolderCreated = async (folderPath: string) => {
    try {
      // Create the folder in the database
      const result = await createFolder(folderPath);
      if (isDocumentActionError(result)) {
        const message = getErrorMessage(result);
        handleError(result, message);
        setError(message);
        return;
      }

      // Show success toast
      toast.success(
        tDoc('messages.folderCreated', {
          name: folderPath,
          defaultValue: `Folder "${folderPath}" created successfully`
        })
      );

      // Navigate to the new folder
      setCurrentFolder(folderPath);
      setShowFolderManager(false);

      // Refresh the folder tree to show the new folder immediately
      setFolderTreeKey(prev => prev + 1);
    } catch (error) {
      handleError(error, tDoc('messages.folderCreateFailed', 'Failed to create folder'));
      const errorMessage =
        error instanceof Error && error.message
          ? error.message
          : tDoc('messages.folderCreateFailed', 'Failed to create folder');
      setError(errorMessage);
    }
  };

  const handleMoveDocuments = async (targetFolder: string | null) => {
    if (selectedDocumentsForMove.size === 0) return;

    try {
      const result = await moveDocumentsToFolder(
        Array.from(selectedDocumentsForMove),
        targetFolder
      );
      if (isDocumentActionError(result)) {
        const message = getErrorMessage(result);
        handleError(result, message);
        setError(message);
        return;
      }

      const count = selectedDocumentsForMove.size;
      const folderName =
        targetFolder || tDoc('folders.root', 'Root');
      toast.success(
        tDoc('messages.moveDocumentsSuccess', {
          count,
          destination: folderName,
          defaultValue: `${count} document${count !== 1 ? 's' : ''} moved to ${folderName}`
        })
      );

      setSelectedDocumentsForMove(new Set());
      setShowBulkMoveFolderModal(false);
      await refreshDocuments();

      // Refresh folder tree to update counts
      setFolderTreeKey(prev => prev + 1);
    } catch (error) {
      handleError(error, tDoc('messages.moveDocumentsFailed', 'Failed to move documents'));
      const errorMessage =
        error instanceof Error && error.message
          ? error.message
          : tDoc('messages.moveDocumentsFailed', 'Failed to move documents');
      setError(errorMessage);
    }
  };

  const handleBulkDelete = async () => {
    const count = selectedDocumentsForMove.size;
    if (count === 0) return;
    if (
      !confirm(
        tDoc('prompts.confirmBulkDelete', {
          count,
          defaultValue: `Are you sure you want to delete ${count} document${count !== 1 ? 's' : ''}?`
        })
      )
    ) {
      return;
    }
    try {
      const deletePromises = Array.from(selectedDocumentsForMove).map(docId => {
        const doc = documentsToDisplay.find(d => d.document_id === docId);
        return doc ? deleteDocument(docId, userId) : Promise.resolve(null);
      });
      const results = await Promise.all(deletePromises);
      const failed = results.filter(
        (result) => result && 'success' in result && !result.success
      );
      if (failed.length > 0) {
        toast.error(tDoc('messages.bulkDeleteFailed', 'Failed to delete some documents'));
      } else {
        toast.success(
          tDoc('messages.bulkDeleteSuccess', {
            count,
            defaultValue: `${count} document${count !== 1 ? 's' : ''} deleted successfully`
          })
        );
      }
      setSelectedDocumentsForMove(new Set());
      await refreshDocuments();
      setFolderTreeKey(prev => prev + 1);
    } catch (error) {
      handleError(error, tDoc('messages.bulkDeleteFailed', 'Failed to delete some documents'));
    }
  };

  const handleCreateDocument = async () => {
    setDrawerError(null);
    if (inFolderMode && currentFolder) {
      // Folder mode: auto-save to current folder if browsing one
      setDocumentFolderPath(currentFolder);
      await handleDocumentFolderSelected(currentFolder);
    } else {
      // Show folder selector (both folder mode at root and entity mode)
      setShowDocumentFolderModal(true);
    }
  };

  const handleDocumentFolderSelected = async (folderPath: string | null) => {
    setDocumentFolderPath(folderPath);
    setShowDocumentFolderModal(false);

    const initialName = newDocumentName.trim() || UNTITLED_DOCUMENT_NAME;
    const emptyDoc = { type: 'doc', content: [{ type: 'paragraph' }] };

    try {
      setIsLoadingContent(true);
      const result = await createBlockDocument({
        document_name: initialName,
        user_id: currentUserId || userId,
        block_data: JSON.stringify(emptyDoc),
        entityId,
        entityType,
        folder_path: folderPath
      });

      if (isDocumentActionError(result)) {
        setDrawerError(getErrorMessage(result));
        return;
      }

      preCreatedDocIdRef.current = result.document_id;
      if (inFolderMode) {
        setFolderTreeKey(prev => prev + 1);
      }
      setIsCreatingNew(true);
      setNewDocumentName('');
      setDocumentName('');
      setSelectedDocument({
        document_id: result.document_id,
        document_name: initialName,
        type_id: null,
        user_id: currentUserId || userId,
        order_number: 0,
        created_by: currentUserId || userId,
        tenant: currentTenantId,
      } as IDocument);
      setIsEditModeInDrawer(true);
      setHasContentChanged(false);
      setIsDrawerOpen(true);
    } catch (error) {
      console.error('Error creating document:', error);
      setDrawerError(
        tDoc('messages.createFailed', 'Failed to create document')
      );
    } finally {
      setIsLoadingContent(false);
    }
  };

  const handleContentChange = (blocks: PartialBlock[]) => {
    setCurrentContent(blocks);
    setHasContentChanged(true);
  };

  // Track unsaved document changes for navigation protection
  const hasUnsavedDocumentChanges = useMemo(() => {
    if (!isDrawerOpen) return false;
    if (isCreatingNew) {
      return hasContentChanged || newDocumentName.trim() !== '';
    }
    if (isFallbackMode && selectedDocument) {
      return fallbackHasUnsavedChanges || documentName !== selectedDocument.document_name;
    }
    if (isEditModeInDrawer && selectedDocument) {
      return hasContentChanged || documentName !== selectedDocument.document_name;
    }
    return false;
  }, [
    isDrawerOpen,
    isCreatingNew,
    hasContentChanged,
    newDocumentName,
    isFallbackMode,
    fallbackHasUnsavedChanges,
    isEditModeInDrawer,
    selectedDocument,
    documentName,
  ]);

  // Register with UnsavedChangesContext for browser navigation protection
  useRegisterUnsavedChanges(`document-editor-${id}`, hasUnsavedDocumentChanges);

  // Execute the actual drawer close (after confirmation or when no unsaved changes)
  // Resets all editor state back to saved values, matching the pattern in ContractDetail
  const executeDrawerClose = useCallback(() => {
    // NOTE: Do NOT call syncCollabSnapshot here. The drawer close unmounts
    // CollaborativeEditor which disconnects from Hocuspocus. The server-side
    // snapshot would race with that disconnect and read an empty room,
    // overwriting saved content. Content is saved explicitly via the Save button.

    // Clean up pre-created documents that were never fully saved
    if (preCreatedDocIdRef.current) {
      const orphanedId = preCreatedDocIdRef.current;
      preCreatedDocIdRef.current = null;
      // Refetch only after the delete settles, otherwise the refetch can return the row being deleted
      void deleteDocument(orphanedId, userId)
        .catch((deleteError) => {
          console.error('[Documents] Failed to clean up pre-created document:', deleteError);
        })
        .then(() => finalizeDrawerSave());
    }

    setShowUnsavedChangesDialog(false);
    setIsDrawerOpen(false);
    setDrawerError(null);
    setHasContentChanged(false);
    setFallbackHasUnsavedChanges(false);
    setFallbackContent(null);
    setIsFallbackMode(false);
    // Reset form fields to their saved values
    if (isCreatingNew) {
      setNewDocumentName('');
      setCurrentContent(DEFAULT_BLOCKS);
      setIsCreatingNew(false);
    } else if (selectedDocument) {
      setDocumentName(selectedDocument.document_name);
      setIsEditModeInDrawer(false);
    }
    setSelectedDocument(null);
  }, [isCreatingNew, selectedDocument, userId, finalizeDrawerSave]);

  // Handle drawer close with unsaved changes check
  const handleDrawerClose = useCallback(() => {
    // Closing the live editor loses whatever has not reached the server and cannot now.
    const losesLiveEdits = collabStatusRef.current !== 'connected'
      && collabEditorRef.current?.hasUnsavedEdits() === true;
    if (hasUnsavedDocumentChanges || losesLiveEdits) {
      setShowUnsavedChangesDialog(true);
    } else {
      executeDrawerClose();
    }
  }, [hasUnsavedDocumentChanges, executeDrawerClose]);

  const handleDelete = useCallback(async (document: IDocument) => {
    // Note: Confirmation dialog is handled by DocumentStorageCard component
    const result = await deleteDocument(document.document_id, userId);

    if (!result.success) {
      const errorMessage =
        result.message || tDoc('messages.deleteFailed', 'Failed to delete document');
      toast.error(errorMessage);
      setError(errorMessage);
      return result;
    }

    setDocumentsToDisplay(prev => prev.filter(d => d.document_id !== document.document_id));
    if (inFolderMode) {
      setFolderTreeKey(prev => prev + 1);
    }
    toast.success(
      tDoc('messages.deleteSuccess', {
        name: document.document_name,
        defaultValue: `Document "${document.document_name}" deleted successfully`
      })
    );
    if (onDocumentCreated) {
      await onDocumentCreated();
    }

    return result;
  }, [userId, onDocumentCreated, inFolderMode]);

  const handleDisassociate = useCallback(async (document: IDocument) => {
    if (!entityId || !entityType) return;

    try {
      const result = await removeDocumentAssociations(entityId, entityType, [document.document_id]);
      if (isDocumentActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      setDocumentsToDisplay(prev => prev.filter(d => d.document_id !== document.document_id));
      if (inFolderMode) {
        setFolderTreeKey(prev => prev + 1);
      }
      if (onDocumentCreated) {
        await onDocumentCreated();
      }
    } catch (error) {
      console.error('Error disassociating document:', error);
      setError(
        tDoc('messages.removeAssociationFailed', 'Failed to remove document association')
      );
    }
  }, [entityId, entityType, onDocumentCreated, inFolderMode]);

  const handleMoveDocument = useCallback((document: IDocument) => {
    setDocumentToMove(document);
    setShowMoveFolderModal(true);
  }, []);

  const handleMoveFolderSelected = async (folderPath: string | null) => {
    if (!documentToMove) return;

    try {
      const result = await moveDocumentsToFolder([documentToMove.document_id], folderPath);
      if (isDocumentActionError(result)) {
        const message = getErrorMessage(result);
        handleError(result, message);
        setError(message);
        return;
      }

      toast.success(
        tDoc('messages.moveDocumentSuccess', {
          name: documentToMove.document_name,
          defaultValue: `Document "${documentToMove.document_name}" moved successfully`
        })
      );

      // Refresh the document list
      await refreshDocuments();

      // Refresh folder tree to update counts
      if (inFolderMode) {
        setFolderTreeKey(prev => prev + 1);
      }

      // Reset state
      setDocumentToMove(null);
      setShowMoveFolderModal(false);
    } catch (error) {
      handleError(error, tDoc('messages.moveDocumentFailed', 'Failed to move document'));
      const errorMessage =
        error instanceof Error && error.message
          ? error.message
          : tDoc('messages.moveDocumentFailed', 'Failed to move document');
      setError(errorMessage);
    }
  };

  // Every save ends in the reading view of what was stored; only Close dismisses the drawer.
  const showSavedDocument = async (saved: IDocument, savedName: string) => {
    preCreatedDocIdRef.current = null;
    // Trigger preview refresh for the edited document
    setEditedDocumentId(saved.document_id);
    setRefreshTimestamp(Date.now());
    // Refetch so renamed documents update their card title
    await finalizeDrawerSave();

    if (openDocumentRef.current?.document_id !== saved.document_id) return;
    setShowUnsavedChangesDialog(false);
    setDrawerError(null);
    setHasContentChanged(false);
    setFallbackHasUnsavedChanges(false);
    setFallbackContent(null);
    setIsFallbackMode(false);
    setIsCreatingNew(false);
    setIsEditModeInDrawer(false);
    setNewDocumentName('');
    setDocumentName(savedName);
    // A new object, so the stored text and the permissions are read again.
    setIsLoadingContent(true);
    setSelectedDocument({ ...saved, document_name: savedName });
  };

  const handleSaveChanges = async () => {
    try {
      if (!selectedDocument) return;

      setIsSaving(true);

      // Update content if changed
      if (hasContentChanged) {
        const contentResult = await updateBlockContent(selectedDocument.document_id, {
          block_data: JSON.stringify(currentContent),
          user_id: userId
        });
        if (isDocumentActionError(contentResult)) {
          setDrawerError(getErrorMessage(contentResult));
          return;
        }
      }

      // Update metadata only after a changed content payload was accepted.
      const updateResult = await updateDocument(selectedDocument.document_id, {
        document_name: documentName
      });
      if (isDocumentActionError(updateResult)) {
        setDrawerError(getErrorMessage(updateResult));
        return;
      }

      await showSavedDocument(selectedDocument, documentName);
    } catch (error) {
      console.error('Error saving document:', error);
      setDrawerError(
        tDoc('messages.saveFailed', 'Failed to save document')
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleSaveCollabSnapshot = async () => {
    try {
      if (!selectedDocument) return;
      setIsSaving(true);

      // Capture before any state reset below
      const wasCreatingNew = isCreatingNew;

      // For new documents or when the name changed, update the document name
      const finalName = wasCreatingNew
        ? (newDocumentName.trim() || UNTITLED_DOCUMENT_NAME)
        : documentName;

      setDrawerError(null);
      const handle = collabEditorRef.current;
      // A stored body that could not be loaded stays as it is; only the name is saved.
      const savesBody = handle?.loadedCleanly() !== false;
      const notSynced = () => setDrawerError(
        tDoc('messages.contentNotSyncedYet', 'Your latest changes are not saved yet. Try again once the connection is restored.')
      );

      if (savesBody) {
        if (!handle?.hasSynced()) {
          // An unsynced live document may be empty. A document created just now
          // is the exception: its stored body is empty too, and the editor holds
          // the only copy of what was typed.
          if (!wasCreatingNew) {
            notSynced();
            return;
          }
        } else if (handle.hasUnsavedEdits() && !(await handle.waitForSync(COLLAB_SAVE_SYNC_TIMEOUT_MS))) {
          notSynced();
          return;
        }
      }

      const isOffline = () => handle?.hasSynced() === true && collabStatusRef.current !== 'connected';
      // Typed while a request of this Save was in flight, with no way left to send it.
      const holdsUnsentText = () => savesBody && isOffline() && handle?.hasUnsavedEdits() === true;

      const result = await syncCollabSnapshot(selectedDocument.document_id);
      // Even a successful snapshot lacks what never reached the server.
      if (holdsUnsentText()) {
        notSynced();
        return;
      }
      // With no connection the editor's copy may be older than the stored one,
      // and it holds no edits of this user's, so only the name is saved.
      if (!result.success && savesBody && !isOffline()) {
        // Fallback: save content directly from the client-side editor
        const editorJson = collabEditorRef.current?.getJSON();
        if (editorJson) {
          const contentResult = await updateBlockContent(selectedDocument.document_id, {
            block_data: JSON.stringify(editorJson),
            user_id: userId
          });
          if (isDocumentActionError(contentResult)) {
            setDrawerError(getErrorMessage(contentResult));
            return;
          }
        } else {
          setDrawerError(result.message || tDoc('messages.saveFailed', 'Failed to save document'));
          return;
        }
      }

      // Commit metadata only after the content path succeeds. A redacted or
      // revoked writer must not leave a successful-looking partial save.
      if (finalName !== selectedDocument.document_name) {
        const updateResult = await updateDocument(selectedDocument.document_id, {
          document_name: finalName
        });
        if (isDocumentActionError(updateResult)) {
          setDrawerError(getErrorMessage(updateResult));
          return;
        }
      }

      // Showing the saved document unmounts the editor.
      if (holdsUnsentText()) {
        notSynced();
        return;
      }

      await showSavedDocument(selectedDocument, finalName);
    } catch (error) {
      console.error('Error saving document snapshot:', error);
      setDrawerError(
        tDoc('messages.saveFailed', 'Failed to save document')
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleSaveFallback = async () => {
    try {
      if (!selectedDocument) return;
      setIsSaving(true);

      // Capture before any state reset below
      const wasCreatingNew = isCreatingNew;

      const finalName = wasCreatingNew
        ? (newDocumentName.trim() || UNTITLED_DOCUMENT_NAME)
        : documentName;

      const content = fallbackEditorRef.current?.getJSON()
        || fallbackContent
        || { type: 'doc', content: [{ type: 'paragraph' }] };

      // A stored body that could not be loaded stays as it is; only the name is saved.
      if (fallbackControllerRef.current?.loadedCleanly() !== false) {
        const contentResult = await updateBlockContent(selectedDocument.document_id, {
          block_data: JSON.stringify(content),
          user_id: currentUserId || userId
        });
        if (isDocumentActionError(contentResult)) {
          setDrawerError(getErrorMessage(contentResult));
          return;
        }
      }

      if (finalName !== selectedDocument.document_name) {
        const updateResult = await updateDocument(selectedDocument.document_id, {
          document_name: finalName
        });
        if (isDocumentActionError(updateResult)) {
          setDrawerError(getErrorMessage(updateResult));
          return;
        }
      }

      await showSavedDocument(selectedDocument, finalName);
    } catch (error) {
      console.error('Error saving fallback document content:', error);
      setDrawerError(
        tDoc('messages.saveFailed', 'Failed to save document')
      );
    } finally {
      setIsSaving(false);
    }
  };

  // Load document content when selected
  useEffect(() => {
    if (!selectedDocument?.document_id) return;
    let cancelled = false;

    const loadContent = async () => {
      setIsLoadingContent(true);
      try {
        const content = await getBlockContent(selectedDocument.document_id);
        if (cancelled) return;
        if (isDocumentActionError(content)) {
          setDrawerError(getErrorMessage(content));
          setCurrentContent(null);
        } else {
          setCurrentContent(content?.block_data ?? DEFAULT_BLOCKS);
        }
      } catch (error) {
        if (cancelled) return;
        console.error('Error loading document content:', error);
        setDrawerError(
          tDoc('messages.loadContentFailed', 'Failed to load document content')
        );
        setCurrentContent(null);
      } finally {
        if (!cancelled) setIsLoadingContent(false);
      }
    };

    void loadContent();
    return () => {
      cancelled = true;
      setIsLoadingContent(false);
    };
  }, [selectedDocument]);

  // Ask the server whether this document may be edited. A new document is already being written.
  useEffect(() => {
    setDocumentPermissions(null);
    if (!selectedDocument?.document_id || isCreatingNew || readOnly) return;
    let cancelled = false;

    getDocumentPermissions(selectedDocument.document_id)
      .then((permissions) => {
        if (!cancelled) setDocumentPermissions(permissions);
      })
      .catch((permissionsError) => {
        console.error('[Documents] Failed to load document permissions:', permissionsError);
        if (!cancelled) setDocumentPermissions({ canEdit: false });
      });

    return () => {
      cancelled = true;
    };
  }, [selectedDocument, isCreatingNew, readOnly]);

  const canEditOpenDocument = !readOnly && documentPermissions?.canEdit === true;

  // Permissions may have changed while the document was being read, so ask again before the live editor connects.
  const handleStartEditing = async () => {
    const document = selectedDocument;
    if (!document) return;
    setDrawerError(null);
    setIsStartingEdit(true);
    try {
      const permissions = await getDocumentPermissions(document.document_id);
      if (openDocumentRef.current !== document) return;
      setDocumentPermissions(permissions);
      if (permissions.canEdit) {
        setIsEditModeInDrawer(true);
      } else {
        setDrawerError(permissions.message ?? null);
      }
    } catch (error) {
      handleError(error, tDoc('messages.openFailed', 'Failed to open document'));
    } finally {
      setIsStartingEdit(false);
    }
  };

  const gridColumnsClass = gridColumns === 4
    ? 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4'
    : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3';
  const showVisibilityControls = !isClientUserContext && !isProduct;

  // Use refs to store click handlers to avoid recreating them
  const clickHandlersRef = useRef<Map<string, () => void>>(new Map());
  const moveHandlersRef = useRef<Map<string, () => void>>(new Map());

  const handleDocumentClick = async (document: IDocument) => {
    // For in-app documents (no file_id), open in the drawer for reading
    if (!document.file_id) {
      setShowPreviewModal(false);
      setSelectedDocument(document);
      setDocumentName(document.document_name);
      setIsCreatingNew(false);
      setHasContentChanged(false);
      setDrawerError(null);
      setIsEditModeInDrawer(false);
      setIsDrawerOpen(true);
      return;
    }

    // For images, videos, and PDFs - show in preview modal
    if (document.mime_type?.startsWith('image/') ||
        document.mime_type?.startsWith('video/') ||
        document.mime_type === 'application/pdf') {
      setIsDrawerOpen(false);
      setPreviewDocument(document);
      setShowPreviewModal(true);
      return;
    }

    // For other files, trigger download
    const downloadUrl = getDocumentDownloadUrl(document.document_id);
    const filename = document.document_name || 'download';
    try {
      await downloadDocument(downloadUrl, filename, true);
    } catch (error) {
      handleError(error, tDoc('messages.downloadFailed', 'Failed to download document'));
    }
  };

  // The handlers outlive the rows they were made for, so they open the row as it is listed now.
  const documentsToDisplayRef = useRef(documentsToDisplay);
  documentsToDisplayRef.current = documentsToDisplay;
  const getOrCreateClickHandler = (document: IDocument) => {
    const key = document.document_id;
    if (!clickHandlersRef.current.has(key)) {
      clickHandlersRef.current.set(key, () => handleDocumentClick(
        documentsToDisplayRef.current.find((item) => item.document_id === key) ?? document
      ));
    }
    return clickHandlersRef.current.get(key)!;
  };

  // Auto-open a document when ?doc=<id> is present (e.g. from search results / notifications)
  const autoOpenedDocRef = useRef<string | null>(null);
  const handleDocumentClickRef = useRef(handleDocumentClick);
  useEffect(() => {
    handleDocumentClickRef.current = handleDocumentClick;
  });
  useEffect(() => {
    if (documentToOpen) void handleDocumentClickRef.current(documentToOpen);
  }, [documentToOpen]);
  const wasViewerOpen = useRef(false);
  const isViewerOpen = isDrawerOpen || showPreviewModal;
  useEffect(() => {
    if (wasViewerOpen.current && !isViewerOpen) onDocumentClosed?.();
    wasViewerOpen.current = isViewerOpen;
  }, [isViewerOpen, onDocumentClosed]);
  useEffect(() => {
    if (!inFolderMode) return;
    const docId = searchParams?.get('doc') ?? null;
    if (!docId || autoOpenedDocRef.current === docId) return;
    autoOpenedDocRef.current = docId;

    let cancelled = false;
    void (async () => {
      try {
        const result = await getDocument(docId);
        if (cancelled) return;
        if (!result) return;
        if (isDocumentActionError(result)) {
          handleError(result, getErrorMessage(result));
          return;
        }
        await handleDocumentClickRef.current(result as IDocument);
      } catch (err) {
        if (!cancelled) {
          handleError(err, tDoc('messages.openFailed', 'Failed to open document'));
        }
      } finally {
        if (!cancelled) {
          const params = new URLSearchParams(searchParams?.toString() ?? '');
          params.delete('doc');
          const query = params.toString();
          router.replace(query ? `?${query}` : window.location.pathname);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [searchParams, inFolderMode, router]);

  // Similarly for delete and disassociate handlers
  const deleteHandlersRef = useRef<Map<string, () => void>>(new Map());
  const disassociateHandlersRef = useRef<Map<string, () => void>>(new Map());

  const getOrCreateDeleteHandler = (document: IDocument) => {
    const key = document.document_id;
    if (!deleteHandlersRef.current.has(key)) {
      deleteHandlersRef.current.set(key, () => handleDelete(document));
    }
    return deleteHandlersRef.current.get(key)!;
  };

  const getOrCreateDisassociateHandler = (document: IDocument) => {
    if (!entityId || !entityType) return undefined;
    const key = document.document_id;
    if (!disassociateHandlersRef.current.has(key)) {
      disassociateHandlersRef.current.set(key, () => handleDisassociate(document));
    }
    return disassociateHandlersRef.current.get(key)!;
  };

  const getOrCreateMoveHandler = (document: IDocument) => {
    const key = document.document_id;
    if (!moveHandlersRef.current.has(key)) {
      moveHandlersRef.current.set(key, () => handleMoveDocument(document));
    }
    return moveHandlersRef.current.get(key)!;
  };

  const handleToggleDocumentVisibility = async (document: IDocument, nextValue: boolean) => {
    const previousValue = Boolean(document.is_client_visible);

    setVisibilityUpdatingIds((previous) => {
      const next = new Set(previous);
      next.add(document.document_id);
      return next;
    });

    setDocumentsToDisplay((previousDocuments) =>
      previousDocuments.map((item) =>
        item.document_id === document.document_id
          ? { ...item, is_client_visible: nextValue }
          : item
      )
    );

    try {
      const result = await toggleDocumentVisibility([document.document_id], nextValue);

      if (isDocumentActionError(result)) {
        handleError(result, getErrorMessage(result));
        setDocumentsToDisplay((previousDocuments) =>
          previousDocuments.map((item) =>
            item.document_id === document.document_id
              ? { ...item, is_client_visible: previousValue }
              : item
          )
        );
        return;
      }

      if (result === 0) {
        setDocumentsToDisplay((previousDocuments) =>
          previousDocuments.map((item) =>
            item.document_id === document.document_id
              ? { ...item, is_client_visible: previousValue }
              : item
          )
        );
        toast.error(tDoc('messages.visibilityToggleFailed', 'Failed to update visibility'));
      }
    } catch (error) {
      setDocumentsToDisplay((previousDocuments) =>
        previousDocuments.map((item) =>
          item.document_id === document.document_id
            ? { ...item, is_client_visible: previousValue }
            : item
        )
      );
      handleError(error, tDoc('messages.visibilityToggleFailed', 'Failed to update visibility'));
    } finally {
      setVisibilityUpdatingIds((previous) => {
        const next = new Set(previous);
        next.delete(document.document_id);
        return next;
      });
    }
  };

  const handleShareDocument = useCallback((doc: IDocument) => {
    setShareDialogDocument(doc);
  }, []);

  // Render document cards - let React handle the re-renders with memo
  const renderDocumentCards = () => {
    return documentsToDisplay.map((document) => {
      const isEditableContentDoc = (!document.file_id && (document.type_name === 'text/plain' || document.type_name === 'text/markdown' || !document.type_name));

      return (
        <div key={document.document_id} className="h-full">
          <DocumentStorageCard
            id={`${id}-document-${document.document_id}`}
            document={document}
            onDelete={readOnly ? undefined : getOrCreateDeleteHandler(document)}
            onDisassociate={getOrCreateDisassociateHandler(document)}
            onMove={getOrCreateMoveHandler(document)}
            showDisassociate={Boolean(entityId && entityType) && !readOnly}
            showMove={inFolderMode}
            showVisibilityControls={showVisibilityControls && !readOnly}
            onToggleVisibility={handleToggleDocumentVisibility}
            isVisibilityUpdating={visibilityUpdatingIds.has(document.document_id)}
            onShare={allowDocumentSharing && !readOnly ? handleShareDocument : undefined}
            productImage={productImageStateOf(document)}
            onUseAsProductImage={isProduct && !readOnly ? handleUseAsProductImage : undefined}
            forceRefresh={editedDocumentId === document.document_id ? refreshTimestamp : undefined}
            onClick={getOrCreateClickHandler(document)}
            isContentDocument={!document.file_id}
          />
        </div>
      );
    });
  };

  const getSaveHandler = () => {
    // New documents are always pre-created, so they take the same paths as edits.
    if (isFallbackMode) return handleSaveFallback;
    if (isCreatingNew || isCollaborativeEdit) return handleSaveCollabSnapshot;
    return handleSaveChanges;
  };

  const isSaveDisabled =
    isSaving
    || (isFallbackMode
      ? !fallbackHasUnsavedChanges && documentName === selectedDocument?.document_name
      : false)
    || (!isCollaborativeEdit
      && !isFallbackMode
      && !hasContentChanged
      && !isCreatingNew
      && documentName === selectedDocument?.document_name);

  const isReading = !isCreatingNew && !isEditModeInDrawer;

  const renderDrawerBody = () => (
    <div className="flex flex-col h-full">
      <DrawerHeader
        title={isCreatingNew ? tDoc('newDocument', 'Add document') : (isEditModeInDrawer ? tDoc('editDocument', 'Edit document') : tDoc('viewDocument', 'View document'))}
        actions={(
          <>
            {selectedDocument &&
              (selectedDocument.type_name === 'text/plain' ||
               selectedDocument.type_name === 'text/markdown' ||
               (!selectedDocument.type_name && !selectedDocument.file_id)
              ) && (
              <>
                <Button
                  id={`${id}-download-pdf-btn`}
                  onClick={async () => {
                    if (selectedDocument) {
                      const downloadUrl = `/api/documents/download/${selectedDocument.document_id}?format=pdf`;
                      const filename = `${selectedDocument.document_name || 'document'}.pdf`;
                      try {
                        await downloadDocument(downloadUrl, filename, true);
                      } catch (error) {
                        console.error('Download failed:', error);
                      }
                    }
                  }}
                  variant="outline"
                  size="sm"
                >
                  <Download className="w-4 h-4 mr-toolbar" />
                  PDF
                </Button>
                <Button
                  id={`${id}-download-md-btn`}
                  onClick={async () => {
                    if (selectedDocument) {
                      const downloadUrl = `/api/documents/download/${selectedDocument.document_id}?format=markdown`;
                      const filename = `${selectedDocument.document_name || 'document'}.md`;
                      try {
                        await downloadDocument(downloadUrl, filename, true);
                      } catch (error) {
                        console.error('Markdown download failed:', error);
                      }
                    }
                  }}
                  variant="outline"
                  size="sm"
                >
                  <FileText className="w-4 h-4 mr-toolbar" />
                  {tDoc('actions.markdown', 'Markdown')}
                </Button>
                <Button
                  id={`${id}-print-document-btn`}
                  onClick={async () => {
                    if (!selectedDocument) return;
                    try {
                      const res = await fetch(
                        `/api/documents/download/${selectedDocument.document_id}?format=pdf`,
                      );
                      if (!res.ok) throw new Error(`Print fetch failed: ${res.status}`);
                      const blob = await res.blob();
                      const blobUrl = URL.createObjectURL(blob);
                      const printWindow = window.open(blobUrl, '_blank');
                      if (printWindow) {
                        printWindow.addEventListener('load', () => {
                          printWindow.focus();
                          printWindow.print();
                        });
                      }
                      setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
                    } catch (error) {
                      console.error('Print failed:', error);
                    }
                  }}
                  variant="outline"
                  size="sm"
                >
                  <Printer className="w-4 h-4 mr-toolbar" />
                  {tDoc('actions.print', 'Print')}
                </Button>
              </>
            )}
            {isReading && selectedDocument && canEditOpenDocument && (
              <Button
                id={`${id}-edit-document-btn`}
                onClick={handleStartEditing}
                disabled={isStartingEdit}
                variant="outline"
                size="sm"
              >
                <Edit3 className="w-4 h-4 mr-toolbar" />
                {tDoc('actions.edit', 'Edit')}
              </Button>
            )}
          </>
        )}
      />

      <div className="flex-1 min-h-0 flex flex-col">
        {drawerError && (
          <Alert variant="destructive" className="mb-block">
            <AlertDescription>{drawerError}</AlertDescription>
          </Alert>
        )}
        {isReading ? (
          <h3 id={`${id}-document-title`} className="mb-block text-lg font-semibold break-words">
            {documentName || tDoc('untitledDocument', 'Untitled document')}
          </h3>
        ) : (
          <div className="mb-block relative p-0.5">
            <Input
              id={`${id}-document-name`}
              type="text"
              placeholder={tDoc('untitledDocument', 'Untitled document')}
              value={isCreatingNew ? newDocumentName : documentName}
              onChange={(e) => {
                if (isCreatingNew) {
                  setNewDocumentName(e.target.value);
                  setDocumentName(e.target.value);
                  setDrawerError(null);
                } else {
                  setDocumentName(e.target.value);
                }
              }}
            />
          </div>
        )}

        {selectedDocument && !isCreatingNew && (
          <DocumentCredentialsSection documentId={selectedDocument.document_id} />
        )}

        <div className="flex-1 overflow-y-auto p-2">
          <div className="h-full w-full">
            {isFallbackMode && (
              <div className="mb-2 rounded border border-amber-200 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/30 px-3 py-2 text-sm text-amber-700 dark:text-amber-300">
                {tDoc('offlineManualSave', 'Offline — manual save mode')}
              </div>
            )}
            {isLoadingContent ? (
              <div className="flex justify-center items-center h-full">
                <Spinner size="sm" />
              </div>
            ) : isCreatingNew && !selectedDocument ? (
              <TextEditor
                key="editor-new"
                id={`${id}-editor`}
                initialContent={currentContent as PartialBlock[]}
                onContentChange={handleContentChange}
                editorRef={editorRef}
                searchMentions={searchUsersForMentions}
              />
            ) : selectedDocument && (isEditModeInDrawer || isCreatingNew) ? (
              isFallbackMode ? (
                <DocumentEditor
                  documentId={selectedDocument.document_id}
                  userId={currentUserId || userId}
                  editorRef={fallbackEditorRef}
                  controllerRef={fallbackControllerRef}
                  onContentChange={setFallbackContent}
                  onUnsavedChangesChange={setFallbackHasUnsavedChanges}
                  hideSaveButton={true}
                />
              ) : (
                <CollaborativeEditor
                  documentId={selectedDocument.document_id}
                  tenantId={selectedDocument.tenant ?? currentTenantId}
                  userId={currentUserId || userId}
                  userName={currentUserName || userId}
                  editorRef={collabEditorRef}
                  searchMentions={searchUsersForMentions}
                  aiAssistantEnabled={aiAssistantEnabled}
                  onConnectionStatusChange={handleCollabConnectionStatusChange}
                />
              )
            ) : selectedDocument ? (
              currentContent !== null && <DocumentViewer content={currentContent} />
            ) : (
              <div className="flex justify-center items-center h-full text-gray-500">
                {tDoc('selectOrCreate', 'Select a document or create a new one.')}
              </div>
            )}
          </div>
        </div>

        <DrawerFooter>
          {isReading ? (
            <Button id={`${id}-close-btn`} onClick={handleDrawerClose} variant="outline">
              {tDoc('actions.close', 'Close')}
            </Button>
          ) : (
            <FormActions
              id={id}
              cancelId={`${id}-cancel-btn`}
              saveId={`${id}-save-btn`}
              mode={isCreatingNew ? 'create' : 'edit'}
              isSaving={isSaving}
              saveDisabled={isSaveDisabled}
              onCancel={handleDrawerClose}
              onSave={getSaveHandler()}
            />
          )}
        </DrawerFooter>
      </div>
    </div>
  );

  const previewModal = (
    showPreviewModal && previewDocument && previewDocument.file_id && (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-75" onClick={() => setShowPreviewModal(false)}>
        <div className="relative max-w-7xl max-h-[90vh] w-full mx-4" onClick={(e) => e.stopPropagation()}>
          <button
            id={`${id}-preview-close`}
            aria-label={tDoc('actions.closePreview', 'Close preview')}
            className="absolute top-4 right-4 text-white hover:text-gray-300 z-10"
            onClick={() => setShowPreviewModal(false)}
          >
            <X className="w-8 h-8" />
          </button>
          {previewDocument.mime_type?.startsWith('image/') && (
            <img
              src={previewDocument.preview_file_id ? `/api/documents/${previewDocument.document_id}/preview` : `/api/documents/view/${previewDocument.document_id}`}
              alt={previewDocument.document_name}
              className="max-w-full max-h-[90vh] object-contain mx-auto"
            />
          )}
          {previewDocument.mime_type?.startsWith('video/') && (
            <video
              src={`/api/documents/view/${previewDocument.document_id}`}
              controls
              className="max-w-full max-h-[90vh] mx-auto"
            />
          )}
          {previewDocument.mime_type === 'application/pdf' && (
            <iframe
              src={`/api/documents/view/${previewDocument.document_id}`}
              className="w-full h-[90vh] bg-white"
              title={previewDocument.document_name}
            />
          )}
          <div className="mt-2 text-center text-white">
            <p className="text-lg font-medium">{previewDocument.document_name}</p>
          </div>
        </div>
      </div>
    )
  );

  if (drawerOnly) {
    return (
      <>
        {previewModal}
        <Drawer
          id={`${id}-document-drawer`}
          isOpen={isDrawerOpen}
          onClose={handleDrawerClose}
          isInDrawer={isInDrawer}
          hideCloseButton={isInDrawer}
          closeButtonId={`${id}-close-drawer-btn`}
          drawerVariant="document"
        >
          {renderDrawerBody()}
          {/* Inside the drawer: the page around it may be a dialog, which would keep this one behind the drawer. */}
          <ConfirmationDialog
            id={`${id}-unsaved-changes-dialog`}
            isOpen={showUnsavedChangesDialog}
            onClose={() => setShowUnsavedChangesDialog(false)}
            onConfirm={executeDrawerClose}
            title={tDoc('unsavedChanges.title', 'Unsaved changes')}
            message={tDoc('unsavedChanges.message', 'Are you sure you want to cancel? Any unsaved changes will be lost.')}
            confirmLabel={tDoc('unsavedChanges.confirm', 'Discard changes')}
            cancelLabel={tDoc('unsavedChanges.cancel', 'Continue editing')}
          />
        </Drawer>
      </>
    );
  }

  // Folder mode: show folder tree sidebar and new layout
  if (inFolderMode) {
    return (
      <ReflectionContainer id={id} label={tDoc('title', 'Documents')}>
        <div
          ref={folderViewRef}
          className="flex flex-col"
          style={folderViewHeight === null ? undefined : { height: folderViewHeight }}
        >
          {/* Header with Actions */}
          <div className="border-b border-gray-200 dark:border-[rgb(var(--color-border-200))] p-tile flex items-center justify-between gap-field">
            <div className="flex flex-wrap items-center gap-toolbar">

              {/* New Document Button */}
              {allowBlockDocuments && (
              <CreateButton
                id={`${id}-new-document-btn`}
                onClick={handleCreateDocument}
                label={tDoc('newDocument', 'Add document')}
              />
              )}

              {/* Upload Button */}
              <Button
                id={`${id}-upload-btn`}
                variant="default"
                onClick={() => setShowUpload(true)}
              >
                <Plus className="w-4 h-4 mr-toolbar" />
                {tDoc('actions.upload', 'Upload')}
              </Button>

              {/* Create Folder Button */}
              <CreateButton
                id={`${id}-new-folder-btn`}
                variant="outline"
                onClick={() => setShowFolderManager(true)}
                label={tDoc('folderSelector.newFolderButton', 'New folder')}
              />
            </div>

            {/* View Mode Switcher */}
            <ViewSwitcher
              currentView={viewMode}
              onChange={(view: string) => setViewMode(view as 'grid' | 'list')}
              options={[
                { value: 'grid', label: tDoc('viewMode.grid', 'Grid'), icon: Grid },
                { value: 'list', label: tDoc('viewMode.list', 'List'), icon: ListIcon },
              ]}
            />
          </div>

          {/* Content with sidebars */}
          <div className="flex flex-1 overflow-hidden">
            {/* Collapsed Folders Button */}
            {isFoldersPaneCollapsed && (
              <div className="flex-shrink-0 border-r border-gray-200 dark:border-[rgb(var(--color-border-200))] flex items-start p-2">
                <CollapseToggleButton
                  id="documents-show-folders-button"
                  isCollapsed={true}
                  collapsedLabel={tDoc('folders.show', 'Show folders')}
                  expandedLabel={tDoc('folders.collapse', 'Collapse folders')}
                  expandDirection="right"
                  onClick={() => setIsFoldersPaneCollapsed(false)}
                />
              </div>
            )}

            {/* Folder Navigation Sidebar */}
            {!isFoldersPaneCollapsed && (
              <div className="w-64 flex-shrink-0 border-r border-gray-200 dark:border-[rgb(var(--color-border-200))]">
                <FolderTreeView
                  key={folderTreeKey}
                  selectedFolder={currentFolder}
                  onFolderSelect={handleFolderSelect}
                  entityId={entityId}
                  entityType={entityType}
                  filters={filters}
                  showVisibilityIndicators={showVisibilityControls}
                  onFolderDeleted={() => {
                    refreshDocuments();
                  }}
                  isCollapsed={isFoldersPaneCollapsed}
                  onToggleCollapse={() => setIsFoldersPaneCollapsed(!isFoldersPaneCollapsed)}
                />
              </div>
            )}

            {/* Main Content Area */}
            <div className="flex-1 flex flex-col overflow-hidden">

            {showUpload && (
              <div ref={uploadFormRef} className="mx-card-x mt-card-y p-tile border border-gray-200 dark:border-[rgb(var(--color-border-200))] rounded-md bg-white dark:bg-[rgb(var(--color-card))]">
                <DocumentUpload
                  id={`${id}-upload`}
                  userId={userId}
                  entityId={entityId}
                  entityType={entityType}
                  folderPath={currentFolder}
                  onUploadComplete={() => {}}
                  onAllUploadsComplete={async (summary) => {
                    if (summary.succeeded > 0) {
                      const refreshed = await refreshDocuments();
                      if (!refreshed) {
                        // Let the uploader surface reload guidance and stay
                        // open rather than closing over a stale list.
                        throw new Error('Document list refresh failed after upload');
                      }
                      setFolderTreeKey(prev => prev + 1);
                    }
                    if (summary.failed === 0) {
                      setShowUpload(false);
                    }
                  }}
                  onCancel={() => setShowUpload(false)}
                  getFoldersFn={getFoldersFn}
                />
              </div>
            )}

            {/* Document Display */}
            <div className="flex-1 overflow-y-auto p-card">
              {isLoading ? (
                <DocumentsGridSkeleton gridColumns={3} />
              ) : error ? (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              ) : (
                <>
                  {viewMode === 'list' && (
                    <BulkActionBar
                      idPrefix="documents-bulk-action-bar"
                      count={selectedDocumentsForMove.size}
                      selectedLabel={tDoc('bulkActions.selected', {
                        count: selectedDocumentsForMove.size,
                        defaultValue: `${selectedDocumentsForMove.size} document${selectedDocumentsForMove.size !== 1 ? 's' : ''} selected`
                      })}
                      actions={[
                        ...(!entityId && !entityType
                          ? [{
                              id: 'move',
                              label: tDoc('bulkActions.moveToFolder', 'Move to folder'),
                              icon: <FolderInput className="w-4 h-4" />,
                              onClick: () => setShowBulkMoveFolderModal(true),
                            }]
                          : []),
                        {
                          id: 'delete',
                          label: tDoc('bulkActions.deleteSelected', 'Delete selected'),
                          icon: <Trash2 className="w-4 h-4" />,
                          onClick: () => { void handleBulkDelete(); },
                          destructive: true,
                        },
                      ]}
                      onClear={() => setSelectedDocumentsForMove(new Set())}
                      clearLabel={tDoc('bulkActions.clearSelection', 'Clear selection')}
                    />
                  )}

                  {viewMode === 'list' ? (
                    <DocumentListView
                      documents={documentsToDisplay}
                      selectedDocuments={selectedDocumentsForMove}
                      onSelectionChange={setSelectedDocumentsForMove}
                      onDelete={(doc) => handleDelete(doc)}
                      onClick={(doc) => handleDocumentClick(doc)}
                      showVisibilityControls={showVisibilityControls}
                      onToggleVisibility={handleToggleDocumentVisibility}
                      visibilityUpdatingIds={visibilityUpdatingIds}
                      showShareControls={true}
                      onShare={allowDocumentSharing ? handleShareDocument : undefined}
                    />
                  ) : (
                    documentsToDisplay.length > 0 ? (
                      <div className={`grid ${gridColumnsClass} gap-block`}>
                        {renderDocumentCards()}
                      </div>
                    ) : (
                      <div className="text-center p-empty text-gray-500 bg-gray-50 rounded-md">
                        {tDoc('empty.folder', 'No documents found in this folder')}
                      </div>
                    )
                  )}
                </>
              )}
            </div>

            {/* Pagination */}
            {documentsToDisplay.length > 0 && totalPages > 1 && (
              <div className="border-t border-gray-200 dark:border-[rgb(var(--color-border-200))] p-tile">
                <DocumentsPagination
                  id={`${id}-pagination`}
                  currentPage={currentPage}
                  totalItems={totalDocuments}
                  itemsPerPage={pageSize}
                  onPageChange={handlePageChange}
                  onItemsPerPageChange={handlePageSizeChange}
                  itemsPerPageOptions={viewMode === 'grid' ? gridPageSizeOptions : undefined}
                />
              </div>
            )}
          </div>

          {/* Folder Manager Dialog */}
          <FolderManager
            open={showFolderManager}
            onClose={() => setShowFolderManager(false)}
            currentFolder={currentFolder}
            onFolderCreated={handleFolderCreated}
          />

          {/* Folder Selector Modal for New Documents */}
          <FolderSelectorModal
            isOpen={showDocumentFolderModal}
            onClose={() => setShowDocumentFolderModal(false)}
            onSelectFolder={handleDocumentFolderSelected}
            title={tDoc('folderSelector.newDocumentTitle', 'Select folder for new document')}
            description={tDoc('folderSelector.newDocumentDescription', 'Choose where to save this new document')}
            namespace={namespace}
            entityId={entityId}
            entityType={entityType}
            getFoldersFn={getFoldersFn}
          />

          {/* Folder Selector Modal for Moving Documents */}
          <FolderSelectorModal
            isOpen={showMoveFolderModal}
            onClose={() => {
              setShowMoveFolderModal(false);
              setDocumentToMove(null);
            }}
            onSelectFolder={handleMoveFolderSelected}
            title={tDoc('folderSelector.moveTitle', 'Move document')}
            description={
              documentToMove
                ? tDoc('folderSelector.moveDescriptionWithName', {
                    name: documentToMove.document_name,
                    defaultValue: `Select destination folder for "${documentToMove.document_name}"`
                  })
                : tDoc('folderSelector.moveDescription', 'Select destination folder')
            }
            namespace={namespace}
            entityId={entityId}
            entityType={entityType}
            getFoldersFn={getFoldersFn}
          />

          {/* Folder Selector Modal for Bulk Moving Documents */}
          <FolderSelectorModal
            isOpen={showBulkMoveFolderModal}
            onClose={() => {
              setShowBulkMoveFolderModal(false);
            }}
            onSelectFolder={handleMoveDocuments}
            title={tDoc('folderSelector.bulkMoveTitle', 'Move selected documents')}
            description={tDoc('folderSelector.bulkMoveDescription', {
              count: selectedDocumentsForMove.size,
              defaultValue: `Select destination folder for ${selectedDocumentsForMove.size} document${selectedDocumentsForMove.size !== 1 ? 's' : ''}`
            })}
            namespace={namespace}
            entityId={entityId}
            entityType={entityType}
            getFoldersFn={getFoldersFn}
          />

          {previewModal}
        </div>

        {/* Document Drawer (keep existing drawer functionality) */}
        <div className="document-drawer">
          <Drawer
            id={`${id}-document-drawer`}
            isOpen={isDrawerOpen}
            onClose={handleDrawerClose}
            isInDrawer={isInDrawer}
            hideCloseButton={isInDrawer}
            closeButtonId={`${id}-close-drawer-btn`}
            drawerVariant="document"
          >
          {renderDrawerBody()}
          </Drawer>
        </div>

        {/* Unsaved Changes Confirmation Dialog */}
        <ConfirmationDialog
          id={`${id}-unsaved-changes-dialog`}
          isOpen={showUnsavedChangesDialog}
          onClose={() => setShowUnsavedChangesDialog(false)}
          onConfirm={executeDrawerClose}
          title={tDoc('unsavedChanges.title', 'Unsaved changes')}
          message={tDoc('unsavedChanges.message', 'Are you sure you want to cancel? Any unsaved changes will be lost.')}
          confirmLabel={tDoc('unsavedChanges.confirm', 'Discard changes')}
          cancelLabel={tDoc('unsavedChanges.cancel', 'Continue editing')}
        />

        {allowDocumentSharing && shareDialogDocument && (
          <ShareLinkDialog
            isOpen={true}
            onClose={() => setShareDialogDocument(null)}
            documentId={shareDialogDocument.document_id}
            documentName={shareDialogDocument.document_name}
          />
        )}
        </div>
      </ReflectionContainer>
    );
  }

  // Entity mode: existing layout
  return (
    <ReflectionContainer id={id} label={tDoc('title', 'Documents')}>
      <div className="w-full space-y-field">
        {!isDrawerOpen && drawerError && (
          <Alert variant="destructive" className="mb-block">
            <AlertDescription>{drawerError}</AlertDescription>
          </Alert>
        )}
        {!readOnly && <div className="flex justify-between items-center mb-field">
          <div className="flex flex-wrap gap-toolbar">
            {allowBlockDocuments && (
            <CreateButton
              id={`${id}-new-document-btn`}
              onClick={handleCreateDocument}
              label={tDoc('newDocument', 'Add document')}
            />
            )}
            <Button
              id={`${id}-upload-btn`}
              onClick={() => {
                setShowUpload(true);
                // Add a small delay to ensure the element is rendered before scrolling
                setTimeout(() => {
                  uploadFormRef?.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                }, 0);
              }}
              variant="default"
            >
              <Plus className="w-4 h-4 mr-toolbar" />
              {tDoc('uploadFile', 'Upload file')}
            </Button>
            {entityId && entityType && allowLinkExistingDocuments && (
              <Button
                id={`${id}-link-documents-btn`}
                onClick={() => setShowSelector(true)}
                variant="default"
                data-testid="link-documents-button"
              >
                <Link className="w-4 h-4 mr-toolbar" />
                {tDoc('linkDocuments', 'Link existing')}
              </Button>
            )}
          </div>
        </div>}

        <div className="space-y-block">
            {showUpload && (
              <div ref={uploadFormRef} className="p-tile border border-gray-200 dark:border-[rgb(var(--color-border-200))] rounded-md bg-white dark:bg-[rgb(var(--color-card))]">
                <DocumentUpload
                  id={`${id}-upload`}
                  userId={userId}
                  entityId={entityId}
                  entityType={entityType}
                  folderPath={forceUploadToRoot ? null : undefined}
                  onUploadComplete={() => {}}
                  onAllUploadsComplete={async (summary) => {
                    if (summary.succeeded > 0) {
                      // Refresh the documents list (triggers router.refresh() in entity mode)
                      const refreshed = await refreshDocuments();
                      if (!refreshed) {
                        // Let the uploader surface reload guidance and stay
                        // open rather than closing over a stale list.
                        throw new Error('Document list refresh failed after upload');
                      }
                      if (inFolderMode) {
                        setFolderTreeKey(prev => prev + 1);
                      }
                    }
                    if (summary.failed === 0) {
                      setShowUpload(false);
                    }
                  }}
                  onCancel={() => setShowUpload(false)}
                  getFoldersFn={getFoldersFn}
                />
              </div>
            )}

            {error && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}

            {isLoading ? (
              <DocumentsGridSkeleton gridColumns={gridColumns} />
            ) : documentsToDisplay.length > 0 ? (
              <div className={`grid ${gridColumnsClass} gap-block`}>
                {renderDocumentCards()}
              </div>
            ) : (
              <div className="text-center p-empty text-gray-500 bg-gray-50 rounded-md">
                {tDoc('empty.default', 'No documents found')}
              </div>
            )}

            {documentsToDisplay.length > 0 && totalPages > 1 && (
              <div className="mt-block">
                <DocumentsPagination
                  id={`${id}-pagination`}
                  currentPage={currentPage}
                  totalItems={totalDocuments}
                  itemsPerPage={pageSize}
                  onPageChange={handlePageChange}
                  onItemsPerPageChange={handlePageSizeChange}
                  itemsPerPageOptions={viewMode === 'grid' ? gridPageSizeOptions : undefined}
                />
              </div>
            )}
        </div>

        {allowLinkExistingDocuments && showSelector && entityId && entityType ? (
          <DocumentSelector
            id={`${id}-selector`}
            entityId={entityId}
            entityType={entityType}
            onDocumentsSelected={async () => {
              setShowSelector(false);
              // Refresh the documents list (triggers router.refresh() in entity mode)
              await refreshDocuments();
            }}
            isOpen={showSelector}
            onClose={() => setShowSelector(false)}
          />
        ) : null}

        {previewModal}

        <div className="document-drawer">
          <Drawer
            id={`${id}-document-drawer`}
            isOpen={isDrawerOpen}
            onClose={handleDrawerClose}
            isInDrawer={isInDrawer}
            hideCloseButton={isInDrawer}
            closeButtonId={`${id}-close-drawer-btn`}
            drawerVariant="document"
          >
          {renderDrawerBody()}
          </Drawer>
        </div>

        {/* Folder Selector Modal for New Documents (entity mode) */}
        <FolderSelectorModal
          isOpen={showDocumentFolderModal}
          onClose={() => setShowDocumentFolderModal(false)}
          onSelectFolder={handleDocumentFolderSelected}
          title={tDoc('folderSelector.newDocumentTitle', 'Select folder for new document')}
          description={tDoc('folderSelector.newDocumentDescription', 'Choose where to save this new document')}
          namespace={namespace}
          entityId={entityId}
          entityType={entityType}
          getFoldersFn={getFoldersFn}
        />

        {/* Unsaved Changes Confirmation Dialog */}
        <ConfirmationDialog
          id={`${id}-unsaved-changes-dialog`}
          isOpen={showUnsavedChangesDialog}
          onClose={() => setShowUnsavedChangesDialog(false)}
          onConfirm={executeDrawerClose}
          title={tDoc('unsavedChanges.title', 'Unsaved changes')}
          message={tDoc('unsavedChanges.message', 'Are you sure you want to cancel? Any unsaved changes will be lost.')}
          confirmLabel={tDoc('unsavedChanges.confirm', 'Discard changes')}
          cancelLabel={tDoc('unsavedChanges.cancel', 'Continue editing')}
        />
      </div>

      {allowDocumentSharing && shareDialogDocument && (
        <ShareLinkDialog
          isOpen={true}
          onClose={() => setShareDialogDocument(null)}
          documentId={shareDialogDocument.document_id}
          documentName={shareDialogDocument.document_name}
        />
      )}
    </ReflectionContainer>
  );
};

export default Documents;
