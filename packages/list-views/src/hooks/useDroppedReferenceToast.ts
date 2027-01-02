'use client';

import { useCallback } from 'react';
import { toast } from 'react-hot-toast';
import type { ListViewDroppedReference } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export function useDroppedReferenceToast() {
  const { t } = useTranslation('common');
  return useCallback((
    name: string,
    dropped: readonly ListViewDroppedReference[],
    /** What the screen calls a field. A field without a label is named as stored. */
    labels: Readonly<Record<string, string>> = {},
  ) => {
    if (dropped.length === 0) return;
    toast(t('listViews.toasts.droppedReferences', {
      defaultValue: 'Some items in "{{name}}" no longer exist and were skipped: {{fields}}',
      name,
      fields: dropped.map(({ field }) => labels[field] ?? field).join(', '),
    }));
  }, [t]);
}
