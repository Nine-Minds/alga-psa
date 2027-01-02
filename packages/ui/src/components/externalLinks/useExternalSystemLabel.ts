'use client';

import { useCallback } from 'react';
import { PSA_IMPORT_EXTERNAL_SYSTEM_KEY } from '@alga-psa/types';
import { useTranslation } from '../../lib/i18n/client';

/** System names are proper nouns, except the one that stands for the PSA a workspace was migrated from. */
export function useExternalSystemLabel(): (systemKey: string, label: string) => string {
  const { t } = useTranslation('features/tickets');
  return useCallback(
    (systemKey, label) =>
      systemKey === PSA_IMPORT_EXTERNAL_SYSTEM_KEY ? t('externalLinks.previousPsa', 'Previous PSA') : label,
    [t],
  );
}
