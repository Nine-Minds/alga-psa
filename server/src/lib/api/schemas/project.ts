/**
 * Project API Schemas
 * Validation schemas for project-related API endpoints
 */

import { z } from 'zod';
import { 
  uuidSchema, 
  createListQuerySchema, 
  createUpdateSchema,
  baseFilterSchema,
  booleanTransform,
  dateSchema
} from './common';
import { externalLinkFieldsSchema } from './externalLink';

// Project status schema - can be UUID or status name
export const projectStatusSchema = z.union([
  uuidSchema,
  z.enum(['planning', 'active', 'on_hold', 'completed', 'cancelled', 'in_progress'])
]);

// Create project schema
export const createProjectSchema = z.object({
  client_id: uuidSchema,
  project_number: z.string().min(1).max(50).optional(),
  project_name: z.string().min(1, 'Project name is required').max(255),
  description: z.string().optional(),
  start_date: dateSchema.optional(),
  end_date: dateSchema.optional(),
  wbs_code: z.string().optional(),
  is_inactive: z.boolean().optional().default(false),
  status: projectStatusSchema.optional(),
  assigned_to: uuidSchema.optional(),
  contact_name_id: uuidSchema.optional(),
  budgeted_hours: z.number().min(0).optional(),
  tags: z.array(z.string()).optional(),
  create_default_phase: z.boolean().optional().default(false)
});

// Update project schema (all fields optional)
export const updateProjectSchema = createUpdateSchema(createProjectSchema);

/** Narrows a list to records with an external link; all that are given must match the same link. */
const externalLinkFilterFields = {
  external_system: z.string().optional()
    .describe('Only records linked to this external system (registry key). With external_id or external_realm, one link has to match them all.'),
  external_id: z.string().optional().describe('Only records linked to this external id.'),
  external_realm: z.string().optional().describe('Only records with a link stored with this site. An empty value is ignored.')
};

// Project filter schema
export const projectFilterSchema = baseFilterSchema.extend({
  ...externalLinkFilterFields,
  project_name: z.string().optional(),
  project_number: z.string().optional(),
  client_id: uuidSchema.optional(),
  status: projectStatusSchema.optional(),
  assigned_to: uuidSchema.optional(),
  contact_name_id: uuidSchema.optional(),
  is_inactive: booleanTransform.optional(),
  is_closed: booleanTransform.optional(),
  has_assignment: booleanTransform.optional(),
  start_date_from: dateSchema.optional(),
  start_date_to: dateSchema.optional(),
  end_date_from: dateSchema.optional(),
  end_date_to: dateSchema.optional(),
  budgeted_hours_min: z.string().transform(val => parseFloat(val)).optional(),
  budgeted_hours_max: z.string().transform(val => parseFloat(val)).optional(),
  client_name: z.string().optional(),
  contact_name: z.string().optional(),
  wbs_code: z.string().optional()
});

// Project list query schema
export const projectListQuerySchema = createListQuerySchema(projectFilterSchema);

