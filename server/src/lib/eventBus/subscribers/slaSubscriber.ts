/**
 * SLA Event Subscriber
 *
 * Listens to ticket-related events and updates SLA tracking accordingly:
 * - TICKET_CREATED: Start SLA tracking for new tickets
 * - TICKET_UPDATED: Handle status/priority changes that affect SLA
 * - TICKET_CLOSED: Record resolution time and SLA met status
 * - TICKET_COMMENT_ADDED: Record first response time (for non-internal comments)
 * - TICKET_RESPONSE_STATE_CHANGED: Handle pause/resume for awaiting_client
 */

import logger from '@alga-psa/core/logger';
import {
  buildTicketResolutionSlaStageEnteredEvent,
  publishWorkflowTicketSlaStageEvent,
} from '@alga-psa/shared/services/tickets/ticketSlaStageEvents';
import { getEventBus } from '../index';
import {
  EventSchemas,
  type TicketCreatedEvent,
  type TicketUpdatedEvent,
  type TicketClosedEvent,
  type TicketCommentAddedEvent
} from '@alga-psa/event-schemas';
import {
  createTenantKnex,
  runWithTenant,
  tenantDb,
  withTransaction,
  withTenantTransactionRetryReadOnly
} from '@alga-psa/db';
import {
  startSlaForTicket,
  recordFirstResponse,
  recordResolution,
  handlePriorityChange,
  handlePolicyChange,
  dispatchSlaBackendActions,
  type SlaBackendAction
} from '@alga-psa/sla';
import {
  handleStatusChange,
  handleResponseStateChange,
  syncPauseState
} from '@alga-psa/sla';
import type { Knex } from 'knex';
import {
  INBOUND_OUTBOX_EVENT_TYPES,
  withInboundOutboxDelivery,
  newInboundDeliveryOwner,
} from '@alga-psa/shared/services/email/inboundEmailConsumerDedupe';

/** Stable ledger consumer id for the SLA subscriber. */
const INBOUND_OUTBOX_SLA_CONSUMER = 'sla';

/**
 * Run one SLA handler effect under the inbound-outbox delivery contract.
 *
 * SLA writes are DB writes, but this subscriber's write path opens its own
 * tenant connection (runWithTenant/createTenantKnex), so it is treated as a
 * fenced/lease (non-transactional) consumer: at-least-once with a bounded
 * duplicate window. The SLA effect writes are themselves largely idempotent
 * (first-response/resolution skip when already recorded), so a duplicate
 * within the crash window is harmless. Non-outbox events pass through
 * untouched; a ledger outage fails open (deliver).
 */
async function withSlaInboundOutboxEffect(
  event: { id: string; eventType: string; payload: Record<string, unknown> },
  effect: () => Promise<void>
): Promise<void> {
  const tenantId = event.payload.tenantId;
  if (typeof tenantId !== 'string' || !tenantId || !INBOUND_OUTBOX_EVENT_TYPES.has(event.eventType)) {
    await effect();
    return;
  }
  let knex: Awaited<ReturnType<typeof createTenantKnex>>['knex'];
  try {
    ({ knex } = await createTenantKnex(tenantId));
  } catch (error) {
    // Ledger outage fails open: deliver normally so a transient DB error never
    // suppresses the SLA effect.
    logger.warn('[SlaSubscriber] Delivery gate unavailable; delivering normally', {
      eventType: event.eventType,
      tenantId,
      error: error instanceof Error ? error.message : String(error),
    });
    await effect();
    return;
  }
  const outcome = await withInboundOutboxDelivery({
    event,
    consumer: INBOUND_OUTBOX_SLA_CONSUMER,
    db: knex,
    owner: newInboundDeliveryOwner(),
    effect,
  });
  if (outcome.status === 'skipped') {
    logger.info('[SlaSubscriber] Skipping already-delivered inbound outbox event', {
      eventId: event.id,
      eventType: event.eventType,
      tenantId,
      consumer: INBOUND_OUTBOX_SLA_CONSUMER,
    });
  } else if (outcome.status === 'failed') {
    logger.warn('[SlaSubscriber] Inbound outbox delivery failed; recovery will retry', {
      eventId: event.id,
      eventType: event.eventType,
      tenantId,
      consumer: INBOUND_OUTBOX_SLA_CONSUMER,
    });
  }
}

