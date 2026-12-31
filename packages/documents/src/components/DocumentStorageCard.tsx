'use client';

import React, { useState, useEffect, useRef, memo, useCallback } from 'react';
import { DeleteEntityDialog } from '@alga-psa/ui';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import type { IDocument, DeletionValidationResult } from '@alga-psa/types';
import Spinner from '@alga-psa/ui/components/Spinner';
import { getDocumentPreview } from '../actions/documentActions';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { getDocumentDownloadUrl, downloadDocument } from '@alga-psa/documents/lib/documentUtils';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
    Download,
    Trash2,
    FileText,
    Image,
    ImagePlus,
    File,
    FileSpreadsheet,
    FileType,
    FileCode,
    Unlink,
    EyeOff,
    Video,
    Eye,
    X,
    Play,
    FolderInput,
    Share2
} from 'lucide-react';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { preCheckDeletion } from '@alga-psa/auth/lib/preCheckDeletion';
import VisibilityToggle from './VisibilityToggle';
import { isAwaitingPreview } from '../lib/documentPreviewPending';

// Browsers (notably Chrome) report `video/quicktime` as unplayable via
// HTMLMediaElement.canPlayType() even when the .mov actually contains an H.264/AAC
// stream they can decode — .mov and .mp4 share the same ISO-BMFF container. With a
// typed <source type="video/quicktime"> the browser skips the source entirely and
// the player falls straight through to a "download to play" fallback. Advertising an
// equivalent container the browser recognises lets it probe and play the file; the
// server still streams the real bytes, so the browser sniffs the actual codec and
// genuinely unplayable codecs (ProRes/HEVC) still fall back to download gracefully.
const BROWSER_PLAYBACK_TYPE_OVERRIDES: Record<string, string> = {
    'video/quicktime': 'video/mp4',
};

function getBrowserPlaybackType(mimeType: string): string {
    return BROWSER_PLAYBACK_TYPE_OVERRIDES[mimeType] || mimeType;
}

// Helper component for video previews with browser compatibility checking
interface VideoPreviewProps {
    fileId: string;
    mimeType: string;
    fileName: string;
    onClick: (e: React.MouseEvent) => void;
}

function VideoPreviewComponent({ fileId, mimeType, fileName, onClick }: VideoPreviewProps) {
    const { t } = useTranslation('common');
    const [canPlay, setCanPlay] = useState<boolean | null>(null);

    useEffect(() => {
        // Check if browser can play this video format. Use the browser-recognised
        // container override so .mov (video/quicktime) is probed rather than rejected.
        const video = document.createElement('video');
        const canPlayResult = video.canPlayType(getBrowserPlaybackType(mimeType));
        setCanPlay(canPlayResult === 'probably' || canPlayResult === 'maybe');
    }, [mimeType]);

    // Browser-supported video formats (common ones)
    // QuickTime/MOV is supported on Safari and most modern browsers
    // AVI support varies by browser and codec
    const isBrowserSupported = mimeType === 'video/mp4' ||
                               mimeType === 'video/webm' ||
                               mimeType === 'video/ogg' ||
                               mimeType === 'video/quicktime' ||
                               mimeType === 'video/x-msvideo' ||
                               mimeType === 'video/avi';

    if (canPlay === false || !isBrowserSupported) {
        // Show fallback for unsupported formats
        return (
            <div 
                className="max-w-full h-48 rounded-md border border-[rgb(var(--color-border-200))] cursor-pointer transition-all hover:border-[rgb(var(--color-border-300))] bg-gray-50 dark:bg-[rgb(var(--color-border-50))] flex flex-col items-center justify-center group"
                onClick={onClick}
            >
                <Video className="w-12 h-12 text-gray-400 dark:text-[rgb(var(--color-text-400))] mb-head" />
                <p className="text-sm text-gray-600 dark:text-[rgb(var(--color-text-600))] text-center px-tile-x">
                    {fileName}
                </p>
                <p className="text-xs text-gray-500 dark:text-[rgb(var(--color-text-500))] mt-fact">
                    {mimeType}
                </p>
                <div className="mt-head opacity-0 group-hover:opacity-100 transition-opacity">
                    <div className="bg-black bg-opacity-50 text-white p-2 rounded-full">
                        <Play className="w-4 h-4" />
                    </div>
                </div>
            </div>
        );
    }

    // Show native video preview for supported formats
    return (
        <div className="relative group">
            <video
                className="max-w-full h-auto rounded-md border border-[rgb(var(--color-border-200))] cursor-pointer transition-opacity group-hover:opacity-75"
                style={{ maxHeight: '200px', objectFit: 'contain' }}
                onClick={onClick}
                controls={false}
                muted
                preload="metadata"
            >
                <source src={`/api/documents/view/${fileId}`} type={getBrowserPlaybackType(mimeType)} />
                {t('documents.videoTagUnsupported', 'Your browser does not support the video tag.')}
            </video>
            <div 
                className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
                onClick={onClick}
            >
                <div className="bg-black bg-opacity-50 text-white p-2 rounded-full pointer-events-none">
                    <Eye className="w-6 h-6" />
                </div>
            </div>
        </div>
    );
}