// Project response schema
export const projectResponseSchema = z.object({
  project_id: uuidSchema,
  client_id: uuidSchema,
  project_number: z.string(),
  project_name: z.string(),
  description: z.string().nullable(),
  start_date: dateSchema.nullable(),
  end_date: dateSchema.nullable(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  wbs_code: z.string(),
  is_inactive: z.boolean(),
  status: projectStatusSchema,
  assigned_to: uuidSchema.nullable(),
  contact_name_id: uuidSchema.nullable(),
  budgeted_hours: z.number().nullable(),
  tenant: uuidSchema,
  tags: z.array(z.string()).optional(),
  
  // Computed/joined fields
  client_name: z.string().optional(),
  status_name: z.string().optional(),
  is_closed: z.boolean().optional(),
  contact_name: z.string().optional()
});

// Project with details response schema
export const projectWithDetailsResponseSchema = projectResponseSchema.extend({
  client: z.object({
    client_id: uuidSchema,
    client_name: z.string(),
    email: z.string().nullable(),
    phone_no: z.string().nullable()
  }).optional(),
  
  contact: z.object({
    contact_name_id: uuidSchema,
    full_name: z.string(),
    email: z.string(),
    phone_number: z.string().nullable()
  }).optional(),
  
  assigned_user: z.object({
    user_id: uuidSchema,
    first_name: z.string(),
    last_name: z.string(),
    email: z.string()
  }).optional(),
  
  phases: z.array(z.object({
    phase_id: uuidSchema,
    phase_name: z.string(),
    description: z.string().nullable(),
    start_date: dateSchema.nullable(),
    end_date: dateSchema.nullable(),
    status: z.string(),
    order_number: z.number(),
    wbs_code: z.string()
  })).optional(),
  
  statistics: z.object({
    total_phases: z.number(),
    total_tasks: z.number(),
    completed_tasks: z.number(),
    total_estimated_hours: z.number(),
    total_actual_hours: z.number(),
    progress_percentage: z.number()
  }).optional()
});

// Project phase schemas
export const createProjectPhaseSchema = z.object({
  phase_name: z.string().min(1, 'Phase name is required').max(255),
  description: z.string().optional(),
  start_date: dateSchema.optional(),
  end_date: dateSchema.optional(),
  status: z.string().optional().default('planning'),
  order_number: z.number().min(0).optional(),
  wbs_code: z.string().optional()
});

export const updateProjectPhaseSchema = createUpdateSchema(createProjectPhaseSchema);

export const projectPhaseResponseSchema = z.object({
  phase_id: uuidSchema,
  project_id: uuidSchema,
  phase_name: z.string(),
  description: z.string().nullable(),
  start_date: dateSchema.nullable(),
  end_date: dateSchema.nullable(),
  status: z.string(),
  order_number: z.number(),
  order_key: z.string().optional(),
  wbs_code: z.string(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema,
  
  tasks: z.array(z.object({
    task_id: uuidSchema,
    task_name: z.string(),
    description: z.string().nullable(),
    assigned_to: uuidSchema.nullable(),
    estimated_hours: z.number().nullable(),
    actual_hours: z.number().nullable(),
    start_date: dateSchema.nullable().optional(),
    due_date: dateSchema.nullable(),
    status: z.string(),
    wbs_code: z.string()
  })).optional()
});

// External links. A link on a project is always on the project itself.
export const createProjectExternalLinkSchema = externalLinkFieldsSchema;

/** Supply `entity_type: 'project_task_comment'` and `comment_id` to link one of the task's comments. */
export const createProjectTaskExternalLinkSchema = externalLinkFieldsSchema.extend({
  entity_type: z.enum(['project_task', 'project_task_comment']).optional(),
  comment_id: uuidSchema.optional()
}).strict();

export const projectTaskListQuerySchema = z.object(externalLinkFilterFields);

// Project task schemas
export const createProjectTaskSchema = z.object({
  task_name: z.string().min(1, 'Task name is required').max(255),
  description: z.string().optional(),
  assigned_to: uuidSchema.optional(),
  estimated_hours: z.number().min(0).optional(),
  start_date: dateSchema.optional(),
  due_date: dateSchema.optional(),
  priority_id: uuidSchema.optional(),
  task_type_key: z.string().optional().default('general'),
  project_status_mapping_id: uuidSchema,
  wbs_code: z.string().optional(),
  tags: z.array(z.string()).optional(),
  external_links: z.array(externalLinkFieldsSchema).optional()
});

// Assignment, due date and priority are clearable on update (mobile's task
// detail offers Unassign and Clear), so these three accept an explicit null.
export const updateProjectTaskSchema = createUpdateSchema(createProjectTaskSchema.omit({ external_links: true })).extend({
  assigned_to: uuidSchema.nullable().optional(),
  due_date: dateSchema.nullable().optional(),
  priority_id: uuidSchema.nullable().optional()
});

export const projectTaskResponseSchema = z.object({
  task_id: uuidSchema,
  phase_id: uuidSchema,
  task_name: z.string(),
  description: z.string().nullable(),
  assigned_to: uuidSchema.nullable(),
  estimated_hours: z.number().nullable(),
  actual_hours: z.number().nullable(),
  project_status_mapping_id: uuidSchema,
  start_date: dateSchema.nullable(),
  due_date: dateSchema.nullable(),
  priority_id: uuidSchema.nullable(),
  task_type_key: z.string(),
  wbs_code: z.string(),
  order_key: z.string().optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema,
  tags: z.array(z.string()).optional(),
  
  service_id: uuidSchema.nullable().optional(),

  // Joined fields
  assigned_user_name: z.string().nullable().optional(),
  priority_name: z.string().optional(),
  status_name: z.string().nullable().optional(),
  is_closed: z.boolean().optional(),
  phase_name: z.string().nullable().optional(),
  project_id: uuidSchema.nullable().optional(),
  project_name: z.string().nullable().optional(),
  client_id: uuidSchema.nullable().optional()
});

export const projectTaskStatusMappingResponseSchema = z.object({
  project_status_mapping_id: uuidSchema,
  project_id: uuidSchema,
  status_id: uuidSchema.nullable().optional(),
  standard_status_id: uuidSchema.nullable().optional(),
  is_standard: z.boolean(),
  custom_name: z.string().nullable(),
  display_order: z.number(),
  is_visible: z.boolean(),
  tenant: uuidSchema,
  status_name: z.string(),
  name: z.string(),
  is_closed: z.boolean(),
});

// Project task checklist schemas. The table columns are item_name / completed;
// the first cut of this API spelled them item_text / is_completed, which the
// service then wrote straight to the table and failed. Both spellings are
// accepted on input and normalised to the column names.
const checklistItemInputFields = {
  item_name: z.string().min(1, 'Item name is required').optional(),
  /** @deprecated alias of item_name */
  item_text: z.string().min(1, 'Item name is required').optional(),
  description: z.string().nullable().optional(),
  assigned_to: uuidSchema.nullable().optional(),
  completed: z.boolean().optional(),
  /** @deprecated alias of completed */
  is_completed: z.boolean().optional(),
  due_date: z.string().nullable().optional(),
  order_number: z.number().int().min(0).optional()
};

type ChecklistItemInput = {
  item_name?: string;
  item_text?: string;
  completed?: boolean;
  is_completed?: boolean;
  description?: string | null;
  assigned_to?: string | null;
  due_date?: string | null;
  order_number?: number;
};

function normalizeChecklistItemInput<T extends ChecklistItemInput>(input: T) {
  const { item_text, is_completed, ...rest } = input;
  const normalized: Omit<T, 'item_text' | 'is_completed'> & { item_name?: string; completed?: boolean } = { ...rest };
  if (normalized.item_name === undefined && item_text !== undefined) normalized.item_name = item_text;
  if (normalized.completed === undefined && is_completed !== undefined) normalized.completed = is_completed;
  return normalized;
}

export const createTaskChecklistItemSchema = z.object(checklistItemInputFields)
  .transform(normalizeChecklistItemInput)
  .pipe(z.object({
    item_name: z.string().min(1, 'Item name is required'),
    description: z.string().nullable().optional(),
    assigned_to: uuidSchema.nullable().optional(),
    completed: z.boolean().optional().default(false),
    due_date: z.string().nullable().optional(),
    order_number: z.number().int().min(0).optional()
  }));

export const updateTaskChecklistItemSchema = z.object(checklistItemInputFields)
  .transform(normalizeChecklistItemInput)
  .pipe(z.object({
    item_name: z.string().min(1, 'Item name is required').optional(),
    description: z.string().nullable().optional(),
    assigned_to: uuidSchema.nullable().optional(),
    completed: z.boolean().optional(),
    due_date: z.string().nullable().optional(),
    order_number: z.number().int().min(0).optional()
  }));

export const taskChecklistItemResponseSchema = z.object({
  checklist_item_id: uuidSchema,
  task_id: uuidSchema,
  item_name: z.string(),
  description: z.string().nullable().optional(),
  assigned_to: uuidSchema.nullable().optional(),
  completed: z.boolean(),
  due_date: z.string().nullable().optional(),
  order_number: z.number().nullable(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema
});

// Project ticket link schemas
export const createProjectTicketLinkSchema = z.object({
  ticket_id: uuidSchema,
  phase_id: uuidSchema.optional(),
  task_id: uuidSchema.optional(),
  // Linking a ticket to a project means its time is project work; untick to
  // keep billing it at the client level (alga-2026-0002622).
  bill_under_project: z.boolean().optional().default(true)
});

// POST /api/v1/tickets/{id}/project-links: the same rule set as the schema
// above, minus the ticket, which the path carries.
//
// `task_id` is required even though the column is nullable. A link with a null
// task is a row no surface in the product can show -- both readers drop it
// (ProjectTaskModel.getLinkedTasksForTicket filters `task_id IS NOT NULL`,
// getAllTaskTicketLinks keys by task) -- while the billing resolver still
// counts it, so it would move a ticket's uninvoiced time with nothing on screen
// to explain it, and a second such link would silently stop attribution
// altogether (project_count > 1). Every existing writer sends a task; this
// keeps the API to the one shape the product can render and undo.
// `phase_id` stays accepted as an assertion about the task's own phase.
export const createTicketProjectLinkSchema = createProjectTicketLinkSchema
  .omit({ ticket_id: true })
  .extend({ task_id: uuidSchema });

// PATCH /api/v1/tickets/{id}/project-links/{linkId}: the one mutable field.
export const updateProjectTicketLinkSchema = z.object({
  bill_under_project: z.boolean()
});

export const projectTicketLinkResponseSchema = z.object({
  link_id: uuidSchema,
  project_id: uuidSchema,
  phase_id: uuidSchema.nullable(),
  task_id: uuidSchema.nullable(),
  ticket_id: uuidSchema,
  bill_under_project: z.boolean(),
  created_at: z.string().datetime(),
  tenant: uuidSchema,
  
  // Joined ticket details
  ticket: z.object({
    ticket_id: uuidSchema,
    ticket_number: z.string(),
    title: z.string(),
    status_name: z.string(),
    priority_name: z.string(),
    client_name: z.string()
  }).optional()
});

// Bulk operations schemas
export const bulkUpdateProjectSchema = z.object({
  projects: z.array(z.object({
    project_id: uuidSchema,
    data: updateProjectSchema
  })).min(1).max(50)
});

export const bulkAssignProjectSchema = z.object({
  project_ids: z.array(uuidSchema).min(1).max(50),
  assigned_to: uuidSchema.optional()
});

export const bulkStatusUpdateSchema = z.object({
  project_ids: z.array(uuidSchema).min(1).max(50),
  status: projectStatusSchema
});

// Project statistics schema
export const projectStatsResponseSchema = z.object({
  total_projects: z.number(),
  active_projects: z.number(),
  completed_projects: z.number(),
  on_hold_projects: z.number(),
  cancelled_projects: z.number(),
  overdue_projects: z.number(),
  projects_by_status: z.record(z.string(), z.number()),
  projects_by_client: z.record(z.string(), z.number()),
  total_budgeted_hours: z.number(),
  total_actual_hours: z.number(),
  average_project_duration: z.number().nullable(),
  projects_created_this_month: z.number(),
  projects_completed_this_month: z.number()
});

// Project search schema
export const projectSearchSchema = z.object({
  query: z.string().min(1, 'Search query is required'),
  fields: z.array(z.enum(['project_name', 'description', 'wbs_code', 'client_name'])).optional(),
  status: z.array(projectStatusSchema).optional(),
  client_ids: z.array(uuidSchema).optional(),
  assigned_to_ids: z.array(uuidSchema).optional(),
  include_inactive: booleanTransform.prefault("false"),
  limit: z.string().transform(val => parseInt(val)).pipe(z.number().min(1).max(100)).prefault('25')
});

// Project export schema
export const projectExportQuerySchema = z.object({
  format: z.enum(['csv', 'json', 'xlsx']).optional().default('csv'),
  include_inactive: booleanTransform.prefault("false"),
  include_phases: booleanTransform.prefault("false"),
  include_tasks: booleanTransform.prefault("false"),
  status: z.array(projectStatusSchema).optional(),
  client_ids: z.array(uuidSchema).optional(),
  fields: z.array(z.string()).optional()
});

// Project template schemas
export const createProjectTemplateSchema = z.object({
  template_name: z.string().min(1, 'Template name is required'),
  description: z.string().optional(),
  default_phases: z.array(z.object({
    phase_name: z.string(),
    description: z.string().optional(),
    estimated_duration_days: z.number().optional(),
    default_tasks: z.array(z.object({
      task_name: z.string(),
      description: z.string().optional(),
      estimated_hours: z.number().optional(),
      task_type_key: z.string().optional()
    })).optional()
  })).optional()
});

export const projectTemplateResponseSchema = z.object({
  template_id: uuidSchema,
  template_name: z.string(),
  description: z.string().nullable(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema,
  
  phases: z.array(z.object({
    phase_name: z.string(),
    description: z.string().nullable(),
    estimated_duration_days: z.number().nullable(),
    tasks: z.array(z.object({
      task_name: z.string(),
      description: z.string().nullable(),
      estimated_hours: z.number().nullable(),
      task_type_key: z.string()
    }))
  }))
});

// Export types for TypeScript
export type CreateProjectData = z.infer<typeof createProjectSchema>;
export type UpdateProjectData = z.infer<typeof updateProjectSchema>;
export type ProjectFilterData = z.infer<typeof projectFilterSchema>;
export type ProjectResponse = z.infer<typeof projectResponseSchema>;
export type ProjectWithDetailsResponse = z.infer<typeof projectWithDetailsResponseSchema>;
export type CreateProjectPhaseData = z.infer<typeof createProjectPhaseSchema>;
export type UpdateProjectPhaseData = z.infer<typeof updateProjectPhaseSchema>;
export type ProjectPhaseResponse = z.infer<typeof projectPhaseResponseSchema>;
export type CreateProjectTaskData = z.infer<typeof createProjectTaskSchema>;
export type UpdateProjectTaskData = z.infer<typeof updateProjectTaskSchema>;
export type ProjectTaskResponse = z.infer<typeof projectTaskResponseSchema>;
export type CreateTaskChecklistItemData = z.infer<typeof createTaskChecklistItemSchema>;
export type UpdateTaskChecklistItemData = z.infer<typeof updateTaskChecklistItemSchema>;
export type TaskChecklistItemResponse = z.infer<typeof taskChecklistItemResponseSchema>;
export type CreateProjectTicketLinkData = z.infer<typeof createProjectTicketLinkSchema>;
export type ProjectTicketLinkResponse = z.infer<typeof projectTicketLinkResponseSchema>;
export type ProjectSearchData = z.infer<typeof projectSearchSchema>;
export type ProjectExportQuery = z.infer<typeof projectExportQuerySchema>;
export type CreateProjectTemplateData = z.infer<typeof createProjectTemplateSchema>;
export type ProjectTemplateResponse = z.infer<typeof projectTemplateResponseSchema>;

// Project materials (POST /projects/{id}/materials). client_id is derived from the project and
// allow_reserved_override is an interactive confirmation, so .strict() rejects both with a 400.
export const projectMaterialBillingDestinationSchema = z.enum([
  'next_project_invoice',
  'schedule_entry',
  'separate',
  'project_completion',
  'on_hold',
]);

export const createProjectMaterialSchema = z.object({
  service_id: uuidSchema,
  quantity: z.number().int('Quantity must be a whole number').positive('Quantity must be greater than 0'),
  rate: z.number().min(0, 'Rate must be 0 or greater'),
  currency_code: z.string().trim().length(3, 'currency_code must be a 3-letter ISO code').transform((value) => value.toUpperCase()),
  description: z.string().trim().max(1000).nullable().optional(),
  // Serialized tracked products require the specific stock unit to deliver.
  unit_id: uuidSchema.nullable().optional(),
  billing_destination: projectMaterialBillingDestinationSchema.optional(),
  billing_schedule_entry_id: uuidSchema.nullable().optional(),
}).strict();

export type CreateProjectMaterialData = z.infer<typeof createProjectMaterialSchema>;

export const projectMaterialResponseSchema = z.object({
  project_material_id: uuidSchema,
  project_id: uuidSchema,
  client_id: uuidSchema,
  service_id: uuidSchema,
  service_name: z.string().nullable().optional(),
  sku: z.string().nullable().optional(),
  quantity: z.number(),
  rate: z.number().describe('Integer minor units (cents).'),
  currency_code: z.string(),
  description: z.string().nullable().optional(),
  is_billed: z.boolean(),
  billed_invoice_id: uuidSchema.nullable().optional(),
  billed_at: z.string().nullable().optional(),
  billing_destination: projectMaterialBillingDestinationSchema,
  billing_schedule_entry_id: uuidSchema.nullable().optional(),
  from_staging_line_id: uuidSchema.nullable().optional(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
  warnings: z.array(z.string()).optional()
    .describe('Present on POST only, when a delivered serialized unit could not be linked to an asset (cross-client or ambiguous serial, already linked, checkout refused or failed). The material was still added.'),
});
