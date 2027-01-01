import type { Knex } from 'knex';
import { registerAfterCommit, tenantDb, withTransaction } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import type {
  NormalizedRmmAlertEvent,
  RmmAlertProcessingContext,
  RmmAlertProcessingResult,
  RmmAlertRuleActions,
  RmmAlertRuleRow,
  RmmMaintenanceWindowRow,
} from './contracts';
import { rmmAlertRuleActionsSchema } from './contracts';
import { computeDedupKey } from './dedupKey';
import { persistRmmAlertMetadata } from './metadata';
import { evaluateAlertRules } from './ruleEvaluator';
import { findMatchingWindow } from './windowMatcher';
import { addAlertInternalNote, createTicketForAlert, providerLabel } from './ticketCreator';
import { publishRmmTicketCreated } from './ticketCreatedEvent';
import { isTicketUntouched } from './untouched';
import {
  captureTicketTransitionSnapshot,
  publishTicketTransitionsAfterCommit,
} from '../../lib/tickets/ticketLifecycleEvents';
import { applyTicketPatch, TICKET_ACTIVITY_ACTOR, TICKET_ACTIVITY_SOURCE } from '../../lib/ticketActivity';
import { conditionTriggerDisposition } from './conditionLifecycle';
import { buildTicketClosedPayload } from '../../lib/tickets/ticketWorkflowEventPayloads';

/**
 * Single entry point for normalized RMM alert events (webhooks and the
 * reconciliation poller). All ingest work is local DB writes inside one
 * transaction; workflow events and notifications publish after commit.
 * Replayed deliveries are no-ops, so at-least-once sources are safe.
 */
export interface ProcessRmmAlertEventOptions {
  /**
   * Reconciliation passes this so a still-active suppressed alert re-enters
   * the pipeline once its maintenance window has ended (the window check runs
   * again against the event's occurredAt).
   */
  reprocessSuppressed?: boolean;
  /**
   * An alert that matched no ticket-creating rule is recorded without a
   * ticket. For a poller whose conditions only re-fire on a state change that
   * is terminal: a rule added afterwards would never reach the alert. When a
   * caller re-offers such an alert deliberately, this lets the live row
   * re-enter rule evaluation instead of being dropped as a redelivery.
   */
  retryUnticketed?: boolean;
}

export async function processRmmAlertEvent(
  ctx: RmmAlertProcessingContext,
  event: NormalizedRmmAlertEvent,
  options: ProcessRmmAlertEventOptions = {}
): Promise<RmmAlertProcessingResult> {
  switch (event.kind) {
    case 'triggered':
      return processTriggered(ctx, event, options);
    case 'reset':
      return processReset(ctx, event);
    case 'acknowledged':
      return processAcknowledged(ctx, event);
  }
}

interface ResolvedAlertContext {
  assetId: string | null;
  clientId: string | null;
  organizationName: string | null;
  mappingDefaultContactId: string | null;
}

async function resolveAlertContext(knex: Knex, event: NormalizedRmmAlertEvent): Promise<ResolvedAlertContext> {
  const db = tenantDb(knex, event.tenantId);
  let assetId: string | null = null;
  let clientId: string | null = null;
  let organizationName: string | null = null;
  let mappingDefaultContactId: string | null = null;

  if (event.externalDeviceId) {
    const assetMappings = db.table('tenant_external_entity_mappings')
      .where({
        integration_type: event.provider,
        alga_entity_type: 'asset',
        external_entity_id: event.externalDeviceId,
      });
    if (event.assetMappingRealmId !== undefined) {
      assetMappings.where({ external_realm_id: event.assetMappingRealmId });
    }
    const mapping = await assetMappings.first('alga_entity_id');
    if (mapping?.alga_entity_id) {
      const asset = await db.table('assets')
        .where({ asset_id: mapping.alga_entity_id })
        .first('asset_id', 'client_id');
      if (asset) {
        assetId = asset.asset_id;
        clientId = asset.client_id ?? null;
      }
    }
  }

  if (event.externalOrganizationId) {
    const orgMapping = await db.table('rmm_organization_mappings')
      .where({
        integration_id: event.integrationId,
        external_organization_id: event.externalOrganizationId,
      })
      .first('client_id', 'external_organization_name', 'default_contact_id');
    organizationName = orgMapping?.external_organization_name ?? null;
    mappingDefaultContactId = orgMapping?.default_contact_id ?? null;
    if (!clientId) clientId = orgMapping?.client_id ?? null;
  }

  return { assetId, clientId, organizationName, mappingDefaultContactId };
}

