import { ActivityType } from '@alga-psa/types';
import type { ActivityFilters, ActivitySortBy, ListViewAdapter, ListViewSettings, ListViewSort } from '@alga-psa/types';
import {
  differsByCapture,
  DroppedReferenceCollector,
  normalizeListColumns,
  stableStringify,
  withoutUndefined,
  type ListColumnState,
  type UserActivityListViewFilters,
} from '@alga-psa/list-views';
import { sameListValue } from '@alga-psa/ui/lib/listAddress';
import { ACTIVITY_LIST_COLUMNS } from './activityListColumns';
import {
  ACTIVITY_LIST_PARAMS,
  applyActivityFilterValues,
  DEFAULT_ACTIVITY_FILTER_VALUES,
  DEFAULT_ACTIVITY_FILTERS,
  LEFT_OUT,
  toActivityFilterValues,
  type ActivityFilterValues,
} from './activityFilterValues';

export type ActivityListViewSettings = ListViewSettings<UserActivityListViewFilters>;

export const DEFAULT_ACTIVITY_PAGE_SIZE = 10;

const SORTS: readonly string[] = ['type', 'title', 'status', 'priority', 'dueDate', 'createdAt', 'clientName'] satisfies ActivitySortBy[];

export interface ActivityListLiveState extends Partial<ListColumnState> {
  filters: ActivityFilters;
  /** None is the order of the page itself: priority, then due date. */
  sort?: ListViewSort;
  pageSize: number;
  columnSizing?: Record<string, number>;
}

/** What still exists. An absent set is not known, and nothing is dropped for it. */
export interface KnownActivityReferences {
  /** Clients that were looked up and are gone. */
  missingClientIds?: ReadonlySet<string>;
  boardIds?: readonly string[];
  ticketStatusIds?: readonly string[];
  /** Tags that were looked up and are gone. */
  missingTagIds?: ReadonlySet<string>;
  /** `project:<id>`, `phase:<id>` and `status:<id>`. */
  projectNodes?: readonly string[];
  /** Tickets and project tasks have priorities of their own. */
  priorities?: { type: string; ids: readonly string[] };
}

/** The filters a view stores: the types always, since none means every type, and what is not at its default. */
function captureFilters(filters: ActivityFilters): UserActivityListViewFilters {
  const values = toActivityFilterValues(filters);
  const changed = (key: keyof ActivityFilterValues) =>
    !sameListValue<any>(ACTIVITY_LIST_PARAMS[key], values[key], DEFAULT_ACTIVITY_FILTER_VALUES[key]);
  return Object.fromEntries(Object.entries(values).filter(([key]) => key === 'types' || changed(key as keyof ActivityFilterValues)));
}

/** The filters of a view, or of the default view for null. They replace all filters, also those the row does not show. */
export function activityViewFilters(settings: ActivityListViewSettings | null): ActivityFilters {
  return applyActivityFilterValues(DEFAULT_ACTIVITY_FILTERS, '', {
    ...DEFAULT_ACTIVITY_FILTER_VALUES,
    ...(settings?.filters as Partial<ActivityFilterValues> | undefined),
  });
}

/** Whether leaving with these filters leaves something the view does not hold. The search counts: a view never keeps it. */
export function activityFiltersChanged(filters: ActivityFilters, settings: ActivityListViewSettings | null): boolean {
  return Boolean(filters.search?.trim())
    || stableStringify(captureFilters(filters)) !== stableStringify(captureFilters(activityViewFilters(settings)));
}

function capture(live: ActivityListLiveState): ActivityListViewSettings {
  const { columnVisibility, columnOrder } = normalizeListColumns(ACTIVITY_LIST_COLUMNS.columns, live);
  return {
    filters: captureFilters(live.filters),
    ...(live.sort ? { sort: { ...live.sort } } : {}),
    columns: {
      visibility: columnVisibility,
      order: columnOrder,
      ...(live.columnSizing && Object.keys(live.columnSizing).length > 0 ? { sizing: { ...live.columnSizing } } : {}),
    },
    pageSize: live.pageSize,
  };
}

function apply(settings: ActivityListViewSettings | null, live: ActivityListLiveState): ActivityListLiveState {
  return {
    filters: activityViewFilters(settings),
    sort: settings?.sort,
    // The default view keeps the person's own page size.
    pageSize: settings ? settings.pageSize ?? DEFAULT_ACTIVITY_PAGE_SIZE : live.pageSize,
    columnSizing: settings?.columns?.sizing,
    ...normalizeListColumns(ACTIVITY_LIST_COLUMNS.columns, {
      columnVisibility: settings?.columns?.visibility,
      columnOrder: settings?.columns?.order,
    }),
  };
}

const setOf = (ids: readonly string[] | undefined) => (ids ? new Set(ids) : undefined);
/** For a list in which a "-" before an id leaves it out. */
const signedSetOf = (ids: readonly string[] | undefined) => setOf(ids?.flatMap((id) => [id, `${LEFT_OUT}${id}`]));

export function createActivityListViewAdapter(
  known: KnownActivityReferences = {},
): ListViewAdapter<ActivityListLiveState, UserActivityListViewFilters> {
  return {
    listKey: 'user_activities',
    capture,
    apply,
    sanitize: (settings) => {
      const collector = new DroppedReferenceCollector();
      const { filters, sort } = settings;
      const types = filters?.types?.filter((type) => (Object.values(ActivityType) as string[]).includes(type));
      const { missingClientIds, missingTagIds, priorities } = known;
      const present = (ids: readonly string[] | undefined, missing: ReadonlySet<string> | undefined) =>
        missing && new Set(ids?.filter((id) => !missing.has(id)));
      const knownFilters = filters && withoutUndefined<UserActivityListViewFilters>({
        ...filters,
        // Only an empty list that was saved so means every type.
        types: types?.length || filters.types?.length === 0 ? types : undefined,
        clientIds: collector.keepList('clientIds', filters.clientIds, present(filters.clientIds, missingClientIds)),
        priorityId: collector.keepScalar('priorityId', filters.priorityId,
          types?.length === 1 && types[0] === priorities?.type ? setOf(priorities.ids) : undefined),
        boards: collector.keepList('boards', filters.boards, signedSetOf(known.boardIds)),
        ticketStatuses: collector.keepList('ticketStatuses', filters.ticketStatuses, signedSetOf(known.ticketStatusIds)),
        ticketTags: collector.keepList('ticketTags', filters.ticketTags, present(filters.ticketTags, missingTagIds)),
        projects: collector.keepList('projects', filters.projects, signedSetOf(known.projectNodes)),
        taskTags: collector.keepList('taskTags', filters.taskTags, present(filters.taskTags, missingTagIds)),
      });
      return {
        settings: withoutUndefined({ ...settings, filters: knownFilters, sort: sort && SORTS.includes(sort.by) ? sort : undefined }),
        dropped: collector.dropped,
      };
    },
    differs: (live, settings) => differsByCapture(capture, apply, live, settings),
  };
}
