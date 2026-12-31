import { extractTaskDescriptionText } from '@alga-psa/projects/lib/taskRichText';
import { ticketOriginSearch } from '@alga-psa/shared/lib/tickets/originSearch';
import { canSearchTicketOrigins } from '@alga-psa/authorization/ticketSearchAuthorization';
import type { SubjectUserInput } from '@alga-psa/authorization/subject';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { createTicketReadScope, narrowTicketQueryToReadable } from '@alga-psa/authorization/ticketReadAuthorization';
import { applyReadScope, resolveNarrowedReadScope } from '@alga-psa/authorization/readScope';
import { createProjectRelationshipSqlAdapter } from '@alga-psa/authorization/clientScopeSqlAdapters';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import {
  Activity,
  ActivityFilters,
  ActivityResponse,
  ActivityType,
  ActivityPriority,
  IUserWithRoles,
  IWorkflowExecution,
  NotificationActivity,
  scheduleEntryToActivity,
  projectTaskToActivity,
  timeEntryToActivity,
  workflowTaskToActivity,
} from '@alga-psa/types';
// Identity-explicit viewer-aware schedule readers (NOT the withAuth `getScheduleActivityEntries`):
// the v1 REST API resolves the user from an API key, so withAuth — which reads the NextAuth session —
// would throw. The caller has already gated `targetUserId` via resolveActivityTarget. Every page is
// projected for the viewer (calendar privacy and stored work-item read scope).
import {
  getScheduleActivityEntriesPageForUser,
  projectActivityEntriesForViewer,
  ScheduleActivityReadIncompleteError,
  MAX_SCHEDULE_ACTIVITY_RESULTS,
} from '@alga-psa/scheduling/actions/scheduleActivityCore';
import { resolveTimeEntryReadScope } from '@alga-psa/scheduling/lib/timeEntryAuthorizationSql';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { isFeatureFlagEnabled } from '@alga-psa/core';
import { ISO8601String } from '@alga-psa/types';
import { IProjectTask } from '@alga-psa/types';

// Workflow tasks are the only EE-specific activity source. The base package resolves
// this to a CE stub (returns []); the EE app build aliases the specifier to the real
// implementation. This keeps `@alga-psa/user-activities` free of `@alga-psa/workflows`.
import { fetchWorkflowTaskActivities } from '@alga-psa/user-activities/server/workflow-tasks';
export { fetchWorkflowTaskActivities };

// Configurable notification priorities (task 29.8.46): map the stored priority
// to the activity tier, with legacy type-fallback. Kept in its own typed module
// so it stays independently unit-testable.
import { mapStoredNotificationPriority } from './notificationPriority';
import { collapseRecurringSeries } from '../lib/recurringSeries';
import { sortActivityResults } from '../lib/activityOrdering';
import { activityClientIds } from '../lib/activityClientIds';
import { applyAdHocScheduleSearch } from './adHocScheduleSearch';
import { whereProjectTaskOnUsersList, whereTicketOnUsersList } from './activityAssignmentScope';
import { createScheduleReadCursor, readScheduleReadCursor, readScheduleReadCursorContext } from '@alga-psa/shared/utils/scheduleReadCursor';
import { ScheduleReadLimitError } from '@alga-psa/shared/utils/recurrenceUtils';

// Enhanced in-memory cache implementation with different TTLs and invalidation
const cache = {
  data: new Map<string, { value: string; expiry: number; tags: string[] }>(),
  
  // Default TTLs in seconds
  ttl: {
    DEFAULT: 60, // 1 minute
    DRAWER: 600, // 10 minutes for drawer operations
    LIST: 300,   // 5 minutes for list views
  },
  
  async get(key: string): Promise<string | null> {
    const item = this.data.get(key);
    if (!item) return null;
    
    if (Date.now() > item.expiry) {
      this.data.delete(key);
      return null;
    }
    
    return item.value;
  },
  
  async set(key: string, value: string, ttlSeconds?: number, tags: string[] = []): Promise<void> {
    const expiry = Date.now() + (ttlSeconds || this.ttl.DEFAULT) * 1000;
    this.data.set(key, { value, expiry, tags });
  },
  
  // Invalidate cache entries by tag
  async invalidateByTag(tag: string): Promise<void> {
    for (const [key, item] of this.data.entries()) {
      if (item.tags.includes(tag)) {
        this.data.delete(key);
      }
    }
  },
  
  // Invalidate all cache entries for a specific activity type
  async invalidateByType(type: ActivityType): Promise<void> {
    await this.invalidateByTag(`type:${type}`);
  },
  
  // Invalidate all cache entries for a specific user
  async invalidateByUser(userId: string): Promise<void> {
    await this.invalidateByTag(`user:${userId}`);
  }
};

// Helper function to convert ISO string to plain date
function toPlainDate(isoString: string): string {
  const date = new Date(isoString);
  return date.toISOString().split('T')[0];
}

function resolveViewerPrincipal(
  viewer: (SubjectUserInput & { tenant?: string }) | undefined,
  fallbackUserId: string,
  tenant: string
): IUserWithRoles {
  if (viewer && viewer.user_id) {
    return {
      ...viewer,
      user_id: viewer.user_id,
      user_type: viewer.user_type ?? 'internal',
      tenant: viewer.tenant ?? tenant,
    } as IUserWithRoles;
  }
  return {
    user_id: fallbackUserId,
    user_type: 'internal',
    tenant,
  } as IUserWithRoles;
}

type ScheduleEntryWorkItemLink = {
  work_item_type?: string | null;
  work_item_id?: string | null;
};

async function filterScheduleEntriesByClient<T extends ScheduleEntryWorkItemLink>(
  knex: Knex,
  tenant: string,
  entries: T[],
  clientIds: string[]
): Promise<T[]> {
  // The truthiness check inside filter() does not narrow the mapped element
  // type, so these collapsed to (string | null | undefined)[] and knex resolved
  // whereIn() to its composite-column overload. Narrow after mapping instead.
  const isId = (id: unknown): id is string => typeof id === 'string' && id.length > 0;
  const ticketIds = [
    ...new Set(
      entries
        .filter((entry) => entry.work_item_type === 'ticket')
        .map((entry) => entry.work_item_id)
        .filter(isId)
    ),
  ];
  const projectTaskIds = [
    ...new Set(
      entries
        .filter((entry) => entry.work_item_type === 'project_task')
        .map((entry) => entry.work_item_id)
        .filter(isId)
    ),
  ];

  const scopedDb = tenantDb(knex, tenant);
  const [matchingTicketIds, matchingProjectTaskIds] = await Promise.all([
    ticketIds.length > 0
      ? scopedDb.table('tickets')
          .whereIn('client_id', clientIds)
          .whereIn('ticket_id', ticketIds)
          .pluck('ticket_id')
      : Promise.resolve([]),
    projectTaskIds.length > 0
      ? scopedDb.table('project_tasks')
          .modify((queryBuilder) => {
            scopedDb.tenantJoin(
              queryBuilder,
              'project_phases',
              'project_tasks.phase_id',
              'project_phases.phase_id'
            );
            scopedDb.tenantJoin(
              queryBuilder,
              'projects',
              'project_phases.project_id',
              'projects.project_id'
            );
          })
          .whereIn('projects.client_id', clientIds)
          .whereIn('project_tasks.task_id', projectTaskIds)
          .pluck('project_tasks.task_id')
      : Promise.resolve([]),
  ]);

  const matchingTicketIdSet = new Set(matchingTicketIds);
  const matchingProjectTaskIdSet = new Set(matchingProjectTaskIds);

  return entries.filter((entry) => {
    if (!entry.work_item_id) return false;
    if (entry.work_item_type === 'ticket') {
      return matchingTicketIdSet.has(entry.work_item_id);
    }
    if (entry.work_item_type === 'project_task') {
      return matchingProjectTaskIdSet.has(entry.work_item_id);
    }
    return false;
  });
}

/**
 * Resolve whose activities to fetch. Defaults to the caller; when filters.targetUserId
 * names another internal user, require the same gate the schedule calendar uses to view
 * other users' calendars (user_schedule:update or user_schedule:read_all).
 */
async function resolveActivityTarget(
  user: any,
  tenantId: string,
  targetUserId?: string
): Promise<{ userId: string; viewingOther: boolean }> {
  if (!targetUserId || targetUserId === user.user_id) {
    return { userId: user.user_id, viewingOther: false };
  }

  const { knex, tenant } = await createTenantKnex(tenantId);
  const [canUpdate, canReadAll] = await Promise.all([
    hasPermission(user, 'user_schedule', 'update', knex),
    hasPermission(user, 'user_schedule', 'read_all', knex),
  ]);
  if (!canUpdate && !canReadAll) {
    throw new Error("Permission denied: cannot view another user's activities");
  }

  const target = await tenantDb(knex, tenant).table('users')
    .where({ user_id: targetUserId, user_type: 'internal' })
    .first();
  if (!target) {
    throw new Error('User not found');
  }

  return { userId: targetUserId, viewingOther: true };
}

/**
 * Fetch all activities for a user with optional filters and pagination
 */
export const fetchUserActivities = withAuth(async (
  user,
  { tenant },
  filters: ActivityFilters = {},
  page: number = 1,
  pageSize: number = 10
): Promise<ActivityResponse> => {
  return fetchUserActivitiesForApi(user, tenant, filters, page, pageSize);
});

/**
 * Fetch every requested activity type for the (resolved) user, combine them, then apply
 * cross-type filtering + sorting via processActivities. Shared by the paginated list and
 * the grouped view so both operate over an identical, fully-sorted result set. Ad-hoc
 * entries are surfaced via fetchScheduleActivities regardless of the date window.
 */
