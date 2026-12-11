'use client';

import { useRef, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { generateUUID } from '@alga-psa/core';
import { useRichTextUploadSession } from '@alga-psa/ui/editor/useRichTextUploadSession';
import { useProjectDataSource } from '../context/ProjectDataSourceContext';

/** Description drafts can precede the task; a session ID is never a task ID. */
export function useTaskDescriptionUploadSession(
  phaseId: string, taskId: string | undefined, userId: string, editable: boolean, onDiscard: () => void,
) {
  const { t } = useTranslation('features/tickets');
  const { descriptionUploads } = useProjectDataSource();
  const [scope] = useState(() => ({ sessionId: generateUUID(), phaseId, ...(taskId ? { taskId } : {}) }));
  const attempted = useRef(false);
  const [isReconciling, setIsReconciling] = useState(false);
  const reconciling = useRef(false);
  const session = useRichTextUploadSession({
    componentLabel: 'TaskDescription',
    translate: (key, options) => t(key, options),
    scope: { entityType: 'project_task', entityId: scope.sessionId },
    userId,
    trackDraftUploads: true,
    strictDraftLifecycle: true,
    uploadsRestricted: !descriptionUploads || !editable,
    uploadDocumentAction: descriptionUploads ? async (formData, params) => {
      try {
        const result = await descriptionUploads.upload(formData, { ...scope, userId: params.userId });
        if (result && 'success' in result && result.success) attempted.current = true;
        return result;
      } catch (error) {
        // The server may have stored the image before the connection was lost.
        attempted.current = true;
        throw error;
      }
    } : undefined,
    deleteDraftUploadsAction: () => attempted.current && descriptionUploads
      ? descriptionUploads.discard(scope)
      : Promise.resolve({ deletedDocumentIds: [], failures: [] }),
    onDiscard,
  });
  return {
    ...session,
    isBusy: session.isUploading || session.isDeletingDraftImages || isReconciling,
    hasPendingWork: () => session.hasPendingWork() || reconciling.current,
    saveArgs: (): [] | [typeof scope] => attempted.current ? [scope] : [],
    // Check the durable session before retrying a save whose response may have been lost.
    committedTaskId: async () => {
      if (!attempted.current || !descriptionUploads) return null;
      const status = await descriptionUploads.status(scope);
      if (status.state === 'discarded') throw new Error('These description images were discarded. Reopen the task to continue.');
      return status.state === 'saved' ? status.taskId : null;
    },
    reconcileSaved: async () => {
      if (!attempted.current || !descriptionUploads) return;
      reconciling.current = true;
      setIsReconciling(true);
      try {
        const status = await descriptionUploads.status(scope);
        if (status.state !== 'saved') throw new Error('The task save could not be confirmed. Please retry.');
        const result = await descriptionUploads.discard(scope);
        if (result.failures.length) throw new Error('Task saved, but unused images could not be cleaned up. Please retry.');
        session.resetDraftTracking();
      } finally {
        reconciling.current = false;
        setIsReconciling(false);
      }
    },
  };
}