let isRegistered = false;

export async function registerSlaSubscriber(): Promise<void> {
  if (isRegistered) {
    return;
  }

  // subscriberId disambiguates per-(event, handler) processed tracking from
  // other subscribers on the same default-channel streams (survey/webhook
  // handlers share function names like handleTicketClosedEvent).
  await getEventBus().subscribe('TICKET_CREATED', handleTicketCreatedEvent, { subscriberId: 'sla' });
  await getEventBus().subscribe('TICKET_UPDATED', handleTicketUpdatedEvent, { subscriberId: 'sla' });
  await getEventBus().subscribe('TICKET_CLOSED', handleTicketClosedEvent, { subscriberId: 'sla' });
  await getEventBus().subscribe('TICKET_COMMENT_ADDED', handleTicketCommentAddedEvent, { subscriberId: 'sla' });
  await getEventBus().subscribe('TICKET_RESPONSE_STATE_CHANGED', handleResponseStateChangedEvent, { subscriberId: 'sla' });

  isRegistered = true;
  logger.info('[SlaSubscriber] Registered SLA event handlers');
}

export async function unregisterSlaSubscriber(): Promise<void> {
  if (!isRegistered) {
    return;
  }

  await getEventBus().unsubscribe('TICKET_CREATED', handleTicketCreatedEvent);
  await getEventBus().unsubscribe('TICKET_UPDATED', handleTicketUpdatedEvent);
  await getEventBus().unsubscribe('TICKET_CLOSED', handleTicketClosedEvent);
  await getEventBus().unsubscribe('TICKET_COMMENT_ADDED', handleTicketCommentAddedEvent);
  await getEventBus().unsubscribe('TICKET_RESPONSE_STATE_CHANGED', handleResponseStateChangedEvent);

  isRegistered = false;
  logger.info('[SlaSubscriber] Unregistered SLA event handlers');
}

/**
 * Handle ticket created event - start SLA tracking
 */
