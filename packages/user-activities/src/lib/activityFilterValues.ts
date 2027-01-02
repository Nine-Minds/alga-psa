import { ActivityType, type ActivityFilters } from '@alga-psa/types';
import { dateRangeFilter, type ListDateRange } from '@alga-psa/ui/components/ListFilters';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import {
  choiceParam,
  flagParam,
  pickListAddress,
  readListAddress,
  sameListValue,
  textListParam,
  textParam,
  upgradeListAddress,
  type ListAddressOptions,
  type ListParams,
} from '@alga-psa/ui/lib/listAddress';
import { DEFAULT_TABLE_TYPES } from '../components/constants';
import { activityClientIds } from './activityClientIds';
import {
  ACCOUNTING_EXCEPTION_LINK_PARAMS,
  parseAccountingExceptionAddress,
  type AccountingExceptionAddressTarget,
} from './activityBoardLink';
import { ACCOUNTING_EXCEPTIONS_TASK_SCOPE } from '@alga-psa/shared/workflow/persistence/accountingExceptionLinks';

export {
  ACCOUNTING_EXCEPTION_LINK_PARAMS,
  parseAccountingExceptionAddress,
  type AccountingExceptionAddressTarget,
};

/**
 * Build an ephemeral visit-only filter override for the accounting-exceptions deep link.
 * Intentionally omits all unrelated saved filters so nothing can hide the exact exceptions.
 */
export function buildAccountingExceptionOverrideFilters(
  target: AccountingExceptionAddressTarget,
): ActivityFilters {
  return {
    types: [ActivityType.WORKFLOW_TASK],
    isClosed: false,
    taskScope: ACCOUNTING_EXCEPTIONS_TASK_SCOPE,
    accountingProvider: target.provider,
    accountingRealm: target.realm,
  };
}

/**
 * The activity filters as the filter row shows them and the page address holds them. The saved
 * preference and the server keep `ActivityFilters`.
 *
 * A list of ids to show or to leave out has a "-" before each id that is left out. The projects also
 * say what the id names: `project:<id>`, `phase:<id>`, `status:<id>`.
 */
export interface ActivityFilterValues {
  types: string[];
  clientIds: string[];
  priorityId: string;
  dealWork: NonNullable<ActivityFilters['opportunityScope']>;
  boards: string[];
  ticketStatuses: string[];
  ticketTags: string[];
  projects: string[];
  taskTags: string[];
  due: ListDateRange;
  created: ListDateRange;
  closed: boolean;
}

export const LEFT_OUT = '-';

export const DEFAULT_ACTIVITY_FILTERS: ActivityFilters = {
  types: DEFAULT_TABLE_TYPES,
  isClosed: false,
};

export const DEFAULT_ACTIVITY_FILTER_VALUES: ActivityFilterValues = {
  types: DEFAULT_TABLE_TYPES,
  clientIds: [],
  priorityId: '',
  dealWork: 'assigned',
  boards: [],
  ticketStatuses: [],
  ticketTags: [],
  projects: [],
  taskTags: [],
  due: { from: '', to: '' },
  created: { from: '', to: '' },
  closed: false,
};

export const ACTIVITY_LIST_PARAMS: ListParams<ActivityFilterValues> = {
  types: textListParam,
  clientIds: textListParam,
  priorityId: textParam,
  dealWork: choiceParam(['assigned', 'owned', 'all']),
  boards: textListParam,
  ticketStatuses: textListParam,
  ticketTags: textListParam,
  projects: textListParam,
  taskTags: textListParam,
  due: dateRangeFilter({ key: 'due', name: '' }),
  created: dateRangeFilter({ key: 'created', name: '' }),
  closed: flagParam,
};

export const ACTIVITY_LIST_ADDRESS = {
  pageSize: false,
  // Links from before several clients could be chosen.
  upgrade: (address) => {
    const clients = address.getAll('clientId').filter(Boolean);
    address.delete('clientId');
    if (!address.has('clientIds')) clients.forEach((id) => address.append('clientIds', id));
  },
} satisfies ListAddressOptions;

const shown = (ids: string[] | undefined, kind = '') => (ids ?? []).map((id) => `${kind}${id}`);
const leftOut = (ids: string[] | undefined, kind = '') => (ids ?? []).map((id) => `${LEFT_OUT}${kind}${id}`);
/** The ids behind a prefix; undefined when there are none, as `ActivityFilters` has it. */
const idsOf = (value: readonly string[], prefix: string) => {
  const ids = value.filter((chosen) => chosen.startsWith(prefix)).map((chosen) => chosen.slice(prefix.length));
  return ids.length > 0 ? ids : undefined;
};
const day = (iso: string | undefined) => (iso ? dateToString(new Date(iso)) : '');

/** In the order of the options, which an older saved choice need not have. */
const inOrder = (types: ActivityType[]) => {
  const place = (type: ActivityType) => (DEFAULT_TABLE_TYPES.includes(type) ? DEFAULT_TABLE_TYPES.indexOf(type) : DEFAULT_TABLE_TYPES.length);
  return [...types].sort((a, b) => place(a) - place(b));
};

