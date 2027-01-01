'use client';

import { useEffect, useMemo, useState, useRef } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import type { IDocument } from '@alga-psa/types';
import { Upload, X, FileUp, Check, AlertCircle, Ban, RotateCcw } from 'lucide-react';
import Spinner from '@alga-psa/ui/components/Spinner';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import FolderSelectorModal from './FolderSelectorModal';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import AssociatedEntityPicker, { type PickerAssociationEntityType } from './AssociatedEntityPicker';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import toast from 'react-hot-toast';
import { formatBytes } from '@alga-psa/core/formatters';
import { Progress } from '@alga-psa/ui/components/Progress';
import { useDocumentUploads, type UploadItem, type UploadOutcome } from '../hooks/useDocumentUploads';
import type { UploadTarget } from '../lib/uploadSessionClient';
import { getDocumentAssociationEntityTypes } from '../actions/documentActions';

/** Terminal counts for one bulk upload batch, passed to `onAllUploadsComplete`. */
export interface DocumentUploadBatchSummary {
    total: number;
    succeeded: number;
    failed: number;
}

interface DocumentUploadProps {
    id: string; // Made required since it's needed for reflection registration
    userId: string;
    entityId?: string;
    entityType?: 'ticket' | 'client' | 'contact' | 'asset' | 'project_task' | 'contract' | 'opportunity' | 'product';
    folderPath?: string | null;
    onUploadComplete: (result: { success: boolean; document: IDocument }) => void | Promise<void>;
    /**
     * Called once after all files in a multi-file upload have been processed,
     * with terminal totals for the batch. May be async; a rejected promise is
     * reported separately and never relabels a stored file as failed.
     */
    onAllUploadsComplete?: (summary: DocumentUploadBatchSummary) => void | Promise<void>;
    onCancel: () => void;
    /** Override the default folder-fetching function (e.g. for client portal) */
    getFoldersFn?: () => Promise<string[]>;
}

const UPLOAD_ASSOCIATION_ENTITY_TYPES: PickerAssociationEntityType[] = [
    'client',
    'contact',
    'ticket',
    'asset',
    'project_task',
    'contract',
    'opportunity',
    'product',
];

