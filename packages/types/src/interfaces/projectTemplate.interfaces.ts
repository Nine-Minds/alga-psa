import { TenantEntity } from "./index";
import { DependencyType, IClientPortalConfig } from "./project.interfaces";

export interface IProjectTemplate extends TenantEntity {
  template_id: string;
  template_name: string;
  description?: string;
  category?: string;

  created_by: string;
  created_at: Date;
  updated_at?: Date;

  use_count: number;
  last_used_at?: Date;
  client_portal_config?: IClientPortalConfig;
}

export interface IProjectTemplatePhase extends TenantEntity {
  template_phase_id: string;
  template_id: string;
  phase_name: string;
  description?: string;
  duration_days?: number;
  start_offset_days: number;
  order_key?: string;
}

export interface IProjectTemplateTask extends TenantEntity {
  template_task_id: string;
  template_phase_id: string;
  task_name: string;
  description?: string | null;
  description_rich_text?: string | null;
  estimated_hours?: number;
  /** Days from the phase start to the task's due date. */
  duration_days?: number;
  /** Days from the phase start to the task's start date; null leaves the start undated. */
  start_offset_days?: number | null;
  task_type_key?: string;
  priority_id?: string;
  assigned_to?: string;
  assigned_team_id?: string | null;
  template_status_mapping_id?: string;
  order_key?: string;
  service_id?: string | null; // Service for time entry prefill
}

export interface IProjectTemplateDependency extends TenantEntity {
  template_dependency_id: string;
  template_id: string;
  predecessor_task_id: string;
  successor_task_id: string;
  dependency_type: DependencyType;
  lead_lag_days: number;
  notes?: string;
}

export interface IProjectTemplateChecklistItem extends TenantEntity {
  template_checklist_id: string;
  template_task_id: string;
  item_name: string;
  description?: string;
  order_number: number;
  completed: boolean;
}

export interface IProjectTemplateStatusMapping extends TenantEntity {
  template_status_mapping_id: string;
  template_id: string;
  template_phase_id?: string;
  status_id?: string;
  standard_status_id?: string;
  unresolved_status_id?: string;
  unresolved_reason?: 'missing' | 'ambiguous';
  status_source?: 'tenant' | 'standard' | 'inline' | 'unresolved';
  custom_status_name?: string;
  custom_status_color?: string;
  display_order: number;
  // Enriched fields from join
  status_name?: string;
  color?: string;
  is_closed?: boolean;
  icon?: string | null;
  // Derived discriminated variant exposed by the shared resolver.
  statusSource?: 'tenant' | 'standard' | 'inline' | 'unresolved';
}

export interface IProjectTemplateTaskAssignment extends TenantEntity {
  template_assignment_id: string;
  template_task_id: string;
  user_id: string;
  is_primary: boolean;
}

export type AssignmentCopyMode = 'none' | 'primary_only' | 'all_agents';

export interface IProjectTemplateWithDetails extends IProjectTemplate {
  phases?: IProjectTemplatePhase[];
  tasks?: IProjectTemplateTask[];
  dependencies?: IProjectTemplateDependency[];
  checklist_items?: IProjectTemplateChecklistItem[];
  status_mappings?: IProjectTemplateStatusMapping[];
  task_assignments?: IProjectTemplateTaskAssignment[];
  unresolved_status_mapping_count?: number;
}
