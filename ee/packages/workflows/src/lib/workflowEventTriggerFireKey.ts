/**
 * Deterministic `trigger_fire_key` builder for event-triggered workflow runs.
 *
 * Scoped by `(tenantId, workflowId, occurrenceId | eventId)` so:
 * - Multiple workflows matching the same event/occurrence do not collide on
 *   `workflow_runs_trigger_fire_key_unique`;
 * - Retries or duplicate deliveries of the same occurrence or event_id
 *   converge on the single existing run via pre-check and unique-index race
 *   handling;
 * - Distinct occurrences (e.g. an issue reopened after resolution) receive
 *   distinct `occurrenceId`s and launch separate runs.
 */
export function buildEventTriggerFireKey(params: {
  tenantId?: string | null;
  workflowId: string;
  eventId?: string | null;
  payload?: Record<string, unknown> | null;
}): string | null {
  const workflowId = params.workflowId?.trim();
  if (!workflowId) return null;
  const tenantPart = params.tenantId?.trim() || 'global';
  const rawOccurrenceId = params.payload?.occurrenceId;
  if (typeof rawOccurrenceId === 'string' && rawOccurrenceId.trim().length > 0) {
    return `event:${tenantPart}:${workflowId}:occurrence:${rawOccurrenceId.trim()}`;
  }
  const eventId = params.eventId?.trim();
  if (eventId) {
    return `event:${tenantPart}:${workflowId}:event:${eventId}`;
  }
  return null;
}
