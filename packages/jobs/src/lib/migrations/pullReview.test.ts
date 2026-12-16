import { readFileSync } from 'node:fs';
import { connectWiseRecordTypes, mspManagerRecordTypes } from '@alga-psa/migration-connectors/recordTypeSelection';
import { expect, it } from 'vitest';
import { operatorExclusions, pullReviewProgress, withReviewGuidance } from './pullReview';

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
