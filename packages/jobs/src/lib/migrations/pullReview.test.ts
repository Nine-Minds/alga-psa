import { readFileSync } from 'node:fs';
import { connectWiseRecordTypes, mspManagerRecordTypes } from '@alga-psa/migration-connectors/recordTypeSelection';
import { CONNECTWISE_PULL_FEEDS, MSPMANAGER_PULL_FEEDS } from '@alga-psa/migration-sources';
import { expect, it } from 'vitest';
import { isPullOverLimit, operatorExclusions, pullReviewProgress, withReviewGuidance } from './pullReview';

it('keeps excluded counts visible without charging either conversion limit', () => {
  const descriptor = { feed: 'Config', fileName: 'configurations.csv', format: 'csv' as const,
    recordType: 'assets', excludable: true };
  const feed = { ...descriptor, reachable: true, atSource: 50, selected: 50 };
  const limits = { rowsPerEntity: 5, rowsPerPackage: 10 };
  const review = pullReviewProgress([descriptor], { feeds: [feed] }, null, limits);
  expect(review.limits?.breaches.map(breach => breach.narrowedBy)).toEqual([['excludeRecordTypes'], ['excludeRecordTypes']]);
  const excluded = { ...feed, excluded: true, selected: null, atSource: null, reachable: false };
  const narrowed = pullReviewProgress([descriptor], { feeds: [excluded] }, review, limits);
  expect(narrowed.feeds[0]).toMatchObject({ state: 'excluded', atSource: 50, selected: null });
  expect(operatorExclusions(['assets', 'contracts'], narrowed)).toEqual([
    { type: 'assets', atSource: 50 }, { type: 'contracts', atSource: null },
  ]);
  expect(narrowed.limits?.breaches).toEqual([]);
  const refreshed = pullReviewProgress([descriptor], { feeds: [{ ...excluded, atSource: 0 }] }, narrowed);
  expect(refreshed.feeds[0].atSource).toBe(0);
  const restored = pullReviewProgress([descriptor], { feeds: [{ ...excluded, excluded: false }] }, narrowed);
  expect(restored.feeds[0].atSource).toBeNull();
});

it.each([{ old: undefined }, { old: [] }, { old: ['since' as const] }])('refreshes old review guidance ($old) without changing limits', ({ old }) => {
  const assets = { feed: 'Config', fileName: 'configurations.csv', format: 'csv' as const, excludable: true };
  const review = pullReviewProgress([assets], { feeds: [{ ...assets, reachable: true, atSource: 50, selected: 50 }] },
    null, { rowsPerEntity: 5, rowsPerPackage: 10 });
  const limits = structuredClone(review.limits);
  for (const breach of review.limits!.breaches) breach.narrowedBy = old && [...old];
  expect(withReviewGuidance(review, [assets])?.limits).toEqual(limits);
  expect(review.limits!.breaches[0].narrowedBy).toEqual(old);
});

const limits = { rowsPerEntity: 5, rowsPerPackage: 8 };

it('only suggests controls for feeds contributing to the reviewed package breach', () => {
  const feeds = CONNECTWISE_PULL_FEEDS;
  const review = pullReviewProgress(feeds, { feeds: feeds.map(feed => ({
    ...feed, reachable: true, atSource: 7_000_000,
    selected: !feed.excludable ? 7_000_000 : feed.filteredBySince ? 0 : null,
  })) }, null, { rowsPerEntity: 10_000_000, rowsPerPackage: 20_000_000 });
  expect(review.limits?.breaches).toMatchObject([{ scope: 'package', basis: 'selected', narrowedBy: [] }]);
  review.limits!.breaches[0].narrowedBy = ['since', 'excludeBoards', 'excludeRecordTypes'];
  expect(withReviewGuidance(review, feeds)?.limits?.breaches[0].narrowedBy).toEqual([]);
});

it('charges neither attachment inventories nor author lookups to AMP row limits', () => {
  for (const source of [CONNECTWISE_PULL_FEEDS, MSPMANAGER_PULL_FEEDS]) {
    const feeds = source.filter(feed => feed.recordType === 'attachments' || feed.feed === 'Users');
    const review = pullReviewProgress(feeds, { feeds: feeds.map(feed => ({
      ...feed, reachable: true, atSource: 5_000_001, selected: 5_000_001,
    })) }, null, limits);
    expect(review.feeds[0].selected).toBe(5_000_001);
    expect(review.limits?.breaches).toEqual([]);
  }
});

it('charges only priced products twice to the package and keeps estimates nonblocking', () => {
  const products = CONNECTWISE_PULL_FEEDS.find(feed => feed.feed === 'IV_Item')!;
  const review = (prices: number | null, selected = 5) => pullReviewProgress([products], { feeds: [{
    ...products, reachable: true, atSource: selected, selected, projectedRows: { catalog_prices: prices },
  }] }, null, limits);
  expect(review(3).limits?.breaches).toEqual([]);
  expect(review(4).limits?.breaches).toEqual([
    { scope: 'package', selected: 9, limit: 8, basis: 'selected', narrowedBy: ['excludeRecordTypes'] },
  ]);
  expect(review(null).limits?.breaches).toMatchObject([{ scope: 'package', selected: 10, basis: 'atSource' }]);
  expect(isPullOverLimit(review(null))).toBe(false);
  expect(review(null, 9).limits?.breaches).toContainEqual(expect.objectContaining({
    scope: 'package', selected: 9, basis: 'selected',
  }));
});

it('combines MSP Manager comments but counts agreement rates in their own table', () => {
  const feeds = MSPMANAGER_PULL_FEEDS.filter(feed => ['contracts', 'ticket_comments'].includes(feed.recordType!));
  const check = { feeds: feeds.map(feed => ({ ...feed, reachable: true, atSource: 3, selected: 3 })) };
  const review = pullReviewProgress(feeds, check, null, limits);
  expect(review.limits?.breaches).toMatchObject([
    { scope: 'entity', feed: 'TicketsNotes + TicketsResponses', selected: 6, basis: 'selected' },
    { scope: 'package', selected: 12, basis: 'selected' },
  ]);
});

// Check the actual cross-record lookups as well as the AMP schema. A new
// catalog lookup in either applier must prompt a review of both rosters.
it.each([
  { source: 'ConnectWise', roster: connectWiseRecordTypes },
  { source: 'MSP Manager', roster: mspManagerRecordTypes },
])('keeps $source requirements aligned with the entity appliers', ({ roster }) => {
  const classes = readFileSync(new URL('./apply/entityAppliers.ts', import.meta.url), 'utf8').split('export class ');
  for (const item of roster) {
    if (item.type === 'attachments') continue; // The converter inventories these against tickets.
    const body = classes.find(text => text.includes(`readonly entityType = '${item.type}'`));
    expect(body, item.type).toBeDefined();
    const lookups = [...body!.matchAll(/resolveReference\(\s*trx,\s*'([^']+)'/g)].map(match => match[1]);
    // Document references only exist in full workspace packages.
    const targets = new Set(lookups.filter(type => type !== 'documents'));
    expect([...targets].sort(), item.type).toEqual([...item.requires].sort());
    if (item.type === 'time_entries') expect(body).toContain('service_id: null');
  }
});
