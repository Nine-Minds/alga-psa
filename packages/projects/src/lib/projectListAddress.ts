import type { ProjectListViewFilters } from '@alga-psa/list-views';
import type { ITag } from '@alga-psa/types';
import {
  choiceParam,
  dateParam,
  textParam,
  type ListAddressOptions,
  type ListParam,
  type ListParams,
} from '@alga-psa/ui/lib/listAddress';

/** The filters of the project list as its page address and its saved views hold them. */

export type DeadlineType = 'before' | 'after' | 'on' | 'between';

export interface ProjectDeadline {
  /** Empty while no deadline is asked for. */
  type: DeadlineType | '';
  /** `yyyy-MM-dd` */
  date: string;
  /** With `between`; empty for an open end. */
  endDate: string;
}

export interface ProjectListValues {
  status: 'all' | 'active' | 'inactive';
  /** 'all', 'open' (hides closed statuses) or the id of one status. */
  projectStatus: string;
  clientId: string;
  contactId: string;
  managerId: string;
  deadline: ProjectDeadline;
  /** Tag definition ids. A link from before tags had ids gives their texts instead. */
  tags: string[];
}

const TAG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The definition behind a chosen tag, which is an id or, from an older link, a text. */
export function projectTagId(chosen: string, tags: readonly ITag[]): string | undefined {
  return TAG_ID.test(chosen) ? chosen : tags.find((tag) => tag.tag_text === chosen)?.tag_id;
}

export const NO_DEADLINE: ProjectDeadline = { type: '', date: '', endDate: '' };

const DEADLINE_TYPES: readonly string[] = ['before', 'after', 'on', 'between'];

export const deadlineParam: ListParam<ProjectDeadline> = {
  parse: ([type, date = '', endDate = '']) => {
    if (type === '') return NO_DEADLINE;
    const valid = DEADLINE_TYPES.includes(type) && date && dateParam.parse([date]) !== undefined && dateParam.parse([endDate]) !== undefined;
    return valid ? { type: type as DeadlineType, date, endDate } : undefined;
  },
  serialize: ({ type, date, endDate }) => (type ? [type, date, ...(endDate ? [endDate] : [])] : ['']),
};

/** One parameter with every tag encoded and commas between them, the form links have always had. */
export const projectTagsParam: ListParam<string[]> = {
  parse: (raw) => {
    try {
      return Array.from(new Set(raw.flatMap((tags) => tags.split(',')).map((tag) => decodeURIComponent(tag).trim()).filter(Boolean)));
    } catch {
      return undefined;
    }
  },
  serialize: (tags) => [tags.map(encodeURIComponent).join(',')],
};

export const PROJECT_LIST_PARAMS: ListParams<ProjectListValues> = {
  status: choiceParam(['all', 'active', 'inactive']),
  projectStatus: textParam,
  clientId: textParam,
  contactId: textParam,
  managerId: textParam,
  deadline: deadlineParam,
  tags: projectTagsParam,
};

/** Older links say `searchQuery`, and give the deadline in three parameters. */
export const PROJECT_LIST_ADDRESS = {
  upgrade: (address: URLSearchParams) => {
    const search = address.get('searchQuery');
    if (search !== null) {
      address.delete('searchQuery');
      if (!address.has('search')) address.set('search', search);
    }
    const type = address.get('deadlineType');
    if (type !== null) {
      if (!address.has('deadline')) {
        for (const part of [type, address.get('deadlineDate'), address.get('deadlineEndDate')]) {
          if (part) address.append('deadline', part.slice(0, 10));
        }
      }
      for (const key of ['deadlineType', 'deadlineDate', 'deadlineEndDate']) address.delete(key);
    }
  },
} satisfies ListAddressOptions;

export const DEFAULT_PROJECT_VIEW_FILTERS: ProjectListViewFilters = {
  status: 'active',
  // Hide closed statuses by default, matching the tickets dashboard.
  projectStatus: 'open',
};

export function projectListValues(filters: ProjectListViewFilters): ProjectListValues {
  const { status, projectStatus, clientId, contactId, managerId, tagIds, deadlineType, deadlineDate, deadlineEndDate } = filters;
  return {
    status: status ?? 'active',
    projectStatus: projectStatus ?? 'open',
    clientId: clientId ?? '',
    contactId: contactId ?? '',
    managerId: managerId ?? '',
    deadline: deadlineType && deadlineDate
      ? { type: deadlineType, date: deadlineDate.slice(0, 10), endDate: deadlineEndDate?.slice(0, 10) ?? '' }
      : NO_DEADLINE,
    tags: tagIds ?? [],
  };
}

/** `knownTags` are tag definitions, to find the id of a tag that a link gave as text. */
export function toProjectViewFilters(values: ProjectListValues, knownTags: readonly ITag[] = []): ProjectListViewFilters {
  const { status, projectStatus, clientId, contactId, managerId, tags, deadline } = values;
  const tagIds = [...new Set(tags.map((chosen) => projectTagId(chosen, knownTags)).filter((id): id is string => !!id))];
  return {
    status,
    projectStatus,
    clientId: clientId || undefined,
    contactId: contactId || undefined,
    managerId: managerId || undefined,
    tagIds: tagIds.length > 0 ? tagIds : undefined,
    deadlineType: deadline.type || undefined,
    deadlineDate: deadline.date || undefined,
    deadlineEndDate: deadline.endDate || undefined,
  };
}

/** Whether a project's end date meets the deadline filter. Days are compared, in UTC, as the date is stored. */
export function meetsDeadline(endDate: Date | string | null | undefined, { type, date, endDate: last }: ProjectDeadline): boolean {
  if (!type) return true;
  if (!endDate) return false;
  const deadline = new Date(endDate);
  const asked = new Date(date);
  switch (type) {
    case 'before': return deadline < asked;
    case 'after': return deadline > asked;
    case 'on': return deadline.toISOString().slice(0, 10) === date;
    case 'between': return deadline >= asked && (!last || deadline <= new Date(last));
  }
}
