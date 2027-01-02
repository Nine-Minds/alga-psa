import { SLA_AT_RISK_REMAINING_FRACTION } from '@alga-psa/shared/lib/ticketQuery/ticketSlaSql';
/**
 * SLA Service
 *
 * Main service for SLA lifecycle management. Handles:
 * - Starting SLA timers when tickets are created
 * - Recording first response times
 * - Recording resolution times
 * - Calculating SLA status
 * - Updating SLA tracking fields on tickets
 *
 * This service is used by:
 * - Ticket creation actions (to start SLA)
 * - Comment creation actions (to record first response)
 * - Ticket close actions (to record resolution)
 * - SLA timer job (to check for breaches)
 */

import { Knex } from 'knex';
import { normalizeHolidayRows } from '../utils/holidayUtils';
import { tenantDb } from '@alga-psa/db';
import {
  buildTicketResolutionSlaStageCompletionEvent,
  type WorkflowTicketSlaStageCompletionEvent,
} from '@alga-psa/shared/services/tickets/ticketSlaStageEvents';
import {
  ISlaPolicy,
  ISlaPolicyTarget,
  ISlaPolicyWithTargets,
  ISlaStatus,
  SlaTimerStatus,
  IBusinessHoursScheduleWithEntries
} from '../types';
import {
  calculateDeadline,
  calculateElapsedBusinessMinutes,
  getRemainingBusinessMinutes,
  isWithinBusinessHours,
  formatRemainingTime
} from './businessHoursCalculator';
import { SlaBackendAction } from './slaBackendActions';
import { acquireTicketSlaLock } from './slaLock';
import { buildSlaEffectiveInputsSnapshot } from '@alga-psa/shared/lib/sla/slaDeadlineExplanation';

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  tenant: string,
  table: string
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

/**
 * Result of starting SLA tracking for a ticket
 */
export interface StartSlaResult {
  success: boolean;
  sla_policy_id: string | null;
  sla_started_at: Date | null;
  sla_response_due_at: Date | null;
  sla_resolution_due_at: Date | null;
  error?: string;
  /**
   * True when the ticket was created directly in a closed status, so the SLA
   * was closed out at creation time and no timer is running.
   */
  created_in_closed_status?: boolean;
  /** A redelivered creation event found an SLA that has since been resolved. */
  already_resolved?: boolean;
  /** Dispatch with dispatchSlaBackendActions() after the transaction commits. */
  backendActions?: SlaBackendAction[];
}

/**
 * Result of recording a response or resolution
 */
export interface RecordSlaEventResult {
  success: boolean;
  met: boolean | null;
  recorded_at: Date;
  error?: string;
  /** Dispatch with dispatchSlaBackendActions() after the transaction commits. */
  backendActions?: SlaBackendAction[];
  /** Publish after commit, alongside the timer completion, for every resolution surface. */
  stageCompletionEvent?: WorkflowTicketSlaStageCompletionEvent | null;
}

/**
 * Start SLA tracking for a ticket.
 *
 * This should be called when a ticket is created. It:
 * 1. Resolves the SLA policy (client > board > default)
 * 2. Gets the target times for the ticket's priority
 * 3. Calculates due dates based on business hours
 * 4. Updates the ticket with SLA tracking fields
 *
 * Tickets created directly in a closed status never get a running timer: the
 * policy and start time are recorded for reporting, the resolution is stamped
 * at creation time, and no backend timer is started.
 * Redelivery reuses committed SLA fields without reinitializing deadlines or audit history.
 *
 * @param trx - Database transaction
 * @param tenant - Tenant ID
 * @param ticketId - Ticket ID
 * @param clientId - Client ID (for policy resolution)
 * @param boardId - Board ID (for policy resolution)
 * @param priorityId - Priority ID (for target lookup)
 * @param createdAt - When the ticket was created (SLA start time)
 */
