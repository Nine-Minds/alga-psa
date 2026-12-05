import { describe, expect, it } from 'vitest';
import {
  bucketFor,
  emptyWarrantyAgingCounts,
  WARRANTY_AGING_BUCKETS,
  WARRANTY_AGING_MINIMUM_TIER,
  warrantyDaysUntil,
} from './warrantyAging';

const TODAY = '2026-12-04';

/** The calendar date `days` from TODAY, so a boundary case reads as a date. */
function inDays(days: number): string {
  const base = Date.parse(`${TODAY}T00:00:00Z`);
  return new Date(base + days * 86_400_000).toISOString().slice(0, 10);
}

describe('warranty aging buckets', () => {
  it('counts whole calendar days, ignoring any clock on the value', () => {
    expect(warrantyDaysUntil(`${inDays(30)}T23:59:59Z`, TODAY)).toBe(30);
    expect(warrantyDaysUntil(inDays(-1), TODAY)).toBe(-1);
  });

  it('puts a date already past in expired, and today in the nearest bucket', () => {
    expect(bucketFor(inDays(-1), TODAY)).toBe('expired');
    expect(bucketFor(inDays(-400), TODAY)).toBe('expired');
    // Cover through the end of today has not expired — the same reading
    // classifyWarrantyEnd uses on the asset screens.
    expect(bucketFor(TODAY, TODAY)).toBe('d30');
  });

  it.each([
    [0, 'd30'],
    [1, 'd30'],
    [29, 'd30'],
    [30, 'd30'],
    [31, 'd60'],
    [59, 'd60'],
    [60, 'd60'],
    [61, 'd90'],
    [89, 'd90'],
    [90, 'd90'],
    [91, 'y1'],
    [364, 'y1'],
    [365, 'y1'],
    [366, 'm18'],
    [547, 'm18'],
    [548, 'm18'],
    [549, 'later'],
    [2000, 'later'],
  ])('puts a warranty ending in %i days in %s', (days, bucket) => {
    expect(bucketFor(inDays(days), TODAY)).toBe(bucket);
  });

  it('has no bucket for a device with no usable warranty date', () => {
    expect(bucketFor(null, TODAY)).toBeNull();
    expect(bucketFor(undefined, TODAY)).toBeNull();
    expect(bucketFor('', TODAY)).toBeNull();
    expect(bucketFor('not a date', TODAY)).toBeNull();
  });

  it('reads a pg Date through its UTC parts, so no host zone moves a device a day', () => {
    // UTC midnight is what the asset form writes; on a UTC-5 host the local
    // calendar date of this value is 2026-12-03, which would read as expired.
    expect(bucketFor(new Date('2026-12-04T00:00:00Z'), TODAY)).toBe('d30');
    expect(bucketFor(new Date('2027-01-03T00:00:00Z'), TODAY)).toBe('d30');
    expect(bucketFor(new Date('2027-01-04T00:00:00Z'), TODAY)).toBe('d60');
    expect(bucketFor(new Date('invalid'), TODAY)).toBeNull();
  });

  it('orders the buckets soonest-first and counts them all', () => {
    expect(WARRANTY_AGING_BUCKETS).toEqual(['expired', 'd30', 'd60', 'd90', 'y1', 'm18', 'later']);
    expect(Object.keys(emptyWarrantyAgingCounts())).toEqual([...WARRANTY_AGING_BUCKETS]);
    expect(Object.values(emptyWarrantyAgingCounts()).every((count) => count === 0)).toBe(true);
  });

  it('carries the tier the hub entry and the action both read', () => {
    expect(WARRANTY_AGING_MINIMUM_TIER).toBe('solo');
  });
});
