import {
  coManagedColumnHidden,
  coManagedProjectFamilyMask,
  CO_MANAGED_TASK_COLUMNS,
  coManagedFieldAliases,
} from '@alga-psa/co-managed/projectFieldMask';
import { isProjectFamilyCollectionHidden, isProjectFamilyFieldHidden, projectFamilyCollectionNames, projectFamilyFieldNames, projectTaskTagsHidden } from '@alga-psa/types';
import { coManagedHiddenTaskFields } from '@alga-psa/co-managed/projectScreenRead';
import { CO_MANAGED_ASSIGNEE_NAME_ALIASES } from '@alga-psa/co-managed/sharedWorkProjection';
import { isCoManagedReadFieldHidden } from '@alga-psa/co-managed/sharedWorkRedaction';

/**
 * The task columns whose redaction makes the collections hanging off the task unsafe to return. The list mirrors
 * the shared task projection: a hidden title or body means the task's related rows would disclose the hidden work.
 */
const TASK_SCALAR_FIELDS = [
  'task_name', 'description', 'description_rich_text', 'assigned_to', 'assigned_team_id', 'estimated_hours',
  'actual_hours', 'project_status_mapping_id', 'wbs_code', 'start_date', 'due_date', 'priority_id',
];

const CHECKLIST_COLUMNS = [
  'checklist_item_id', 'task_id', 'item_name', 'description', 'assigned_to', 'completed', 'due_date',
  'created_at', 'updated_at', 'order_number',
];
const RESOURCE_COLUMNS = [
  'assignment_id', 'task_id', 'assigned_to', 'additional_user_id', 'role', 'assigned_at', 'first_name', 'last_name',
];
const TICKET_LINK_COLUMNS = [
  'link_id', 'project_id', 'phase_id', 'task_id', 'ticket_id', 'ticket_number', 'title', 'status_name',
  'is_closed', 'bill_under_project', 'created_at',
];

/** A related collection is omitted when the reader hides its whole table or any of its rendered columns. */
function relatedCollectionHidden(redactedFields: readonly string[], table: string, columns: readonly string[]): boolean {
  return isCoManagedReadFieldHidden(redactedFields, projectFamilyCollectionNames(table))
    || columns.some((column) => isProjectFamilyFieldHidden(redactedFields, table, column));
}

export interface ProjectTaskRelatedReadMask {
  /** The task row itself (its identity, title or body) is hidden, so its related rows must not be returned. */
  taskDataHidden: boolean;
  checklistHidden: boolean;
  resourcesHidden: boolean;
  ticketLinksHidden: boolean;
  tagsHidden: boolean;
  dependenciesHidden: boolean;
}

/**
 * The effective decision for the collections a task row carries. It reuses the shared task mask and column
 * predicates, so a project/read redaction hides the same related rows here as on the project detail reader.
 */
export function projectTaskRelatedReadMask(redactedFields: readonly string[]): ProjectTaskRelatedReadMask {
  const taskMask = coManagedProjectFamilyMask(redactedFields, 'project_task');
  // The canonical task aliases (`checklist_items`, `resources`, `ticket_links`, `tags`, and their
  // `values.`/`project_tasks.` forms) come from the same screen-field projection the task drawer uses.
  const hiddenTaskFields = new Set(coManagedHiddenTaskFields(redactedFields));
  for (const field of ['checklist_items', 'resources', 'ticket_links', 'tags']) {
    if (isProjectFamilyFieldHidden(redactedFields, 'project_tasks', field)) hiddenTaskFields.add(field);
  }
  const scalarHidden = (field: string) => hiddenTaskFields.has(field) || coManagedColumnHidden(redactedFields, 'project_tasks', field,
      field === 'assigned_to' || field === 'assigned_team_id' ? [...CO_MANAGED_ASSIGNEE_NAME_ALIASES, 'assigned_to_name'] :
        CO_MANAGED_TASK_COLUMNS[field] ? coManagedFieldAliases(CO_MANAGED_TASK_COLUMNS[field]) : []);
  const taskContentHidden = taskMask.dropRow || taskMask.title || taskMask.body;
  const taskDataHidden = taskContentHidden || TASK_SCALAR_FIELDS.some(scalarHidden);
  return {
    taskDataHidden,
    checklistHidden: taskContentHidden || TASK_SCALAR_FIELDS.some((field) =>
      field !== 'wbs_code' && scalarHidden(field)) || hiddenTaskFields.has('checklist_items')
      || relatedCollectionHidden(redactedFields, 'task_checklist_items', CHECKLIST_COLUMNS),
    resourcesHidden: taskDataHidden || hiddenTaskFields.has('resources')
      || relatedCollectionHidden(redactedFields, 'task_resources', RESOURCE_COLUMNS),
    ticketLinksHidden: taskDataHidden || hiddenTaskFields.has('ticket_links')
      || relatedCollectionHidden(redactedFields, 'project_ticket_links', TICKET_LINK_COLUMNS),
    tagsHidden: taskMask.dropRow || hiddenTaskFields.has('tags') || projectTaskTagsHidden(redactedFields),
    dependenciesHidden: isProjectFamilyCollectionHidden(
      redactedFields, 'project_task_dependencies', projectFamilyFieldNames('project_tasks', 'dependencies'),
    ),
  };
}
