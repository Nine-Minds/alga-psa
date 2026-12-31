import { describe, expect, it } from 'vitest';
import { ActivityType, type ActivityFilters } from '@alga-psa/types';
import { getListViewDefinition } from '@alga-psa/list-views';
import { DEFAULT_ACTIVITY_FILTERS } from './activityFilterValues';
import {
  activityFiltersChanged,
  createActivityListViewAdapter,
  type ActivityListLiveState,
  type ActivityListViewSettings,
} from './activityListViewAdapter';

const adapter = createActivityListViewAdapter();
const plain: ActivityListLiveState = { filters: DEFAULT_ACTIVITY_FILTERS, pageSize: 10 };
const filtered: ActivityFilters = {
  types: [ActivityType.TICKET, ActivityType.SCHEDULE],
  isClosed: true,
  clientIds: ['c1', 'c2'],
  ticketExcludeBoardIds: ['b1'],
  projectIds: ['p1'],
  dueDateStart: new Date(2026, 11, 1).toISOString() as ActivityFilters['dueDateStart'],
  search: 'vpn',
  contactId: 'contact-1',
};

describe('what a User activities view keeps', () => {
  it('captures the filters of the row, sort, columns and page size, and nothing else', () => {
    const settings = adapter.capture({
      filters: filtered,
      sort: { by: 'clientName', direction: 'desc' },
      pageSize: 25,
      columnSizing: { title: 300 },
      columnVisibility: { clientName: true, dueDate: false },
      columnOrder: ['clientName', 'title'],
    });
    expect(settings).toMatchObject({
      filters: {
        types: ['schedule', 'ticket'],
        clientIds: ['c1', 'c2'],
        boards: ['-b1'],
        projects: ['project:p1'],
        due: { from: '2026-12-01', to: '' },
        closed: true,
      },
      sort: { by: 'clientName', direction: 'desc' },
      pageSize: 25,
      columns: { sizing: { title: 300 } },
    });
    expect(Object.keys(settings.filters!)).toHaveLength(6);
    expect(settings.columns!.visibility).toMatchObject({ clientName: true, dueDate: false, createdAt: false });
    expect(settings.columns!.order!.slice(0, 2)).toEqual(['clientName', 'title']);
    expect(getListViewDefinition('user_activities')!.settingsSchema.safeParse(settings).error).toBeUndefined();
  });

  it('keeps the types also when they are the usual ones, or none for every type', () => {
    expect(adapter.capture(plain).filters).toEqual({ types: DEFAULT_ACTIVITY_FILTERS.types });
    const every = adapter.capture({ ...plain, filters: { types: [], isClosed: false } });
    expect(every.filters).toEqual({ types: [] });
    expect(adapter.apply(every, plain).filters.types).toEqual([]);
  });
});

describe('applying a view', () => {
  const settings: ActivityListViewSettings = { filters: { types: ['ticket'], clientIds: ['c1', 'c2'] }, sort: { by: 'dueDate', direction: 'asc' }, pageSize: 50 };

  it('replaces every filter, also the search and what the row does not show', () => {
    const next = adapter.apply(settings, { ...plain, filters: filtered });
    expect(next.filters).toEqual({ types: ['ticket'], isClosed: false, clientIds: ['c1', 'c2'] });
    expect(next).toMatchObject({ sort: { by: 'dueDate', direction: 'asc' }, pageSize: 50 });
    expect(adapter.differs(next, settings)).toBe(false);
  });

  it('goes back to the plain list, with the page size of the person', () => {
    const next = adapter.apply(null, { filters: filtered, sort: { by: 'title', direction: 'asc' }, pageSize: 25, columnSizing: { title: 300 } });
    expect(next).toMatchObject({ filters: DEFAULT_ACTIVITY_FILTERS, sort: undefined, pageSize: 25, columnSizing: undefined });
    expect(adapter.differs(next, null)).toBe(false);
  });
});

describe('whether the list left its view', () => {
  const settings = adapter.capture({ ...plain, filters: { types: [ActivityType.TICKET], isClosed: false, clientIds: ['c1'] } });
  const shown = adapter.apply(settings, plain);

  it('sees a filter, a sort and a column, not a search', () => {
    expect(adapter.differs({ ...shown, filters: { ...shown.filters, clientIds: ['c1', 'c2'] } }, settings)).toBe(true);
    expect(adapter.differs({ ...shown, sort: { by: 'title', direction: 'asc' } }, settings)).toBe(true);
    expect(adapter.differs({ ...shown, columnVisibility: { ...shown.columnVisibility, clientName: true } }, settings)).toBe(true);
    expect(adapter.differs({ ...shown, filters: { ...shown.filters, search: 'vpn' } }, settings)).toBe(false);
  });

  it('remembers filters left with a search as changed, because no view keeps it', () => {
    expect(activityFiltersChanged(shown.filters, settings)).toBe(false);
    expect(activityFiltersChanged({ ...shown.filters, search: 'vpn' }, settings)).toBe(true);
    expect(activityFiltersChanged(DEFAULT_ACTIVITY_FILTERS, null)).toBe(false);
    expect(activityFiltersChanged({ types: DEFAULT_ACTIVITY_FILTERS.types, isClosed: false, clientId: 'c1' }, null)).toBe(true);
  });
});

describe('a view that names what is gone', () => {
  const settings: ActivityListViewSettings = {
    filters: {
      types: ['ticket', 'projectTask'],
      clientIds: ['c1', 'gone'],
      boards: ['b1', '-gone'],
      ticketStatuses: ['gone'],
      ticketTags: ['t1', 'gone'],
      projects: ['project:p1', 'phase:gone', '-status:s1'],
      taskTags: ['gone'],
    },
  };

  it('drops the client, board and the rest, and says so', () => {
    const { settings: left, dropped } = createActivityListViewAdapter({
      missingClientIds: new Set(['gone']),
      boardIds: ['b1'],
      ticketStatusIds: ['s1'],
      ticketTagIds: ['t1'],
      projectNodes: ['project:p1', 'status:s1'],
      taskTagIds: ['t2'],
    }).sanitize(settings);
    expect(left.filters).toEqual({
      types: ['ticket', 'projectTask'], clientIds: ['c1'], boards: ['b1'], ticketTags: ['t1'], projects: ['project:p1', '-status:s1'],
    });
    expect(Object.fromEntries(dropped.map(({ field, count }) => [field, count]))).toEqual({
      clientIds: 1, boards: 1, ticketStatuses: 1, ticketTags: 1, projects: 1, taskTags: 1,
    });
  });

  it('keeps everything while nothing is known', () => {
    expect(adapter.sanitize(settings)).toEqual({ settings, dropped: [] });
  });

  it('checks a priority only against those of its own type', () => {
    const view: ActivityListViewSettings = { filters: { types: ['ticket'], priorityId: 'high' } };
    const known = (type: ActivityType) => createActivityListViewAdapter({ priorities: { type, ids: ['low'] } }).sanitize(view).settings.filters;
    expect(known(ActivityType.PROJECT_TASK)).toEqual(view.filters);
    expect(known(ActivityType.TICKET)).toEqual({ types: ['ticket'] });
  });

  it('ignores a type and a sort it does not know, without a word', () => {
    const { settings: left, dropped } = adapter.sanitize({ filters: { types: ['ticket', 'telegram'] }, sort: { by: 'telegram', direction: 'asc' } });
    expect(left).toEqual({ filters: { types: ['ticket'] } });
    expect(dropped).toEqual([]);
    // Not an empty list, which would show every type.
    expect(adapter.sanitize({ filters: { types: ['telegram'] } }).settings.filters).toEqual({});
  });
});