export async function startSlaForTicket(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  clientId: string | null,
  boardId: string | null,
  priorityId: string | null,
  createdAt: Date = new Date()
): Promise<StartSlaResult> {
  try {
    await acquireTicketSlaLock(trx, tenant, ticketId);

    const currentTicket = await tenantScopedTable(trx, tenant, 'tickets')
      .where('ticket_id', ticketId)
      .select(
        'due_date', 'status_id', 'priority_id', 'sla_policy_id', 'sla_started_at',
        'sla_response_due_at', 'sla_resolution_due_at', 'sla_resolution_at',
        'sla_response_at', 'sla_paused_at', 'sla_total_pause_minutes'
      )
      .first();

    // Publication can fail after initialization commits. Recovery must use the locked
    // snapshot: recalculating from creation would erase later pause/resume or policy
    // adjustments. Reconstruct only the backend action that may not have been delivered.
    if (currentTicket?.sla_started_at) {
      const backendActions: SlaBackendAction[] = [];
      if (currentTicket.sla_policy_id && !currentTicket.sla_resolution_at) {
        const policy = await getSlaPolicyWithTargets(trx, tenant, currentTicket.sla_policy_id);
        const target = policy?.targets.find(t => t.priority_id === currentTicket.priority_id);
        if (policy && target) {
          const schedule = await getBusinessHoursSchedule(trx, tenant, policy, target);
          const startedAt = new Date(currentTicket.sla_started_at);
          const totalPauseMinutes = Number(currentTicket.sla_total_pause_minutes) || 0;
          // Targets may have been edited since initialization. Recover the clock's
          // duration from its committed deadline, removing the wall-clock pause
          // extension before counting business minutes. Null deadlines stay absent.
          const recoveredMinutes = (deadline: Date | string | null): number | null => deadline
            ? calculateElapsedBusinessMinutes(schedule, startedAt,
                new Date(new Date(deadline).getTime() - totalPauseMinutes * 60_000)).businessMinutes
            : null;
          const thresholds = await tenantScopedTable(trx, tenant, 'sla_notification_thresholds')
            .where('sla_policy_id', policy.sla_policy_id)
            .select('threshold_percent')
            .orderBy('threshold_percent', 'asc');
          backendActions.push({
            kind: 'start', ticketId, policyId: policy.sla_policy_id,
            targets: [{
              ...target,
              response_time_minutes: recoveredMinutes(currentTicket.sla_response_due_at),
              resolution_time_minutes: recoveredMinutes(currentTicket.sla_resolution_due_at),
            }], schedule,
            notificationThresholds: thresholds.map((t: { threshold_percent: number }) => t.threshold_percent),
            recoveryTiming: {
              startedAt: startedAt.toISOString(),
              responseDeadline: currentTicket.sla_response_due_at ? new Date(currentTicket.sla_response_due_at).toISOString() : null,
              resolutionDeadline: currentTicket.sla_resolution_due_at ? new Date(currentTicket.sla_resolution_due_at).toISOString() : null,
              totalPauseMinutes,
              pausedAt: currentTicket.sla_paused_at ? new Date(currentTicket.sla_paused_at).toISOString() : null,
              responseCompleted: Boolean(currentTicket.sla_response_at),
            },
          });
        }
      }
      return {
        success: true,
        sla_policy_id: currentTicket.sla_policy_id,
        sla_started_at: new Date(currentTicket.sla_started_at),
        sla_response_due_at: currentTicket.sla_response_due_at ? new Date(currentTicket.sla_response_due_at) : null,
        sla_resolution_due_at: currentTicket.sla_resolution_due_at ? new Date(currentTicket.sla_resolution_due_at) : null,
        already_resolved: Boolean(currentTicket.sla_resolution_at),
        backendActions,
      };
    }

    // 1. Resolve the SLA policy for this ticket
    const policy = await resolveSlaPolicy(trx, tenant, clientId, boardId);

    if (!policy) {
      // No SLA policy applies - that's okay, not all tickets need SLA
      return {
        success: true,
        sla_policy_id: null,
        sla_started_at: null,
        sla_response_due_at: null,
        sla_resolution_due_at: null
      };
    }

    // A ticket created directly in a closed status has nothing left to work on,
    // so its timer must never run - not even when the creation status is also
    // configured to pause SLA.
    const createdInClosedStatus = await isClosedStatus(trx, tenant, currentTicket?.status_id ?? null);

    // 3. Get the target for this priority
    const target = policy.targets.find(t => t.priority_id === priorityId);

    if (!target) {
      // No target for this priority - apply policy but no due dates
      await tenantScopedTable(trx, tenant, 'tickets')
        .where('ticket_id', ticketId)
        .update({
          sla_policy_id: policy.sla_policy_id,
          sla_started_at: createdAt,
          ...(createdInClosedStatus ? { sla_resolution_at: createdAt } : {})
        });

      return {
        success: true,
        sla_policy_id: policy.sla_policy_id,
        sla_started_at: createdAt,
        sla_response_due_at: null,
        sla_resolution_due_at: null,
        created_in_closed_status: createdInClosedStatus
      };
    }

    // 4. Get business hours schedule
    const schedule = await getBusinessHoursSchedule(trx, tenant, policy, target);

    // 5. Calculate due dates
    let responseDueAt: Date | null = null;
    let resolutionDueAt: Date | null = null;

    if (target.response_time_minutes) {
      responseDueAt = calculateDeadline(schedule, createdAt, target.response_time_minutes);
    }

    if (target.resolution_time_minutes) {
      resolutionDueAt = calculateDeadline(schedule, createdAt, target.resolution_time_minutes);
    }

    // 6. Update ticket with SLA tracking fields
    const slaUpdateData: Record<string, any> = {
      sla_policy_id: policy.sla_policy_id,
      sla_started_at: createdAt,
      sla_response_due_at: responseDueAt,
      sla_resolution_due_at: resolutionDueAt
    };

    // Created closed: stamp the resolution at creation time so the timer job
    // and the backend never treat this ticket as running.
    if (createdInClosedStatus) {
      slaUpdateData.sla_resolution_at = createdAt;
      slaUpdateData.sla_resolution_met = resolutionDueAt ? true : null;
    }

    // Auto-fill due_date from SLA resolution target if not manually set
    if (!currentTicket?.due_date && resolutionDueAt) {
      slaUpdateData.due_date = resolutionDueAt;
    }

    await tenantScopedTable(trx, tenant, 'tickets')
      .where('ticket_id', ticketId)
      .update(slaUpdateData);

    // 7. Log SLA started event
    await logSlaEvent(trx, tenant, ticketId, 'sla_started', {
      policy_id: policy.sla_policy_id,
      policy_name: policy.policy_name,
      priority_id: priorityId,
      response_target_minutes: target.response_time_minutes,
      resolution_target_minutes: target.resolution_time_minutes,
      response_due_at: responseDueAt?.toISOString(),
      resolution_due_at: resolutionDueAt?.toISOString(),
      created_in_closed_status: createdInClosedStatus,
      // Evidence for the deadline explanation: what this calculation ran on,
      // so a later policy or schedule edit cannot rewrite the account.
      effective_inputs: buildSlaEffectiveInputsSnapshot(policy, target, schedule, createdAt)
    });

    if (createdInClosedStatus) {
      await logSlaEvent(trx, tenant, ticketId, 'resolution_recorded', {
        resolved_at: createdAt.toISOString(),
        due_at: resolutionDueAt?.toISOString(),
        met: resolutionDueAt ? true : null,
        reason: 'created_in_closed_status'
      });

      // No backend action: nothing should be timing this ticket.
      return {
        success: true,
        sla_policy_id: policy.sla_policy_id,
        sla_started_at: createdAt,
        sla_response_due_at: responseDueAt,
        sla_resolution_due_at: resolutionDueAt,
        created_in_closed_status: true
      };
    }

    // Query configured notification thresholds for this policy
    const thresholdRows = await tenantScopedTable(trx, tenant, 'sla_notification_thresholds')
      .where('sla_policy_id', policy.sla_policy_id)
      .select('threshold_percent')
      .orderBy('threshold_percent', 'asc');

    const notificationThresholds = thresholdRows.map(
      (r: { threshold_percent: number }) => r.threshold_percent
    );

    return {
      success: true,
      sla_policy_id: policy.sla_policy_id,
      sla_started_at: createdAt,
      sla_response_due_at: responseDueAt,
      sla_resolution_due_at: resolutionDueAt,
      created_in_closed_status: false,
      backendActions: [{
        kind: 'start',
        ticketId,
        policyId: policy.sla_policy_id,
        targets: [target],
        schedule,
        notificationThresholds
      }]
    };
  } catch (error) {
    console.error('Error starting SLA for ticket:', error);
    return {
      success: false,
      sla_policy_id: null,
      sla_started_at: null,
      sla_response_due_at: null,
      sla_resolution_due_at: null,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * Record the first response time for a ticket.
 *
 * This should be called when an internal user posts the first public comment.
 * It marks whether the response SLA was met.
 *
 * @param trx - Database transaction
 * @param tenant - Tenant ID
 * @param ticketId - Ticket ID
 * @param respondedAt - When the response was made
 * @param respondedBy - User ID of responder
 */
export async function recordFirstResponse(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  respondedAt: Date = new Date(),
  respondedBy?: string
): Promise<RecordSlaEventResult> {
  try {
    await acquireTicketSlaLock(trx, tenant, ticketId);

    // Get current ticket SLA state
    const ticket = await tenantScopedTable(trx, tenant, 'tickets')
      .where('ticket_id', ticketId)
      .select(
        'sla_policy_id',
        'sla_response_at',
        'sla_response_due_at',
        'sla_total_pause_minutes'
      )
      .first();

    if (!ticket) {
      return { success: false, met: null, recorded_at: respondedAt, error: 'Ticket not found' };
    }

    // Skip if no SLA or already responded
    if (!ticket.sla_policy_id || ticket.sla_response_at) {
      return { success: true, met: null, recorded_at: respondedAt };
    }

    // Calculate if SLA was met
    // Due dates are already shifted forward on resume, so compare directly
    let met: boolean | null = null;
    if (ticket.sla_response_due_at) {
      met = respondedAt <= new Date(ticket.sla_response_due_at);
    }

    // Update ticket
    await tenantScopedTable(trx, tenant, 'tickets')
      .where('ticket_id', ticketId)
      .update({
        sla_response_at: respondedAt,
        sla_response_met: met
      });

    // Log event
    await logSlaEvent(trx, tenant, ticketId, 'response_recorded', {
      responded_at: respondedAt.toISOString(),
      responded_by: respondedBy,
      due_at: ticket.sla_response_due_at,
      total_pause_minutes: ticket.sla_total_pause_minutes,
      met
    });

    return {
      success: true,
      met,
      recorded_at: respondedAt,
      ...(met !== null
        ? { backendActions: [{ kind: 'complete' as const, ticketId, type: 'response' as const, met }] }
        : {})
    };
  } catch (error) {
    console.error('Error recording first response:', error);
    return {
      success: false,
      met: null,
      recorded_at: respondedAt,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * Record the resolution time for a ticket.
 *
 * This should be called when a ticket is closed/resolved.
 * It marks whether the resolution SLA was met.
 *
 * @param trx - Database transaction
 * @param tenant - Tenant ID
 * @param ticketId - Ticket ID
 * @param resolvedAt - When the ticket was resolved
 * @param resolvedBy - User ID of resolver
 * @param sourceEventId - Close event identity, used to recover its committed completion on redelivery
 */
export async function recordResolution(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  resolvedAt: Date = new Date(),
  resolvedBy?: string,
  sourceEventId?: string
): Promise<RecordSlaEventResult> {
  try {
    await acquireTicketSlaLock(trx, tenant, ticketId);

    // Publication happens after commit and may fail. Recover this delivery's exact result,
    // not a new resolution based on a ticket that may have been reopened or changed meanwhile.
    // The existing audit row and resolution write commit atomically under the ticket SLA lock.
    if (sourceEventId) {
      const recorded = await tenantScopedTable(trx, tenant, 'sla_audit_log')
        .where({ ticket_id: ticketId, event_type: 'resolution_recorded' })
        .whereRaw("event_data ->> 'source_event_id' = ?", [sourceEventId])
        .first('event_data');
      if (recorded) {
        const data = typeof recorded.event_data === 'string' ? JSON.parse(recorded.event_data) : recorded.event_data;
        const snapshot = data.completion_result;
        if (snapshot) return { ...snapshot, recorded_at: new Date(snapshot.recorded_at) };
      }
    }

    // Get current ticket SLA state
    const ticket = await tenantScopedTable(trx, tenant, 'tickets')
      .where('ticket_id', ticketId)
      .select(
        'sla_policy_id',
        'sla_resolution_at',
        'sla_resolution_due_at',
        'sla_total_pause_minutes',
        'sla_started_at',
        'entered_at'
      )
      .first();

    if (!ticket) {
      return { success: false, met: null, recorded_at: resolvedAt, error: 'Ticket not found' };
    }

    // Skip if no SLA
    if (!ticket.sla_policy_id) {
      return { success: true, met: null, recorded_at: resolvedAt };
    }

    // Calculate if SLA was met
    // Due dates are already shifted forward on resume, so compare directly
    let met: boolean | null = null;
    if (ticket.sla_resolution_due_at) {
      met = resolvedAt <= new Date(ticket.sla_resolution_due_at);
    }

    // Update ticket
    await tenantScopedTable(trx, tenant, 'tickets')
      .where('ticket_id', ticketId)
      .update({
        sla_resolution_at: resolvedAt,
        sla_resolution_met: met
      });

    const result: RecordSlaEventResult = {
      success: true,
      met,
      recorded_at: resolvedAt,
      stageCompletionEvent: buildTicketResolutionSlaStageCompletionEvent({
        tenantId: tenant,
        ticketId,
        slaPolicyId: ticket.sla_policy_id,
        slaStartedAt: ticket.sla_started_at,
        slaResolutionDueAt: ticket.sla_resolution_due_at,
        enteredAt: ticket.entered_at,
        closedAt: resolvedAt,
      }),
      backendActions: [{ kind: 'complete', ticketId, type: 'resolution', met }]
    };

    await logSlaEvent(trx, tenant, ticketId, 'resolution_recorded', {
      resolved_at: resolvedAt.toISOString(),
      resolved_by: resolvedBy,
      due_at: ticket.sla_resolution_due_at,
      total_pause_minutes: ticket.sla_total_pause_minutes,
      met,
      ...(sourceEventId ? { source_event_id: sourceEventId, completion_result: result } : {}),
    });
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('Error recording resolution:', error);

    // Best-effort: write a resolution_failed row to sla_audit_log so silent
    // failures show up alongside the success rows. The transaction may already
    // be aborted from the original error — swallow any inner failure so we
    // never make things worse.
    try {
      await logSlaEvent(trx, tenant, ticketId, 'resolution_failed', {
        resolved_at: resolvedAt.toISOString(),
        resolved_by: resolvedBy,
        error: message
      });
    } catch (auditError) {
      console.error('Failed to write resolution_failed audit row:', auditError);
    }

    return {
      success: false,
      met: null,
      recorded_at: resolvedAt,
      error: message
    };
  }
}

/**
 * Get the current SLA status for a ticket.
 *
 * This calculates real-time remaining time and status.
 *
 * @param trx - Database transaction or connection
 * @param tenant - Tenant ID
 * @param ticketId - Ticket ID
 */
export async function getSlaStatus(
  trx: Knex | Knex.Transaction,
  tenant: string,
  ticketId: string
): Promise<ISlaStatus | null> {
  // Get ticket SLA data
  const ticket = await tenantScopedTable(trx, tenant, 'tickets')
    .where('ticket_id', ticketId)
    .select(
      'sla_policy_id',
      'sla_started_at',
      'sla_response_due_at',
      'sla_response_at',
      'sla_response_met',
      'sla_resolution_due_at',
      'sla_resolution_at',
      'sla_resolution_met',
      'sla_paused_at',
      'sla_total_pause_minutes',
      'priority_id'
    )
    .first();

  if (!ticket || !ticket.sla_policy_id) {
    return null;
  }

  const now = new Date();
  const isPaused = ticket.sla_paused_at !== null;
  const totalPauseMinutes = ticket.sla_total_pause_minutes || 0;

  // Calculate current pause time if currently paused
  let currentPauseMinutes = 0;
  if (isPaused && ticket.sla_paused_at) {
    currentPauseMinutes = Math.floor(
      (now.getTime() - new Date(ticket.sla_paused_at).getTime()) / 60000
    );
  }

  // Due dates are shifted forward on each resume, so completed pauses are
  // already reflected in the stored values. Only the ongoing pause (if any)
  // needs to be added for real-time remaining time calculations.
  const effectivePauseMinutes = currentPauseMinutes;

  // Calculate remaining times
  let responseRemaining: number | undefined;
  let resolutionRemaining: number | undefined;

  if (ticket.sla_response_due_at && !ticket.sla_response_at) {
    // Response not yet made
    const adjustedDue = new Date(
      new Date(ticket.sla_response_due_at).getTime() + effectivePauseMinutes * 60000
    );
    responseRemaining = Math.floor((adjustedDue.getTime() - now.getTime()) / 60000);
  }

  if (ticket.sla_resolution_due_at && !ticket.sla_resolution_at) {
    // Not yet resolved
    const adjustedDue = new Date(
      new Date(ticket.sla_resolution_due_at).getTime() + effectivePauseMinutes * 60000
    );
    resolutionRemaining = Math.floor((adjustedDue.getTime() - now.getTime()) / 60000);
  }

  // Determine status
  let status: SlaTimerStatus = 'on_track';

  if (isPaused) {
    status = 'paused';
  } else if (ticket.sla_response_met === false || (responseRemaining !== undefined && responseRemaining < 0)) {
    status = 'response_breached';
  } else if (ticket.sla_resolution_met === false || (resolutionRemaining !== undefined && resolutionRemaining < 0)) {
    status = 'resolution_breached';
  } else {
    // Check if at risk (within 25% of deadline)
    if (responseRemaining !== undefined && ticket.sla_response_due_at) {
      const totalResponseMinutes = Math.floor(
        (new Date(ticket.sla_response_due_at).getTime() - new Date(ticket.sla_started_at).getTime()) / 60000
      );
      if (responseRemaining <= totalResponseMinutes * SLA_AT_RISK_REMAINING_FRACTION) {
        status = 'at_risk';
      }
    }
    if (resolutionRemaining !== undefined && ticket.sla_resolution_due_at) {
      const totalResolutionMinutes = Math.floor(
        (new Date(ticket.sla_resolution_due_at).getTime() - new Date(ticket.sla_started_at).getTime()) / 60000
      );
      if (resolutionRemaining <= totalResolutionMinutes * SLA_AT_RISK_REMAINING_FRACTION) {
        status = 'at_risk';
      }
    }
  }

  return {
    status,
    response_remaining_minutes: responseRemaining,
    resolution_remaining_minutes: resolutionRemaining,
    is_paused: isPaused,
    pause_reason: isPaused ? 'status_pause' : undefined, // TODO: Get actual reason
    total_pause_minutes: effectivePauseMinutes
  };
}

/**
 * Update SLA when ticket priority changes.
 *
 * When priority changes, we recalculate due dates based on elapsed time.
 * The elapsed business time carries over, but targets change.
 *
 * @param trx - Database transaction
 * @param tenant - Tenant ID
 * @param ticketId - Ticket ID
 * @param newPriorityId - New priority ID
 * @param changedBy - User who made the change
 */
export async function handlePriorityChange(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  newPriorityId: string,
  changedBy?: string
): Promise<{ backendActions: SlaBackendAction[] }> {
  await acquireTicketSlaLock(trx, tenant, ticketId);

  // Get current ticket state
  const ticket = await tenantScopedTable(trx, tenant, 'tickets')
    .where('ticket_id', ticketId)
    .select(
      'sla_policy_id',
      'sla_started_at',
      'sla_response_at',
      'sla_resolution_at',
      'sla_resolution_due_at',
      'sla_total_pause_minutes',
      'client_id',
      'board_id',
      'priority_id',
      'due_date'
    )
    .first();

  if (!ticket || !ticket.sla_policy_id || !ticket.sla_started_at) {
    return { backendActions: [] };
  }

  const oldPriorityId = ticket.priority_id;

  // Get the policy with targets
  const policy = await getSlaPolicyWithTargets(trx, tenant, ticket.sla_policy_id);
  if (!policy) return { backendActions: [] };

  // Get new target
  const newTarget = policy.targets.find(t => t.priority_id === newPriorityId);
  if (!newTarget) return { backendActions: [] };

  // Get business hours schedule
  const schedule = await getBusinessHoursSchedule(trx, tenant, policy, newTarget);

  // Recalculate due dates from original start time
  const startedAt = new Date(ticket.sla_started_at);
  let newResponseDue: Date | null = null;
  let newResolutionDue: Date | null = null;

  if (newTarget.response_time_minutes && !ticket.sla_response_at) {
    newResponseDue = calculateDeadline(schedule, startedAt, newTarget.response_time_minutes);
  }

  if (newTarget.resolution_time_minutes && !ticket.sla_resolution_at) {
    newResolutionDue = calculateDeadline(schedule, startedAt, newTarget.resolution_time_minutes);
  }

  // Shift new due dates by accumulated pause time (since due dates are
  // shifted forward on each resume, recalculated dates need the same shift)
  const totalPauseMs = (ticket.sla_total_pause_minutes || 0) * 60000;
  if (newResponseDue && totalPauseMs > 0) {
    newResponseDue = new Date(newResponseDue.getTime() + totalPauseMs);
  }
  if (newResolutionDue && totalPauseMs > 0) {
    newResolutionDue = new Date(newResolutionDue.getTime() + totalPauseMs);
  }

  // Build update data
  const priorityUpdateData: Record<string, any> = {
    sla_response_due_at: ticket.sla_response_at ? undefined : newResponseDue,
    sla_resolution_due_at: ticket.sla_resolution_at ? undefined : newResolutionDue
  };

  // Keep due_date in sync if it matches the old SLA resolution deadline
  if (newResolutionDue && ticket.due_date && ticket.sla_resolution_due_at) {
    const oldResolutionDue = new Date(ticket.sla_resolution_due_at);
    const dueDate = new Date(ticket.due_date);
    if (Math.abs(dueDate.getTime() - oldResolutionDue.getTime()) < 60000) {
      priorityUpdateData.due_date = newResolutionDue;
    }
  }

  // Update ticket
  await tenantScopedTable(trx, tenant, 'tickets')
    .where('ticket_id', ticketId)
    .update(priorityUpdateData);

  // Log event
  await logSlaEvent(trx, tenant, ticketId, 'priority_changed', {
    old_priority_id: oldPriorityId,
    new_priority_id: newPriorityId,
    new_response_due_at: newResponseDue?.toISOString(),
    new_resolution_due_at: newResolutionDue?.toISOString(),
    total_pause_minutes_applied: ticket.sla_total_pause_minutes,
    changed_by: changedBy,
    effective_inputs: buildSlaEffectiveInputsSnapshot(
      policy, newTarget, schedule, startedAt, ticket.sla_total_pause_minutes || 0
    )
  });

  // Restart backend timers on the recalculated deadlines. When both stages
  // are already recorded nothing was recalculated, so leave the backend alone.
  if (!newResponseDue && !newResolutionDue) {
    return { backendActions: [] };
  }

  return {
    backendActions: [
      { kind: 'cancel', tenantId: tenant, ticketId },
      { kind: 'start', ticketId, policyId: policy.sla_policy_id, targets: [newTarget], schedule }
    ]
  };
}

/**
 * Update SLA tracking when the SLA policy changes for a ticket.
 *
 * Returns backend actions (cancel the existing workflow, start a new one
 * with the updated targets) for the caller to dispatch after commit.
 */
export async function handlePolicyChange(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  newPolicyId: string | null,
  changedBy?: string
): Promise<{ backendActions: SlaBackendAction[] }> {
  await acquireTicketSlaLock(trx, tenant, ticketId);

  const ticket = await tenantScopedTable(trx, tenant, 'tickets')
    .where('ticket_id', ticketId)
    .select(
      'sla_started_at',
      'sla_resolution_due_at',
      'sla_total_pause_minutes',
      'priority_id',
      'client_id',
      'board_id',
      'due_date'
    )
    .first();

  if (!ticket) {
    return { backendActions: [] };
  }

  if (!newPolicyId) {
    await tenantScopedTable(trx, tenant, 'tickets')
      .where('ticket_id', ticketId)
      .update({
        sla_policy_id: null,
        sla_response_due_at: null,
        sla_resolution_due_at: null
      });

    await logSlaEvent(trx, tenant, ticketId, 'sla_policy_cleared', {
      changed_by: changedBy
    });

    return { backendActions: [{ kind: 'cancel', tenantId: tenant, ticketId }] };
  }

  const policy = await getSlaPolicyWithTargets(trx, tenant, newPolicyId);
  if (!policy) {
    return { backendActions: [] };
  }

  const target = policy.targets.find(t => t.priority_id === ticket.priority_id);
  if (!target) {
    await tenantScopedTable(trx, tenant, 'tickets')
      .where('ticket_id', ticketId)
      .update({
        sla_policy_id: policy.sla_policy_id,
        sla_response_due_at: null,
        sla_resolution_due_at: null
      });
    return { backendActions: [] };
  }

  const schedule = await getBusinessHoursSchedule(trx, tenant, policy, target);
  const startedAt = ticket.sla_started_at ? new Date(ticket.sla_started_at) : new Date();

  let responseDueAt = target.response_time_minutes
    ? calculateDeadline(schedule, startedAt, target.response_time_minutes)
    : null;
  let resolutionDueAt = target.resolution_time_minutes
    ? calculateDeadline(schedule, startedAt, target.resolution_time_minutes)
    : null;

  // Shift new due dates by accumulated pause time
  const totalPauseMs = (ticket.sla_total_pause_minutes || 0) * 60000;
  if (responseDueAt && totalPauseMs > 0) {
    responseDueAt = new Date(responseDueAt.getTime() + totalPauseMs);
  }
  if (resolutionDueAt && totalPauseMs > 0) {
    resolutionDueAt = new Date(resolutionDueAt.getTime() + totalPauseMs);
  }

  const policyUpdateData: Record<string, any> = {
    sla_policy_id: policy.sla_policy_id,
    sla_started_at: startedAt,
    sla_response_due_at: responseDueAt,
    sla_resolution_due_at: resolutionDueAt
  };

  // Keep due_date in sync if it matches the old SLA resolution deadline
  if (resolutionDueAt && ticket.due_date && ticket.sla_resolution_due_at) {
    const oldResolutionDue = new Date(ticket.sla_resolution_due_at);
    const dueDate = new Date(ticket.due_date);
    if (Math.abs(dueDate.getTime() - oldResolutionDue.getTime()) < 60000) {
      policyUpdateData.due_date = resolutionDueAt;
    }
  }

  await tenantScopedTable(trx, tenant, 'tickets')
    .where('ticket_id', ticketId)
    .update(policyUpdateData);

  await logSlaEvent(trx, tenant, ticketId, 'sla_policy_changed', {
    new_policy_id: policy.sla_policy_id,
    response_due_at: responseDueAt?.toISOString(),
    resolution_due_at: resolutionDueAt?.toISOString(),
    total_pause_minutes_applied: ticket.sla_total_pause_minutes,
    changed_by: changedBy,
    effective_inputs: buildSlaEffectiveInputsSnapshot(
      policy, target, schedule, startedAt, ticket.sla_total_pause_minutes || 0
    )
  });

  return {
    backendActions: [
      { kind: 'cancel', tenantId: tenant, ticketId },
      { kind: 'start', ticketId, policyId: policy.sla_policy_id, targets: [target], schedule }
    ]
  };
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Resolve which SLA policy applies to a ticket.
 * Priority: Client > Board > Tenant Default
 */
async function resolveSlaPolicy(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string | null,
  boardId: string | null
): Promise<ISlaPolicyWithTargets | null> {
  // 1. Check client-specific policy
  if (clientId) {
    const client = await tenantScopedTable(trx, tenant, 'clients')
      .where('client_id', clientId)
      .select('sla_policy_id')
      .first();

    if (client?.sla_policy_id) {
      const policy = await getSlaPolicyWithTargets(trx, tenant, client.sla_policy_id);
      if (policy) return policy;
    }
  }

  // 2. Check board-specific policy
  if (boardId) {
    const board = await tenantScopedTable(trx, tenant, 'boards')
      .where('board_id', boardId)
      .select('sla_policy_id')
      .first();

    if (board?.sla_policy_id) {
      const policy = await getSlaPolicyWithTargets(trx, tenant, board.sla_policy_id);
      if (policy) return policy;
    }
  }

  // 3. Fall back to tenant default
  const defaultPolicy = await tenantScopedTable(trx, tenant, 'sla_policies')
    .where('is_default', true)
    .first();

  if (defaultPolicy) {
    return getSlaPolicyWithTargets(trx, tenant, defaultPolicy.sla_policy_id);
  }

  return null;
}

/**
 * Check whether a status is a closed status.
 */
async function isClosedStatus(
  trx: Knex | Knex.Transaction,
  tenant: string,
  statusId: string | null
): Promise<boolean> {
  if (!statusId) return false;

  const status = await tenantScopedTable(trx, tenant, 'statuses')
    .where('status_id', statusId)
    .select('is_closed')
    .first();

  return status?.is_closed === true;
}

/**
 * Get an SLA policy with its targets.
 */
async function getSlaPolicyWithTargets(
  trx: Knex | Knex.Transaction,
  tenant: string,
  policyId: string
): Promise<ISlaPolicyWithTargets | null> {
  const policy = await tenantScopedTable(trx, tenant, 'sla_policies')
    .where('sla_policy_id', policyId)
    .first();

  if (!policy) return null;

  const targets = await tenantScopedTable(trx, tenant, 'sla_policy_targets')
    .where('sla_policy_id', policyId);

  return {
    ...policy,
    targets
  };
}

/**
 * Get the business hours schedule for an SLA policy/target.
 */
async function getBusinessHoursSchedule(
  trx: Knex | Knex.Transaction,
  tenant: string,
  policy: ISlaPolicy,
  target: ISlaPolicyTarget
): Promise<IBusinessHoursScheduleWithEntries> {
  // If target is 24x7, return a 24x7 schedule
  if (target.is_24x7) {
    return {
      tenant,
      schedule_id: '24x7',
      schedule_name: '24x7',
      timezone: 'UTC',
      is_default: false,
      is_24x7: true,
      entries: [],
      holidays: []
    };
  }

  // Get schedule from policy
  if (policy.business_hours_schedule_id) {
    const schedule = await tenantScopedTable(trx, tenant, 'business_hours_schedules')
      .where('schedule_id', policy.business_hours_schedule_id)
      .first();

    if (schedule) {
      const entries = await tenantScopedTable(trx, tenant, 'business_hours_entries')
        .where('schedule_id', schedule.schedule_id);

      const holidays = await tenantScopedTable(trx, tenant, 'holidays')
        .where(function() {
          this.whereNull('schedule_id')
            .orWhere('schedule_id', schedule.schedule_id);
        });

      return {
        ...schedule,
        entries,
        holidays: normalizeHolidayRows(holidays)
      };
    }
  }

  // Fall back to default schedule
  const defaultSchedule = await tenantScopedTable(trx, tenant, 'business_hours_schedules')
    .where('is_default', true)
    .first();

  if (defaultSchedule) {
    const entries = await tenantScopedTable(trx, tenant, 'business_hours_entries')
      .where('schedule_id', defaultSchedule.schedule_id);

    const holidays = await tenantScopedTable(trx, tenant, 'holidays')
      .where(function() {
        this.whereNull('schedule_id')
          .orWhere('schedule_id', defaultSchedule.schedule_id);
      });

    return {
      ...defaultSchedule,
      entries,
      holidays: normalizeHolidayRows(holidays)
    };
  }

  // Ultimate fallback: 24x7
  return {
    tenant,
    schedule_id: '24x7-fallback',
    schedule_name: '24x7 (Fallback)',
    timezone: 'UTC',
    is_default: false,
    is_24x7: true,
    entries: [],
    holidays: []
  };
}

/**
 * Log an SLA event to the audit log.
 */
async function logSlaEvent(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  eventType: string,
  eventData: Record<string, unknown>,
  triggeredBy?: string
): Promise<void> {
  await tenantScopedTable(trx, tenant, 'sla_audit_log').insert({
    tenant,
    ticket_id: ticketId,
    event_type: eventType,
    event_data: JSON.stringify(eventData),
    triggered_by: triggeredBy || null
  });
}