async function isLinkedTicketClosedOrMissing(
  db: ReturnType<typeof tenantDb>,
  ticketId: string
): Promise<boolean> {
  const query = db.table('tickets as t').where('t.ticket_id', ticketId);
  db.tenantJoin(query, 'statuses as s', 's.status_id', 't.status_id');
  const row = (await query.select({ is_closed: 's.is_closed' }).first()) as { is_closed?: boolean | null } | undefined;
  return !row || row.is_closed === true;
}

async function processTriggered(
  ctx: RmmAlertProcessingContext,
  event: NormalizedRmmAlertEvent,
  options: ProcessRmmAlertEventOptions = {}
): Promise<RmmAlertProcessingResult> {
  const { knex, deps } = ctx;
  const warnings: string[] = [];
  let resolvedAssetId: string | null = null;
  const dedupKey = computeDedupKey(event);

  const result = await withTransaction(knex, async (trx): Promise<RmmAlertProcessingResult> => {
    const db = tenantDb(trx, event.tenantId);

    if (event.raw.__alga_condition_lifecycle === true) {
      // Lock the durable condition row in the same transaction as alert/ticket
      // writes. A recovery transition either wins first (and suppresses this
      // stale trigger) or waits until this trigger commits, preserving order.
      const current = await db.table('rmm_condition_states').where({
        integration_id: event.integrationId,
        scope_key: String(event.raw.scopeKey ?? ''),
        subject_key: String(event.raw.subjectKey ?? ''),
        condition_key: String(event.raw.conditionKey ?? ''),
      }).forUpdate().first('state', 'current_outage_id');
      const disposition = conditionTriggerDisposition(event, current);
      if (disposition === 'defer') return { outcome: 'deferred', ticketId: null, warnings };
      if (disposition === 'obsolete') return { outcome: 'skipped', ticketId: null, warnings };
    }

    const context = await resolveAlertContext(trx, event);
    resolvedAssetId = context.assetId;
    const existing = await db.table('rmm_alerts')
      .where({
        integration_id: event.integrationId,
        external_alert_id: event.externalAlertId,
      })
      .first('alert_id', 'status', 'ticket_id', 'device_name');

    // Same external alert in a live state again = redelivery. Refresh only a
    // previously missing name so re-polled enrichment reaches stored alerts;
    // otherwise the duplicate is a no-op. Suppressed alerts fall through
    // when reconciliation reprocesses them.
    const duplicateStatuses = options.reprocessSuppressed
      ? ['active', 'acknowledged']
      : ['active', 'acknowledged', 'suppressed'];
    // A live-looking row whose linked ticket is closed (or gone — ticket_id has
    // no FK) is not a redelivery: the reset that should have retired it never
    // landed (outbound reset disabled, no adapter, lost TICKET_CLOSED). Let it
    // fall through to the reopen path below instead of dropping every later firing.
    const linkedTicketGone = existing && duplicateStatuses.includes(existing.status) && existing.ticket_id
      ? await isLinkedTicketClosedOrMissing(db, existing.ticket_id)
      : false;
    // A deliberate re-offer of an alert that never got a ticket is not a
    // redelivery either: it is the only way a rule added after the fact can
    // still open the ticket.
    const unticketedRetry = Boolean(options.retryUnticketed) && Boolean(existing) && !existing?.ticket_id;
    if (existing && duplicateStatuses.includes(existing.status) && !linkedTicketGone && !unticketedRetry) {
      const refresh: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (existing.device_name == null && event.deviceName != null) refresh.device_name = event.deviceName;
      await db.table('rmm_alerts')
        .where({ alert_id: existing.alert_id })
        .update(refresh);
      return {
        outcome: 'skipped',
        alertId: existing.alert_id,
        ticketId: existing.ticket_id ?? null,
        warnings,
      };
    }

    // No tenant here: Citus rejects an UPDATE that sets the distribution column.
    const baseRow = {
      integration_id: event.integrationId,
      external_alert_id: event.externalAlertId,
      external_device_id: event.externalDeviceId ?? null,
      asset_id: context.assetId,
      severity: event.severity,
      status: 'active',
      source_type: event.sourceType ?? null,
      alert_class: event.alertClass ?? null,
      activity_type: event.activityType ?? null,
      message: event.message ?? null,
      device_name: event.deviceName ?? null,
      dedup_key: dedupKey,
      triggered_at: event.occurredAt,
      last_occurrence_at: event.occurredAt,
      metadata: JSON.stringify(persistRmmAlertMetadata(event)),
      updated_at: new Date().toISOString(),
    };

    let alertId: string;
    if (existing) {
      // A previously-resolved alert id re-triggering re-enters the pipeline.
      alertId = existing.alert_id;
      await db.table('rmm_alerts')
        .where({ alert_id: alertId })
        .update({ ...baseRow, ticket_id: null, resolved_at: null, suppressed_by_window_id: null });
    } else {
      const inserted = await db.table('rmm_alerts')
        .insert({ tenant: event.tenantId, ...baseRow, created_at: new Date().toISOString() })
        .returning(['alert_id']);
      alertId = inserted[0].alert_id;
    }

    // Maintenance windows suppress before any rule work.
    const windows = (await db.table('rmm_maintenance_windows')
      .where({ is_active: true })) as RmmMaintenanceWindowRow[];
    const matchedWindow = findMatchingWindow(windows, {
      integrationId: event.integrationId,
      clientId: context.clientId,
      assetId: context.assetId,
      occurredAt: event.occurredAt,
    });
    if (matchedWindow) {
      await db.table('rmm_alerts')
        .where({ alert_id: alertId })
        .update({ status: 'suppressed', suppressed_by_window_id: matchedWindow.window_id, updated_at: new Date().toISOString() });
      return {
        outcome: 'suppressed',
        alertId,
        suppressedByWindowId: matchedWindow.window_id,
        warnings,
      };
    }

    const rules = (await db.table('rmm_alert_rules')
      .where({ integration_id: event.integrationId, is_active: true })
      .orderBy('priority_order', 'asc')) as RmmAlertRuleRow[];
    const evaluation = evaluateAlertRules(rules, event);
    warnings.push(...evaluation.warnings);

    if (evaluation.rule) {
      await db.table('rmm_alerts')
        .where({ alert_id: alertId })
        .update({ matched_rule_id: evaluation.rule.rule_id, updated_at: new Date().toISOString() });
    }

    const actions = parseActions(evaluation.rule, warnings);
    if (!evaluation.rule || !actions || !actions.createTicket) {
      return { outcome: 'recorded_only', alertId, matchedRuleId: evaluation.rule?.rule_id ?? null, warnings };
    }

    // Dedup: an open ticket for the same (device, condition) absorbs this alert.
    const siblingQuery = db.table('rmm_alerts as a')
      .where('a.integration_id', event.integrationId)
      .andWhere('a.dedup_key', dedupKey)
      .andWhereNot('a.alert_id', alertId)
      .whereNotNull('a.ticket_id')
      .andWhere('s.is_closed', false)
      // Oldest sibling = the row that created the ticket; it carries the
      // authoritative occurrence_count (newer siblings are absorbed copies).
      .orderBy('a.created_at', 'asc');
    db.tenantJoin(siblingQuery, 'tickets as t', 't.ticket_id', 'a.ticket_id');
    db.tenantJoin(siblingQuery, 'statuses as s', 's.status_id', 't.status_id');
    const sibling = (await siblingQuery
      .select({
        sibling_alert_id: 'a.alert_id',
        ticket_id: 'a.ticket_id',
        occurrence_count: 'a.occurrence_count',
      })
      .first()) as unknown as
      | {
          sibling_alert_id: string;
          ticket_id: string;
          occurrence_count?: number | string | null;
        }
      | undefined;

    if (sibling?.ticket_id) {
      const occurrence = Number(sibling.occurrence_count ?? 1) + 1;
      await db.table('rmm_alerts')
        .where({ alert_id: alertId })
        .update({ ticket_id: sibling.ticket_id, updated_at: new Date().toISOString() });
      await db.table('rmm_alerts')
        .where({ alert_id: sibling.sibling_alert_id })
        .update({ occurrence_count: occurrence, last_occurrence_at: event.occurredAt, updated_at: new Date().toISOString() });
      await addAlertInternalNote(
        trx,
        event.tenantId,
        sibling.ticket_id,
        `Alert re-triggered — occurrence ${occurrence}.\nExternal alert ID: ${event.externalAlertId}\n${event.message ?? ''}`.trim()
      );
      return {
        outcome: 'occurrence_appended',
        alertId,
        ticketId: sibling.ticket_id,
        matchedRuleId: evaluation.rule.rule_id,
        warnings,
      };
    }

    if (!context.clientId) {
      warnings.push('No client resolvable for alert (unmapped asset and organization); alert recorded without ticket');
      return { outcome: 'recorded_only', alertId, matchedRuleId: evaluation.rule.rule_id, warnings };
    }

    const ticket = await createTicketForAlert(trx, {
      event,
      actions,
      clientId: context.clientId,
      assetId: context.assetId,
      organizationName: context.organizationName,
      mappingDefaultContactId: context.mappingDefaultContactId,
    });
    await db.table('rmm_alerts')
      .where({ alert_id: alertId })
      .update({ ticket_id: ticket.ticket_id, auto_ticket_created: true, updated_at: new Date().toISOString() });

    return {
      outcome: 'ticket_created',
      alertId,
      ticketId: ticket.ticket_id,
      matchedRuleId: evaluation.rule.rule_id,
      warnings,
    };
  });

  if (result.outcome !== 'suppressed' && result.outcome !== 'skipped' && result.outcome !== 'deferred') {
    await publishSafely(ctx, 'RMM_ALERT_TRIGGERED', event, result, resolvedAssetId);
    if (result.outcome === 'ticket_created' && result.ticketId) {
      await publishRmmTicketCreated({
        tenantId: event.tenantId,
        ticketId: result.ticketId,
        source: event.provider,
      });
    }
    if (result.outcome === 'ticket_created' && result.matchedRuleId) {
      await notifySafely(ctx, event, result, resolvedAssetId);
    }
  }

  return result;
}

