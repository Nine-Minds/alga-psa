import {
  createRecordProjectionPolicy,
  PROJECT_RECORD_SOURCE,
  PROJECT_TASK_CHECKLIST_ITEM_SOURCE,
  PROJECT_TASK_RECORD_SOURCE,
} from '@alga-psa/authorization/recordProjectionDescriptors';

/**
 * What a project decision lets a reader see of checklist rows. Every read that returns them goes through here.
 * A reader who may not see the task or checklist item identity gets no items; otherwise each item loses its
 * hidden fields. Without redactions the rows are returned untouched.
 *
 * The nested task projection does not apply `task_checklist_items.*` redactions, so nesting items in a task
 * row is not a substitute for this.
 */
export function projectChecklistItems<T extends object>(
  items: readonly T[],
  redactedFields: readonly string[] | null | undefined,
): T[] {
  if (!redactedFields || redactedFields.length === 0) return items as T[];
  const policy = createRecordProjectionPolicy(redactedFields, PROJECT_RECORD_SOURCE);
  if (!policy.readable('task_id', PROJECT_TASK_RECORD_SOURCE) ||
      !policy.readable('checklist_item_id', PROJECT_TASK_CHECKLIST_ITEM_SOURCE)) {
    return [];
  }
  return items.flatMap((item) => {
    const readable = policy.project(item as Record<string, unknown>, PROJECT_TASK_CHECKLIST_ITEM_SOURCE);
    return readable ? [readable as T] : [];
  });
}

/** Groups by the stored task ID before projecting, because the projection may remove `task_id` from a row. */
export function projectChecklistItemsByTask<T extends { task_id: string }>(
  items: readonly T[],
  redactedFields: readonly string[] | null | undefined,
): Record<string, T[]> {
  const byTask: Record<string, T[]> = {};
  for (const item of items) {
    (byTask[item.task_id] ??= []).push(item);
  }
  for (const [taskId, taskItems] of Object.entries(byTask)) {
    const visible = projectChecklistItems(taskItems, redactedFields);
    if (visible.length > 0) byTask[taskId] = visible;
    else delete byTask[taskId];
  }
  return byTask;
}

/** Whether counts over `completed` may be shown to this reader. */
export function isChecklistCompletionReadable(redactedFields: readonly string[] | null | undefined): boolean {
  if (!redactedFields || redactedFields.length === 0) return true;
  const policy = createRecordProjectionPolicy(redactedFields, PROJECT_RECORD_SOURCE);
  return policy.readable('task_id', PROJECT_TASK_RECORD_SOURCE)
    && policy.readable('checklist_item_id', PROJECT_TASK_CHECKLIST_ITEM_SOURCE)
    && policy.readable('completed', PROJECT_TASK_CHECKLIST_ITEM_SOURCE);
}
