import { createRecordProjectionPolicy } from './recordProjection';
import {
  PROJECT_RECORD_SOURCE,
  PROJECT_TASK_CHECKLIST_ITEM_SOURCE,
  PROJECT_TASK_RECORD_SOURCE,
} from './recordProjectionDescriptors';

/**
 * Whether a reader may see checklist rows at all: both the task identity and the checklist item identity must be
 * readable. Writes use the same predicate, so a checklist hidden from a reader cannot be written either.
 */
export function isProjectChecklistReadable(redactedFields: readonly string[] | null | undefined): boolean {
  if (!redactedFields || redactedFields.length === 0) return true;
  const policy = createRecordProjectionPolicy(redactedFields, PROJECT_RECORD_SOURCE);
  return policy.readable('task_id', PROJECT_TASK_RECORD_SOURCE)
    && policy.readable('checklist_item_id', PROJECT_TASK_CHECKLIST_ITEM_SOURCE);
}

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
  if (!isProjectChecklistReadable(redactedFields)) return [];
  const policy = createRecordProjectionPolicy(redactedFields, PROJECT_RECORD_SOURCE);
  return items.flatMap((item) => {
    const readable = policy.project(item as Record<string, unknown>, PROJECT_TASK_CHECKLIST_ITEM_SOURCE);
    return readable ? [readable as T] : [];
  });
}