async function handleTicketCreatedEvent(event: unknown): Promise<void> {
  try {
    const validated = EventSchemas.TICKET_CREATED.parse(event) as TicketCreatedEvent;
    const { tenantId, ticketId, userId } = validated.payload;

    logger.info('[SlaSubscriber] Handling TICKET_CREATED', { tenantId, ticketId });

    await withSlaInboundOutboxEffect(
      { id: validated.id, eventType: validated.eventType, payload: validated.payload },
      async () => {
        await runWithTenant(tenantId, async () => {
          const { knex } = await createTenantKnex();
          const db = tenantDb(knex, tenantId);

          // Supported creation paths publish TICKET_CREATED after commit (or
          // through a transactional outbox), so the row should be visible.
          // Keep a short defensive retry for rolling deployments and transient
          // database visibility delays; no locks are held while waiting.
          let ticket: { client_id: string; board_id: string; priority_id: string; entered_at: string | Date | null } | undefined;
          for (let attempt = 0; attempt < 5; attempt++) {
            if (attempt > 0) {
              await new Promise(resolve => setTimeout(resolve, 100));
            }
            ticket = await db.table('tickets')
              .where({ ticket_id: ticketId })
              .select('client_id', 'board_id', 'priority_id', 'entered_at')
              .first();
            if (ticket) {
              break;
            }
          }

          if (!ticket) {
            // Throw so the bus redelivers (bounded by maxDeliveries, then
            // dead-letter) instead of acking and silently never starting SLA.
            // Genuinely deleted tickets end up in the dead-letter stream.
            throw new Error(`Ticket not found for TICKET_CREATED: ${ticketId}`);
          }
          const createdTicket = ticket;

          const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const collected: SlaBackendAction[] = [];

            const startResult = await startSlaForTicket(
              trx,
              tenantId,
              ticketId,
              createdTicket.client_id,
              createdTicket.board_id,
              createdTicket.priority_id,
              createdTicket.entered_at ? new Date(createdTicket.entered_at) : new Date()
            );

            if (startResult.success && startResult.sla_policy_id) {
              collected.push(...(startResult.backendActions ?? []));

              logger.info('[SlaSubscriber] Started SLA tracking for ticket', {
                tenantId,
                ticketId,
                policyId: startResult.sla_policy_id,
                responseDueAt: startResult.sla_response_due_at?.toISOString(),
                resolutionDueAt: startResult.sla_resolution_due_at?.toISOString(),
                createdInClosedStatus: startResult.created_in_closed_status ?? false
              });

              // Apply the creation status' pause configuration (and awaiting-client
              // pause) right away, so a ticket created straight into a pausing
              // status never burns SLA time. Tickets created closed already have
              // their SLA closed out, as may a ticket resolved before redelivery.
              if (!startResult.created_in_closed_status && !startResult.already_resolved) {
                const pauseResult = await syncPauseState(trx, tenantId, ticketId, userId, {
                  replayPausedState: collected.some(action => action.kind === 'start'),
                });
                if (!pauseResult.success) {
                  throw new Error(pauseResult.error || 'syncPauseState failed');
                }
                collected.push(...(pauseResult.backendActions ?? []));

                if (pauseResult.is_now_paused) {
                  logger.info('[SlaSubscriber] SLA paused at creation', {
                    tenantId,
                    ticketId
                  });
                }
              }
            } else if (!startResult.success) {
              logger.error('[SlaSubscriber] Failed to start SLA tracking', {
                tenantId,
                ticketId,
                error: startResult.error
              });
              // Roll back partial SLA writes and let the event bus (or inbound
              // delivery ledger) retry. Returning would acknowledge a ticket
              // whose SLA never started, unlike a successful no-policy result.
              throw new Error(startResult.error || 'startSlaForTicket failed');
            }
            // If no policy assigned, that's normal - just log at debug level
            return {
              backendActions: collected,
              // F129: use the persisted or recovered SLA snapshot, not estimated targets.
              // A ticket with no policy or resolution deadline emits no stage event.
              enteredSlaEvent: buildTicketResolutionSlaStageEnteredEvent({
                tenantId,
                ticketId,
                slaPolicyId: startResult.sla_policy_id,
                slaStartedAt: startResult.sla_started_at,
                slaResolutionDueAt: startResult.sla_resolution_due_at,
                enteredAt: createdTicket.entered_at,
                payloadExtras: {
                  workflowRunId: validated.payload.workflowRunId,
                  workflowLineage: validated.payload.workflowLineage,
                },
              }),
            };
          });

          // This handler owns the transaction. Await publication after commit so a failure
          // reaches event-bus/inbound delivery recovery; after-commit hooks swallow rejection.
          // The builder's idempotency key is retained on redelivery.
          //
          // The backend actions are dispatched even when that publish fails: the ticket's SLA is
          // committed, and losing its timer would leave an SLA that never fires. The publish error
          // is raised afterwards, so recovery still redelivers; the dispatch it re-runs is
          // idempotent per ticket (the Temporal backend treats an already-started workflow as
          // started), so nothing is started twice.
          let stagePublishError: unknown;
          if (result.enteredSlaEvent) {
            try {
              await publishWorkflowTicketSlaStageEvent(result.enteredSlaEvent, {
                tenantId,
                actor: userId
                  ? { actorType: 'USER' as const, actorUserId: userId }
                  : { actorType: 'SYSTEM' as const },
                occurredAt: result.enteredSlaEvent.payload.enteredAt,
              });
            } catch (error) {
              stagePublishError = error;
            }
          }
          await dispatchSlaBackendActions(result.backendActions);
          if (stagePublishError) throw stagePublishError;
        });
      }
    );
  } catch (error) {
    logger.error('[SlaSubscriber] Failed to handle TICKET_CREATED event', {
      error: error instanceof Error ? error.message : 'Unknown error'
    });
    throw error;
  }
}

