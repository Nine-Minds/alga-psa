// @ts-nocheck
// TODO: Response type issues with PaginatedDocumentsResponse
'use client';

import { FormField } from '@alga-psa/ui/components/FormField';
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { useState, useEffect } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { X, Check, FileText, FileImage, Video, File } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import Spinner from '@alga-psa/ui/components/Spinner';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import DocumentStorageCard from './DocumentStorageCard';
import type { IDocument } from '@alga-psa/types';
import { getAllDocuments, createDocumentAssociations, getDocumentsByFolder } from '../actions/documentActions';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import Pagination from '@alga-psa/ui/components/Pagination';
import FolderTreeView from './FolderTreeView';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
    getErrorMessage,
    handleError,
    isActionMessageError,
    isActionPermissionError,
    type ActionMessageError,
    type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

const isDocumentActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
    isActionPermissionError(value) || isActionMessageError(value);

interface DocumentSelectorProps {
    id: string;
    entityId?: string;  // Optional - when not provided, documents are returned without creating associations
    entityType?: 'ticket' | 'client' | 'contact' | 'asset' | 'project_task' | 'contract' | 'opportunity' | 'product';
    onDocumentSelected?: (document: IDocument) => Promise<void>;
    onDocumentsSelected?: (documents?: IDocument[]) => Promise<void>;  // Now optionally receives selected documents
    singleSelect?: boolean;
    isOpen: boolean;
    onClose: () => void;
    typeFilter?: string; // Optional filter: 'image', 'application/pdf', 'text', etc.
    title?: string; // Optional custom title
    description?: string; // Optional description text
    excludeDocumentIds?: string[];  // Documents to exclude from selection (e.g., already pending)
}

