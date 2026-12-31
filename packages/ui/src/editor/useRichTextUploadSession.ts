'use client';

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { isActionPermissionError } from '../lib/errorHandling';
import { toast } from 'react-hot-toast';
import {
  createClipboardImageFilename,
  renameClipboardImageForUpload,
  validateClipboardImageFile,
  type ClipboardImageValidation,
} from './clipboardImageUtils';
import { resolveDocumentViewUrl as resolveDefaultDocumentViewUrl } from './documentViewUrl';

export type RichTextUploadScope =
  | { entityType: 'ticket'; entityId: string }
  | { entityType: 'project_task'; entityId: string };

export interface RichTextDraftClipboardImage {
  documentId: string;
  fileId: string;
  name: string;
  url: string;
}

interface UseRichTextUploadSessionOptions {
  componentLabel: string;
  commentAttachments?: boolean;
  /** Session-owned images must drain late uploads and retain failed cleanup entries. */
  strictDraftLifecycle?: boolean;
  scope?: RichTextUploadScope | null;
  userId?: string | null;
  trackDraftUploads: boolean;
  uploadsRestricted?: boolean;
  onDocumentsChanged?: () => Promise<void> | void;
  onDiscard: () => void;
  uploadDocumentAction?: (
    formData: FormData,
    params: { userId: string; ticketId?: string; projectTaskId?: string }
  ) => Promise<any>;
  resolveDocumentViewUrl?: (document: { document_id?: string; file_id?: string }) => string;
  deleteDraftUploadsAction?: (input: {
    scope: RichTextUploadScope;
    documentIds: string[];
  }) => Promise<{ deletedDocumentIds: string[]; failures: Array<{ documentId: string; reason: string }> }>;
  discardCommentAttachmentDraftsAction?: (input: { ticketId: string; documentIds: string[] }) => Promise<{ deletedDocumentIds: string[]; failures: Array<{ documentId: string; reason: string }> }>;
  translate?: (key: string, options?: Record<string, unknown>) => string;
  toastApi?: Pick<typeof toast, 'error' | 'success'>;
}

