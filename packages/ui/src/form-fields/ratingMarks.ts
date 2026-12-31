/**
 * The one rating vocabulary: types, scales, emoji per scale, default labels.
 *
 * Pure and React-free on purpose — the survey email service, the survey UI and
 * the forms designer all read it, and the email path must not pull a component
 * tree in behind it.
 *
 * The emoji are keyed by scale rather than by absolute rating, so a 3-point
 * survey reads as its own sequence instead of borrowing three marks out of the
 * 10-point one. Any scale that is not shipped (3 / 5 / 10) interpolates into
 * the 10-point map, which is what the two maps this module replaced did.
 */

export type RatingType = 'stars' | 'numbers' | 'emojis';

export const RATING_TYPES: readonly RatingType[] = ['stars', 'numbers', 'emojis'] as const;

export type RatingScale = 3 | 5 | 10;

export const RATING_SCALES: readonly RatingScale[] = [3, 5, 10] as const;

/** Neutral face, used when a rating falls outside its scale. */
const NEUTRAL_EMOJI = '😐';

const TEN_POINT_EMOJI: readonly string[] = [
  '😡', // 1
  '😞', // 2
  '🙁', // 3
  '😕', // 4
  '😐', // 5
  '🙂', // 6
  '😊', // 7
  '😀', // 8
  '😍', // 9
  '🤩', // 10
];

export const RATING_EMOJI_BY_SCALE: Readonly<Record<number, readonly string[]>> = {
  3: ['😞', '🙂', '😀'],
  5: ['😞', '😕', '😐', '🙂', '😀'],
  10: TEN_POINT_EMOJI,
};

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value));

/** The emoji that stands for `rating` on a scale of `scale`. */
export function ratingEmoji(rating: number, scale: number): string {
  const shipped = RATING_EMOJI_BY_SCALE[scale];
  if (shipped) return shipped[rating - 1] ?? NEUTRAL_EMOJI;
  if (scale <= 1) return TEN_POINT_EMOJI[TEN_POINT_EMOJI.length - 1];
  const mapped = clamp(Math.round(1 + ((rating - 1) * 9) / (scale - 1)), 1, 10);
  return TEN_POINT_EMOJI[mapped - 1] ?? NEUTRAL_EMOJI;
}

/** The visible mark for a rating: the emoji, `N ★`, or the bare number. */
export function getRatingMark(rating: number, type: string, scale: number): string {
  if (type === 'emojis') return ratingEmoji(rating, scale);
  if (type === 'stars') return `${rating} ★`;
  return String(rating);
}

/**
 * Our own English wording for a score, as shipped. It is also what the seeded
 * "Default CSAT Survey" and the form migration stored, so a label that still
 * reads exactly like one of these is OUR word, not the author's — see
 * `isStockRatingLabel`.
 */
export const DEFAULT_RATING_LABELS: Readonly<Record<number, Readonly<Record<string, string>>>> = {
  3: {
    '1': 'Poor',
    '2': 'Good',
    '3': 'Excellent',
  },
  5: {
    '1': 'Very Poor',
    '2': 'Poor',
    '3': 'Average',
    '4': 'Good',
    '5': 'Excellent',
  },
  10: {
    '1': 'Terrible',
    '2': 'Very Poor',
    '3': 'Poor',
    '4': 'Below Average',
    '5': 'Average',
    '6': 'Above Average',
    '7': 'Good',
    '8': 'Very Good',
    '9': 'Excellent',
    '10': 'Perfect',
  },
};

/**
 * Whether a stored label is still our own English wording for that score.
 *
 * Score labels are stored text, and before the designer arrived they were
 * stored in English for everybody: the seeded "Default CSAT Survey" wrote
 * "Very Poor … Excellent" into every tenant, and the form migration carried
 * the same table over for any score the author never worded. Those labels are
 * now *visible* — under the emoji tiles in the invitation email and on the
 * respond page — so a reader that can word a score in the recipient's language
 * must be allowed to re-word ours, and only ours. Anything the author actually
 * typed is their wording and is never touched.
 */
export function isStockRatingLabel(label: string, score: number, scale: number): boolean {
  const stock = DEFAULT_RATING_LABELS[scale]?.[String(score)];
  if (!stock) return false;
  return label.trim().toLowerCase() === stock.toLowerCase();
}