async function processReset(
  ctx: RmmAlertProcessingContext,
  event: NormalizedRmmAlertEvent
): Promise<RmmAlertProcessingResult> {
  const { knex } = ctx;
  const warnings: string[] = [];
  let resolvedQuietly = false;
  let resolvedAssetId: string | null = null;

  const result = await withTransaction(knex, async (trx): Promise<RmmAlertProcessingResult> => {
    const db = tenantDb(trx, event.tenantId);

    const existing = await db.table('rmm_alerts')
      .where({
        integration_id: event.integrationId,
        external_alert_id: event.externalAlertId,
      })
      .forUpdate()
      .first('alert_id', 'status', 'ticket_id', 'matched_rule_id', 'asset_id');

    if (!existing || existing.status === 'resolved' || existing.status === 'auto_resolved') {
      return { outcome: 'skipped', alertId: existing?.alert_id, warnings };
    }
    resolvedAssetId = existing.asset_id ?? null;

    const wasSuppressed = existing.status === 'suppressed';
    await db.table('rmm_alerts').where({ alert_id: existing.alert_id }).update({
      status: 'resolved',
      resolved_at: event.occurredAt,
      updated_at: new Date().toISOString(),
    });

    // Suppressed alerts resolve quietly: no ticket exists and no events fire.
    if (wasSuppressed) {
      resolvedQuietly = true;
      return { outcome: 'resolved', alertId: existing.alert_id, warnings };
    }

    // rmm_alerts.ticket_id has no FK, so the linked ticket may have been
    // deleted; detach it instead of noting against a missing ticket.
    if (existing.ticket_id) {
      const ticket = await db.table('tickets')
        .where({ ticket_id: existing.ticket_id })
        .first('ticket_id');
      if (!ticket) {
        await db.table('rmm_alerts')
          .where({ alert_id: existing.alert_id })
          .update({ ticket_id: null, updated_at: new Date().toISOString() });
        warnings.push(`Linked ticket ${existing.ticket_id} no longer exists; alert resolved without ticket update`);
        existing.ticket_id = null;
      }
    }

    if (existing.ticket_id && existing.matched_rule_id) {
      const rule = (await db.table('rmm_alert_rules')
        .where({ rule_id: existing.matched_rule_id })
        .first()) as RmmAlertRuleRow | undefined;
      const actions = parseActions(rule ?? null, warnings);
      if (actions?.autoResolveTicket) {
        await addAlertInternalNote(
          trx,
          event.tenantId,
          existing.ticket_id,
          `Alert resolved in ${providerLabel(event.provider)}.\nExternal alert ID: ${event.externalAlertId}`
        );
        if (await isTicketUntouched(trx, event.tenantId, existing.ticket_id)) {
          const statusId = await resolveCloseStatusId(trx, event.tenantId, actions, existing.ticket_id);
          if (statusId) {
            const transitionBefore = await captureTicketTransitionSnapshot(trx, event.tenantId, existing.ticket_id);
            // LEVERAGE: pattern ticket-status-write — spread the status clock patch into every tickets.status_id UPDATE
            await applyTicketPatch(trx, {
              tenant: event.tenantId,
              ticketId: existing.ticket_id,
              patch: { status_id: statusId },
              actor: { actorType: TICKET_ACTIVITY_ACTOR.SYSTEM, userId: null },
              source: TICKET_ACTIVITY_SOURCE.SYSTEM,
              stampUserId: null,
              details: { trigger: 'rmm_alert_auto_resolve' },
            });
            await publishTicketTransitionsAfterCommit(trx, {
              tenant: event.tenantId,
              before: transitionBefore,
              // Must be a UUID (workflow execution_id); external ids (Level GIDs etc.) are not.
              correlationId: existing.alert_id,
            });
            // The transition publisher has no TICKET_CLOSED member, so emit it
            // here (system actor, after commit) like every other close path.
            // This lets the ticket-closed subscriber reset any other alert rows
            // attached to this ticket (e.g. dedup-attached automation alerts).
            const closedStatus = await db.table('statuses')
              .where({ status_id: statusId })
              .first('is_closed');
            if (closedStatus?.is_closed) {
              const closedTicketId = existing.ticket_id;
              const closedCorrelationId = existing.alert_id;
              const closedAt = new Date().toISOString();
              registerAfterCommit(
                trx,
                () =>
                  publishWorkflowEvent({
                    eventType: 'TICKET_CLOSED',
                    payload: buildTicketClosedPayload({ ticketId: closedTicketId, closedAt }),
                    ctx: {
                      tenantId: event.tenantId,
                      actor: { actorType: 'SYSTEM' },
                      correlationId: closedCorrelationId,
                    },
                    eventName: 'Ticket Closed',
                    toState: statusId,
                  }),
                `TICKET_CLOSED ticket=${closedTicketId}`
              );
            }
            await db.table('rmm_alerts')
              .where({ alert_id: existing.alert_id })
              .update({ status: 'auto_resolved', updated_at: new Date().toISOString() });
            await addAlertInternalNote(
              trx,
              event.tenantId,
              existing.ticket_id,
              'Ticket closed automatically: the alert resolved and the ticket had no human activity.'
            );
          } else {
            warnings.push('No closed status available for auto-resolution; ticket left open');
          }
        }
      }
    }

    return { outcome: 'resolved', alertId: existing.alert_id, ticketId: existing.ticket_id ?? null, warnings };
  });

  if (result.outcome === 'resolved' && !resolvedQuietly) {
    await publishSafely(ctx, 'RMM_ALERT_RESOLVED', event, result, resolvedAssetId);
  }

  return result;
}

