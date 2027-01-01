import { describe, expect, it } from 'vitest';
import { activityClientIds } from './activityClientIds';

describe('activityClientIds', () => {
  it('reads the older single client as a set of one', () => {
    expect(activityClientIds({ clientId: 'c1' })).toEqual(['c1']);
    expect(activityClientIds({ clientId: 'c1', clientIds: ['c2', 'c3'] })).toEqual(['c2', 'c3']);
  });

  it('has no client for an absent, empty or blank choice', () => {
    expect(activityClientIds({})).toEqual([]);
    expect(activityClientIds({ clientId: '' })).toEqual([]);
    expect(activityClientIds({ clientIds: [] })).toEqual([]);
  });

  it('takes each client once and at most a hundred', () => {
    expect(activityClientIds({ clientIds: ['c1', 'c2', 'c1', ''] })).toEqual(['c1', 'c2']);
    expect(activityClientIds({ clientIds: Array.from({ length: 101 }, (_, i) => `c${i}`) })).toHaveLength(100);
  });
});