export default function DocumentSelector({
    id,
    entityId,
    entityType,
    onDocumentSelected,
    onDocumentsSelected,
    singleSelect = false,
    isOpen,
    onClose,
    typeFilter,
    title,
    description,
    excludeDocumentIds
}: DocumentSelectorProps): React.JSX.Element {
    // Pending mode is only when BOTH entityId and entityType are intentionally omitted
    // If only one is missing, that's likely a bug - we'll show an error
    const isPendingMode = !entityId && !entityType;
    const hasPartialEntityInfo = (!entityId && entityType) || (entityId && !entityType);
    const [documents, setDocuments] = useState<IDocument[]>([]);
    const [selectedDocuments, setSelectedDocuments] = useState<Set<string>>(new Set());
    const [searchTerm, setSearchTerm] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [currentPage, setCurrentPage] = useState(1);
    const [totalPages, setTotalPages] = useState(1);
    const [pageSize, setPageSize] = useState(12);
    const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
    const { t } = useTranslation('common');
    const resolvedTitle = title ?? t('documents.selector.title', 'Select documents');
    const resolvedDescription = description;

    useEffect(() => {
        if (isOpen) {
            loadDocuments(currentPage);
        }
    }, [isOpen, entityId, entityType, searchTerm, currentPage, selectedFolder]);

    const loadDocuments = async (pageToLoad: number) => {
        try {
            setIsLoading(true);
            setError(null);

            // Validate: if only one of entityId/entityType is provided, that's likely a bug
            if (hasPartialEntityInfo) {
                console.error('DocumentSelector: Both entityId and entityType must be provided together, or both omitted for pending mode');
                setError(t('documents.selector.errors.configuration', 'Configuration error: Missing entity information'));
                setIsLoading(false);
                return;
            }

            let response;

            // Use getDocumentsByFolder when a folder is selected, otherwise use getAllDocuments
            if (selectedFolder !== null) {
                // Fetch documents in the selected folder
                response = await getDocumentsByFolder(
                    selectedFolder,
                    false, // includeSubfolders
                    pageToLoad,
                    pageSize,
                    {
                        searchTerm: searchTerm,
                        type: typeFilter,
                        // Only exclude by entity when not in pending mode
                        excludeEntityId: isPendingMode ? undefined : entityId,
                        excludeEntityType: isPendingMode ? undefined : entityType
                    }
                );
            } else {
                // Fetch all documents (no folder filter)
                response = await getAllDocuments({
                    searchTerm: searchTerm,
                    // Only exclude by entity when not in pending mode
                    excludeEntityId: isPendingMode ? undefined : entityId,
                    excludeEntityType: isPendingMode ? undefined : entityType,
                    type: typeFilter
                }, pageToLoad, pageSize);
            }

            if (isDocumentActionError(response)) {
                handleError(response, getErrorMessage(response));
                setDocuments([]);
                setTotalPages(1);
                setCurrentPage(1);
                return;
            }

            if (response && Array.isArray(response.documents)) {
                // Filter out excluded document IDs without mutating the original response
                const filteredDocuments = excludeDocumentIds && excludeDocumentIds.length > 0
                    ? response.documents.filter((doc: IDocument) => !excludeDocumentIds.includes(doc.document_id))
                    : response.documents;

                setDocuments(filteredDocuments);
                setTotalPages(response.totalPages || Math.ceil(response.total / pageSize));
                setCurrentPage(response.currentPage || pageToLoad);
            } else {
                setDocuments([]);
                setTotalPages(1);
                setCurrentPage(1);
                setError(t('documents.selector.errors.invalidData', 'Invalid document data received'));
            }
        } catch (error) {
            console.error('Error loading documents:', error);
            setError(t('documents.selector.errors.load', 'Failed to load documents'));
            setDocuments([]);
            setTotalPages(1);
            setCurrentPage(1);
        } finally {
            setIsLoading(false);
        }
    };
    
    const handlePageChange = (newPage: number) => {
        setCurrentPage(newPage);
    };

    // Handle search input changes
    const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        setSearchTerm(e.target.value);
    };

    // Perform search when Enter is pressed
    const handleSearchKeyPress = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter') {
            setCurrentPage(1);
            loadDocuments(1);
        }
    };

    // Toggle document selection
    const toggleDocumentSelection = (documentId: string) => {
        const newSelection = new Set(selectedDocuments);
        if (newSelection.has(documentId)) {
            newSelection.delete(documentId);
        } else {
            if (singleSelect) {
                newSelection.clear();
            }
            newSelection.add(documentId);
        }
        setSelectedDocuments(newSelection);
    };

    // Save selected documents
    const handleSave = async () => {
        if (isSaving) return;
        try {
            setIsSaving(true);
            setError(null);

            const selectedIds = Array.from(selectedDocuments);
            if (selectedIds.length === 0) return;

            const selectedDocs = documents.filter(d => selectedIds.includes(d.document_id));

            if (singleSelect && onDocumentSelected) {
                const selectedDoc = selectedDocs[0];
                if (selectedDoc) {
                    await onDocumentSelected(selectedDoc);
                }
            } else if (onDocumentsSelected) {
                if (isPendingMode) {
                    // In pending mode, just return the selected documents without creating associations
                    await onDocumentsSelected(selectedDocs);
                } else {
                    // Create associations for selected documents
                    const associationResult = await createDocumentAssociations(
                        entityId!,
                        entityType!,
                        selectedIds
                    );
                    if (isDocumentActionError(associationResult)) {
                        handleError(associationResult, getErrorMessage(associationResult));
                        return;
                    }
                    await onDocumentsSelected(selectedDocs);
                }
            }

            onClose();
        } catch (error) {
            console.error('Error saving document selection:', error);
            setError(t('documents.selector.errors.save', 'Failed to save document selection'));
        } finally {
            setIsSaving(false);
        }
    };

    // Early validation of required props - only id is truly required now
    if (!id) {
        console.error('DocumentSelector: Missing required props', { id });
        return (
            <Dialog
              isOpen={isOpen}
              onClose={onClose}
              data-testid="document-selector-dialog"
              title={t('documents.selector.configErrorTitle', 'Configuration error')}
            >
                <DialogContent>
                    <div className="text-red-500">
                        {t('documents.selector.configErrorMessage', 'Missing required configuration. Please contact support.')}
                    </div>
                </DialogContent>
            </Dialog>
        );
    }

    const footer = (
        <>
            {isSaving && (
                <div className="flex justify-center mb-head">
                    <LoadingIndicator
                        text={t('actions.saving')}
                        spinnerProps={{ size: 'sm' }}
                    />
                </div>
            )}
            <FormActions
              id="document-selector-2"
              form="document-selector-2-form"
              mode="create"
              cancelId="cancel-document-selection-button"
              saveId="save-document-selection-button"
              onCancel={onClose}
              isSaving={isSaving}
              saveLabel={singleSelect
                ? t('documents.selector.selectDocument', 'Select document')
                : t('documents.selector.associateSelected', 'Associate selected')}
            />
        </>
    );

    return (
        <Dialog
          isOpen={isOpen}
          onClose={onClose}
          title={resolvedTitle}
          footer={footer}
        >
            <DialogContent>
              <Form id="document-selector-2-form" onSubmit={() => void (handleSave)()}>
                <FormField label={t('documents.selector.reflectionLabel', 'Document selector')} required error={selectedDocuments.size ? null : t('common:form.missing.selectItem')}>
                <ReflectionContainer
                    id={id}
                    label={t('documents.selector.reflectionLabel', 'Document selector')}
                >
                    <div className="space-y-block">
                        {/* Description */}
                        {description && (
                            <p className="text-sm text-[rgb(var(--color-text-600))]">
                                {description}
                            </p>
                        )}

                        {/* Search Bar */}
                        <div className="relative">
                            <SearchInput
                                id={`${id}-search`}
                                placeholder={t('documents.selector.searchPlaceholder', 'Search documents...')}
                                value={searchTerm}
                                onChange={handleSearchChange}
                              onClear={() => setSearchTerm('')}
                                onKeyPress={handleSearchKeyPress}
                                className="w-full text-sm"
                            />
                        </div>

                        {/* Error Message */}
                        {error && (
                            <Alert variant="destructive">
                                <AlertDescription>{error}</AlertDescription>
                            </Alert>
                        )}

                        {/* Two-pane layout: Folders + Documents */}
                        <div className="flex gap-block">
                            {/* Folder Navigation Sidebar */}
                            <div className="w-64 flex-shrink-0 border-r border-[rgb(var(--color-border-200))] pr-block">
                                <div className="text-sm font-medium text-[rgb(var(--color-text-700))] mb-head">
                                    {t('documents.selector.foldersLabel', 'Folders')}
                                </div>
                                <FolderTreeView
                                    selectedFolder={selectedFolder}
                                    onFolderSelect={(folder) => {
                                        setSelectedFolder(folder);
                                        setCurrentPage(1);
                                    }}
                                />
                            </div>

                            {/* Documents Grid */}
                            <div className="flex-1">
                                {isLoading ? (
                                    <div className="flex justify-center py-empty">
                                        <Spinner size="sm" />
                                    </div>
                                ) : (
                                    <>
                                        {/* Unified Compact Grid for all document types */}
                                        <div className="grid grid-cols-3 md:grid-cols-4 gap-block max-h-[60vh] overflow-y-auto p-2">
                                            {documents.map((document): React.JSX.Element => {
                                                const isImage = document.mime_type?.startsWith('image/');
                                                const isVideo = document.mime_type?.startsWith('video/');
                                                const isPdf = document.mime_type === 'application/pdf';

                                                return (
                                                    <div
                                                        key={document.document_id}
                                                        id={`${id}-document-${document.document_id}`}
                                                        className={`relative cursor-pointer rounded-lg border-2 overflow-hidden transition-all aspect-square ${
                                                            selectedDocuments.has(document.document_id)
                                                                ? 'border-primary-500 ring-2 ring-primary-500'
                                                                : 'border-[rgb(var(--color-border-200))] hover:border-primary-300'
                                                        }`}
                                                        onClick={() => toggleDocumentSelection(document.document_id)}
                                                    >
                                                        {/* Document Preview/Icon */}
                                                        {isImage && (document.thumbnail_file_id || document.file_id) ? (
                                                            <img
                                                                src={document.thumbnail_file_id
                                                                    ? `/api/documents/${document.document_id}/thumbnail`
                                                                    : `/api/documents/view/${document.document_id}`
                                                                }
                                                                alt={document.document_name}
                                                                className="w-full h-full object-cover"
                                                                onError={(e) => {
                                                                    if (document.file_id && e.currentTarget.src.includes('thumbnail')) {
                                                                        e.currentTarget.src = `/api/documents/view/${document.document_id}`;
                                                                    }
                                                                }}
                                                            />
                                                        ) : isVideo && document.thumbnail_file_id ? (
                                                            <div className="relative w-full h-full">
                                                                <img
                                                                    src={`/api/documents/${document.document_id}/thumbnail`}
                                                                    alt={document.document_name}
                                                                    className="w-full h-full object-cover"
                                                                />
                                                                <div className="absolute inset-0 flex items-center justify-center bg-black/20">
                                                                    <Video className="w-12 h-12 text-white opacity-80" />
                                                                </div>
                                                            </div>
                                                        ) : (
                                                            <div className="w-full h-full flex flex-col items-center justify-center bg-[rgb(var(--color-border-50))]">
                                                                {isVideo ? (
                                                                    <Video className="w-12 h-12 text-[rgb(var(--color-text-400))] mb-head" />
                                                                ) : isPdf ? (
                                                                    <FileText className="w-12 h-12 text-red-400 mb-head" />
                                                                ) : (
                                                                    <File className="w-12 h-12 text-[rgb(var(--color-text-400))] mb-head" />
                                                                )}
                                                                <p className="text-xs text-[rgb(var(--color-text-500))] text-center px-2">
                                                                    {document.mime_type?.split('/')[1]?.toUpperCase() || 'FILE'}
                                                                </p>
                                                            </div>
                                                        )}

                                                        {/* Selected Indicator */}
                                                        {selectedDocuments.has(document.document_id) && (
                                                            <div className="absolute top-2 right-2 bg-primary-500 text-white rounded-full p-1.5 shadow-lg">
                                                                <Check className="w-4 h-4" />
                                                            </div>
                                                        )}

                                                        {/* Document Name Overlay */}
                                                        <div className="absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/70 via-black/50 to-transparent p-2 pt-block">
                                                            <p title={document.document_name} className="text-xs text-white font-medium truncate">
                                                                {document.document_name}
                                                            </p>
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                            {documents.length === 0 && !isLoading && (
                                                <div className="col-span-full text-center py-empty">
                                                    <File className="w-12 h-12 text-[rgb(var(--color-text-400))] mx-auto mb-head" />
                                                    <div className="text-sm text-muted-foreground">
                                                        {t('documents.empty.default', 'No documents found')}
                                                    </div>
                                                    {selectedFolder && (
                                                        <div className="text-xs text-muted-foreground mt-fact">
                                                            {t('documents.selector.folderHint', {
                                                                folder: selectedFolder,
                                                                defaultValue: `in folder "${selectedFolder}"`
                                                            })}
                                                        </div>
                                                    )}
                                                </div>
                                            )}
                                        </div>
                                
                                        {/* Pagination */}
                                        <Pagination
                                            id={`${id}-pagination`}
                                            currentPage={currentPage}
                                            totalItems={totalPages * pageSize}
                                            itemsPerPage={pageSize}
                                            onPageChange={handlePageChange}
                                            variant="full"
                                            className={totalPages <= 1 ? 'hidden' : ''}
                                        />
                                    </>
                                )}
                            </div>
                        </div>

                    </div>
                </ReflectionContainer>
                </FormField>
              </Form>
            </DialogContent>
        </Dialog>
    );
}
