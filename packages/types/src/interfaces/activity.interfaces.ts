import type { TenantEntity } from ".";
import type { ISO8601String } from '../lib/temporal';
import { IScheduleEntry } from "./schedule.interfaces";
import { IProjectTask } from "./project.interfaces";
import { ITimeEntry } from "./timeEntry.interfaces";

export interface IWorkflowExecution {
  execution_id: string;
  tenant: string;
  workflow_name: string;
  workflow_version: string;
  current_state: string;
  status: string;
  workflow_type: 'system' | 'tenant';
  context_data?: Record<string, any>;
  created_at: string;
  updated_at: string;
  version_id?: string;
  correlation_id?: string;
}

/**
 * Types of activities that can be displayed in the User Activities Dashboard
 */
export enum ActivityType {
  SCHEDULE = 'schedule',
  PROJECT_TASK = 'projectTask',
  TICKET = 'ticket',
  TIME_ENTRY = 'timeEntry',
  WORKFLOW_TASK = 'workflowTask',
  NOTIFICATION = 'notification',
  DOCUMENT = 'document'
}

/**
 * Priority levels for activities
 */
export enum ActivityPriority {
  LOW = 'low',
  MEDIUM = 'medium',
  HIGH = 'high'
}

/**
 * Represents a related entity that can be linked to an activity
 */
export interface RelatedEntity {
  id: string;
  // 'marketing_post' is emitted by fetchMarketingActivities for awaiting-publish
  // social targets. It was missing here only because that file carried a blanket
  // @ts-nocheck; consumers already ignore kinds they do not handle.
  type: 'project' | 'ticket' | 'client' | 'contact' | 'workflow' | 'opportunity' | 'marketing_post';
  name: string;
  url?: string;
}

/**
 * Represents an action that can be performed on an activity
 */
export interface ActivityAction {
  id: string;
  label: string;
  icon?: string;
  disabled?: boolean;
  disabledReason?: string;
}

/**
 * Base interface for all activity types
 * This provides a common structure for displaying activities in the dashboard
 */
export interface ActivityBase extends TenantEntity {
  id: string;
  title: string;
  description?: string;
  type: ActivityType;
  status: string;
  statusColor?: string;
  priority: ActivityPriority;
  priorityName?: string;
  priorityColor?: string;
  dueDate?: ISO8601String;
  startDate?: ISO8601String;
  endDate?: ISO8601String;
  assignedTo?: string[];
  /** In the order of `assignedTo`. Filled only for `ActivityFilters.includeAssigneeNames`. */
  assignedToNames?: string[];
  /** The client of the item or of what it belongs to. */
  clientId?: string;
  clientName?: string;
  relatedEntities?: RelatedEntity[];
  /** Optional direct navigation target for sources without a dedicated detail drawer. */
  link?: string;
  sourceId: string;
  sourceType: ActivityType;
  actions: ActivityAction[];
  isClosed?: boolean;
  createdAt: ISO8601String;
  updatedAt: ISO8601String;
}

/**
 * Schedule-specific activity interface
 */
export interface ScheduleActivity extends ActivityBase {
  sourceType: ActivityType.SCHEDULE;
  workItemId?: string;
  workItemType?: string;
  isRecurring?: boolean;
  /** Stored UUID for a virtual recurrence occurrence; distinct from its activity id. */
  originalEntryId?: string;
  /** Validated occurrence start represented by this activity. */
  occurrenceStart?: ISO8601String;
}

/**
 * Project task-specific activity interface
 */
export interface ProjectTaskActivity extends ActivityBase {
  sourceType: ActivityType.PROJECT_TASK;
  projectId: string;
  projectName?: string;
  phaseId: string;
  phaseName?: string;
  /** The project_status_mappings.project_status_mapping_id the task is currently in */
  statusMappingId?: string;
  estimatedHours?: number;
  actualHours?: number;
  wbsCode?: string;
}

/**
 * Ticket-specific activity interface
 */
export interface TicketActivity extends ActivityBase {
  sourceType: ActivityType.TICKET;
  ticketNumber: string;
  /** Board scoping statuses for this ticket */
  boardId?: string;
  boardName?: string;
  /** Current status_id on the ticket (for the inline status picker) */
  statusId?: string;
  contactId?: string;
  contactName?: string;
  estimatedHours?: number;
}

/**
 * Time entry-specific activity interface
 */
export interface TimeEntryActivity extends ActivityBase {
  sourceType: ActivityType.TIME_ENTRY;
  workItemId: string;
  workItemType: string;
  billableDuration: number;
  timeSheetId?: string;
  approvalStatus?: string;
}

