import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/user-composition/hooks', () => ({ useUserPreference: vi.fn() }));

import { DEFAULT_ACTIVITY_FILTERS, normalizeStoredActivityFilters } from './useActivityFilterState';

describe('normalizeStoredActivityFilters (F027)', () => {
  it('falls back to defaults for non-object stored values', () => {
    for (const bad of [null, undefined, 'x', 7, ['a'], true]) {
      expect(normalizeStoredActivityFilters(bad)).toBe(DEFAULT_ACTIVITY_FILTERS);
    }
  });

  it('coerces poisoned array fields so .includes/.length cannot crash', () => {
    const out = normalizeStoredActivityFilters({ types: 'ticket', priorityIds: { a: 1 }, status: [1, 'open'], isClosed: true });
    expect(Array.isArray(out.types)).toBe(true);
    expect(() => out.types!.includes('ticket' as any)).not.toThrow();
    expect(out.priorityIds).toBeUndefined();
    expect(out.status).toEqual(['open']);
    expect(out.isClosed).toBe(true);
  });

  it('keeps well-formed values and supplies default types when absent', () => {
    expect(normalizeStoredActivityFilters({ types: ['ticket'], search: 'x' })).toEqual({ types: ['ticket'], search: 'x' });
    expect(normalizeStoredActivityFilters({ search: 'x' }).types).toEqual(DEFAULT_ACTIVITY_FILTERS.types);
  });
});
