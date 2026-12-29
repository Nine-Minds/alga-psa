import { createRecordProjectionPolicy } from '@alga-psa/authorization/recordProjection';
import { PROJECT_RECORD_SOURCE, PROJECT_TASK_CHECKLIST_ITEM_SOURCE } from '@alga-psa/authorization/recordProjectionDescriptors';
import { isProjectChecklistReadable, projectChecklistItems } from '@alga-psa/authorization/projectChecklistProjection';

export { isProjectChecklistReadable, projectChecklistItems };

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
  return isProjectChecklistReadable(redactedFields)
    && createRecordProjectionPolicy(redactedFields, PROJECT_RECORD_SOURCE)
      .readable('completed', PROJECT_TASK_CHECKLIST_ITEM_SOURCE);
}
