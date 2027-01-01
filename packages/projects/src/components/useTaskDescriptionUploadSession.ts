'use client';

import { useRef, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { generateUUID } from '@alga-psa/core';
import { useRichTextUploadSession } from '@alga-psa/ui/editor/useRichTextUploadSession';
import { useProjectDataSource } from '../context/ProjectDataSourceContext';
import type { TaskDescriptionUploadScope } from '@shared/lib/taskDescriptionUploadSession';

/** Description drafts can precede the task; a session ID is never a task ID. */
export function useTaskDescriptionUploadSession(
  phaseId: string, taskId: string | undefined, userId: string, editable: boolean, onDiscard: () => void,
) {
  const { t } = useTranslation('features/tickets');
  const { descriptionUploads } = useProjectDataSource();
  const [scope] = useState(() => ({ sessionId: generateUUID(), phaseId, ...(taskId ? { taskId } : {}) }));
  // Keep the editor identity stable while rotating server sessions after a
  // committed save. Old sessions still own unused uploads until cleanup succeeds.
  const drafts = useRef<Array<{ scope: TaskDescriptionUploadScope; attempted: boolean; pending: number }>>([{ scope, attempted: false, pending: 0 }]);
  const deletingTask = useRef(false);
  const committed = useRef<string | null>(null);
  const preparation = useRef(Promise.resolve());
  const discardSessions = async () => {
    const result = { deletedDocumentIds: [] as string[], failures: [] as Array<{ documentId: string; reason: string }> };
    if (descriptionUploads) for (const draft of drafts.current) {
      if (!draft.attempted) continue;
      const cleanup = await descriptionUploads.discard(draft.scope);
      result.deletedDocumentIds.push(...cleanup.deletedDocumentIds);
      result.failures.push(...cleanup.failures);
      if (deletingTask.current && !cleanup.failures.length) draft.attempted = false;
    }
    return result;
  };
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
      if (deletingTask.current) throw new Error('Task deletion is in progress');
      // Serialize preparation so simultaneous pastes share the same new session.
      let draft = drafts.current[drafts.current.length - 1];
      const ready = preparation.current.then(async () => {
        draft = drafts.current[drafts.current.length - 1];
        if (!draft.attempted && !draft.pending && committed.current && draft.scope.taskId !== committed.current) {
          // A rejected upload may already have registered an empty server session.
          draft.scope = { ...draft.scope, sessionId: generateUUID(), taskId: committed.current };
        }
        if (draft.attempted || draft.pending) {
          const status = await descriptionUploads.status(draft.scope);
          if (status.state === 'discarded') throw new Error('These description images were discarded. Reopen the task to continue.');
          if (status.state === 'saved' && status.taskId) {
            committed.current = status.taskId;
            draft = { scope: { ...scope, sessionId: generateUUID(), taskId: status.taskId }, attempted: false, pending: 0 };
            drafts.current.push(draft);
          }
        }
        draft.pending += 1;
      });
      preparation.current = ready.catch(() => {});
      await ready;
      try {
        const result = await descriptionUploads.upload(formData, { ...draft.scope, userId: params.userId });
        if ('success' in result && result.success) draft.attempted = true;
        return result;
      } catch (error) {
        // Retain ownership if the server may have stored an image before a lost response.
        draft.attempted = true;
        throw error;
      } finally {
        draft.pending -= 1;
      }
    } : undefined,
    deleteDraftUploadsAction: discardSessions,
    onDiscard,
  });
  return {
    ...session,
    isBusy: session.isUploading || session.isDeletingDraftImages || isReconciling,
    hasPendingWork: () => session.hasPendingWork() || reconciling.current,
    prepareForTaskDeletion: async () => {
      // Drain late uploads and finish authorized cleanup while the task still exists.
      // Keep the editor closed to new pastes until deletion succeeds or is retried.
      deletingTask.current = true;
      return await session.discardWithoutClosing() === true;
    },
    recordSavedTask: (savedTaskId: string) => { committed.current = savedTaskId; },
    saveArgs: (): [] | [TaskDescriptionUploadScope] => {
      const draft = drafts.current[drafts.current.length - 1];
      return draft.attempted ? [draft.scope] : [];
    },
    // Check the durable session before retrying a save whose response may have been lost.
    committedTaskId: async () => {
      const draft = drafts.current[drafts.current.length - 1];
      if (!draft.attempted || !descriptionUploads) return committed.current;
      const status = await descriptionUploads.status(draft.scope);
      if (status.state === 'discarded') throw new Error('These description images were discarded. Reopen the task to continue.');
      if (status.state === 'saved') committed.current = status.taskId;
      return committed.current;
    },
    reconcileSaved: async () => {
      const draft = drafts.current.findLast(candidate => candidate.attempted);
      if (!draft || !descriptionUploads) return;
      reconciling.current = true;
      setIsReconciling(true);
      try {
        const status = await descriptionUploads.status(draft.scope);
        if (status.state !== 'saved') throw new Error('The task save could not be confirmed. Please retry.');
        committed.current = status.taskId;
        const result = await discardSessions();
        if (result.failures.length) throw new Error('Task saved, but unused images could not be cleaned up. Please retry.');
        session.resetDraftTracking();
      } finally {
        reconciling.current = false;
        setIsReconciling(false);
      }
    },
  };
}
