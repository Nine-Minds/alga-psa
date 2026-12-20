// server/src/interfaces/project.interfaces.ts
import { TenantEntity } from ".";
import { IUserWithRoles } from "./auth.interfaces";
import { ItemType, IStatus, IStandardStatus } from "./status.interface";
import { ITaggable } from './tag.interfaces';

// Client Portal Configuration
export interface IClientPortalConfig {
  show_phases?: boolean;                // Show phase breakdown
  show_phase_completion?: boolean;      // Show task completion % per phase
  show_tasks?: boolean;                 // Show individual tasks
  show_budget_hours?: boolean;          // Show project-level budget/spent hours card
  show_billing?: boolean;               // Show read-only project billing summary
  visible_task_fields?: string[];       // Which task fields/features to show
}

export const DEFAULT_CLIENT_PORTAL_CONFIG: IClientPortalConfig = {
  show_phases: false,
  show_phase_completion: false,
  show_tasks: false,
  show_budget_hours: false,
  show_billing: false,
  visible_task_fields: ['task_name', 'due_date', 'status']
};

export const CONFIGURABLE_TASK_FIELDS = [
  { key: 'task_name', label: 'Task Name', required: true },
  { key: 'description', label: 'Description', required: false },
  { key: 'start_date', label: 'Start Date', required: false },
  { key: 'due_date', label: 'Due Date', required: false },
  { key: 'status', label: 'Status', required: false },
  { key: 'assigned_to', label: 'Assigned To', required: false },
  { key: 'estimated_hours', label: 'Estimated Hours', required: false },
  { key: 'actual_hours', label: 'Actual Hours', required: false },
  { key: 'priority', label: 'Priority', required: false },
  { key: 'checklist_progress', label: 'Checklist', required: false },
  { key: 'services', label: 'Services', required: false },
  { key: 'dependencies', label: 'Dependencies', required: false },
  { key: 'document_uploads', label: 'Document Uploads', required: false }
];

/**
 * Lightweight status shape used by filter pickers / tree-selects that only
 * need mapping id, resolved display name, and closed flag.
 */
export interface ProjectPhaseStatus {
  mapping_id: string;
  name: string;
  is_closed: boolean;
}

/**
 * Lightweight project shape with phases + statuses attached, used by filter
 * pickers that display projects + phases as a tree without needing the full
 * project detail (statuses, users, etc.).
 */
export interface ProjectWithPhases {
  project_id: string;
  project_name: string;
  is_inactive: boolean;
  phases: Array<{
    phase_id: string;
    phase_name: string;
    wbs_code: string;
    statuses: ProjectPhaseStatus[];
  }>;
}

export interface IProjectStatusMapping extends TenantEntity {
  project_status_mapping_id: string;
  project_id: string;
  phase_id?: string;
  status_id?: string;
  standard_status_id?: string;
  is_standard: boolean;
  custom_name: string | null;
  display_order: number;
  is_visible: boolean;
  // Joined fields from statuses/standard_statuses
  status_name?: string;
  name?: string; // Alias for compatibility
  is_closed?: boolean;
}


/**
 * Which level of the project hierarchy supplied a time entry's prefilled
 * service. Resolution order is task → phase → project.
 */
export type ProjectServiceSource = 'task' | 'phase' | 'project';

export interface IProject extends TenantEntity, ITaggable {
  project_id: string;
  client_id: string;
  project_name: string;
  description: string | null;
  start_date: Date | null;
  end_date: Date | null;
  created_at: Date;
  updated_at: Date;
  client_name?: string;
  /** Logo of the project's client; attached per list by project list actions (D5). */
  client_logo_url?: string | null;
  /** Effective field restrictions for project edit controls. */
  hiddenEditFields?: string[];
  wbs_code: string;
  is_inactive: boolean;
  status: string;
  status_name?: string;
  is_closed?: boolean;
  assigned_to?: string | null;
  assigned_user?: IUserWithRoles | null;
  contact_name?: string | null;
  contact_name_id?: string | null;
  budgeted_hours?: number | null;
  project_number: string; // e.g., "PRJ-0001"
  client_portal_config?: IClientPortalConfig;
  /** Project-wide default service for time entries (lowest precedence). */
  service_id?: string | null;
}