// Modal component for video playback with browser compatibility checking
interface VideoModalProps {
    fileId: string;
    documentId: string;
    mimeType: string;
    fileName: string;
}

function VideoModalComponent({ fileId, documentId, mimeType, fileName }: VideoModalProps) {
    const { t } = useTranslation('common');
    const [videoError, setVideoError] = useState(false);
    const videoRef = React.useRef<HTMLVideoElement>(null);

    // Handle source error - check if video element can play this format
    const handleSourceError = () => {
        if (videoRef.current) {
            const canPlayType = videoRef.current.canPlayType(getBrowserPlaybackType(mimeType));
            if (canPlayType === '') {
                setVideoError(true);
            } else {
                // Format is supported but source failed - might be a network issue
                // Give it a moment and then show error
                setTimeout(() => {
                    if (videoRef.current && videoRef.current.readyState === 0) {
                        setVideoError(true);
                    }
                }, 1000);
            }
        }
    };

    // Show video player by default - let the browser determine if it can play
    // Only show download fallback if video actually fails to load
    if (videoError) {
        return (
            <div className="text-center p-empty">
                <Video className="w-16 h-16 text-gray-400 dark:text-[rgb(var(--color-text-400))] mx-auto mb-head" />
                <p className="text-[rgb(var(--color-text-700))] mb-fact font-medium">
                    {fileName}
                </p>
                <p className="text-[rgb(var(--color-text-500))] mb-block text-sm">
                    {t('documents.videoPlaybackFailed', 'Unable to play this video in the browser')}
                </p>
                <p className="text-xs text-[rgb(var(--color-text-500))] mb-block">
                    {t(
                        'documents.videoCodecWarning',
                        'Chrome may not support this video codec. Try downloading or use Safari/Edge.'
                    )}
                </p>
                <Button
                    id={`download-video-${fileId}`}
                    onClick={async () => {
                        const downloadUrl = getDocumentDownloadUrl(documentId);
                        const filename = fileName || 'download';
                        try {
                            await downloadDocument(downloadUrl, filename, true);
                        } catch (error) {
                            console.error('Download failed:', error);
                        }
                    }}
                    className="mb-head"
                >
                    <Download className="w-4 h-4 mr-toolbar" />
                    {t('documents.downloadToPlay', 'Download to play')}
                </Button>
                <div className="text-xs text-[rgb(var(--color-text-400))] mt-help">
                    {t('documents.videoDownloadInfo', "The video will be downloaded and can be played with your system's default video player")}
                </div>
            </div>
        );
    }

    // Try to play the video - the browser will handle compatibility
    return (
        <div>
            <video
                ref={videoRef}
                className="max-w-full max-h-[70vh] object-contain"
                controls
                autoPlay={false}
                preload="metadata"
                onError={() => setVideoError(true)}
            >
                <source
                    src={`/api/documents/view/${fileId}`}
                    type={getBrowserPlaybackType(mimeType)}
                    onError={handleSourceError}
                />
                {t('documents.videoTagUnsupported', 'Your browser does not support the video tag.')}
            </video>
            <div className="text-center mt-block">
                <p className="text-sm text-gray-600 dark:text-[rgb(var(--color-text-500))] mb-head">
                    {t('documents.videoPlaybackIssue', 'Having trouble playing the video?')}
                </p>
                <Button
                    id={`download-video-fallback-${fileId}`}
                    onClick={async () => {
                        const downloadUrl = getDocumentDownloadUrl(documentId);
                        const filename = fileName || 'download';
                        try {
                            await downloadDocument(downloadUrl, filename, true);
                        } catch (error) {
                            console.error('Download failed:', error);
                        }
                    }}
                    variant="outline"
                    size="sm"
                >
                    <Download className="w-4 h-4 mr-toolbar" />
                    {t('documents.downloadVideo', 'Download video')}
                </Button>
            </div>
        </div>
    );
}

/** `chosen`: picked by a user; `default`: the picture because it is the oldest image; `available`: another image. */
export type ProductImageCardState = 'chosen' | 'default' | 'available';

export interface DocumentStorageCardProps {
    id: string;
    document: IDocument;
    onDelete?: (document: IDocument) => Promise<DeletionValidationResult & { success: boolean; deleted?: boolean }> | void;
    onDisassociate?: (document: IDocument) => void;
    onMove?: (document: IDocument) => void;
    hideActions?: boolean;
    showDisassociate?: boolean;
    showMove?: boolean;
    showVisibilityControls?: boolean;
    onToggleVisibility?: (document: IDocument, nextValue: boolean) => void | Promise<void>;
    isVisibilityUpdating?: boolean;
    onShare?: (document: IDocument) => void;
    /** Set on the images of a product. */
    productImage?: ProductImageCardState;
    onUseAsProductImage?: (document: IDocument) => void | Promise<void>;
    onClick?: () => void;
    isContentDocument?: boolean;
    forceRefresh?: number; // Timestamp to trigger preview refresh
}

// Lazy loading queue to prevent too many concurrent preview generations
class PreviewLoadingQueue {
    private queue: (() => Promise<void>)[] = [];
    private running = 0;
    private maxConcurrent = 3; // Limit concurrent preview generations