/**
 * Handle ticket updated event - check for status/priority changes
 */
async function handleTicketUpdatedEvent(event: unknown): Promise<void> {
  try {
    const validated = EventSchemas.TICKET_UPDATED.parse(event) as TicketUpdatedEvent;
    const { tenantId, ticketId, userId, changes } = validated.payload;

    if (!changes) {
      return;
    }

    logger.debug('[SlaSubscriber] Handling TICKET_UPDATED', { tenantId, ticketId, changes });

    await withSlaInboundOutboxEffect(
      { id: validated.id, eventType: validated.eventType, payload: validated.payload },
      async () => {
        await runWithTenant(tenantId, async () => {
          const { knex } = await createTenantKnex();

          const backendActions = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const collected: SlaBackendAction[] = [];

            // Handle priority change
            if (changes.priority_id) {
              const priorityChange = changes.priority_id as { old?: string; new?: string };
              if (priorityChange.new) {
                logger.info('[SlaSubscriber] Priority changed, recalculating SLA deadlines', {
                  tenantId,
                  ticketId,
                  newPriorityId: priorityChange.new
                });

                const priorityResult = await handlePriorityChange(
                  trx,
                  tenantId,
                  ticketId,
                  priorityChange.new,
                  userId
                );
                collected.push(...priorityResult.backendActions);
              }
            }

            // Handle status change (for pause/resume)
            if (changes.status_id) {
              const statusChange = changes.status_id as { old?: string; new?: string };
              if (statusChange.new) {
                logger.info('[SlaSubscriber] Status changed, checking SLA pause state', {
                  tenantId,
                  ticketId,
                  fromStatus: statusChange.old,
                  toStatus: statusChange.new
                });

                const result = await handleStatusChange(
                  trx,
                  tenantId,
                  ticketId,
                  statusChange.old || null,
                  statusChange.new,
                  userId
                );
                collected.push(...(result.backendActions ?? []));

                if (result.was_paused !== result.is_now_paused) {
                  logger.info('[SlaSubscriber] SLA pause state changed', {
                    tenantId,
                    ticketId,
                    wasPaused: result.was_paused,
                    isNowPaused: result.is_now_paused
                  });
                }
              }
            }

            // Handle SLA policy change
            if (changes.sla_policy_id) {
              const policyChange = changes.sla_policy_id as { old?: string | null; new?: string | null };
              if (policyChange.new !== undefined) {
                logger.info('[SlaSubscriber] SLA policy changed, restarting SLA tracking', {
                  tenantId,
                  ticketId,
                  fromPolicyId: policyChange.old,
                  toPolicyId: policyChange.new
                });

                const policyResult = await handlePolicyChange(
                  trx,
                  tenantId,
                  ticketId,
                  policyChange.new ?? null,
                  userId
                );
                collected.push(...policyResult.backendActions);
              }
            }

            return collected;
          });

          await dispatchSlaBackendActions(backendActions);
        });
      }
    );
  } catch (error) {
    logger.error('[SlaSubscriber] Failed to handle TICKET_UPDATED event', {
      error: error instanceof Error ? error.message : 'Unknown error'
    });
    // An inbound outbox delivery whose failure could not be recorded must
    // propagate so the event bus redelivers; a committed failure record or a
    // propagated error is the only valid ACK authority. Non-outbox events keep
    // their best-effort behavior.
    if (INBOUND_OUTBOX_EVENT_TYPES.has((event as { eventType?: unknown }).eventType as string)) throw error;
  }
}