async function collectProcessedActivities(
  user: any,
  tenantId: string,
  filters: ActivityFilters
): Promise<{ activities: Activity[]; effectiveUserId: string; typesToFetch: ActivityType[]; scheduleContinuation: string | null; adHocContinuation: string | null;
  scheduleRangeStart?: ISO8601String; scheduleRangeEnd?: ISO8601String; scheduleHasMore: boolean; adHocHasMore: boolean;
  scheduleSourceComplete: boolean; adHocSourceComplete: boolean }> {
  // Determine whose activities to fetch (self, or another user if permitted).
  const { userId: effectiveUserId, viewingOther } =
    await resolveActivityTarget(user, tenantId, filters.targetUserId);

  const promises: Promise<Activity[]>[] = [];
  let scheduleContinuation: string | null = null;
  let adHocContinuation: string | null = null;
  let scheduleRangeStart: ISO8601String | undefined;
  let scheduleRangeEnd: ISO8601String | undefined;
  let scheduleHasMore = false;
  let adHocHasMore = false;
  let scheduleSourceComplete = true;
  let adHocSourceComplete = true;

  // Only fetch requested activity types or all if not specified.
  // Note: An empty array is truthy, so we need to check length explicitly.
  let typesToFetch = filters.types && filters.types.length > 0
    ? filters.types
    : Object.values(ActivityType);

  // Notifications, time entries, and workflow tasks are personal/role-scoped; never expose
  // them when viewing another user's activities.
  if (viewingOther) {
    typesToFetch = typesToFetch.filter(
      (type) =>
        type !== ActivityType.NOTIFICATION &&
        type !== ActivityType.TIME_ENTRY &&
        type !== ActivityType.WORKFLOW_TASK
    );
  }

  // Share one request-local authorization cache across all activity feeds in this request.
  const requestCache = new RequestLocalAuthorizationCache();

  if (typesToFetch.includes(ActivityType.SCHEDULE)) {
    promises.push(fetchScheduleActivitiesPage(effectiveUserId, tenantId, filters, user, requestCache).then(page => {
      scheduleContinuation = page.scheduleContinuation;
      adHocContinuation = page.adHocContinuation;
      scheduleRangeStart = page.scheduleRangeStart;
      scheduleRangeEnd = page.scheduleRangeEnd;
      scheduleHasMore = page.scheduleHasMore;
      adHocHasMore = page.adHocHasMore;
      scheduleSourceComplete = page.scheduleSourceComplete;
      adHocSourceComplete = page.adHocSourceComplete;
      return page.activities;
    }));
    // Opportunity next actions use the schedule-compatible activity shape so
    // they render in the existing feed without adding a UI section in this lane.
    if (!filters.scheduleContinuation && !filters.adHocContinuation) {
      promises.push(fetchOpportunityActivities(effectiveUserId, tenantId, filters, user, requestCache));
      // Marketing manual-publish queue (flag + marketing:manage gated inside).
      promises.push(fetchMarketingActivities(effectiveUserId, tenantId, filters, user));
    }
  }
  if (typesToFetch.includes(ActivityType.PROJECT_TASK)) {
    promises.push(fetchProjectActivities(effectiveUserId, tenantId, filters, user, requestCache));
  }
  if (typesToFetch.includes(ActivityType.TICKET)) {
    promises.push(fetchTicketActivities(effectiveUserId, tenantId, filters, user, requestCache));
  }
  if (typesToFetch.includes(ActivityType.TIME_ENTRY)) {
    promises.push(fetchTimeEntryActivities(effectiveUserId, tenantId, filters, user, requestCache));
  }
  if (typesToFetch.includes(ActivityType.WORKFLOW_TASK)) {
    promises.push(fetchWorkflowTaskActivities(effectiveUserId, tenantId, filters));
  }
  if (typesToFetch.includes(ActivityType.NOTIFICATION)) {
    promises.push(fetchNotificationActivities(effectiveUserId, tenantId, filters));
  }

  const results = await Promise.all(promises);
  const activities: Activity[] = [];
  results.forEach(result => activities.push(...result));

  return { activities: processActivities(activities, filters), effectiveUserId, typesToFetch, scheduleContinuation, adHocContinuation,
    scheduleRangeStart, scheduleRangeEnd, scheduleHasMore, adHocHasMore, scheduleSourceComplete, adHocSourceComplete };
}

