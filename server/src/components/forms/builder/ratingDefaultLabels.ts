'use client';

/**
 * Default wording for a rating score, in the author's language.
 *
 * A rating element's labels are *stored text*: whatever fills a blank score is
 * what the client is later shown. Filling it from the English table would hand
 * "Very Poor / Poor / Average" to a German MSP's clients, so every writing
 * path in the designer resolves the defaults through the designer's own
 * namespace first and only falls back to English when a key is missing.
 */
import { useCallback } from 'react';
import type { RatingDefaultLabelResolver } from '@alga-psa/forms';

import { useFormBuilderTranslation } from './i18n';

export const RATING_DEFAULT_LABEL_KEY_PREFIX = 'formBuilder.inspector.rating.defaultLabels';

type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

/** The resolver for a caller that already holds the designer's `t`. */
export function ratingDefaultLabelFrom(t: TranslateFn): RatingDefaultLabelResolver {
  return (score: number, scale: number) =>
    t(`${RATING_DEFAULT_LABEL_KEY_PREFIX}.${scale}.${score}`, { defaultValue: '' }) || undefined;
}

export function useRatingDefaultLabel(): RatingDefaultLabelResolver {
  const { t } = useFormBuilderTranslation();
  return useCallback(ratingDefaultLabelFrom(t), [t]);
}