/**
 * Workflow task-specific activity interface
 */
export interface WorkflowTaskActivity extends ActivityBase {
  sourceType: ActivityType.WORKFLOW_TASK;
  executionId: string;
  formId?: string;
  contextData?: Record<string, any>;
  assignedRoles?: string[];
  claimedBy?: string;
  claimedByName?: string;
  claimedAt?: ISO8601String;
  systemTaskType?: string;
}

/**
 * Notification-specific activity interface
 */
export interface NotificationActivity extends ActivityBase {
  sourceType: ActivityType.NOTIFICATION;
  notificationId: string;
  templateName: string;
  message: string;
  isRead: boolean;
  readAt?: ISO8601String;
  link?: string;
  category?: string;
  metadata?: Record<string, any>;
}

/**
 * Document-specific activity interface
 */
export interface DocumentActivity extends ActivityBase {
  sourceType: ActivityType.DOCUMENT;
  documentId: string;
  documentName: string;
}

/**
 * Union type for all activity types
 */
export type Activity =
  | ScheduleActivity
  | ProjectTaskActivity
  | TicketActivity
  | TimeEntryActivity
  | WorkflowTaskActivity
  | NotificationActivity
  | DocumentActivity;

/**
 * Filters for querying activities
 */
export interface ActivityFilters {
  types?: ActivityType[];
  status?: string[];
  priority?: ActivityPriority[];
  priorityIds?: string[];
  assignedTo?: string[];
  dueDateStart?: ISO8601String;
  dueDateEnd?: ISO8601String;
  /**
   * Filter by activity creation date (a.k.a. "date entered"), lower bound (ISO 8601, inclusive).
   * Independent of `dueDate*` and `dateRange*`. Applies to every activity type via its `createdAt`.
   */
  createdAtStart?: ISO8601String;
  /** Filter by activity creation date ("date entered"), upper bound (ISO 8601, inclusive). */
  createdAtEnd?: ISO8601String;
  dateRangeStart?: ISO8601String;
  dateRangeEnd?: ISO8601String;
  search?: string;
  isClosed?: boolean;
  clientId?: string;
  /** Any of these clients. Takes the place of `clientId` when both are set. */
  clientIds?: string[];
  contactId?: string;
  ticketNumber?: string;
  projectId?: string;
  projectIds?: string[];
  phaseId?: string;
  phaseIds?: string[];
  isRecurring?: boolean;
  workItemType?: string;
  executionId?: string;
  includeHidden?: boolean;
  /** Narrow workflow tasks to a dedicated system scope (e.g. accounting sync exceptions). */
  taskScope?: 'accounting_exceptions';
  /** Accounting sync provider when `taskScope === 'accounting_exceptions'`. */
  accountingProvider?: 'quickbooks_online' | 'xero';
  /** Accounting organisation/connection realm when `taskScope === 'accounting_exceptions'`. */
  accountingRealm?: string;
  /**
   * Opportunity-specific: whose deal work to show — steps handed to the user
   * ('assigned', the default), work on deals they own ('owned'), or both.
   */
  opportunityScope?: 'assigned' | 'owned' | 'all';
  /** Ticket-specific: filter by board_id(s) */
  ticketBoardIds?: string[];
  /** Ticket-specific: exclude these board_id(s) */
  ticketExcludeBoardIds?: string[];
  /** Ticket-specific: filter by status_id from the statuses table */
  ticketStatusIds?: string[];
  /** Ticket-specific: exclude these status_id(s) */
  ticketExcludeStatusIds?: string[];
  /** Project task-specific: filter by project_status_mapping_id */
  projectStatusMappingIds?: string[];
  /** Project task-specific: exclude these project_id(s) */
  excludeProjectIds?: string[];
  /** Project task-specific: exclude these phase_id(s) */
  excludePhaseIds?: string[];
  /** Project task-specific: exclude these project_status_mapping_id(s) */
  excludeProjectStatusMappingIds?: string[];
  /** Ticket-specific: filter by tag definition IDs */
  ticketTagIds?: string[];
  /** Project task-specific: filter by tag definition IDs */
  projectTaskTagIds?: string[];
  /** Server-side sort column key. When omitted, default sort (priority desc, due date asc) is applied. */
  sortBy?: ActivitySortBy;
  /** Sort direction for the sortBy column. Defaults to 'asc'. */
  sortDirection?: 'asc' | 'desc';
  /**
   * View another user's activities instead of the caller's own. Requires the caller to
   * hold user_schedule:update or user_schedule:read_all (the same gate the schedule
   * calendar uses to view other users' calendars). Ignored when equal to the caller.
   */
  targetUserId?: string;
  /**
   * Collapse recurring schedule series to their first occurrence (by title, work item id and
   * work item type) after filtering and before sorting/pagination, so `totalCount` and page
   * contents count series rather than occurrences.
   */
  collapseRecurringSeries?: boolean;
  /** Look up `assignedToNames` for the returned page, for a list that has a column for them. */
  includeAssigneeNames?: boolean;
  /** Opaque continuation for the bounded schedule portion of an Activities read. */
  scheduleContinuation?: string;
  /** Opaque continuation for supplemental ad-hoc schedule items. */
  adHocContinuation?: string;
  /** Snapshot of the effective schedule range, including defaults, for cursor resumes. */
  scheduleRangeStart?: ISO8601String;
  scheduleRangeEnd?: ISO8601String;
  /** Explicit source completion state so an exhausted source does not restart. */
  scheduleSourceComplete?: boolean;
  adHocSourceComplete?: boolean;
}