/**
 * Handle ticket closed event - record resolution
 */
async function handleTicketClosedEvent(event: unknown): Promise<void> {
  const validated = EventSchemas.TICKET_CLOSED.parse(event) as TicketClosedEvent;
  const { tenantId, ticketId, userId } = validated.payload;

  logger.info('[SlaSubscriber] Handling TICKET_CLOSED', { tenantId, ticketId });

  try {
    await withSlaInboundOutboxEffect(
      { id: validated.id, eventType: validated.eventType, payload: validated.payload },
      async () => {
        const result = await withTenantTransactionRetryReadOnly(tenantId, async (trx: Knex.Transaction) => {
          // Get the closed_at time from the ticket
          const ticket = await tenantDb(trx, tenantId).table('tickets')
            .where({ ticket_id: ticketId })
            .select('closed_at')
            .first();

          const closedAt = ticket?.closed_at ? new Date(ticket.closed_at) : new Date();

          const resolutionResult = await recordResolution(
            trx,
            tenantId,
            ticketId,
            closedAt,
            userId,
            validated.id
          );

          if (resolutionResult.success && resolutionResult.met !== null) {
            logger.info('[SlaSubscriber] Recorded ticket resolution', {
              tenantId,
              ticketId,
              met: resolutionResult.met,
              resolvedAt: resolutionResult.recorded_at.toISOString()
            });
            return resolutionResult;
          }

          if (resolutionResult.success && resolutionResult.met === null) {
            logger.info('[SlaSubscriber] TICKET_CLOSED handled but no SLA tracked', {
              tenantId,
              ticketId
            });
            return resolutionResult;
          }

          logger.error('[SlaSubscriber] recordResolution returned failure', {
            tenantId,
            ticketId,
            error: resolutionResult.error
          });
          throw new Error(resolutionResult.error || 'recordResolution failed');
        });

        // The shared resolution service builds completion from its locked SLA snapshot.
        // Publish only after the write commits, regardless of which surface closed the ticket.
        // As on create: a failed publish does not skip the backend actions — the resolution is
        // committed, so the clock has to be told — and the failure is raised afterwards so
        // delivery recovery still sees it. The completion signal is idempotent for the ticket.
        let stagePublishError: unknown;
        if (result.stageCompletionEvent) {
          try {
            await publishWorkflowTicketSlaStageEvent(result.stageCompletionEvent, {
              tenantId,
              actor: userId
                ? { actorType: 'USER', actorUserId: userId }
                : { actorType: 'SYSTEM' },
              occurredAt: result.recorded_at.toISOString(),
            });
          } catch (error) {
            stagePublishError = error;
          }
        }
        await runWithTenant(tenantId, () => dispatchSlaBackendActions(result.backendActions));
        if (stagePublishError) throw stagePublishError;
      }
    );
  } catch (error) {
    logger.error('[SlaSubscriber] Failed to handle TICKET_CLOSED event', {
      tenantId,
      ticketId,
      error: error instanceof Error ? error.message : 'Unknown error'
    });
    throw error;
  }
}

/**
 * Handle ticket comment added event - record first response for public comments
 */