export function toActivityFilterValues(filters: ActivityFilters): ActivityFilterValues {
  return {
    types: inOrder(filters.types ?? []),
    clientIds: activityClientIds(filters),
    priorityId: filters.priorityIds?.[0] ?? '',
    dealWork: filters.opportunityScope ?? 'assigned',
    boards: [...shown(filters.ticketBoardIds), ...leftOut(filters.ticketExcludeBoardIds)],
    ticketStatuses: [...shown(filters.ticketStatusIds), ...leftOut(filters.ticketExcludeStatusIds)],
    ticketTags: filters.ticketTagIds ?? [],
    projects: [
      ...shown(filters.projectIds, 'project:'),
      ...shown(filters.phaseIds, 'phase:'),
      ...shown(filters.projectStatusMappingIds, 'status:'),
      ...leftOut(filters.excludeProjectIds, 'project:'),
      ...leftOut(filters.excludePhaseIds, 'phase:'),
      ...leftOut(filters.excludeProjectStatusMappingIds, 'status:'),
    ],
    taskTags: filters.projectTaskTagIds ?? [],
    due: { from: day(filters.dueDateStart), to: day(filters.dueDateEnd) },
    created: { from: day(filters.createdAtStart), to: day(filters.createdAtEnd) },
    closed: filters.isClosed ?? false,
  };
}

/** Whole days in the time zone of the user. */
function period({ from, to }: ListDateRange) {
  const end = dateFromString(to);
  end?.setHours(23, 59, 59, 999);
  return { start: dateFromString(from)?.toISOString(), end: end?.toISOString() };
}

const FIELDS: { [K in keyof ActivityFilterValues]: (value: ActivityFilterValues[K]) => Partial<ActivityFilters> } = {
  types: (types) => ({ types: types as ActivityType[] }),
  clientIds: (clientIds) => ({ clientIds, clientId: undefined }),
  priorityId: (priorityId) => ({ priorityIds: priorityId ? [priorityId] : undefined, priority: undefined }),
  dealWork: (dealWork) => ({ opportunityScope: dealWork === 'assigned' ? undefined : dealWork }),
  boards: (boards) => ({
    ticketBoardIds: boards.filter((id) => !id.startsWith(LEFT_OUT)),
    ticketExcludeBoardIds: idsOf(boards, LEFT_OUT),
  }),
  ticketStatuses: (statuses) => ({
    ticketStatusIds: statuses.filter((id) => !id.startsWith(LEFT_OUT)),
    ticketExcludeStatusIds: idsOf(statuses, LEFT_OUT),
  }),
  ticketTags: (ticketTagIds) => ({ ticketTagIds }),
  projects: (projects) => ({
    projectIds: idsOf(projects, 'project:'),
    phaseIds: idsOf(projects, 'phase:'),
    projectStatusMappingIds: idsOf(projects, 'status:'),
    excludeProjectIds: idsOf(projects, `${LEFT_OUT}project:`),
    excludePhaseIds: idsOf(projects, `${LEFT_OUT}phase:`),
    excludeProjectStatusMappingIds: idsOf(projects, `${LEFT_OUT}status:`),
  }),
  taskTags: (projectTaskTagIds) => ({ projectTaskTagIds }),
  due: (due) => {
    const { start, end } = period(due);
    return { dueDateStart: start, dueDateEnd: end } as Partial<ActivityFilters>;
  },
  created: (created) => {
    const { start, end } = period(created);
    return { createdAtStart: start, createdAtEnd: end } as Partial<ActivityFilters>;
  },
  closed: (isClosed) => ({ isClosed }),
};

/** `filters` with what the filter row changed. The rest stays as it is, such as a due time a link set. */
export function applyActivityFilterValues(filters: ActivityFilters, search: string, values: ActivityFilterValues): ActivityFilters {
  const keys = Object.keys(FIELDS) as Array<keyof ActivityFilterValues>;
  const same = (key: keyof ActivityFilterValues, other: ActivityFilterValues) =>
    sameListValue<any>(ACTIVITY_LIST_PARAMS[key], values[key], other[key]);
  if (!search.trim() && keys.every((key) => same(key, DEFAULT_ACTIVITY_FILTER_VALUES))) {
    return DEFAULT_ACTIVITY_FILTERS;
  }

  const before = toActivityFilterValues(filters);
  const next: ActivityFilters = { ...filters, search: search.trim() ? search : undefined };
  for (const key of keys) {
    if (!same(key, before)) Object.assign(next, (FIELDS[key] as (value: unknown) => Partial<ActivityFilters>)(values[key]));
  }
  // An absent filter has no key at all: the preference is stored and compared as it is.
  return Object.fromEntries(Object.entries(next).filter(([key, value]) =>
    value !== undefined && (key === 'types' || !Array.isArray(value) || value.length > 0))) as ActivityFilters;
}

/** The filters in the page address, which holds what differs from `baseline`; null when it has none. */
export function activityFiltersFromAddress(
  given: URLSearchParams,
  baseline: ActivityFilters = DEFAULT_ACTIVITY_FILTERS,
): ActivityFilters | null {
  const address = upgradeListAddress(given, ACTIVITY_LIST_ADDRESS);
  if (pickListAddress(address, ACTIVITY_LIST_PARAMS, ACTIVITY_LIST_ADDRESS) === '') return null;
  const { search, values } = readListAddress(
    address,
    ACTIVITY_LIST_PARAMS,
    { search: '', values: toActivityFilterValues(baseline), page: 1, pageSize: 10 },
    ACTIVITY_LIST_ADDRESS,
  );
  return applyActivityFilterValues(baseline, search, {
    ...values,
    types: values.types.filter((type) => (Object.values(ActivityType) as string[]).includes(type)),
  });
}