async function processAcknowledged(
  ctx: RmmAlertProcessingContext,
  event: NormalizedRmmAlertEvent
): Promise<RmmAlertProcessingResult> {
  const { knex } = ctx;
  const updated = await tenantDb(knex, event.tenantId).table('rmm_alerts')
    .where({
      integration_id: event.integrationId,
      external_alert_id: event.externalAlertId,
      status: 'active',
    })
    .update({
      status: 'acknowledged',
      acknowledged_at: event.occurredAt,
      updated_at: new Date().toISOString(),
    });
  return { outcome: updated > 0 ? 'acknowledged' : 'skipped', warnings: [] };
}

function parseActions(rule: RmmAlertRuleRow | null, warnings: string[]): RmmAlertRuleActions | null {
  if (!rule) return null;
  const raw = typeof rule.actions === 'string' ? safeJsonParse(rule.actions) : rule.actions;
  const parsed = rmmAlertRuleActionsSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    warnings.push(`Rule ${rule.rule_id} has invalid actions; treated as record-only`);
    return null;
  }
  return parsed.data;
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

async function resolveCloseStatusId(
  trx: Knex.Transaction,
  tenantId: string,
  actions: RmmAlertRuleActions,
  ticketId: string
): Promise<string | null> {
  if (actions.autoResolveStatusId) return actions.autoResolveStatusId;
  const db = tenantDb(trx, tenantId);

  // Statuses are board-scoped (statuses.status_type/board_id); prefer the
  // ticket's own board, falling back to any closed ticket status.
  const ticket = await db.table('tickets')
    .where({ ticket_id: ticketId })
    .first('board_id');
  const closedOnBoard = ticket?.board_id
    ? await db.table('statuses')
        .where({ status_type: 'ticket', is_closed: true, board_id: ticket.board_id })
        .orderBy('order_number', 'asc')
        .first('status_id')
    : null;
  if (closedOnBoard?.status_id) return closedOnBoard.status_id;
  const closed = await db.table('statuses')
    .where({ status_type: 'ticket', is_closed: true })
    .orderBy('order_number', 'asc')
    .first('status_id');
  return closed?.status_id ?? null;
}