/** The sources know the assignees by id only; their names are looked up once, for the rows that are shown. */
async function withAssigneeNames(tenantId: string, activities: Activity[]): Promise<Activity[]> {
  const ids = [...new Set(activities.flatMap((activity) => activity.assignedTo ?? []))];
  if (ids.length === 0) return activities;
  try {
    const { knex, tenant } = await createTenantKnex(tenantId);
    const users: Array<{ user_id: string; first_name?: string | null; last_name?: string | null; username?: string | null }> =
      await tenantDb(knex, tenant).table('users').whereIn('user_id', ids).select('user_id', 'first_name', 'last_name', 'username');
    const names = new Map(users.map((user) =>
      [user.user_id, `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim() || user.username || '']));
    return activities.map((activity) => ({
      ...activity,
      assignedToNames: (activity.assignedTo ?? []).map((id) => names.get(id)).filter((name): name is string => !!name),
    }));
  } catch (error) {
    // The rows are worth showing without the names.
    console.error('Error loading assignee names:', error);
    return activities;
  }
}

/**
 * Core (identity-explicit) implementation of the unified activity fetch. Shared by the
 * `withAuth` web wrapper above and the v1 REST API, which resolves the user from an API
 * key and calls this directly under `runWithTenant`. Fans out to the per-type fetchers,
 * applies cross-type filtering/sorting, and paginates.
 */
export async function fetchUserActivitiesForApi(
  user: any,
  tenantId: string,
  filters: ActivityFilters = {},
  page: number = 1,
  pageSize: number = 10
): Promise<ActivityResponse> {
  const { activities: processedActivities, effectiveUserId, typesToFetch, scheduleContinuation, adHocContinuation,
    scheduleRangeStart, scheduleRangeEnd, scheduleHasMore, adHocHasMore, scheduleSourceComplete, adHocSourceComplete } =
    await collectProcessedActivities(user, tenantId, filters);

  const totalCount = processedActivities.length;
  const pageCount = Math.ceil(totalCount / pageSize);
  const startIndex = (page - 1) * pageSize;
  const pageActivities = processedActivities.slice(startIndex, startIndex + pageSize);
  // Only on request: the cards and the mobile app show the names wherever they are filled.
  const paginatedActivities = filters.includeAssigneeNames ? await withAssigneeNames(tenantId, pageActivities) : pageActivities;
  const pageConsumedAggregation = startIndex + paginatedActivities.length >= totalCount;

  const response: ActivityResponse = {
    activities: paginatedActivities,
    totalCount,
    pageCount,
    pageSize,
    pageNumber: page,
    ...(pageConsumedAggregation && scheduleContinuation ? { scheduleContinuation } : {}),
    ...(pageConsumedAggregation && adHocContinuation ? { adHocContinuation } : {}),
    ...(scheduleRangeStart ? { scheduleRangeStart } : {}),
    ...(scheduleRangeEnd ? { scheduleRangeEnd } : {}),
    scheduleHasMore,
    adHocHasMore,
    scheduleSourceComplete,
    adHocSourceComplete,
  };

  // In-memory cache keyed on viewer + target + filters + page.
  const cacheKey = `user-activities:${user?.user_id ?? effectiveUserId}:${effectiveUserId}:${JSON.stringify(filters)}:page${page}:size${pageSize}`;
  const tags = [`user:${effectiveUserId}`, ...typesToFetch.map(type => `type:${type}`)];
  // Longer TTL for drawer operations (detected by small page size).
  const ttl = pageSize <= 5 ? cache.ttl.DRAWER : cache.ttl.DEFAULT;
  await cache.set(cacheKey, JSON.stringify(response), ttl, tags);

  return response;
}

// ---------------------------------------------------------------------------
// Grouped view (server-side group-by for the unified list)
// ---------------------------------------------------------------------------

export type ActivityGroupByKey = 'type' | 'priority' | 'status' | 'dueDate';

export interface ApiActivityGroup {
  /** Stable bucket key the client can localize (type/priority/dueDate) or show verbatim (status). */
  key: string;
  /** Human-readable English label; the client localizes known keys and falls back to this. */
  label: string;
  count: number;
  activities: Activity[];
}

export interface GroupedActivityResponse {
  groupBy: ActivityGroupByKey;
  groups: ApiActivityGroup[];
  totalCount: number;
  /** True when the result set exceeded the grouping cap and was truncated. */
  truncated: boolean;
}

// Grouping needs the full result set in memory; cap it so a pathological account (huge
// notification / time-entry history) can't blow up the response.
const GROUPED_ACTIVITY_CAP = 1000;

const TYPE_GROUP_ORDER: ActivityType[] = [
  ActivityType.TICKET,
  ActivityType.PROJECT_TASK,
  ActivityType.SCHEDULE,
  ActivityType.WORKFLOW_TASK,
  ActivityType.TIME_ENTRY,
  ActivityType.NOTIFICATION,
  ActivityType.DOCUMENT,
];

const TYPE_GROUP_LABELS: Record<string, string> = {
  [ActivityType.TICKET]: 'Tickets',
  [ActivityType.PROJECT_TASK]: 'Project tasks',
  [ActivityType.SCHEDULE]: 'Schedule',
  [ActivityType.WORKFLOW_TASK]: 'Workflow tasks',
  [ActivityType.TIME_ENTRY]: 'Time entries',
  [ActivityType.NOTIFICATION]: 'Notifications',
  [ActivityType.DOCUMENT]: 'Documents',
};

const DUE_DATE_GROUP_ORDER = ['overdue', 'today', 'thisWeek', 'later', 'none'] as const;
const DUE_DATE_GROUP_LABELS: Record<string, string> = {
  overdue: 'Overdue',
  today: 'Due today',
  thisWeek: 'Due this week',
  later: 'Later',
  none: 'No due date',
};

function startOfTodayMs(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function dueDateBucket(activity: Activity, todayStart: number): (typeof DUE_DATE_GROUP_ORDER)[number] {
  if (!activity.dueDate) return 'none';
  const due = new Date(activity.dueDate).getTime();
  if (Number.isNaN(due)) return 'none';
  const dayMs = 24 * 60 * 60 * 1000;
  if (due < todayStart) return 'overdue';
  if (due < todayStart + dayMs) return 'today';
  if (due < todayStart + 7 * dayMs) return 'thisWeek';
  return 'later';
}

/**
 * Bucket a fully-sorted activity list into ordered groups. Each group preserves the
 * incoming (sorted) order of its members. `type`, `priority`, and `dueDate` use fixed
 * orderings; `status` groups appear in first-seen order (i.e. honoring the active sort).
 */
function groupProcessedActivities(
  activities: Activity[],
  groupBy: ActivityGroupByKey
): ApiActivityGroup[] {
  const buckets = new Map<string, ApiActivityGroup>();
  const seenOrder: string[] = [];
  const todayStart = startOfTodayMs();

  const ensure = (key: string, label: string): ApiActivityGroup => {
    let group = buckets.get(key);
    if (!group) {
      group = { key, label, count: 0, activities: [] };
      buckets.set(key, group);
      seenOrder.push(key);
    }
    return group;
  };

  for (const activity of activities) {
    let key: string;
    let label: string;
    switch (groupBy) {
      case 'type':
        key = activity.type;
        label = TYPE_GROUP_LABELS[activity.type] ?? activity.type;
        break;
      case 'priority':
        // Group by the tenant's REAL priority name (e.g. "P1 Critical", "3"), not the
        // lossy normalized bucket — a tenant using 1–5 must not collapse into "Medium".
        key = activity.priorityName || 'none';
        label = activity.priorityName || 'No priority';
        break;
      case 'dueDate': {
        const bucket = dueDateBucket(activity, todayStart);
        key = bucket;
        label = DUE_DATE_GROUP_LABELS[bucket];
        break;
      }
      case 'status':
      default:
        key = activity.status || 'unknown';
        label = activity.status || 'Unknown';
        break;
    }
    const group = ensure(key, label);
    group.activities.push(activity);
    group.count += 1;
  }

  // Priority groups key on the real priority name, so order them by the normalized tier
  // (high→low, derived from each bucket's items) then by name (numeric-aware) — keeping
  // "Critical/High" on top and numeric schemes (1..5) in a natural order.
  if (groupBy === 'priority') {
    const tierOrder: Record<string, number> = {
      [ActivityPriority.HIGH]: 0,
      [ActivityPriority.MEDIUM]: 1,
      [ActivityPriority.LOW]: 2,
    };
    const tier = (group: ApiActivityGroup): number => {
      const sample = group.activities[0];
      return sample ? tierOrder[sample.priority] ?? 1 : 3;
    };
    return [...buckets.values()].sort((a, b) => {
      const t = tier(a) - tier(b);
      if (t !== 0) return t;
      return a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' });
    });
  }

  // Apply the fixed ordering for dimensions that have one; status keeps first-seen order.
  const fixedOrder: string[] | null =
    groupBy === 'type'
      ? (TYPE_GROUP_ORDER as string[])
      : groupBy === 'dueDate'
        ? [...DUE_DATE_GROUP_ORDER]
        : null;

  if (!fixedOrder) {
    return seenOrder.map((key) => buckets.get(key)!);
  }
  const rank = (key: string): number => {
    const i = fixedOrder.indexOf(key);
    return i === -1 ? fixedOrder.length : i;
  };
  return [...buckets.values()].sort((a, b) => rank(a.key) - rank(b.key));
}

/**
 * Grouped variant of {@link fetchUserActivitiesForApi}. Fetches and sorts the full
 * (filtered) activity set, then buckets it server-side by the requested dimension. The
 * set is capped at GROUPED_ACTIVITY_CAP; `truncated` reports when the cap was hit.
 */
export async function fetchUserActivitiesGroupedForApi(
  user: any,
  tenantId: string,
  filters: ActivityFilters = {},
  groupBy: ActivityGroupByKey
): Promise<GroupedActivityResponse> {
  const { activities } = await collectProcessedActivities(user, tenantId, filters);
  const totalCount = activities.length;
  const capped = activities.slice(0, GROUPED_ACTIVITY_CAP);
  const groups = groupProcessedActivities(capped, groupBy);
  return { groupBy, groups, totalCount, truncated: totalCount > capped.length };
}

/**
 * Fetch ad-hoc schedule entries assigned to a user, independent of any date window.
 *
 * The normal schedule fetch (getScheduleActivityEntries) filters on scheduled_start/end,
 * which excludes ad-hoc items that have no scheduled time. Ad-hoc items behave like
 * personal to-dos, so we surface them regardless of date. Done items (status='closed')
 * are still hidden by the caller's isClosed filter.
 */
async function fetchAdHocEntriesForUser(
  knex: Knex,
  tenant: string,
  userId: string,
  remainingCapacity: number,
  excludedEntryIds: string[],
  filters: ActivityFilters,
  rangeStart: string,
  rangeEnd: string,
  afterEntryId?: string
): Promise<{ entries: any[]; hasMore: boolean; nextCursor: string | null }> {
  if (activityClientIds(filters).length > 0 || filters.contactId || filters.ticketNumber || filters.projectId || filters.projectIds?.length ||
    filters.phaseId || filters.phaseIds?.length ||
    (filters.priority?.length && !filters.priority.some(priority => priority.toLowerCase() === 'medium'))) {
    return { entries: [], hasMore: false, nextCursor: null };
  }
  const scopedDb = tenantDb(knex, tenant);
  const query = scopedDb.tenantJoin(
    scopedDb.table('schedule_entries as se'),
    'schedule_entry_assignees as sea',
    'se.entry_id',
    'sea.entry_id'
  )
    .andWhere('se.work_item_type', 'ad_hoc')
    .andWhere('sea.user_id', userId)
    .whereNull('se.original_entry_id')
    .andWhere(function () {
      this.where('se.is_recurring', false).orWhereNull('se.is_recurring');
    })
    // Dated entries overlapping the effective calendar interval belong to the
    // paged schedule source, including candidates that appear on later pages.
    // Supplemental reads retain historical and dateless ad-hoc items.
    .andWhere(function () {
      this.whereNull('se.scheduled_start')
        .orWhereNull('se.scheduled_end')
        .orWhere('se.scheduled_end', '<=', rangeStart)
        .orWhere('se.scheduled_start', '>=', rangeEnd);
    });
  if (excludedEntryIds.length > 0) query.whereNotIn('se.entry_id', excludedEntryIds);
  if (afterEntryId) query.andWhere('se.entry_id', '>', afterEntryId);
  if (filters.isClosed === false) query.andWhere('se.status', '<>', 'closed');
  if (filters.isRecurring !== undefined) filters.isRecurring ? query.andWhere('se.is_recurring', true) : query.andWhere(function () { this.where('se.is_recurring', false).orWhereNull('se.is_recurring'); });
  if (filters.workItemType) query.andWhere('se.work_item_type', filters.workItemType);
  if (filters.status?.length) query.whereIn('se.status', filters.status);
  if (filters.dueDateStart) query.andWhere('se.scheduled_end', '>=', filters.dueDateStart);
  if (filters.dueDateEnd) query.andWhere('se.scheduled_end', '<=', filters.dueDateEnd);
  if (filters.assignedTo?.length) {
    const matchingAssignees = scopedDb.table('schedule_entry_assignees as selected_sea')
      .select('selected_sea.entry_id')
      .whereIn('selected_sea.user_id', filters.assignedTo);
    query.whereIn('se.entry_id', matchingAssignees);
  }
  if (filters.createdAtStart) query.andWhere('se.created_at', '>=', filters.createdAtStart);
  if (filters.createdAtEnd) query.andWhere('se.created_at', '<=', filters.createdAtEnd);
  if (filters.search) {
    applyAdHocScheduleSearch(query, filters.search);
  }
  const rows = await query.orderBy('se.entry_id', 'asc').limit(Math.max(0, remainingCapacity) + 1).select('se.*');
  const pageLimit = Math.max(1, remainingCapacity);
  const hasMore = rows.length > pageLimit;
  const selectedRows = rows.slice(0, pageLimit);

  if (selectedRows.length === 0) return { entries: [], hasMore: false, nextCursor: null };

  // Resolve the full assignee list for each entry
  const entryIds = selectedRows.map((r: any) => r.entry_id);
  const assigneeRows = await scopedDb.table('schedule_entry_assignees')
    .whereIn('entry_id', entryIds)
    .orderBy('entry_id', 'asc')
    .orderBy('user_id', 'asc')
    .limit(entryIds.length * 100 + 1)
    .select('entry_id', 'user_id');
  if (assigneeRows.length > entryIds.length * 100) {
    throw new ScheduleActivityReadIncompleteError('Schedule activity assignee results exceeded the work limit.');
  }
  const assigneesByEntry = new Map<string, string[]>();
  for (const a of assigneeRows as Array<{ entry_id: string; user_id: string }>) {
    const list = assigneesByEntry.get(a.entry_id) || [];
    if (list.length >= 100) {
      throw new ScheduleActivityReadIncompleteError('A schedule entry exceeds the assignee limit.');
    }
    list.push(a.user_id);
    assigneesByEntry.set(a.entry_id, list);
  }

  return { entries: selectedRows.map((r: any) => ({
    ...r,
    assigned_user_ids: assigneesByEntry.get(r.entry_id) || [userId],
  })), hasMore, nextCursor: hasMore ? selectedRows[selectedRows.length - 1].entry_id : null };
}

/**
 * Fetch schedule activities for a target user, evaluated with `viewer` as the visibility and
 * work-item read-scope principal (`userId` is strictly an assignment filter).
 */
export interface ScheduleActivitiesPage {
  activities: Activity[];
  scheduleContinuation: string | null;
  adHocContinuation: string | null;
  scheduleRangeStart: ISO8601String;
  scheduleRangeEnd: ISO8601String;
  scheduleHasMore: boolean;
  adHocHasMore: boolean;
  scheduleSourceComplete: boolean;
  adHocSourceComplete: boolean;
}

export async function fetchScheduleActivitiesPage(
  userId: string,
  tenantId: string,
  filters: ActivityFilters,
  viewer?: SubjectUserInput & { tenant?: string },
  requestCache?: RequestLocalAuthorizationCache
): Promise<ScheduleActivitiesPage> {
  try {
    let adHocCursorState: { scheduleSourceComplete?: boolean; rangeStart?: string; rangeEnd?: string } = {};
    if (filters.adHocContinuation && filters.scheduleSourceComplete === undefined) {
      const context = readScheduleReadCursorContext(filters.adHocContinuation);
      if (context && typeof context === 'object' && (context as any).kind === 'activities-ad-hoc') {
        adHocCursorState = {
          scheduleSourceComplete: (context as any).scheduleSourceComplete === true,
          rangeStart: typeof (context as any).rangeStart === 'string' ? (context as any).rangeStart : undefined,
          rangeEnd: typeof (context as any).rangeEnd === 'string' ? (context as any).rangeEnd : undefined,
        };
      }
    }
    // Freeze the effective default range in the continuation contract. A client
    // can safely resume later without recalculating `new Date()` into a new scope.
    let cursorRange: { start?: string; end?: string } = {};
    if (filters.scheduleContinuation && (!filters.scheduleRangeStart || !filters.scheduleRangeEnd)) {
      const context = readScheduleReadCursorContext(filters.scheduleContinuation);
      if (context && typeof context === 'object' && (context as any).kind === 'activity-range' &&
        typeof (context as any).start === 'string' && typeof (context as any).end === 'string') {
        cursorRange = { start: (context as any).start, end: (context as any).end };
      }
    }
    const start = new Date(filters.scheduleRangeStart ?? filters.dateRangeStart ?? cursorRange.start ?? adHocCursorState.rangeStart ?? Date.now());
    const end = new Date(filters.scheduleRangeEnd ?? filters.dateRangeEnd ?? cursorRange.end ?? adHocCursorState.rangeEnd ?? start.getTime() + 30 * 24 * 60 * 60 * 1000);
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) ||
      (filters.dateRangeStart && filters.scheduleRangeStart && filters.dateRangeStart !== filters.scheduleRangeStart) ||
      (filters.dateRangeEnd && filters.scheduleRangeEnd && filters.dateRangeEnd !== filters.scheduleRangeEnd) ||
      (filters.dateRangeStart && cursorRange.start && filters.dateRangeStart !== cursorRange.start) ||
      (filters.dateRangeEnd && cursorRange.end && filters.dateRangeEnd !== cursorRange.end)) {
      throw new ScheduleActivityReadIncompleteError('Invalid schedule continuation range.');
    }
    const rangeStart = start.toISOString() as ISO8601String;
    const rangeEnd = end.toISOString() as ISO8601String;
    
    // Fetch schedule entries assigned to `userId` through the shared viewer-aware scheduling
    // pipeline so calendar privacy (Busy masking for another user's private entries) and
    // stored work-item read-scope masking apply uniformly to both windowed and ad-hoc items.
    const { knex, tenant } = await createTenantKnex(tenantId);
    if (!tenant) {
      throw new Error("Tenant is required");
    }
    const effectiveViewer = resolveViewerPrincipal(viewer, userId, tenant);
    const sharedCache = requestCache ?? new RequestLocalAuthorizationCache();
    const scheduleAlreadyComplete = filters.scheduleSourceComplete ?? adHocCursorState.scheduleSourceComplete ?? false;
    const schedulePage = scheduleAlreadyComplete
      ? { entries: [], hasMore: false, nextCursor: null }
      : await getScheduleActivityEntriesPageForUser(tenant, userId, start, end, filters.scheduleContinuation,
        effectiveViewer, { requestCache: sharedCache });
    const datedEntries = schedulePage.entries.filter(entry => entry.work_item_type !== 'opportunity_step');

    // A timed opportunity step also has a schedule entry (work_item_type
    // 'opportunity_step'), but the feed already surfaces the step itself via
    // fetchOpportunityActivities — the canonical item, which carries the deal
    // context. Drop the schedule mirror here so the step doesn't appear twice.
    // Scoped to this feed fetcher on purpose: the schedule calendar and other
    // consumers of getScheduleActivityEntriesForUser still see these entries.
    const existingEntryIds = new Set(datedEntries.map(entry => entry.entry_id));
    const existingAdHocEntryIds = datedEntries
      .filter(entry => entry.work_item_type === 'ad_hoc' && !entry.is_recurring && !entry.original_entry_id)
      .map(entry => entry.entry_id);

    let eligibleDatedEntries = datedEntries;
    if (filters.isClosed === false) eligibleDatedEntries = eligibleDatedEntries.filter(entry => entry.status !== 'closed');
    if (filters.isRecurring !== undefined) eligibleDatedEntries = eligibleDatedEntries.filter(entry => entry.is_recurring === filters.isRecurring);
    if (filters.workItemType) eligibleDatedEntries = eligibleDatedEntries.filter(entry => entry.work_item_type === filters.workItemType);
    if (filters.search) {
      const searchTerm = filters.search.toLowerCase();
      eligibleDatedEntries = eligibleDatedEntries.filter(entry =>
        (entry.title && entry.title.toLowerCase().includes(searchTerm)) ||
        (entry.notes && entry.notes.toLowerCase().includes(searchTerm)));
    }
    if (filters.assignedTo?.length) {
      eligibleDatedEntries = eligibleDatedEntries.filter(entry => entry.assigned_user_ids?.some(id => filters.assignedTo!.includes(id)));
    }
    const clientIds = activityClientIds(filters);
    if (clientIds.length > 0) eligibleDatedEntries = await filterScheduleEntriesByClient(knex, tenant, eligibleDatedEntries, clientIds);
    const datedActivities = processActivities(eligibleDatedEntries.map(entry => scheduleEntryToActivity(entry)), filters);

    const scheduleHasMore = schedulePage.hasMore || !!schedulePage.nextCursor;
    const scheduleSourceComplete = scheduleAlreadyComplete || !scheduleHasMore;
    const remainingCapacity = Math.max(0, MAX_SCHEDULE_ACTIVITY_RESULTS - datedActivities.length);
    // One client keeps the form it had before several could be chosen, so a cursor from then still resumes.
    const clientScope = clientIds.length > 1 ? [...clientIds].sort() : clientIds[0] ?? null;
    const adHocScope = ['activities-ad-hoc', tenant, userId, rangeStart, rangeEnd, filters.isClosed ?? null, filters.isRecurring ?? null,
      filters.workItemType ?? null, filters.status ?? [], filters.search ?? '', clientScope,
      filters.contactId ?? null, filters.ticketNumber ?? null, filters.projectId ?? null, filters.projectIds ?? [],
      filters.phaseId ?? null, filters.phaseIds ?? [], filters.dueDateStart ?? null, filters.dueDateEnd ?? null,
      filters.createdAtStart ?? null, filters.createdAtEnd ?? null, filters.priority ?? [], filters.assignedTo ?? []];
    let adHocPosition: string | undefined;
    try { adHocPosition = readScheduleReadCursor(filters.adHocContinuation, adHocScope)?.entryId; }
    catch (error) { throw new ScheduleActivityReadIncompleteError(error instanceof Error ? error.message : 'Invalid ad-hoc schedule continuation.'); }
    let adHocPage: { entries: any[]; hasMore: boolean; nextCursor: string | null };
    if (filters.adHocSourceComplete === true) {
      adHocPage = { entries: [], hasMore: false, nextCursor: null };
    } else if (remainingCapacity === 0) {
      // Do not scan or advance the supplemental source when the dated source
      // filled the output budget. Its cursor remains exactly where the caller left it.
      adHocPage = { entries: [], hasMore: true, nextCursor: filters.adHocContinuation ?? null };
    } else {
      adHocPage = await fetchAdHocEntriesForUser(knex, tenant, userId, remainingCapacity,
        existingAdHocEntryIds, filters, rangeStart, rangeEnd, adHocPosition);
    }
    if (adHocPage.nextCursor && adHocPage.nextCursor !== filters.adHocContinuation) {
      adHocPage.nextCursor = createScheduleReadCursor(adHocScope, { entryId: adHocPage.nextCursor }, {
        kind: 'activities-ad-hoc', scheduleSourceComplete, rangeStart, rangeEnd,
      });
    }
    const visibleAdHocEntries = await projectActivityEntriesForViewer(tenant, userId,
      adHocPage.entries.filter(entry => !existingEntryIds.has(entry.entry_id)), effectiveViewer,
      { requestCache: sharedCache });
    // processActivities re-applies the search to the projected rows, so a masked entry cannot be
    // matched by text the viewer may not read.
    const adHocActivities = processActivities(visibleAdHocEntries
      .map(entry => scheduleEntryToActivity(entry)), filters);
    const filteredActivities = processActivities([...datedActivities, ...adHocActivities], filters);
    const adHocHasMore = adHocPage.hasMore || (!!filters.adHocContinuation && filters.adHocSourceComplete !== true && remainingCapacity === 0);
    const adHocSourceComplete = filters.adHocSourceComplete === true || !adHocHasMore;

    // Cache individual activity type results
    if (filteredActivities.length > 0) {
      const cacheKey = `schedule-activities:${userId}:${JSON.stringify(filters)}`;
      await cache.set(cacheKey, JSON.stringify(filteredActivities), cache.ttl.LIST, [`user:${userId}`, `type:${ActivityType.SCHEDULE}`]);
    }

    return {
      activities: filteredActivities.slice(0, MAX_SCHEDULE_ACTIVITY_RESULTS),
      scheduleContinuation: schedulePage.nextCursor,
      adHocContinuation: adHocPage.nextCursor,
      scheduleRangeStart: rangeStart,
      scheduleRangeEnd: rangeEnd,
      scheduleHasMore,
      adHocHasMore,
      scheduleSourceComplete,
      adHocSourceComplete,
    };
  } catch (error) {
    if (error instanceof ScheduleActivityReadIncompleteError) throw error;
    if (error instanceof ScheduleReadLimitError) throw new ScheduleActivityReadIncompleteError(error.message);
    console.error("Error fetching schedule activities:", error);
    const rangeStart = (filters.scheduleRangeStart ?? filters.dateRangeStart ?? new Date().toISOString()) as ISO8601String;
    const rangeEnd = (filters.scheduleRangeEnd ?? filters.dateRangeEnd ?? new Date(new Date(rangeStart).getTime() + 30 * 24 * 60 * 60 * 1000).toISOString()) as ISO8601String;
    return { activities: [], scheduleContinuation: null, adHocContinuation: null, scheduleRangeStart: rangeStart,
      scheduleRangeEnd: rangeEnd, scheduleHasMore: false, adHocHasMore: false, scheduleSourceComplete: true, adHocSourceComplete: true };
  }
}

export async function fetchScheduleActivities(
  userId: string,
  tenantId: string,
  filters: ActivityFilters,
  viewer?: SubjectUserInput & { tenant?: string },
  requestCache?: RequestLocalAuthorizationCache
): Promise<Activity[]> {
  return (await fetchScheduleActivitiesPage(userId, tenantId, filters, viewer, requestCache)).activities;
}

/**
 * Fetch project task activities for a user
 */
/**
 * ISO-format a stored timestamp, or return null when it cannot be read.
 *
 * `new Date('nonsense').toISOString()` throws, and every fetcher here wraps its
 * whole body in a catch that returns []. Unguarded, a single unreadable date on
 * one row empties the entire section of the dashboard instead of dropping one
 * field. The ticket fetcher already guards this inline; this is the same rule.
 */
function toIsoOrNull(value: unknown): string | null {
  if (!value) return null;
  const date = new Date(value as string);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export async function fetchProjectActivities(
  userId: string,
  tenantId: string,
  filters: ActivityFilters,
  viewer?: SubjectUserInput & { tenant?: string },
  requestCache?: RequestLocalAuthorizationCache
): Promise<Activity[]> {
  try {
    const { knex: db, tenant } = await createTenantKnex(tenantId);
    if (!tenant) {
      throw new Error("Tenant is required");
    }
    const effectiveViewer = resolveViewerPrincipal(viewer, userId, tenant);

    // Query for project tasks on the target user's list, gated by the viewer's project:read
    // permission and compiled project read scope (task_resources.additional_user_id is never a read grant).
    const tasks = await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!(await hasPermission(effectiveViewer, 'project', 'read', trx))) {
        return [];
      }

      const scopedDb = tenantDb(trx, tenant);
      const projectScope = await resolveNarrowedReadScope(trx, {
        tenant,
        user: effectiveViewer,
        resourceType: 'project',
        action: 'read',
        requestCache,
      });

      const projectTasksQuery = scopedDb.table("project_tasks")
        .select(
          "project_tasks.*",
          "project_phases.phase_name",
          "project_phases.project_id",
          "projects.project_name",
          "projects.client_id",
          "clients.client_name",
          // Resolve status name and is_closed from either custom or standard status,
          // preferring psm.custom_name if provided.
          db.raw(
            "COALESCE(project_status_mappings.custom_name, custom_statuses.name, standard_statuses.name) as status_name"
          ),
          db.raw(
            "COALESCE(custom_statuses.is_closed, standard_statuses.is_closed, false) as is_closed"
          ),
          // Whether the parent PROJECT itself is closed (its status maps to a closed status).
          db.raw(
            "COALESCE(project_statuses.is_closed, false) as project_is_closed"
          ),
          "priorities.priority_name",
          "priorities.color as priority_color",
          db.raw("'#3b82f6' as status_color") // Blue color for consistency
        );

      scopedDb.tenantJoin(projectTasksQuery, "project_phases", "project_tasks.phase_id", "project_phases.phase_id", { type: "left" });
      scopedDb.tenantJoin(projectTasksQuery, "projects", "project_phases.project_id", "projects.project_id", { type: "left" });
      scopedDb.tenantJoin(projectTasksQuery, "clients", "projects.client_id", "clients.client_id", { type: "left" });
      scopedDb.tenantJoin(projectTasksQuery, "statuses as project_statuses", "projects.status", "project_statuses.status_id", { type: "left" });
      scopedDb.tenantJoin(projectTasksQuery, "priorities", "project_tasks.priority_id", "priorities.priority_id", { type: "left" });
      scopedDb.tenantJoin(
        projectTasksQuery,
        "project_status_mappings",
        "project_tasks.project_status_mapping_id",
        "project_status_mappings.project_status_mapping_id",
        { type: "left" }
      );
      scopedDb.tenantJoin(
        projectTasksQuery,
        "standard_statuses",
        "project_status_mappings.standard_status_id",
        "standard_statuses.standard_status_id",
        { type: "left" }
      );
      scopedDb.tenantJoin(
        projectTasksQuery,
        "statuses as custom_statuses",
        "project_status_mappings.status_id",
        "custom_statuses.status_id",
        { type: "left" }
      );

      if (projectScope) {
        projectTasksQuery.whereNotNull('projects.project_id');
        applyReadScope(projectTasksQuery, projectScope, {
          resourceType: 'project',
          action: 'read',
          adapter: createProjectRelationshipSqlAdapter('projects'),
        });
      }

      return await projectTasksQuery
        .where(whereProjectTaskOnUsersList(scopedDb, db, userId))
      // Apply filters
      .modify(function(queryBuilder) {
        // Apply status filter if provided
        if (filters.status && filters.status.length > 0) {
          const statusMappingIdsForNames = scopedDb.table("project_status_mappings")
            .select("project_status_mappings.project_status_mapping_id")
            .whereIn("standard_statuses.name", filters.status || []);
          scopedDb.tenantJoin(
            statusMappingIdsForNames,
            "standard_statuses",
            "project_status_mappings.standard_status_id",
            "standard_statuses.standard_status_id"
          );
          queryBuilder.whereIn(
            "project_tasks.project_status_mapping_id",
            statusMappingIdsForNames
          );
        }
        
        // Apply due date filter if provided
        if (filters.dueDateStart) {
          queryBuilder.where("project_tasks.due_date", ">=", toPlainDate(filters.dueDateStart));
        }
        
        if (filters.dueDateEnd) {
          queryBuilder.where("project_tasks.due_date", "<=", toPlainDate(filters.dueDateEnd));
        }

        // Apply created-date ("date entered") filter if provided. created_at is a full
        // timestamp, so compare against the raw ISO bounds (not toPlainDate, which would
        // truncate the time-of-day and drop rows created later on the end day).
        if (filters.createdAtStart) {
          queryBuilder.where("project_tasks.created_at", ">=", filters.createdAtStart);
        }
        if (filters.createdAtEnd) {
          queryBuilder.where("project_tasks.created_at", "<=", filters.createdAtEnd);
        }

        // Apply closed filter if provided
        if (filters.isClosed === false) {
          // If isClosed is false, only show open tasks. A task is "closed" when
          // its mapping resolves to a status (custom OR standard) with is_closed=true.
          // Tasks with NULL project_status_mapping_id are treated as open.
          queryBuilder.where(function() {
            const openStatusMappingIds = scopedDb.table("project_status_mappings as psm")
              .select("psm.project_status_mapping_id")
              .whereRaw("COALESCE(cs.is_closed, ss.is_closed, false) = false");
            scopedDb.tenantJoin(openStatusMappingIds, "statuses as cs", "psm.status_id", "cs.status_id", { type: "left" });
            scopedDb.tenantJoin(
              openStatusMappingIds,
              "standard_statuses as ss",
              "psm.standard_status_id",
              "ss.standard_status_id",
              { type: "left" }
            );
            this.whereNull("project_tasks.project_status_mapping_id")
              .orWhereIn(
                "project_tasks.project_status_mapping_id",
                openStatusMappingIds
              );
          });

          // Also hide tasks whose parent PROJECT is closed. When the whole project is
          // done, its tasks shouldn't surface in the open activities view regardless of
          // each task's own status. Projects with a NULL/open status are treated as open.
          queryBuilder.whereRaw("COALESCE(project_statuses.is_closed, false) = false");
        }
        
        // Client filter
        const clientIds = activityClientIds(filters);
        if (clientIds.length > 0) {
          queryBuilder.whereIn("projects.client_id", clientIds);
        }

        // Apply project and phase filters with OR semantics:
        // A task matches if its project is selected OR its phase is selected.
        const hasProjectIds = filters.projectIds && filters.projectIds.length > 0;
        const hasPhaseIds = filters.phaseIds && filters.phaseIds.length > 0;

        if (hasProjectIds || hasPhaseIds) {
          queryBuilder.where(function() {
            if (hasProjectIds) {
              this.whereExists(
                tenantDb(trx, tenant).table("project_phases")
                  .select(db.raw(1))
                  .whereRaw("project_phases.phase_id = project_tasks.phase_id")
                  .whereIn("project_phases.project_id", filters.projectIds!)
              );
            }
            if (hasPhaseIds) {
              this.orWhereIn("project_tasks.phase_id", filters.phaseIds!);
            }
          });
        } else if (filters.projectId) {
          queryBuilder.whereExists(
            tenantDb(trx, tenant).table("project_phases")
              .select(db.raw(1))
              .whereRaw("project_phases.phase_id = project_tasks.phase_id")
              .andWhere("project_phases.project_id", filters.projectId)
          );
        }

        // Apply singular phase filter if provided (backward compat, combined with AND)
        if (filters.phaseId) {
          queryBuilder.where("project_tasks.phase_id", filters.phaseId);
        }
        
        // Project task-specific status filter by mapping ID
        if (filters.projectStatusMappingIds && filters.projectStatusMappingIds.length > 0) {
          queryBuilder.whereIn("project_tasks.project_status_mapping_id", filters.projectStatusMappingIds);
        }

        // Exclude tasks whose project is in the excluded set
        if (filters.excludeProjectIds && filters.excludeProjectIds.length > 0) {
          queryBuilder.whereNotExists(
            tenantDb(trx, tenant).table("project_phases")
              .select(db.raw(1))
              .whereRaw("project_phases.phase_id = project_tasks.phase_id")
              .whereIn("project_phases.project_id", filters.excludeProjectIds!)
          );
        }

        // Exclude tasks in the excluded phases
        if (filters.excludePhaseIds && filters.excludePhaseIds.length > 0) {
          queryBuilder.whereNotIn("project_tasks.phase_id", filters.excludePhaseIds);
        }

        // Exclude tasks in the excluded project statuses
        if (filters.excludeProjectStatusMappingIds && filters.excludeProjectStatusMappingIds.length > 0) {
          queryBuilder.whereNotIn("project_tasks.project_status_mapping_id", filters.excludeProjectStatusMappingIds);
        }

        // Apply priority filter by priority IDs if provided
        if (filters.priorityIds && filters.priorityIds.length > 0) {
          queryBuilder.whereIn("project_tasks.priority_id", filters.priorityIds);
        }

        // Tag filter: task must have at least one of the requested tags
        if (filters.projectTaskTagIds && filters.projectTaskTagIds.length > 0) {
          queryBuilder.whereExists(
            tenantDb(trx, tenant).table("tag_mappings")
              .select(db.raw(1))
              .whereRaw("tag_mappings.tagged_id = project_tasks.task_id::text")
              .andWhere("tag_mappings.tagged_type", "project_task")
              .whereIn("tag_mappings.tag_id", filters.projectTaskTagIds!)
          );
        }

        // Apply search filter if provided
        if (filters.search) {
          const searchTerm = `%${filters.search}%`;
          queryBuilder.where(function() {
            this.where("project_tasks.task_name", 'ilike', searchTerm)
              .orWhere("project_tasks.description", 'ilike', searchTerm);
          });
        }
      });
    });

    // Convert to activities
    const activities = tasks.map((task: any) => {
      // Map priority from project task to ActivityPriority
      let priority: ActivityPriority;
      switch (task.priority_name?.toLowerCase()) {
        case 'high':
        case 'urgent':
        case 'critical':
          priority = ActivityPriority.HIGH;
          break;
        case 'low':
        case 'minor':
          priority = ActivityPriority.LOW;
          break;
        default:
          priority = ActivityPriority.MEDIUM;
      }

      return {
        id: task.task_id,
        title: task.task_name,
        description: extractTaskDescriptionText(task.description_rich_text ?? task.description) || undefined,
        type: ActivityType.PROJECT_TASK,
        status: task.status_name || 'To Do', // Use the status name from standard_statuses
        statusColor: task.status_color || '#3b82f6', // Use the blue color for consistency
        // A task is effectively closed when its own status is closed OR its project is closed.
        isClosed: Boolean(task.is_closed) || Boolean(task.project_is_closed),
        priority,
        priorityName: task.priority_name || undefined,
        priorityColor: task.priority_color || undefined,
        dueDate: toIsoOrNull(task.due_date) ?? undefined,
        assignedTo: task.assigned_to ? [task.assigned_to] : [],
        sourceId: task.task_id,
        sourceType: ActivityType.PROJECT_TASK,
        projectId: task.project_id || task.phase_id,
        phaseId: task.phase_id,
        projectName: task.project_name,
        clientId: task.client_id || undefined,
        clientName: task.client_name || undefined,
        phaseName: task.phase_name,
        statusMappingId: task.project_status_mapping_id,
        estimatedHours: task.estimated_hours || undefined,
        actualHours: task.actual_hours || undefined,
        wbsCode: task.wbs_code,
        actions: [
          { id: 'view', label: 'View details' },
          { id: 'edit', label: 'Edit' }
        ],
        tenant: task.tenant,
        createdAt: toIsoOrNull(task.created_at) ?? new Date().toISOString(),
        updatedAt: toIsoOrNull(task.updated_at) ?? new Date().toISOString()
      };
    });

    // Apply priority filter post-mapping (priority is derived from priority_name, defaulting to Medium)
    let filteredActivities = activities;
    if (filters.priority && filters.priority.length > 0) {
      const normalizedFilterPriorities = filters.priority.map(p => p.toLowerCase());
      filteredActivities = activities.filter((activity: Activity) =>
        normalizedFilterPriorities.includes(activity.priority.toLowerCase())
      );
    }

    // Cache individual activity type results
    if (filteredActivities.length > 0) {
      const cacheKey = `project-activities:${userId}:${JSON.stringify(filters)}`;
      await cache.set(cacheKey, JSON.stringify(filteredActivities), cache.ttl.LIST, [`user:${userId}`, `type:${ActivityType.PROJECT_TASK}`]);
    }

    return filteredActivities;
  } catch (error) {
    console.error("Error fetching project activities:", error);
    return [];
  }
}

/**
 * Fetch ticket activities for a user
 */
export async function fetchTicketActivities(
  userId: string,
  tenantId: string,
  filters: ActivityFilters,
  viewer?: SubjectUserInput & { tenant?: string },
  requestCache?: RequestLocalAuthorizationCache
): Promise<Activity[]> {
  try {
    const { knex: db, tenant } = await createTenantKnex(tenantId);
    if (!tenant) {
      throw new Error("Tenant is required");
    }
    const effectiveViewer = resolveViewerPrincipal(viewer, userId, tenant);

    // Query for tickets on the target user's list, gated by the viewer's coarse ticket:read
    // permission and compiled ticket read policy in SQL before projecting to Activity.
    // `whereTicketOnUsersList` stays purely a list-membership filter; `ticket_resources.additional_user_id`
    // can never substitute for read authorization.
    const tickets = await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!(await hasPermission(effectiveViewer, 'ticket', 'read', trx))) {
        return [];
      }

      const scopedDb = tenantDb(trx, tenant);
      const sharedCache = requestCache ?? new RequestLocalAuthorizationCache();
      // Use the viewer's policy when an operator is viewing someone else's activities.
      const searchOrigins = (filters.search || filters.ticketNumber)
        ? await canSearchTicketOrigins(trx, tenant, viewer ?? { user_id: userId }) : false;
      const ticketsQuery = scopedDb.table("tickets")
        .select(
          "tickets.*",
          "clients.client_name",
          "boards.board_name",
          "contacts.full_name as contact_name",
          "statuses.name as status_name",
          "statuses.is_closed",
          "priorities.priority_name",
          "priorities.color as priority_color"
        );

      scopedDb.tenantJoin(ticketsQuery, "clients", "tickets.client_id", "clients.client_id", { type: "left" });
      scopedDb.tenantJoin(ticketsQuery, "boards", "tickets.board_id", "boards.board_id", { type: "left" });
      scopedDb.tenantJoin(ticketsQuery, "contacts", "tickets.contact_name_id", "contacts.contact_name_id", { type: "left" });
      scopedDb.tenantJoin(ticketsQuery, "statuses", "tickets.status_id", "statuses.status_id", { type: "left" });
      scopedDb.tenantJoin(ticketsQuery, "priorities", "tickets.priority_id", "priorities.priority_id", { type: "left" });

      const ticketScope = await createTicketReadScope(trx, tenant, effectiveViewer, sharedCache);
      await narrowTicketQueryToReadable(trx, ticketScope, ticketsQuery, 'tickets');

      return await ticketsQuery
        .where(whereTicketOnUsersList(scopedDb, db, userId))
      // Apply filters
      .modify(function(queryBuilder) {
        if (filters.status && filters.status.length > 0) {
          queryBuilder.whereIn("tickets.status_id", filters.status);
        }

        // Ticket-specific board filter
        if (filters.ticketBoardIds && filters.ticketBoardIds.length > 0) {
          queryBuilder.whereIn("tickets.board_id", filters.ticketBoardIds);
        }
        if (filters.ticketExcludeBoardIds && filters.ticketExcludeBoardIds.length > 0) {
          queryBuilder.whereNotIn("tickets.board_id", filters.ticketExcludeBoardIds);
        }

        // Ticket-specific status filter by status_id
        if (filters.ticketStatusIds && filters.ticketStatusIds.length > 0) {
          queryBuilder.whereIn("tickets.status_id", filters.ticketStatusIds);
        }
        if (filters.ticketExcludeStatusIds && filters.ticketExcludeStatusIds.length > 0) {
          queryBuilder.whereNotIn("tickets.status_id", filters.ticketExcludeStatusIds);
        }

        // Apply priority filter by priority IDs if provided
        if (filters.priorityIds && filters.priorityIds.length > 0) {
          queryBuilder.whereIn("tickets.priority_id", filters.priorityIds);
        }

        // Due date filter (existing)
        if (filters.dueDateStart) {
          queryBuilder.where("tickets.due_date", ">=", toPlainDate(filters.dueDateStart));
        }
        if (filters.dueDateEnd) {
          queryBuilder.where("tickets.due_date", "<=", toPlainDate(filters.dueDateEnd));
        }

        // Created-date ("date entered") filter. Tickets record their creation time in
        // `entered_at` (there is no `created_at` column). It is a full timestamp, so compare
        // against the raw ISO bounds (the UI snaps `end` to 23:59:59.999 of the chosen day).
        if (filters.createdAtStart) {
          queryBuilder.where("tickets.entered_at", ">=", filters.createdAtStart);
        }
        if (filters.createdAtEnd) {
          queryBuilder.where("tickets.entered_at", "<=", filters.createdAtEnd);
        }

        // Closed filter
        if (filters.isClosed === false) {
          // If isClosed is false, only show open tickets
          queryBuilder.where("statuses.is_closed", false);
        }
        // If isClosed is true, show all tickets (both open and closed)

        // Client filter
        const clientIds = activityClientIds(filters);
        if (clientIds.length > 0) {
          queryBuilder.whereIn("tickets.client_id", clientIds);
        }

        // Contact filter
        if (filters.contactId) {
          queryBuilder.where("tickets.contact_name_id", filters.contactId);
        }

        // Ticket number filter
        if (filters.ticketNumber) {
          queryBuilder.where(function() {
            this.where("tickets.ticket_number", 'ilike', `%${filters.ticketNumber}%`);
            if (searchOrigins) this.orWhereExists(ticketOriginSearch(trx, tenant, `%${filters.ticketNumber}%`, false, 'tickets'));
          });
        }

        // Tag filter: ticket must have at least one of the requested tags
        if (filters.ticketTagIds && filters.ticketTagIds.length > 0) {
          queryBuilder.whereExists(
            tenantDb(trx, tenant).table("tag_mappings")
              .select(db.raw(1))
              .whereRaw("tag_mappings.tagged_id = tickets.ticket_id::text")
              .andWhere("tag_mappings.tagged_type", "ticket")
              .whereIn("tag_mappings.tag_id", filters.ticketTagIds!)
          );
        }

        // Text search filter
        if (filters.search) {
          const searchTerm = `%${filters.search}%`;
          queryBuilder.where(function() {
            this.where("tickets.title", 'ilike', searchTerm)
              .orWhere("tickets.ticket_number", 'ilike', searchTerm);
            if (searchOrigins) this.orWhereExists(ticketOriginSearch(trx, tenant, searchTerm, false, 'tickets'));
          });
        }
      });
    });

    // Convert to activities
    const activities = tickets.map((ticket: any) => {
      // Map priority from ticket to ActivityPriority
      let priority: ActivityPriority;
      switch (ticket.priority_name?.toLowerCase()) {
        case 'high':
        case 'urgent':
        case 'critical':
          priority = ActivityPriority.HIGH;
          break;
        case 'low':
        case 'minor':
          priority = ActivityPriority.LOW;
          break;
        default:
          priority = ActivityPriority.MEDIUM;
      }

      return {
        id: ticket.ticket_id,
        title: ticket.title,
        description: ticket.description,
        type: ActivityType.TICKET,
        status: ticket.status_name || 'Unknown',
        priority,
        priorityName: ticket.priority_name || undefined,
        priorityColor: ticket.priority_color || undefined,
        dueDate: ticket.due_date ? (new Date(ticket.due_date).toString() !== 'Invalid Date' ? new Date(ticket.due_date).toISOString() : undefined) : undefined,
        assignedTo: ticket.assigned_to ? [ticket.assigned_to] : [],
        sourceId: ticket.ticket_id,
        sourceType: ActivityType.TICKET,
        ticketNumber: ticket.ticket_number,
        boardId: ticket.board_id,
        boardName: ticket.board_name || undefined,
        statusId: ticket.status_id,
        clientId: ticket.client_id,
        clientName: ticket.client_name,
        contactId: ticket.contact_name_id,
        contactName: ticket.contact_name,
        estimatedHours: ticket.estimated_hours,
        isClosed: ticket.is_closed,
        actions: [
          { id: 'view', label: 'View details' },
          { id: 'edit', label: 'Edit' }
        ],
        tenant: ticket.tenant,
        // Tickets store their creation time in `entered_at` (no `created_at` column). Reading
        // the wrong field silently fell back to "now", which broke created-date filtering/sort.
        createdAt: ticket.entered_at ? (new Date(ticket.entered_at).toString() !== 'Invalid Date' ? new Date(ticket.entered_at).toISOString() : new Date().toISOString()) as ISO8601String : new Date().toISOString() as ISO8601String,
        updatedAt: ticket.updated_at ? (new Date(ticket.updated_at).toString() !== 'Invalid Date' ? new Date(ticket.updated_at).toISOString() : new Date().toISOString()) as ISO8601String : new Date().toISOString() as ISO8601String
      };
    });

    // Apply priority filter post-mapping (priority is derived from priority_name, defaulting to Medium)
    let filteredActivities = activities;
    if (filters.priority && filters.priority.length > 0) {
      const normalizedFilterPriorities = filters.priority.map(p => p.toLowerCase());
      filteredActivities = activities.filter((activity: Activity) =>
        normalizedFilterPriorities.includes(activity.priority.toLowerCase())
      );
    }

    // Cache individual activity type results
    if (filteredActivities.length > 0) {
      const cacheKey = `ticket-activities:${userId}:${JSON.stringify(filters)}`;
      await cache.set(cacheKey, JSON.stringify(filteredActivities), cache.ttl.LIST, [`user:${userId}`, `type:${ActivityType.TICKET}`]);
    }

    return filteredActivities;
  } catch (error) {
    console.error("Error fetching ticket activities:", error);
    return [];
  }
}

/**
 * Fetch time entry activities for a user
 */
export async function fetchTimeEntryActivities(
  userId: string,
  tenantId: string,
  filters: ActivityFilters,
  viewer?: SubjectUserInput & { tenant?: string },
  requestCache?: RequestLocalAuthorizationCache
): Promise<Activity[]> {
  try {
    const { knex: db, tenant } = await createTenantKnex(tenantId);
    if (!tenant) {
      throw new Error("Tenant is required");
    }
    const effectiveViewer = resolveViewerPrincipal(viewer, userId, tenant);

    // Query for time entries created by the user, gated by time_entry:read and client read scope.
    const timeEntries = await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!(await hasPermission(effectiveViewer, 'time_entry', 'read', trx))) {
        return [];
      }

      const scopedDb = tenantDb(trx, tenant);
      const timeEntryScope = await resolveTimeEntryReadScope(trx, tenant, effectiveViewer, 'time_entries', requestCache);
      const query = scopedDb.table("time_entries")
        .where("time_entries.user_id", userId);
      timeEntryScope.apply(query);
      return await query
        // Apply date range filter if provided
        .modify(function(queryBuilder) {
          if (filters.dateRangeStart) {
            queryBuilder.where("time_entries.start_time", ">=", filters.dateRangeStart);
          }

          if (filters.dateRangeEnd) {
            queryBuilder.where("time_entries.end_time", "<=", filters.dateRangeEnd);
          }

          // Apply status filter if provided
          if (filters.status && filters.status.length > 0) {
            queryBuilder.whereIn("time_entries.approval_status", filters.status);
          }

          const clientIds = activityClientIds(filters);
          if (clientIds.length > 0) {
            queryBuilder.where(function() {
              this.where(function() {
                this.where("time_entries.work_item_type", "ticket")
                  .whereExists(
                    scopedDb.table("tickets")
                      .select(db.raw(1))
                      .whereRaw("tickets.ticket_id = time_entries.work_item_id")
                      .whereIn("tickets.client_id", clientIds)
                  );
              }).orWhere(function() {
                this.where("time_entries.work_item_type", "project_task")
                  .whereExists(
                    scopedDb.table("project_tasks")
                      .select(db.raw(1))
                      .modify((projectTaskQuery) => {
                        scopedDb.tenantJoin(
                          projectTaskQuery,
                          "project_phases",
                          "project_tasks.phase_id",
                          "project_phases.phase_id"
                        );
                        scopedDb.tenantJoin(
                          projectTaskQuery,
                          "projects",
                          "project_phases.project_id",
                          "projects.project_id"
                        );
                      })
                      .whereRaw("project_tasks.task_id = time_entries.work_item_id")
                      .whereIn("projects.client_id", clientIds)
                  );
              });
            });
          }
        });
    });

    // Convert to activities
    const activities = timeEntries.map((entry: any) => timeEntryToActivity(entry));

    // Apply priority filter post-mapping (time entries default to Medium priority)
    let filteredActivities = activities;
    if (filters.priority && filters.priority.length > 0) {
      const normalizedFilterPriorities = filters.priority.map(p => p.toLowerCase());
      filteredActivities = activities.filter((activity: Activity) =>
        normalizedFilterPriorities.includes(activity.priority.toLowerCase())
      );
    }

    // Cache individual activity type results
    if (filteredActivities.length > 0) {
      const cacheKey = `time-entry-activities:${userId}:${JSON.stringify(filters)}`;
      await cache.set(cacheKey, JSON.stringify(filteredActivities), cache.ttl.LIST, [`user:${userId}`, `type:${ActivityType.TIME_ENTRY}`]);
    }

    return filteredActivities;
  } catch (error) {
    console.error("Error fetching time entry activities:", error);
    return [];
  }
}


/**
 * Process activities by applying additional filtering, sorting, etc.
 */
export function processActivities(
  activities: Activity[],
  filters: ActivityFilters
): Activity[] {
  // Apply all filters
  let filteredActivities = activities;
  
  // Apply search filter if provided
  if (filters.search) {
    const searchLower = filters.search.toLowerCase();
    filteredActivities = filteredActivities.filter(activity => 
      activity.title.toLowerCase().includes(searchLower) ||
      (activity.description && activity.description.toLowerCase().includes(searchLower))
    );
  }
  
  // Apply status filter if provided
  if (filters.status && filters.status.length > 0) {
    filteredActivities = filteredActivities.filter(activity => 
      filters.status!.includes(activity.status)
    );
  }
  
  // Apply priority filter if provided
  if (filters.priority && filters.priority.length > 0) {
    // Normalize to lowercase for case-insensitive comparison
    const normalizedFilterPriorities = filters.priority.map(p => p.toLowerCase());
    filteredActivities = filteredActivities.filter(activity =>
      normalizedFilterPriorities.includes(activity.priority.toLowerCase())
    );
  }
  
  // Apply due date range filter if provided
  if (filters.dueDateStart || filters.dueDateEnd) {
    filteredActivities = filteredActivities.filter(activity => {
      if (!activity.dueDate) return false;
      
      const dueDate = new Date(activity.dueDate).getTime();
      
      if (filters.dueDateStart) {
        const startDate = new Date(filters.dueDateStart).getTime();
        if (dueDate < startDate) return false;
      }
      
      if (filters.dueDateEnd) {
        const endDate = new Date(filters.dueDateEnd).getTime();
        if (dueDate > endDate) return false;
      }
      
      return true;
    });
  }
  
  // Apply created-date ("date entered") range filter if provided. createdAt is present on
  // every activity type, so this covers the types not filtered at the SQL level above
  // (schedule, workflow tasks, time entries, notifications, ad-hoc, documents).
  if (filters.createdAtStart || filters.createdAtEnd) {
    filteredActivities = filteredActivities.filter(activity => {
      if (!activity.createdAt) return false;

      const createdAt = new Date(activity.createdAt).getTime();

      if (filters.createdAtStart) {
        const startDate = new Date(filters.createdAtStart).getTime();
        if (createdAt < startDate) return false;
      }

      if (filters.createdAtEnd) {
        const endDate = new Date(filters.createdAtEnd).getTime();
        if (createdAt > endDate) return false;
      }

      return true;
    });
  }

  // Apply assigned to filter if provided
  if (filters.assignedTo && filters.assignedTo.length > 0) {
    filteredActivities = filteredActivities.filter(activity => {
      if (!activity.assignedTo || activity.assignedTo.length === 0) return false;
      
      return activity.assignedTo.some(userId => 
        filters.assignedTo!.includes(userId)
      );
    });
  }

  // Apply sorting
  filteredActivities = sortActivityResults(filteredActivities, filters.sortBy, filters.sortDirection);

  // Collapse recurring series AFTER sorting (the fetcher's occurrence order is not guaranteed,
  // so the survivor is the first in sort order, i.e. the earliest due under the default sort)
  // and BEFORE pagination (the caller slices afterwards) so counts are per series.
  if (filters.collapseRecurringSeries) {
    filteredActivities = collapseRecurringSeries(filteredActivities);
  }

  return filteredActivities;
}

/**
 * Fetch notification activities
 */
function applyNotificationActivityFilters(
  queryBuilder: Knex.QueryBuilder,
  filters: ActivityFilters
): void {
  if (filters.isClosed === false) {
    queryBuilder.where('internal_notifications.is_read', false);
  } else if (filters.isClosed === true) {
    queryBuilder.where('internal_notifications.is_read', true);
  }

  if (filters.search) {
    queryBuilder.where('internal_notifications.category', filters.search);
  }
  if (filters.dateRangeStart) {
    queryBuilder.where('internal_notifications.created_at', '>=', filters.dateRangeStart);
  }
  if (filters.dateRangeEnd) {
    queryBuilder.where('internal_notifications.created_at', '<=', filters.dateRangeEnd);
  }

  if (!filters.priority?.length) return;

  const storedPriorities = filters.priority.map((priority) =>
    priority === ActivityPriority.MEDIUM ? 'normal' : priority
  );
  queryBuilder.whereIn('internal_notifications.priority', storedPriorities);
}

function mapNotificationActivity(notification: any): NotificationActivity {
  const priority = mapStoredNotificationPriority(
    notification.priority,
    notification.type
  );
  const toIsoString = (value: unknown): string => {
    const parsed = value ? new Date(value as string | number | Date) : new Date();
    return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
  };

  return {
    id: notification.internal_notification_id.toString(),
    title: notification.title,
    description: notification.message,
    type: ActivityType.NOTIFICATION,
    status: notification.type || 'info',
    priority,
    assignedTo: [notification.user_id],
    sourceId: notification.internal_notification_id.toString(),
    sourceType: ActivityType.NOTIFICATION,
    notificationId: notification.internal_notification_id,
    templateName: notification.template_name,
    message: notification.message,
    isRead: notification.is_read,
    readAt: notification.read_at,
    link: notification.link,
    metadata: notification.metadata,
    category: notification.category,
    actions: [
      { id: 'view', label: 'View details' },
      { id: 'mark-read', label: notification.is_read ? 'Mark unread' : 'Mark read' }
    ],
    tenant: notification.tenant,
    createdAt: toIsoString(notification.created_at),
    updatedAt: toIsoString(notification.updated_at)
  };
}

function buildNotificationActivitiesQuery(
  trx: Knex.Transaction,
  tenant: string,
  userId: string,
  filters: ActivityFilters
): Knex.QueryBuilder {
  return tenantDb(trx, tenant).table('internal_notifications')
    .where('internal_notifications.user_id', userId)
    .whereNull('internal_notifications.deleted_at')
    .modify((queryBuilder) => {
      applyNotificationActivityFilters(queryBuilder, filters);
    });
}

/** Fetch notification activities for a user. */
export async function fetchNotificationActivities(
  userId: string,
  tenantId: string,
  filters: ActivityFilters
): Promise<Activity[]> {
  try {
    if (activityClientIds(filters).length > 0) return [];

    const { knex: db, tenant } = await createTenantKnex(tenantId);
    if (!tenant) throw new Error('Tenant is required');

    const notifications = await withTransaction(db, async (trx: Knex.Transaction) =>
      buildNotificationActivitiesQuery(trx, tenant, userId, filters)
        .orderBy('internal_notifications.created_at', 'desc')
    );
    const activities = notifications.map((notification: any) =>
      mapNotificationActivity(notification)
    );

    if (activities.length > 0) {
      const cacheKey = `notification-activities:${userId}:${JSON.stringify(filters)}`;
      await cache.set(cacheKey, JSON.stringify(activities), cache.ttl.LIST, [`user:${userId}`, `type:${ActivityType.NOTIFICATION}`]);
    }
    return activities;
  } catch (error) {
    console.error('Error fetching notification activities:', error);
    return [];
  }
}

/**
 * Result of a single paged window of notification activities.
 */
export interface PagedNotificationActivities {
  activities: NotificationActivity[];
  /** Total number of notification activities matching the filters (before paging). */
  total: number;
}

/**
 * Paged variant of {@link fetchNotificationActivities} (task 29.8.46). The
 * database applies the shared filters, count, offset, and limit before rows are
 * mapped, so the focused view does not load the entire notification history.
 */
export async function fetchNotificationActivitiesPagedInternal(
  userId: string,
  tenantId: string,
  filters: ActivityFilters,
  offset: number = 0,
  limit: number = 20
): Promise<PagedNotificationActivities> {
  if (activityClientIds(filters).length > 0) return { activities: [], total: 0 };

  const { knex: db, tenant } = await createTenantKnex(tenantId);
  if (!tenant) throw new Error('Tenant is required');
  const safeOffset = Math.max(0, Math.floor(offset));
  const safeLimit = Math.max(0, Math.min(100, Math.floor(limit)));

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const baseQuery = buildNotificationActivitiesQuery(
      trx,
      tenant,
      userId,
      filters
    );
    const [{ count }] = await baseQuery.clone().count('* as count');
    const rows = await baseQuery.clone()
      .orderBy('internal_notifications.created_at', 'desc')
      .offset(safeOffset)
      .limit(safeLimit);

    return {
      activities: rows.map((row: any) => mapNotificationActivity(row)),
      total: Number(count),
    };
  });
}

/**
 * Fetch the open opportunity steps assigned to this user. Steps carry their own
 * assignee, so work handed to a colleague shows up in their feed rather than
 * only the deal owner's. Aggregation-only: the generic activities list renders
 * the base fields and follows `link`.
 */
export async function fetchOpportunityActivities(
  userId: string,
  tenantId: string,
  filters: ActivityFilters,
  viewer?: SubjectUserInput & { tenant?: string },
  requestCache?: RequestLocalAuthorizationCache
): Promise<Activity[]> {
  try {
    const { knex, tenant } = await createTenantKnex(tenantId);
    if (!tenant) throw new Error('Tenant is required');
    const effectiveViewer = resolveViewerPrincipal(viewer, userId, tenant);
    if (!(await hasPermission(effectiveViewer, 'opportunities', 'read', knex))) {
      return [];
    }

    const db = tenantDb(knex, tenant);
    const query = db.table('opportunity_steps as s');
    db.tenantJoin(query, 'opportunities as o', 's.opportunity_id', 'o.opportunity_id');
    db.tenantJoin(query, 'clients as c', 'o.client_id', 'c.client_id');

    const clientScope = await createClientScopeContext(knex, tenant, effectiveViewer, requestCache);
    const clientNarrowing = await clientScope.narrowing('client', 'c');
    clientNarrowing.apply(query);
    const scope = filters.opportunityScope ?? 'assigned';
    query
      .where('o.status', 'open')
      .where(function opportunityScopeClause() {
        // 'owned' answers "what is happening on my deals" even after a step is
        // handed to a colleague; 'assigned' stays the default personal queue.
        if (scope === 'owned') this.where('o.owner_id', userId);
        else if (scope === 'all') this.where('s.assigned_to', userId).orWhere('o.owner_id', userId);
        else this.where('s.assigned_to', userId);
      })
      .whereIn('s.status', ['current', 'planned'])
      .whereNotNull('s.due_at');

    const clientIds = activityClientIds(filters);
    if (clientIds.length > 0) query.whereIn('o.client_id', clientIds);
    if (filters.dueDateStart) query.where('s.due_at', '>=', filters.dueDateStart);
    if (filters.dueDateEnd) query.where('s.due_at', '<=', filters.dueDateEnd);
    if (filters.createdAtStart) query.where('s.created_at', '>=', filters.createdAtStart);
    if (filters.createdAtEnd) query.where('s.created_at', '<=', filters.createdAtEnd);
    if (filters.search) {
      const term = `%${filters.search}%`;
      query.where(function opportunitySearch() {
        this.whereILike('s.title', term)
          .orWhereILike('o.title', term)
          .orWhereILike('o.opportunity_number', term)
          .orWhereILike('c.client_name', term);
      });
    }

    const rows = await query.select(
      's.step_id',
      's.title as step_title',
      's.due_at',
      's.assigned_to',
      's.status as step_status',
      's.created_at',
      's.updated_at',
      'o.opportunity_id',
      'o.opportunity_number',
      'o.title as opportunity_title',
      'o.client_id',
      'c.client_name'
    );
    const now = Date.now();
    let activities: Activity[] = rows.map((row: any) => {
      const dueDate = new Date(row.due_at).toISOString();
      const overdue = row.step_status === 'current' && new Date(dueDate).getTime() < now;
      const link = `/msp/opportunities/${row.opportunity_id}`;
      return {
        id: row.step_id,
        title: row.step_title,
        description: `${row.client_name}: ${row.opportunity_title}`,
        type: ActivityType.SCHEDULE,
        status: overdue ? 'overdue' : row.step_status === 'current' ? 'open' : 'planned',
        priority: overdue ? ActivityPriority.HIGH : ActivityPriority.MEDIUM,
        dueDate,
        assignedTo: [row.assigned_to ?? userId],
        relatedEntities: [{
          id: row.opportunity_id,
          type: 'opportunity',
          name: row.opportunity_number,
          url: link,
        }],
        sourceId: row.step_id,
        sourceType: ActivityType.SCHEDULE,
        workItemId: row.step_id,
        workItemType: 'opportunity_step',
        clientId: row.client_id,
        clientName: row.client_name,
        link,
        actions: [{ id: 'view', label: 'Open opportunity' }],
        isClosed: false,
        tenant,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString(),
      };
    });
    if (filters.status?.length) {
      activities = activities.filter((activity) => filters.status!.includes(activity.status));
    }
    if (filters.priority?.length) {
      activities = activities.filter((activity) => filters.priority!.includes(activity.priority));
    }
    return activities;
  } catch (error) {
    console.error('Error fetching opportunity activities:', error);
    return [];
  }
}

/**
 * Fetch awaiting-manual-publish social post targets as schedule activities
 * (marketing module F062). Surfaced next to opportunity next actions so the
 * manual publish queue shows up in the unified activities feed. Returns []
 * unless the `marketing-module` feature flag is on for the tenant AND the
 * caller holds marketing:manage; never throws.
 */
export async function fetchMarketingActivities(
  userId: string,
  tenantId: string,
  filters: ActivityFilters,
  user: any
): Promise<Activity[]> {
  try {
    if (!user?.user_id) return [];
    // A post to publish belongs to no client.
    if (activityClientIds(filters).length > 0) return [];

    const enabled = await isFeatureFlagEnabled('marketing-module', { tenantId, userId: user.user_id });
    if (!enabled) return [];

    const { knex, tenant } = await createTenantKnex(tenantId);
    if (!tenant) throw new Error('Tenant is required');

    // user is required: the permission check must never be skippable
    // (fail-open export).
    const allowed = await hasPermission(user, 'marketing', 'manage', knex);
    if (!allowed) return [];

    const db = tenantDb(knex, tenant);
    const query = db.table('social_post_targets as t')
      .join('social_posts as p', function joinPost() {
        this.on('p.tenant', '=', 't.tenant').andOn('p.post_id', '=', 't.post_id');
      })
      .join('marketing_content as c', function joinContent() {
        this.on('c.tenant', '=', 'p.tenant').andOn('c.content_id', '=', 'p.content_id');
      })
      .join('marketing_channels as ch', function joinChannel() {
        this.on('ch.tenant', '=', 't.tenant').andOn('ch.channel_id', '=', 't.channel_id');
      })
      .where({ 't.tenant': tenant, 't.status': 'awaiting-manual-publish' });

    if (filters.dueDateStart) query.where('p.scheduled_at', '>=', filters.dueDateStart);
    if (filters.dueDateEnd) query.where('p.scheduled_at', '<=', filters.dueDateEnd);
    if (filters.createdAtStart) query.where('t.created_at', '>=', filters.createdAtStart);
    if (filters.createdAtEnd) query.where('t.created_at', '<=', filters.createdAtEnd);
    if (filters.search) {
      const term = `%${filters.search}%`;
      query.where(function marketingSearch() {
        this.whereILike('c.title', term)
          .orWhereILike('ch.name', term);
      });
    }

    const rows = await query.select(
      't.target_id',
      't.post_id',
      'p.scheduled_at',
      'c.title as content_title',
      'ch.name as channel_name',
      't.created_at',
      't.updated_at'
    );
    const now = Date.now();
    const link = '/msp/marketing/posts';
    let activities: Activity[] = rows.map((row: any) => {
      const dueDate = row.scheduled_at ? new Date(row.scheduled_at).toISOString() : new Date(row.updated_at).toISOString();
      const overdue = new Date(dueDate).getTime() < now;
      return {
        id: row.target_id,
        title: `Publish to ${row.channel_name}`,
        description: row.content_title,
        type: ActivityType.SCHEDULE,
        status: overdue ? 'overdue' : 'open',
        priority: overdue ? ActivityPriority.HIGH : ActivityPriority.MEDIUM,
        dueDate,
        assignedTo: [userId],
        relatedEntities: [{
          id: row.post_id,
          type: 'marketing_post',
          name: row.content_title,
          url: link,
        }],
        sourceId: row.target_id,
        sourceType: ActivityType.SCHEDULE,
        workItemId: row.post_id,
        workItemType: 'marketing_post',
        link,
        actions: [{ id: 'view', label: 'View queue' }],
        isClosed: false,
        tenant,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString(),
      };
    });

    if (filters.status?.length) {
      activities = activities.filter((activity) => filters.status!.includes(activity.status));
    }
    if (filters.priority?.length) {
      activities = activities.filter((activity) => filters.priority!.includes(activity.priority));
    }
    return activities;
  } catch (error) {
    console.error('Error fetching marketing activities:', error);
    return [];
  }
}
