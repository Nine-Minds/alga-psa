'use client';

import useSWR from 'swr';
import { useState, useCallback } from 'react';
import { getContactGroupNoteContent, saveContactGroupNote } from '@alga-psa/clients/actions';
import { toast } from 'react-hot-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

type PartialBlock = unknown;
const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

/**
 * BlockNote notes for a contact group (contact_groups.notes_document_id).
 * Mirrors useContactNotes; the group's first save creates the notes document.
 */
export function useContactGroupNotes(groupId: string) {
  const { t } = useTranslation('msp/contacts');
  const { data: noteContent, error, isLoading, mutate: mutateNotes } = useSWR(
    groupId ? ['group', groupId, 'notes'] : null,
    async ([_, id]) => {
      const result = await getContactGroupNoteContent(id);
      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }
      return result;
    }
  );

  const [isSaving, setIsSaving] = useState(false);

  const saveNote = useCallback(
    async (blockData: PartialBlock) => {
      if (!groupId) return;

      try {
        setIsSaving(true);
        const payload = typeof blockData === 'string' ? blockData : JSON.stringify(blockData);

        const result = await saveContactGroupNote(groupId, payload);
        if (isReturnedActionError(result)) {
          throw new Error(getErrorMessage(result));
        }

        await mutateNotes();

        toast.success(t('contactGroupDetail.notes.saveSuccess', 'Notes saved'));
      } catch (err) {
        console.error('Error saving group notes:', err);
        toast.error(getErrorMessage(err) || t('contactGroupDetail.notes.saveFailed', 'Failed to save notes'));
        throw err;
      } finally {
        setIsSaving(false);
      }
    },
    [groupId, mutateNotes, t]
  );

  return {
    noteContent: noteContent?.blockData,
    noteDocument: noteContent?.document,
    lastUpdated: noteContent?.lastUpdated,
    isLoading,
    error,
    saveNote,
    refresh: mutateNotes,
    isSaving,
  };
}
