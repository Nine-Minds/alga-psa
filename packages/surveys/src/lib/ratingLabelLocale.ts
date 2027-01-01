/**
 * Score wording in a named language, on the server.
 *
 * A score's label is stored text, and for every tenant that never worded its
 * own scores that text is OUR English wording — the seeded "Default CSAT
 * Survey" and the form migration both wrote it. The label is now visible under
 * the tiles in the invitation email and on the respond page, so each
 * client-facing reader asks for the wording in the language it is about to
 * speak and `normalizeRatingConfig` swaps ours out for it (`isStockRatingLabel`).
 * Wording the author typed is never touched.
 *
 * Server-only: it reads the locale files through `getServerTranslation`. Given
 * an explicit locale it resolves nothing from the request, so the email send
 * path can use it from a worker; a missing locale file degrades to English
 * rather than throwing, because an invitation must still go out.
 */
import type { RatingDefaultLabelResolver } from '@alga-psa/forms';
import { normalizeLocale } from '@alga-psa/ui/lib/i18n/config';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

/** Where a score's default wording lives. */
export const RATING_DEFAULT_LABEL_NAMESPACE = 'msp/surveys';

type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

/** The resolver for a caller that already holds a `t` for the right language. */
export function ratingDefaultLabelFromT(t: TranslateFn): RatingDefaultLabelResolver {
  return (score: number, scale: number) => {
    const value = t(`rating.defaults.${scale}.${score}`, { defaultValue: '' });
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  };
}

/** Nothing to say: every score keeps whatever it already has. */
const NO_WORDING: RatingDefaultLabelResolver = () => undefined;

/**
 * The resolver for one language. `locale` undefined means "the language this
 * request is being answered in".
 */
export async function ratingDefaultLabelForLocale(
  locale?: string
): Promise<RatingDefaultLabelResolver> {
  const requested = locale ? normalizeLocale(locale) : undefined;
  // A language we do not ship: our English wording is the best we have.
  if (locale && !requested) {
    return NO_WORDING;
  }
  try {
    const { t } = await getServerTranslation(requested ?? undefined, RATING_DEFAULT_LABEL_NAMESPACE);
    return ratingDefaultLabelFromT(t as unknown as TranslateFn);
  } catch {
    return NO_WORDING;
  }
}
