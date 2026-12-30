/* @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import { ActivityType, type ActivityFilters } from '@alga-psa/types';
import {
  activityFiltersFromAddress,
  applyActivityFilterValues,
  DEFAULT_ACTIVITY_FILTER_VALUES,
  DEFAULT_ACTIVITY_FILTERS,
  toActivityFilterValues,
} from './activityFilterValues';

const change = (filters: ActivityFilters, values: Partial<typeof DEFAULT_ACTIVITY_FILTER_VALUES>, search = filters.search ?? '') =>
  applyActivityFilterValues(filters, search, { ...toActivityFilterValues(filters), ...values });

describe('activity filters in the filter row', () => {
  it('keeps what the row did not change, down to the time of a due date', () => {
    const linked: ActivityFilters = {
      types: [ActivityType.TICKET],
      isClosed: false,
      contactId: 'contact-1',
      dueDateStart: '2026-12-28T15:30:00.000Z' as ActivityFilters['dueDateStart'],
      ticketBoardIds: ['b1'],
      ticketExcludeBoardIds: ['b2'],
    };
    expect(change(linked, { closed: true })).toEqual({ ...linked, isClosed: true });
  });

  it('splits a choice into what to show and what to leave out', () => {
    const next = change(DEFAULT_ACTIVITY_FILTERS, {
      boards: ['b1', '-b2'],
      projects: ['project:p1', '-phase:ph1', 'status:s1'],
    });
    expect(next).toEqual({
      ...DEFAULT_ACTIVITY_FILTERS,
      ticketBoardIds: ['b1'],
      ticketExcludeBoardIds: ['b2'],
      projectIds: ['p1'],
      excludePhaseIds: ['ph1'],
      projectStatusMappingIds: ['s1'],
    });
    expect(toActivityFilterValues(next).projects).toEqual(['project:p1', 'status:s1', '-phase:ph1']);
  });

  it('takes whole days in the time zone of the user', () => {
    const next = change(DEFAULT_ACTIVITY_FILTERS, { created: { from: '2026-12-01', to: '2026-12-02' } });
    expect(next.createdAtStart).toBe(new Date(2026, 11, 1).toISOString());
    expect(next.createdAtEnd).toBe(new Date(2026, 11, 2, 23, 59, 59, 999).toISOString());
  });

  it('is back to the start filters, without leftovers, when nothing is chosen', () => {
    expect(applyActivityFilterValues({ ...DEFAULT_ACTIVITY_FILTERS, contactId: 'contact-1' }, '', DEFAULT_ACTIVITY_FILTER_VALUES))
      .toEqual(DEFAULT_ACTIVITY_FILTERS);
  });

  it('reads the page address, and says when it has no filters', () => {
    expect(activityFiltersFromAddress(new URLSearchParams('focus=notifications'))).toBeNull();
    expect(activityFiltersFromAddress(new URLSearchParams('search=vpn&types=ticket&types=nonsense&boards=-b2'))).toEqual({
      types: [ActivityType.TICKET],
      isClosed: false,
      search: 'vpn',
      ticketExcludeBoardIds: ['b2'],
    });
    // An empty list of types means every type.
    expect(activityFiltersFromAddress(new URLSearchParams('types='))?.types).toEqual([]);
  });
});