async function publishSafely(
  ctx: RmmAlertProcessingContext,
  eventType: 'RMM_ALERT_TRIGGERED' | 'RMM_ALERT_RESOLVED',
  event: NormalizedRmmAlertEvent,
  result: RmmAlertProcessingResult,
  assetId?: string | null
): Promise<void> {
  if (!ctx.deps?.publishRmmAlertEvent) return;
  try {
    // Shape matches RmmAlertEventPayloadSchema: optional fields are omitted,
    // never null.
    const payload: Record<string, unknown> = {
      tenantId: event.tenantId,
      integrationId: event.integrationId,
      provider: event.provider,
      alertId: result.alertId,
      externalAlertId: event.externalAlertId,
      severity: event.severity,
    };
    if (event.externalDeviceId) payload.externalDeviceId = event.externalDeviceId;
    if (assetId) payload.assetId = assetId;
    if (result.ticketId) payload.ticketId = result.ticketId;
    if (event.message) payload.message = event.message;
    if (event.sourceType) payload.sourceType = event.sourceType;
    if (event.alertClass) payload.alertClass = event.alertClass;
    if (eventType === 'RMM_ALERT_TRIGGERED') payload.triggeredAt = event.occurredAt;
    if (eventType === 'RMM_ALERT_RESOLVED') payload.resolvedAt = event.occurredAt;

    await ctx.deps.publishRmmAlertEvent({ eventType, tenantId: event.tenantId, payload });
  } catch (error) {
    ctx.deps?.logger?.warn?.(`[rmm-alerts] Failed to publish ${eventType}: ${String(error)}`);
  }
}

async function notifySafely(
  ctx: RmmAlertProcessingContext,
  event: NormalizedRmmAlertEvent,
  result: RmmAlertProcessingResult,
  assetId: string | null
): Promise<void> {
  if (!ctx.deps?.notifyUsers || !result.matchedRuleId) return;
  try {
    const rule = (await tenantDb(ctx.knex, event.tenantId).table('rmm_alert_rules')
      .where({ rule_id: result.matchedRuleId })
      .first()) as RmmAlertRuleRow | undefined;
    const actions = rule ? parseActions(rule, []) : null;
    if (!actions?.notifyUserIds?.length) return;
    await ctx.deps.notifyUsers({
      tenantId: event.tenantId,
      userIds: actions.notifyUserIds,
      alert: {
        alertId: result.alertId!,
        message: event.message,
        severity: event.severity,
        assetId,
        ticketId: result.ticketId ?? null,
      },
    });
  } catch (error) {
    ctx.deps?.logger?.warn?.(`[rmm-alerts] Failed to send alert notifications: ${String(error)}`);
  }
}