/**
 * Sortable columns for server-side sorting in the activities list view.
 */
export type ActivitySortBy = 'type' | 'title' | 'status' | 'priority' | 'dueDate' | 'createdAt' | 'clientName';

/**
 * Response format for activity queries
 */
export interface ActivityResponse {
  activities: Activity[];
  totalCount: number;
  pageCount: number;
  pageSize: number;
  pageNumber: number;
  scheduleContinuation?: string | null;
  adHocContinuation?: string | null;
  scheduleRangeStart?: ISO8601String;
  scheduleRangeEnd?: ISO8601String;
  scheduleHasMore?: boolean;
  adHocHasMore?: boolean;
  scheduleSourceComplete?: boolean;
  adHocSourceComplete?: boolean;
}

/**
 * Mapper functions to convert from source models to activity models
 */

/**
 * Convert a schedule entry to an activity
 */
export function scheduleEntryToActivity(entry: IScheduleEntry): ScheduleActivity {
  return {
    id: entry.entry_id,
    title: entry.title,
    description: entry.notes,
    type: ActivityType.SCHEDULE,
    status: entry.status,
    priority: ActivityPriority.MEDIUM, // Default priority if not specified
    // Times are optional for ad-hoc entries (personal to-dos with no schedule).
    startDate: entry.scheduled_start ? entry.scheduled_start.toISOString() : undefined,
    endDate: entry.scheduled_end ? entry.scheduled_end.toISOString() : undefined,
    dueDate: entry.scheduled_end ? entry.scheduled_end.toISOString() : undefined,
    assignedTo: entry.assigned_user_ids,
    sourceId: entry.entry_id,
    sourceType: ActivityType.SCHEDULE,
    workItemId: entry.work_item_id || undefined,
    workItemType: entry.work_item_type,
    isRecurring: entry.is_recurring,
    ...(entry.original_entry_id ? {
      originalEntryId: entry.original_entry_id,
      occurrenceStart: entry.scheduled_start.toISOString(),
    } : {}),
    actions: [
      { id: 'view', label: 'View details' },
      { id: 'edit', label: 'Go to page' }
    ],
    tenant: entry.tenant,
    createdAt: entry.created_at.toISOString(),
    updatedAt: entry.updated_at.toISOString()
  };
}

/**
 * Convert a project task to an activity
 */
export function projectTaskToActivity(task: IProjectTask, projectName?: string, phaseName?: string): ProjectTaskActivity {
  return {
    id: task.task_id,
    title: task.task_name,
    description: task.description || undefined,
    type: ActivityType.PROJECT_TASK,
    status: task.project_status_mapping_id, // This will need to be resolved to a status name
    priority: ActivityPriority.MEDIUM, // Default priority if not specified
    dueDate: task.due_date?.toISOString(),
    assignedTo: task.assigned_to ? [task.assigned_to] : [],
    sourceId: task.task_id,
    sourceType: ActivityType.PROJECT_TASK,
    projectId: task.phase_id, // We need to get the project ID from the phase
    phaseId: task.phase_id,
    projectName,
    phaseName,
    estimatedHours: task.estimated_hours || undefined,
    actualHours: task.actual_hours || undefined,
    wbsCode: task.wbs_code,
    actions: [
      { id: 'view', label: 'View details' },
      { id: 'edit', label: 'Go to page' }
    ],
    tenant: task.tenant,
    createdAt: task.created_at.toISOString(),
    updatedAt: task.updated_at.toISOString()
  };
}