export interface IProjectPhase extends TenantEntity {
  phase_id: string;
  project_id: string;
  phase_name: string;
  description: string | null;
  start_date: Date | null;
  end_date: Date | null;
  completed_at?: Date | string | null;
  status: string;
  order_number: number;
  order_key?: string;
  created_at: Date;
  updated_at: Date;
  wbs_code: string;
  /** Phase-wide default service for time entries; overridden by the task's own. */
  service_id?: string | null;
}

export interface IProjectTask extends TenantEntity, ITaggable {
  task_id: string;
  phase_id: string;
  task_name: string;
  description: string | null;
  description_rich_text?: string | null;
  assigned_to: string | null;
  assigned_team_id?: string | null;
  estimated_hours: number | null;
  actual_hours: number | null;
  project_status_mapping_id: string;
  /** The reader's authorization masks status information. */
  status_hidden?: true;
  /** Projected fields and collections the native editor must omit. */
  hidden_fields?: readonly string[];
  created_at: Date;
  updated_at: Date;
  wbs_code: string;
  order_key?: string;
  start_date: Date | null;
  due_date: Date | null;
  priority_id?: string | null;
  task_type_key: string;
  service_id?: string | null;
  task_type?: ITaskType;
  dependencies?: IProjectTaskDependency[];
  dependents?: IProjectTaskDependency[];
  checklist_items?: ITaskChecklistItem[];
  ticket_links?: IProjectTicketLinkWithDetails[];
  resources?: any[];
}

export interface IProjectTaskCardInfo extends IProjectTask {
  assigned_to_name: string;
}

export interface IProjectTicketLink extends TenantEntity {
  link_id: string;
  project_id: string;
  phase_id: string | null;
  task_id: string | null;
  ticket_id: string;
  /** Bills this ticket's time as project time. Default true; untick for reference-only links. */
  bill_under_project: boolean;
  created_at: Date;
}

export interface IProjectTicketLinkWithDetails extends IProjectTicketLink {
  ticket_number: string;
  title: string;
  status_name: string | null;
  is_closed: boolean | null;
  restricted?: boolean;
}

export interface ITicketLinkedTask {
  link_id: string;
  task_id: string;
  task_name: string;
  project_id: string;
  project_name: string | null;
  phase_id: string;
  phase_name: string | null;
  status_name: string | null;
  is_closed: boolean | null;
  bill_under_project: boolean;
  /** What the billing resolver will do: flagged, same client, and the ticket's only billable project. */
  bills_as_project_time?: boolean;
  restricted?: boolean;
}

export interface ITaskChecklistItem extends TenantEntity {
  checklist_item_id: string;
  task_id: string;
  item_name: string;
  description: string | null;
  assigned_to: string | null;
  completed: boolean;
  due_date: Date | null;
  created_at: Date;
  updated_at: Date;
  order_number: number;
}

export type ProjectStatus = {
  project_status_mapping_id: string;
  status_id: string;
  phase_id?: string;
  name: string;
  custom_name: string | null;
  is_visible: boolean;
  display_order: number;
  is_standard: boolean;
  is_closed: boolean;
  standard_status_id?: string;
  item_type?: ItemType;
  status_type?: ItemType;
  color?: string | null; // Hex color code from statuses table
  icon?: string | null; // Lucide icon name from statuses table
};

export interface IStandardTaskType {
  type_id: string;
  type_key: string;
  type_name: string;
  icon?: string;
  color?: string;
  display_order: number;
  is_active: boolean;
  created_at: Date;
}

export interface ICustomTaskType extends TenantEntity {
  type_id: string;
  type_key: string;
  type_name: string;
  icon?: string;
  color?: string;
  display_order: number;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

export type ITaskType = IStandardTaskType | ICustomTaskType;

export type DependencyType =
  | 'blocks'
  | 'blocked_by'
  | 'related_to';

export interface IProjectTaskDependency extends TenantEntity {
  dependency_id: string;
  predecessor_task_id: string;
  successor_task_id: string;
  dependency_type: DependencyType;
  lead_lag_days: number;
  notes?: string;
  created_at: Date;
  updated_at: Date;
  
  predecessor_task?: {
    task_id: string;
    task_name: string;
    wbs_code: string;
    task_type_key: string;
  };
  successor_task?: {
    task_id: string;
    task_name: string;
    wbs_code: string;
    task_type_key: string;
  };
}