export function useRichTextUploadSession({
  componentLabel,
  commentAttachments = false,
  strictDraftLifecycle = false,
  scope,
  userId,
  trackDraftUploads,
  uploadsRestricted = false,
  onDocumentsChanged,
  onDiscard,
  uploadDocumentAction,
  resolveDocumentViewUrl,
  deleteDraftUploadsAction,
  discardCommentAttachmentDraftsAction,
  translate = (_key, options) => String(options?.defaultValue ?? _key),
  toastApi = toast,
}: UseRichTextUploadSessionOptions) {
  const [showDraftCancelDialog, setShowDraftCancelDialog] = useState(false);
  const [isDeletingDraftImages, setIsDeletingDraftImages] = useState(false);
  // Each visit owns its pending promises and draft IDs, even when a task is reopened
  // while its previous editor is still waiting for an upload to finish.
  const session = useMemo(() => ({
    uploads: [] as RichTextDraftClipboardImage[],
    pending: new Set<Promise<string>>(),
    cancelling: false,
    sequence: 0,
  }), [scope?.entityType, scope?.entityId]);
  const [, refreshSession] = useReducer((n: number) => n + 1, 0);
  const draftClipboardImages = session.uploads;
  const pendingUploads = session.pending.size;
  const resetDraftTracking = useCallback(() => {
    session.uploads = [];
    session.cancelling = false;
    session.sequence = 0;
    refreshSession();
  }, [session]);

  const refreshDocuments = useCallback(async () => {
    if (!onDocumentsChanged) {
      return;
    }

    try {
      await Promise.resolve(onDocumentsChanged());
    } catch (refreshError) {
      console.error(`[${componentLabel}] Failed to refresh documents after clipboard upload`, {
        scope,
        userId,
        error: refreshError,
      });
    }
  }, [componentLabel, onDocumentsChanged, scope, userId]);

  const performUpload = useCallback(
    async (file: File): Promise<string> => {
      const uploadScope = scope;
      if (!uploadScope) {
        throw new Error('Upload scope is required for clipboard image upload.');
      }
      if (!userId) {
        throw new Error('User session is required for clipboard image upload.');
      }

      const validation: ClipboardImageValidation = commentAttachments && !file.type.startsWith('image/') ? { valid: true } : validateClipboardImageFile(file);
      if (!validation.valid) {
        console.warn(`[${componentLabel}] Clipboard upload rejected by validation`, {
          scope: uploadScope,
          userId,
          mimeType: file.type,
          sizeBytes: file.size,
          reason: validation.error,
        });
        // The editor shows this message to the user.
        throw new Error(validation.reason === 'tooLarge'
          ? translate('quickAdd.clipboardImageTooLarge', { defaultValue: validation.error, limit: validation.limitMb })
          : translate('quickAdd.clipboardNotAnImage', { defaultValue: validation.error }));
      }

      const sequence = (session.sequence += 1);
      const timestamp = new Date();
      const renamedFile = !file.type.startsWith('image/') ? file : renameClipboardImageForUpload({
        file,
        timestamp,
        sequence,
      });

      const formData = new FormData();
      formData.append('file', renamedFile);
      if (commentAttachments) formData.append('commentAttachmentDraft', 'true');

      if (!uploadDocumentAction) throw new Error('A document upload action is required for rich-text uploads.');
      const uploadResult = await uploadDocumentAction(formData, {
        userId,
        ...(uploadScope.entityType === 'ticket' ? { ticketId: uploadScope.entityId } : { projectTaskId: uploadScope.entityId }),
      });

      if (isActionPermissionError(uploadResult)) {
        const reason = uploadResult.permissionError || 'Clipboard image upload failed.';
        console.error(`[${componentLabel}] Clipboard image upload denied: ${reason}`, {
          scope: uploadScope,
          userId,
          sequence,
          fileName: renamedFile.name,
          mimeType: renamedFile.type,
          sizeBytes: renamedFile.size,
        });
        toastApi.error(reason);
        throw new Error(reason);
      }

      if (!uploadResult.success) {
        const reason =
          'error' in uploadResult && typeof uploadResult.error === 'string'
            ? uploadResult.error
            : 'Clipboard image upload failed.';
        console.error(`[${componentLabel}] Clipboard image upload failed: ${reason}`, {
          scope: uploadScope,
          userId,
          sequence,
          fileName: renamedFile.name,
          mimeType: renamedFile.type,
          sizeBytes: renamedFile.size,
          error: 'error' in uploadResult ? uploadResult.error : undefined,
        });
        toastApi.error(reason);
        throw new Error(reason);
      }

      const uploadedDocument = uploadResult.document;
      const fallbackName = createClipboardImageFilename({
        timestamp,
        sequence,
        mimeType: renamedFile.type,
      });
      // LEVERAGE: pattern document-open-url — resolveDocumentViewUrl now routes non-previewable files to /download itself; this local branch re-derives that decision.
      const viewUrl = commentAttachments && !file.type.startsWith('image/')
        ? `/api/documents/download/${uploadedDocument.file_id}`
        : resolveDocumentViewUrl
        ? resolveDocumentViewUrl(uploadedDocument)
        : resolveDefaultDocumentViewUrl(uploadedDocument);

      if (trackDraftUploads || commentAttachments) {
        const tracked = session.uploads;
        if (!tracked.some(item => item.documentId === uploadedDocument.document_id)) {
          session.uploads = [...tracked, {
            documentId: uploadedDocument.document_id,
            fileId: uploadedDocument.file_id || '',
            name: uploadedDocument.document_name || fallbackName,
            url: viewUrl,
          }];
          refreshSession();
        }
      }

      console.info(`[${componentLabel}] Clipboard image uploaded`, {
        scope: uploadScope,
        userId,
        sequence,
        documentId: uploadedDocument.document_id,
        fileId: uploadedDocument.file_id,
        url: viewUrl,
      });

      await refreshDocuments();

      if (session.cancelling) throw new DOMException('Attachment upload canceled', 'AbortError');
      return viewUrl;
    },
    [
      componentLabel,
      commentAttachments,
      refreshDocuments,
      scope,
      session,
      toastApi,
      trackDraftUploads,
      translate,
      uploadDocumentAction,
      resolveDocumentViewUrl,
      userId,
    ]
  );

  const uploadInCurrentSession = async (file: File) => {
    if (session.cancelling) throw new Error('Draft cancellation is in progress');
    const pending = performUpload(file);
    session.pending.add(pending);
    refreshSession();
    try {
      return await pending;
    } finally {
      session.pending.delete(pending);
      refreshSession();
    }
  };
  // BlockNote retains its initial callback. Read the current user and session at paste time.
  const uploadRef = useRef(uploadInCurrentSession);
  uploadRef.current = uploadInCurrentSession;
  const uploadFile = useCallback((file: File) => uploadRef.current(file), []);

  const cleanupUploads = useCallback(async (uploads: RichTextDraftClipboardImage[], targetScope = scope) => {
    if ((!uploads.length && !strictDraftLifecycle) || !targetScope) return { deletedDocumentIds: [], failures: [] };
    const cleanupAction = commentAttachments && targetScope.entityType === 'ticket'
      ? discardCommentAttachmentDraftsAction
      : deleteDraftUploadsAction;
    if (!cleanupAction) throw new Error('A draft upload cleanup action is required.');
    return commentAttachments && targetScope.entityType === 'ticket'
      ? (cleanupAction as NonNullable<typeof discardCommentAttachmentDraftsAction>)(
          { ticketId: targetScope.entityId, documentIds: uploads.map(image => image.documentId) }
        )
      : (cleanupAction as NonNullable<typeof deleteDraftUploadsAction>)(
          { scope: targetScope, documentIds: uploads.map(image => image.documentId) }
        );
  }, [commentAttachments, deleteDraftUploadsAction, discardCommentAttachmentDraftsAction, scope, strictDraftLifecycle]);

  const reconcileDraftUploads = useCallback(async (savedContent: string) => {
    const referencedIds = new Set(Array.from(
      savedContent.matchAll(/(?:\/api\/documents\/(?:view|download)\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi),
      match => match[1].toLowerCase()
    ));
    const tracked = session.uploads;
    const committed = tracked.filter(image => referencedIds.has(image.fileId.toLowerCase()) || referencedIds.has(image.documentId.toLowerCase()));
    const abandoned = tracked.filter(image => !committed.includes(image));
    const completed = new Set(committed.map(image => image.documentId));
    try {
      const result = await cleanupUploads(abandoned);
      result.deletedDocumentIds.forEach(id => completed.add(id));
      if (result.failures.length) toastApi.error('Some unused pasted images could not be cleaned up.');
    } catch (error) {
      console.error(`[${componentLabel}] Failed reconciling saved draft images`, error);
      toastApi.error('Some unused pasted images could not be cleaned up.');
    }
    session.uploads = session.uploads.filter(image => !completed.has(image.documentId));
    session.sequence = 0;
    refreshSession();
  }, [cleanupUploads, componentLabel, session, toastApi]);

  // A parent can dismiss the editor or change tasks without going through its cancel button.
  useEffect(() => {
    session.cancelling = false;
    return () => {
      session.cancelling = true;
      void Promise.allSettled([...session.pending]).then(async () => {
        if (!session.cancelling || (!session.uploads.length && !strictDraftLifecycle)) return;
        try {
          const result = await cleanupUploads(session.uploads, scope);
          if (result.failures.length) console.error(`[${componentLabel}] Failed cleaning drafts after editor dismissal`, result.failures);
        } catch (error) {
          console.error(`[${componentLabel}] Failed cleaning drafts after editor dismissal`, error);
        }
      });
    };
  // A new session is created when the scope identity changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  const requestDiscard = useCallback(() => {
    if (trackDraftUploads && draftClipboardImages.length > 0) {
      setShowDraftCancelDialog(true);
      return;
    }

    resetDraftTracking();
    onDiscard();
  }, [draftClipboardImages.length, onDiscard, resetDraftTracking, trackDraftUploads]);

  const keepDraftClipboardImages = useCallback(() => {
    console.info(`[${componentLabel}] Draft cancel action: keep uploaded clipboard images`, {
      scope,
      imageCount: draftClipboardImages.length,
    });
    setShowDraftCancelDialog(false);
    resetDraftTracking();
    onDiscard();
  }, [componentLabel, draftClipboardImages.length, onDiscard, resetDraftTracking, scope]);

  const deleteTrackedDraftClipboardImages = useCallback(async (closeEditor = true) => {
    if (session.cancelling) return;
    if (commentAttachments || strictDraftLifecycle) {
      session.cancelling = true;
      setIsDeletingDraftImages(true);
      await Promise.allSettled([...session.pending]);
    } else if (pendingUploads > 0) return;
    const tracked = session.uploads;
    if (!scope) {
      toastApi.error('Upload scope is missing for draft image deletion.');
      return;
    }

    if (tracked.length === 0 && !strictDraftLifecycle) {
      setIsDeletingDraftImages(false);
      setShowDraftCancelDialog(false);
      resetDraftTracking();
      if (closeEditor) onDiscard();
      return true;
    }

    setIsDeletingDraftImages(true);
    try {
      const cleanupAction = commentAttachments && scope.entityType === 'ticket'
        ? discardCommentAttachmentDraftsAction
        : deleteDraftUploadsAction;
      if (!cleanupAction) {
        throw new Error('A draft upload cleanup action is required.');
      }
      const result = await (commentAttachments && scope.entityType === 'ticket'
        ? (cleanupAction as NonNullable<typeof discardCommentAttachmentDraftsAction>)({ ticketId: scope.entityId, documentIds: tracked.map(image => image.documentId) })
        : (cleanupAction as NonNullable<typeof deleteDraftUploadsAction>)({
        scope,
        documentIds: tracked.map((image) => image.documentId),
      }));

      const deletedCount = result.deletedDocumentIds.length;
      const failedCount = result.failures.length;

      console.info(`[${componentLabel}] Draft cancel action: delete uploaded clipboard images`, {
        scope,
        requestedCount: draftClipboardImages.length,
        deletedCount,
        failedCount,
        failures: result.failures,
      });

      if (deletedCount > 0) {
      toastApi.success(commentAttachments ? 'Draft attachments removed.' : translate('messages.pastedImagesDeleted', { defaultValue: `Deleted ${deletedCount} pasted images.`, count: deletedCount }));
        await refreshDocuments();
      }
      if (failedCount > 0) {
        toastApi.error(translate('messages.pastedImagesDeleteFailed', { defaultValue: `Could not delete ${failedCount} pasted images.`, count: failedCount }));
        session.uploads = session.uploads.filter(image => !result.deletedDocumentIds.includes(image.documentId));
        refreshSession();
        if (commentAttachments || strictDraftLifecycle) return;
      }

      setShowDraftCancelDialog(false);
      resetDraftTracking();
      if (closeEditor) onDiscard();
      return true;
    } catch (error) {
      console.error(`[${componentLabel}] Failed deleting draft clipboard images:`, error);
      toastApi.error(translate('messages.pastedImagesDeleteFailed', {
        defaultValue: 'Failed to delete pasted images.', count: session.uploads.length,
      }));
    } finally {
      session.cancelling = false;
      setIsDeletingDraftImages(false);
    }
  }, [
    componentLabel,
    deleteDraftUploadsAction,
    discardCommentAttachmentDraftsAction,
    translate,
    pendingUploads,
    commentAttachments,
    strictDraftLifecycle,
    draftClipboardImages,
    onDiscard,
    refreshDocuments,
    resetDraftTracking,
    scope,
    session,
    toastApi,
  ]);

  return {
    draftClipboardImages,
    isUploading: pendingUploads > 0,
    hasPendingWork: () => session.pending.size > 0 || session.cancelling,
    isDeletingDraftImages,
    keepDraftClipboardImages,
    requestDiscard: commentAttachments || strictDraftLifecycle ? async () => { await deleteTrackedDraftClipboardImages(); } : requestDiscard,
    resetDraftTracking,
    reconcileDraftUploads,
    showDraftCancelDialog,
    setShowDraftCancelDialog,
    // Typed as always-present for existing callers, who only hand it to an
    // editor prop; restricted comment editors receive undefined so the editor
    // offers no attachment UI at all.
    uploadFile: (uploadsRestricted ? undefined : uploadFile) as typeof uploadFile,
    deleteTrackedDraftClipboardImages: async () => { await deleteTrackedDraftClipboardImages(); },
    discardWithoutClosing: () => deleteTrackedDraftClipboardImages(false),
  };
}
