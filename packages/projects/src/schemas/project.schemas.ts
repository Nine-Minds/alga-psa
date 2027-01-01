import { z } from 'zod';
import { tenantSchema } from '@alga-psa/validation';

// Client Portal Configuration Schema
export const clientPortalConfigSchema = z.object({
  show_phases: z.boolean().default(false),
  show_phase_completion: z.boolean().default(false),
  show_tasks: z.boolean().default(false),
  show_budget_hours: z.boolean().default(false),
  show_billing: z.boolean().default(false),
  visible_task_fields: z.array(z.string()).default(['task_name', 'due_date', 'status'])
});

// Project-related schemas
export const itemTypeSchema = z.enum(['project', 'project_task', 'ticket']);

export const standardStatusSchema = tenantSchema.extend({
  standard_status_id: z.string(),
  name: z.string(),
  item_type: itemTypeSchema,
  display_order: z.number(),
  is_closed: z.boolean()
});

export const statusSchema = tenantSchema.extend({
  status_id: z.string(),
  name: z.string(),
  status_type: itemTypeSchema,
  is_closed: z.boolean(),
  order_number: z.number().optional(),
  created_by: z.string().optional()
});

export const projectStatusMappingSchema = tenantSchema.extend({
  project_status_mapping_id: z.string(),
  project_id: z.string(),
  status_id: z.string().optional(),
  standard_status_id: z.string().optional(),
  is_standard: z.boolean(),
  custom_name: z.string().nullable(),
  display_order: z.number(),
  is_visible: z.boolean()
});

export const updateProjectStatusMappingSchema = z.object({
  custom_name: z.string().nullable().optional(),
  display_order: z.number().int().optional(),
  is_visible: z.boolean().optional(),
}).strict();

export const updateTaskDependencySchema = z.object({
  lead_lag_days: z.number().int().optional(),
  notes: z.string().optional(),
}).strict();

const budgetedHoursSchema = z.preprocess((value) => {
  if (typeof value !== 'string') {
    return value;
  }

  const trimmedValue = value.trim();
  return trimmedValue === '' ? value : Number(trimmedValue);
}, z.number().int().nonnegative().finite().safe().nullable().optional());

export const projectSchema = tenantSchema.extend({
  project_id: z.string(),
  client_id: z.string(),
  project_name: z.string(),
  description: z.string().nullable(),
  start_date: z.date().nullable(),
  end_date: z.date().nullable(),
  created_at: z.date(),
  updated_at: z.date(),
  client_name: z.string().optional(),
  wbs_code: z.string(),
  is_inactive: z.boolean(),
  status: z.string(),
  status_name: z.string().optional(),
  is_closed: z.boolean().optional(),
  assigned_to: z.string().nullable().optional(),
  contact_name_id: z.string().nullable().optional(),
  budgeted_hours: budgetedHoursSchema,
  client_portal_config: clientPortalConfigSchema.optional(),
  billing_profile_id: z.string().guid().nullable().optional(),
  // Declared here because updateProjectSchema.parse() strips unknown keys, so an
  // undeclared service_id would never reach the model.
  service_id: z.string().guid().nullable().optional()
});

export const projectPhaseSchema = tenantSchema.extend({
  phase_id: z.string(),
  project_id: z.string(),
  phase_name: z.string(),
  description: z.string().nullable(),
  start_date: z.date().nullable(),
  end_date: z.date().nullable(),
  status: z.string(),
  order_number: z.number(),
  created_at: z.date(),
  updated_at: z.date(),
  wbs_code: z.string(),
  service_id: z.string().guid().nullable().optional()
});

export const projectTaskSchema = tenantSchema.extend({
  task_id: z.string(),
  phase_id: z.string(),
  task_name: z.string(),
  description: z.string().nullable(),
  description_rich_text: z.string().nullable().optional(),
  assigned_to: z.string().guid().nullable().or(z.literal('unassigned')),
  estimated_hours: z.number().nullable(),
  actual_hours: z.number().nullable(),
  project_status_mapping_id: z.string(),
  created_at: z.date(),
  updated_at: z.date(),
  wbs_code: z.string(),
  start_date: z.date().nullable().optional(),
  due_date: z.date().nullable(),
  priority_id: z.string().guid().nullable().optional(),
  service_id: z.string().guid().nullable().optional(),
  checklist_items: z.array(z.lazy(() => taskChecklistItemSchema)).optional(),
  task_type_key: z.string().optional(),
  order_key: z.string().nullable().optional()
});

export const projectTicketLinkSchema = tenantSchema.extend({
  link_id: z.string(),
  project_id: z.string(),
  phase_id: z.string().nullable(),
  task_id: z.string().nullable(),
  ticket_id: z.string(),
  bill_under_project: z.boolean(),
  created_at: z.date()
});

export const taskChecklistItemSchema = tenantSchema.extend({
  checklist_item_id: z.string(),
  task_id: z.string(),
  item_name: z.string(),
  description: z.string().nullable(),
  assigned_to: z.string().nullable(),
  completed: z.boolean(),
  due_date: z.date().nullable(),
  created_at: z.date(),
  updated_at: z.date(),
  order_number: z.number()
});

// Input schemas (for create/update operations)
export const createProjectSchema = projectSchema.omit({
  project_id: true,
  created_at: true,
  updated_at: true,
  wbs_code: true  // wbs_code is auto-generated
});

export const updateProjectSchema = projectSchema.partial().omit({
  project_id: true,
  created_at: true,
  updated_at: true
});

export const createPhaseSchema = projectPhaseSchema.omit({
  phase_id: true,
  created_at: true,
  updated_at: true,
  tenant: true,
  wbs_code: true  // wbs_code is auto-generated
});

export const createTaskSchema = projectTaskSchema.omit({
  task_id: true,
  created_at: true,
  updated_at: true,
  tenant: true,
  wbs_code: true,  // wbs_code is auto-generated
  actual_hours: true,
}).extend({
  assigned_to: z.string().guid().nullable().or(z.literal('')).transform(val => val === '' ? null : val),
  service_id: z.string().guid().nullable().or(z.literal('')).transform(val => val === '' ? null : val).optional()
});

export const createTaskInputSchema = createTaskSchema
  .omit({ phase_id: true, checklist_items: true })
  .partial()
  .extend({ task_name: z.string() });

export const updateTaskSchema = projectTaskSchema.partial().omit({
  task_id: true,
  created_at: true,
  updated_at: true,
  tenant: true,
  actual_hours: true,
}).extend({
  // .extend replaces the key outright, so these have to restate .optional()
  // themselves — without it the surrounding .partial() is undone and every
  // partial task update is rejected with "assigned_to: Invalid input".
  assigned_to: z.string().guid().nullable().or(z.literal('')).transform(val => val === '' ? null : val).optional(),
  service_id: z.string().guid().nullable().or(z.literal('')).transform(val => val === '' ? null : val).optional()
});

export const createChecklistItemSchema = taskChecklistItemSchema.omit({
  checklist_item_id: true,
  task_id: true,
  created_at: true,
  updated_at: true,
  tenant: true
});

/** An item of a saved task form: its id when it is stored already, a temporary one or none when it is new. */
export const saveChecklistItemSchema = createChecklistItemSchema.extend({ checklist_item_id: z.string().optional() });

export const updateChecklistItemSchema = taskChecklistItemSchema.partial().omit({
  checklist_item_id: true,
  task_id: true,
  created_at: true,
  updated_at: true,
  tenant: true
});