    async add(task: () => Promise<void>) {
        return new Promise<void>((resolve, reject) => {
            const wrappedTask = async () => {
                try {
                    this.running++;
                    await task();
                    resolve();
                } catch (error) {
                    reject(error);
                } finally {
                    this.running--;
                    this.processNext();
                }
            };

            if (this.running < this.maxConcurrent) {
                wrappedTask();
            } else {
                this.queue.push(wrappedTask);
            }
        });
    }

    private processNext() {
        if (this.queue.length > 0 && this.running < this.maxConcurrent) {
            const task = this.queue.shift();
            if (task) task();
        }
    }
}

// Singleton instance of the queue
const previewQueue = new PreviewLoadingQueue();

function DocumentStorageCardComponent({
    id,
    document,
    onDelete,
    onDisassociate,
    onMove,
    hideActions = false,
    showDisassociate = false,
    showMove = false,
    showVisibilityControls = false,
    onToggleVisibility,
    isVisibilityUpdating = false,
    onShare,
    productImage,
    onUseAsProductImage,
    onClick,
    isContentDocument = false,
    forceRefresh
}: DocumentStorageCardProps): React.JSX.Element {
    const { t } = useTranslation('common');
    const { formatDate, formatNumber } = useFormatters();
    const [previewContent, setPreviewContent] = useState<{
        content?: string;
        previewImage?: string;
        error?: string;
    }>({});
    const [isLoading, setIsLoading] = useState(false);
    const [showDeleteConfirmation, setShowDeleteConfirmation] = useState(false);
    const [deleteValidation, setDeleteValidation] = useState<DeletionValidationResult | null>(null);
    const [isDeleteValidating, setIsDeleteValidating] = useState(false);
    const [isDeleteProcessing, setIsDeleteProcessing] = useState(false);
    const [showDisassociateConfirmation, setShowDisassociateConfirmation] = useState(false);
    const [showFullSizeModal, setShowFullSizeModal] = useState(false);
    const [isInView, setIsInView] = useState(false);
    const [hasLoadedPreview, setHasLoadedPreview] = useState(false);
    const cardRef = useRef<HTMLDivElement>(null);

    const documentName = document.document_name || t('documents.unnamed', 'Untitled');
    const isVideoDocument = Boolean(document.mime_type && document.mime_type.startsWith('video/'));
    const removeTitle = isVideoDocument
        ? t('documents.removeVideoTitle', 'Detach video')
        : t('documents.removeTitle', 'Detach document');
    const removeMessage = isVideoDocument
        ? t('documents.removeVideoMessage', {
            name: documentName,
            defaultValue: `Are you sure you want to detach the video "${documentName}" from this item?\n\nThis only removes the link — the file will remain in the document library and can be attached to other items.`
        })
        : t('documents.removeMessage', {
            name: documentName,
            defaultValue: `Are you sure you want to detach "${documentName}" from this item?\n\nThis only removes the link — the document will remain in the document library and can be attached to other items.`
        });


    // The background job has not produced the stored preview yet: show the placeholder and do not
    // fall back to the legacy in-request handlers (they load whole files into memory / run ffmpeg).
    const awaitingPreview = isAwaitingPreview(document);
    const previewFileId = document.preview_file_id;
    const previousPreviewFileId = useRef(previewFileId);
    const latestPreviewFileId = useRef(previewFileId);
    latestPreviewFileId.current = previewFileId;

    const loadPreview = async () => {
        // NEW: Try cached preview first (for images, videos, PDFs)
        // Use preview (800x600, preserves aspect ratio) instead of thumbnail (200x200, cropped)
        if (document.preview_file_id) {
            // Use the cached preview endpoint - much faster!
            const previewUrl = `/api/documents/${document.document_id}/preview?t=${Date.now()}`;
            setPreviewContent({ previewImage: previewUrl });
            setHasLoadedPreview(true);
            setIsLoading(false);
            return;
        }

        if (awaitingPreview) {
            setIsLoading(false);
            return;
        }

        // LEGACY: Fall back to old preview generation system for documents without thumbnails
        // Keep legacy preview requests document-scoped so deleted files do not outlive
        // their document records in queued/in-flight preview fetches.
        const identifierForPreview = document.document_id || document.file_id;

        if (!identifierForPreview) {
            console.warn('DocumentStorageCard: No identifier available for preview (document_id or file_id). Document:', document);
            setPreviewContent({
                error: t('documents.previewUnavailableNoId', 'Preview not available (no identifier)')
            });
            setIsLoading(false);
            return;
        }


        // Add to queue to prevent overloading
        previewQueue.add(async () => {
            try {
                setIsLoading(true);
                // Timeout preview generation to prevent indefinite hangs
                const timeoutMs = 15000;
                const preview = await Promise.race([
                    getDocumentPreview(identifierForPreview),
                    new Promise<never>((_, reject) =>
                        setTimeout(() => reject(new Error('Preview generation timed out')), timeoutMs)
                    ),
                ]);
                if (isActionPermissionError(preview)) {
                    throw new Error(preview.permissionError);
                }
                // The stored preview arrived while the legacy request was in flight: prefer it.
                if (latestPreviewFileId.current) {
                    setPreviewContent({ previewImage: `/api/documents/${document.document_id}/preview?t=${Date.now()}` });
                    setHasLoadedPreview(true);
                    return;
                }
                setPreviewContent(preview);
                setHasLoadedPreview(true);
            } catch (error) {
                console.error('Error getting document preview:', error);
                setPreviewContent({
                    error: t('documents.previewLoadFailed', 'Failed to load preview')
                });
            } finally {
                setIsLoading(false);
            }
        });
    };

    // Set up Intersection Observer for lazy loading
    useEffect(() => {
        if (!cardRef.current) return;

        const observer = new IntersectionObserver(
            (entries) => {
                entries.forEach((entry) => {
                    if (entry.isIntersecting) {
                        setIsInView(true);
                    }
                });
            },
            {
                // Start loading when card is 100px away from viewport
                rootMargin: '100px',
                threshold: 0.01
            }
        );

        observer.observe(cardRef.current);

        return () => {
            if (cardRef.current) {
                observer.unobserve(cardRef.current);
            }
        };
    }, []);

    // The stored preview arrives after the card has rendered (background job + list polling).
    // Drop whatever the card showed (placeholder or legacy data:image) and load again.
    // Declared before the load effect so its queued state resets are applied before the load's own
    // setPreviewContent (updates apply in order); the reverse order wipes the freshly loaded image.
    useEffect(() => {
        if (previewFileId && previewFileId !== previousPreviewFileId.current) {
            setPreviewContent({});
            setHasLoadedPreview(false);
        }
        previousPreviewFileId.current = previewFileId;
    }, [previewFileId]);

    // Load preview only when in view and hasn't been loaded yet
    useEffect(() => {
        if (isInView && !hasLoadedPreview && !isLoading) {
            loadPreview();
        }
        // Only depend on isInView, hasLoadedPreview and the stored preview id to prevent unnecessary reloads
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isInView, hasLoadedPreview, document.preview_file_id]);

    // Force refresh preview when forceRefresh prop changes for THIS document
    useEffect(() => {
        if (forceRefresh && forceRefresh > 0 && hasLoadedPreview && isInView) {
            // Clear existing preview and reload
            setPreviewContent({});
            setHasLoadedPreview(false);
            // Add small delay to ensure cache is cleared
            setTimeout(() => {
                loadPreview();
            }, 100);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [forceRefresh]);

    const resetDeleteState = useCallback(() => {
        setShowDeleteConfirmation(false);
        setDeleteValidation(null);
        setIsDeleteValidating(false);
        setIsDeleteProcessing(false);
    }, []);

    const runDeleteValidation = useCallback(async () => {
        setIsDeleteValidating(true);
        try {
            const result = await preCheckDeletion('document', document.document_id);
            setDeleteValidation(result);
        } catch (error) {
            console.error('Error validating document deletion:', error);
            setDeleteValidation({
                canDelete: false,
                code: 'VALIDATION_FAILED',
                message: t('documents.messages.deleteValidationFailed', {
                  defaultValue: 'Failed to validate deletion. Please try again.',
                }),
                dependencies: [],
                alternatives: []
            });
        } finally {
            setIsDeleteValidating(false);
        }
    }, [document.document_id]);

    const handleDelete = async () => {
        if (!onDelete) return;
        setShowDeleteConfirmation(true);
        void runDeleteValidation();
    };

    const confirmDelete = async () => {
        if (!onDelete) return;
        
        try {
            setIsDeleteProcessing(true);
            setIsLoading(true);
            const result = await onDelete(document);
            if (result && 'success' in result && !result.success) {
                setDeleteValidation(result);
                return;
            }
            resetDeleteState();
        } catch (error) {
            console.error('Error deleting document:', error);
            setDeleteValidation({
                canDelete: false,
                code: 'VALIDATION_FAILED',
                message: t('documents.messages.deleteFailed', { defaultValue: 'Failed to delete document' }),
                dependencies: [],
                alternatives: []
            });
        } finally {
            setIsLoading(false);
            setIsDeleteProcessing(false);
        }
    };

    const handleDisassociate = async () => {
        if (!onDisassociate) return;
        setShowDisassociateConfirmation(true);
    };

    const confirmDisassociate = async () => {
        if (!onDisassociate) return;
        
        try {
            setIsLoading(true);
            onDisassociate(document);
        } catch (error) {
            console.error('Error disassociating document:', error);
        } finally {
            setIsLoading(false);
            setShowDisassociateConfirmation(false);
        }
    };

    const handleView = async () => {
        // For in-app documents (no file_id), trigger onClick to open editor instead
        if (!document.file_id) {
            if (onClick) {
                onClick();
            }
            return;
        }
        
        // For images, videos, and PDFs, show in modal
        if (document.mime_type?.startsWith('image/') || 
            document.mime_type?.startsWith('video/') || 
            document.mime_type === 'application/pdf') {
            setShowFullSizeModal(true);
        } else {
            // For other files, download
            const downloadUrl = getDocumentDownloadUrl(document.document_id);
            const filename = document.document_name || 'download';
            try {
                await downloadDocument(downloadUrl, filename, true);
            } catch (error) {
                console.error('Download failed:', error);
            }
        }
    };

    const handleFullSizeView = (e: React.MouseEvent) => {
        e.stopPropagation();
        handleView();
    };

    const getFileIcon = () => {
        if (!document.mime_type) return <File className="w-6 h-6" />;

        if (document.mime_type.startsWith('image/')) {
            return <Image className="w-6 h-6" />;
        }
        if (document.mime_type.startsWith('video/')) {
            return <Video className="w-6 h-6" />;
        }
        if (document.mime_type === 'application/pdf') {
            return <FileType className="w-6 h-6" />;
        }
        if (document.mime_type.includes('spreadsheet') || document.mime_type.includes('excel')) {
            return <FileSpreadsheet className="w-6 h-6" />;
        }
        if (document.mime_type.includes('javascript') || document.mime_type.includes('typescript') || document.mime_type.includes('json')) {
            return <FileCode className="w-6 h-6" />;
        }
        return <FileText className="w-6 h-6" />;
    };

    return (<>
        <ReflectionContainer id={id} label={`Document card - ${document.document_name}`}>
            <div
                ref={cardRef}
                className={`bg-[rgb(var(--color-card))] rounded-lg border border-[rgb(var(--color-border-200))] card-elevated p-card h-full flex flex-col transition-all hover:border-[rgb(var(--color-border-300))] ${(isContentDocument || !document.file_id) ? 'cursor-pointer' : ''
                }`}
                onClick={(isContentDocument || !document.file_id) && onClick ? (e) => {
                    // Prevent click event if it's coming from the delete button
                    if (e.target instanceof Element &&
                        (e.target.closest('button[id^="delete-document"]') ||
                            e.target.closest('button[id^="disassociate-document"]'))) {
                        return;
                    }
                    onClick();
                } : undefined}
                role={(isContentDocument || !document.file_id) ? "button" : undefined}
                tabIndex={(isContentDocument || !document.file_id) ? 0 : undefined}
            >
                <div className="flex-1">
                    <div className="flex items-start justify-between mb-head">
                        <div className="flex-1 min-w-0 mr-2">
                            <div className="flex items-center space-x-toolbar">
                                {getFileIcon()}
                                <h3 className="text-sm font-medium text-[rgb(var(--color-text-900))] truncate">
                                    {document.document_name}
                                </h3>
                            </div>
                            <p className="mt-1 text-xs text-[rgb(var(--color-text-500))] truncate">
                                {document.created_by_full_name || (document.created_by
                                    ? t('documents.card.userWithId', {
                                      id: document.created_by.substring(0, 8),
                                      defaultValue: 'User {{id}}...',
                                    })
                                    : t('documents.card.unknownUser', { defaultValue: 'Unknown user' }))}
                                {document.entered_at && (
                                    <span className="ml-1">
                                        • {formatDate(document.entered_at)}
                                    </span>
                                )}
                                {!document.entered_at && document.updated_at && (
                                    <span className="ml-1">
                                        • {formatDate(document.updated_at)}
                                    </span>
                                )}
                            </p>
                            {document.type_name && (
                                <p className="mt-fact text-xs text-[rgb(var(--color-text-500))] truncate">
                                    {t('documents.card.type', {
                                      type: document.type_name,
                                      defaultValue: 'Type: {{type}}',
                                    })}
                                </p>
                            )}
                            {(productImage === 'chosen' || productImage === 'default') && (
                                <Badge variant="success" size="sm" className="mt-2">
                                    {t('documents.productImage.current', 'Product image')}
                                </Badge>
                            )}
                            {showVisibilityControls && (
                                <div className="mt-2 flex items-center gap-toolbar">
                                    <span
                                        className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${
                                            document.is_client_visible && document.comment_attachment_is_public !== false
                                                ? 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300'
                                                : 'bg-gray-100 text-gray-700 dark:bg-[rgb(var(--color-border-100))] dark:text-[rgb(var(--color-text-600))]'
                                        }`}
                                    >
                                        {document.is_client_visible && document.comment_attachment_is_public !== false
                                            ? t('documents.visibility.clientVisible', 'Client visible')
                                            : t('documents.visibility.internalOnly', 'Internal')}
                                    </span>
                                    {onToggleVisibility && (
                                        <div onClick={(e) => e.stopPropagation()}>
                                            <VisibilityToggle
                                                id={`document-card-visibility-${document.document_id}`}
                                                isClientVisible={Boolean(document.is_client_visible && document.comment_attachment_is_public !== false)}
                                                onToggle={(nextValue) => {
                                                    void onToggleVisibility(document, nextValue);
                                                }}
                                                disabled={document.comment_attachment_is_public === false || isVisibilityUpdating || isLoading}
                                            />
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>

                    <div className="space-y-fact">
                        {document.mime_type && (
                            <p className="text-xs text-[rgb(var(--color-text-500))]">
                                {document.mime_type}
                            </p>
                        )}

                        {document.file_size && (
                            <p className="text-xs text-[rgb(var(--color-text-500))]">
                                {t('documents.card.size', {
                                  size: formatNumber(document.file_size / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
                                  defaultValue: 'Size: {{size}} KB',
                                })}
                            </p>
                        )}
                    </div>

                    {/* Preview Content */}
                    {!isInView ? (
                        <div className="mt-block flex justify-center h-48 items-center bg-gray-50 dark:bg-[rgb(var(--color-border-50))] rounded">
                            <span className="text-sm text-gray-400 dark:text-[rgb(var(--color-text-400))]">{t('status.loading', {
                              defaultValue: 'Loading...',
                            })}</span>
                        </div>
                    ) : isLoading ? (
                        <div className="mt-block flex justify-center">
                            <Spinner size="sm" />
                        </div>
                    ) : awaitingPreview && !previewContent.previewImage ? (
                        <div
                            className="mt-block flex justify-center h-48 items-center bg-gray-50 dark:bg-[rgb(var(--color-border-50))] rounded"
                            data-testid="document-preview-placeholder"
                        >
                            <Image className="w-8 h-8 text-gray-400 dark:text-[rgb(var(--color-text-400))]" />
                        </div>
                    ) : previewContent.error ? (
                        <div className="mt-block flex items-center space-x-toolbar text-[rgb(var(--color-text-500))]">
                            <EyeOff className="w-4 h-4" />
                            <p className="text-sm">{t('documents.previewUnavailable', 'Preview unavailable')}</p>
                        </div>
                    ) : (
                        <div className="mt-block preview-container">
                            {/* For videos, show FFmpeg thumbnail if available, otherwise show video preview */}
                            {document.mime_type?.startsWith('video/') && !previewContent.previewImage ? (
                                <VideoPreviewComponent
                                    fileId={document.file_id || ''}
                                    mimeType={document.mime_type || ''}
                                    fileName={document.document_name}
                                    onClick={handleFullSizeView}
                                />
                            ) : previewContent.previewImage ? (
                                (() => {
                                    // Only allow click-to-preview for files that can be displayed in a modal
                                    const isPreviewableInModal = document.mime_type?.startsWith('image/') ||
                                                                  document.mime_type?.startsWith('video/') ||
                                                                  document.mime_type === 'application/pdf';
                                    // Invert non-photo previews in dark mode so white backgrounds become dark
                                    const isPhoto = document.mime_type?.startsWith('image/') || document.mime_type?.startsWith('video/');
                                    const invertClass = isPhoto ? '' : 'dark:invert dark:hue-rotate-180';
                                    return (
                                        <div className="relative group">
                                            <img
                                                src={previewContent.previewImage}
                                                alt={document.document_name}
                                                className={`max-w-full h-auto rounded-md border border-[rgb(var(--color-border-200))] ${invertClass} ${isPreviewableInModal ? 'cursor-pointer transition-opacity group-hover:opacity-75' : ''}`}
                                                style={{ maxHeight: '200px', objectFit: 'contain' }}
                                                onClick={isPreviewableInModal ? handleFullSizeView : undefined}
                                                role={isPreviewableInModal ? "button" : undefined}
                                                tabIndex={isPreviewableInModal ? 0 : undefined}
                                            />
                                            {isPreviewableInModal && (
                                                <div
                                                    className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
                                                    onClick={handleFullSizeView}
                                                >
                                                    <div className="bg-black bg-opacity-50 text-white p-2 rounded-full pointer-events-none">
                                                        <Eye className="w-6 h-6" />
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    );
                                })()
                            ) : previewContent.content ? (
                                <div
                                    className="text-sm text-[rgb(var(--color-text-700))] max-h-[200px] overflow-hidden p-tile rounded-md bg-[rgb(var(--color-border-50))] border border-[rgb(var(--color-border-200))]"
                                    style={{
                                        display: '-webkit-box',
                                        WebkitLineClamp: '8',
                                        WebkitBoxOrient: 'vertical',
                                        whiteSpace: 'pre-wrap'
                                    }}
                                    dangerouslySetInnerHTML={{ __html: previewContent.content || '' }}
                                />
                            ) : null}
                        </div>
                    )}
                </div>

                {!hideActions && (() => {
                    const isTextDocument = document.type_name === 'text/plain' ||
                                           document.type_name === 'text/markdown' ||
                                           (!document.type_name && !document.file_id);
                    const isPdfTarget = isTextDocument;

                    return (
                    <div className="mt-block pt-block flex flex-row flex-wrap gap-1 justify-end border-t border-[rgb(var(--color-border-100))]">
                        <Tooltip content={isPdfTarget ? t('documents.downloadAsPdf', 'Download as PDF') : t('documents.download', 'Download')}>
                            <Button
                                id={`download-document-${document.document_id}-button`}
                                variant="ghost"
                                size="sm"
                                onClick={async (e) => {
                                    e.stopPropagation();

                                    let downloadUrl = '#';
                                    if (isPdfTarget) {
                                        downloadUrl = `/api/documents/download/${document.document_id}?format=pdf`;
                                    } else if (document.document_id) {
                                        downloadUrl = `/api/documents/download/${document.document_id}`;
                                    }

                                    if (downloadUrl !== '#') {
                                        const filename = isPdfTarget ?
                                            `${document.document_name || 'document'}.pdf` :
                                            (document.document_name || 'download');
                                        try {
                                            await downloadDocument(downloadUrl, filename, true);
                                        } catch (error) {
                                            console.error('Download failed:', error);
                                        }
                                    }
                                }}
                                disabled={isDeleteProcessing}
                                className="text-[rgb(var(--color-text-600))] hover:text-[rgb(var(--color-text-900))] hover:bg-[rgb(var(--color-border-100))] p-1.5"
                            >
                                <Download className="w-4 h-4" />
                            </Button>
                        </Tooltip>
                        {isTextDocument && (
                            <Tooltip content={t('documents.downloadAsMarkdown', 'Download as Markdown')}>
                                <Button
                                    id={`download-document-${document.document_id}-markdown-button`}
                                    variant="ghost"
                                    size="sm"
                                    onClick={async (e) => {
                                        e.stopPropagation();
                                        if (!document.document_id) return;
                                        const downloadUrl = `/api/documents/download/${document.document_id}?format=markdown`;
                                        const filename = `${document.document_name || 'document'}.md`;
                                        try {
                                            await downloadDocument(downloadUrl, filename, true);
                                        } catch (error) {
                                            console.error('Markdown download failed:', error);
                                        }
                                    }}
                                    disabled={isDeleteProcessing}
                                    className="text-[rgb(var(--color-text-600))] hover:text-[rgb(var(--color-text-900))] hover:bg-[rgb(var(--color-border-100))] p-1.5"
                                >
                                    <FileText className="w-4 h-4" />
                                </Button>
                            </Tooltip>
                        )}
                        {onUseAsProductImage && (productImage === 'available' || productImage === 'default') && (
                            <Tooltip content={t('documents.productImage.use', 'Use as product image')}>
                                <Button
                                    id={`use-as-product-image-${document.document_id}-button`}
                                    variant="ghost"
                                    size="sm"
                                    aria-label={t('documents.productImage.use', 'Use as product image')}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        void onUseAsProductImage(document);
                                    }}
                                    disabled={isDeleteProcessing}
                                    className="text-[rgb(var(--color-text-600))] hover:text-[rgb(var(--color-primary-600))] hover:bg-[rgb(var(--color-primary-500)/0.1)] p-1.5"
                                >
                                    <ImagePlus className="w-4 h-4" />
                                </Button>
                            </Tooltip>
                        )}
                        {onShare && (
                            <Tooltip content={t('documents.share', 'Share')}>
                                <Button
                                    id={`share-document-${document.document_id}-button`}
                                    variant="ghost"
                                    size="sm"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        onShare(document);
                                    }}
                                    disabled={isDeleteProcessing}
                                    className="text-[rgb(var(--color-text-600))] hover:text-blue-600 hover:bg-blue-500/10 p-1.5"
                                >
                                    <Share2 className="w-4 h-4" />
                                </Button>
                            </Tooltip>
                        )}
                        {showDisassociate && onDisassociate && (
                            <Tooltip content={t('documents.detach', 'Detach')}>
                                <Button
                                    id={`disassociate-document-${document.document_id}-button`}
                                    variant="ghost"
                                    size="sm"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        handleDisassociate();
                                    }}
                                    disabled={isDeleteProcessing}
                                    className="text-[rgb(var(--color-text-600))] hover:text-orange-600 hover:bg-orange-500/10 p-1.5"
                                >
                                    <Unlink className="w-4 h-4" />
                                </Button>
                            </Tooltip>
                        )}
                        {showMove && onMove && (
                            <Tooltip content={t('documents.move', 'Move')}>
                                <Button
                                    id={`move-document-${document.document_id}-button`}
                                    variant="ghost"
                                    size="sm"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        onMove(document);
                                    }}
                                    disabled={isDeleteProcessing}
                                    className="text-[rgb(var(--color-text-600))] hover:text-[rgb(var(--color-primary-600))] hover:bg-[rgb(var(--color-primary-500)/0.1)] p-1.5"
                                >
                                    <FolderInput className="w-4 h-4" />
                                </Button>
                            </Tooltip>
                        )}
                        {onDelete && (
                            <Tooltip content={t('documents.deletePermanently', 'Delete permanently')}>
                                <Button
                                    id={`delete-document-${document.document_id}-button`}
                                    variant="ghost"
                                    size="sm"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        handleDelete();
                                    }}
                                    disabled={isDeleteProcessing}
                                    className="text-[rgb(var(--color-text-600))] hover:text-red-600 hover:bg-red-500/10 p-1.5"
                                >
                                    <Trash2 className="w-4 h-4" />
                                </Button>
                            </Tooltip>
                        )}
                    </div>
                    );
                })()}
            </div>
        </ReflectionContainer>
        <DeleteEntityDialog
            id={`${id}-delete-confirmation`}
            isOpen={showDeleteConfirmation}
            onClose={resetDeleteState}
            onConfirmDelete={confirmDelete}
            entityName={documentName}
            confirmationMessage={productImage && t('documents.productImage.deleteMessage', {
                defaultValue: 'Are you sure you want to delete "{{name}}"? This action cannot be undone. Quotes that already use this picture keep showing it.',
                name: documentName
            })}
            validationResult={deleteValidation}
            isValidating={isDeleteValidating}
            isDeleting={isDeleteProcessing}
        />

        {/* Disassociate Confirmation Dialog */}
        {
            onDisassociate && (
                <ConfirmationDialog
                    id={`${id}-disassociate-confirmation`}
                    isOpen={showDisassociateConfirmation}
                    onClose={() => setShowDisassociateConfirmation(false)}
                    onConfirm={confirmDisassociate}
                    title={removeTitle}
                    message={removeMessage}
                    confirmLabel={t('documents.detach', 'Detach')}
                    cancelLabel={t('common.cancel', 'Cancel')}
                    isConfirming={isLoading}
                />
            )
        }

        {/* Full Size View Modal */}
        {showFullSizeModal && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-75" onClick={() => setShowFullSizeModal(false)}>
                <div className={`relative bg-white dark:bg-[rgb(var(--color-card))] rounded-lg shadow-xl overflow-hidden ${
                    document.mime_type === 'application/pdf' 
                        ? 'w-[95vw] max-w-6xl h-[90vh]' 
                        : 'max-w-[90vw] max-h-[90vh]'
                }`}>
                    <div className="absolute top-4 right-4 z-10">
                        <Button
                            id={`${id}-close-modal-button`}
                            variant="ghost"
                            size="sm"
                            onClick={() => setShowFullSizeModal(false)}
                            className="bg-black bg-opacity-50 text-white hover:bg-opacity-75 rounded-full p-2"
                        >
                            <X className="w-4 h-4" />
                        </Button>
                    </div>
                    <div className="p-card">
                        <h3 className="text-lg font-semibold mb-head text-[rgb(var(--color-text-900))]">
                            {document.document_name}
                        </h3>
                        <div className="flex justify-center items-center" onClick={(e) => e.stopPropagation()}>
                            {document.mime_type?.startsWith('image/') ? (
                                <img
                                    src={`/api/documents/view/${document.document_id}`}
                                    alt={document.document_name}
                                    className="max-w-full max-h-[70vh] object-contain"
                                />
                            ) : document.mime_type?.startsWith('video/') ? (
                                <VideoModalComponent 
                                    fileId={document.file_id || ''}
                                    documentId={document.document_id}
                                    mimeType={document.mime_type || ''}
                                    fileName={document.document_name}
                                />
                            ) : document.mime_type === 'application/pdf' ? (
                                <iframe
                                    src={`/api/documents/view/${document.document_id}`}
                                    className="w-full border-0"
                                    style={{ height: 'calc(90vh - 120px)', width: '100%' }}
                                    title={document.document_name}
                                />
                            ) : (
                                <div className="text-center p-empty">
                                    <p className="text-[rgb(var(--color-text-500))]">{t('documents.previewUnavailable', 'Preview unavailable')}</p>
                                    <Button
                                        id={`${id}-download-modal-button`}
                                        onClick={async () => {
                                            const downloadUrl = getDocumentDownloadUrl(document.document_id);
                                            const filename = document.document_name || 'download';
                                            try {
                                                await downloadDocument(downloadUrl, filename, true);
                                            } catch (error) {
                                                console.error('Download failed:', error);
                                            }
                                        }}
                                        className="mt-block"
                                    >
                                        <Download className="w-4 h-4 mr-toolbar" />
                                        {t('documents.downloadFile', 'Download file')}
                                    </Button>
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            </div>
        )}
        </>
    );
}

// Memoize the component to prevent unnecessary re-renders
// Only re-render if document, forceRefresh, or callback props change
const DocumentStorageCard = memo(DocumentStorageCardComponent, (prevProps, nextProps) => {
    return (
        prevProps.document.document_id === nextProps.document.document_id &&
        prevProps.forceRefresh === nextProps.forceRefresh &&
        prevProps.onDelete === nextProps.onDelete &&
        prevProps.onDisassociate === nextProps.onDisassociate &&
        prevProps.onMove === nextProps.onMove &&
        prevProps.onClick === nextProps.onClick &&
        prevProps.hideActions === nextProps.hideActions &&
        prevProps.showDisassociate === nextProps.showDisassociate &&
        prevProps.showMove === nextProps.showMove &&
        prevProps.isContentDocument === nextProps.isContentDocument &&
        prevProps.onShare === nextProps.onShare &&
        prevProps.productImage === nextProps.productImage &&
        prevProps.onUseAsProductImage === nextProps.onUseAsProductImage &&
        prevProps.showVisibilityControls === nextProps.showVisibilityControls &&
        prevProps.onToggleVisibility === nextProps.onToggleVisibility &&
        prevProps.isVisibilityUpdating === nextProps.isVisibilityUpdating &&
        prevProps.document.comment_attachment_is_public === nextProps.document.comment_attachment_is_public &&
        prevProps.document.is_client_visible === nextProps.document.is_client_visible &&
        // Background preview generation fills these in after the card first rendered.
        prevProps.document.preview_file_id === nextProps.document.preview_file_id &&
        prevProps.document.thumbnail_file_id === nextProps.document.thumbnail_file_id &&
        prevProps.document.preview_generated_at === nextProps.document.preview_generated_at
    );
});

export default DocumentStorageCard;
