'use client';

import { useCallback, useRef } from 'react';
import { useDroppedReferenceToast } from '@alga-psa/list-views/hooks/useDroppedReferenceToast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export interface DroppedActivityReference {
  /** The filter, as a saved view names it. */
  field: string;
  /** What is gone. */
  ids: string[];
}

export type DroppedActivityReport = (
  name: string,
  dropped: readonly DroppedActivityReference[],
  /** The person asked for this view, so say it even if it was said before. */
  options?: { again?: boolean },
) => void;

const TAG_FIELDS: readonly string[] = ['ticketTags', 'taskTags'];

/**
 * One opening of User activities can find the same deleted tag twice: in the remembered filters
 * and in the view they came from, or again when a view is applied anew. It is said once.
 */
export function useDroppedActivityReport(): DroppedActivityReport {
  const { t } = useTranslation('msp/user-activities');
  const toastDropped = useDroppedReferenceToast();
  const told = useRef(new Set<string>());

  return useCallback((name, dropped, { again = false } = {}) => {
    const fresh = dropped
      .map(({ field, ids }) => ({
        field,
        ids: again || !TAG_FIELDS.includes(field) ? ids : ids.filter((id) => !told.current.has(id)),
      }))
      .filter(({ ids }) => ids.length > 0);
    fresh.forEach(({ ids }) => ids.forEach((id) => told.current.add(id)));
    toastDropped(name, fresh.map(({ field, ids }) => ({ field, count: ids.length })), {
      ticketTags: t('filters.names.ticketTags', { defaultValue: 'Ticket tags' }),
      taskTags: t('filters.names.taskTags', { defaultValue: 'Task tags' }),
    });
  }, [toastDropped, t]);
}
