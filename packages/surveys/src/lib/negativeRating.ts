/**
 * What counts as a negative survey response.
 *
 * The rule used to be a flat "rating <= 2" whatever the scale, which flagged
 * "Good" on a 3-point survey and let 3 and 4 out of 10 pass unnoticed. It is
 * now the bottom 40% of the scale: 1 of 3, 1-2 of 5, 1-4 of 10.
 *
 * Deliberately integer arithmetic — `floor(scale * 2 / 5)` here and
 * `(rating_scale * 2) / 5` (Postgres integer division) in the analytics SQL —
 * so the alert path and the dashboard can never disagree about a boundary.
 */

/** The highest rating still counted as negative on a scale of `scale`. */
export function negativeRatingThreshold(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 0;
  return Math.floor((Math.trunc(scale) * 2) / 5);
}

export function isNegativeRating(rating: number, scale: number): boolean {
  return rating <= negativeRatingThreshold(scale);
}

/** The same rule as SQL, for queries that read `rating_scale` off the row. */
export const NEGATIVE_RATING_SQL = '(?? * 2) / 5';