async function handleTicketCommentAddedEvent(event: unknown): Promise<void> {
  try {
    const validated = EventSchemas.TICKET_COMMENT_ADDED.parse(event) as TicketCommentAddedEvent;
    const { tenantId, ticketId, userId, comment } = validated.payload;

    // Only track non-internal comments as responses
    if (!comment || comment.isInternal) {
      return;
    }

    // Only track comments from internal users as "responses"
    if (comment.authorType !== 'internal') {
      return;
    }

    logger.info('[SlaSubscriber] Handling TICKET_COMMENT_ADDED for SLA response', {
      tenantId,
      ticketId,
      commentId: comment.id
    });

    await withSlaInboundOutboxEffect(
      { id: validated.id, eventType: validated.eventType, payload: validated.payload },
      async () => {
        await runWithTenant(tenantId, async () => {
          const { knex } = await createTenantKnex();

          const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const responseResult = await recordFirstResponse(
              trx,
              tenantId,
              ticketId,
              new Date(),
              userId
            );

            if (responseResult.success && responseResult.met !== null) {
              logger.info('[SlaSubscriber] Recorded first response', {
                tenantId,
                ticketId,
                met: responseResult.met,
                respondedAt: responseResult.recorded_at.toISOString()
              });
            }

            return responseResult;
          });

          await dispatchSlaBackendActions(result.backendActions);
        });
      }
    );
  } catch (error) {
    logger.error('[SlaSubscriber] Failed to handle TICKET_COMMENT_ADDED event', {
      error: error instanceof Error ? error.message : 'Unknown error'
    });
    // See handleTicketUpdatedEvent: an unrecorded inbound outbox failure must
    // propagate for redelivery; non-outbox events keep best-effort behavior.
    if (INBOUND_OUTBOX_EVENT_TYPES.has((event as { eventType?: unknown }).eventType as string)) throw error;
  }
}

/**
 * Handle response state changed event - pause/resume for awaiting_client
 */
async function handleResponseStateChangedEvent(event: unknown): Promise<void> {
  try {
    const validated = EventSchemas.TICKET_RESPONSE_STATE_CHANGED.parse(event);
    const payload = validated.payload as {
      tenantId: string;
      ticketId: string;
      userId?: string | null;
      previousState?: string | null;
      newState?: string | null;
      // v2 schema fields
      previousResponseState?: string | null;
      newResponseState?: string | null;
    };

    const tenantId = payload.tenantId;
    const ticketId = payload.ticketId;
    const userId = payload.userId ?? null;
    // Support both legacy (previousState/newState) and v2 (previousResponseState/newResponseState) formats
    const previousState = payload.previousState ?? payload.previousResponseState ?? null;
    const newState = payload.newState ?? payload.newResponseState ?? null;

    if (!previousState && !newState) {
      return;
    }

    logger.info('[SlaSubscriber] Handling TICKET_RESPONSE_STATE_CHANGED', {
      tenantId,
      ticketId,
      fromState: previousState,
      toState: newState
    });

    await runWithTenant(tenantId, async () => {
      const { knex } = await createTenantKnex();

      // Check if response state tracking is enabled for this tenant
      const tenantSettingsRow = await tenantDb(knex, tenantId).table('tenant_settings')
        .select('ticket_display_settings')
        .first();
      const responseStateEnabled = (tenantSettingsRow?.ticket_display_settings as any)?.responseStateTrackingEnabled ?? true;
      if (!responseStateEnabled) {
        logger.debug('[SlaSubscriber] Response state tracking disabled, skipping', { tenantId, ticketId });
        return;
      }

      const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
        const changeResult = await handleResponseStateChange(
          trx,
          tenantId,
          ticketId,
          previousState,
          newState,
          userId ?? undefined
        );

        if (changeResult.was_paused !== changeResult.is_now_paused) {
          logger.info('[SlaSubscriber] SLA pause state changed due to response state', {
            tenantId,
            ticketId,
            wasPaused: changeResult.was_paused,
            isNowPaused: changeResult.is_now_paused
          });
        }

        return changeResult;
      });

      await dispatchSlaBackendActions(result.backendActions);
    });
  } catch (error) {
    logger.error('[SlaSubscriber] Failed to handle TICKET_RESPONSE_STATE_CHANGED event', {
      error: error instanceof Error ? error.message : 'Unknown error'
    });
  }
}

// Export test hooks for unit testing
export const __testHooks = {
  handleTicketCreatedEvent,
  handleTicketUpdatedEvent,
  handleTicketClosedEvent,
  handleTicketCommentAddedEvent,
  handleResponseStateChangedEvent
};
