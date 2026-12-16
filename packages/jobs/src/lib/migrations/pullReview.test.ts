import { expect, it } from 'vitest';
import { operatorExclusions, pullReviewProgress } from './pullReview';

it('keeps excluded counts visible without charging either conversion limit', () => {
  const descriptor = { feed: 'Config', fileName: 'configurations.csv', format: 'csv' as const,
    recordType: 'assets', excludable: true };
  const feed = { ...descriptor, reachable: true, atSource: 50, selected: 50 };
  const limits = { rowsPerEntity: 5, rowsPerPackage: 10 };
  const review = pullReviewProgress([descriptor], { feeds: [feed] }, null, limits);
  expect(review.limits?.breaches.map(breach => breach.narrowedBy)).toEqual([['excludeRecordTypes'], ['excludeRecordTypes']]);
  const narrowed = pullReviewProgress([descriptor], { feeds: [{ ...feed, excluded: true, selected: null }] }, review, limits);
  expect(narrowed.feeds[0]).toMatchObject({ state: 'excluded', atSource: 50, selected: null });
  expect(operatorExclusions(['assets', 'contracts'], narrowed)).toEqual([
    { type: 'assets', atSource: 50 }, { type: 'contracts', atSource: null },
  ]);
  expect(narrowed.limits?.breaches).toEqual([]);
});
