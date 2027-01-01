/**
 * SLA Pause Service
 *
 * Handles pausing and resuming SLA timers based on:
 * - Ticket status changes (status-based pause)
 * - Response state changes (awaiting client pause)
 *
 * When SLA is paused:
 * - sla_paused_at is set to the pause timestamp
 * - The pause reason is logged to the audit log
 *
 * When SLA is resumed:
 * - sla_paused_at is cleared
 * - sla_total_pause_minutes is incremented by the pause duration
 * - The resume event is logged to the audit log
 *
 * This service is called by:
 * - Ticket update actions (status changes)
 * - Comment creation actions (response state changes)
 * - Event subscribers
 */

import { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { SlaPauseReason } from '../types';
import { SlaBackendAction } from './slaBackendActions';
import { activeSlaPauseCondition } from '@alga-psa/shared/lib/sla/slaPauseConditions';
import { acquireTicketSlaLock } from './slaLock';

/**
 * Result of a pause/resume operation
 */
export interface PauseResult {
  success: boolean;
  was_paused: boolean;
  is_now_paused: boolean;
  pause_duration_minutes?: number;
  error?: string;
  /** Dispatch with dispatchSlaBackendActions() after the transaction commits. */
  backendActions?: SlaBackendAction[];
}

/**
 * Pause the SLA timer for a ticket.
 *
 * This should be called when:
 * - Ticket status changes to a status configured to pause SLA
 * - Ticket response state changes to 'awaiting_client' (if enabled)
 *
 * If SLA is already paused, this is a no-op.
 *
 * @param trx - Database transaction
 * @param tenant - Tenant ID
 * @param ticketId - Ticket ID
 * @param reason - Why the SLA is being paused
 * @param triggeredBy - User ID who triggered the pause (optional)
 */
export async function pauseSla(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  reason: SlaPauseReason,
  triggeredBy?: string
): Promise<PauseResult> {
  try {
    await acquireTicketSlaLock(trx, tenant, ticketId);
    const scopedDb = tenantDb(trx, tenant);

    // Get current ticket state
    const ticket = await scopedDb.table('tickets')
      .where({ ticket_id: ticketId })
      .select('sla_policy_id', 'sla_paused_at', 'status_id')
      .first();

    if (!ticket) {
      return { success: false, was_paused: false, is_now_paused: false, error: 'Ticket not found' };
    }

    // Skip if no SLA tracking
    if (!ticket.sla_policy_id) {
      return { success: true, was_paused: false, is_now_paused: false };
    }

    // Check if already paused
    if (ticket.sla_paused_at) {
      return { success: true, was_paused: true, is_now_paused: true };
    }

    const now = new Date();

    // Pause the SLA
    await scopedDb.table('tickets')
      .where({ ticket_id: ticketId })
      .update({
        sla_paused_at: now
      });

    // Log the pause event
    await logPauseEvent(trx, tenant, ticketId, 'paused', reason, {
      paused_at: now.toISOString(),
      status_id: ticket.status_id,
      triggered_by: triggeredBy
    });

    return {
      success: true,
      was_paused: false,
      is_now_paused: true,
      backendActions: [{ kind: 'pause', ticketId, reason }]
    };
  } catch (error) {
    console.error('Error pausing SLA:', error);
    return {
      success: false,
      was_paused: false,
      is_now_paused: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * Resume the SLA timer for a ticket.
 *
 * This should be called when:
 * - Ticket status changes from a pause-configured status to a non-pause status
 * - Ticket response state changes from 'awaiting_client' (if that was the pause reason)
 *
 * If SLA is not paused, this is a no-op.
 *
 * @param trx - Database transaction
 * @param tenant - Tenant ID
 * @param ticketId - Ticket ID
 * @param triggeredBy - User ID who triggered the resume (optional)
 */
export async function resumeSla(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  triggeredBy?: string
): Promise<PauseResult> {
  try {
    await acquireTicketSlaLock(trx, tenant, ticketId);
    const scopedDb = tenantDb(trx, tenant);

    // Get current ticket state (including due dates for shifting)
    const ticket = await scopedDb.table('tickets')
      .where({ ticket_id: ticketId })
      .select(
        'sla_policy_id', 'sla_paused_at', 'sla_total_pause_minutes', 'status_id',
        'sla_response_due_at', 'sla_response_at',
        'sla_resolution_due_at', 'sla_resolution_at',
        'due_date'
      )
      .first();

    if (!ticket) {
      return { success: false, was_paused: false, is_now_paused: false, error: 'Ticket not found' };
    }

    // Skip if no SLA tracking
    if (!ticket.sla_policy_id) {
      return { success: true, was_paused: false, is_now_paused: false };
    }

    // Check if not paused
    if (!ticket.sla_paused_at) {
      return { success: true, was_paused: false, is_now_paused: false };
    }

    const now = new Date();
    const pausedAt = new Date(ticket.sla_paused_at);
    const pauseDurationMinutes = Math.floor((now.getTime() - pausedAt.getTime()) / 60000);
    const newTotalPauseMinutes = (ticket.sla_total_pause_minutes || 0) + pauseDurationMinutes;
    const shiftMs = pauseDurationMinutes * 60000;

    // Resume the SLA and shift due dates forward by pause duration
    const updateData: Record<string, any> = {
      sla_paused_at: null,
      sla_total_pause_minutes: newTotalPauseMinutes
    };

    // Shift response due date forward (only if not yet responded)
    if (ticket.sla_response_due_at && !ticket.sla_response_at) {
      updateData.sla_response_due_at = new Date(
        new Date(ticket.sla_response_due_at).getTime() + shiftMs
      );
    }

    // Shift resolution due date forward (only if not yet resolved)
    if (ticket.sla_resolution_due_at && !ticket.sla_resolution_at) {
      const oldResolutionDue = new Date(ticket.sla_resolution_due_at);
      const newResolutionDue = new Date(oldResolutionDue.getTime() + shiftMs);
      updateData.sla_resolution_due_at = newResolutionDue;

      // Keep due_date in sync if it matches the old SLA resolution deadline
      // (i.e., it was auto-filled from SLA and not manually changed)
      if (ticket.due_date) {
        const dueDate = new Date(ticket.due_date);
        if (Math.abs(dueDate.getTime() - oldResolutionDue.getTime()) < 60000) {
          updateData.due_date = newResolutionDue;
        }
      }
    }

    await scopedDb.table('tickets')
      .where({ ticket_id: ticketId })
      .update(updateData);

    // Log the resume event
    await logPauseEvent(trx, tenant, ticketId, 'resumed', null, {
      resumed_at: now.toISOString(),
      paused_at: pausedAt.toISOString(),
      pause_duration_minutes: pauseDurationMinutes,
      new_total_pause_minutes: newTotalPauseMinutes,
      due_dates_shifted: shiftMs > 0,
      status_id: ticket.status_id,
      triggered_by: triggeredBy
    });

    return {
      success: true,
      was_paused: true,
      is_now_paused: false,
      pause_duration_minutes: pauseDurationMinutes,
      backendActions: [{ kind: 'resume', ticketId }]
    };
  } catch (error) {
    console.error('Error resuming SLA:', error);
    return {
      success: false,
      was_paused: true,
      is_now_paused: true,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * Handle a status change and update SLA pause state accordingly.
 *
 * This is the main entry point for status-based pause logic.
 * It checks if the new status is configured to pause SLA and
 * pauses/resumes accordingly.
 *
 * @param trx - Database transaction
 * @param tenant - Tenant ID
 * @param ticketId - Ticket ID
 * @param oldStatusId - Previous status ID
 * @param newStatusId - New status ID
 * @param triggeredBy - User ID who made the change
 */
export async function handleStatusChange(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  oldStatusId: string | null,
  newStatusId: string,
  triggeredBy?: string
): Promise<PauseResult> {
  try {
    // Take the per-ticket lock before reading pause state so concurrent
    // SLA writers can't interleave between this read and the pause/resume.
    await acquireTicketSlaLock(trx, tenant, ticketId);
    const scopedDb = tenantDb(trx, tenant);

    // Check if new status is configured to pause SLA
    const newStatusConfig = await scopedDb.table('status_sla_pause_config')
      .where({ status_id: newStatusId })
      .first();

    const newStatusPauses = newStatusConfig?.pauses_sla ?? false;

    // Check current pause state
    const ticket = await scopedDb.table('tickets')
      .where({ ticket_id: ticketId })
      .select('sla_paused_at', 'response_state')
      .first();

    if (!ticket) {
      return { success: false, was_paused: false, is_now_paused: false, error: 'Ticket not found' };
    }

    const isPaused = ticket.sla_paused_at !== null;

    // Get SLA settings to check if awaiting_client should also pause
    const slaSettings = await scopedDb.table('sla_settings')
      .first();

    const pauseOnAwaitingClient = slaSettings?.pause_on_awaiting_client ?? true;

    // Check if response state tracking is enabled before considering awaiting_client
    const tenantSettingsRow = await scopedDb.table('tenant_settings')
      .select('ticket_display_settings')
      .first();
    const responseStateEnabled = (tenantSettingsRow?.ticket_display_settings as any)?.responseStateTrackingEnabled ?? true;
    const isAwaitingClient = responseStateEnabled && ticket.response_state === 'awaiting_client';

    // Determine if SLA should be paused after this change
    // SLA should be paused if:
    // 1. New status is configured to pause, OR
    // 2. Awaiting client AND pause_on_awaiting_client is enabled AND response state tracking is enabled
    // 3. A registered condition holds (e.g. the ticket is with client IT).
    const registeredCondition = await activeSlaPauseCondition(trx, tenant, ticketId);
    const shouldBePaused = newStatusPauses || (isAwaitingClient && pauseOnAwaitingClient) || registeredCondition !== null;

    if (shouldBePaused && !isPaused) {
      // Need to pause
      return await pauseSla(trx, tenant, ticketId, newStatusPauses ? 'status_pause' : (registeredCondition ?? 'status_pause'), triggeredBy);
    } else if (!shouldBePaused && isPaused) {
      // Need to resume (only if the pause wasn't due to awaiting_client)
      // If awaiting_client is still active and that caused the pause, don't resume
      if (isAwaitingClient && pauseOnAwaitingClient) {
        // Keep paused due to awaiting_client
        return { success: true, was_paused: true, is_now_paused: true };
      }
      return await resumeSla(trx, tenant, ticketId, triggeredBy);
    }

    // No change needed
    return { success: true, was_paused: isPaused, is_now_paused: isPaused };
  } catch (error) {
    console.error('Error handling status change for SLA:', error);
    return {
      success: false,
      was_paused: false,
      is_now_paused: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * Handle a response state change and update SLA pause state accordingly.
 *
 * This is called when the response_state field changes on a ticket.
 * If pause_on_awaiting_client is enabled, changing to 'awaiting_client'
 * will pause the SLA, and changing away will resume it (unless status
 * also pauses SLA).
 *
 * @param trx - Database transaction
 * @param tenant - Tenant ID
 * @param ticketId - Ticket ID
 * @param oldResponseState - Previous response state
 * @param newResponseState - New response state
 * @param triggeredBy - User ID who made the change
 */
export async function handleResponseStateChange(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  oldResponseState: string | null,
  newResponseState: string | null,
  triggeredBy?: string
): Promise<PauseResult> {
  try {
    await acquireTicketSlaLock(trx, tenant, ticketId);
    const scopedDb = tenantDb(trx, tenant);

    // Get SLA settings
    const slaSettings = await scopedDb.table('sla_settings')
      .first();

    const pauseOnAwaitingClient = slaSettings?.pause_on_awaiting_client ?? true;

    // If feature is disabled, no action needed
    if (!pauseOnAwaitingClient) {
      return { success: true, was_paused: false, is_now_paused: false };
    }

    // Check if response state tracking is enabled at tenant level
    const tenantSettingsRow = await scopedDb.table('tenant_settings')
      .select('ticket_display_settings')
      .first();
    const responseStateEnabled = (tenantSettingsRow?.ticket_display_settings as any)?.responseStateTrackingEnabled ?? true;
    if (!responseStateEnabled) {
      return { success: true, was_paused: false, is_now_paused: false };
    }

    // Get current ticket state
    const ticket = await scopedDb.table('tickets')
      .where({ ticket_id: ticketId })
      .select('sla_paused_at', 'status_id')
      .first();

    if (!ticket) {
      return { success: false, was_paused: false, is_now_paused: false, error: 'Ticket not found' };
    }

    const isPaused = ticket.sla_paused_at !== null;
    const wasAwaitingClient = oldResponseState === 'awaiting_client';
    const isNowAwaitingClient = newResponseState === 'awaiting_client';

    // Check if current status also pauses SLA
    const statusConfig = await scopedDb.table('status_sla_pause_config')
      .where({ status_id: ticket.status_id })
      .first();

    const statusPauses = statusConfig?.pauses_sla ?? false;

    if (isNowAwaitingClient && !isPaused) {
      // Changing to awaiting_client - should pause
      return await pauseSla(trx, tenant, ticketId, 'awaiting_client', triggeredBy);
    } else if (wasAwaitingClient && !isNowAwaitingClient && isPaused) {
      // Changing away from awaiting_client - should resume (unless status also pauses)
      if (statusPauses || await activeSlaPauseCondition(trx, tenant, ticketId)) {
        // Keep paused due to status, or a registered condition (e.g. the ticket is with client IT)
        return { success: true, was_paused: true, is_now_paused: true };
      }
      return await resumeSla(trx, tenant, ticketId, triggeredBy);
    }

    // No change needed
    return { success: true, was_paused: isPaused, is_now_paused: isPaused };
  } catch (error) {
    console.error('Error handling response state change for SLA:', error);
    return {
      success: false,
      was_paused: false,
      is_now_paused: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * Check if SLA should be paused for a ticket based on all conditions.
 *
 * This is a stateless check that can be used to determine if pause
 * conditions are currently met, regardless of current pause state.
 *
 * @param trx - Database transaction or connection
 * @param tenant - Tenant ID
 * @param ticketId - Ticket ID
 */
export async function shouldSlaBePaused(
  trx: Knex | Knex.Transaction,
  tenant: string,
  ticketId: string
): Promise<{ paused: boolean; reason: SlaPauseReason | null }> {
  const scopedDb = tenantDb(trx, tenant);

  // Get the ticket's current state
  const ticket = await scopedDb.table('tickets')
    .where({ ticket_id: ticketId })
    .select('status_id', 'response_state')
    .first();

  if (!ticket) {
    return { paused: false, reason: null };
  }

  // Get SLA settings
  let slaSettings = await scopedDb.table('sla_settings')
    .first();

  // Use default settings if none exist
  if (!slaSettings) {
    slaSettings = { pause_on_awaiting_client: true };
  }

  // Check 1: Awaiting client response (only if response state tracking is enabled)
  if (slaSettings.pause_on_awaiting_client && ticket.response_state === 'awaiting_client') {
    const tenantSettingsRow = await scopedDb.table('tenant_settings')
      .select('ticket_display_settings')
      .first();
    const responseStateEnabled = (tenantSettingsRow?.ticket_display_settings as any)?.responseStateTrackingEnabled ?? true;
    if (responseStateEnabled) {
      return { paused: true, reason: 'awaiting_client' };
    }
  }

  // Check 2: Status-based pause
  const statusPauseConfig = await scopedDb.table('status_sla_pause_config')
    .where({ status_id: ticket.status_id })
    .first();

  if (statusPauseConfig?.pauses_sla) {
    return { paused: true, reason: 'status_pause' };
  }

  // Check 3: Conditions contributed by other packages (resolves without a query when none is registered)
  const contributed = await activeSlaPauseCondition(trx, tenant, ticketId);
  if (contributed) {
    return { paused: true, reason: contributed };
  }

  return { paused: false, reason: null };
}

/**
 * Synchronize the SLA pause state for a ticket.
 *
 * This rechecks all pause conditions and ensures the ticket's
 * sla_paused_at field matches the expected state. Useful for
 * fixing inconsistencies or initializing pause state.
 *
 * @param trx - Database transaction
 * @param tenant - Tenant ID
 * @param ticketId - Ticket ID
 * @param triggeredBy - User ID (for audit log)
 * @param options - Replay an existing pause when starting a backend that may not have received it
 */
export async function syncPauseState(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  triggeredBy?: string,
  options: { replayPausedState?: boolean } = {}
): Promise<PauseResult> {
  try {
    await acquireTicketSlaLock(trx, tenant, ticketId);
    const scopedDb = tenantDb(trx, tenant);

    const { paused, reason } = await shouldSlaBePaused(trx, tenant, ticketId);

    const ticket = await scopedDb.table('tickets')
      .where({ ticket_id: ticketId })
      .select('sla_paused_at')
      .first();

    if (!ticket) {
      return { success: false, was_paused: false, is_now_paused: false, error: 'Ticket not found' };
    }

    const isPaused = ticket.sla_paused_at !== null;

    if (paused && !isPaused) {
      // Should be paused but isn't
      return await pauseSla(trx, tenant, ticketId, reason!, triggeredBy);
    } else if (!paused && isPaused) {
      // Should not be paused but is
      return await resumeSla(trx, tenant, ticketId, triggeredBy);
    }

    // A creation retry can start the backend after the pause already committed, but before
    // its original action was dispatched. Replay the effect without changing the timestamp
    // or adding a second audit entry. Ordinary state synchronization remains a no-op.
    return {
      success: true,
      was_paused: isPaused,
      is_now_paused: isPaused,
      ...(options.replayPausedState && isPaused && reason
        ? { backendActions: [{ kind: 'pause' as const, ticketId, reason }] }
        : {}),
    };
  } catch (error) {
    console.error('Error syncing SLA pause state:', error);
    return {
      success: false,
      was_paused: false,
      is_now_paused: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * Get pause statistics for a ticket.
 *
 * Returns information about current and historical pause state.
 *
 * @param trx - Database transaction or connection
 * @param tenant - Tenant ID
 * @param ticketId - Ticket ID
 */
export async function getPauseStats(
  trx: Knex | Knex.Transaction,
  tenant: string,
  ticketId: string
): Promise<{
  is_paused: boolean;
  paused_at: Date | null;
  total_pause_minutes: number;
  current_pause_minutes: number;
  pause_reason: SlaPauseReason | null;
} | null> {
  const scopedDb = tenantDb(trx, tenant);

  const ticket = await scopedDb.table('tickets')
    .where({ ticket_id: ticketId })
    .select('sla_paused_at', 'sla_total_pause_minutes', 'response_state', 'status_id')
    .first();

  if (!ticket) {
    return null;
  }

  const isPaused = ticket.sla_paused_at !== null;
  let currentPauseMinutes = 0;
  let pauseReason: SlaPauseReason | null = null;

  if (isPaused) {
    const pausedAt = new Date(ticket.sla_paused_at);
    currentPauseMinutes = Math.floor((Date.now() - pausedAt.getTime()) / 60000);

    // Determine reason
    const { reason } = await shouldSlaBePaused(trx, tenant, ticketId);
    pauseReason = reason;
  }

  return {
    is_paused: isPaused,
    paused_at: isPaused ? new Date(ticket.sla_paused_at) : null,
    total_pause_minutes: ticket.sla_total_pause_minutes || 0,
    current_pause_minutes: currentPauseMinutes,
    pause_reason: pauseReason
  };
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Log a pause/resume event to the audit log.
 */
async function logPauseEvent(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  eventType: 'paused' | 'resumed',
  reason: SlaPauseReason | null,
  eventData: Record<string, unknown>
): Promise<void> {
  await tenantDb(trx, tenant).table('sla_audit_log').insert({
    tenant,
    ticket_id: ticketId,
    event_type: `sla_${eventType}`,
    event_data: JSON.stringify({
      ...eventData,
      reason
    }),
    triggered_by: eventData.triggered_by || null
  });
}
