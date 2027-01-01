import type { IProjectTask } from '@alga-psa/types';

/**
 * Columns whose change is news to subscribers. Order and WBS codes, derived hours, the rich-text twin of the
 * description and timestamps are bookkeeping and never make an event.
 */
export const TRACKED_PROJECT_TASK_FIELDS = [
  'task_name',
  'description',
  'assigned_to',
  'assigned_team_id',
  'estimated_hours',
  'start_date',
  'due_date',
  'priority_id',
  'task_type_key',
  'service_id',
  'phase_id',
  'project_status_mapping_id',
] as const;

export type ProjectTaskChange = {
  previous: unknown;
  new: unknown;
};

function normalizeWebhookChangeValue(value: unknown): unknown {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return value;
}

function valuesEqualForWebhookChange(previous: unknown, next: unknown): boolean {
  return normalizeWebhookChangeValue(previous) === normalizeWebhookChangeValue(next);
}

export function buildProjectTaskWebhookChanges(
  before: IProjectTask,
  after: IProjectTask,
  changedFields: readonly string[]
): Record<string, ProjectTaskChange> {
  const changes: Record<string, ProjectTaskChange> = {};
  const beforeRecord = before as unknown as Record<string, unknown>;
  const afterRecord = after as unknown as Record<string, unknown>;

  for (const field of changedFields) {
    const previousValue = normalizeWebhookChangeValue(beforeRecord[field]);
    const newValue = normalizeWebhookChangeValue(afterRecord[field]);

    if (!valuesEqualForWebhookChange(previousValue, newValue)) {
      changes[field] = {
        previous: previousValue,
        new: newValue,
      };
    }
  }

  return changes;
}
