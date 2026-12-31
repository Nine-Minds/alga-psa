import { builtWorkflowPayload, type BuiltWorkflowPayload } from '@alga-psa/event-schemas';

/**
 * SCHEDULE_ENTRY_CREATED / UPDATED / DELETED (payload.ScheduleEntry*.v1). `userId` is the acting user
 * (the schema requires it; the publish context carries the same user as the actor). `changes` is
 * free-form: `after` on create, `before`/`after` on update, `before` on delete, plus per-site extras.
 */
type ScheduleEntryEventParams = {
  entryId: string;
  userId: string;
  changes?: Record<string, unknown>;
  /** Workflow run that caused this change (set by workflow actions); omitted for non-workflow publishers. */
  workflowRunId?: string;
  /** Workflow ids that caused this change, oldest first; read by the workflow worker's lineage loop guard. */
  workflowLineage?: string[];
};

function scheduleEntryPayload(params: ScheduleEntryEventParams) {
  return {
    entryId: params.entryId,
    userId: params.userId,
    ...(params.changes ? { changes: params.changes } : {}),
    ...(params.workflowRunId ? { workflowRunId: params.workflowRunId } : {}),
    ...(params.workflowLineage ? { workflowLineage: params.workflowLineage } : {}),
  };
}

export function buildScheduleEntryCreatedPayload(
  params: ScheduleEntryEventParams
): Record<string, unknown> & BuiltWorkflowPayload<'SCHEDULE_ENTRY_CREATED'> {
  return builtWorkflowPayload('SCHEDULE_ENTRY_CREATED', scheduleEntryPayload(params));
}

export function buildScheduleEntryUpdatedPayload(
  params: ScheduleEntryEventParams
): Record<string, unknown> & BuiltWorkflowPayload<'SCHEDULE_ENTRY_UPDATED'> {
  return builtWorkflowPayload('SCHEDULE_ENTRY_UPDATED', scheduleEntryPayload(params));
}

export function buildScheduleEntryDeletedPayload(
  params: ScheduleEntryEventParams
): Record<string, unknown> & BuiltWorkflowPayload<'SCHEDULE_ENTRY_DELETED'> {
  return builtWorkflowPayload('SCHEDULE_ENTRY_DELETED', scheduleEntryPayload(params));
}
