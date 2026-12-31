import { describe, expect, it } from 'vitest';

import {
  DEFAULT_RATING_LABELS,
  RATING_EMOJI_BY_SCALE,
  getRatingMark,
  ratingEmoji,
} from './ratingMarks';

const marks = (scale: number) =>
  Array.from({ length: scale }, (_, index) => ratingEmoji(index + 1, scale)).join(' ');

describe('rating marks', () => {
  it('keeps one approved emoji sequence per shipped scale', () => {
    expect(marks(3)).toBe('😞 🙂 😀');
    expect(marks(5)).toBe('😞 😕 😐 🙂 😀');
    expect(marks(10)).toBe('😡 😞 🙁 😕 😐 🙂 😊 😀 😍 🤩');
  });

  it('reads a 3-point scale as its own sequence, matching Poor / Good / Excellent', () => {
    const labels = DEFAULT_RATING_LABELS[3];
    expect(Object.values(labels)).toEqual(['Poor', 'Good', 'Excellent']);
    // The middle mark used to be the neutral face while its label said "Good".
    expect(ratingEmoji(2, 3)).not.toBe('😐');
  });

  it('interpolates an off-list scale into the ten-point map and clamps it', () => {
    expect(ratingEmoji(1, 7)).toBe(RATING_EMOJI_BY_SCALE[10][0]);
    expect(ratingEmoji(7, 7)).toBe(RATING_EMOJI_BY_SCALE[10][9]);
    expect(ratingEmoji(99, 7)).toBe(RATING_EMOJI_BY_SCALE[10][9]);
    expect(ratingEmoji(-3, 7)).toBe(RATING_EMOJI_BY_SCALE[10][0]);
  });

  it('falls back to the neutral face for a rating off its own scale', () => {
    expect(ratingEmoji(0, 5)).toBe('😐');
    expect(ratingEmoji(6, 5)).toBe('😐');
  });

  it('marks stars and numbers without an emoji', () => {
    expect(getRatingMark(4, 'stars', 5)).toBe('4 ★');
    expect(getRatingMark(4, 'numbers', 5)).toBe('4');
    expect(getRatingMark(4, 'emojis', 5)).toBe('🙂');
  });
});
