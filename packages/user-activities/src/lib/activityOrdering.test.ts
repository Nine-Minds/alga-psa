import { describe, expect, it } from 'vitest';
import type { Activity, ActivitySortBy } from '@alga-psa/types';
import { sortActivityResults } from './activityOrdering';

const activities = [
  { id: 'none', createdAt: '2026-12-02T00:00:00.000Z' },
  { id: 'oz', clientName: 'Oz', createdAt: '2026-12-03T00:00:00.000Z' },
  { id: 'acme', clientName: 'acme', createdAt: '2026-12-01T00:00:00.000Z' },
] as unknown as Activity[];
const order = (by: ActivitySortBy, direction: 'asc' | 'desc') => sortActivityResults(activities, by, direction).map(({ id }) => id);

describe('sorting by the optional columns', () => {
  it('sorts by client, with the items without one last either way', () => {
    expect(order('clientName', 'asc')).toEqual(['acme', 'oz', 'none']);
    expect(order('clientName', 'desc')).toEqual(['oz', 'acme', 'none']);
  });

  it('sorts by the created date', () => {
    expect(order('createdAt', 'asc')).toEqual(['acme', 'none', 'oz']);
    expect(order('createdAt', 'desc')).toEqual(['oz', 'none', 'acme']);
  });
});