export default function DocumentUpload({
    id,
    entityId,
    entityType,
    folderPath,
    onUploadComplete,
    onAllUploadsComplete,
    onCancel,
    getFoldersFn
}: DocumentUploadProps): React.JSX.Element {
    const [isDragging, setIsDragging] = useState(false);
    const [isUploading, setIsUploading] = useState(false);
    // True from the moment file processing ends until the parent's
    // onAllUploadsComplete handler settles. Keeps controls disabled and the
    // synchronous guard held so a new batch cannot start underneath the
    // parent refresh and then be unmounted by the previous batch's callback.
    const [isFinalizing, setIsFinalizing] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [showEmptyDrop, setShowEmptyDrop] = useState(false);
    const fileInputRef = useRef<HTMLInputElement>(null);
    // Synchronous guard — state updates are async, so a second drop could slip
    // into the same tick and replace the running batch.
    const isUploadingRef = useRef(false);
    const { t } = useTranslation('common');
    const [selectedEntityType, setSelectedEntityType] = useState<string>('');
    const [selectedEntityId, setSelectedEntityId] = useState<string>('');
    const [selectedEntityLabel, setSelectedEntityLabel] = useState<string | undefined>();
    const canSelectAssociation = !entityId && !entityType;
    // The types the viewer may attach a document to; none are offered until the server answers.
    const [permittedEntityTypes, setPermittedEntityTypes] = useState<string[] | null>(null);
    useEffect(() => {
        if (!canSelectAssociation) return;
        let cancelled = false;
        getDocumentAssociationEntityTypes('create')
            .then((types) => { if (!cancelled) setPermittedEntityTypes(types); })
            .catch((loadError) => {
                console.error('[DocumentUpload] Failed to load association entity types:', loadError);
                if (!cancelled) setPermittedEntityTypes([]);
            });
        return () => { cancelled = true; };
    }, [canSelectAssociation]);
    const uploadEntityTypes = useMemo(() => {
        const permitted = new Set(permittedEntityTypes ?? []);
        return UPLOAD_ASSOCIATION_ENTITY_TYPES.filter((type) => permitted.has(type));
    }, [permittedEntityTypes]);
    // Any in-flight work (file processing or the parent refresh that follows)
    // keeps selection controls disabled.
    const isBusy = isUploading || isFinalizing;

    // Folder selection state - only used if folderPath not provided
    const [showFolderModal, setShowFolderModal] = useState(false);
    const [pendingFiles, setPendingFiles] = useState<File[]>([]);
    const [selectedFolderPath, setSelectedFolderPath] = useState<string | null>(null);

    // Upload queue state: per-file status and committed bytes live in the hook.
    const { items: uploadQueue, uploadBatch, retry: retryUpload, cancel: cancelUpload, clear: clearUploads } = useDocumentUploads();
    const currentFileIndex = Math.max(0, uploadQueue.findIndex(item => item.status === 'uploading'));
    // The destination of the last batch, so "Try again" resends one file to the same folder.
    const lastFolderRef = useRef<string | null | undefined>(undefined);


    const resetFileInput = () => {
        if (fileInputRef.current) {
            fileInputRef.current.value = '';
        }
    };

    const announceUploadInProgress = () => {
        toast(t('documents.uploadSection.uploadInProgress', 'An upload is already in progress. Wait for it to finish before adding more files.'));
    };

    const handleDragOver = (e: React.DragEvent) => {
        e.preventDefault();
        setIsDragging(true);
    };

    const handleDragLeave = (e: React.DragEvent) => {
        e.preventDefault();
        setIsDragging(false);
    };

    const handleDrop = async (e: React.DragEvent) => {
        e.preventDefault();
        setIsDragging(false);
        if (isUploadingRef.current) {
            announceUploadInProgress();
            return;
        }
        // A drag that supplies no browser File objects (for example an Outlook
        // message drag) must not be treated as an upload attempt.
        const files = Array.from(e.dataTransfer?.files ?? []);
        if (files.length === 0) {
            setShowEmptyDrop(true);
            toast(t('documents.uploadSection.emptyDropMessage', 'No files were received. Save the attachment or email to your computer, then drag the saved file here or use Browse files.'));
            return;
        }
        setShowEmptyDrop(false);
        await handleFileSelection(files);
    };

    const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const files = e.target.files ? Array.from(e.target.files) : [];
        // Reset immediately so selecting the same file again fires onChange.
        resetFileInput();
        if (files.length > 0) {
            await handleFileSelection(files);
        }
    };

    const handleFileSelection = async (files: File[]) => {
        if (isUploadingRef.current) {
            announceUploadInProgress();
            return;
        }

        if (canSelectAssociation && selectedEntityType && !selectedEntityId) {
            setError(t('documents.uploadSection.selectAssociatedEntityError', 'Select an associated entity before uploading.'));
            return;
        }

        setShowEmptyDrop(false);

        // If folderPath is already provided (e.g., current folder in folder mode), upload directly.
        if (folderPath !== undefined) {
            await startBulkUpload(files, folderPath ?? null);
        } else {
            // Otherwise, always show folder selector to let user choose destination
            setPendingFiles(files);
            setShowFolderModal(true);
        }
    };

    const handleFolderSelected = async (selectedFolder: string | null) => {
        // Capture the pending files synchronously: the modal's onClose also
        // clears them immediately after this callback returns.
        const files = pendingFiles;
        setPendingFiles([]);
        setSelectedFolderPath(selectedFolder);
        if (files.length > 0) {
            await startBulkUpload(files, selectedFolder);
        }
    };

    /** One specific message per cause; the generic one is only for failures with no known cause. */
    const failureMessage = (item: UploadItem): string => {
        const failure = item.failure;
        switch (failure?.reason) {
            case 'tooLarge': {
                if (failure.maxFileSize === undefined) break;
                const limit = formatBytes(failure.maxFileSize);
                let size = formatBytes(item.file.size);
                // Never show a size that rounds to the limit itself.
                if (size === limit) size = `${item.file.size.toLocaleString()} bytes`;
                return t('documents.uploadSection.fileTooLarge', {
                    size,
                    limit,
                    defaultValue: `This file is ${size}. The current limit is ${limit} per file.`
                });
            }
            case 'typeNotAllowed':
                return t('documents.uploadSection.typeNotAllowed', "This file type isn't allowed. Choose a different file.");
            case 'permissionDenied':
                return t('documents.uploadSection.permissionDenied', "You don't have permission to upload documents here.");
            case 'network':
                return t('documents.uploadSection.networkFailed', 'The connection was interrupted and the upload could not be resumed. Check your connection and try again.');
            case 'sessionGone':
                return t('documents.uploadSection.sessionGone', 'This upload expired before it finished. Start it again.');
        }
        return t('documents.uploadSection.fileError', 'Failed to upload file');
    };

    const currentTarget = (): UploadTarget => {
        const effectiveEntityType = entityType ?? selectedEntityType;
        const effectiveEntityId = entityId ?? selectedEntityId;
        return {
            ...(effectiveEntityId && effectiveEntityType
                ? { entityType: effectiveEntityType, entityId: effectiveEntityId }
                : {}),
            folderPath: lastFolderRef.current ?? null,
        };
    };

    const startBulkUpload = async (files: File[], targetFolderPath: string | null | undefined) => {
        if (files.length === 0) return;

        if (isUploadingRef.current) {
            announceUploadInProgress();
            return;
        }
        // Set the guard before any await so overlapping drops cannot replace it.
        isUploadingRef.current = true;
        lastFolderRef.current = targetFolderPath;

        setIsUploading(true);
        setError(null);
        setShowEmptyDrop(false);
        resetFileInput();

        // Per-file callback failures are tracked so the batch can report reload
        // guidance without relabeling a stored file.
        const callbackErrors = { onUploadComplete: false };
        let outcomes: UploadOutcome[] = [];
        try {
            outcomes = await uploadBatch(files, currentTarget(), async (document) => {
                // Consumer callbacks are isolated from upload failure: a rejected
                // handler must never relabel an already-stored file as failed.
                try {
                    await onUploadComplete({ success: true, document: document as unknown as IDocument });
                } catch (callbackError) {
                    console.error('Document uploaded but onUploadComplete handler failed:', callbackError);
                    callbackErrors.onUploadComplete = true;
                }
            });
        } finally {
            // Processing is done: show outcomes, but stay busy (guard held,
            // controls disabled) until the parent refresh below settles.
            setIsUploading(false);
            setIsFinalizing(true);
            resetFileInput();
        }

        const succeeded = outcomes.filter(outcome => outcome.status === 'success').length;
        const failed = outcomes.length - succeeded;
        const summary: DocumentUploadBatchSummary = {
            total: outcomes.length,
            succeeded,
            failed,
        };

        // One failure notification per batch. A file the user cancelled is not a failure to announce.
        const errored = outcomes.filter(outcome => outcome.status === 'error').length;
        if (errored > 0) {
            toast.error(t('documents.uploadSection.failureSummary', {
                failed: errored,
                total: outcomes.length,
                defaultValue: `${errored} of ${outcomes.length} files could not be uploaded. Review the errors below.`
            }));
        }

        // A rejected per-file success callback (e.g. TaskDocumentsSimple's
        // refresh) means the parent list may be stale even though the file is
        // stored. Report reload guidance once, separately from upload failure.
        let refreshGuidanceShown = callbackErrors.onUploadComplete;
        if (callbackErrors.onUploadComplete) {
            toast.error(t('documents.uploadSection.refreshFailed', 'Your files were uploaded, but the document list could not refresh. Reload the page to see them.'));
        }

        try {
            if (onAllUploadsComplete) {
                await onAllUploadsComplete(summary);
            }
        } catch (callbackError) {
            console.error('Uploads completed but onAllUploadsComplete handler failed:', callbackError);
            if (succeeded > 0 && !refreshGuidanceShown) {
                refreshGuidanceShown = true;
                toast.error(t('documents.uploadSection.refreshFailed', 'Your files were uploaded, but the document list could not refresh. Reload the page to see them.'));
            }
        } finally {
            // Release the batch guard only after the parent refresh settles so
            // a new batch cannot start and then be unmounted by this batch's
            // completion callback.
            setIsFinalizing(false);
            isUploadingRef.current = false;
            resetFileInput();
        }
    };

    /** Retries one failed row in place; the other rows keep their outcomes. */
    const retryFile = async (index: number) => {
        if (isUploadingRef.current) {
            announceUploadInProgress();
            return;
        }
        isUploadingRef.current = true;
        setIsUploading(true);
        const callbackErrors = { onUploadComplete: false };
        let outcome: UploadOutcome | null = null;
        try {
            outcome = await retryUpload(index, currentTarget(), async (document) => {
                try {
                    await onUploadComplete({ success: true, document: document as unknown as IDocument });
                } catch (callbackError) {
                    console.error('Document uploaded but onUploadComplete handler failed:', callbackError);
                    callbackErrors.onUploadComplete = true;
                }
            });
        } finally {
            setIsUploading(false);
            setIsFinalizing(true);
        }
        try {
            if (callbackErrors.onUploadComplete) {
                toast.error(t('documents.uploadSection.refreshFailed', 'Your files were uploaded, but the document list could not refresh. Reload the page to see them.'));
            }
            if (outcome?.status === 'success' && onAllUploadsComplete) {
                const succeeded = uploadQueue.filter((item, i) => i !== index && item.status === 'success').length + 1;
                await onAllUploadsComplete({ total: uploadQueue.length, succeeded, failed: uploadQueue.length - succeeded });
            }
        } catch (callbackError) {
            console.error('Retry completed but onAllUploadsComplete handler failed:', callbackError);
            toast.error(t('documents.uploadSection.refreshFailed', 'Your files were uploaded, but the document list could not refresh. Reload the page to see them.'));
        } finally {
            setIsFinalizing(false);
            isUploadingRef.current = false;
        }
    };

    const succeededCount = uploadQueue.filter(item => item.status === 'success').length;

    return (
        <>
            <ReflectionContainer
                id={id}
                label={t('documents.uploadSection.reflectionLabel', 'Document upload')}
            >
                <div className="space-y-field">
                    {canSelectAssociation && (
                        <AssociatedEntityPicker
                            id={`${id}-associated-entity`}
                            entityType={selectedEntityType}
                            entityId={selectedEntityId}
                            selectedEntityLabel={selectedEntityLabel}
                            allowedEntityTypes={uploadEntityTypes}
                            noEntityTypeLabel={t('documents.uploadSection.noAssociation', 'No association')}
                            entityTypeLabel={t('documents.uploadSection.associatedEntityTypeLabel', 'Associate with')}
                            disabled={isBusy}
                            onEntityTypeChange={setSelectedEntityType}
                            onEntityChange={(value: string, label?: string) => {
                                setSelectedEntityId(value);
                                setSelectedEntityLabel(label);
                            }}
                        />
                    )}

                    <div
                    className={`border-2 border-dashed rounded-lg p-empty text-center ${
                        isDragging ? 'border-[rgb(var(--color-primary-500))] bg-[rgb(var(--color-primary-50))]' : 'border-[rgb(var(--color-border-300))]'
                    }`}
                    onDragOver={handleDragOver}
                    onDragLeave={handleDragLeave}
                    onDrop={handleDrop}
                    aria-busy={isBusy}
                >
                    <div className="space-y-block">
                        <div className="flex flex-col items-center justify-center text-[rgb(var(--color-text-600))]">
                            <Upload
                                className={`w-12 h-12 mb-head ${isDragging ? 'text-[rgb(var(--color-primary-500))]' : 'text-[rgb(var(--color-text-400))]'}`}
                                strokeWidth={1.5}
                            />
                            <p className="text-sm">
                                {t('documents.uploadSection.dragDrop', 'Drag and drop your files here, or')}
                            </p>
                            <Button
                                id="select-file-button"
                                type="button"
                                onClick={() => fileInputRef.current?.click()}
                                disabled={isBusy}
                                variant="outline"
                                className="mt-head inline-flex items-center"
                            >
                                <FileUp className="w-4 h-4 mr-toolbar" />
                                {isUploading
                                    ? t('documents.uploadSection.uploading', 'Uploading...')
                                    : t('documents.uploadSection.browse', 'Browse files')}
                            </Button>
                            <input
                                type="file"
                                id={`${id}-file-input`}
                                ref={fileInputRef}
                                onChange={handleFileSelect}
                                className="hidden"
                                multiple
                                disabled={isBusy}
                            />
                        </div>

                        {showEmptyDrop && (
                            <Alert
                                id={`${id}-empty-drop-alert`}
                                variant="warning"
                                className="text-left"
                            >
                                <AlertTitle>
                                    {t('documents.uploadSection.emptyDropTitle', 'No files received')}
                                </AlertTitle>
                                <AlertDescription>
                                    {t('documents.uploadSection.emptyDropMessage', 'No files were received. Save the attachment or email to your computer, then drag the saved file here or use Browse files.')}
                                </AlertDescription>
                            </Alert>
                        )}

                        {uploadQueue.length > 0 && (
                            <div className="space-y-head">
                                <div className="flex items-center justify-between gap-toolbar">
                                    <div className="text-sm text-[rgb(var(--color-text-600))] text-center flex-1">
                                        {isUploading
                                            ? t('documents.uploadSection.uploadingProgress', {
                                                current: currentFileIndex + 1,
                                                total: uploadQueue.length,
                                                defaultValue: `Uploading ${currentFileIndex + 1} of ${uploadQueue.length}`
                                            })
                                            : t('documents.uploadSection.outcomeSummary', {
                                                succeeded: succeededCount,
                                                total: uploadQueue.length,
                                                defaultValue: `${succeededCount} of ${uploadQueue.length} files uploaded`
                                            })}
                                    </div>
                                    {!isUploading && (
                                        <Button
                                            id={`${id}-clear-results-button`}
                                            type="button"
                                            variant="ghost"
                                            size="sm"
                                            disabled={isBusy}
                                            onClick={() => {
                                                clearUploads();
                                                setShowEmptyDrop(false);
                                            }}
                                        >
                                            {t('documents.uploadSection.clearResults', 'Clear results')}
                                        </Button>
                                    )}
                                </div>
                                <div
                                    role="status"
                                    aria-live="polite"
                                    aria-label={t('documents.uploadSection.reflectionLabel', 'Document upload')}
                                    className="max-h-48 overflow-y-auto space-y-board-card"
                                >
                                    {uploadQueue.map((item, index) => (
                                        <div
                                            key={`${item.file.name}-${index}`}
                                            className="flex flex-col gap-1 text-sm p-2 bg-[rgb(var(--color-border-50))] rounded"
                                        >
                                            <div className="flex items-start justify-between gap-toolbar">
                                                <span className="break-all min-w-0 flex-1 text-[rgb(var(--color-text-700))]">{item.file.name}</span>
                                                <span className="ml-2 flex items-center gap-1 flex-shrink-0 whitespace-nowrap">
                                                    {item.status === 'pending' && (
                                                        <span className="text-[rgb(var(--color-text-400))]">
                                                            {t('documents.uploadSection.pending', 'Pending')}
                                                        </span>
                                                    )}
                                                    {item.status === 'uploading' && (
                                                        <>
                                                            <Spinner size="sm" />
                                                            <span className="text-[rgb(var(--color-text-500))]">
                                                                {t('documents.uploadSection.uploading', 'Uploading...')}
                                                            </span>
                                                        </>
                                                    )}
                                                    {item.status === 'success' && (
                                                        <>
                                                            <Check className="w-4 h-4 text-[rgb(var(--badge-success-text))]" aria-hidden="true" />
                                                            <span className="text-[rgb(var(--badge-success-text))]">
                                                                {t('documents.uploadSection.uploaded', 'Uploaded')}
                                                            </span>
                                                        </>
                                                    )}
                                                    {item.status === 'error' && (
                                                        <>
                                                            <AlertCircle className="w-4 h-4 text-[rgb(var(--color-destructive))]" aria-hidden="true" />
                                                            <span className="text-[rgb(var(--color-destructive))]">
                                                                {t('documents.uploadSection.failed', 'Failed')}
                                                            </span>
                                                        </>
                                                    )}
                                                    {item.status === 'cancelled' && (
                                                        <>
                                                            <Ban className="w-4 h-4 text-[rgb(var(--color-text-500))]" aria-hidden="true" />
                                                            <span className="text-[rgb(var(--color-text-500))]">
                                                                {t('documents.uploadSection.cancelled', 'Cancelled')}
                                                            </span>
                                                        </>
                                                    )}
                                                    {(item.status === 'pending' || item.status === 'uploading') && (
                                                        <Button
                                                            id={`${id}-cancel-upload-${index}`}
                                                            type="button"
                                                            variant="ghost"
                                                            size="sm"
                                                            onClick={() => cancelUpload(index)}
                                                            aria-label={t('documents.uploadSection.cancelUpload', 'Cancel upload')}
                                                        >
                                                            <X className="w-4 h-4" aria-hidden="true" />
                                                        </Button>
                                                    )}
                                                </span>
                                            </div>
                                            {item.status === 'uploading' && (
                                                <div className="flex items-center gap-toolbar">
                                                    {/* LEVERAGE: friction progress-aria-value — Progress consumes `value` for the bar but never forwards it to the Radix root, so the bar exposes no aria-valuenow to assistive tech. */}
                                                    <Progress
                                                        value={item.committed}
                                                        max={item.file.size}
                                                        size="md"
                                                        aria-label={t('documents.uploadSection.progressLabel', {
                                                            name: item.file.name,
                                                            defaultValue: `Upload progress for ${item.file.name}`
                                                        })}
                                                    />
                                                    <span className="text-xs whitespace-nowrap tabular-nums text-[rgb(var(--color-text-500))]">
                                                        {t('documents.uploadSection.progress', {
                                                            committed: formatBytes(item.committed),
                                                            total: formatBytes(item.file.size),
                                                            defaultValue: `${formatBytes(item.committed)} of ${formatBytes(item.file.size)}`
                                                        })}
                                                    </span>
                                                </div>
                                            )}
                                            {item.status === 'error' && (
                                                <>
                                                    <p className="text-xs break-words whitespace-pre-wrap text-[rgb(var(--color-destructive))]">
                                                        {failureMessage(item)}
                                                    </p>
                                                    {(item.failure?.reason === 'sessionGone' || item.failure?.reason === 'network') && (
                                                        <div>
                                                            <Button
                                                                id={`${id}-retry-upload-${index}`}
                                                                type="button"
                                                                variant="outline"
                                                                size="sm"
                                                                disabled={isBusy}
                                                                onClick={() => retryFile(index)}
                                                            >
                                                                <RotateCcw className="w-3 h-3 mr-1" aria-hidden="true" />
                                                                {t('documents.uploadSection.tryAgain', 'Try again')}
                                                            </Button>
                                                        </div>
                                                    )}
                                                </>
                                            )}
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}

                        {error && (
                            <div className="text-[rgb(var(--color-destructive))] text-sm flex items-center justify-center">
                                <X className="w-4 h-4 mr-toolbar" />
                                {error}
                            </div>
                        )}
                    </div>
                </div>
                <div className="flex justify-end space-x-toolbar">
                    <Button
                        id="cancel-button"
                        variant="outline"
                        onClick={onCancel}
                        disabled={isBusy}
                        className="inline-flex items-center"
                    >
                        <X className="w-4 h-4 mr-toolbar" />
                        {t('common.cancel', 'Cancel')}
                    </Button>
                </div>
            </div>
        </ReflectionContainer>

        {/* Folder Selector Modal */}
        <FolderSelectorModal
            isOpen={showFolderModal}
            onClose={() => {
                // Cancellation performs no upload and keeps previous outcomes.
                setShowFolderModal(false);
                setPendingFiles([]);
                // Reset file input so the same file can be re-selected
                resetFileInput();
            }}
            onSelectFolder={handleFolderSelected}
            title={t('documents.folderSelector.defaultTitle', 'Select destination folder')}
            description={
                pendingFiles.length > 1
                    ? t('documents.folderSelector.multipleDescription', {
                        count: pendingFiles.length,
                        defaultValue: `Where would you like to save these ${pendingFiles.length} files?`
                    })
                    : pendingFiles.length === 1
                    ? t('documents.folderSelector.singleDescription', {
                        fileName: pendingFiles[0].name,
                        defaultValue: `Where would you like to save "${pendingFiles[0].name}"?`
                    })
                    : t('documents.folderSelector.defaultDescription', 'Choose where to save this document')
            }
            entityId={entityId}
            entityType={entityType}
            getFoldersFn={getFoldersFn}
        />
        </>
    );
}