/**
 * Convert a time entry to an activity
 */
export function timeEntryToActivity(entry: ITimeEntry): TimeEntryActivity {
  return {
    id: entry.entry_id || '',
    title: `Time entry: ${entry.work_item_type}`,
    description: entry.notes,
    type: ActivityType.TIME_ENTRY,
    status: entry.approval_status,
    priority: ActivityPriority.MEDIUM, // Default priority
    startDate: entry.start_time,
    endDate: entry.end_time,
    assignedTo: [entry.user_id],
    sourceId: entry.entry_id || '',
    sourceType: ActivityType.TIME_ENTRY,
    workItemId: entry.work_item_id,
    workItemType: entry.work_item_type,
    billableDuration: entry.billable_duration,
    timeSheetId: entry.time_sheet_id,
    approvalStatus: entry.approval_status,
    actions: [
      { id: 'view', label: 'View details' }
    ],
    tenant: entry.tenant,
    createdAt: entry.created_at,
    updatedAt: entry.updated_at
  };
}

/**
 * Convert a workflow task to an activity
 * Note: This is a placeholder as we don't have the exact workflow task interface yet
 */
export function workflowTaskToActivity(
  task: any, // This should be replaced with the actual workflow task interface
  execution?: IWorkflowExecution
): WorkflowTaskActivity {
  const contextData = task.context_data || execution?.context_data;
  const contextClientId =
    typeof contextData?.alga_client_id === 'string' && contextData.alga_client_id.trim()
      ? contextData.alga_client_id.trim()
      : undefined;
  const contextClientName =
    typeof contextData?.client_name === 'string' && contextData.client_name.trim()
      ? contextData.client_name.trim()
      : undefined;
  const status = task.status;

  return {
    id: task.task_id,
    title: task.title || 'Workflow task',
    description: task.description,
    type: ActivityType.WORKFLOW_TASK,
    status,
    priority: mapWorkflowPriority(task.priority),
    dueDate: task.due_date,
    assignedTo: task.assigned_users || [],
    assignedRoles: task.assigned_roles || [],
    claimedBy: task.claimed_by || undefined,
    claimedAt: task.claimed_at || undefined,
    systemTaskType: task.system_task_definition_task_type || undefined,
    clientId: task.client_id || contextClientId,
    clientName: task.client_name || contextClientName,
    isClosed: status === 'completed' || status === 'cancelled' || status === 'canceled',
    sourceId: task.task_id,
    sourceType: ActivityType.WORKFLOW_TASK,
    executionId: task.execution_id || execution?.execution_id || '',
    formId: task.form_id,
    contextData,
    actions: generateWorkflowTaskActions(task),
    tenant: task.tenant || execution?.tenant || '',
    createdAt: task.created_at || execution?.created_at || new Date().toISOString(),
    updatedAt: task.updated_at || execution?.updated_at || new Date().toISOString()
  };
}

/**
 * Helper function to map workflow priority to activity priority
 */
function mapWorkflowPriority(priority?: string): ActivityPriority {
  if (!priority) return ActivityPriority.MEDIUM;
  
  switch (priority.toLowerCase()) {
    case 'high':
    case 'urgent':
    case 'critical':
      return ActivityPriority.HIGH;
    case 'low':
    case 'minor':
      return ActivityPriority.LOW;
    case 'medium':
    case 'normal':
    default:
      return ActivityPriority.MEDIUM;
  }
}

/**
 * Helper function to generate actions for workflow tasks based on their state
 */
function generateWorkflowTaskActions(task: any): ActivityAction[] {
  const actions: ActivityAction[] = [
    { id: 'view', label: 'View details' }
  ];

  // Add actions based on task state
  if (task.status !== 'completed' && task.status !== 'cancelled') {
    if (task.form_id) {
      actions.push({ id: 'complete', label: 'Complete task' });
    }
    
    if (task.can_reassign) {
      actions.push({ id: 'reassign', label: 'Reassign' });
    }
    
    if (task.can_cancel) {
      actions.push({ id: 'cancel', label: 'Cancel' });
    }
    
    // Add dismiss action for active tasks
    actions.push({ id: 'dismiss', label: 'Dismiss' });
  }

  // Add hide/unhide action based on current visibility
  if (task.is_hidden) {
    actions.push({ id: 'unhide', label: 'Unhide' });
  } else {
    actions.push({ id: 'hide', label: 'Hide' });
  }

  return actions;
}
