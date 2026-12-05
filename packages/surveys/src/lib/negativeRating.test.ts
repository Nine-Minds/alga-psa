import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { isNegativeRating, negativeRatingThreshold } from './negativeRating';

/** The SQL the analytics service runs, evaluated the way Postgres would. */
const sqlThreshold = (scale: number): number => Math.trunc((scale * 2) / 5);

describe('negative rating rule', () => {
  it('is the bottom 40% of the scale, not a flat 2', () => {
    expect(negativeRatingThreshold(3)).toBe(1);
    expect(negativeRatingThreshold(5)).toBe(2);
    expect(negativeRatingThreshold(10)).toBe(4);
  });

  it.each([
    [3, [1], [2, 3]],
    [5, [1, 2], [3, 4, 5]],
    [10, [1, 2, 3, 4], [5, 6, 7, 8, 9, 10]],
  ])('classifies every rating on a %i-point scale', (scale, negative, positive) => {
    for (const rating of negative as number[]) {
      expect(isNegativeRating(rating, scale as number), `${rating}/${scale}`).toBe(true);
    }
    for (const rating of positive as number[]) {
      expect(isNegativeRating(rating, scale as number), `${rating}/${scale}`).toBe(false);
    }
  });

  it('agrees with the analytics SQL at every shipped scale', () => {
    for (const scale of [3, 5, 10]) {
      expect(negativeRatingThreshold(scale), `scale ${scale}`).toBe(sqlThreshold(scale));
    }
  });

  it('agrees with the SQL on off-list scales too', () => {
    for (let scale = 1; scale <= 20; scale += 1) {
      expect(negativeRatingThreshold(scale), `scale ${scale}`).toBe(sqlThreshold(scale));
    }
  });

  it('never flags anything on a missing or nonsense scale', () => {
    expect(negativeRatingThreshold(0)).toBe(0);
    expect(negativeRatingThreshold(Number.NaN)).toBe(0);
    expect(isNegativeRating(1, 0)).toBe(false);
  });
});

describe('the analytics call site', () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, '../services/SurveyAnalyticsService.ts'),
    'utf-8',
  );

  it('runs the same rule the alert path runs, off the row\'s own scale', () => {
    expect(source).toContain('sr.rating <= (sr.rating_scale * 2) / 5');
    // The flat threshold is gone from both the dashboard count and the
    // top-issues list.
    expect(source).not.toContain('NEGATIVE_RATING_THRESHOLD = 2');
    expect(source.match(/NEGATIVE_RATING_SQL/g)?.length).toBe(3);
  });
});
